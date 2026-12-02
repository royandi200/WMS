const crypto = require('node:crypto');
const { explicitReferences, referenceKey } = require('./production-order-reference');
const { normalizeProductReference, resolveProductReference } = require('./product-references');
const { roundQty } = require('./production-material-availability');
const { assertDraftEvidence, checkDraftFields, draftInputError } = require('./builderbot-draft-input');

function pickError(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

function normalize(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase().replace(/\s+/gu, ' ').trim();
}

const PICK_QUANTITIES = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };

function structuredPickQuantity(rawText, evidence, value) {
  const literal = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  const word = literal.toLowerCase();
  const quantity = Object.hasOwn(PICK_QUANTITIES, word) ? PICK_QUANTITIES[word]
    : /^\d+(?:[.,]\d+)?$/u.test(literal) ? Number(literal.replace(',', '.')) : NaN;
  if (!Number.isFinite(quantity) || quantity <= 0) return null;
  const token = new RegExp(`(?<![\\p{L}\\p{N}_.,+-])${literal.replace('.', '\\.')}(?![\\p{L}\\p{N}_+-]|[.,]\\d)`, 'gu');
  const message = String(rawText || '').normalize('NFC');
  const fragment = evidence.trim().normalize('NFC');
  // Check token boundaries in the original message, not in a potentially clipped quote.
  for (const { index } of message.matchAll(token)) {
    const start = message.lastIndexOf(fragment, index);
    if (start !== -1 && start + fragment.length >= index + literal.length) return quantity;
  }
  return null;
}

function mentionedPickParts(text) {
  const number = `\\d+|${Object.keys(PICK_QUANTITIES).join('|')}`;
  const tag = new RegExp(`\\bpartida\\s+#?\\s*(${number})(?![\\p{L}\\p{N}_-]|[.,]\\d)`, 'gu');
  return [...new Set([...normalize(text).matchAll(tag)]
    .map(match => PICK_QUANTITIES[match[1]] ?? Number(match[1])))];
}

function structuredPickIntent(params, rawText) {
  const message = 'Dime qué material buscas y si necesitas otra ubicación u otro lote. No cambié las reservas.';
  checkDraftFields(params, ['intencion_alistamiento'], message);
  const intent = params.intencion_alistamiento;
  const fields = ['tipo', 'evidencia'];
  if (intent?.tipo === 'IDENTIFICAR_PARTIDA') fields.push('cantidad');
  else if (intent?.tipo === 'CONSULTAR_REPARTO') fields.push('partida');
  else if (intent?.tipo !== 'DESCARTAR_PROPUESTA') fields.push('producto');
  checkDraftFields(intent, fields, message);
  assertDraftEvidence(rawText, intent.evidencia);
  if (intent.tipo === 'DESCARTAR_PROPUESTA') return { kind: 'discard-proposal' };
  if (intent.tipo === 'IDENTIFICAR_PARTIDA') {
    if (!Object.hasOwn(intent, 'cantidad')) return { kind: 'identify-allocation' };
    const quantity = structuredPickQuantity(rawText, intent.evidencia, intent.cantidad);
    if (quantity === null) throw draftInputError('No pude comprobar la cantidad en tu mensaje. No cambié las reservas.');
    return { kind: 'identify-allocation', quantity };
  }
  if (intent.tipo === 'CONSULTAR_REPARTO') {
    if (!Object.hasOwn(intent, 'partida')) return { kind: 'split-inquiry' };
    const [part, ...others] = mentionedPickParts(rawText);
    if (!Number.isSafeInteger(intent.partida) || intent.partida < 1 || part !== intent.partida || others.length
      || !mentionedPickParts(intent.evidencia).includes(intent.partida)) {
      throw draftInputError('Indica una sola partida con el número del resumen. No cambié las reservas.');
    }
    return { kind: 'split-inquiry', part };
  }
  if (!Object.hasOwn(intent, 'producto')) {
    if (intent.tipo === 'VER_RESUMEN') return { kind: 'review' };
    if (intent.tipo === 'ACLARAR_MATERIAL') return { kind: 'clarify-material' };
    if (intent.tipo === 'ACLARAR') return { kind: 'clarify' };
  }
  const kind = intent.tipo === 'OTRA_UBICACION' ? 'location' : intent.tipo === 'OTRO_LOTE' ? 'lot' : null;
  const reference = typeof intent.producto === 'string' ? intent.producto.trim() : '';
  const words = value => normalize(value).replace(/[^\p{L}\p{N}_-]+/gu, ' ').trim();
  const referenceWords = words(reference);
  if (!kind || !referenceWords || reference.length > 200
    || !(` ${words(intent.evidencia)} `).includes(` ${referenceWords} `)) throw draftInputError(message);
  return { kind, reference };
}

function pickDiscovery(text) {
  const raw = normalize(text);
  const location = /\b(?:de donde mas|otr[oa] (?:ubicacion|lugar|sitio|rack)|en que otr[oa] (?:parte|ubicacion)|(?:donde|de donde) (?:mas )?(?:las? |los? )?(?:puedo |podemos )?(?:sacar|recoger|alist[ao]r))\b/u.test(raw);
  const lot = /\b(?:otr[oa] lote|que lote (?:mas )?puedo usar|(?:no encuentro|no encontre) (?:ese|el) lote)\b/u.test(raw);
  if ((!location && !lot) || pickLocations(raw).length || pickLots(raw).length) return null;
  const missing = /\bno (?:encontre|encuentro|encontramos|encuentran|veo|hay)\s+(?:los?|las?)\s+([^.!?¿,;]+?)(?=\s+(?:donde|en ese|en esa|ahi)\b|[.!?¿,;]|$)/u.exec(raw);
  const subject = /^(?:los?|las?)\s+([^.!?¿,;]+?)\s+(?:(?:si|no)\s+)?(?:estan|estaban|(?:no )?las? encuentro|(?:no )?los? encuentro)\b/u.exec(raw);
  const ofProduct = /\b(?:otr[oa] (?:ubicacion|lugar|sitio|rack|lote)|(?:ubicacion|lote) (?:alternativ[oa]|diferente))\s+(?:para|de)\s+(?:(?:los?|las?)\s+)?([^.!?¿,;]+)/u.exec(raw);
  const collection = /\b(?:sacar|recoger|alistar)\s+(?:los?|las?)\s+([^.!?¿,;]+?)(?=\s+(?:de otro|para esta)\b|[.!?¿,;]|$)/u.exec(raw);
  const reference = (missing?.[1] || subject?.[1] || ofProduct?.[1] || collection?.[1] || '').trim();
  return { kind: location && lot ? 'clarify' : location ? 'location' : 'lot',
    reference: reference === 'lote' ? null : reference || null };
}

function cancelsPickEdit(text) {
  const raw = normalize(text);
  return /^no coincide(?: el lote| la ubicacion)?[.!]?$/u.test(raw)
    || /\b(?:no (?:me )?(?:cambies|modifiques|ajustes) nada|no hagas cambios|dejalo (?:como esta|asi)|deja todo como esta|cancela (?:el cambio|la correccion)|por ahora no)\b/u.test(raw);
}

function incompletePickEdit(text) {
  return /\b(?:cambiame|cambia|corrige|modifica|ajusta)\s+(?:eso|esto|lo de antes|lo otro)\b/u.test(normalize(text));
}

function explicitPickChangeConfirmation(text) {
  return /^(?:si[, ]+)?confirmo\s+(?:el\s+cambio|la\s+correccion)[.!]?$/u.test(normalize(text));
}

function pickAllocationReply(text) {
  const raw = normalize(text).replace(/[.!?]+$/u, '');
  const part = /^(?:(?:la|el)\s+)?(?:partida|fila|renglon)\s*#?\s*(\d+)$/u.exec(raw);
  if (part) return { index: Number(part[1]) - 1 };
  const quantity = /^(?:son\s+)?(?:los?|las?)\s+(\d+(?:[.,]\d+)?|un[oa]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)(?:\s+([^.!?]+))?$/u.exec(raw);
  if (!quantity) return null;
  const reference = (quantity[2] || '').split(/(?:^|\s+)(?:que|de la partida|junt[oa]s?)\b/u)[0].trim();
  return { quantity: PICK_QUANTITIES[quantity[1]] ?? Number(quantity[1].replace(',', '.')),
    reference: /^(?:unidades?|und|g|gramos?|junt[oa]s?)$/u.test(reference) ? '' : reference };
}

function isPickDialogueReply(text) {
  return cancelsPickEdit(text) || incompletePickEdit(text) || explicitPickChangeConfirmation(text)
    || pickAllocationReply(text) !== null;
}

function explicitPickConfirmation(text) {
  const raw = normalize(text);
  const prefix = /^confirmo\s+(?:los\s+)?materiales(?:\s+e\s+inicio\s+de\s+produccion)?(?:\s+(?:de\s+la\s+orden|para|de|orden))?\s+/u;
  const remainder = raw.replace(prefix, '');
  return remainder !== raw && /^(?:o\s*p\s*(?:id|iv|i\s*[dv]|y\s+de)?\s*#?\s*[1-9]\d*|op-\d{8}-\d{6})[.!]?$/u.test(remainder);
}

function isPickCorrection(text) {
  const raw = normalize(text);
  return Boolean(pickDiscovery(raw))
    || /\b(?:correccion|corrijo|corrige|corregir|cambia|cambiar|cambio|modifica|modificar|ajusta|ajustar|ajuste|reparte|divide|partir|no\s+estaban?|no\s+estan|en\s+vez\s+de)\b/u.test(raw)
    || /\b[a-z]{1,5}\s*\d{1,3}\s+y\s+no\s+(?:de\s+)?(?:la\s+)?[a-z]{1,5}\s*\d{1,3}\b/u.test(raw)
    || /\b(?:va|van|queda|quedan|lo\s+(?:pongo|dejo|ubico)|las?\s+(?:pongo|dejo|ubico))\s+(?:para|en|a)\s+(?:la\s+)?(?:ubicacion\s+)?[a-z][a-z0-9-]*\d[a-z0-9-]*[.!]?$/u.test(raw);
}

function isPickReviewIntent(text) {
  return /\b(?:revisa|revisar|confirma|confirmo|confirmar)\s+(?:los\s+)?materiales\b/u.test(normalize(text))
    || /\b(?:alistamiento|materiales)\s+(?:de\s+la\s+)?op\s*(?:id\s*)?\d+/u.test(normalize(text));
}

function isPickSplitInquiry(text) {
  const raw = normalize(text);
  const mentionsSplit = /\b(?:repart(?:ir(?:la|las|lo|los)?|o|e|imos)|divid(?:ir(?:la|las|lo|los)?|o|e|imos)|partir(?:la|las|lo|los)?)\b/u.test(raw);
  const asksHow = /\b(?:como(?:\s+(?:puedo|podemos|debo|se puede|hago para))?|se puede|podemos|que opciones (?:tengo|hay) para|seria posible)\s+(?:lo\s+|la\s+)?(?:repart|divid|partir)/u.test(raw);
  const asksWithoutChange = /\bsin\s+(?:(?:todavia|aun)\s+)?(?:aplicar|confirmar|cambiar|modificar|tocar|afectar)\b/u.test(raw);
  return mentionsSplit && (asksHow || asksWithoutChange);
}

function isPlainPickReview(text) {
  const raw = normalize(text).replace(/^[¿¡]+|[.!?]+$/gu, '').trim();
  return /^(?:revisa|revisar|muestra|muestrame|ensename|consulta|quiero ver)\s+(?:(?:los|el)\s+)?(?:materiales|alistamiento|resumen|(?:que|lo que)\s+(?:quedo|esta|tengo)\s+reservad[oa]s?)(?:\s+(?:(?:de|para)\s+)?(?:(?:la|esta)\s+)?(?:op(?:\s*(?:id\s*)?\d+|-\d{8}-\d{6})|orden(?:\s+\d+)?|produccion))?$/u.test(raw);
}

function pickOptionNumber(text) {
  const raw = normalize(text).replace(/[.!?]+$/u, '').trim();
  // Igual que el cierre de OP: «7» solo también elige la opción mostrada. El
  // enrutamiento solo lo usa cuando hay una selección de lote pendiente.
  const numbered = /^(?:(?:la|el)\s+)?(?:(?:opcion|alternativa|lote|numero)\s*(?:numero\s*)?#?\s*)?(\d{1,2})$/u.exec(raw);
  if (numbered) return Number(numbered[1]);
  const spoken = /^(?:(?:la|el)\s+)?(?:opcion|alternativa|lote|numero)\s+(uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)$/u.exec(raw);
  if (spoken) return PICK_QUANTITIES[spoken[1]];
  const ordinals = { primera: 1, primero: 1, segunda: 2, segundo: 2,
    tercera: 3, tercero: 3, cuarta: 4, cuarto: 4, quinta: 5, quinto: 5 };
  const ordinal = /^(?:la|el)\s+(primera|primero|segunda|segundo|tercera|tercero|cuarta|cuarto|quinta|quinto)(?:\s+opcion|\s+lote)?$/u.exec(raw);
  return ordinal ? ordinals[ordinal[1]] : null;
}

function parsePendingChoice(value) {
  if (!value) return null;
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch { return null; }
}

function displayExpiry(value) {
  if (!value) return 'sin vencimiento registrado';
  const date = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  return date;
}

function allocationCandidates(rows, allocationIds) {
  return rows.filter(row => allocationIds.includes(Number(row.id))).map(row =>
    `Partida ${rows.indexOf(row) + 1}: ${row.producto}: ${roundQty(row.cantidad_reservada)} ${row.unidad || 'und'} | ${row.ubicacion || 'sin ubicación'} | lote ${row.lote}`);
}

function choicePrompt(choice, rows) {
  if (choice.kind === 'material') {
    const labels = choice.materials.map(material => `«${material.label}»`);
    return `¿Qué material quieres revisar primero: ${labels.join(' o ')}?\nResponde solo con el nombre. No cambié las reservas.`;
  }
  if (choice.kind === 'allocation') {
    return [choice.reason, '', ...allocationCandidates(rows, choice.allocationIds),
      '', 'Puedes decir la cantidad si distingue una sola partida, o indicar «partida N». No cambié las reservas.'].join('\n');
  }
  const index = rows.findIndex(row => Number(row.id) === Number(choice.allocationId));
  const selected = rows[index];
  if (!selected) return 'La partida cambió. Pide de nuevo el resumen de alistamiento; no se cambiaron reservas.';
  const partHeader = `🔎 Partida ${index + 1}: ${selected.producto} (${selected.sku}), ${roundQty(selected.cantidad_reservada)} ${selected.unidad || 'und'}.`;
  if (choice.confirmOnly) {
    const [option] = choice.options;
    return [`Única alternativa: ${choice.location} | lote ${option.lot} | vence ${displayExpiry(option.expiry)}.`,
      '', partHeader, `Reserva actual: ${selected.ubicacion} | lote ${selected.lote}.`,
      '', 'Verifica la ubicación y el lote. Responde «Confirmo el cambio» si coinciden o «No coincide» si son distintos.',
      'Aún no cambié la reserva ni se inició producción.'].join('\n');
  }
  const choosingLocation = choice.kind === 'location';
  return [
    choosingLocation
      ? 'Elige la ubicación donde encontraste esta partida (cada opción tiene al menos un lote con saldo suficiente):'
      : `Para la ubicación ${choice.location}, elige el lote que verificaste físicamente:`,
    '', partHeader,
    `Actual: lote ${selected.lote} | ubicación ${selected.ubicacion || 'sin ubicación'}.`,
    '',
    ...choice.options.map((option, number) => choosingLocation
      ? `${number + 1}. Ubicación ${option.location} | ${option.lotCount} ${option.lotCount === 1 ? 'lote apto' : 'lotes aptos'} | saldo máximo en un lote: ${roundQty(option.available)} ${selected.unidad || 'und'}`
      : `${number + 1}. Lote ${option.lot} | disponible ${roundQty(option.available)} ${selected.unidad || 'und'} | vence ${displayExpiry(option.expiry)}`),
    '', choosingLocation
      ? 'Elige por número. Después verás el lote para cotejarlo antes de cambiar la reserva.'
      : 'Cuando lo cotejes, elige por número. No necesitas dictar el lote.',
    'Aún no cambié la reserva ni se inició producción.',
  ].join('\n');
}

function allocationFingerprint(rows) {
  const canonical = [...rows].sort((a, b) => Number(a.id) - Number(b.id))
    .map(row => [Number(row.id), Number(row.stock_id),
    String(row.lote), Number(row.ubicacion_id), roundQty(row.cantidad_reservada)]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function pendingPickReview(db, userId, { lock = false } = {}) {
  const [rows] = await db.execute(
    `SELECT orden_produccion_id AS order_id, huella, seleccion_pendiente AS choice_json
       FROM produccion_alistamiento_revisiones
      WHERE usuario_id = ? AND expira_en > NOW() LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [userId]
  );
  return rows[0] ? { ...rows[0], choice: parsePendingChoice(rows[0].choice_json) } : null;
}

function reviewedPickChoice(review, orderId, fingerprint) {
  return review?.choice && Number(review.order_id) === Number(orderId)
    && review.huella === fingerprint && Number(review.choice.expiresAt) > Date.now() ? review.choice : null;
}

async function recentPickNotificationReference(db, from) {
  if (!from) return null;
  const [notices] = await db.execute(
    `SELECT evento FROM notificaciones_salida
      WHERE destinatario = ? AND estado = 'ENVIADA'
        AND evento LIKE 'production_released:%'
        AND creado_en >= DATE_SUB(NOW(), INTERVAL 2 HOUR)
      ORDER BY id DESC LIMIT 20`, [from]
  );
  const ids = [...new Set(notices.map(row => referenceKey(String(row.evento || '').split(':')[1]))
    .filter(Boolean))];
  return ids.length === 1 ? ids[0] : null;
}

async function loadAllocations(db, orderId, lock = false) {
  const [rows] = await db.execute(
    `SELECT pml.id, pml.produccion_material_id, pml.stock_id, pml.lote,
            pml.ubicacion_id, pml.cantidad_reservada, pm.producto_id, pm.unidad,
            s.bodega_id, p.siigo_code AS sku, p.nombre AS producto,
            u.codigo AS ubicacion
       FROM produccion_material_lotes pml
       JOIN produccion_materiales pm ON pm.id = pml.produccion_material_id
       JOIN stock s ON s.id = pml.stock_id
       JOIN productos p ON p.id = pm.producto_id
       LEFT JOIN ubicaciones u ON u.id = pml.ubicacion_id
      WHERE pm.orden_produccion_id = ?
      ORDER BY pml.id${lock ? ' FOR UPDATE' : ''}`, [orderId]
  );
  return rows;
}

function pickSummary(order, rows, note = '', { choicePending = false } = {}) {
  const lines = [
    ...(note ? [note, ''] : []),
    `🏭 *Revisa el alistamiento de OP ID ${order.id} | ${order.codigo_orden}*`,
    `Producto terminado: ${order.producto_nombre} (${order.producto_sku}).`,
    '', '*Materiales reservados*',
    ...rows.flatMap((row, index) => [
      `${index + 1}. *${row.producto}* (${row.sku}): ${roundQty(row.cantidad_reservada)} ${row.unidad || 'und'}`,
      `   Lote: ${row.lote} | ubicación: ${row.ubicacion || 'sin ubicación'}`,
    ]),
    '', 'Verifica físicamente cada partida. Para corregir, indica el material o «partida N». La ubicación es de donde recoges el material; no indica un traslado.',
    choicePending
      ? 'Hay una corrección pendiente. Resuelve esa propuesta o cancélala antes de confirmar materiales.'
      : `Si *todo el resumen* está correcto, responde exactamente: *Confirmo materiales OP ID ${order.id}*.`,
    'Hasta esa confirmación no se consumen materiales ni se inicia la OP.',
  ];
  return lines.join('\n');
}

function pickFeedback(order, note, short = false) {
  return `${note}\n\n*${short ? `OP ${order.id}` : `OP ID ${order.id} | ${order.codigo_orden}`}*`;
}

function mentionedOrderId(text) {
  const fuzzy = [...normalize(text).matchAll(/\bo\s*p\s*(?:iv|i\s*[dv]|y\s+de)\s*#?\s*([1-9]\d*)\b/gu)]
    .map(match => Number(match[1]));
  const ids = [...new Set([...explicitReferences(text).map(referenceKey), ...fuzzy].filter(Boolean))];
  if (ids.length > 1) throw pickError('Mencionaste varias OP. Indica solo una; no se inició producción.');
  return ids[0] || null;
}

function pickLocations(text) {
  const raw = normalize(text).replace(/\b([a-z]{1,5})\s+(\d{1,3})\b/gu, '$1$2');
  // Una transcripción puede conservar solo «A10 y no de la A14».
  // La segunda ubicación es la anterior; la primera es la corrección.
  const reversed = /\b([a-z]{1,5}\d{1,3})\s+y\s+no\s+(?:de\s+)?(?:la\s+)?([a-z]{1,5}\d{1,3})\b/u.exec(raw);
  if (reversed) return [reversed[2].toUpperCase(), reversed[1].toUpperCase()];
  const direct = [...raw.matchAll(/\b(?:ubicacion\s*(?:(?:correcta|nueva|es)\s*)?[:\-]?\s*|(?:en|para|a)\s+(?:la\s+)?(?:ubicacion\s*)?)([a-z][a-z0-9-]*\d[a-z0-9-]*)\b/gu)]
    .map(match => match[1].toUpperCase());
  if (direct.length) return direct;
  const natural = /\bubicacion(?: correcta)?\s+de\s+(?:los?|las?)\s+.+?\s+(?:es|fue|queda)\s+([a-z][a-z0-9-]*\d[a-z0-9-]*)\b/u.exec(raw);
  return natural ? [natural[1].toUpperCase()] : [];
}

function pickLots(text, { splitPart = false } = {}) {
  // «lote de 00006-TRP» nombra el SKU que se quiere corregir, no un lote nuevo.
  // «del lote R5» identifica el origen; tampoco es el lote de destino.
  const raw = normalize(text);
  return [...raw.matchAll(/\blote\s+(?:(?:es|fue|correcto|nuevo)\s+)?([a-z0-9]+(?:-[a-z0-9]+)+|[a-z]*\d+[a-z0-9]*)\b/gu)]
    .filter(match => splitPart || !/\b(?:de|del|desde)(?:\s+el)?\s+$/u.test(raw.slice(0, match.index)))
    .map(match => match[1].toUpperCase());
}

function parseSplit(text, oldQuantity) {
  const raw = normalize(text);
  const marker = /\b(?:reparte|divide|partir)\s+partida\s+\d+\s*:\s*/u.exec(raw)
    || /\bpartida\s+\d+\s*:\s*(?=\d)/u.exec(raw);
  if (!marker) return null;
  const body = raw.slice(marker.index + marker[0].length);
  const pieces = body.split(/\s+y\s+(?=\d)|\s*;\s*/u).filter(Boolean);
  if (pieces.length < 2) return null;
  const segments = pieces.map(piece => {
    const amount = /^(\d+(?:[.,]\d+)?)\s*(?:und|unidades?|g|gramos?)?\b/u.exec(piece);
    const location = pickLocations(piece).at(-1);
    const lot = pickLots(piece, { splitPart: true }).at(-1) || null;
    if (!amount || !location) throw pickError('Para repartir, indica cantidad y ubicación de cada parte. No cambié las reservas.');
    return { quantity: roundQty(Number(amount[1].replace(',', '.'))), location, lot };
  });
  if (segments.some(item => !Number.isFinite(item.quantity) || item.quantity <= 0)
    || roundQty(segments.reduce((sum, item) => sum + item.quantity, 0)) !== roundQty(oldQuantity)) {
    throw pickError(`Las partes deben sumar ${roundQty(oldQuantity)}. No cambié las reservas.`);
  }
  return segments;
}

function correctionProductReference(text) {
  const raw = normalize(text).replace(/[.!?]+$/u, '').trim();
  const destination = '[a-z][a-z0-9-]*\\d[a-z0-9-]*';
  const field = /\b(?:lote|ubicacion)(?:\s+(?:correcta|nueva))?\s+(?:de|del)\s+(.+)$/u.exec(raw);
  const motion = /^(?:(?:correccion|corrijo|corrige|cambia|cambio|modifica|ajusta)\b\s*[,;:-]?\s*)?(?:(?:el|la|los|las)\s+)?(.+?)\s+(?:no\s+)?(?:estaban?|estan|salen?|va|van|queda|quedan|se\s+sacan)\b/u.exec(raw);
  const sourced = /^(?:(?:correccion|corrijo|corrige|cambia|cambio|modifica|ajusta)\b\s*[,;:-]?\s*)?(?:(?:el|la|los|las)\s+)?(.+?)\s+(?:del|desde\s+el)\s+lote\b/u.exec(raw);
  const direct = new RegExp(`^(?:(?:correccion|corrijo|corrige|cambia|cambio|modifica|ajusta)\\b\\s*[,;:-]?\\s*)?(?:(?:el|la|los|las)\\s+)?(.+?)\\s+(?:a|en|para)\\s+(?:la\\s+)?(?:ubicacion\\s+)?${destination}$`, 'u').exec(raw);
  const command = /^(?:(?:correccion|corrijo)\b\s*[,;:-]?\s*)?(?:(?:quiero|necesito)\s+)?(?:cambia|cambiar|corrige|corregir|modifica|modificar|ajusta|ajustar)\s+(?:(?:el|la|los|las)\s+)?(.+)$/u.exec(raw);
  let reference = field?.[1] || motion?.[1] || sourced?.[1] || direct?.[1] || command?.[1] || null;
  if (!reference) return null;
  reference = reference.replace(new RegExp(`\\s+(?:a|en|para|es|fue)\\s+(?:la\\s+)?(?:ubicacion\\s+)?${destination}$`, 'u'), '')
    .replace(new RegExp(`\\s+(?:desde|de|antes\\s+en)\\s+(?:la\\s+)?(?:ubicacion\\s+)?${destination}$`, 'u'), '')
    .replace(/\s+(?:del|desde\s+el)\s+lote\s+[a-z0-9][a-z0-9._-]*$/u, '')
    .replace(/\s+(?:ubicacion|lote)(?:\s+(?:correcta|nuevo|nueva))?$/u, '')
    .replace(/^(?:(?:de|del)\s+)?(?:el|la|los|las)\s+/u, '')
    .trim();
  return /^(?:va|van|queda|quedan|lote|ubicacion|partida|materiales?|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)$/u.test(reference)
    ? null : reference || null;
}

function uniqueProductAllocation(rows, productId, reference, text) {
  const matching = rows.filter(row => Number(row.producto_id) === Number(productId));
  if (matching.length === 1) return matching[0];
  if (matching.length > 1) {
    const raw = normalize(text);
    const sourceLot = /\b(?:del|desde\s+el)\s+lote\s+([a-z0-9][a-z0-9._-]*)\b/u.exec(raw)?.[1];
    const sourceLocation = /\b(?:desde|antes\s+en|estaba\s+en|estaban\s+en)\s+(?:la\s+)?(?:ubicacion\s+)?([a-z][a-z0-9-]*\d[a-z0-9-]*)\b/u.exec(raw)?.[1];
    const identified = matching.filter(row => (!sourceLot || normalize(row.lote) === sourceLot)
      && (!sourceLocation || normalize(row.ubicacion) === sourceLocation));
    if ((sourceLot || sourceLocation) && identified.length === 1) return identified[0];
    const numbers = matching.map(row => rows.indexOf(row) + 1).join(', ');
    const reason = `${reference} tiene ${matching.length} partidas (${numbers}). Indica cuál corriges.`;
    throw Object.assign(pickError(`${reason} Indica «partida N» o el lote y ubicación actuales. No cambié las reservas.`),
      { reason, allocationIds: matching.map(row => Number(row.id)) });
  }
  return null;
}

async function selectedAllocation(db, rows, text, naturalReference) {
  const index = /\b(?:partida|fila|renglon|numero)\s*#?\s*(\d+)\b/u.exec(normalize(text));
  if (index) {
    const selected = rows[Number(index[1]) - 1];
    if (!selected) throw pickError(`No existe la partida ${index[1]} de esta OP. No cambié las reservas.`);
    return selected;
  }
  const mentionedSkus = [...new Map(rows.filter(row => new RegExp(`(?<![a-z0-9-])${normalize(row.sku).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![a-z0-9-])`, 'u')
    .test(normalize(text))).map(row => [Number(row.producto_id), row])).values()];
  if (mentionedSkus.length > 1) throw pickError('Mencionaste varios SKU. Indica solo el producto o la partida que quieres corregir; no cambié las reservas.');
  if (mentionedSkus.length === 1) {
    return uniqueProductAllocation(rows, mentionedSkus[0].producto_id,
      `${mentionedSkus[0].producto} (${mentionedSkus[0].sku})`, text);
  }
  const productPhrase = naturalReference || correctionProductReference(text);
  if (productPhrase) {
    try {
      const product = await resolveProductReference(db, productPhrase,
        { productIds: [...new Set(rows.map(row => Number(row.producto_id)))],
          allowContextualPartial: true, allowScopedApproximate: true });
      return uniqueProductAllocation(rows, product.id, `${product.nombre} (${product.siigo_code})`, text);
    } catch (error) {
      if (error.code === 'PRODUCT_REFERENCE_AMBIGUOUS') throw pickError(`${error.message} No cambié las reservas.`);
      if (error.code !== 'PRODUCT_REFERENCE_NOT_FOUND') throw error;
      throw pickError(`No identifiqué «${productPhrase}» entre los materiales de esta OP. Indica el SKU o la partida; no cambié las reservas.`);
    }
  }
  const locations = pickLocations(text);
  if (locations.length > 1) {
    const matching = rows.filter(row => row.ubicacion?.toUpperCase() === locations[0]);
    if (matching.length === 1) return matching[0];
    if (matching.length > 1) {
      const numbers = matching.map(row => rows.indexOf(row) + 1).join(' y ');
      throw pickError(`En ${locations[0]} hay varias partidas (${numbers}). Di cuál quieres corregir, por ejemplo «corrección: partida ${rows.indexOf(matching[0]) + 1}, ubicación ${locations.at(-1)}». No cambié las reservas.`);
    }
  }
  if (rows.length === 1) return rows[0];
  throw pickError('No identifiqué una sola partida. Di «corrección: partida N, ubicación A10» usando el número del resumen. No cambié las reservas.');
}

async function resolveClarifiedAllocation(db, rows, choice, reply) {
  const candidates = rows.filter(row => choice.allocationIds.includes(Number(row.id)));
  if (Object.hasOwn(reply, 'index')) {
    return candidates.find(row => row === rows[reply.index]) || null;
  }
  if (reply.reference) {
    try {
      const product = await resolveProductReference(db, reply.reference, {
        productIds: [...new Set(rows.map(row => row.producto_id))], allowContextualPartial: true,
      });
      if (!candidates.every(row => Number(row.producto_id) === Number(product.id))) return null;
    } catch (error) {
      if (['PRODUCT_REFERENCE_AMBIGUOUS', 'PRODUCT_REFERENCE_NOT_FOUND'].includes(error.code)) return null;
      throw error;
    }
  }
  const matching = candidates.filter(row => roundQty(row.cantidad_reservada) === reply.quantity);
  return matching.length === 1 ? matching[0] : null;
}

async function replacementStock(db, row, segment) {
  const lot = segment.lot || row.lote;
  const [options] = await db.execute(
    `SELECT s.id, s.lote, s.ubicacion_id, s.cantidad, s.reservada,
            u.codigo AS ubicacion, l.status, COALESCE(l.expiry_date, s.fecha_venc) AS vence
       FROM stock s
       JOIN lots l ON l.lpn = s.lote AND l.product_id = s.producto_id
       JOIN ubicaciones u ON u.id = s.ubicacion_id AND u.activa = 1
       JOIN bodegas b ON b.id = s.bodega_id AND b.activa = 1
      WHERE s.producto_id = ? AND s.bodega_id = ? AND UPPER(s.lote) = UPPER(?)
        AND (? IS NULL OR UPPER(u.codigo) = UPPER(?))
        AND (? IS NULL OR s.id = ?)
        AND (COALESCE(l.expiry_date, s.fecha_venc) IS NULL
             OR COALESCE(l.expiry_date, s.fecha_venc) >= CURDATE())
      ORDER BY s.id FOR UPDATE`,
    [row.producto_id, row.bodega_id, lot, segment.location || null, segment.location || null,
      segment.stockId || null, segment.stockId || null]
  );
  const usable = options.filter(option => option.status === 'DISPONIBLE');
  if (!usable.length) throw pickError(`No hay saldo registrado y disponible de ${row.producto} del lote ${lot}${segment.location ? ` en ${segment.location}` : ''}. No cambié las reservas. Si físicamente está allí, concilia su ubicación en inventario antes de iniciar la OP.`);
  if (usable.length > 1) throw pickError(`El lote ${lot} está en varias ubicaciones. Indica la ubicación de destino; no cambié las reservas.`);
  return usable[0];
}

async function locationLotChoices(db, row, location) {
  const [options] = await db.execute(
    `SELECT s.id, s.lote, s.ubicacion_id, s.cantidad, s.reservada,
            u.codigo AS ubicacion, l.status, COALESCE(l.expiry_date, s.fecha_venc) AS vence
       FROM stock s
       JOIN lots l ON l.lpn = s.lote AND l.product_id = s.producto_id
       JOIN ubicaciones u ON u.id = s.ubicacion_id AND u.activa = 1
       JOIN bodegas b ON b.id = s.bodega_id AND b.activa = 1
      WHERE s.producto_id = ? AND s.bodega_id = ?
        AND (? IS NULL OR UPPER(u.codigo) = UPPER(?))
        AND (COALESCE(l.expiry_date, s.fecha_venc) IS NULL
             OR COALESCE(l.expiry_date, s.fecha_venc) >= CURDATE())
      ORDER BY COALESCE(l.expiry_date, s.fecha_venc), s.lote, s.id FOR UPDATE`,
    [row.producto_id, row.bodega_id, location || null, location || null]
  );
  const available = options.filter(option => option.status === 'DISPONIBLE').map(option => ({
    stockId: Number(option.id), lot: option.lote, location: option.ubicacion,
    available: roundQty(Number(option.cantidad) - Number(option.reservada)
      + (Number(option.id) === Number(row.stock_id) ? Number(row.cantidad_reservada) : 0)),
    expiry: option.vence instanceof Date ? option.vence.toISOString().slice(0, 10)
      : (option.vence ? String(option.vence).slice(0, 10) : null),
  })).filter(option => option.available > 0);
  return { eligible: available.filter(option => option.available + 0.0001
    >= Number(row.cantidad_reservada)), partial: available };
}

function newPickChoice(kind, fields) {
  return { kind, ...fields, expiresAt: Date.now() + 15 * 60 * 1000 };
}

function allocationClarification(error, kind) {
  return newPickChoice('allocation', { kindToOffer: kind, reason: error.reason,
    allocationIds: error.allocationIds });
}

function otherCoordinatedReferences(text, chosen) {
  const named = normalizeProductReference(chosen);
  const containsChosen = value => (` ${normalizeProductReference(value)} `).includes(` ${named} `);
  const peers = new Set();
  for (const sentence of normalize(text).split(/[.!?¿;]+/u)) {
    const parts = sentence.split(/\s+(?:y|ni|o)\s+/u);
    if (parts.length < 2 || !parts.some(containsChosen)) continue;
    for (const part of parts.filter(value => !containsChosen(value))) {
      if (/^no\s+(?:los?|las?)\s+/u.test(part.trim())) continue;
      const reference = part.trim().replace(/^.*?\b(?:los?|las?)\s+/u, '')
        .split(/\s+(?:en|para|porque|donde|que)\b/u)[0].trim();
      if (reference && reference.length <= 120) peers.add(reference);
    }
  }
  return [...peers].slice(0, 4);
}

function pickedMaterial(choice, text) {
  if (choice?.kind !== 'material') return null;
  const bareName = value => normalize(value).replace(/^[¿¡]+|[.!?]+$/gu, '').replace(/^(?:los?|las?)\s+/u, '');
  const reply = bareName(text);
  const matches = choice.materials.filter(material => bareName(material.label) === reply);
  return matches.length === 1 ? matches[0] : null;
}

async function offerStructuredPickIntent(db, rows, intent, rawText) {
  const lookup = { productIds: [...new Set(rows.map(row => row.producto_id))], allowContextualPartial: true };
  let product;
  try {
    product = await resolveProductReference(db, intent.reference, lookup);
  } catch (error) {
    if (error.code === 'PRODUCT_REFERENCE_AMBIGUOUS') throw pickError(`${error.message} No cambié las reservas.`);
    if (error.code === 'PRODUCT_REFERENCE_NOT_FOUND') {
      throw pickError('¿Qué material quieres revisar? Dime el nombre tal como aparece en el resumen. No cambié las reservas.');
    }
    throw error;
  }
  const chooseMaterial = () => Object.assign(pickError('Mencionaste varios materiales. ¿Cuál quieres revisar primero? No cambié las reservas.'),
    { resolvedKind: 'clarify-material' });
  const materials = new Map([[Number(product.id), { productId: Number(product.id), label: intent.reference }]]);
  for (const reference of otherCoordinatedReferences(rawText, intent.reference)) {
    let other;
    try {
      other = await resolveProductReference(db, reference, lookup);
    } catch (error) {
      if (error.code === 'PRODUCT_REFERENCE_NOT_FOUND') continue;
      if (error.code !== 'PRODUCT_REFERENCE_AMBIGUOUS') throw error;
      throw chooseMaterial();
    }
    if (!materials.has(Number(other.id))) materials.set(Number(other.id), { productId: Number(other.id), label: reference });
  }
  if (materials.size > 1) return newPickChoice('material', { materials: [...materials.values()], kindToOffer: intent.kind });
  return offerProductPick(db, rows, product, intent.kind);
}

async function offerProductPick(db, rows, product, kind) {
  let selected;
  try {
    selected = uniqueProductAllocation(rows, product.id, `${product.nombre} (${product.siigo_code})`, '');
  } catch (error) {
    if (error.allocationIds) return allocationClarification(error, kind);
    throw error;
  }
  if (!selected) throw pickError('Ese material no pertenece a la revisión actual. No cambié las reservas.');
  return offerPickAlternatives(db, selected, kind);
}

async function missingMaterialChoice(db, rows, text) {
  const clause = /\bno (?:encontre|encuentro|encontramos|veo)\s+([^.!?¿;]+)/u.exec(normalize(text));
  const mentions = clause?.[1].split(/\s+(?:ni|y|o)\s+/u) || [];
  if (mentions.length < 2 || mentions.length > 5) return null;
  const lookup = { productIds: [...new Set(rows.map(row => row.producto_id))], allowContextualPartial: true };
  const materials = new Map();
  for (const mention of mentions) {
    const reference = mention.trim().replace(/^(?:los?|las?)\s+/u, '').split(/\s+(?:en|donde)\b/u)[0];
    if (!reference || reference.length > 120) continue;
    try {
      const product = await resolveProductReference(db, reference, lookup);
      if (!materials.has(Number(product.id))) materials.set(Number(product.id), { productId: Number(product.id), label: reference });
    } catch (error) {
      if (!['PRODUCT_REFERENCE_NOT_FOUND', 'PRODUCT_REFERENCE_AMBIGUOUS'].includes(error.code)) throw error;
    }
  }
  if (materials.size < 2) return null;
  const kind = pickDiscovery(text)?.kind ?? (/\bdonde mas (?:puedo |podemos )?(?:mirar|buscar|encontrar)\b/u.test(normalize(text)) ? 'location' : null);
  return newPickChoice('material', { materials: [...materials.values()], kindToOffer: kind === 'clarify' ? null : kind });
}

async function offerPickAlternatives(db, selected, kind, targetLocation) {
  if (kind === 'location') {
    const found = await locationLotChoices(db, selected, null);
    const byLocation = new Map();
    for (const option of found.eligible) {
      if (option.location === selected.ubicacion) continue;
      const current = byLocation.get(option.location) || {
        location: option.location, lots: new Map(), available: 0,
      };
      current.lots.set(option.stockId, option);
      current.available = Math.max(current.available, option.available);
      byLocation.set(option.location, current);
    }
    if (byLocation.size === 1) {
      const [{ location, lots }] = byLocation.values();
      return newPickChoice('lot', { allocationId: selected.id, location, options: [...lots.values()],
        searchKind: kind, confirmOnly: lots.size === 1 });
    }
    const options = [...byLocation.values()].map(({ location, lots, available }) => ({
      location, lotCount: lots.size, available,
    })).sort((a, b) => a.location.localeCompare(b.location, 'es', { numeric: true }));
    if (!options.length) throw pickError(`No hay otra ubicación registrada con un lote disponible de ${selected.producto} que cubra ${roundQty(selected.cantidad_reservada)} ${selected.unidad || 'und'}. No cambié las reservas.`);
    return newPickChoice('location', { allocationId: selected.id, options });
  }
  const location = targetLocation || selected.ubicacion?.toUpperCase();
  if (!location) throw pickError('La partida no tiene ubicación registrada. Indica la nueva ubicación; no cambié las reservas.');
  const found = await locationLotChoices(db, selected, location);
  const isAlternative = option => kind !== 'lot' || option.stockId !== Number(selected.stock_id);
  const options = found.eligible.filter(isAlternative);
  if (!options.length) {
    const highest = Math.max(0, ...found.partial.filter(isAlternative).map(option => option.available));
    throw pickError(`No hay ${kind === 'lot' ? 'otro ' : 'un '}lote disponible de ${selected.producto} en ${location} con saldo suficiente para ${roundQty(selected.cantidad_reservada)} ${selected.unidad || 'und'}${highest ? `; el mayor saldo por lote es ${highest}` : ''}. No cambié las reservas.${highest ? ' Si hay saldos parciales, divide la partida o concilia inventario.' : ''}`);
  }
  return newPickChoice('lot', { allocationId: selected.id, location, options, searchKind: kind });
}

async function refreshPickAlternatives(db, selected, kind, location, rows) {
  const reason = 'El saldo o la disponibilidad cambió. No cambié la reserva.';
  try {
    const choice = await offerPickAlternatives(db, selected, kind, location);
    return { pendingChoice: choice, note: `${reason} Revisa las alternativas actualizadas.\n\n${choicePrompt(choice, rows)}` };
  } catch (error) {
    if (error.status !== 409) throw error;
    return { pendingChoice: null, note: `${reason}\n${error.message}` };
  }
}

async function correctAllocation(db, rows, text) {
  const raw = normalize(text);
  const discovery = pickDiscovery(raw);
  const location = pickLocations(raw).at(-1) || null;
  const lot = pickLots(raw).at(-1) || null;
  const wantsAnotherLot = discovery?.kind === 'lot' || /\b(?:otro|diferente|distinto)\s+lote\b|\b(?:elegir|escoger|cambia|cambiar|corrige|corregir|modifica|modificar|ajusta|ajustar)\s+(?:(?:de|un|el)\s+)?(?:otro\s+)?lote\b|\blote\s+(?:no\s+es\s+(?:(?:este|ese|el)\s+)?correcto|no\s+es\s+(?:este|ese)|incorrecto|equivocado|esta\s+mal)\b|\b(?:lotes\s+disponibles|cambio\s+(?:de\s+)?lote)\b/u.test(raw);
  const wantsAnotherLocation = !location && !lot && (discovery?.kind === 'location' || /\bubicacion\b/u.test(raw));
  if (discovery?.kind === 'clarify' || (wantsAnotherLocation && wantsAnotherLot)) {
    throw pickError('¿Quieres buscar otro lugar para recoger el material, o cambiar el lote en el mismo lugar? No cambié las reservas.');
  }
  const kind = wantsAnotherLocation ? 'location' : wantsAnotherLot ? 'lot' : null;
  let selected;
  try {
    selected = await selectedAllocation(db, rows, text, discovery?.reference);
  } catch (error) {
    if (!location && !lot && kind && error.allocationIds) {
      return { choice: allocationClarification(error, kind) };
    }
    throw error;
  }
  const segments = parseSplit(text, selected.cantidad_reservada);
  const desired = segments || [{ quantity: roundQty(selected.cantidad_reservada), location, lot }];
  if (!segments && !location && !lot && kind) {
    return { choice: await offerPickAlternatives(db, selected, kind) };
  }
  if (!segments && !lot && location && (wantsAnotherLot || location !== selected.ubicacion?.toUpperCase())) {
    return { choice: await offerPickAlternatives(db, selected, wantsAnotherLot ? 'lot' : 'location-lots', location) };
  }
  if (!segments && !location && !lot) {
    throw pickError('¿Quieres recoger la partida en otra ubicación o usar otro lote? No cambié las reservas.');
  }
  return applyAllocation(db, selected, desired);
}

async function applyAllocation(db, selected, desired) {
  const resolved = [];
  for (const segment of desired) resolved.push({ ...segment,
    stock: await replacementStock(db, selected, segment) });
  if (new Set(resolved.map(part => Number(part.stock.id))).size !== resolved.length) {
    throw pickError('Dos partes apuntan al mismo lote y ubicación. Indica el total en una sola partida; no cambié las reservas.');
  }
  const totals = new Map();
  for (const part of resolved) {
    const current = totals.get(part.stock.id) || { stock: part.stock, quantity: 0 };
    current.quantity = roundQty(current.quantity + part.quantity);
    totals.set(part.stock.id, current);
  }
  for (const { stock, quantity } of totals.values()) {
    const available = roundQty(Number(stock.cantidad) - Number(stock.reservada)
      + (Number(stock.id) === Number(selected.stock_id) ? Number(selected.cantidad_reservada) : 0));
    if (available + 0.0001 < quantity) throw pickError(
      `En ${stock.ubicacion} del lote ${stock.lote} solo hay ${available} disponibles para esta corrección; se requieren ${quantity}. No cambié las reservas.`
    );
  }
  const [released] = await db.execute(
    `UPDATE stock SET reservada = reservada - ?, actualizado_en = NOW()
      WHERE id = ? AND reservada >= ?`,
    [selected.cantidad_reservada, selected.stock_id, selected.cantidad_reservada]
  );
  if (released.affectedRows !== 1) throw pickError('La reserva original cambió; vuelve a revisar la OP.');
  for (const { stock, quantity } of totals.values()) {
    const [reserved] = await db.execute(
      `UPDATE stock SET reservada = reservada + ?, actualizado_en = NOW()
        WHERE id = ? AND (cantidad - reservada) >= ?`, [quantity, stock.id, quantity]
    );
    if (reserved.affectedRows !== 1) throw pickError('El saldo cambió durante la corrección; no se modificó la reserva.');
  }
  for (const [index, part] of resolved.entries()) {
    if (index === 0) {
      await db.execute(
        `UPDATE produccion_material_lotes
            SET stock_id = ?, lote = ?, ubicacion_id = ?, cantidad_reservada = ?
          WHERE id = ?`,
        [part.stock.id, part.stock.lote, part.stock.ubicacion_id, part.quantity, selected.id]
      );
    } else {
      await db.execute(
        `INSERT INTO produccion_material_lotes
           (produccion_material_id, stock_id, lote, ubicacion_id, cantidad_reservada, creado_en)
         VALUES (?, ?, ?, ?, ?, NOW())`,
        [selected.produccion_material_id, part.stock.id, part.stock.lote,
          part.stock.ubicacion_id, part.quantity]
      );
    }
  }
  return { selected, resolved };
}

async function previewPickSplit({ db, userId, rawText }) {
  const active = await pendingPickReview(db, userId);
  const explicitId = mentionedOrderId(rawText);
  return previewReviewedPickSplit(db, active, explicitId, rawText);
}

async function previewReviewedPickSplit(db, active, explicitId, rawText, intent = null) {
  if (!active || (explicitId && explicitId !== Number(active.order_id))) {
    return { message: 'Revisa primero los materiales de la OP que quieres repartir. No cambié las reservas.' };
  }
  const [orders] = await db.execute(
    `SELECT id, estado, fase FROM ordenes_produccion WHERE id = ? LIMIT 1`, [active.order_id]
  );
  const order = orders[0];
  if (order?.estado !== 'APROBADA' || order.fase !== 'F0') {
    return { message: 'La OP de tu revisión ya no está disponible para alistamiento. No cambié las reservas.' };
  }
  const rows = await loadAllocations(db, order.id);
  const fingerprint = allocationFingerprint(rows);
  if (active.huella !== fingerprint) {
    return { message: `Las reservas cambiaron. Pide «Revisa materiales OP ID ${order.id}» antes de consultar el reparto.` };
  }
  try {
    let selected;
    if (intent) {
      const choice = reviewedPickChoice(active, order.id, fingerprint);
      if (intent.part !== undefined) {
        selected = rows[intent.part - 1];
        if (!selected) throw pickError(`No existe la partida ${intent.part} de esta OP.`);
      } else {
        selected = rows.find(row => Number(row.id) === Number(choice?.allocationId))
          || (rows.length === 1 ? rows[0] : null);
        if (selected && mentionedPickParts(rawText).some(part => part !== rows.indexOf(selected) + 1)) selected = null;
        if (!selected && choice?.kind === 'allocation') {
          throw Object.assign(pickError('Indica una sola partida del resumen.'), { allocationIds: choice.allocationIds });
        }
      }
    } else {
      selected = await selectedAllocation(db, rows, rawText);
    }
    if (!selected) throw pickError('Indica la partida en el resumen.');
    const part = rows.indexOf(selected) + 1;
    const qty = roundQty(selected.cantidad_reservada);
    const unit = selected.unidad || 'und';
    const note = `Sí, puedes repartir la partida ${part}. Cuenta lo que sí encontraste y verifica de qué ubicación y lote saldría lo que falta. Las partes deben sumar ${qty} ${unit}.\n\n`
      + `${selected.producto} (${selected.sku}): ${qty} ${unit} | ${selected.ubicacion || 'sin ubicación'} | lote ${selected.lote}.\n\n`
      + 'Cuando quieras aplicar el reparto, indica la cantidad y ubicación de cada parte, y el lote si cambia. Esta consulta no cambió las reservas ni inició producción.';
    return { message: pickFeedback(order, note, true) };
  } catch (error) {
    if (error.status !== 409) throw error;
    return { message: pickFeedback(order, `¿Qué partida quieres repartir? Indica su número en el resumen. No cambié las reservas.\n\n${error.allocationIds
      ? allocationCandidates(rows, error.allocationIds).join('\n') : error.message}`, true) };
  }
}

async function advanceProductionPick({ db, userId, from, rawText, intent = null, requiredReviewOrderId = null }) {
  const discardProposal = intent?.kind === 'discard-proposal';
  const identifyAllocation = intent?.kind === 'identify-allocation';
  const structuredSplit = intent?.kind === 'split-inquiry';
  const structuredFollowup = discardProposal || identifyAllocation || structuredSplit;
  if (requiredReviewOrderId === null && !structuredFollowup && isPickSplitInquiry(rawText)) {
    return previewPickSplit({ db, userId, rawText });
  }
  const explicitId = mentionedOrderId(rawText);
  const active = await pendingPickReview(db, userId);
  if (requiredReviewOrderId !== null && (Number(active?.order_id) !== requiredReviewOrderId
    || (explicitId && explicitId !== requiredReviewOrderId))) {
    throw pickError('El alistamiento cambió. Revisa de nuevo los materiales de la OP. No cambié las reservas.');
  }
  const confirmedChange = !intent && explicitPickChangeConfirmation(rawText);
  const materialReply = intent?.kind === 'material-reply';
  const reviewRequested = intent?.kind === 'review'
    || (requiredReviewOrderId === null && !structuredFollowup && isPlainPickReview(rawText));
  if (confirmedChange && !active?.choice) {
    return { message: 'No hay un cambio pendiente de confirmar. No cambié las reservas.' };
  }
  if (intent && !reviewRequested && (!active || (explicitId && Number(active.order_id) !== explicitId))) {
    return { message: 'Revisa primero los materiales de la OP que quieres alistar. No cambié las reservas.' };
  }
  const notifiedId = !materialReply && !explicitId && (reviewRequested || intent || isPickCorrection(rawText) || isPickReviewIntent(rawText))
    ? await recentPickNotificationReference(db, from) : null;
  if (!explicitId && active && notifiedId && Number(active.order_id) !== notifiedId) {
    return { message: `Hay un alistamiento revisado de OP ID ${active.order_id} y un aviso de OP ID ${notifiedId}. Indica cuál vas a corregir, por ejemplo «Revisa materiales OP ID ${notifiedId}». No se cambiaron reservas ni se inició producción.` };
  }
  if (structuredSplit) return previewReviewedPickSplit(db, active, explicitId, rawText, intent);
  const orderId = explicitId || Number(active?.order_id) || notifiedId || null;
  if (!orderId) return { message: 'Indica la OP que vas a alistar, por ejemplo «Revisa materiales OP ID 110». No se inició producción.' };
  const confirmationRequested = !intent && explicitPickConfirmation(rawText);
  let originalReview = null;
  await db.beginTransaction();
  try {
    const [orders] = await db.execute(
      `SELECT op.id, op.codigo_orden, op.estado, op.fase,
              p.siigo_code AS producto_sku, p.nombre AS producto_nombre
         FROM ordenes_produccion op JOIN productos p ON p.id = op.producto_id
        WHERE op.id = ? LIMIT 1 FOR UPDATE`, [orderId]
    );
    const order = orders[0];
    if (!order) throw pickError(`No existe la OP ID ${orderId}.`, 404);
    if (order.estado === 'EN_PROCESO') {
      await db.commit();
      return { message: `La OP ID ${order.id} ya inició producción. No volví a consumir materiales. Si la ubicación usada fue otra, requiere conciliación de inventario; no cambies solo el texto del alistamiento.` };
    }
    if (order.estado !== 'APROBADA' || order.fase !== 'F0') {
      throw pickError(`La OP ID ${order.id} está ${order.estado} en fase ${order.fase}; no se puede alistar.`);
    }
    const rows = await loadAllocations(db, order.id, true);
    if (!rows.length) throw pickError('La OP no tiene partidas reservadas; no se inició producción.');
    originalReview = { order, rows };
    if (requiredReviewOrderId !== null || confirmedChange || materialReply || discardProposal || identifyAllocation) {
      const current = await pendingPickReview(db, userId, { lock: true });
      // Do not act on a proposal replaced while waiting for the lock.
      const expected = materialReply && intent.review ? intent.review : active;
      if (!current || Number(current.order_id) !== Number(expected.order_id)
        || current.huella !== expected.huella || JSON.stringify(current.choice) !== JSON.stringify(expected.choice)) {
        if (requiredReviewOrderId !== null) throw pickError('El alistamiento cambió. No cambié las reservas.');
        await db.commit();
        return { message: materialReply || identifyAllocation
          ? 'La selección cambió. Vuelve a indicar qué materiales buscas. No cambié las reservas.'
          : discardProposal ? 'La propuesta cambió. No descarté la propuesta vigente ni cambié las reservas.'
          : 'La propuesta cambió. Revisa la alternativa vigente antes de confirmar. No cambié las reservas.' };
      }
    }
    const reviewedFingerprint = allocationFingerprint(rows);
    const activeChoice = reviewedPickChoice(active, order.id, reviewedFingerprint);
    if (discardProposal) {
      if (activeChoice) {
        await db.execute(`UPDATE produccion_alistamiento_revisiones
          SET seleccion_pendiente = NULL, actualizado_en = NOW() WHERE usuario_id = ?`, [userId]);
      }
      await db.commit();
      const note = activeChoice ? 'Descarté la propuesta. No cambié las reservas.'
        : 'No hay una propuesta vigente que descartar. No cambié las reservas.';
      return { message: pickFeedback(order, note), orderId: order.id };
    }
    if (identifyAllocation && (activeChoice?.kind !== 'allocation'
      || !['location', 'lot'].includes(activeChoice.kindToOffer))) {
      await db.commit();
      return { message: 'No hay una aclaración de partida vigente. Revisa el alistamiento antes de indicar la cantidad. No cambié las reservas.' };
    }
    if (confirmationRequested && active && !active.choice) {
      if (Number(active.order_id) !== Number(order.id)
        || active.huella !== reviewedFingerprint) {
        throw pickError('El resumen de materiales cambió o no fue revisado. Pide «Revisa materiales OP ID ' + order.id + '» antes de confirmar; no se inició producción.');
      }
      await db.commit();
      return { orderId: order.id, confirm: true };
    }
    let note = confirmationRequested
      ? 'Antes de confirmar, revisa físicamente todas las partidas de este resumen. No se inició producción.' : '';
    let pendingChoice = null;
    let correction = null;
    let resolvedKind = intent?.kind;
    const allocationReply = identifyAllocation
      ? (intent.quantity === undefined ? null : { quantity: intent.quantity })
      : requiredReviewOrderId === null && activeChoice?.kind === 'allocation' ? pickAllocationReply(rawText) : null;
    const singleProposal = activeChoice?.kind === 'lot' && activeChoice.confirmOnly === true
      && activeChoice.options?.length === 1;
    const selectedOption = confirmedChange && singleProposal ? 1 : pickOptionNumber(rawText);
    if (requiredReviewOrderId === null && !identifyAllocation && cancelsPickEdit(rawText)) {
      note = 'No cambié nada. Conservé las reservas del resumen. Si quieres corregir algo después, dime qué material.';
    } else if (reviewRequested) {
      pendingChoice = activeChoice;
      resolvedKind = 'review';
      note = 'Este es el resumen de las reservas. No cambié nada.';
    } else if (materialReply) {
      const material = pickedMaterial(activeChoice, rawText);
      const row = material && rows.find(item => Number(item.producto_id) === material.productId);
      const kind = activeChoice?.kindToOffer;
      if (!row) {
        note = 'Esa selección ya no está vigente. Vuelve a indicar qué materiales buscas. No cambié las reservas.';
      } else if (kind !== 'location' && kind !== 'lot') {
        note = `Para «${material.label}», ¿buscas otra ubicación u otro lote? No cambié las reservas.`;
      } else {
        try {
          pendingChoice = await offerProductPick(db, rows, { id: row.producto_id, nombre: row.producto, siigo_code: row.sku }, kind);
          note = choicePrompt(pendingChoice, rows);
        } catch (error) {
          if (error.status !== 409) throw error;
          note = error.message;
        }
      }
    } else if (activeChoice?.kind === 'allocation' && (identifyAllocation || allocationReply || (!intent && !isPickCorrection(rawText)))) {
      const selected = allocationReply ? await resolveClarifiedAllocation(db, rows, activeChoice, allocationReply) : null;
      if (selected) {
        resolvedKind = 'allocation-followup';
        pendingChoice = await offerPickAlternatives(db, selected, activeChoice.kindToOffer);
        note = choicePrompt(pendingChoice, rows);
      } else {
        pendingChoice = activeChoice;
        const lead = !identifyAllocation && selectedOption !== null ? 'Todavía no hay una selección de lotes o ubicaciones.'
          : 'Falta identificar una sola partida.';
        note = `${lead}\n\n${choicePrompt(pendingChoice, rows)}`;
        if (identifyAllocation) {
          await db.commit();
          return { message: pickFeedback(order, note), orderId: order.id };
        }
      }
    } else if (intent) {
      if (['clarify', 'clarify-material', 'legacy-clarify-material'].includes(intent.kind)) {
        pendingChoice = await missingMaterialChoice(db, rows, rawText);
      }
      if (pendingChoice?.kind === 'material' || intent.kind === 'clarify-material') {
        resolvedKind = 'clarify-material';
        note = pendingChoice ? choicePrompt(pendingChoice, rows)
          : 'Mencionaste varios materiales. ¿Cuál quieres revisar primero? No cambié las reservas.';
      } else if (intent.kind === 'legacy-clarify-material') {
        await db.commit();
        return { message: '¿Qué material quieres revisar primero? Dime el nombre tal como aparece en el resumen. No cambié las reservas.',
          resolvedKind: 'clarify-material' };
      } else if (intent.kind === 'clarify') {
        note = '¿Qué material quieres corregir? Si ya lo sabes, indica si buscas otra ubicación u otro lote. No cambié las reservas.';
      } else {
        try {
          pendingChoice = await offerStructuredPickIntent(db, rows, intent, rawText);
          if (pendingChoice.kind === 'material') resolvedKind = 'clarify-material';
          note = choicePrompt(pendingChoice, rows);
        } catch (error) {
          if (error.status !== 409) throw error;
          resolvedKind = error.resolvedKind || resolvedKind;
          note = error.message;
        }
      }
    } else if (incompletePickEdit(rawText)) {
      note = '¿Qué material quieres corregir? Dime si buscas otro lugar para recogerlo u otro lote. No cambié las reservas.';
    } else if (confirmedChange && !singleProposal) {
      pendingChoice = activeChoice;
      note = activeChoice ? `Primero indica la opción que cotejaste.\n\n${choicePrompt(activeChoice, rows)}`
        : 'No hay un cambio pendiente de confirmar. No cambié las reservas.';
    } else if (activeChoice?.kind === 'material' && (selectedOption !== null || confirmationRequested)) {
      pendingChoice = activeChoice;
      note = choicePrompt(activeChoice, rows);
    } else if (selectedOption !== null) {
      if (!activeChoice) {
        note = 'No hay una selección vigente. Di «corrección: partida N, cambiar ubicación» o «corrección: partida N, cambiar lote» para ver opciones. No se cambiaron reservas.';
      } else if (activeChoice.confirmOnly && !confirmedChange) {
        pendingChoice = activeChoice;
        note = choicePrompt(activeChoice, rows);
      } else if (selectedOption < 1 || selectedOption > activeChoice.options.length) {
        pendingChoice = activeChoice;
        note = `La opción ${selectedOption} no existe.\n${choicePrompt(activeChoice, rows)}`;
      } else {
        const selected = rows.find(row => Number(row.id) === Number(activeChoice.allocationId));
        if (!selected) throw pickError('La partida cambió. Pide de nuevo el resumen; no se cambiaron reservas.');
        const option = activeChoice.options[selectedOption - 1];
        if (activeChoice.kind === 'location') {
          try {
            pendingChoice = await offerPickAlternatives(db, selected, 'location-lots', option.location);
            pendingChoice.searchKind = 'location';
            note = choicePrompt(pendingChoice, rows);
          } catch (error) {
            if (error.status !== 409) throw error;
            ({ pendingChoice, note } = await refreshPickAlternatives(db, selected, 'location', null, rows));
          }
        } else {
          const { eligible } = await locationLotChoices(db, selected, activeChoice.location);
          if (eligible.some(row => row.stockId === option.stockId && row.lot === option.lot)) {
            correction = await applyAllocation(db, selected, [{ quantity: roundQty(selected.cantidad_reservada),
              location: activeChoice.location, lot: option.lot, stockId: option.stockId }]);
          } else {
            const kind = activeChoice.searchKind || 'location-lots';
            ({ pendingChoice, note } = await refreshPickAlternatives(db, selected, kind, activeChoice.location, rows));
          }
        }
      }
    } else if (isPickCorrection(rawText)) {
      correction = await correctAllocation(db, rows, rawText);
      if (correction.choice) {
        pendingChoice = correction.choice;
        note = choicePrompt(pendingChoice, rows);
      }
    } else if (activeChoice) {
      pendingChoice = activeChoice;
      const step = activeChoice.confirmOnly ? 'cotejar el lote y confirmar el cambio'
        : `elegir ${activeChoice.kind === 'location' ? 'la ubicación' : 'el lote'}`;
      note = `Falta ${step} antes de iniciar producción.\n${choicePrompt(activeChoice, rows)}`;
    } else if (active?.choice) {
      note = 'La elección venció o cambió el resumen. Di de nuevo qué quieres corregir en la partida; no se inició producción.';
    } else if (!isPickReviewIntent(rawText)) {
      note = 'No interpreté tu mensaje como confirmación. No se consumieron materiales. Si querías corregir, empieza con «corrección» e indica la partida.';
    }
    if (correction?.resolved) {
      note = `Corrección aplicada a la partida ${rows.findIndex(row => row.id === correction.selected.id) + 1} en el borrador. Revisa de nuevo todo el resumen.`;
      await db.execute(
        `INSERT INTO system_logs (modulo, nivel, mensaje, usuario_id, payload, created_at)
         VALUES ('produccion', 'INFO', ?, ?, ?, NOW())`,
        [`Alistamiento corregido para OP ID ${order.id}`, userId, JSON.stringify({
          orden_produccion_id: order.id,
          partida_id: correction.selected.id,
          anterior: { stock_id: correction.selected.stock_id, lote: correction.selected.lote,
            ubicacion: correction.selected.ubicacion, cantidad: roundQty(correction.selected.cantidad_reservada) },
          nuevo: correction.resolved.map(part => ({ stock_id: part.stock.id,
            lote: part.stock.lote, ubicacion: part.stock.ubicacion, cantidad: part.quantity })),
        })]
      );
    }
    const current = await loadAllocations(db, order.id, true);
    await db.execute(
      `INSERT INTO produccion_alistamiento_revisiones
         (usuario_id, orden_produccion_id, huella, seleccion_pendiente, expira_en)
       VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 24 HOUR))
       ON DUPLICATE KEY UPDATE orden_produccion_id = VALUES(orden_produccion_id),
         huella = VALUES(huella), seleccion_pendiente = VALUES(seleccion_pendiente),
         expira_en = VALUES(expira_en), actualizado_en = NOW()`,
      [userId, order.id, allocationFingerprint(current),
        pendingChoice ? JSON.stringify(pendingChoice) : null]
    );
    await db.commit();
    const showSummary = reviewRequested || (confirmationRequested && !pendingChoice) || correction?.resolved || !note;
    return { message: showSummary
      ? pickSummary(order, current, note, { choicePending: Boolean(pendingChoice) })
      : pickFeedback(order, note, pendingChoice?.kind === 'material'), orderId: order.id, resolvedKind };
  } catch (error) {
    await db.rollback().catch(() => {});
    if (error.status === 409 && (identifyAllocation || isPickCorrection(rawText) || isPickDialogueReply(rawText) || pickOptionNumber(rawText) !== null)
      && originalReview) {
      const { order, rows } = originalReview;
      const context = error.allocationIds
        ? allocationCandidates(rows, error.allocationIds).join('\n')
        : `Para ver todas las partidas, pide «Revisa materiales OP ID ${order.id}».`;
      return { message: pickFeedback(order, `${error.message}\n\n${context}`) };
    }
    throw error;
  }
}

module.exports = { advanceProductionPick, allocationFingerprint, explicitPickConfirmation, explicitPickChangeConfirmation, structuredPickIntent,
  isPickCorrection, isPickReviewIntent, isPlainPickReview, isPickDialogueReply, isPickSplitInquiry,
  pickOptionNumber, loadAllocations, pendingPickReview, pickLocations, pickLots, pickedMaterial, pickSummary,
  previewPickSplit, recentPickNotificationReference };
