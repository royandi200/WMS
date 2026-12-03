const { resolveProductReference } = require('./product-references');
const { allocatePackaging, availablePackaging } = require('./dispatch-packaging');
const { getPackagingDiscrepancy, openPackagingDiscrepancy,
  verifyPackagingDiscrepancy } = require('./dispatch-packaging-discrepancy');
const { normalizeDispatchConfirmationText } = require('./dispatch-confirmation-input');
const { assertDraftEvidence, draftEvidenceSpans, checkDraftFields } = require('./builderbot-draft-input');

const NUMBER_WORDS = { cero: 0, un: 1, una: 1, uno: 1, dos: 2, tres: 3,
  cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };
const NUMBER = '(\\d+|cero|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)';
const TEXT_DISPATCH_ID = String.raw`(?:\b(?:despacho|dsp)\s*(?:id\s*)?|\bid\s*|\b(?=3q\s*-))(3q\s*-\s*)?(\d+)\b`;

function normalize(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase().replace(/\s+/gu, ' ').trim();
}

function number(value) {
  const raw = normalize(value);
  return Object.hasOwn(NUMBER_WORDS, raw) ? NUMBER_WORDS[raw] : /^\d+$/u.test(raw) ? Number(raw) : null;
}

function guideError(message) { return Object.assign(new Error(message), { status: 409 }); }

function draftLabel(ref) {
  return ref.type === 'MAQUILA_3Q' ? `3Q-${ref.referenceId}` : String(ref.referenceId);
}

function sameReference(a, b) {
  return a?.type === b?.type && a?.referenceId === b?.referenceId;
}

function otherDraftError(draft) {
  return guideError(`Ese ID no coincide con el despacho ID ${draftLabel(draft)}, cuyo embalaje está en curso. Descarta ese borrador si deseas iniciar otro. No se modificó inventario.`);
}

async function pendingDispatchPackagingDraft(db, userId) {
  let rows;
  try {
    [rows] = await db.execute(
      `SELECT tipo, referencia_id, payload_json FROM despacho_embalaje_borradores
        WHERE usuario_id = ? AND expira_en > NOW() LIMIT 1`, [userId]
    );
  } catch (error) {
    // Al desplegar sobre una base aún sin migrar, las demás acciones del agente
    // siguen funcionando. La confirmación de despacho permanece cerrada.
    if (error.code === 'ER_NO_SUCH_TABLE') return null;
    throw error;
  }
  if (!rows.length) return null;
  const value = rows[0].payload_json;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function saveDraft(db, userId, draft, { openOnly = false } = {}) {
  // A competing request must not replace a live draft for another dispatch.
  const canWrite = openOnly ? 'expira_en <= NOW()'
    : '(expira_en <= NOW() OR (tipo = VALUES(tipo) AND referencia_id = VALUES(referencia_id)))';
  await db.execute(
    `INSERT INTO despacho_embalaje_borradores
       (usuario_id, tipo, referencia_id, payload_json, expira_en)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 4 HOUR))
     ON DUPLICATE KEY UPDATE payload_json = IF(${canWrite}, VALUES(payload_json), payload_json),
       tipo = IF(${canWrite}, VALUES(tipo), tipo),
       referencia_id = IF(${canWrite}, VALUES(referencia_id), referencia_id),
       expira_en = IF(${canWrite}, VALUES(expira_en), expira_en)`,
    [userId, draft.type, draft.referenceId, JSON.stringify(draft)]
  );
  const saved = await pendingDispatchPackagingDraft(db, userId);
  if (!saved) throw guideError('No pude guardar el borrador de embalaje. Vuelve a revisar el despacho.');
  if (!sameReference(saved, draft)) throw otherDraftError(saved);
  return saved;
}

async function clearDispatchPackagingDraft(db, userId, reference) {
  const [result] = await db.execute(
    'DELETE FROM despacho_embalaje_borradores WHERE usuario_id = ? AND tipo = ? AND referencia_id = ?',
    [userId, reference.type, reference.referenceId]
  );
  return result.affectedRows === 1;
}

async function catalog(db, kind) {
  const [rows] = await db.execute(
    `SELECT p.id, p.siigo_code AS sku, p.nombre AS name, c.clase AS class
       FROM despacho_embalaje_catalogo c
       JOIN productos p ON p.id = c.producto_id
      WHERE c.clase = ? AND c.activo = 1 AND p.activo = 1 AND p.control_stock = 1
      ORDER BY p.siigo_code`, [kind]
  );
  return rows;
}

function dispatchReference(text, params = {}) {
  const match = String(text || '').match(/\b(?:DSP\s+)?ID\s+(3Q-)?(\d+)\b/iu);
  const raw = String(params.despacho_id || params.id_despacho || '').trim();
  const fromParams = raw.match(/^(?:3Q-)?(\d+)$/iu);
  if (match && fromParams && (Number(match[2]) !== Number(fromParams[1])
    || (!match[1] && /^3Q-/iu.test(raw)))) {
    throw guideError('El ID de despacho interpretado no coincide con el mensaje. No se modificó inventario.');
  }
  const id = Number(match?.[2] || fromParams?.[1] || 0);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const type = match?.[1] || /^3Q-/iu.test(raw) ? 'MAQUILA_3Q' : 'SIIGO';
  return { type, referenceId: id };
}

function distinctTextReferences(text) {
  const references = new Map();
  const pattern = new RegExp(`${TEXT_DISPATCH_ID}(?![\\p{L}\\p{N}_-]|[.,]\\d)`, 'giu');
  for (const [, prefix, digits] of text.matchAll(pattern)) {
    const referenceId = Number(digits);
    if (!Number.isSafeInteger(referenceId) || referenceId <= 0 || referenceId > 0xffffffff) {
      throw guideError('Indica un ID de despacho válido.');
    }
    const reference = { type: prefix ? 'MAQUILA_3Q' : 'SIIGO', referenceId };
    references.set(draftLabel(reference), reference);
  }
  return [...references.values()];
}

function newDraft(reference, expectedQuantity = null) {
  return { ...reference, boxes: [], boxesDeclared: false, lidsDeclared: false,
    lidsQuantity: null, pendingBoxQty: null, lines: [], reviewShown: false,
    reviewIncludesPicking: false, expectedQuantity };
}

function alreadyConfirmed(reference) {
  return { message: `El despacho ID ${draftLabel(reference)} ya estaba confirmado. No se modificó inventario.` };
}

async function discardDraft(db, userId, draft) {
  if (!draft || !await clearDispatchPackagingDraft(db, userId, draft)) {
    return { message: 'No hay un borrador de embalaje vigente para descartar. No se modificó inventario.' };
  }
  return { message: 'Descarté el borrador del embalaje. El despacho sigue pendiente y no se modificó inventario.' };
}

function reportedValue(value, evidence, maxLength = 100) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) return null;
  const field = value.trim().normalize('NFC');
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu');
  return pattern.test(evidence) ? field : null;
}

function packagingReference(draft, checkpoint, text) {
  const details = checkpoint.details;
  const original = details.draft.lines.find(line => line.stockId === details.oldStockId);
  const reported = details.reported || {};
  return [`📦 *Cotejo de embalaje pendiente | despacho ID ${draftLabel(draft)}*`,
    'La confirmación quedó bloqueada. El resumen anterior ya no es válido.',
    ...(original ? [`Partida anterior: ${original.name} (${original.sku}) | ${original.quantity} und | lote ${original.lot} | ${original.location}.`] : []),
    ...(reported.lot && reported.location
      ? [`Reportaste lote ${reported.lot} en ${reported.location}. Si coincide con la etiqueta y la ubicación reales, responde «Ya cotejé esa partida».`]
      : ['Coteja físicamente y dime el SKU o nombre de embalaje, el lote y de qué ubicación lo tomaste.']),
    ...(text ? [text] : []),
    'No se modificó inventario.'];
}

async function showPackagingCheckpoint(db, userId, draft, checkpoint, { picking, confirmation = false } = {}) {
  if (checkpoint.state === 'PENDIENTE') {
    if (draft.discrepancyRevision !== checkpoint.revision || draft.reviewShown) {
      await saveDraft(db, userId, { ...draft, discrepancyRevision: checkpoint.revision,
        reviewShown: false, reviewIncludesPicking: false });
    }
    return { message: packagingReference(draft, checkpoint).join('\n') };
  }
  const corrected = { ...checkpoint.details.draft, lines: checkpoint.details.packaging.lines,
    reviewShown: true, reviewIncludesPicking: true, reviewRevision: checkpoint.revision };
  if (confirmation && draft.reviewRevision === checkpoint.revision && draft.reviewShown && draft.reviewIncludesPicking) {
    return { type: draft.type, referenceId: draft.referenceId, expectedQuantity: corrected.expectedQuantity,
      packaging: { ...checkpoint.details.packaging, reviewRevision: checkpoint.revision } };
  }
  const message = formatPackagingReview(corrected, picking || await dispatchPicking(db, draft));
  await saveDraft(db, userId, corrected);
  return { message, draft: corrected };
}

async function handlePackagingDiscrepancy(db, userId, draft, text, intent) {
  if (!draft) throw guideError('Abre el despacho por ID antes de registrar la diferencia de embalaje.');
  checkDraftFields(intent, ['tipo', 'evidencia', 'producto', 'ubicacion', 'lote', 'lote_anterior', 'ubicacion_anterior'],
    'La partida física admite producto, ubicación y lote, sin cambiar las cantidades.');
  const originalText = text.trim().normalize('NFC');
  assertDraftEvidence(originalText, intent.evidencia);
  const evidence = intent.evidencia.trim().normalize('NFC');
  const refs = distinctTextReferences(originalText);
  if (refs.some(ref => !sameReference(ref, draft))) throw otherDraftError(draft);
  const product = reportedValue(intent.producto, evidence);
  const lot = reportedValue(intent.lote, evidence);
  const location = reportedValue(intent.ubicacion, evidence, 40);
  const oldLot = reportedValue(intent.lote_anterior, evidence);
  const oldLocation = reportedValue(intent.ubicacion_anterior, evidence, 40);
  const turn = normalize(originalText);
  const checkpoint = await getPackagingDiscrepancy(db, draft);
  const originalDraft = checkpoint?.details.draft || draft;
  const lines = originalDraft.lines || [];
  if (intent.tipo === 'REPORTAR_DISCREPANCIA') {
    if (!lines.length || !/\b(?:no coincide\w*|diferent\w*|distint\w*|otr[oa]s?|tome|saque|recogi|lote equivocado)\b/u.test(turn)) {
      throw guideError('Indica qué partida de embalaje no coincide con lo que tomaste. No se modificó inventario.');
    }
    // Open the document-level hold even if the report lacks a unique lot or location.
    const prior = product ? lines.filter(line => normalize(line.sku) === normalize(product)
      || normalize(line.name).includes(normalize(product))) : lines;
    const details = { draft: originalDraft, reported: { product, lot, location, oldLot, oldLocation },
      oldStockId: prior.length === 1 ? prior[0].stockId : null };
    const saved = await openPackagingDiscrepancy(db, { ...draft, userId, details });
    return showPackagingCheckpoint(db, userId, draft, saved);
  }
  if (!checkpoint) throw guideError('No hay una diferencia de embalaje por cotejar para este despacho.');
  if (checkpoint.state === 'COTEJADO') return showPackagingCheckpoint(db, userId, draft, checkpoint);
  if (draft.discrepancyRevision !== checkpoint.revision) return showPackagingCheckpoint(db, userId, draft, checkpoint);
  const completedCheck = /(?:cotejé|verifiqué|comprobé)(?!\p{L})/iu.test(originalText)
    || /\b(?:ya (?:coteje|verifique|comprobe)|cotejamos|verificamos|comprobamos|(?:he|hemos|esta) (?:cotejado|verificado|comprobado))\b/u.test(turn);
  if (/[¿?]/u.test(originalText) || !completedCheck
    || /\b(?:no|nunca|creo|quizas|tal vez|podria|cuando|si (?:coincide|resulta)|por verificar)\b/u.test(turn)) {
    return { message: packagingReference(draft, checkpoint, 'Necesito que confirmes el cotejo físico antes de usar esa partida.').join('\n') };
  }
  const reported = checkpoint.details.reported;
  const changedReference = (lot && lot !== reported.lot) || (location && normalize(location) !== normalize(reported.location));
  const asserted = { product: product || reported.product, lot: lot || (!changedReference && reported.lot),
    location: location || (!changedReference && reported.location) };
  for (const [provided, grounded] of [[intent.producto, product], [intent.lote, lot], [intent.ubicacion, location],
    [intent.lote_anterior, oldLot], [intent.ubicacion_anterior, oldLocation]]) {
    if (provided != null && !grounded) throw guideError('Dime los datos del lote tal como aparecen en la etiqueta o la ubicación.');
  }
  if (!asserted.lot || !asserted.location) return { message: packagingReference(draft, checkpoint,
    'Si se trata de una partida distinta a la reportada, indica juntos el lote y la ubicación.').join('\n') };
  let productId;
  if (asserted.product) {
    const candidates = [...new Map(lines.map(line => [line.productId, { id: line.productId, sku: line.sku }])).values()];
    productId = (await resolveBox(db, candidates, asserted.product, { approximate: false }))?.id;
    if (!productId) return { message: packagingReference(draft, checkpoint, 'Indica un SKU de embalaje del resumen anterior.').join('\n') };
  }
  const targetOldLot = oldLot || reported.oldLot;
  const targetOldLocation = oldLocation || reported.oldLocation;
  const targets = lines.filter(line => (!productId || line.productId === productId)
    && (!targetOldLot || line.lot === targetOldLot)
    && (!targetOldLocation || normalize(line.location) === normalize(targetOldLocation)));
  if (targets.length !== 1) {
    return { message: packagingReference(draft, checkpoint,
      'Identifica una única partida del resumen anterior por SKU, lote y ubicación anterior. No confirmes el despacho.').join('\n') };
  }
  const [old] = targets;
  const sameLot = row => row.lote === asserted.lot && String(row.ubicacion).toUpperCase() === asserted.location.toUpperCase();
  const available = (await availablePackaging(db, old.productId)).filter(sameLot);
  const [next] = available;
  if (available.length !== 1 || Math.min(Number(next.libre), Number(next.lote_libre)) < old.quantity) {
    return { message: packagingReference(draft, checkpoint, `El lote ${asserted.lot} no está disponible en ${asserted.location} para ${old.quantity} und de ${old.sku}.`).join('\n') };
  }
  const corrected = { ...originalDraft, lines: lines.map(line => line.stockId === old.stockId ? {
    ...old, stockId: Number(next.stock_id), warehouseId: Number(next.bodega_id), locationId: Number(next.ubicacion_id),
    lot: next.lote, location: next.ubicacion, expires: next.vence || null,
  } : line) };
  const packaging = { boxesDeclared: true, lidsDeclared: true, lines: corrected.lines };
  const saved = await verifyPackagingDiscrepancy(db, { ...draft, userId, revision: checkpoint.revision,
    details: { ...checkpoint.details, draft: corrected, packaging, oldStockId: old.stockId } });
  return showPackagingCheckpoint(db, userId, draft, saved);
}

async function handleDraftIntent(db, userId, draft, rawText, intent) {
  checkDraftFields(intent, ['tipo', 'evidencia'], 'Envía solo la intención y su evidencia literal.');
  assertDraftEvidence(rawText, intent.evidencia);
  const text = rawText.trim().normalize('NFC');
  const evidence = intent.evidencia.trim().normalize('NFC');
  const references = distinctTextReferences(text);
  if (references.length > 1) throw guideError('Indica un solo ID de despacho para revisar o descartar el borrador.');
  const [reference] = references;
  if (draft && reference && !sameReference(draft, reference)) throw otherDraftError(draft);
  if (intent.tipo === 'DESCARTAR_BORRADOR') {
    const statement = normalize(text);
    if (text !== evidence || !/\b(?:descart\w*|cancel\w*|anul\w*|borr(?!ador)\w*|elimin\w*|desech\w*)\b/u.test(statement)
      || !/\bborrador\b/u.test(statement)
      || /\b(?:no|nunca|si|quizas|tal vez|como|cuando|que (?:hago|debo)|confirm\w*|despachar|enviar)\b/u.test(statement)) {
      throw guideError('Aclara si quieres descartar solo el borrador del embalaje. No se modificó inventario.');
    }
    return discardDraft(db, userId, draft);
  }
  if (!reference || !distinctTextReferences(evidence).some(item => sameReference(item, reference))) {
    throw guideError('Indica el ID del despacho que quieres revisar; para maquila usa el ID 3Q del envío.');
  }
  if (await assertPendingDispatch(db, reference) === 'CONFIRMADO') return alreadyConfirmed(reference);
  // Verify picking before opening an empty draft, then load any draft opened by a competing request.
  const picking = await dispatchPicking(db, reference);
  if (!draft) draft = await saveDraft(db, userId, newDraft(reference), { openOnly: true });
  const checkpoint = await getPackagingDiscrepancy(db, reference);
  if (checkpoint) return showPackagingCheckpoint(db, userId, draft, checkpoint, { picking });
  return reviewPackagingDraft(db, userId, draft, { picking });
}

async function assertPendingDispatch(db, reference) {
  if (reference.type === 'MAQUILA_3Q') {
    const [rows] = await db.execute('SELECT id, estado FROM maquila_envios WHERE id = ? LIMIT 1', [reference.referenceId]);
    if (!rows.length) throw guideError('La salida 3Q no existe.');
    if (rows[0].estado === 'CONFIRMADO') return 'CONFIRMADO';
    if (rows[0].estado !== 'BORRADOR') throw guideError('La salida 3Q no está pendiente de confirmar.');
  } else {
    const [rows] = await db.execute('SELECT id, estado FROM despachos WHERE id = ? LIMIT 1', [reference.referenceId]);
    if (!rows.length) throw guideError('El despacho Siigo no existe.');
    if (rows[0].estado === 'despachado') return 'CONFIRMADO';
    if (rows[0].estado !== 'picking') throw guideError('El despacho Siigo no está en picking.');
  }
  return 'PENDIENTE';
}

function declarationParts(text) {
  return String(text || '').split(/\s*[,;\n]\s*|\s+y\s+(?=(?:\d+|cero|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:cajas?|tapas?))/iu)
    .map(part => part.trim()).filter(Boolean);
}

function parseDeclarations(text) {
  const result = { boxes: [], lids: null, noBoxes: false, pendingBox: null };
  const raw = normalize(text);
  if (/\b(?:no\s+(?:use|usamos|utilice|consumi)|sin|cero|0)\s+(?:ninguna?\s+)?cajas?\b/u.test(raw)) result.noBoxes = true;
  if (/\b(?:no\s+(?:use|usamos|utilice|consumi)|sin|cero|0)\s+(?:ninguna?\s+)?tapas?\b/u.test(raw)) result.lids = 0;
  for (const part of declarationParts(text)) {
    const normalized = normalize(part);
    const match = new RegExp(`\\b${NUMBER}\\s*(?:und|unidades?)?\\s*(?:de\\s+)?(cajas?|tapas?)\\b(.*)$`, 'u').exec(normalized);
    if (!match) continue;
    const quantity = number(match[1]);
    if (quantity == null || !Number.isSafeInteger(quantity)) continue;
    if (/^tapa/u.test(match[2])) result.lids = quantity;
    else if (quantity === 0) result.noBoxes = true;
    else {
      const term = match[3].replace(/^(?:de|del|las?|el)\s+/u, '').trim();
      result.boxes.push({ quantity, term });
    }
  }
  return result;
}

function boxOptions(boxes) {
  return ['Indica cuál caja usaste; puedes responder con el SKU o «opción N»:',
    ...boxes.map((box, i) => `${i + 1}. ${box.name} (${box.sku})`)].join('\n');
}

async function resolveBox(db, boxes, term, { approximate = true } = {}) {
  if (!term) return null;
  try {
    const product = await resolveProductReference(db, term, {
      productIds: boxes.map(row => row.id), allowContextualPartial: true,
      allowScopedApproximate: approximate,
    });
    return boxes.find(row => Number(row.id) === Number(product.id)) || null;
  } catch (error) {
    if (['PRODUCT_REFERENCE_NOT_FOUND', 'PRODUCT_REFERENCE_AMBIGUOUS'].includes(error.code)) return null;
    throw error;
  }
}

function declaresNoPackaging(text) {
  const prefix = `(?:(?:para (?:el )?)?${TEXT_DISPATCH_ID}|corrijo|correccion|aclaro)`;
  const statement = normalize(text)
    .replace(new RegExp(`^(?:${prefix}[,:;\\s]+)+`, 'u'), '')
    .replace(new RegExp(`(?:[,;]\\s*|\\s+para (?:el )?)${TEXT_DISPATCH_ID}[.!]?$`, 'u'), '')
    .replace(/[.!]+$/u, '');
  const nonUse = '(?:no (?:use|usamos|utilice|utilizamos|consumi|consumimos|lleva|llevo|se (?:uso|usaron|utilizo|utilizaron))|sin)';
  const lids = 'tapas?(?: (?:de caja )?master)?';
  const ownSource = '(?: de (?:la|nuestra) bodega)?';
  return new RegExp(`^(?:${nonUse} (?:(?:ni|ninguna) )?cajas?${ownSource} ni (?:ninguna )?${lids}|${nonUse} (?:ningun )?embalaje(?: propio)?|(?:cero|0) cajas? (?:y|ni) (?:cero|0) ${lids}|sin cajas? y sin ${lids})${ownSource}$`, 'u').test(statement);
}

function contradictsNoPackaging(before, after) {
  before = normalize(before);
  after = normalize(after);
  if (/[¿?]/u.test(`${before} ${after}`)
    || /\b(?:quizas|tal vez|puede que|creo que|no (?:recuerdo|estoy segur[oa]|se si)|por verificar)\b/u.test(`${before} ${after}`)
    || /\b(?:si|no (?:es cierto|dije|digas) que|es falso que)[\s:"']*$/u.test(before)
    || /^de\s+(?!(?:caja\s+)?master\b)/u.test(after)) return true;
  const quantities = new RegExp(`\\b${NUMBER}\\s*(?:(?:und|unidades?)\\s+)?(?:de\\s+)?(?:cajas?|tapas?)\\b`, 'gu');
  const context = `${before} ${after}`;
  return [...context.matchAll(quantities)].some(([, qty]) => number(qty) > 0)
    || /\b(?:use|usamos|utilice|utilizamos|consumi|consumimos)\s+(?:(?:las?|unas?|algunas?)\s+)?(?:cajas?|tapas?)\b/u.test(context);
}

function hasGroundedNoPackaging(text, evidence, evidenceStart) {
  // BBC can quote a complete turn instead of just the declaration. Validate
  // complete clauses and still use the rest of the turn to detect conflicts.
  const candidates = [{ clause: evidence, offset: 0 },
    ...Array.from(evidence.matchAll(/[^.!?;\r\n]+/gu), match => ({ clause: match[0], offset: match.index }))];
  return candidates.some(({ clause, offset }) => {
    if (!declaresNoPackaging(clause)) return false;
    const start = evidenceStart + offset;
    return !contradictsNoPackaging(text.slice(0, start), text.slice(start + clause.length));
  });
}

function replacementEvidence(intent, evidence) {
  const hasPrevious = Object.hasOwn(intent, 'caja_anterior');
  const aliases = hasPrevious ? [intent.caja_nueva, intent.caja_anterior] : [intent.caja_nueva];
  const spans = aliases.every(alias => typeof alias === 'string' && alias.trim().length <= 200)
    && draftEvidenceSpans(evidence, aliases);
  if (!spans || spans.some(([start, end]) => /[\p{L}\p{N}_-]$/u.test(evidence.slice(0, start))
    || /^[\p{L}\p{N}_-]/u.test(evidence.slice(end)))) {
    throw guideError('Indica literalmente en el mensaje las referencias de caja que quieres cambiar.');
  }
  if (Object.hasOwn(intent, 'cantidad')) {
    const [[start, end]] = spans;
    // Tie the count to the new box, not to the old box, a SKU, or the dispatch ID.
    const before = normalize(evidence.slice(0, start));
    const after = normalize(evidence.slice(end));
    const countUnit = /^cajas?\b/u.test(normalize(intent.caja_nueva)) ? '' : '\\s+(?:(?:de )?cajas?(?: master)?|und|unidades?)';
    const prefix = new RegExp(`(?<![\\p{L}\\p{N}\\p{Pd}_.,+/])${NUMBER}${countUnit}(?:\\s+(?:de|del|la|las))*$`, 'u');
    const suffix = new RegExp(`^[:(]?\\s*${NUMBER}\\s+(?:cajas?|und|unidades?)\\b`, 'u');
    const preceding = prefix.exec(before);
    const countAfterId = preceding && /\b(?:id|dsp|despacho)\s*$/u.test(before.slice(0, preceding.index));
    const mentioned = [countAfterId ? null : preceding?.[1], suffix.exec(after)?.[1]].filter(value => value != null);
    if (!Number.isSafeInteger(intent.cantidad) || intent.cantidad <= 0 || !mentioned.length
      || mentioned.some(value => number(value) !== intent.cantidad)) {
      throw guideError('Indica la cantidad entera positiva junto a la caja nueva.');
    }
  }
}

async function applyPackagingIntent(db, draft, rawText, intent) {
  if (!draft) throw guideError('No hay un borrador de embalaje vigente para corregir.');
  for (const [, prefix, id] of String(rawText || '').matchAll(new RegExp(TEXT_DISPATCH_ID, 'giu'))) {
    if (Number(id) !== draft.referenceId || (prefix ? 'MAQUILA_3Q' : 'SIIGO') !== draft.type) {
      throw guideError('Ese ID no coincide con el despacho cuyo embalaje está en curso.');
    }
  }
  if (intent?.tipo !== 'REEMPLAZAR_CAJA' && intent?.tipo !== 'SIN_EMBALAJE') {
    throw guideError('Indica si quieres reemplazar una caja o declarar que no usaste embalaje.');
  }
  const replace = intent.tipo === 'REEMPLAZAR_CAJA';
  checkDraftFields(intent, replace ? ['tipo', 'caja_nueva', 'caja_anterior', 'cantidad', 'evidencia'] : ['tipo', 'evidencia'],
    'La corrección de embalaje contiene campos que no corresponden.');
  assertDraftEvidence(rawText, intent.evidencia);
  const evidence = intent.evidencia.trim().normalize('NFC');
  const text = String(rawText || '').trim().normalize('NFC');
  const start = text.indexOf(evidence);
  const before = text.slice(0, start);
  const after = text.slice(start + evidence.length);
  if ((/[\p{L}\p{N}_-]$/u.test(before) && /^[\p{L}\p{N}_-]/u.test(evidence))
    || (/[\p{L}\p{N}_-]$/u.test(evidence) && /^[\p{L}\p{N}_-]/u.test(after))) {
    throw guideError('La evidencia debe corresponder a palabras completas del mensaje.');
  }
  if (replace) replacementEvidence(intent, evidence);
  else if (/[¿?]/u.test(text) || !hasGroundedNoPackaging(text, evidence, start)) {
    throw guideError('Indica explícitamente que no usaste cajas ni tapas de caja máster.');
  }
  if (await assertPendingDispatch(db, draft) !== 'PENDIENTE') {
    throw guideError('El despacho ya está confirmado; no se modificó el borrador.');
  }

  if (replace) {
    const boxes = await catalog(db, 'CAJA');
    const previous = intent.caja_anterior == null ? null
      : await resolveBox(db, boxes, intent.caja_anterior, { approximate: false });
    const candidates = draft.boxes.filter(box => intent.caja_anterior == null || box.sku === previous?.sku);
    if (candidates.length !== 1) throw guideError('Indica el alias o SKU de una sola caja ya declarada que quieres reemplazar.');
    const next = await resolveBox(db, boxes, intent.caja_nueva, { approximate: false });
    if (!next) throw guideError('Indica un alias o SKU inequívoco para la caja nueva.');
    const [old] = candidates;
    if (draft.boxes.some(box => box !== old && box.sku === next.sku)) {
      throw guideError('La caja nueva ya está declarada en otra línea. Aclara qué caja y cantidad deben quedar.');
    }
    draft.boxes = draft.boxes.map(box => box === old ? {
      productId: Number(next.id), sku: next.sku, name: next.name, quantity: intent.cantidad ?? old.quantity,
    } : box);
  } else {
    draft.boxes = [];
    draft.lidsDeclared = true;
    draft.lidsQuantity = 0;
  }
  Object.assign(draft, { boxesDeclared: true, pendingBoxQty: null, lines: [],
    reviewShown: false, reviewIncludesPicking: false });
}

async function dispatchPicking(db, draft) {
  const [rows] = await db.execute(draft.type === 'MAQUILA_3Q'
    ? `SELECT p.siigo_code AS sku, p.nombre AS producto, p.unit_label AS unidad,
              mei.cantidad, mml.lote, u.codigo AS ubicacion
         FROM maquila_envio_items mei
         JOIN maquila_material_lotes mml ON mml.id = mei.maquila_material_lote_id
         JOIN maquila_materiales mm ON mm.id = mml.maquila_material_id
         JOIN productos p ON p.id = mm.producto_id
         LEFT JOIN ubicaciones u ON u.id = mml.ubicacion_origen_id
        WHERE mei.maquila_envio_id = ?
        ORDER BY mei.id`
    : `SELECT p.siigo_code AS sku, p.nombre AS producto, p.unit_label AS unidad,
              di.cantidad_sol AS cantidad, di.lote, u.codigo AS ubicacion
         FROM despacho_items di
         JOIN productos p ON p.id = di.producto_id
         LEFT JOIN ubicaciones u ON u.id = di.ubicacion_id
        WHERE di.despacho_id = ?
        ORDER BY di.id`, [draft.referenceId]);
  if (!rows.length) throw guideError('No hay partidas alistadas para este despacho. Revisa el alistamiento antes de confirmar.');
  return rows;
}

function formatPicking(draft, picking) {
  const heading = draft.type === 'MAQUILA_3Q' ? '*Materiales alistados para 3Q*' : '*Productos alistados*';
  return [heading, ...picking.flatMap((item, index) => [
    `${index + 1}. *${item.producto}* (${item.sku})`,
    `   ${Number(item.cantidad)} ${item.unidad || 'und'} | lote ${item.lote || 'sin asignar'} | ubicación ${item.ubicacion || 'sin asignar'}`,
  ])];
}

async function preview(db, draft, picking = null) {
  picking ||= await dispatchPicking(db, draft);
  const lids = await catalog(db, 'TAPA_CAJA_MASTER');
  if (draft.lidsQuantity > 0 && lids.length !== 1) {
    throw guideError('La tapa de caja máster 00283-TPDCJM aún no está activa en el catálogo. No se confirmó el despacho.');
  }
  const declarations = [...draft.boxes.map(box => ({ ...box, class: 'CAJA' })),
    ...(draft.lidsQuantity > 0 ? [{ productId: Number(lids[0].id),
      sku: lids[0].sku, name: lids[0].name, class: 'TAPA_CAJA_MASTER',
      quantity: draft.lidsQuantity }] : [])];
  draft.lines = await allocatePackaging(db, declarations);
  draft.reviewShown = true;
  draft.reviewIncludesPicking = true;
  return formatPackagingReview(draft, picking);
}

function formatPackagingReview(draft, picking) {
  const ref = draft.type === 'MAQUILA_3Q' ? `3Q-${draft.referenceId}` : `${draft.referenceId}`;
  const masterBoxes = draft.boxes.filter(box => /\bCAJA MASTER\b/iu.test(box.name))
    .reduce((sum, box) => sum + box.quantity, 0);
  return [
    `📦 *Revisa el despacho ID ${ref}*`,
    '', ...formatPicking(draft, picking),
    '', '*Cajas declaradas*',
    ...(draft.boxes.length ? draft.boxes.map(box => `• ${box.name} (${box.sku}): ${box.quantity} und`) : ['• 0 cajas']),
    `*Tapas de caja máster*: ${draft.lidsQuantity} und`,
    '', '*Embalaje que se descontará al confirmar*',
    ...(draft.lines.length ? draft.lines.map(line => `• ${line.sku}: ${line.quantity} und | lote ${line.lot} | ${line.location}`) : ['• Ninguno']),
    ...(masterBoxes !== draft.lidsQuantity
      ? ['', `⚠️ Declaraste ${masterBoxes} caja(s) máster y ${draft.lidsQuantity} tapa(s) de caja máster. Verifica si es correcto; no ajusté ninguna cantidad automáticamente.`]
      : []),
    '', 'Si la cantidad, el lote o la ubicación de alguna partida no coincide con lo que alistaste físicamente, no confirmes. Puedes corregir las cantidades o el tipo de caja antes de confirmar.',
    'No calculé cajas ni tapas a partir de las unidades despachadas.',
    `Si todo coincide, responde *confirmo despacho ID ${ref}*. Hasta entonces no se modifica inventario.`,
  ].join('\n');
}

async function advanceDispatchPackaging({ db, userId, rawText, params = {} }) {
  const text = normalizeDispatchConfirmationText(rawText);
  let draft = await pendingDispatchPackagingDraft(db, userId);
  if (Object.hasOwn(params, 'intencion_embalaje')) {
    checkDraftFields(params, ['intencion_embalaje'], 'Envía solo la intención de embalaje, sin ID ni confirmación interpretados.');
    if (['REPORTAR_DISCREPANCIA', 'COTEJAR_PARTIDA'].includes(params.intencion_embalaje?.tipo)) {
      return handlePackagingDiscrepancy(db, userId, draft, rawText, params.intencion_embalaje);
    }
    if (['REVISAR_BORRADOR', 'DESCARTAR_BORRADOR'].includes(params.intencion_embalaje?.tipo)) {
      return handleDraftIntent(db, userId, draft, rawText, params.intencion_embalaje);
    }
    const checkpoint = draft && await getPackagingDiscrepancy(db, draft);
    if (checkpoint) return showPackagingCheckpoint(db, userId, draft, checkpoint);
    await applyPackagingIntent(db, draft, rawText, params.intencion_embalaje);
    return reviewPackagingDraft(db, userId, draft);
  }
  // Una respuesta de cantidad no debe cambiar de despacho por un ID heredado
  // o inventado en los parámetros del clasificador.
  let reference = dispatchReference(text, draft ? {} : params);
  if (!reference && !draft) {
    const invoice = String(params.siigo_invoice_id || params.id_factura || '').trim();
    const dispatchNumber = String(params.despacho_id || params.id_despacho || '').trim();
    if (invoice || dispatchNumber) {
      const [rows] = await db.execute(
        `SELECT id FROM despachos
          WHERE (? <> '' AND (siigo_invoice_id = ? OR siigo_invoice_name = ?))
             OR (? <> '' AND numero = ?) LIMIT 2`,
        [invoice, invoice, invoice, dispatchNumber, dispatchNumber]
      );
      if (rows.length === 1) reference = { type: 'SIIGO', referenceId: Number(rows[0].id) };
    }
  }
  if (draft && reference && (draft.type !== reference.type || draft.referenceId !== reference.referenceId)) {
    throw otherDraftError(draft);
  }
  if (reference && !draft) {
    const state = await assertPendingDispatch(db, reference);
    if (state === 'CONFIRMADO') return alreadyConfirmed(reference);
    draft = newDraft(reference, params.expectedQuantity ?? null);
  }
  if (!draft) throw guideError('Indica el ID del despacho pendiente. No se modificó inventario.');
  if (/^(?:cancela|descarta|anula)\s+(?:este\s+)?(?:borrador|embalaje)/iu.test(text)) {
    return discardDraft(db, userId, draft);
  }
  const ref = draft.type === 'MAQUILA_3Q' ? `3Q-${draft.referenceId}` : `${draft.referenceId}`;
  const confirmation = new RegExp(`^confirmo\\s+(?:el\\s+)?despacho\\s+(?:ID\\s+)?${ref}$`, 'iu').test(text);
  const checkpoint = await getPackagingDiscrepancy(db, draft);
  if (checkpoint) return showPackagingCheckpoint(db, userId, draft, checkpoint, { confirmation });
  if (confirmation && draft.pendingBoxQty == null && draft.reviewShown && draft.reviewIncludesPicking
    && draft.boxesDeclared && draft.lidsDeclared) {
    return { type: draft.type, referenceId: draft.referenceId,
      expectedQuantity: draft.expectedQuantity,
      packaging: { boxesDeclared: true, lidsDeclared: true, lines: draft.lines } };
  }
  const boxes = await catalog(db, 'CAJA');
  if (draft.pendingBoxQty != null && /^(?:opci[oó]n\s+)?\d+$/iu.test(text)) {
    const index = Number(text.match(/\d+/u)?.[0]) - 1;
    if (!boxes[index]) return { message: boxOptions(boxes), draft };
    draft.boxes.push({ productId: Number(boxes[index].id), sku: boxes[index].sku,
      name: boxes[index].name, quantity: draft.pendingBoxQty });
    draft.boxesDeclared = true;
    draft.pendingBoxQty = null;
    draft.reviewShown = false;
  } else {
    const parsed = parseDeclarations(text);
    if (parsed.noBoxes) { draft.boxes = []; draft.boxesDeclared = true; draft.pendingBoxQty = null; }
    if (parsed.lids != null) {
      draft.lidsQuantity = parsed.lids;
      draft.lidsDeclared = true;
    }
    for (const declared of parsed.boxes) {
      const box = !declared.term && draft.boxes.length === 1
        ? boxes.find(row => row.sku === draft.boxes[0].sku)
        : await resolveBox(db, boxes, declared.term);
      if (!box) {
        draft.pendingBoxQty = declared.quantity;
        Object.assign(draft, { reviewShown: false, reviewIncludesPicking: false, lines: [] });
        await saveDraft(db, userId, draft);
        return { message: boxOptions(boxes), draft };
      }
      const index = draft.boxes.findIndex(line => line.sku === box.sku);
      const item = { productId: Number(box.id), sku: box.sku,
        name: box.name, quantity: declared.quantity };
      if (index >= 0) draft.boxes[index] = item;
      else draft.boxes.push(item);
      draft.boxesDeclared = true;
      draft.pendingBoxQty = null;
      draft.reviewShown = false;
    }
    if (parsed.noBoxes || parsed.lids != null) draft.reviewShown = false;
  }
  return reviewPackagingDraft(db, userId, draft);
}

async function reviewPackagingDraft(db, userId, draft, { picking } = {}) {
  const ref = draftLabel(draft);
  const withPicking = message => picking ? [
    `📦 *Revisa el despacho ID ${ref}*`, '', ...formatPicking(draft, picking), '', message,
  ].join('\n') : message;
  if (draft.pendingBoxQty != null) {
    return { message: withPicking(`${boxOptions(await catalog(db, 'CAJA'))}\nNo se modificó inventario.`), draft };
  }
  if (!draft.boxesDeclared) {
    if (!picking) await saveDraft(db, userId, draft);
    return { message: withPicking(`📦 ¿Cuántas cajas usaste para el despacho ID ${ref} y de qué tipo? Puedes indicar el nombre o SKU de cada caja y cuántas tapas de caja máster usaste. Si no usaste embalaje propio, di «0 cajas y 0 tapas».\nNo se modificó inventario.`), draft };
  }
  if (!draft.lidsDeclared) {
    if (!picking) await saveDraft(db, userId, draft);
    return { message: withPicking(`📦 Cajas registradas para despacho ID ${ref}. ¿Cuántas tapas de caja máster (00283-TPDCJM) usaste? Indica la cantidad real, incluso si es 0. No se modificó inventario.`), draft };
  }
  let message;
  try {
    message = await preview(db, draft, picking);
  } catch (error) {
    draft.reviewShown = false;
    message = `${error.message}\nPuedes corregir la cantidad o el SKU; el despacho sigue pendiente.`;
  }
  await saveDraft(db, userId, draft);
  return { message, draft };
}

module.exports = { advanceDispatchPackaging, pendingDispatchPackagingDraft,
  clearDispatchPackagingDraft, parseDeclarations };
