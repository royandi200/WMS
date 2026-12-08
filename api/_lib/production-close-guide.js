const { createHash } = require('node:crypto');
const { explicitReferences, referenceKey } = require('./production-order-reference');
const { recentOrderContext } = require('./production-waste-guide');
const { ambiguousProductError, resolveProductReference } = require('./product-references');
const { groundedCloseCorrection } = require('./production-close-correction');
const { assertDraftEvidence, draftEvidenceSpans, checkDraftFields, clarifyDraft } = require('./builderbot-draft-input');

const NUMBER_WORDS = Object.freeze({ cero: 0, ninguna: 0, ninguno: 0,
  una: 1, un: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5,
  seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12, trece: 13,
  catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19, veinte: 20, cien: 100 });
const NUMBER = '(\\d+(?:[.,]\\d+)?|' + Object.keys(NUMBER_WORDS).join('|') + ')';
// References include the usual spoken transcriptions, such as OPIB or OP y de.
const SPOKEN_CLOSE_ORDER = /\b(?:o\s*p\s*(?:i\s*[dbv]?|y\s+de)?|orden(?:\s+de\s+produccion)?\s+(?:(?:id|numero)\s*)?)\s*#?\s*([1-9]\d*)\b/gu;

function guideError(message, status = 409) {
  return Object.assign(new Error(message), { status });
}

function normalize(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase().replace(/\s+/gu, ' ').trim();
}

function closeUtterance(value) {
  const raw = String(value || '').trim();
  // BBC envía a veces un solo mensaje actual con nombre y hora. No aceptar
  // historiales, líneas adicionales ni prosa del modelo como confirmación.
  const wrapped = raw.match(/^\{name\}="[^"\r\n]{1,120}"\r?\n\[(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4} \d{2}:\d{2}:\d{2}\]:[ \t]*([^\r\n]+)$/u);
  return wrapped ? wrapped[1].trim() : raw;
}

function quantity(value) {
  if (value == null) return null;
  const text = normalize(value);
  const number = Object.hasOwn(NUMBER_WORDS, text) ? NUMBER_WORDS[text] : Number(text.replace(',', '.'));
  return Number.isFinite(number) ? number : null;
}

function closeOrderReference(text, params = {}) {
  const standard = explicitReferences(text).map(referenceKey).filter(Boolean);
  const fuzzy = [...normalize(text).matchAll(SPOKEN_CLOSE_ORDER)].map(match => Number(match[1]));
  const unique = [...new Set([...standard, ...fuzzy])];
  if (unique.length > 1) throw guideError('El mensaje menciona más de una OP. Indica solo un OP ID; no se cerró nada.');
  const spoken = unique[0] || null;
  if (!spoken) return null;
  const interpreted = referenceKey(params.id_orden);
  if (interpreted && interpreted !== spoken) {
    throw guideError('El OP ID interpretado no coincide con el audio. Repite solo el OP ID; no se cerró nada.');
  }
  return spoken;
}

function contextualOrderCandidate(text, hasDraft) {
  const raw = normalize(text);
  const ambiguous = raw.match(/\b(?:oc\s*i\s*d|ocid|id)\s*#?\s*([1-9]\d*)\b/u);
  if (ambiguous && /\b(?:cerrar|cerramos|cierre|produccion)\b/u.test(raw)) return Number(ambiguous[1]);
  if (hasDraft) {
    const reply = raw.match(/^(?:(?:el|numero|id)\s+)?([1-9]\d*)[.!]?$/u);
    if (reply) return Number(reply[1]);
  }
  return null;
}

function fieldMatch(text, before, after) {
  // «ubicación C2\nNo conforme 0» no significa «2 no conformes».
  // La cifra que sigue al nombre del campo prevalece sobre una cifra previa.
  const value = text.match(new RegExp(`${before}\\s*(?:de|a|es|era|eran|fue|son|fueron|quedan|quedaron|:)?\\s*${NUMBER}`, 'u'))?.[1]
    || text.match(new RegExp(`${NUMBER}\\s*(?:und|unidad(?:es)?|uds?)?\\s*(?:de\\s+)?${after}`, 'u'))?.[1];
  return quantity(value);
}

function explicitFinishedWasteReason(text) {
  const raw = normalize(text);
  const target = '(?:(?:la\\s+)?merma|(?:el\\s+)?producto\\s+terminado(?:\\s+no\\s+conforme)?|(?:el\\s+)?producto\\s+no\\s+conforme|(?:(?:el|los)\\s+)?no\\s+conformes?|(?:(?:la|las)\\s+)?unidades?\\s+no\\s+conformes?)';
  const match = new RegExp(`^(?:(?:correccion|correcion|corrijo|corrige|cambia|modifica)\\s*[:,.-]?\\s*)?(?:(?:el|la)\\s+)?(?:motivo|causa)\\s+(?:(?:de|del)\\s+)?${target}\\s*(?:(?:es|fue|era|a|por)\\s+)?(.+)$`, 'u').exec(raw);
  return match?.[1]?.trim() || null;
}

function closeFields(text) {
  const raw = normalize(text);
  const conformingText = raw.replace(/\bno\s+conformes?\b/gu, '');
  let conforming = fieldMatch(conformingText,
    '(?:conformes?|buenas?|buenos|resultantes?|producidas?)',
    '(?:conformes?|buenas?|buenos|resultantes?|producidas?)');
  if (conforming == null) {
    conforming = quantity(raw.match(new RegExp(`${NUMBER}\\s+(?:producto(?:s)?(?:\\s+terminad[oa]s?)?|unidades?(?:\\s+terminad[oa]s?)?|terminad[oa]s?)\\s+conformes?\\b`, 'u'))?.[1]);
  }
  let waste = fieldMatch(raw,
    '(?:mermas?|no\\s+conformes?|rechazos?|desperdicios?)',
    '(?:mermas?|no\\s+conformes?|rechazos?|desperdicios?)');
  if (waste == null) {
    waste = quantity(raw.match(new RegExp(`${NUMBER}\\s+(?:producto(?:s)?(?:\\s+terminad[oa]s?)?|unidades?(?:\\s+terminad[oa]s?)?|terminad[oa]s?)\\s+no\\s+conformes?\\b`, 'u'))?.[1]);
  }
  if (waste == null && /\b(?:sin|ninguna|no hubo)\s+(?:merma|mermas|rechazos?)\b/u.test(raw)) waste = 0;
  const locationCode = '([a-z][a-z0-9-]*\\d[a-z0-9-]*|[a-z]\\s+\\d+)';
  const negated = new RegExp(`\\bubicacion\\s+no\\s+(?:es|era|fue)\\s+${locationCode}\\s*(?:,|;|sino)?\\s*(?:es|sino(?:\\s+que\\s+es)?)\\s+${locationCode}\\b`, 'u').exec(raw);
  const changedFrom = new RegExp(`\\bubicacion\\s+(?:(?:de|desde)\\s+)?${locationCode}\\s+(?:a|para|por)\\s+${locationCode}\\b`, 'u').exec(raw);
  const finishedTarget = '(?:(?:del?\\s+)?(?:(?:producto\\s+)?terminado(?:\\s+conforme)?|(?:producto\\s+)?conforme|pt)|de\\s+los\\s+conformes)';
  const direct = new RegExp(`\\bubicacion(?:\\s+${finishedTarget})?\\s*(?:(?:correcta|nueva|ahora)\\s+)?(?:(?:es|fue|sera|seria|queda|quedara|debe\\s+ser|va\\s+(?:para|a)|van\\s+(?:para|a)|a|en|para)\\s+)?[:=\\-]?\\s*${locationCode}\\b`, 'u').exec(raw);
  // El destino del PT también puede expresarse sin la palabra «ubicación».
  // Se ancla al producto terminado o conforme para no confundirlo con un insumo.
  const finishedDestination = new RegExp(`\\b(?:producto\\s+terminado\\s+conforme|producto\\s+conforme|producto\\s+terminado|unidades?\\s+conformes?|(?<!no\\s)conformes?|pt)\\s+(?:(?:va|van|queda|quedan|ira|iran)\\s+)?(?:a|en|para)\\s+(?:la\\s+)?(?:ubicacion\\s+)?${locationCode}\\b`, 'u').exec(raw);
  const nonConformingDestination = /\b(?:ubicacion\s+(?:del?\s+)?(?:producto\s+(?:terminado\s+)?)?no\s+conforme|(?:producto\s+(?:terminado\s+)?)?no\s+conformes?)\b/u.test(raw);
  const contextual = new RegExp(`\\b(?:quedan?\\s+en|dejar\\s+en|ubicar\\s+en|van?\\s+para|en)\\s*(?:la\\s+)?(?:ubicacion\\s+)?${locationCode}\\b`, 'u').exec(raw);
  const location = (negated?.[2] || changedFrom?.[2] || direct?.[1] || finishedDestination?.[1]
    || (!nonConformingDestination && contextual?.[1]) || null)
    ?.replace(/\s+/gu, '').toUpperCase() || null;
  const rawReason = raw.match(/\b(?:por|motivo|causa|debido a)\s+(.+?)(?=\s+(?:(?:van?|quedan?)\s+(?:para|a|en)\s+(?:la\s+)?(?:ubicacion\s+)?[a-z][a-z0-9-]*\d|ubicacion|quedan en|dejar en)\b|$)/u)?.[1]
    ?.replace(/[,;\s]+$/u, '').trim() || null;
  const locationTail = location ? ` en ${location.toLowerCase()}` : '';
  const reasonText = explicitFinishedWasteReason(raw) || (rawReason && locationTail && rawReason.endsWith(locationTail)
    ? rawReason.slice(0, -locationTail.length).trim() : rawReason);
  const reason = reasonText?.replace(/^(?:fue|es|era)\s+/u, '').trim() || null;
  return { conforming, waste, reason, location };
}

function materialLossCandidate(text) {
  const raw = normalize(text);
  // Solo una pérdida explícita de material: «merma de dos tapas». «Una merma
  // por ruptura» describe producto terminado y no debe abrir una reposición.
  const lossNoun = '(?:merma|perdida|desperdicio)\\s+(?:de\\s+)?';
  const damageVerb = '(?:(?:se\\s+)?(?:danaron|dano|dane|danamos|rompieron|rompi|rompimos|perdieron|perdi|perdimos|destruyeron|destrui|destruimos))\\s+';
  const match = new RegExp(`\\b(?:${lossNoun}|${damageVerb})${NUMBER}\\s+(?:und|unidades?|gramos?|g)?\\s*([a-z][a-z0-9\\s-]*?)(?=\\s+(?:por|debido a|causa|motivo)\\b|[,;.]|$)`, 'u').exec(raw);
  if (!match) return null;
  // El lote y una posible reposición son datos del movimiento, no parte del
  // nombre del insumo: «dos liners del lote X» sigue refiriéndose a liners.
  const product = match[2].split(/\s+(?:(?:del?|desde)\s+lote\b|y\s+(?:(?:fueron|han\s+sido)\s+)?repuest[oa]s?\b|y\s+se\s+repusieron\b)/u)[0].trim();
  if (!product || /^(?:producto(?:s)?\s+terminado(?:s)?|unidades?\s+terminadas?|pt)$/u.test(product)) return null;
  const tail = raw.slice(match.index + match[0].length);
  const cause = tail.match(/^\s*(?:por|debido a|causa|motivo)\s+([^.,;]+)/u)?.[1]
    ?.replace(/\s+y\s+(?:(?:fueron|han\s+sido)\s+)?repuest[oa]s?\b.*$/u, '').trim() || null;
  const materialDetails = match[2] + tail;
  const replacement = materialDetails.match(/\b(?:(?:fueron|han\s+sido)\s+)?repuest[oa]s?\b|\bse\s+repusieron\b/u);
  const replacementLot = replacement
    ? materialDetails.slice(replacement.index + replacement[0].length)
      .match(/\b(?:del?|desde\s+el)\s+lote\s+([a-z0-9][a-z0-9_-]*)\b/u)?.[1]?.toUpperCase() || null
    : null;
  return { product, quantity: quantity(match[1]), cause, replacement: !!replacement,
    replacementLot, index: match.index };
}

function explicitFinishedWaste(text) {
  const raw = normalize(text);
  return /\b(?:no\s+conformes?|rechazos?)\b/u.test(raw)
    || /\b(?:mermas?|perdidas?|desperdicios?)\s+(?:(?:de|del)\s+)?(?:producto(?:s)?\s+terminado(?:s)?|unidades?\s+terminadas?|pt)\b/u.test(raw)
    || /\b(?:producto(?:s)?\s+terminado(?:s)?|unidades?\s+terminadas?)\s+(?:en\s+)?(?:merma|perdida|no\s+conforme)\b/u.test(raw);
}

function finishedWasteReply(text) {
  return /^(?:(?:si|es|fue|eran|era|de|del|la|las|el|los)\s+)*(?:producto(?:s)?\s+terminado(?:s)?|unidades?\s+terminadas?|pt)(?:\s+no\s+conformes?)?[.!]?$/u
    .test(normalize(text).replace(/[,;]+/gu, ' ').replace(/\s+/gu, ' ').trim());
}

function materialReply(text) {
  return normalize(text).replace(/^(?:correccion|corrijo)\s*[:,-]?\s*/u, '')
    .replace(/[,;]+/gu, ' ').trim()
    .replace(/^(?:(?:no|solo|fue|fueron|eran|era|es|de|del|la|las|el|los|material(?:es)?|insumo(?:s)?)\s+)+/u, '')
    .replace(/[.!]+$/u, '').trim();
}

function ambiguousConformingQuantity(text) {
  const match = normalize(text).match(new RegExp(`\\b${NUMBER}\\s+(?!con\\b|de\\b|y\\b)[a-z]+(?:\\s+[a-z]+){0,2}\\s+conformes?\\b`, 'u'));
  return match ? quantity(match[1]) : null;
}

function isUncertainConformingCount(text, { explicitCountTarget = false } = {}) {
  const raw = normalize(closeUtterance(text)).replace(/\bno\s+conformes?\b/gu, 'rechazos');
  const target = '(?:unidades?\\s+)?(?:conformes?|buen[oa]s?)';
  const alternatives = new RegExp(`\\b${NUMBER}\\s+(?:${target}\\s+[ou]\\s+${NUMBER}|[ou]\\s+${NUMBER}\\s+${target})\\b`, 'u');
  const hedge = '(?:no (?:se|recuerdo|tengo claro)|no (?:estoy|estamos) segur[oa]s?|tengo dudas?|dudo)';
  const result = '(?:quedaron|salieron|fueron|eran)';
  const count = explicitCountTarget ? `conteo\\s+(?:de|del)\\s+(?:(?:los|las)\\s+)?${target}` : 'conteo';
  const doubt = new RegExp(`\\b${hedge}\\s+(?:(?:de|sobre|del)\\s+)?(?:si\\s+(?:${result}\\s+)?${NUMBER}\\s+${target}|cuantas?\\s+(?:${result}\\s+)?${target}|(?:el\\s+)?${count})\\b`, 'u');
  const estimate = new RegExp(`\\b(?:creo que|puede que|tal vez|quizas?)\\s+${result}\\s+${NUMBER}\\s+${target}\\b`, 'u');
  return alternatives.test(raw) || doubt.test(raw) || estimate.test(raw);
}

function hasUncertainReplacementQuantity(text) {
  const raw = normalize(text);
  return /\b(?:repuse|repusimos|repuest[oa]s?|reposicion)\b/u.test(raw)
    && /\b(?:no se|no recuerdo|no tengo clar[oa]|no (?:estoy|estamos) segur[oa]s?|tengo dudas?)\s+(?:(?:de|sobre|del)\s+)?(?:cuant[oa]s?|(?:la\s+)?cantidad|(?:el\s+)?conteo)\b/u.test(raw);
}

const COUNT_DOUBT = /\b(?:(?:no|tampoco) (?:se|recuerdo|tengo clar[oa]|tengo certeza|(?:estoy|estamos) (?:del todo )?segur[oa]s?|puedo (?:asegurar|confirmar|precisar))|tengo dudas?|dudo)\b/u;
const COUNT_SUBJECT = /\b(?:cuant[oa]s?(?: (?:unidades?|und) de)?|(?:cantidad|conteo|numero) (?:de|del)) (?:(?:el|la|las|los|sku) )*([a-z0-9_-]+)/u;
const OTHER_DRAFT_SUBJECT = /\b(?:conformes?|no conformidad|producto terminado|mermas?|lotes?|origen|ubicaciones?|buen estado|quedaron bien|salieron bien)\b/u;

function unresolvedReplacementCountSubject(text, pending) {
  if (!pending?.sku || pending.lote || isUncertainConformingCount(text, { explicitCountTarget: true })) return null;
  const noun = normalize(pending.producto).match(/^[a-z0-9_-]+/u)?.[0];
  const names = new Set([normalize(pending.sku), ...(noun ? [noun, `${noun}s`, `${noun}es`] : [])]);
  const clauses = closeUtterance(text).split(/[\r\n,;.!?¿¡]+/u).map(normalize).filter(Boolean);
  let subject = null;
  for (const [index, clause] of clauses.entries()) {
    const doubt = COUNT_DOUBT.exec(clause);
    if (!doubt) {
      if (subject && (/^(?:ni|tampoco)\b/u.test(clause)
        || /^(?:y|o) (?:que|cual(?:es)?|cuant[oa]s?)\b/u.test(clause))) return null;
      continue;
    }
    const scope = clause.slice(doubt.index + doubt[0].length).trim();
    if (OTHER_DRAFT_SUBJECT.test(scope) || COUNT_DOUBT.test(scope)) return null;
    let countScope = scope.replace(/^(?:(?:exactamente|bien|todavia|aun) )?(?:(?:de|sobre|del|con|acerca de) )?(?:(?:la|el) )?/u, '');
    const elliptical = /^cuant[oa]s?(?: (?:eran|fueron))?$/u.test(countScope);
    // An elliptical count can refer only to the quantity named in the immediately preceding clause.
    if (elliptical) {
      countScope = clauses[index - 1] || '';
      if (OTHER_DRAFT_SUBJECT.test(countScope)) return null;
    }
    const target = COUNT_SUBJECT.exec(countScope);
    if (!target || (!elliptical && target.index !== 0) || !names.has(target[1])) return null;
    const rest = countScope.slice(target.index + target[0].length);
    if (/^ (?:y|o|u|e)\b/u.test(rest) || /\bni\b/u.test(rest) || COUNT_SUBJECT.test(rest)) return null;
    if (subject && subject !== target[1]) return null;
    subject = target[1];
  }
  return subject;
}

function noReplacements(text) {
  return /\b(?:no\s+(?:repuse|repusimos|reponi|repusemos)|sin\s+(?:reposicion|material(?:es)?\s+adicional(?:es)?)|ningun(?:a|o)?\s+material\s+repuesto)\b/u.test(normalize(text));
}

function promoteQueuedMaterial(draft) {
  draft.materialQueue ||= [];
  while (!draft.materialPending && draft.materialQueue.length) {
    const next = draft.materialQueue.shift();
    if (next.sku && next.cantidad != null && next.lote && next.motivo) {
      draft.materials.push(next);
    } else {
      draft.materialPending = next;
    }
  }
  if (draft.materialPending || draft.materialQueue.length) draft.materialsAnswered = false;
}

function replacementsFinished(text) {
  return /^(?:no hay mas(?: materiales)?|ninguno mas|eso es todo|sin mas materiales|listo con los materiales)[.!]?$/u.test(normalize(text));
}

const MATERIAL_START = /\b(?:repuse|repusimos|repusieron|repuso|repusiste|repongo|reponi|reponimos|tom[eé]|tomamos|saqu[eé]|sacamos|material(?:es)?\s+repuesto(?:s)?)\b/iu;

function cleanMaterialCause(value) {
  let cause = String(value || '').trim().replace(/[.,;\s]+$/u, '');
  cause = cause.replace(/^(?:(?:de\s+la\s+reposici[oó]n|de(?:l)?\s+material)\s+(?:fue|es|era)\s+|(?:fue|es|era|por)\s+)/iu, '').trim();
  if (/^(?:merma|p[eé]rdida|reposici[oó]n|material|insumo)$/iu.test(cause)) return null;
  return /^ruptura+$/iu.test(cause) ? 'ruptura' : cause || null;
}

function materialTextSegments(text, { allowImplicit = false } = {}) {
  if (noReplacements(text)) return [];
  const raw = String(text || '');
  const marker = MATERIAL_START.exec(raw);
  if (!marker && !allowImplicit) return [];
  if (!marker && (!/^\s*(?:\d+(?:[.,]\d+)?|un|una|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+/iu.test(raw)
    || /\b(?:conformes?|mermas?|no\s+conformes?|ubicaci[oó]n)\b/iu.test(raw))) return [];
  const source = marker ? raw.slice(marker.index + marker[0].length) : raw;
  return source.split(/\s*;\s*|\s*,\s*(?=(?:\d+|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b)|\s+y\s+(?=(?:\d+|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b)/iu);
}

function parseMaterialSegments(text, options = {}) {
  return materialTextSegments(text, options).map(segment => {
    segment = segment.replace(/[,;.]?\s*(?:pero\s+)?no\s+(?:s[eé]|recuerdo|conozco|tengo)\s+(?:el\s+)?(?:n[uú]mero\s+de\s+)?lote[.!?]*\s*$/iu, '');
    const quantityMatch = segment.match(/^\s*(\d+(?:[.,]\d+)?|una|uno|un|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b\s*(?:und|unidad(?:es)?|gramos?|g)?\s*(?:de\s+)?/iu);
    const lot = segment.match(/\blote\s*[:#-]?\s*([A-Za-z0-9][A-Za-z0-9_-]*)/iu)?.[1] || null;
    const cause = cleanMaterialCause(segment.match(/\b(?:por|porque|causa|motivo|debido a)\s+(.+?)(?=\s+ubicaci[oó]n\b|$)/iu)?.[1]);
    const source = /\b(?:de|desde|en)\s+(?:la\s+)?(?:ubicaci[oó]n\s+)?([a-z]{1,5}\d{1,3})(?![\w-])/iu;
    const location = segment.match(/\bubicaci[oó]n\s*(?:es|:)?\s*([a-z]+\d+[a-z0-9-]*)\b/iu)?.[1]
      || source.exec(segment)?.[1] || null;
    const product = segment.slice(quantityMatch?.[0]?.length || 0)
      .split(/\b(?:del?\s+)?lote\b|\b(?:por|porque|causa|motivo|debido a|ubicaci[oó]n)\b|\b(?:de|desde|en)\s+(?:la\s+)?[a-z]{1,5}\d{1,3}(?![\w-])/iu)[0]
      .replace(/[,.;-]+\s*$/u, '')
      .replace(/^(?:de|del|la|el)\s+/iu, '').replace(/\s+y\s+(?:la|el)\s*$/iu, '')
      // «2 tapas sacadas del lote X», «1 liner tomado de…»: el participio no es parte del producto.
      .replace(/\s+(?:(?:que\s+)?(?:sacad|tomad|retirad|repuest|usad|cambiad|reemplazad)[oa]s?|que\s+(?:saqu[eé]|tom[eé]|us[eé]|retir[eé]|sali[oó]|salieron))(?:\s+(?:de|del))?\s*$/iu, '')
      .trim();
    const productTerm = /^(?:material(?:es)?|insumo(?:s)?)$/iu.test(product) ? null : product;
    return { producto: productTerm || null, cantidad: quantityMatch ? quantity(quantityMatch[1]) : null,
      lote: lot, motivo: cause, ubicacion: location?.toUpperCase() || null };
  }).filter(item => item.producto || item.cantidad != null || item.lote || item.motivo);
}

async function expandNamedMaterialList(db, materials, spoken) {
  if (spoken.length !== 1) return null;
  const item = spoken[0];
  // Solo descomponer una enumeración de nombres. No atribuir a todos los
  // insumos una cantidad, lote, causa o ubicación que el operario no precisó.
  if (!item.producto || item.cantidad != null || item.lote || item.motivo || item.ubicacion) return null;
  if (materials.some(row => normalize(row.nombre) === normalize(item.producto)
    || normalize(row.sku) === normalize(item.producto))) return null;
  const names = item.producto.split(/\s*,\s*|\s+y\s+/iu).map(name => name.trim()).filter(Boolean);
  if (names.length < 2) return null;
  const productIds = materials.map(row => row.producto_id);
  const distinct = new Set();
  for (const name of names) {
    let product;
    try {
      product = await resolveProductReference(db, name, {
        productIds, allowContextualPartial: true, allowScopedApproximate: true,
      });
    } catch (error) {
      if (error.code === 'PRODUCT_REFERENCE_NOT_FOUND' || error.code === 'PRODUCT_REFERENCE_AMBIGUOUS') return null;
      throw error;
    }
    if (!materials.some(row => Number(row.producto_id) === Number(product.id))
      || distinct.has(Number(product.id))) return null;
    distinct.add(Number(product.id));
  }
  return names.map(producto => ({ producto, cantidad: null, lote: null, motivo: null, ubicacion: null }));
}

function changedMaterialCandidate(text) {
  const raw = normalize(text).replace(/[.!?]+$/u, '');
  const match = /^(?:se\s+)?(?:cambie|cambiamos|cambiaron|cambio|reemplace|reemplazamos|sustitui|sustituimos)\s+(?:de\s+)?(.+)$/u.exec(raw);
  if (!match || /^(?:el\s+|la\s+)?(?:lote|ubicacion|cantidad|causa|motivo)\b/u.test(match[1])) return null;
  const segment = match[1].trim();
  const count = new RegExp(`^${NUMBER}\\s*(?:und|unidad(?:es)?|g|gramos?)?\\s*(?:de\\s+)?`, 'u').exec(segment);
  const description = segment.slice(count?.[0].length || 0).trim();
  const [product, cause] = description.split(/\s+(?:por|debido a|causa|motivo)\s+/u);
  if (!product || /^(?:material(?:es)?|insumo(?:s)?)$/u.test(product)) return null;
  return { producto: product, cantidad: count ? quantity(count[1]) : null,
    lote: null, motivo: cleanMaterialCause(cause) };
}

function materialFollowup(text) {
  const raw = String(text || '').trim();
  const lot = raw.match(/\blote(?:\s+(?:es|fue|era|sería|seria))?(?:\s+el)?\s*[:#-]?\s*((?!(?:es|fue|era|el|de|del)\b)[A-Za-z0-9][A-Za-z0-9_-]*)/iu)?.[1] || null;
  const cause = cleanMaterialCause(raw.match(/\b(?:causa|motivo)(?:\s+(?:fue|es))?\s*(?:[:\-]|por)?\s+(.+?)(?=\s+y\s+(?:el\s+)?lote\b|[.;]|$)/iu)?.[1]?.trim()
    || raw.match(/\b(?:por|debido a)\s+(.+?)(?=\s+y\s+(?:el\s+)?lote\b|[.;]|$)/iu)?.[1]?.trim()
    || (/^(?:ruptura+|rotura|derrame|contaminacion|contaminación|defecto|caida|caída|daño|dano|despegue)$/iu.test(raw) ? raw : null));
  const location = raw.match(/\b(?:ubicaci[oó]n\s*(?:es|:)?|(?:va|van|queda|quedan)?\s*(?:para|en|a)\s+(?:la\s+)?(?:ubicaci[oó]n\s+)?)\s*([a-z]+\d+[a-z0-9-]*)\b/iu)?.[1]
    || raw.match(/\b(?:saqu[eé]|sacamos|tom[eé]|tomamos|salieron)\s+(?:de|desde)\s+(?:la\s+)?([a-z]{1,5}\d{1,3})(?![\w-])/iu)?.[1] || null;
  return { lote: lot, motivo: cause, ubicacion: location?.toUpperCase() || null };
}

function directMaterialCause(text) {
  const value = String(text || '').trim().replace(/[.!]+$/u, '');
  const raw = normalize(value);
  if (!raw || raw.length > 100 || !/^[a-z]+(?:[ -][a-z]+){0,7}$/u.test(raw)
    || /^(?:si|no|ok|listo|correcto|perfecto|confirmo|continuar|cancelar|cierre|opcion|lote|ubicacion|material|tapa|liner|etiqueta|tarro)(?:\b|$)/u.test(raw)) return null;
  return cleanMaterialCause(value);
}

const LOT_OPTIONS_PER_PAGE = 8;
const LOT_ORDINALS = Object.freeze({ primera: 1, primero: 1, segunda: 2, segundo: 2,
  tercera: 3, tercero: 3, cuarta: 4, cuarto: 4, quinta: 5, quinto: 5,
  sexta: 6, sexto: 6, septima: 7, septimo: 7, octava: 8, octavo: 8,
  novena: 9, noveno: 9, decima: 10, decimo: 10 });

function lotOptionNumber(text) {
  const raw = normalize(text).replace(/[.!?]+$/u, '');
  const match = /^(?:(?:la|el)\s+)?(?:(?:opcion|lote|numero)\s*(?:numero\s*)?#?\s*)?(\d{1,2})$/u.exec(raw);
  if (match) return Number(match[1]);
  const spoken = /^(?:(?:la|el)\s+)?(?:opcion|lote|numero)\s+(uno|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)$/u.exec(raw);
  if (spoken) return NUMBER_WORDS[spoken[1]];
  const ordinal = /^(?:(?:la|el)\s+)?(primera|primero|segunda|segundo|tercera|tercero|cuarta|cuarto|quinta|quinto)(?:\s+(?:opcion|lote))?$/u.exec(raw)?.[1];
  return LOT_ORDINALS[ordinal] || null;
}

function groundedLotSelection(text, option) {
  const raw = normalize(text);
  if (/[?¿]/u.test(raw) || /\b(?:tal vez|quizas?|creo que|puede que|podria|no se si|no estoy segur[oa]|descart[aoe]|muestrame|mostrame|dime|cual|por si acaso)\b/u.test(raw)
    || /\bno\s+(?:he\s+)?(?:es|era|el|la|coincide|elijas?|uses?|escojas?|selecciones?|anotes?|quiero|verifiqu[eé]|verificado|vi|visto|coteje|cotejado|comprobe|comprobado)\b/u.test(raw)) return false;
  const short = lotOptionNumber(raw);
  if (short != null) return short === option;

  // BBC determines the intent; these patterns only verify the referenced option and reject alternatives.
  const ordinals = Object.keys(LOT_ORDINALS).join('|');
  const numbers = Object.keys(NUMBER_WORDS).join('|');
  if (new RegExp(`\\b(?:o|u)\\s+(?:(?:el|la|numero|lote|opcion)\\s+)*(?:${ordinals}|${numbers}|\\d+)\\b`, 'u').test(raw)) return false;
  const spoken = new RegExp(`\\b(?:(${ordinals})\\s+(?:opcion|lote)|(?:opcion|lote)\\s+(?:numero\\s+)?#?\\s*(${numbers}|\\d{1,2}))\\b`, 'gu');
  const mentioned = [...raw.matchAll(spoken)].map(([, ordinal, number]) =>
    ordinal ? LOT_ORDINALS[ordinal] : quantity(number));
  return mentioned.length > 0 && mentioned.every(value => value === option);
}

function lotChoicePrompt(choice) {
  const currentLot = choice.originalLot ? `Lote actual: *${choice.originalLot}* | ubicación: *${choice.originalLocation ?? choice.ubicacion ?? 'sin ubicación'}*. No lo cambié.` : null;
  if (!choice.options.length) return [
    `No hay ${currentLot ? 'otros lotes' : 'lotes'} de *${choice.producto} (${choice.sku})* con ${choice.cantidad} ${choice.unidad || 'und'} libres${choice.ubicacion ? ` en *${choice.ubicacion}*` : ''}.`,
    ...(currentLot ? [currentLot] : []),
    choice.target === 'existing' && choice.allowRetain
      ? 'Si conservarás el lote anterior, responde «conservar lote anterior». Si no, corrige la cantidad o ubicación, o concilia inventario antes de cerrar.'
      : 'Corrige la cantidad o ubicación, o concilia inventario antes de cerrar. No elijas otro lote que no hayas verificado.',
  ].join('\n');
  const start = choice.page * LOT_OPTIONS_PER_PAGE;
  const page = choice.options.slice(start, start + LOT_OPTIONS_PER_PAGE);
  const lines = [
    `🔎 *${currentLot ? 'Otros lotes' : 'Lotes disponibles'} para ${choice.producto} (${choice.sku})*`,
    ...(currentLot ? [currentLot] : []),
    `Reposición: ${choice.cantidad} ${choice.unidad || 'und'}. Elige el lote que verificaste físicamente:`,
    ...page.map((option, index) => `${start + index + 1}. Lote *${option.lote}* | ubicación *${option.ubicacion}* | libre ${option.disponible} ${choice.unidad || 'und'} | vence ${option.vence || 'sin fecha registrada'}`),
    '', page.length === 1
      ? `Responde «opción ${start + 1}». No necesitas escribir ni deletrear el lote.`
      : `Responde «opción ${start + 1}», «opción ${start + 2}», etc. No necesitas escribir ni deletrear el lote.`,
  ];
  if (start + LOT_OPTIONS_PER_PAGE < choice.options.length) lines.push('Di «más opciones» para ver los siguientes lotes.');
  if (choice.page > 0) lines.push('Di «opciones anteriores» para volver.');
  if (currentLot && !choice.sameLocationOnly) lines.push('Al elegir, el borrador tomará la ubicación que figura en esa opción.');
  lines.push(currentLot
    ? 'Si ninguno coincide con la etiqueta física, no elijas por descarte. Deja el cierre pendiente y concilia inventario.'
    : 'Si no sabes el lote, dime de qué ubicación lo tomaste. No elijas uno sin verificarlo. Si no puedes identificarlo, deja el cierre pendiente y concilia inventario.');
  lines.push('El borrador no modifica inventario.');
  return lines.join('\n');
}

async function availableReplacementLots(db, material, line, location = null) {
  const [rows] = await db.execute(
    `SELECT s.lote, u.codigo AS ubicacion, s.cantidad - s.reservada AS disponible,
            DATE_FORMAT(COALESCE(l.expiry_date, s.fecha_venc), '%Y-%m-%d') AS vence
       FROM stock s JOIN lots l ON BINARY l.lpn = BINARY s.lote AND l.product_id = s.producto_id
       JOIN ubicaciones u ON u.id = s.ubicacion_id AND u.activa = 1
       JOIN bodegas b ON b.id = s.bodega_id AND b.activa = 1
      WHERE s.producto_id = ? AND l.status = 'DISPONIBLE'
        AND s.cantidad - s.reservada >= ? AND l.qty_current >= ?
        AND (? IS NULL OR UPPER(u.codigo) = UPPER(?))
      ORDER BY COALESCE(l.expiry_date, s.fecha_venc), u.codigo, s.lote, s.id`,
    [material.producto_id, line.cantidad, line.cantidad, location, location]
  );
  return rows.map(row => ({ lote: row.lote, ubicacion: row.ubicacion,
    disponible: Number(row.disponible), vence: row.vence ? String(row.vence).slice(0, 10) : null }));
}

async function startLotChoice(db, draft, order, target, index = null, requestedLocation = undefined,
  { sameLocationOnly = false, alternativesOnly = sameLocationOnly } = {}) {
  const line = target === 'pending' ? draft.materialPending : draft.materials[index];
  if (!line?.sku || line.cantidad == null || line.quantityNeedsVerification
    || (target === 'pending' && line.discardedOrigin)) return;
  const materials = await orderMaterials(db, order.id);
  const material = materials.find(item => item.sku === line.sku);
  if (!material) throw guideError(`${line.sku} no pertenece a OP ID ${order.id}`);
  const location = requestedLocation === undefined ? line.ubicacion || null : requestedLocation;
  const available = await availableReplacementLots(db, material, line, location);
  const options = alternativesOnly ? available.filter(option => normalize(option.lote) !== normalize(line.lote)) : available;
  draft.materialChoice = { target, index, sku: line.sku,
    producto: line.producto, cantidad: line.cantidad, unidad: line.unidad,
    ubicacion: location, allowRetain: target === 'existing' && !!line.lote,
    options, page: 0, ...(alternativesOnly ? { originalLot: line.lote, originalLocation: line.ubicacion ?? null } : {}),
    ...(sameLocationOnly ? { sameLocationOnly: true } : {}) };
}

async function applyLotChoice(db, draft, order, text) {
  const choice = draft.materialChoice;
  if (!choice) return false;
  const raw = normalize(text);
  if (raw === 'conservar lote anterior' && choice.target === 'existing' && choice.allowRetain) {
    draft.materialChoice = null;
    draft.lotValidationMessage = null;
    draft.reviewShown = false;
    return true;
  }
  if (/^(?:mas opciones|siguientes opciones|siguiente pagina)$/u.test(raw)) {
    if ((choice.page + 1) * LOT_OPTIONS_PER_PAGE < choice.options.length) choice.page += 1;
    return true;
  }
  if (/^(?:opciones anteriores|pagina anterior)$/u.test(raw)) {
    choice.page = Math.max(0, choice.page - 1);
    return true;
  }
  const number = lotOptionNumber(text);
  if (number == null) return false;
  return selectLotChoice(db, draft, order, number);
}

async function selectLotChoice(db, draft, order, number) {
  const choice = draft.materialChoice;
  const option = choice.options[number - 1];
  if (!option || Math.floor((number - 1) / LOT_OPTIONS_PER_PAGE) !== choice.page) {
    draft.lotValidationMessage = `La opción ${number} no está en la página mostrada. Elige una de las opciones visibles; no se modificó inventario.`;
    return true;
  }
  const line = choice.target === 'pending' ? draft.materialPending : draft.materials[choice.index];
  if (!line || line.sku !== choice.sku || Number(line.cantidad) !== Number(choice.cantidad)) {
    draft.materialChoice = null;
    draft.lotValidationMessage = 'El material o la cantidad cambió. Pide de nuevo los lotes disponibles; no se modificó inventario.';
    return true;
  }
  const originalLocation = Object.hasOwn(choice, 'originalLocation') ? choice.originalLocation : choice.ubicacion;
  if (choice.originalLot && (choice.target !== 'existing' || line.lote !== choice.originalLot
    || (line.ubicacion ?? null) !== originalLocation
    || (choice.ubicacion && normalize(option.ubicacion) !== normalize(choice.ubicacion))
    || normalize(option.lote) === normalize(line.lote))) {
    throw guideError('La partida o sus opciones cambiaron. Pide de nuevo los otros lotes; no cambié el borrador.');
  }
  const materials = await orderMaterials(db, order.id);
  const material = materials.find(item => item.sku === line.sku);
  if (!material) throw guideError(`${line.sku} ya no pertenece a OP ID ${order.id}. No cambié el borrador.`);
  const candidate = { ...line, lote: option.lote, ubicacion: option.ubicacion };
  const error = await validateReplacementLot(db, material, candidate);
  if (error) {
    await startLotChoice(db, draft, order, choice.target, choice.index,
      choice.originalLot ? choice.ubicacion : undefined,
      { sameLocationOnly: choice.sameLocationOnly, alternativesOnly: Boolean(choice.originalLot) });
    draft.lotValidationMessage = `${error} La opción ya no está disponible. Pide de nuevo los lotes; no se modificó inventario.`;
    return true;
  }
  if (choice.target === 'existing' && draft.materials.some((other, index) =>
    index !== choice.index && other.sku === line.sku && other.lote === candidate.lote
      && other.ubicacion === candidate.ubicacion)) {
    draft.materialChoice = null;
    draft.reviewShown = false;
    draft.lotValidationMessage = 'Ese material, lote y ubicación ya figuran en otra partida. Conservé ambas partidas sin cambios; corrige sus cantidades o elimina la partida duplicada antes de confirmar.';
    return true;
  }
  const duplicateIndex = choice.target === 'pending' ? draft.materials.findIndex(other =>
    other.sku === line.sku && other.lote === candidate.lote
      && other.ubicacion === candidate.ubicacion) : -1;
  if (duplicateIndex >= 0) {
    draft.materialPending = null;
    draft.materialChoice = null;
    draft.materialsAnswered = true;
    draft.reviewShown = false;
    draft.lotValidationMessage = `Ese material, lote y ubicación ya figuran en la partida ${duplicateIndex + 1}. No agregué una segunda reposición. Si querías corregir el total, di «corrección: partida ${duplicateIndex + 1}, cantidad 100 ${line.unidad || 'und'}».`;
    return true;
  }
  line.lote = candidate.lote;
  if (!choice.sameLocationOnly) line.ubicacion = candidate.ubicacion;
  line.validatedLotKey = candidate.validatedLotKey;
  if (choice.target === 'pending' && line.damageReport) finishPendingDamage(draft);
  else if (choice.target === 'pending' && line.sku && line.cantidad != null && line.motivo) {
    draft.materials.push(line);
    draft.materialPending = null;
    draft.materialsAnswered = true;
  }
  draft.materialChoice = null;
  draft.lotValidationMessage = null;
  draft.reviewShown = false;
  if (!choice.originalLot) promoteQueuedMaterial(draft);
  return true;
}

function isLotChangeRequest(text) {
  const raw = normalize(text);
  return (/\b(?:cambiar|cambia|cambio|cambiemos|cambiamos|cambie|modificar|modifica|modifico|modifiquemos|modificamos|modifique|corregir|corrige|corrijo|corrijamos|escoger|elegir|seleccionar|ver|mostrar)\b.*\blote\b/u.test(raw)
    || /^(?:el\s+)?lote\s+(?:de|del|en)\s+.+?\s+(?:es|era|fue|queda)\s+(?:otro|diferente|distinto|incorrecto|equivocado)\b/u.test(raw)
    || /^(?:las?\s+|los?\s+)?[\w\s-]+\s+(?:son|es)\s+de\s+otro\s+lote\b/u.test(raw))
    && !/\blote\b.*\b(?:a|por)\s+[a-z0-9][a-z0-9_-]*[.!]?$/u.test(raw);
}

function lotChangeProductTerm(text) {
  const raw = normalize(text).replace(/[.!?]+$/u, '').trim();
  const action = /^(?:(?:quiero|necesito|voy a|vamos a|podemos|hay que)\s+)?(?:cambiar|cambia|cambio|cambiemos|cambiamos|cambie|modificar|modifica|modifico|modifiquemos|modificamos|modifique|corregir|corrige|corrijo|corrijamos|escoger|elegir|seleccionar|ver|mostrar)\s+(?:(?:de|el|la)\s+)*lote(?:\s+(?:de|del|en|para)\s+(.+))?$/u.exec(raw);
  const inverted = /^(?:el\s+)?lote\s+(?:de|del|en)\s+(.+?)\s+(?:es|era|fue|queda)\s+(?:otro|diferente|distinto|incorrecto|equivocado)\b/u.exec(raw);
  const alternative = /^(?:las?\s+|los?\s+)?(.+?)\s+(?:son|es)\s+de\s+otro\s+lote\b/u.exec(raw);
  return (action?.[1] || inverted?.[1] || alternative?.[1] || '')
    .replace(/^(?:de\s+)?(?:las?|los?)\s+/u, '').trim() || null;
}

async function requestLotChange(db, draft, order, text) {
  if (!isLotChangeRequest(text)) return false;
  const raw = normalize(text);
  const term = lotChangeProductTerm(text);
  const partition = /\bpartida\s*#?\s*(\d{1,2})\b/u.exec(raw);
  const lines = draft.materials || [];
  const available = term && !partition ? await orderMaterials(db, order.id) : [];
  const recordedSkus = new Set([...lines, draft.materialPending].filter(Boolean).map(line => line.sku));
  const recordedIds = available.filter(item => recordedSkus.has(item.sku)).map(item => item.producto_id);
  const product = term && !partition ? await resolveProductReference(db, term, {
    productIds: recordedIds, allowContextualPartial: true, allowScopedApproximate: true,
  }) : null;
  if (draft.materialPending?.sku && draft.materialPending.cantidad != null) {
    if (partition || (product && product.siigo_code !== draft.materialPending.sku)) {
      throw guideError(`Termina primero la reposición en curso de ${draft.materialPending.producto}; no cambié el borrador.`);
    }
    await startLotChoice(db, draft, order, 'pending');
    return true;
  }
  if (!lines.length) return false;
  let index = 0;
  if (partition) {
    if (Number(partition[1]) >= 1 && Number(partition[1]) <= lines.length) {
      index = Number(partition[1]) - 1;
    } else {
      throw guideError(`No existe la partida ${partition[1]} en este cierre. Revisa el resumen; no cambié el borrador.`);
    }
  } else if (product) {
    const selected = lines.map((line, lineIndex) => ({ line, lineIndex }))
      .filter(item => item.line.sku === product.siigo_code);
    if (!selected.length) throw guideError(`No hay una reposición registrada de ${product.nombre}; no cambié el borrador.`);
    if (selected.length > 1) throw guideError(`Hay ${selected.length} partidas de ${product.nombre}. Di «cambia lote de partida N» usando el número del resumen; no cambié el borrador.`);
    index = selected[0].lineIndex;
  } else if (lines.length > 1) {
    throw guideError('Hay varias reposiciones. Di «cambio de lote en etiquetas» o «cambia lote de partida N»; no cambié el borrador.');
  }
  // Cambiar lote no implica conservar la ubicación del lote anterior. Una
  // ubicación dicha ahora sí limita la lista; sin ella se muestran todas.
  await startLotChoice(db, draft, order, 'existing', index,
    materialFollowup(text).ubicacion || null);
  draft.reviewShown = false;
  return true;
}

function groundedLotHint(text, value) {
  const lot = String(value || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(lot)) return null;
  const compact = value => normalize(value).replace(/[^a-z0-9]/gu, '');
  return compact(text).includes(compact(lot)) ? lot : null;
}

function groundedLocationHint(text, value) {
  const code = String(value || '').trim();
  if (!/^[A-Za-z][A-Za-z0-9-]*\d[A-Za-z0-9-]*$/u.test(code)) return null;
  const mentioned = normalize(text).match(/\b[a-z][a-z0-9-]*\d[a-z0-9-]*\b/gu) || [];
  return mentioned.includes(normalize(code)) ? code.toUpperCase() : null;
}

const SPOKEN_RACK_NUMBER = Object.keys(NUMBER_WORDS)
  .filter(word => !['cero', 'ninguna', 'ninguno', 'una', 'un'].includes(word)).join('|');

function groundedSpokenLocation(evidence, value, { lookup = false } = {}) {
  const code = normalize(value);
  if (!/^[a-z][1-9]\d*$/u.test(code)) return null;
  const text = normalize(evidence);
  const spokenRack = `([a-z])\\s+(${SPOKEN_RACK_NUMBER})(?![a-z0-9_-])`;
  const prepositions = lookup ? 'de|desde|en' : 'de|del|desde';
  const origin = new RegExp(`\\b(?:${prepositions})\\s+(?:la\\s+)?(?:ubicacion\\s+)?${spokenRack}`, 'gu');
  const origins = [...text.matchAll(origin)];
  const matches = ([, letter, word]) => letter + NUMBER_WORDS[word] === code;
  if (origins.length !== 1 || !matches(origins[0])) return null;
  const otherCodes = text.match(/(?<![a-z0-9_-])[a-z]\s*\d+(?![a-z0-9_-])/gu) || [];
  if (otherCodes.some(candidate => candidate.replace(/\s+/gu, '') !== code)) return null;
  const alternatives = new RegExp(`\\b(?:o|u|y)\\s+(?:la\\s+)?${spokenRack}`, 'gu');
  if ([...text.matchAll(alternatives)].some(candidate => !matches(candidate))) return null;

  const [source] = origins[0];
  const before = text.slice(0, origins[0].index).split(/[.,;!?]+|\bpero\b/u).at(-1);
  const after = text.slice(origins[0].index + source.length);
  // The location is an asserted origin, not a guess, a rejected origin or a quantity.
  const uncertain = /\b(?:creo|me parece|tal vez|quizas?|posiblemente|probablemente|a lo mejor|puede que|no (?:se|recuerdo|estoy segur[oa]|tengo clar[oa])\s+(?:si|de donde|donde|el origen|la ubicacion))\b/u;
  if (/\b(?:no|descart[eo])\b/u.test(before) || uncertain.test(text)
    || /^\s*(?:[,;]\s*)?(?:[ou]|no(?!\s+(?:se|recuerdo|vi|mire|anote)\b)|unidades?|tapas?|tarros?|gramos?|kilos?)\b/u.test(after)) return null;
  return code.toUpperCase();
}

function groundedLookupLocation(evidence, value) {
  const exact = groundedLocationHint(evidence, value);
  if (exact) return exact;
  const code = normalize(value).replace(/^([a-z])\s+(\d+)$/u, '$1$2');
  if (!/^[a-z]\d+$/u.test(code)) return null;
  const text = normalize(evidence);
  // Voice may insert a space inside a rack code. Keep this inference read-only.
  const quantitySuffix = /^(?:[.,:/]\s*\d|\s*%|\s+(?:pesos?|dolares?|cop|usd|horas?|minutos?|segundos?|unidades?|u|unds?|uds?|g|gr|kg|gramos?|kilos?|litros?|ml|cm|metros?)\b)/u;
  const spacedCodes = [...text.matchAll(/(?<![a-z0-9_-])([a-z])\s+(\d+)(?![a-z0-9_-])/gu)]
    .filter(match => !quantitySuffix.test(text.slice(match.index + match[0].length))
      && !/\b(?:de|entre)\s+\d+\s+$/u.test(text.slice(0, match.index)))
    .map(([, letter, number]) => letter + number);
  const compactCodes = text.match(/(?<![a-z0-9_-])[a-z]\d+(?![a-z0-9_-])/gu) || [];
  const candidates = new Set([...spacedCodes, ...compactCodes]);
  return candidates.size === 1 && candidates.has(code) ? code.toUpperCase() : null;
}

function deniesLookupLocation(evidence, code) {
  const normalized = normalize(code);
  const token = normalized.replace(/^([a-z])(\d+)$/u, '$1\\s*$2');
  return new RegExp(`\\b(?:no\\s+(?:(?:las|los|lo|la|se|yo)\\s+){0,2}(?:(?:salieron|saque|sacamos|fue|era)\\s+)?(?:de|en)?\\s*|descarto\\s+)${token}\\b`, 'u')
    .test(normalize(evidence));
}

function affirmsLookupOrigin(evidence, code) {
  const text = normalize(evidence);
  const token = normalize(code).replace(/^([a-z])(\d+)$/u, '$1\\s*$2');
  const source = '(?:saque|sacamos|sacaron|tome|tomamos|salio|salieron|venian|fue|fueron|(?:el\\s+)?origen\\s+(?:correcto\\s+)?(?:es|fue))';
  const origin = new RegExp(`\\b${source}\\s+(?:(?:de|desde|en)\\s+)?(?:la\\s+)?(?:ubicacion\\s+)?${token}(?![a-z0-9_-])`, 'u');
  const hedge = /\b(?:no (?:se|recuerdo|estoy segur[oa]|tengo clar[oa])\s+(?:si|de donde|donde|el origen)|creo que|tal vez|quizas?|puede que|no fue|no salio|no salieron)\b/u;
  const rack = '(?:[a-z][a-z0-9-]*\\d[a-z0-9-]*|[a-z]\\s+\\d+)';
  const alternatives = new RegExp(`\\b${rack}\\s+[ou]\\s+(?:(?:de|desde|en)\\s+)?${rack}\\b`, 'u');
  return text.split(/[.,;!?]+/u).some(clause => origin.test(clause) && !hedge.test(clause) && !alternatives.test(clause));
}

async function orderMaterials(db, orderId) {
  const [rows] = await db.execute(
    `SELECT pm.producto_id, pm.unidad, p.siigo_code AS sku, p.nombre
       FROM produccion_materiales pm JOIN productos p ON p.id = pm.producto_id
      WHERE pm.orden_produccion_id = ? ORDER BY pm.id`, [orderId]
  );
  return rows;
}

async function resolveReplacementMaterial(db, term, materials, { allowScopedApproximate = false } = {}) {
  const productIds = materials.map(row => row.producto_id);
  if (/^(?:tapa gris|tapas grises)$/u.test(normalize(term))) {
    // Match both descriptors in the OP materials, without ranking or guessing a presentation.
    const candidates = new Map();
    for (const row of materials) {
      const name = normalize(row.nombre);
      if (/^tapas?\b/u.test(name) && /\bgris(?:es)?\b/u.test(name)) {
        candidates.set(Number(row.producto_id), { id: row.producto_id, siigo_code: row.sku, nombre: row.nombre });
      }
    }
    const matches = [...candidates.values()];
    if (matches.length > 1) throw ambiguousProductError(term, matches);
    if (!matches.length) {
      throw Object.assign(guideError(`Producto "${term}" no encontrado`, 404), { code: 'PRODUCT_REFERENCE_NOT_FOUND' });
    }
    return resolveProductReference(db, matches[0].siigo_code, { productIds: [matches[0].id] });
  }
  return resolveProductReference(db, term, { productIds, allowContextualPartial: true, allowScopedApproximate });
}

async function validateReplacementLot(db, material, line) {
  const key = [line.sku, line.cantidad, line.lote, line.ubicacion || ''].join('|');
  const [lots] = await db.execute(
    `SELECT id, lpn, qty_current, status, bodega_id FROM lots
      WHERE UPPER(lpn) = UPPER(?) AND product_id = ? LIMIT 2`,
    [line.lote, material.producto_id]
  );
  if (!lots.length) return `El lote *${line.lote}* no está registrado para *${line.sku}*.`;
  if (lots.length > 1) return `Hay más de un lote que coincide con *${line.lote}* para *${line.sku}*. Revisa el identificador exacto.`;
  // Conservar el código real para las consultas BINARY y el descuento de inventario.
  line.lote = lots[0].lpn;
  if (lots[0].status !== 'DISPONIBLE') return `El lote *${line.lote}* de *${line.sku}* no está disponible.`;
  const [stocks] = await db.execute(
    `SELECT s.id, s.ubicacion_id, s.cantidad, s.reservada, u.codigo AS ubicacion
       FROM stock s JOIN ubicaciones u ON u.id = s.ubicacion_id
      WHERE s.producto_id = ? AND BINARY s.lote = BINARY ?
        AND s.bodega_id = ? AND u.activa = 1
        AND (s.cantidad - s.reservada) > 0
      ORDER BY u.codigo, s.id`,
    [material.producto_id, line.lote, lots[0].bodega_id]
  );
  const candidates = line.ubicacion
    ? stocks.filter(stock => String(stock.ubicacion_id) === String(line.ubicacion)
      || stock.ubicacion.toUpperCase() === String(line.ubicacion).toUpperCase())
    : stocks;
  if (!candidates.length) return `No hay saldo libre de *${line.sku}*, lote *${line.lote}*${line.ubicacion ? ` en ${line.ubicacion}` : ''}.`;
  if (candidates.length > 1) {
    return `El lote *${line.lote}* está en varias ubicaciones: ${candidates.map(stock => stock.ubicacion).join(', ')}. Indica de cuál tomaste el material.`;
  }
  const free = Number(candidates[0].cantidad) - Number(candidates[0].reservada);
  if (free + 0.000001 < Number(line.cantidad)
    || Number(lots[0].qty_current) + 0.000001 < Number(line.cantidad)) {
    return `Saldo insuficiente de *${line.sku}*, lote *${line.lote}*, ubicación *${candidates[0].ubicacion}*: pediste ${line.cantidad} ${line.unidad || ''} y hay ${Math.min(free, Number(lots[0].qty_current))} libres.`;
  }
  line.validatedLotKey = key;
  return null;
}

async function validateDraftReplacementLots(db, draft, order) {
  draft.lotValidationMessage = null;
  const lines = [...(draft.materials || []), draft.materialPending].filter(Boolean);
  if (!lines.some(line => line.sku && line.cantidad != null && line.lote)) return;
  const materials = await orderMaterials(db, order.id);
  for (const line of lines) {
    if (!line.sku || line.cantidad == null || !line.lote) continue;
    const material = materials.find(item => item.sku === line.sku);
    const error = material
      ? await validateReplacementLot(db, material, line)
      : `El material *${line.sku}* no pertenece a *OP ID ${order.id}*.`;
    if (error) {
      line.loteIntentado = line.lote;
      line.loteAnterior ||= line.previousLot || null;
      line.lote = null;
      line.validatedLotKey = null;
      draft.materialsAnswered = false;
      draft.reviewShown = false;
      draft.lotValidationMessage ||= `${error} No se aceptó la corrección ni se modificó inventario. Indica el lote correcto de *${line.producto || line.sku}*.`;
    } else {
      delete line.loteIntentado;
      delete line.loteAnterior;
      delete line.previousLot;
    }
  }
}

function naturalLotCorrection(text, params) {
  const raw = normalize(text);
  const prefix = /^(?:correccion|correcion|corrijo|corrige|perdon|perdona)\b\s*[,;:-]?\s*/u.exec(raw);
  if (!prefix) return null;
  const remainder = raw.slice(prefix[0].length).trim();
  const spoken = /^(?:(?:las?|los?)\s+)?(\d+(?:[.,]\d+)?|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:und|unidades?)?\s*(?:de\s+)?(.+?)\s+(?:salieron|se\s+sacaron|(?:las?|los?)\s+(?:saque|tome))\s+(?:de|del)\s+(?:(?:lote|partida)\s+)?([a-z0-9][a-z0-9_-]{0,79})[.!]?\s*$/u.exec(remainder);
  if (spoken) return { product: spoken[2].trim(), amount: quantity(spoken[1]),
    lot: spoken[3].toUpperCase() };
  const ai = params?.avance_materiales?.correccion_lote;
  if (!ai || typeof ai !== 'object') return null;
  const lot = groundedLotHint(text, ai.lote);
  if (!lot) return null;
  const amount = quantity(ai.cantidad);
  const spokenAmount = /\b(\d+(?:[.,]\d+)?|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b/u.exec(remainder)?.[1];
  if (amount != null && quantity(spokenAmount) !== amount) return null;
  return { product: String(ai.producto || '').trim(), amount, lot };
}

function materialQuantityCorrection(text) {
  const raw = normalize(text);
  const prefix = /^(?:correccion|correcion|corrijo|corrige|cambia|cambio|modifica|ajusta|ajuste|perdon|perdona)\b/u.test(raw);
  const indexed = /\b(?:partida|fila|renglon)\s*#?\s*(\d+)\b/u.exec(raw);
  const quantityField = /\b(?:cantidad|reposicion|repuesto|total)\b/u.test(raw);
  // «Corrección partida 3, 100 gramos» identifica una sola fila y un solo dato.
  // Se analiza solo el texto posterior al número de partida para no tomar «3»
  // como cantidad si el operario aún no dijo cuál es el valor nuevo.
  const remainder = prefix && indexed ? raw.slice(indexed.index + indexed[0].length)
    .trim().replace(/^[,;:.-]\s*/u, '') : '';
  const bareIndexed = /^(?:(?:a|son|fueron|eran|es|era|quedaron|quedo)\s+)?(\d+(?:[.,]\d+)?|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s*(g|gramos?|und|unidad(?:es)?)?\s*[.!]?$/u.exec(remainder);
  const amount = quantity(raw.match(/\b(?:cantidad|reposicion|repuesto|total)\b(?:\s+(?:fue|era|es|de|a|por|quedo|quedaron|fueron))*\s*(\d+(?:[.,]\d+)?|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\b/u)?.[1]
    || bareIndexed?.[1]
    || raw.match(/\b(\d+(?:[.,]\d+)?|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s*(?:g|gramos?|und|unidad(?:es)?)?\s*[.!]?\s*$/u)?.[1]);
  const natural = /^(?:la\s+)?reposicion\s+de\s+(.+?)\s+(?:fue|era|es|quedo)\s+(?:de\s+)?/u.exec(raw);
  const targeted = /^(?:correccion|correcion|corrijo|corrige|cambia|cambio|modifica|ajusta|ajuste|perdon|perdona)\s*[:,.-]?\s*(?:la\s+)?(?:cantidad|reposicion|total)\s+(?:de\s+)?(.+?)\s+(?:a|por|es|fue|era)\s+/u.exec(raw);
  if (!(quantityField || bareIndexed) || amount == null || !(prefix || natural || targeted)) return null;
  const product = natural?.[1] || targeted?.[1] || null;
  if (!indexed && !product) return null;
  const spokenUnit = bareIndexed?.[2] || raw.match(/\b(?:\d+(?:[.,]\d+)?|una?|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(g|gramos?|und|unidad(?:es)?)\s*[.!]?$/u)?.[1] || null;
  return { index: indexed ? Number(indexed[1]) - 1 : null, product, amount, spokenUnit };
}

async function applyQuantityCorrection(db, draft, order, text) {
  const correction = materialQuantityCorrection(text);
  if (!correction) return false;
  const lines = draft.materials || [];
  let index = correction.index;
  if (index != null && (!Number.isSafeInteger(index) || index < 0 || index >= lines.length)) {
    throw guideError(`No existe la partida ${index + 1} en este cierre. Revisa el resumen; no cambié el borrador.`);
  }
  if (correction.product) {
    const available = await orderMaterials(db, order.id);
    const product = await resolveProductReference(db, correction.product, {
      productIds: available.map(row => row.producto_id),
      allowContextualPartial: true, allowScopedApproximate: true,
    });
    const matches = lines.map((line, position) => ({ line, position }))
      .filter(entry => entry.line.sku === product.siigo_code);
    if (index != null && lines[index].sku !== product.siigo_code) {
      throw guideError(`La partida ${index + 1} no corresponde a ${product.nombre}. No cambié el borrador.`);
    }
    if (index == null && matches.length !== 1) {
      throw guideError(matches.length
        ? `Hay ${matches.length} partidas de ${product.nombre}. Di «corrección: partida N, cantidad ${correction.amount} ${matches[0].line.unidad || 'und'}» usando el número del resumen; no cambié el borrador.`
        : `No hay una reposición registrada de ${product.nombre}. No cambié el borrador.`);
    }
    if (index == null) index = matches[0].position;
  }
  const line = lines[index];
  const amount = correction.amount;
  const grams = ['g', 'gr', 'gramo', 'gramos'].includes(String(line.unidad).toLowerCase());
  const spokenGrams = correction.spokenUnit && /^(?:g|gramos?)$/u.test(correction.spokenUnit);
  if (correction.spokenUnit && Boolean(spokenGrams) !== grams) {
    throw guideError(`La partida ${index + 1} se registra en ${line.unidad || 'und'}, no en ${correction.spokenUnit}. No cambié el borrador.`);
  }
  if (amount <= 0 || Math.abs(amount * 1000 - Math.round(amount * 1000)) > 0.000001
    || (!grams && !Number.isInteger(amount))) {
    throw guideError(`La cantidad de la partida ${index + 1} debe ser positiva y corresponder a ${line.unidad || 'und'}. No cambié el borrador.`);
  }
  line.cantidad = amount;
  line.validatedLotKey = null;
  if (draft.materialPending?.sku === line.sku && !draft.materialPending.lote) {
    draft.materialPending = null;
    draft.materialChoice = null;
  }
  draft.materialsAnswered = !draft.materialPending && !draft.materialQueue?.length;
  draft.reviewShown = false;
  draft.lotValidationMessage = null;
  return true;
}

function applyIndexedMaterialCorrection(draft, text) {
  const raw = normalize(text);
  const explicitCorrection = /^(?:correccion|correcion|corrijo|corrige|cambia|cambio|modifica|ajusta|ajuste|perdon|perdona|quita|elimina)\b/u.test(raw);
  const directedPart = /^(?:(?:la|el)\s+)?(?:partida|fila|renglon)\s*#?\s*\d+\s*[,;:]?\s*(?:va|van|queda|quedan|lo\s+(?:pongo|dejo|ubico))\s+(?:para|en|a)\s+(?:la\s+)?(?:ubicacion\s+)?[a-z][a-z0-9-]*\d[a-z0-9-]*[.!]?$/u.test(raw);
  if (!explicitCorrection && !directedPart) return false;
  const reference = /\b(?:partida|fila|renglon)\s*#?\s*(\d+)\b/u.exec(raw);
  if (!reference) return false;
  const index = Number(reference[1]) - 1;
  const line = draft.materials?.[index];
  if (!line) throw guideError(`No existe la partida ${reference[1]} en este cierre. No cambié el borrador.`);
  if (/^(?:quita|elimina)\b/u.test(raw)) {
    draft.materials.splice(index, 1);
  } else {
    const location = /\bubicacion\s*(?:(?:nueva|correcta)\s*)?(?:a|es|era|fue|en|:)?\s*([a-z]+\s*\d+[a-z0-9-]*)\b/u.exec(raw)?.[1]
      || /\b(?:va|van|queda|quedan|lo\s+(?:pongo|dejo|ubico))\s+(?:para|en|a)\s+(?:la\s+)?(?:ubicacion\s+)?([a-z]+\s*\d+[a-z0-9-]*)\b/u.exec(raw)?.[1];
    const lot = /\blote\s+(?:a|es|era|fue|:)\s*([a-z0-9][a-z0-9_-]*)\b/u.exec(raw)?.[1];
    const reason = /\b(?:causa|motivo)\s*(?:a|es|era|fue|por|:)?\s*(.+)$/u.exec(raw)?.[1];
    if (!location && !lot && !reason) return false;
    if (location) line.ubicacion = location.replace(/\s+/gu, '').toUpperCase();
    if (lot) line.lote = lot;
    if (reason) line.motivo = cleanMaterialCause(reason);
    line.validatedLotKey = null;
  }
  // El número de otra partida puede desplazarse al eliminar una fila.
  draft.materialChoice = null;
  draft.materialsAnswered = draft.materials.length > 0
    && !draft.materialPending && !draft.materialQueue?.length;
  draft.reviewShown = false;
  return true;
}

function declarativeMaterialCorrection(text) {
  const raw = String(text || '').trim().replace(/[.!]+$/u, '');
  const field = '(lote|cantidad|causa|motivo|ubicaci[oó]n)';
  const separator = '(?:\\s+(?:es|era|fue|sera|será|queda|quedo|quedó|debe\\s+ser|va\\s+a\\s+ser)\\s+|\\s*[:=]\\s*)';
  const fieldFirst = new RegExp(`^(?:(?:la|el)\\s+)?${field}\\s+(?:de|del)\\s+(?:(?:la|el|los|las)\\s+)?(.+?)${separator}(.+)$`, 'iu').exec(raw);
  const productFirst = !fieldFirst && new RegExp(`^(?:la|el|los|las)\\s+(.+?)\\s*[,;]?\\s+(?:(?:la|el)\\s+)?${field}${separator}(.+)$`, 'iu').exec(raw);
  const term = fieldFirst?.[2] || productFirst?.[1];
  if (!term || /\b(?:producto|terminado|conformes?|merma|correcci[oó]n)\b/iu.test(term)) return null;
  return { operation: 'corrige', field: fieldFirst?.[1] || productFirst?.[2],
    term, value: fieldFirst?.[3] || productFirst?.[3] };
}

async function applyMaterialCorrection(db, draft, order, text, params) {
  const raw = normalize(text);
  if (await applyQuantityCorrection(db, draft, order, text)) return true;
  if (applyIndexedMaterialCorrection(draft, text)) return true;
  if (draft.materialPending?.sku
    && /^(?:correccion|correcion|corrijo|corrige|cambia|cambio|modifica)\b.*\bcantidad\b/u.test(raw)) {
    const amount = quantity(new RegExp(`\\b(?:cantidad\\s*(?:es|a|por|de)?\\s*)${NUMBER}\\b`, 'u').exec(raw)?.[1]);
    const unit = String(draft.materialPending.unidad || '').toLowerCase();
    if (amount == null || amount <= 0 || Math.abs(amount * 1000 - Math.round(amount * 1000)) > 0.000001
      || (!['g', 'gr', 'gramo', 'gramos'].includes(unit) && !Number.isInteger(amount))) {
      throw guideError('Indica la cantidad nueva del material en su unidad correspondiente; no cambié el borrador.');
    }
    draft.materialPending.cantidad = amount;
    draft.materialPending.lote = null;
    draft.materialChoice = null;
    draft.materialsAnswered = false;
    draft.reviewShown = false;
    return true;
  }
  const followup = materialFollowup(text);
  const causeCorrection = /^(?:correccion|correcion|corrijo|corrige|perdon|perdona)\b\s*[,;:-]?\s*(?:la\s+)?(?:causa|motivo)\b/u.test(raw);
  const targetedCauseCorrection = /^(?:corrige|cambia|modifica)\s+(?:la\s+)?(?:causa|motivo)\s+de\s+.+\s+(?:a|por)\s+.+$/u.test(raw);
  const lotReply = /^(?:(?:salieron|se\s+sacaron|las?\s+saque|los?\s+saque)\s+(?:de|del)\s+lote|(?:correccion|correcion|perdon|perdona)\b\s*[,;:-]?\s*(?:el\s+)?lote)\b/u.test(raw);
  if ((causeCorrection && !targetedCauseCorrection) || lotReply) {
    const lines = [...(draft.materials || []), draft.materialPending].filter(Boolean);
    if (lines.length !== 1) throw guideError('Hay varios materiales en este cierre. Indica cuál quieres corregir; no cambié el borrador.');
    const line = lines[0];
    if (causeCorrection && followup.motivo) line.motivo = cleanMaterialCause(followup.motivo);
    if (lotReply && followup.lote) {
      line.previousLot = line.lote || line.loteAnterior || null;
      line.lote = followup.lote;
    }
    if (line === draft.materialPending) finishPendingDamage(draft);
    draft.materialsAnswered = !draft.materialPending && draft.materials.length > 0
      && draft.materials.every(item => item.sku && item.cantidad != null && item.lote && item.motivo);
    draft.reviewShown = false;
    return true;
  }
  const natural = naturalLotCorrection(text, params);
  if (natural && draft.materials?.length) {
    if (draft.materials.length > 1 && (!natural.product
      || !normalize(text).includes(normalize(natural.product)))) {
      throw guideError('Hay varias partidas en el cierre. Menciona el material que quieres corregir; no cambié el borrador.');
    }
    const available = await orderMaterials(db, order.id);
    const product = natural.product ? await resolveProductReference(db, natural.product, {
      productIds: available.map(row => row.producto_id),
      allowContextualPartial: true, allowScopedApproximate: true,
    }) : null;
    const matches = draft.materials.filter(line => (!product || line.sku === product.siigo_code)
      && (natural.amount == null || Number(line.cantidad) === natural.amount));
    if (matches.length !== 1) {
      throw guideError('No pude identificar una sola partida para corregir. Indica el material y, si hay varios lotes, el lote anterior; no cambié el borrador.');
    }
    const line = matches[0];
    if (draft.materials.some(other => other !== line && other.sku === line.sku && other.lote === natural.lot)) {
      throw guideError('Ese material y lote ya tienen una partida; indica el total en una sola.');
    }
    if (line.lote !== natural.lot) line.previousLot = line.lote || line.loteAnterior || null;
    line.lote = natural.lot;
    draft.materialsAnswered = true;
    return true;
  }
  const match = String(text || '').trim().match(/^(corrige|cambia|modifica|quita|elimina)\s+(?:(?:la|el)\s+)?(?:(lote|cantidad|causa|motivo|ubicaci[oó]n)\s+(?:de|del)\s+)?(?:(?:la|el|los|las)\s+)?(.+?)(?:\s+(?:a|por)\s+(.+))?$/iu);
  const correction = declarativeMaterialCorrection(text) || (match && {
    operation: match[1], field: match[2], term: match[3], value: match[4],
  });
  if (!correction || !draft.materials?.length) return false;
  const { operation, field, term, value } = correction;
  if (!['quita', 'elimina'].includes(normalize(operation)) && (!field || !value)) {
    throw guideError('Para corregir un material, indica el dato nuevo. Ejemplo: «corrige lote de tapa a L-123».');
  }
  const available = await orderMaterials(db, order.id);
  const product = await resolveProductReference(db, term, {
    productIds: available.map(row => row.producto_id),
    allowContextualPartial: true, allowScopedApproximate: true,
  });
  const matches = draft.materials.map((line, index) => ({ line, index }))
    .filter(entry => entry.line.sku === product.siigo_code);
  if (!matches.length) throw guideError(`No hay material repuesto registrado para ${product.nombre}.`);
  if (matches.length > 1) throw guideError(`Hay varios lotes de ${product.nombre}. Indica el lote anterior que quieres corregir; no cambié el borrador.`);
  const { line, index } = matches[0];
  if (['quita', 'elimina'].includes(normalize(operation))) {
    draft.materials.splice(index, 1);
    draft.materialsAnswered = draft.materials.length > 0;
    return true;
  }
  const newValue = value.trim();
  if (/\b(?:y|ademas)\s+(?:(?:la|el)\s+)?(?:causa|motivo|lote|cantidad|ubicaci[oó]n)\b/iu.test(newValue)) {
    throw guideError('Indica cada cambio de material por separado; no cambié el borrador.');
  }
  if (normalize(field) === 'cantidad') {
    const amount = quantity(newValue.replace(/\s*(?:und|unidades?|gramos?|g)$/iu, ''));
    if (amount == null || amount <= 0 || Math.abs(amount * 1000 - Math.round(amount * 1000)) > 0.000001
      || (!['g', 'gr', 'gramo', 'gramos'].includes(String(line.unidad).toLowerCase()) && !Number.isInteger(amount))) {
      throw guideError('La nueva cantidad debe ser positiva y corresponder a la unidad de este material.');
    }
    line.cantidad = amount;
  } else if (normalize(field) === 'lote') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u.test(newValue)) throw guideError('Indica un lote válido de máximo 80 caracteres.');
    if (draft.materials.some((other, position) => position !== index && other.sku === line.sku && other.lote === newValue)) {
      throw guideError('Ese material y lote ya tienen una partida; indica el total en una sola.');
    }
    if (line.lote !== newValue) line.previousLot = line.lote || line.loteAnterior || null;
    line.lote = newValue;
  } else if (['causa', 'motivo'].includes(normalize(field))) {
    if (newValue.length > 255 || /^(?:merma|perdida|reposicion|material)$/iu.test(normalize(newValue))) {
      throw guideError('Indica una causa concreta de máximo 255 caracteres.');
    }
    line.motivo = cleanMaterialCause(newValue);
  } else {
    line.ubicacion = newValue;
  }
  draft.materialsAnswered = true;
  return true;
}

async function beginMaterialDamage(db, draft, order, damage) {
  if (draft.materialPending) throw guideError('Termina primero el material pendiente antes de reportar otro daño.');
  const available = await orderMaterials(db, order.id);
  const product = await resolveProductReference(db, damage.product, {
    productIds: available.map(row => row.producto_id),
    allowContextualPartial: true, allowScopedApproximate: true,
  });
  const material = available.find(row => Number(row.producto_id) === Number(product.id));
  if (!material) throw guideError(`${damage.product} no es un material de OP ID ${order.id}`);
  draft.materialPending = {
    sku: material.sku, producto: material.nombre, unidad: material.unidad,
    cantidad: damage.quantity, motivo: damage.cause, lote: null, ubicacion: null,
    damageReport: true, replacementDecision: null,
  };
  draft.materialsAnswered = false;
}

function finishPendingDamage(draft) {
  const pending = draft.materialPending;
  if (!pending?.sku || pending.cantidad == null || !pending.lote || !pending.motivo) return;
  const { damageReport, replacementDecision, ...line } = pending;
  const existing = draft.materials.findIndex(item => item.sku === line.sku && item.lote === line.lote);
  if (existing >= 0) draft.materials[existing] = line;
  else draft.materials.push(line);
  draft.materialPending = null;
  draft.materialsAnswered = true;
}

async function resolveUnclassifiedWaste(db, draft, order, text) {
  const candidate = draft.unclassifiedWaste;
  if (!candidate) return false;
  if (finishedWasteReply(text) || (explicitFinishedWaste(text) && closeFields(text).waste == null)) {
    draft.waste = candidate.quantity;
    draft.reason = closeFields(text).reason || candidate.cause || null;
    draft.wasteClassified = true;
    draft.unclassifiedWaste = null;
    return true;
  }
  const term = materialReply(text);
  if (!term || /\b(?:cerrar|cerramos|cierre|produccion|conformes?)\b/u.test(term)
    || /^(?:si|no|confirmo|confirmo cierre|por\b.*|lote\b.*|ubicacion\b.*)$/u.test(term)) return false;
  const cause = term.match(/\b(?:por|causa|motivo|debido a)\s+([^.,;]+)$/u)?.[1]?.trim() || null;
  const materialDescription = term.replace(/\s+\b(?:por|causa|motivo|debido a)\b.*$/u, '')
    .replace(/\s+(?:danad[oa]s?|rot[oa]s?|perdid[oa]s?|defectuos[oa]s?)$/u, '').trim();
  const amountMatch = new RegExp(`^${NUMBER}\\s+(?:und|unidades?|gramos?|g)?\\s*(?:de\\s+)?(.+)$`, 'u').exec(materialDescription);
  const productTerm = amountMatch?.[2]?.trim() || materialDescription;
  try {
    await beginMaterialDamage(db, draft, order, {
      product: productTerm, quantity: amountMatch ? quantity(amountMatch[1]) : null,
      cause: cause || candidate.cause,
    });
  } catch (error) {
    if (error.code === 'PRODUCT_REFERENCE_NOT_FOUND') return false;
    throw error;
  }
  draft.unclassifiedWaste = null;
  return true;
}

async function applyMaterialReport(db, draft, order, text, params) {
  draft.materials ||= [];
  draft.materialPending ||= null;
  if (await applyMaterialCorrection(db, draft, order, text, params)) return;
  const damage = materialLossCandidate(text);
  if (damage) {
    await beginMaterialDamage(db, draft, order, damage);
    if (damage.replacement) {
      draft.materialPending.replacementDecision = true;
      draft.materialPending.lote = damage.replacementLot;
    }
    finishPendingDamage(draft);
    return;
  }
  if (draft.materialPending?.damageReport) {
    const pending = draft.materialPending;
    const answer = normalize(text);
    const aiAdvance = params.avance_materiales && typeof params.avance_materiales === 'object'
      ? params.avance_materiales : {};
    const aiLot = groundedLotHint(text, aiAdvance.lote_reposicion);
    if (pending.cantidad == null) {
      const amount = quantity(answer) ?? quantity(new RegExp(`^${NUMBER}\\b`, 'u').exec(answer)?.[1]);
      if (amount != null) {
        if (amount <= 0 || (!['g', 'gr', 'gramo', 'gramos'].includes(String(pending.unidad).toLowerCase())
          && !Number.isInteger(amount))) throw guideError('Indica una cantidad positiva en la unidad del material.');
        pending.cantidad = amount;
      }
      return;
    }
    if (pending.replacementDecision == null) {
      if (/^(?:no|no\s+(?:las?|los?)\s+repuse|no\s+repuse(?:\s+material)?)\b/u.test(answer)) {
        draft.materialPending = null;
        draft.materialsAnswered = false;
        return;
      }
      const explicitlyDeniesReplacement = /\bno\s+(?:(?:las?|los?)\s+)?(?:repuse|reponi|repusimos|saque|sacamos)\b/u.test(answer);
      const affirmative = !explicitlyDeniesReplacement
        && ((aiAdvance.confirmacion_reposicion === true && /^si\b/u.test(answer))
          || ((/^si\b/u.test(answer) || /\b(?:repuse|reponi|repusimos|saque|sacamos|fueron\s+sacad[oa]s?)\b/u.test(answer))
          && !/\b(?:no|sin)\b/u.test(answer)));
      if (affirmative || (aiAdvance.confirmacion_reposicion === true && aiLot
        && !/\b(?:no|sin)\b/u.test(answer))) {
        pending.replacementDecision = true;
      } else {
        return;
      }
    }
    const followup = materialFollowup(text);
    if (followup.lote || aiLot) pending.lote = followup.lote || aiLot;
    if (followup.ubicacion) pending.ubicacion = followup.ubicacion;
    if (pending.cantidad == null) pending.cantidad = quantity(text);
    if (pending.motivo == null && followup.motivo) pending.motivo = followup.motivo;
    finishPendingDamage(draft);
    return;
  }
  if (noReplacements(text)) {
    if (draft.materials.length) throw guideError('Ya hay reposiciones registradas. Indica qué partida quieres corregir o di «no hay más» si terminaste. No cambié el borrador.');
    draft.materials = [];
    draft.materialPending = null;
    draft.materialQueue = [];
    draft.materialsAnswered = true;
    draft.materialIssue = null;
    return;
  }
  const advance = params.avance_materiales && typeof params.avance_materiales === 'object'
    ? params.avance_materiales : {};
  if (replacementsFinished(text) || advance.finalizar === true) {
    if (draft.materialPending || draft.materialQueue?.length) throw guideError('Termina primero los materiales pendientes: faltan cantidad, lote o causa.');
    if (!draft.materials.length) throw guideError('Confirma expresamente si no repusiste material durante esta OP.');
    draft.materialsAnswered = true;
    draft.materialIssue = null;
    return;
  }
  const readyForMaterials = draft.conforming != null && draft.waste != null
    && (draft.waste === 0 || draft.reason) && (draft.conforming === 0 || draft.location);
  const changedMaterial = changedMaterialCandidate(text);
  const segmentOptions = { allowImplicit: readyForMaterials && !draft.materialPending };
  const spokenSegments = materialTextSegments(text, segmentOptions);
  let spoken = parseMaterialSegments(text, segmentOptions);
  if (!spoken.length && changedMaterial) spoken.push(changedMaterial);
  if (MATERIAL_START.test(String(text || '')) && !spoken.length && !draft.materialPending) {
    draft.materialPending = { sku: null, producto: null, cantidad: null, lote: null,
      motivo: null, unidad: null, ubicacion: null };
    draft.materialsAnswered = false;
    return;
  }
  const materials = spoken.length ? await orderMaterials(db, order.id) : [];
  const expandedList = !changedMaterial && await expandNamedMaterialList(db, materials, spoken);
  if (expandedList) spoken = expandedList;
  const hasNewMaterial = spoken.length > 0;
  const interpreted = Array.isArray(advance.items) && advance.items.length
    ? advance.items : Array.isArray(params.materiales_repuestos) && params.materiales_repuestos.length
      ? params.materiales_repuestos : [];
  const incoming = !expandedList && hasNewMaterial && !changedMaterial && interpreted.length === spoken.length
    ? spoken.map((said, index) => ({ ...interpreted[index],
      producto: said.producto || interpreted[index].producto || interpreted[index].sku,
      cantidad: said.cantidad ?? interpreted[index].cantidad,
      lote: said.lote || groundedLotHint(spokenSegments[index] || '', interpreted[index].lote),
      // El LLM puede sugerir una causa, pero debe constar en la frase de este
      // insumo. No trasladar la merma del PT ni «reposición» a todos los SKU.
      motivo: said.motivo || (() => {
        const candidate = cleanMaterialCause(interpreted[index].motivo || interpreted[index].causa);
        return candidate && normalize(spokenSegments[index] || '').includes(normalize(candidate))
          ? candidate : null;
      })(),
      ubicacion: said.ubicacion || groundedLocationHint(spokenSegments[index] || '', interpreted[index].ubicacion),
    })) : spoken;
  await stageReportedMaterials(db, draft, order, incoming, materials, changedMaterial);
  if (!incoming.length && draft.materialPending) await applyMaterialFollowup(db, draft, order, text);
  promoteQueuedMaterial(draft);
}

async function stageReportedMaterials(db, draft, order, incoming, materials, changedMaterial = false) {
  const pendingBeforeMessage = draft.materialPending;
  for (const item of incoming) {
    const productTerm = String(item.producto || item.sku || item.id_item || '').trim();
    const number = quantity(item.cantidad);
    const lot = String(item.lote || '').trim() || null;
    const reason = cleanMaterialCause(item.motivo || item.causa);
    const location = String(item.ubicacion || '').trim() || null;
    if (reason && /^(?:merma|perdida|pérdida|reposicion|reposición|material)$/iu.test(reason)) {
      throw guideError('Indica la causa concreta del material repuesto, por ejemplo ruptura, derrame o defecto.');
    }
    const product = productTerm ? await resolveReplacementMaterial(db, productTerm, materials, {
      allowScopedApproximate: true,
    }).catch(error => {
      if (error.code !== 'PRODUCT_REFERENCE_NOT_FOUND') throw error;
      const names = materials.map(row => `${row.nombre} (${row.sku})`).join(', ');
      throw guideError(`No identifiqué el material «${productTerm}». Los materiales de OP ID ${order.id} son: ${names}. Indícalo con su nombre o SKU. No cambié el borrador.`);
    }) : null;
    if (productTerm && !materials.some(row => Number(row.producto_id) === Number(product.id))) {
      throw guideError(`El producto ${productTerm} no es un material de OP ID ${order.id}`);
    }
    const recordedParts = changedMaterial && number == null
      ? draft.materials.map((line, index) => line.sku === product.siigo_code ? index + 1 : null)
        .filter(Boolean) : [];
    if (recordedParts.length) {
      const listed = recordedParts.join(', ');
      throw guideError(`Ya hay una reposición de ${product.nombre} en ${recordedParts.length === 1 ? 'la partida' : 'las partidas'} ${listed}. ¿Quieres corregirla o agregar otra reposición? Para corregir, di «cambia lote de partida ${recordedParts[0]}» o «partida ${recordedParts[0]}, cantidad nueva»; para agregar otra, indica cuántas unidades cambiaste. No cambié el borrador.`);
    }
    const differentPending = draft.materialPending?.sku && product
      && product.siigo_code !== draft.materialPending.sku;
    if (differentPending && pendingBeforeMessage) {
      throw guideError(`Primero completa ${draft.materialPending.producto} (${draft.materialPending.sku}). Puedes repetir su cantidad en palabras o cifras; después te mostraré sus lotes y podrás registrar otro SKU.`);
    }
    // Una segunda partida del mismo mensaje no debe sobrescribir la primera,
    // incluso si corresponde al mismo SKU pero se tomó de otro lote.
    const queued = Boolean(draft.materialPending && !pendingBeforeMessage);
    const pending = queued ? {} : draft.materialPending || {};
    const next = {
      sku: product?.siigo_code || pending.sku || null,
      producto: product?.nombre || pending.producto || productTerm || null,
      cantidad: number ?? pending.cantidad ?? null,
      lote: lot || pending.lote || null,
      motivo: reason || pending.motivo || null,
      unidad: product?.unit_label || materials.find(row => Number(row.producto_id) === Number(product?.id))?.unidad
        || pending.unidad || null,
      ubicacion: location || pending.ubicacion || null,
    };
    if (next.cantidad != null && next.cantidad <= 0) throw guideError('La cantidad de material repuesto debe ser mayor que cero.');
    if (next.cantidad != null && Math.abs(next.cantidad * 1000 - Math.round(next.cantidad * 1000)) > 0.000001) {
      throw guideError('La cantidad de material repuesto admite máximo tres decimales.');
    }
    if (next.cantidad != null && next.unidad && !['g', 'gr', 'gramo', 'gramos'].includes(String(next.unidad).toLowerCase())
      && !Number.isInteger(next.cantidad)) throw guideError(`${next.producto} debe informarse en unidades enteras.`);
    if (next.lote?.length > 80 || next.motivo?.length > 255) throw guideError('El lote o la causa exceden la longitud permitida.');
    if (next.sku && next.cantidad != null && next.lote && next.motivo) {
      const existing = draft.materials.findIndex(line => line.sku === next.sku
        && line.lote === next.lote && line.ubicacion === next.ubicacion);
      if (existing >= 0) draft.materials[existing] = next;
      else draft.materials.push(next);
      if (!queued) draft.materialPending = null;
      draft.materialsAnswered = !draft.materialPending && !draft.materialQueue?.length;
    } else if (queued) {
      draft.materialQueue ||= [];
      draft.materialQueue.push(next);
      draft.materialsAnswered = false;
    } else {
      draft.materialPending = next;
      draft.materialsAnswered = false;
    }
  }
}

async function applyMaterialFollowup(db, draft, order, text) {
  const followup = materialFollowup(text);
  const standaloneQuantity = quantity(text)
    ?? quantity(new RegExp(`^${NUMBER}\\s*(?:und|unidad(?:es)?|uds?|g|gramos?)\\.?$`, 'u')
      .exec(normalize(text))?.[1]);
  if (standaloneQuantity != null && draft.materialPending.cantidad == null) {
    if (standaloneQuantity <= 0) throw guideError('La cantidad de material repuesto debe ser mayor que cero.');
    if (Math.abs(standaloneQuantity * 1000 - Math.round(standaloneQuantity * 1000)) > 0.000001
      || (draft.materialPending.unidad
        && !['g', 'gr', 'gramo', 'gramos'].includes(String(draft.materialPending.unidad).toLowerCase())
        && !Number.isInteger(standaloneQuantity))) {
      throw guideError('La cantidad no corresponde a la unidad del material; revisa si debes responder en gramos o unidades enteras.');
    }
    draft.materialPending.cantidad = standaloneQuantity;
  }
  if (!draft.materialPending.sku && !followup.lote && !followup.motivo && standaloneQuantity == null) {
    const available = await orderMaterials(db, order.id);
    const product = await resolveProductReference(db, String(text || '').trim(), {
      productIds: available.map(row => row.producto_id),
      allowContextualPartial: true, allowScopedApproximate: true,
    });
    draft.materialPending.sku = product.siigo_code;
    draft.materialPending.producto = product.nombre;
    draft.materialPending.unidad = available.find(row => Number(row.producto_id) === Number(product.id))?.unidad
      || product.unit_label;
  }
  if (followup.lote) draft.materialPending.lote = followup.lote;
  if (followup.ubicacion) draft.materialPending.ubicacion = followup.ubicacion;
  const pendingCause = followup.motivo || (draft.materialPending.sku
    && draft.materialPending.cantidad != null && draft.materialPending.lote
    && !draft.materialPending.motivo ? directMaterialCause(text) : null);
  if (pendingCause) {
    if (/^(?:merma|perdida|pérdida|reposicion|reposición|material)$/iu.test(pendingCause)) {
      throw guideError('Indica la causa concreta del material repuesto, por ejemplo ruptura, derrame o defecto.');
    }
    draft.materialPending.motivo = pendingCause;
  }
  if (draft.materialPending.sku && draft.materialPending.cantidad != null
    && draft.materialPending.lote && draft.materialPending.motivo) {
    draft.materials.push(draft.materialPending);
    draft.materialPending = null;
    draft.materialsAnswered = true;
  }
}

function confirmed(text) {
  // El verbo, el cierre y el número deben constar en el mensaje del operario.
  // Solo se toleran variantes acotadas de la transcripción de «OP ID».
  return /^confirmo\s+(?:el\s+)?cierre(?:\s+de\s+produccion)?(?:\s+de(?:\s+la)?)?\s+op\s*(?:i\s*[dbv]?|y\s+de)?\s*#?\s*[1-9]\d*[.!]?$/u
    .test(normalize(closeUtterance(text)));
}

function confirmationAttempt(text) {
  const raw = normalize(closeUtterance(text));
  return confirmed(text)
    || /^(?:si|correcto|todo bien|adelante|confirmo|confirmar)(?:[,. ]+(?:el\s+)?cierre(?:\s+de\s+produccion)?(?:\s+de(?:\s+la)?)?(?:\s+op(?:\s+id)?\s+#?\s*[1-9]\d*)?)?[.!]?$/u.test(raw)
    || /^confirmo\s+(?:la\s+)?op(?:\s+id)?\s+#?\s*[1-9]\d*[.!]?$/u.test(raw)
    || /^(?:cerrar|cierre|cierro)(?:\s+(?:la\s+)?(?:orden|op))?[.!]?$/u.test(raw);
}

function confirmationHelp(orderId, prefix = '') {
  return `${prefix}Para cerrar la OP, escribe exactamente: *confirmo cierre OP ID ${orderId}*. El borrador sigue abierto y no se modificó inventario.`;
}

function rejected(text) {
  return /^(?:no|incorrecto|esta mal|corrige|quiero corregir)[.!]?$/u.test(normalize(text));
}

function jsonObject(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
}

async function pendingCloseDraft(db, userId, { lock = false } = {}) {
  const [rows] = await db.execute(
    `SELECT payload_json FROM produccion_cierre_borradores
      WHERE usuario_id = ? AND estado = 'PENDIENTE'
        AND (expira_en > NOW() OR actualizado_en > DATE_SUB(NOW(), INTERVAL 8 HOUR))
      LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [userId]
  );
  return rows.length ? jsonObject(rows[0].payload_json) : null;
}

function isCloseFollowup(text, draft) {
  if (!draft) return false;
  const raw = normalize(closeUtterance(text));
  // Si la primera selección ya se guardó pero la respuesta no llegó al chat,
  // repetir «opción N» debe mostrar el resumen, nunca caer en modo charla.
  if ((draft.materialChoice || draft.reviewShown || draft.materialPending?.discardedOrigin || draft.materialPending?.quantityNeedsVerification)
    && lotOptionNumber(raw) != null) return true;
  if (draft.materialChoice && /^(?:mas opciones|siguientes opciones|siguiente pagina|opciones anteriores|pagina anterior)$/u.test(raw)) return true;
  if (declarativeMaterialCorrection(raw)) return true;
  if (isLotChangeRequest(raw)) return true;
  if (materialLossCandidate(raw)) return true;
  if (changedMaterialCandidate(raw)) return true;
  if (confirmationAttempt(raw) || rejected(raw)) return true;
  if (/^op\s*(?:id\s*)?#?\s*[1-9]\d*[.!]?$/u.test(raw)) return true;
  if (/^(?:corrige|cambia|modifica|quita|elimina|correccion|correcion|corrijo|perdon|perdona)\b/u.test(raw)) return true;
  if (!draft.orderId && contextualOrderCandidate(raw, true)) return true;
  if (/\b(?:conformes?|mermas?|no conformes?|motivo|causa|ubicacion|dejar en|quedan en|por|repuse|repusimos|repuesto|lote|materiales?)\b/u.test(raw)) return true;
  if (closeFields(raw).location && /\b(?:va|van|queda|quedan|dejo|pongo)\s+(?:para|en|a)\b/u.test(raw)) return true;
  if (noReplacements(raw) || replacementsFinished(raw)) return true;
  if (draft.materialPending && raw.length < 120 && !/[?¿]/u.test(raw)) return true;
  if (draft.unclassifiedWaste && raw.length < 120 && !/[?¿]/u.test(raw)) return true;
  if (draft.conforming != null && draft.waste != null && (draft.conforming === 0 || draft.location)
    && parseMaterialSegments(raw, { allowImplicit: true }).length) return true;
  if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(raw) && /\d/u.test(raw)) return true;
  if (quantity(raw) != null) return true;
  if (draft.waste > 0 && !draft.reason && raw.length < 80 && !/[?¿]/u.test(raw)) return true;
  return false;
}

async function loadOrder(db, orderId, { lock = false } = {}) {
  const [rows] = await db.execute(
    `SELECT op.id, op.codigo_orden, op.estado, op.cantidad_planeada, op.producto_id,
            p.siigo_code AS sku, p.nombre AS producto
       FROM ordenes_produccion op JOIN productos p ON p.id = op.producto_id
      WHERE op.id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [orderId]
  );
  const order = rows[0];
  if (!order) throw guideError(`No existe la OP ID ${orderId}`, 404);
  return order;
}

async function suggestedLocation(db, productId) {
  const [rows] = await db.execute(
    `SELECT u.codigo FROM producto_ubicaciones pu
      JOIN ubicaciones u ON u.id = pu.ubicacion_id AND u.activa = 1
      JOIN bodegas b ON b.id = u.bodega_id AND b.activa = 1
      WHERE pu.producto_id = ? AND pu.activa = 1
      ORDER BY pu.prioridad, u.codigo LIMIT 1`, [productId]
  );
  return rows[0]?.codigo || null;
}

async function saveDraft(db, userId, draft) {
  await db.execute(
    `INSERT INTO produccion_cierre_borradores
       (usuario_id, orden_produccion_id, payload_json, estado, expira_en)
     VALUES (?, ?, ?, 'PENDIENTE', DATE_ADD(NOW(), INTERVAL 8 HOUR))
     ON DUPLICATE KEY UPDATE orden_produccion_id = VALUES(orden_produccion_id),
       payload_json = VALUES(payload_json), estado = 'PENDIENTE',
       expira_en = VALUES(expira_en), actualizado_en = NOW()`,
    [userId, draft.orderId || null, JSON.stringify(draft)]
  );
}

async function finishDraft(db, userId, draft) {
  await db.execute(
    `UPDATE produccion_cierre_borradores
        SET estado = 'CONFIRMADO', actualizado_en = NOW()
      WHERE usuario_id = ? AND estado = 'PENDIENTE' AND JSON_CONTAINS(payload_json, ?)`,
    [userId, JSON.stringify(draft)]
  );
}

function closeCorrectionHelp(draft) {
  const tips = [];
  if (draft.conforming != null || draft.waste != null || draft.location) {
    const finished = [];
    if (draft.conforming != null) finished.push('«conformes a [nueva cantidad]»');
    if (draft.waste != null) finished.push('«no conformes a [nueva cantidad]»');
    if (draft.waste > 0) finished.push('«la causa del producto no conforme es [nuevo motivo]»');
    if (draft.location) finished.push('«el conforme va para [nueva ubicación]»');
    tips.push(`• Producto terminado: para cambiar un dato, di ${finished.join(', ')}. Puedes dar varios cambios juntos.`);
  }

  const materials = draft.materials || [];
  const counts = new Map();
  for (const item of materials) counts.set(item.sku, (counts.get(item.sku) || 0) + 1);
  const unique = materials.find(item => counts.get(item.sku) === 1);
  if (unique) {
    const shortName = normalize(unique.producto).split(' ')[0];
    const ambiguousName = materials.some(item => item.sku !== unique.sku
      && normalize(item.producto).split(' ')[0] === shortName);
    const reference = shortName.length >= 3 && !ambiguousName ? shortName : unique.sku;
    const exampleQuantity = ['g', 'gr', 'gramo', 'gramos'].includes(normalize(unique.unidad))
      ? '100 g' : `2 ${unique.unidad || 'und'}`;
    tips.push(`• Insumo que aparece una sola vez: basta nombrarlo o indicar su SKU. Puedes decir «la causa de ${reference} es [nuevo motivo]», «el lote de ${reference} es [nuevo lote]», «la cantidad de ${reference} es ${exampleQuantity}» o «la ubicación de ${reference} es [nueva ubicación]». Para elegir otro lote sin dictarlo, di «cambio de lote en ${reference}». No necesitas decir «corrección» ni el número de partida.`);
  }
  if (materials.length) {
    const repeatedIndex = materials.findIndex(item => counts.get(item.sku) > 1);
    if (repeatedIndex >= 0) {
      const unit = materials[repeatedIndex].unidad || 'und';
      const exampleQuantity = ['g', 'gr', 'gramo', 'gramos'].includes(normalize(unit)) ? '100 g' : `2 ${unit}`;
      tips.push(`• El mismo insumo figura en varias partidas: indica cuál quieres cambiar, por ejemplo «cambia lote de partida ${repeatedIndex + 1}» o «partida ${repeatedIndex + 1}, cantidad ${exampleQuantity}».`);
    } else {
      tips.push('• Si más adelante un insumo figura en varias partidas, indica el número de partida que aparece en el resumen para distinguirlas.');
    }
  } else if (draft.materialPending?.sku) {
    tips.push(`• Insumo en curso: si la cantidad está mal, di «corrige cantidad a 2 ${draft.materialPending.unidad || 'und'}»; si el lote está mal, di «cambia lote». Termina este insumo antes de añadir otro.`);
  }
  return tips.length ? ['*Si necesitas corregir algo registrado*', ...tips] : [];
}

function originVerificationMessage(orderId, item) {
  return `🏭 *OP ID ${orderId} — verifica el origen de ${item.producto}*\n\nDescarté *${item.discardedOrigin}* y dejé sin efecto la lista anterior. Verifica de dónde sacaste el insumo o dime el lote que comprobaste físicamente. La reposición sigue pendiente y no se modificó inventario.`;
}

function quantityVerificationMessage(orderId, item) {
  return `🏭 *OP ID ${orderId} — cantidad de reposición por verificar*\n\n¿Cuántas ${item.unidad || 'und'} de ${item.producto} repusiste? Dime la cantidad cuando la hayas comprobado. No usaré la cantidad anterior para sugerir lotes o cerrar la OP.`;
}

function guideSummary(order, draft, locationHint, { consultation = false } = {}) {
  const choice = draft.materialChoice;
  if (!consultation && draft.materialPending?.quantityNeedsVerification) return quantityVerificationMessage(order.id, draft.materialPending);
  if (!consultation && draft.materialPending?.discardedOrigin) return originVerificationMessage(order.id, draft.materialPending);
  // Las consultas muestran el borrador completo sin consumir el menú de lotes.
  if (!consultation && choice) {
    const warning = draft.lotValidationMessage
      ? `⚠️ ${draft.lotValidationMessage}\n\n` : '';
    return `🏭 *OP ID ${order.id} — elige lote*\n\n${warning}${lotChoicePrompt(draft.materialChoice)}`;
  }
  const missing = [];
  if (draft.unclassifiedWaste) missing.push('identificar la merma mencionada');
  if (draft.conforming == null) missing.push('cantidad conforme');
  if (draft.waste == null && !draft.unclassifiedWaste) missing.push('cantidad no conforme de producto terminado');
  if (draft.waste > 0 && !draft.reason) missing.push('causa del producto no conforme');
  if (draft.conforming > 0 && !draft.location) missing.push('ubicación del producto terminado');
  const pending = draft.materialPending;
  const waitingForDecision = pending?.damageReport && pending.replacementDecision == null;
  if (pending) {
    const name = pending.producto || pending.sku;
    if (waitingForDecision) {
      missing.push(pending.cantidad == null ? `cantidad dañada${name ? ` de ${name}` : ' del insumo'}`
        : `confirmar si repusiste ${name || 'el insumo'}`);
    } else {
      const fields = [];
      if (!pending.sku) fields.push('identificar el insumo');
      if (pending.cantidad == null) fields.push('cantidad');
      if (!pending.lote) fields.push('lote');
      if (!pending.motivo) fields.push('motivo');
      const replacement = `la reposición${name ? ` de ${name}` : ''}`;
      missing.push(fields.length ? `${fields.join(' y ')} de ${replacement}` : `completar ${replacement}`);
    }
  }
  if (draft.materialQueue?.length) missing.push('revisar las demás reposiciones');
  if (!pending && !draft.materialQueue?.length && !draft.materialsAnswered) {
    missing.push(draft.materials?.length ? 'indicar si repusiste otro insumo' : 'indicar si hubo reposición de insumos');
  }
  if (draft.materialIssue) missing.push('aclarar un material que no se pudo registrar');
  if ((draft.materials || []).some(item => !item.lote)) missing.push('lote válido del material repuesto');
  if (choice) missing.push(choice.options.length ? 'cotejar un lote del material repuesto' : 'resolver la revisión de lote sin alternativas');
  const readyForReview = !missing.length && draft.conforming + draft.waste > 0;
  const lines = ['🏭 *OP ID ' + order.id + ' — cierre en borrador*',
    `Producto: ${order.producto} (${order.sku})`,
    `Plan: ${Number(order.cantidad_planeada)} und`,
    locationHint && draft.conforming !== 0
      ? `Ubicación sugerida para el producto terminado conforme: *${locationHint}* (verifica físicamente).` : null,
    ''].filter(line => line != null);
  if (readyForReview) {
    if (draft.lotValidationMessage) lines.push(`⚠️ ${draft.lotValidationMessage}`, '');
    lines.push('*Resumen para confirmar*',
      `• Producto terminado conforme: ${draft.conforming} und`,
      `• Producto terminado no conforme: ${draft.waste} und${draft.waste ? ` | Causa: ${draft.reason}` : ''}`,
      `• Ubicación del conforme: ${draft.conforming ? draft.location : 'no aplica'}`,
      '', '*Insumos repuestos*');
    lines.push(...(draft.materials || []).length
      ? draft.materials.map((item, index) =>
        `• Partida ${index + 1} — ${item.producto} (${item.sku}): ${item.cantidad} ${item.unidad || ''} | Lote de reposición: ${item.lote} | Causa: ${item.motivo}${item.ubicacion ? ` | Ubicación: ${item.ubicacion}` : ''}`)
      : ['• Ninguno']);
    const difference = Number(order.cantidad_planeada) - draft.conforming - draft.waste;
    lines.push('', `Conciliación de producto terminado: ${draft.conforming} conforme(s) + ${draft.waste} no conforme(s) = ${draft.conforming + draft.waste} und frente a ${Number(order.cantidad_planeada)} planeadas.`);
    if (difference !== 0) lines.push('', `Diferencia frente al plan: ${difference} und. Verifica este dato.`);
    lines.push('', 'Si repusiste otro SKU, lote o ubicación, repórtalo antes de confirmar; te mostraré sus lotes por separado.');
    lines.push('', ...closeCorrectionHelp(draft));
    lines.push(consultation ? 'Solo consultaste el borrador; no lo edité ni cerré la orden.'
      : `Revisa el resumen. Si está correcto, responde *confirmo cierre OP ID ${order.id}*.`);
    lines.push('', 'Este borrador no cierra la OP ni modifica inventario.');
    return lines.join('\n');
  }
  const captured = [];
  if (draft.conforming != null) captured.push(`• Conformes: ${draft.conforming} und`);
  if (draft.waste != null) captured.push(`• No conformes de producto terminado: ${draft.waste} und${draft.reason ? ` | Causa: ${draft.reason}` : ''}`);
  if (draft.location) captured.push(`• Ubicación del terminado: ${draft.location}`);
  if (draft.unclassifiedWaste) captured.push(`• Merma sin clasificar: ${draft.unclassifiedWaste.quantity} und${draft.unclassifiedWaste.cause ? ` | Causa indicada: ${draft.unclassifiedWaste.cause}` : ''}`);
  for (const [index, item] of (draft.materials || []).entries()) {
    const lot = item.lote || `pendiente${item.loteIntentado ? ` (se rechazó ${item.loteIntentado})` : ''}`;
    captured.push(`• Partida ${index + 1} — Insumo ${item.lote ? 'repuesto' : 'en corrección'}: ${item.cantidad} ${item.unidad || ''} de ${item.producto} | Lote ${lot} | Causa: ${item.motivo}${item.ubicacion ? ` | Ubicación: ${item.ubicacion}` : ''}${item.loteAnterior ? ` | Lote anterior sin ratificar: ${item.loteAnterior}` : ''}`);
  }
  if (pending) {
    const label = waitingForDecision ? 'Daño anotado, reposición por confirmar' : 'Reposición anotada en el borrador';
    const product = `${pending.producto || 'Insumo sin identificar'}${pending.sku ? ` (${pending.sku})` : ''}`;
    const amount = pending.cantidad == null ? 'pendiente' : `${pending.cantidad} ${pending.unidad || 'und'}`;
    const lot = pending.lote || `pendiente${pending.loteIntentado ? ` (se rechazó ${pending.loteIntentado})` : ''}`;
    captured.push(`• ${label}: ${product} | Cantidad: ${amount} | Lote: ${lot}${pending.ubicacion ? ` | Origen: ${pending.ubicacion}` : ''} | Motivo: ${pending.motivo || 'pendiente'}`);
  }
  if (draft.materialQueue?.length) {
    captured.push(`• Después: ${draft.materialQueue.map(item => `${item.producto} (${item.sku})`).join(', ')}. Se revisarán sus lotes uno por uno.`);
  }
  lines.push('*Registrado hasta ahora*', ...(captured.length ? captured : ['• Aún no hay datos del cierre.']),
    '', ...(draft.lotValidationMessage ? [`⚠️ ${draft.lotValidationMessage}`, ''] : []),
    `*Falta:* ${missing.length ? missing.join(', ') : 'revisar las cantidades'}.`);
  if (consultation && (choice || pending?.discardedOrigin || pending?.quantityNeedsVerification)) {
    if (choice) {
      const location = choice.ubicacion ? ` en ${choice.ubicacion}` : '';
      lines.push('', choice.options.length
        ? `Sigue pendiente el cotejo de lotes de ${choice.producto}${location}. No se seleccionó ninguna opción.`
        : `No hay ${choice.originalLot ? 'otros lotes' : 'lotes'} de ${choice.producto}${location} para la cantidad revisada.`);
    }
    if (pending?.discardedOrigin) lines.push('', `Origen por verificar: se descartó ${pending.discardedOrigin}.`);
    return [...lines, '', 'Solo consultaste el borrador; no lo edité ni cerré la orden.', 'No se modificó inventario.'].join('\n');
  }
  lines.push('', '*Siguiente paso*');
  if (draft.materialPending?.damageReport && draft.materialPending.replacementDecision == null) {
    if (draft.materialPending.cantidad == null) {
      lines.push(`¿Cuántas ${draft.materialPending.unidad || 'und'} de ${draft.materialPending.producto} se dañaron?`);
    } else {
      lines.push(`¿Repusiste ${draft.materialPending.cantidad} ${draft.materialPending.unidad || 'und'} de ${draft.materialPending.producto}? Responde *sí* o *no*. Si las repusiste, indica de qué lote las sacaste.`);
    }
  } else if (draft.materialPending?.damageReport && draft.materialPending.replacementDecision && !draft.materialPending.lote) {
    lines.push(`¿De qué lote sacaste ${draft.materialPending.cantidad} ${draft.materialPending.unidad || 'und'} de ${draft.materialPending.producto} para reponerlas?`);
  } else if (draft.materialPending?.damageReport && draft.materialPending.replacementDecision && !draft.materialPending.motivo) {
    lines.push(`¿Cuál fue la causa concreta del daño de ${draft.materialPending.producto}?`);
  } else if (draft.unclassifiedWaste) {
    lines.push(`Escuché «${draft.unclassifiedWaste.quantity} merma», pero no sé qué se dañó. ¿Fue *producto terminado* o un *insumo*? Puedes decir «producto terminado» o «corrección: fueron 2 tapas dañadas por ruptura».`);
  } else if (draft.conforming == null) {
    if (draft.conformingClarification != null) {
      lines.push(`Escuché ${draft.conformingClarification} unidades con un nombre de material. ¿Son *${draft.conformingClarification} productos terminados conformes*? Responde «${draft.conformingClarification} conformes» o corrige la cantidad.`);
    } else {
      lines.push('¿Cuántas unidades de producto terminado salieron conformes?');
    }
  }
  else if (draft.waste == null) lines.push('¿Cuántas unidades de producto terminado fueron no conformes? Si ninguna, responde «0 no conformes».');
  else if (draft.conforming === 0 && draft.waste === 0) lines.push('Ambas cantidades son cero. Corrige conformes o merma para poder cerrar.');
  else if (draft.waste > 0 && !draft.reason) lines.push('¿Cuál fue la causa del producto terminado no conforme?');
  else if (draft.conforming > 0 && !draft.location) {
    lines.push('¿En qué ubicación quedará el producto terminado conforme?');
  } else if (draft.materialPending) {
    const item = draft.materialPending;
    if (!item.sku) lines.push('¿Qué producto o alias repusiste? Debe ser un material de esta OP.');
    else if (item.cantidad == null) lines.push(`¿Cuánto ${item.producto} repusiste? Indica la unidad correspondiente.`);
    else if (!item.lote) lines.push(`¿De qué lote sacaste ${item.cantidad} ${item.producto}?`);
    else if (!item.motivo) lines.push(`¿Cuál fue la causa concreta de reponer ${item.producto} del lote ${item.lote}?`);
  } else if ((draft.materials || []).some(item => !item.lote)) {
    const item = draft.materials.find(line => !line.lote);
    lines.push(`Indica el lote correcto de ${item.producto}. Por ejemplo: «corrige lote de ${item.producto} a [lote]». El cierre sigue en borrador.`);
  } else if (draft.materialIssue) {
    lines.push(`No pude registrar una reposición: ${draft.materialIssue} Indica de nuevo ese material con la cantidad correcta. Cuando estén todos registrados, di *no hay más materiales* para revisar el cierre.`);
  } else if (!draft.materialsAnswered) {
    lines.push('¿Repusiste algún material de esta OP? Puedes decir uno o varios productos con cantidad, lote y causa; también por partes. Si no repusiste ninguno, di *no repuse material*.');
  } else {
    lines.push('Ambas cantidades están en cero. Corrige conformes o no conformes antes de cerrar.');
  }
  const corrections = closeCorrectionHelp(draft);
  lines.push('', ...(corrections.length ? [...corrections, ''] : []),
    'Puedes responder el siguiente paso o dar varios datos juntos. Conservaré lo ya registrado.',
    'Aún no se modifica inventario.');
  return lines.join('\n');
}

function completeCloseDraft(draft) {
  return draft.conforming != null && draft.waste != null
    && draft.conforming + draft.waste > 0 && (draft.waste === 0 || !!draft.reason)
    && (draft.conforming === 0 || !!draft.location)
    && draft.materialsAnswered && !draft.materialIssue
    && !draft.materialPending && !draft.materialQueue?.length
    && !draft.materialChoice && !draft.unclassifiedWaste
    && draft.materials.every(item => !!item.lote);
}

async function validateCloseFields(db, order, draft) {
  if (draft.conforming != null && (!Number.isInteger(draft.conforming) || draft.conforming < 0
      || draft.conforming > Number(order.cantidad_planeada))) {
    throw guideError(`Los conformes deben ser unidades enteras entre 0 y ${Number(order.cantidad_planeada)}.`);
  }
  if (draft.waste != null && (!Number.isInteger(draft.waste) || draft.waste < 0)) {
    throw guideError('La merma debe ser cero o un número entero de unidades.');
  }
  if (draft.location) draft.location = await validateActiveCloseLocation(db, draft.location);
}

async function validateActiveCloseLocation(db, location) {
  const [locations] = await db.execute(
    `SELECT u.codigo FROM ubicaciones u JOIN bodegas b ON b.id = u.bodega_id
      WHERE UPPER(u.codigo) = UPPER(?) AND u.activa = 1 AND b.activa = 1 LIMIT 1`,
    [location]
  );
  if (!locations.length) throw guideError(`La ubicación ${location} no existe o no está activa. Indica otra.`);
  return locations[0].codigo;
}

function draftFieldText(value, maxLength, label) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw guideError(`Indica un valor válido para ${label}.`);
  }
  return value.trim();
}

function structuredQuantity(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw guideError(`Indica una cantidad entera de cero o más para ${label}.`);
  }
  return value;
}

async function editCloseMaterial(db, order, draft, edit) {
  const fields = ['cantidad', 'lote', 'ubicacion', 'motivo'];
  checkDraftFields(edit, ['producto', 'partida', ...fields], 'Indica el material o partida y el dato nuevo.');
  if (!fields.some(field => Object.hasOwn(edit, field))) throw guideError('¿Qué dato quieres cambiar de ese material?');
  const lines = draft.materials || [];
  let candidates = lines;
  if (Object.hasOwn(edit, 'partida')) {
    if (!Number.isSafeInteger(edit.partida) || edit.partida < 1 || !lines[edit.partida - 1]) {
      throw guideError('Indica el número de una partida que aparece en el resumen.');
    }
    candidates = [lines[edit.partida - 1]];
  }
  if (Object.hasOwn(edit, 'producto')) {
    const term = draftFieldText(edit.producto, 255, 'el producto');
    const allowed = await orderMaterials(db, order.id);
    const product = await resolveProductReference(db, term, {
      productIds: allowed.map(row => row.producto_id), allowContextualPartial: true,
    });
    candidates = candidates.filter(line => line.sku === product.siigo_code);
    if (!Object.hasOwn(edit, 'partida') && draft.materialPending?.sku === product.siigo_code) {
      throw guideError('Hay un insumo en curso con ese mismo SKU. Indica el número de la partida del resumen.');
    }
  }
  if (candidates.length !== 1 || (draft.materialPending && edit.partida == null && edit.producto == null)) {
    throw guideError('¿Qué partida de insumo repuesto quieres cambiar? Indica su nombre o número del resumen.');
  }
  const [line] = candidates;
  const choice = draft.materialChoice;
  const choosingThisLot = choice?.target === 'existing' && lines[choice.index] === line;
  if (choosingThisLot && !Object.hasOwn(edit, 'lote')
    && (Object.hasOwn(edit, 'cantidad') || Object.hasOwn(edit, 'ubicacion'))) {
    throw guideError('Indica también el lote correcto de esta partida para revisar su disponibilidad.');
  }
  if (Object.hasOwn(edit, 'cantidad')) {
    const amount = edit.cantidad;
    const grams = ['g', 'gr', 'gramo', 'gramos'].includes(String(line.unidad || '').toLowerCase());
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999
      || (grams ? Number(amount.toFixed(3)) !== amount : !Number.isSafeInteger(amount))) {
      throw guideError(`Indica una cantidad positiva en ${line.unidad || 'und'} para ese material.`);
    }
    line.cantidad = amount;
  }
  if (Object.hasOwn(edit, 'lote')) {
    const lot = draftFieldText(edit.lote, 80, 'el lote').toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]*$/u.test(lot)) throw guideError('Indica un código de lote válido.');
    line.lote = lot;
  }
  if (Object.hasOwn(edit, 'ubicacion')) line.ubicacion = draftFieldText(edit.ubicacion, 80, 'la ubicación');
  if (Object.hasOwn(edit, 'motivo')) {
    const cause = draftFieldText(edit.motivo, 255, 'la causa');
    if (/^(?:merma|perdida|reposicion|material)$/iu.test(normalize(cause))) {
      throw guideError('¿Cuál fue la causa concreta del daño de ese material?');
    }
    line.motivo = cleanMaterialCause(cause);
  }
  if (lines.some(other => other !== line && other.sku === line.sku && other.lote
    && normalize(other.lote) === normalize(line.lote)
    && normalize(other.ubicacion) === normalize(line.ubicacion))) {
    throw guideError('Ese SKU ya tiene una partida para el mismo lote y ubicación. Indica el total en una sola.');
  }
  if (choosingThisLot && Object.hasOwn(edit, 'lote')) draft.materialChoice = null;
}

async function closeDraftForEdit({ db, userId, rawText, params, implicitContext }) {
  const spokenOrderId = closeOrderReference(rawText, params);
  const prior = await pendingCloseDraft(db, userId);
  if (!prior?.orderId || (!spokenOrderId && !implicitContext)) {
    throw guideError('Retoma el borrador de cierre con su OP ID antes de registrar ese cambio.');
  }
  if ((spokenOrderId && spokenOrderId !== prior.orderId)
    || (params.id_orden != null && referenceKey(params.id_orden) !== prior.orderId)) {
    throw guideError(`Tu borrador activo corresponde a OP ID ${prior.orderId}. ¿Qué orden quieres corregir?`);
  }
  return prior;
}

function assertCloseMaterialRemoval(rawText, evidence, material) {
  const error = 'Indica explícitamente qué partida quieres quitar del borrador; no se modificó nada.';
  checkDraftFields(material, ['partida', 'producto', 'eliminar'], error);
  if (material.eliminar !== true || !Number.isSafeInteger(material.partida) || material.partida < 1) throw guideError(error);
  const removal = /\b(?:quit\w*|elimin\w*|retir\w*|borr\w*|descart\w*|sac\w*|anul\w*)\s+(?:(?:la|el|esa|ese)\s+)?(?:partida|fila|renglon)\b/u;
  for (const value of [rawText, evidence]) {
    const text = normalize(value);
    const match = removal.exec(text);
    if (!match || /[?¿]/u.test(text) || /\b(?:no|ni|nunca|quiza|quizas|tal vez|puede que)\b/u.test(text.slice(0, match.index))
      || !mentionsOnlyClosePart(text, material.partida)) throw guideError(error);
  }
}

function mentionsOnlyClosePart(text, part) {
  if (!Number.isSafeInteger(part) || part < 1) return false;
  const ordinals = Object.keys(LOT_ORDINALS).join('|');
  const label = '(?:partida|fila|renglon)';
  const references = [...text.matchAll(new RegExp(`\\b(?:${label}\\s*(?:numero\\s+)?#?\\s*${NUMBER}|(${ordinals})\\s+${label})\\b`, 'gu'))];
  if (references.length !== 1) return false;
  const [ref, number, ordinal] = references[0];
  const start = references[0].index;
  return (ordinal ? LOT_ORDINALS[ordinal] : quantity(number)) === part
    && !new RegExp(`\\b(?:${ordinals})\\s+(?:y|o|u|ni)\\s+(?:(?:la|el)\\s+)?$`, 'u').test(text.slice(0, start))
    && !new RegExp(`^\\s*[,;]?\\s*(?:y|o|u|ni)\\s+(?:(?:la|el)\\s+)?(?:${NUMBER}|${ordinals})\\b`, 'u').test(text.slice(start + ref.length));
}

async function removeRegisteredCloseMaterial(db, draft, prior, order, edit, rawText) {
  const index = edit.partida - 1;
  const fingerprint = createHash('sha256').update(normalize(rawText).replace(/[.!]+$/u, '')).digest('hex');
  const handled = draft.removedMaterialRequests || [];
  if (handled.includes(fingerprint)) {
    throw guideError('Esa solicitud ya quitó una partida. Revisa el resumen antes de quitar otra; no hice más cambios.');
  }
  const line = draft.materials?.[index];
  if (!line || JSON.stringify(line) !== JSON.stringify(prior.materials?.[index])) {
    throw guideError('Esa partida ya no figura igual en el borrador. Revisa el resumen; no se modificó nada.');
  }
  if (Object.hasOwn(edit, 'producto')) {
    const { producto } = structuredMaterialData(rawText, { producto: edit.producto }, rawText);
    const materials = await orderMaterials(db, order.id);
    if (!materials.length) throw guideError('La OP no tiene insumos registrados. No cambié el borrador.');
    const product = await resolveProductReference(db, producto, {
      productIds: materials.map(item => item.producto_id), allowContextualPartial: true,
    });
    if (product.siigo_code !== line.sku) throw guideError('El insumo indicado no coincide con esa partida. No cambié el borrador.');
  }
  draft.materials.splice(index, 1);
  if (!draft.materials.length) draft.materialsAnswered = false;
  if (draft.materialChoice?.target === 'existing') draft.materialChoice = null;
  draft.removedMaterialRequests = [...handled.slice(-19), fingerprint];
  return `Quité la partida ${edit.partida} de *${line.producto || line.sku}* solo del borrador. No se modificó inventario.`;
}

async function recoverMaterialDraft(input, prior, reason, advance = {}) {
  // A rescued edit cannot confirm a close. The normal material guide checks
  // optional material hints against the operator's literal message.
  const result = await advanceCloseGuide({ ...input, params: advance, requiredDraftOrderId: prior.orderId });
  return { ...result, materialDraftRecovery: reason };
}

function hasReportedQuantity(evidence, amount) {
  return [...normalize(evidence).matchAll(new RegExp('\\b' + NUMBER + '\\b', 'gu'))].some(match => quantity(match[0]) === amount);
}

function validateFinishedReportEvidence(rawText, data) {
  const fields = ['conformes', 'merma_pt', 'motivo_merma_pt', 'ubicacion_pt'];
  checkDraftFields(data, ['evidencia', ...fields], 'Indica el resultado del producto terminado.');
  assertDraftEvidence(rawText, data.evidencia);
  if (!fields.some(key => Object.hasOwn(data, key))) throw guideError('Indica qué dato del terminado quieres registrar.');
  for (const key of ['conformes', 'merma_pt']) {
    if (Object.hasOwn(data, key) && !hasReportedQuantity(data.evidencia, data[key])) {
      throw guideError('Indica las cantidades del producto terminado que acabas de verificar.');
    }
  }
  if ((data.merma_pt > 0 || data.motivo_merma_pt) && materialLossCandidate(data.evidencia)
    && !explicitFinishedWaste(data.evidencia)) {
    throw guideError('Separa los daños de insumos de las unidades terminadas no conformes.');
  }
  if (Object.hasOwn(data, 'ubicacion_pt') && !groundedLocationHint(data.evidencia, data.ubicacion_pt)) {
    throw guideError('Indica la ubicación del terminado que acabas de mencionar.');
  }
  if (Object.hasOwn(data, 'motivo_merma_pt')
    && !normalize(data.evidencia).includes(normalize(data.motivo_merma_pt))) {
    throw guideError('Indica la causa del producto terminado no conforme.');
  }
}

function structuredMaterialData(rawText, data, evidence, { allowSpokenOrigin = false } = {}) {
  assertDraftEvidence(rawText, evidence);
  const words = value => normalize(value).replace(/[^a-z0-9-]+/gu, ' ').trim();
  const mentions = value => words(value) && (' ' + words(evidence) + ' ').includes(' ' + words(value) + ' ');
  const producto = draftFieldText(data.producto, 255, 'el insumo');
  if (!mentions(producto)) throw guideError('Indica qué insumo de esta OP reportas.');
  const cantidad = data.cantidad ?? null;
  if (cantidad != null && (!Number.isFinite(cantidad) || cantidad <= 0 || cantidad !== Number(cantidad.toFixed(3))
    || !hasReportedQuantity(evidence, cantidad))) {
    throw guideError('Indica la cantidad del insumo en la unidad que muestra la OP.');
  }
  const cause = data.motivo == null ? null : draftFieldText(data.motivo, 255, 'el motivo');
  if (cause && !mentions(cause)) throw guideError('Indica la causa concreta para ese insumo.');
  const lote = data.lote == null ? null : groundedLotHint(evidence, data.lote);
  if (data.lote != null && !lote) throw guideError('Indica el lote que viste físicamente o pide ver los lotes disponibles.');
  const exactLocation = data.ubicacion == null ? null : groundedLocationHint(evidence, data.ubicacion);
  const spokenOrigin = !exactLocation && allowSpokenOrigin && data.lote == null && data.ubicacion != null
    ? groundedSpokenLocation(evidence, data.ubicacion) : null;
  const ubicacion = exactLocation || spokenOrigin;
  if (data.ubicacion != null && !ubicacion) throw guideError('Indica la ubicación real de donde tomaste el insumo.');
  return { producto, cantidad, motivo: cleanMaterialCause(cause), lote, ubicacion, spokenOrigin };
}

async function decideDamagedMaterialReplacement(db, draft, order, advance, evidence, { clarifyRegistered = false } = {}) {
  const pending = draft.materialPending;
  if (!pending?.sku || (!pending.damageReport && !pending.discardedOrigin) || pending.cantidad == null || pending.lote) {
    if (clarifyRegistered && !pending && !draft.materialQueue?.length && draft.materials?.length
      && advance.confirmacion_reposicion === false && advance.lote_reposicion == null && advance.ubicacion == null) {
      return clarifyDraft('CERRAR_ORDEN_PRODUCCION', 'alcance_reposicion');
    }
    throw guideError('No hay un insumo dañado pendiente de esa decisión. Revisa el borrador antes de continuar.');
  }
  const replaced = advance.confirmacion_reposicion;
  if (typeof replaced !== 'boolean') throw guideError('¿Repusiste el insumo que está en curso?');
  const verifyingOrigin = Boolean(pending.discardedOrigin);
  if (verifyingOrigin && (!replaced || advance.lote_reposicion == null)) {
    throw guideError('Primero verifica el origen o dime el lote que comprobaste físicamente. No cambié el borrador.');
  }
  if (!replaced) {
    if (advance.lote_reposicion != null || advance.ubicacion != null) throw guideError('Si no lo repusiste, no indiques un lote ni una ubicación de reposición.');
    draft.materialPending = null;
    draft.materialChoice = null;
    draft.materialsAnswered = false;
    promoteQueuedMaterial(draft);
    return;
  }
  const lot = advance.lote_reposicion == null ? null : groundedLotHint(evidence, advance.lote_reposicion);
  const location = advance.ubicacion == null ? null : groundedLocationHint(evidence, advance.ubicacion);
  if (advance.lote_reposicion != null && !lot) throw guideError('Indica el lote que cotejaste o dime de qué ubicación tomaste el insumo.');
  if (advance.ubicacion != null && !location) throw guideError('Indica la ubicación real de donde tomaste el insumo.');

  const previousLocation = draft.materialChoice?.target === 'pending' ? draft.materialChoice.ubicacion : null;
  pending.replacementDecision = true;
  pending.ubicacion = location || pending.ubicacion || previousLocation || null;
  pending.lote = lot;
  delete pending.discardedOrigin;
  draft.materialChoice = null;
  finishPendingDamage(draft);
  await validateDraftReplacementLots(db, draft, order);
  if (verifyingOrigin && draft.lotValidationMessage) throw guideError(draft.lotValidationMessage);
  if (draft.materialPending?.sku && !draft.materialPending.lote) {
    await startLotChoice(db, draft, order, 'pending');
  } else if (!draft.materialPending && draft.materials.some(item => item.sku && item.cantidad != null && !item.lote)) {
    await startLotChoice(db, draft, order, 'existing', draft.materials.findIndex(item => !item.lote));
  }
}

async function correctPendingReplacementQuantity(db, draft, order, rawText, advance, evidence) {
  const pending = draft.materialPending;
  if (!pending?.sku || (pending.cantidad == null && !pending.quantityNeedsVerification)
    || pending.lote || (pending.damageReport && !pending.replacementDecision)) {
    throw guideError('No hay una reposición pendiente de lote para corregir. No cambié el borrador.');
  }
  const data = structuredMaterialData(rawText, advance, evidence);
  const literal = normalize(evidence);
  const stated = new Set([...literal.matchAll(new RegExp(`(?<![a-z0-9_-])${NUMBER}(?![a-z0-9_-])`, 'gu'))]
    .filter(match => !/\bno[\s:,]+$/u.test(literal.slice(0, match.index)))
    .map(match => quantity(match[1])));
  const grams = ['g', 'gr', 'gramo', 'gramos'].includes(normalize(pending.unidad));
  const countText = pending.quantityNeedsVerification ? normalize(rawText).replace(SPOKEN_CLOSE_ORDER, '') : null;
  if (stated.size !== 1 || !stated.has(data.cantidad) || data.cantidad > 999999999
    || (!grams && !Number.isSafeInteger(data.cantidad))
    || (countText !== null && !groundedCorrectionQuantity(countText, evidence, data.cantidad, pending))) {
    throw guideError(`¿Cuál es la nueva cantidad de la reposición en ${pending.unidad || 'und'}? No cambié el borrador.`);
  }

  const materials = await orderMaterials(db, order.id);
  const product = await resolveReplacementMaterial(db, data.producto, materials);
  if (product.siigo_code !== pending.sku) throw guideError('Ese insumo no corresponde a la reposición pendiente. No cambié el borrador.');
  if ([...(draft.materials || []), ...(draft.materialQueue || [])].some(item => item.sku === pending.sku)) {
    throw guideError('Hay más de una reposición de ese insumo. Indica cuál quieres corregir; no cambié el borrador.');
  }

  const choice = draft.materialChoice;
  const location = choice?.target === 'pending' && choice.sku === pending.sku ? choice.ubicacion : pending.quantityLookupLocation;
  pending.cantidad = data.cantidad;
  delete pending.quantityNeedsVerification;
  delete pending.quantityLookupLocation;
  await startLotChoice(db, draft, order, 'pending', null, location);
}

function spokenCorrectionCounts(text) {
  return [...text.matchAll(new RegExp(`(?<![a-z0-9_-])${NUMBER}(?![a-z0-9_-])`, 'gu'))]
    .filter(match => !/\b(?:no|ni)\s+(?:(?:son|eran|fueron|use|repuse)\s+)?$/u.test(text.slice(0, match.index)))
    .map(match => ({ amount: quantity(match[1]), unit: /^\s+(g|gr|gramos?|kg|kilos?|und|uds?|unidades?)\b/u
      .exec(text.slice(match.index + match[0].length))?.[1] }));
}

function groundedCorrectionQuantity(rawText, evidence, amount, line) {
  const raw = normalize(rawText);
  if (/[?¿]/u.test(raw) || hasUncertainReplacementQuantity(raw)
    || /\b(?:creo que|tal vez|quizas?|puede que|aproximadamente|no se si|no estoy segur[oa]|no recuerdo cuantas?)\b/u.test(raw)) return false;
  const stated = spokenCorrectionCounts(raw);
  const contrast = /\b(?:pero|en realidad|al final|ahora|lo correcto es)\b|\bde\s+\d+(?:[.,]\d+)?\s+a\s+/gu;
  const decisive = [...raw.matchAll(contrast)].map(match => spokenCorrectionCounts(raw.slice(match.index + match[0].length)))
    .filter(counts => counts.length).at(-1) || stated;
  if (!decisive.length || decisive.some(count => count.amount !== amount)
    || !spokenCorrectionCounts(normalize(evidence)).some(count => count.amount === amount)) return false;
  // An earlier number is allowed only as the old count, not as a second correction.
  if (amount !== Number(line.cantidad) && stated.some(count => count.amount !== amount && count.amount !== Number(line.cantidad))) return false;
  const grams = ['g', 'gr', 'gramo', 'gramos'].includes(normalize(line.unidad));
  return decisive.every(({ unit }) => !unit || (grams ? /^(?:g|gr|gramos?)$/u : /^(?:und|uds?|unidades?)$/u).test(unit));
}

function combinedQuantityEvidence(rawText, finished, material) {
  const text = rawText.trim().normalize('NFC');
  const spans = draftEvidenceSpans(text, [finished.evidencia, material.evidencia]);
  if (!spans) throw guideError('Separa la evidencia de los conformes de la cantidad del insumo. No cambié el borrador.');
  // Remove only the other field's counts; nearby negations must still be visible to the validator.
  const withoutCounts = ([start, end]) => {
    const masked = text.slice(start, end).replace(/(?<![\p{L}\p{N}_-])(?:\d+(?:[.,]\d+)?|\p{L}+)(?![\p{L}\p{N}_-])/gu,
      token => quantity(token) == null ? token : ' '.repeat(token.length));
    return text.slice(0, start) + masked + text.slice(end);
  };
  return { finished: withoutCounts(spans[1]), material: withoutCounts(spans[0]) };
}

async function registeredReplacementByAlias(db, draft, order, term) {
  const lines = draft.materials || [];
  if (!lines.length) throw guideError('No hay una reposición registrada para corregir. No cambié el borrador.');
  const inProgress = [draft.materialPending, ...(draft.materialQueue || [])].filter(Boolean);
  const skus = new Set([...lines, ...inProgress].map(item => item.sku));
  const materials = (await orderMaterials(db, order.id)).filter(item => skus.has(item.sku));
  if (!materials.length) throw guideError('No hay insumos de esa OP para corregir. No cambié el borrador.');
  const product = await resolveReplacementMaterial(db, term, materials);
  const matching = lines.filter(item => item.sku === product.siigo_code);
  if (matching.length > 1 || (matching.length && inProgress.some(item => item.sku === product.siigo_code))) {
    throw guideError('Hay más de una reposición de ese insumo. Indica cuál partida quieres corregir; no cambié el borrador.');
  }
  const [line] = matching;
  if (!line?.lote) {
    throw guideError('No hay una partida única con lote verificado para ese insumo. Revisa el borrador antes de corregirla.');
  }
  return { line, index: lines.indexOf(line), material: materials.find(item => item.sku === line.sku) };
}

async function correctRegisteredReplacementQuantity(db, draft, order, rawText, advance, evidence) {
  const data = structuredMaterialData(rawText, advance, rawText);
  const { line, index, material } = await registeredReplacementByAlias(db, draft, order, data.producto);
  if (draft.materialChoice?.target === 'existing' && draft.materialChoice.index === index) {
    throw guideError('Hay una selección de lote en curso para esa partida. Revísala antes de cambiar la cantidad.');
  }
  const grams = ['g', 'gr', 'gramo', 'gramos'].includes(normalize(line.unidad));
  if (data.cantidad == null || data.cantidad > 999999999 || (!grams && !Number.isSafeInteger(data.cantidad))
    || !groundedCorrectionQuantity(rawText, evidence, data.cantidad, line)) {
    throw guideError(`¿Cuál es la cantidad nueva de esa partida en ${line.unidad || 'und'}? No cambié el borrador.`);
  }
  const candidate = { ...line, cantidad: data.cantidad };
  const error = await validateReplacementLot(db, material, candidate);
  if (error) throw guideError(`${error} Conservé la cantidad, el lote y la ubicación anteriores.`);
  line.cantidad = candidate.cantidad;
  line.validatedLotKey = candidate.validatedLotKey;
}

function groundedReplacementReason(rawText, evidence, motive) {
  const value = normalize(motive);
  if (!value || /^(?:no|ni)\s+(?:fue|es|era)\b/u.test(value)) return false;
  const literal = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(`(?<![a-z0-9_-])${literal}(?![a-z0-9_-])`, 'gu');
  if (!normalize(evidence).match(pattern)) return false;
  const raw = normalize(rawText);
  const mentions = [...raw.matchAll(pattern)];
  // Verify the reason supplied by BBC against its full context, even if its evidence omits a negation.
  return mentions.length > 0 && mentions.every(({ index }) => {
    const prefix = raw.slice(0, index).split(/[.!?;:]|\b(?:sino|pero|en cambio)\b|,\s*(?=(?:fue|era|es)\b)/u).at(-1);
    const suffix = raw.slice(index + value.length).split(/[.!;:]/u)[0];
    return !/[¿?]/u.test(prefix + suffix)
      && !/\b(?:no|ni|nunca|tampoco|quizas?|tal vez|puede que|creo que)\b/u.test(prefix);
  });
}

function verifiedReplacementReason(rawText, evidence, value) {
  const motivo = draftFieldText(value, 255, 'el motivo de la reposición');
  const clean = cleanMaterialCause(motivo);
  if (!clean || quantity(clean) != null || /^(?:si|no|ok|listo|correcto)$/u.test(normalize(clean))
    || !groundedReplacementReason(rawText, evidence, clean)) {
    throw guideError('¿Cuál es el motivo correcto de esa reposición? No cambié el borrador.');
  }
  return clean;
}

async function correctRegisteredReplacementReason(db, draft, order, rawText, advance, evidence) {
  const { producto } = structuredMaterialData(rawText, { producto: advance.producto }, rawText);
  const motivo = verifiedReplacementReason(rawText, evidence, advance.motivo);
  const { line } = await registeredReplacementByAlias(db, draft, order, producto);
  line.motivo = motivo;
}

async function completePendingReplacementReason(db, draft, prior, order, rawText, advance, evidence) {
  const line = draft.materialPending;
  if (!line?.sku || !line.lote || !line.ubicacion || !(Number(line.cantidad) > 0) || line.motivo
    || line.discardedOrigin || line.quantityNeedsVerification || (line.damageReport && !line.replacementDecision)
    || draft.materialChoice || JSON.stringify(line) !== JSON.stringify(prior.materialPending)) {
    throw guideError('No hay un insumo esperando solo su causa. Revisa el borrador; no cambié nada.');
  }
  const motivo = verifiedReplacementReason(rawText, evidence, advance.motivo);
  const material = (await orderMaterials(db, order.id)).find(item => item.sku === line.sku);
  if (!material) throw guideError('Ese insumo ya no pertenece a la OP. No cambié el borrador.');
  if (draft.materials.some(item => item.sku === line.sku && normalize(item.lote) === normalize(line.lote)
    && normalize(item.ubicacion) === normalize(line.ubicacion))) {
    throw guideError('Ya hay una partida para ese insumo, lote y ubicación. Revisa el total; no cambié el borrador.');
  }
  const candidate = { ...line };
  const error = await validateReplacementLot(db, material, candidate);
  if (error) throw guideError(`${error} No cambié el borrador.`);
  const { damageReport, replacementDecision, ...saved } = line;
  draft.materials.push({ ...saved, motivo, validatedLotKey: candidate.validatedLotKey });
  draft.materialPending = null;
  draft.materialsAnswered = true;
  promoteQueuedMaterial(draft);
  const next = draft.materialPending;
  if (next?.sku && Number(next.cantidad) > 0 && !next.lote && !next.quantityNeedsVerification
    && (!next.damageReport || next.replacementDecision)) await startLotChoice(db, draft, order, 'pending');
  return `Registré la causa de ${line.producto || line.sku}: ${motivo}.`;
}

async function searchRegisteredReplacementLots(db, draft, prior, order, rawText, advance, evidence) {
  if (draft.materialChoice?.target === 'pending') {
    throw guideError('Primero revisa el lote de la reposición que está en curso. No cambié el borrador.');
  }
  if (Object.hasOwn(advance, 'partida')) {
    if (!mentionsOnlyClosePart(normalize(rawText), advance.partida) || !mentionsOnlyClosePart(normalize(evidence), advance.partida)) {
      throw guideError('¿Para qué partida del resumen quieres ver otros lotes? No cambié el borrador.');
    }
    const index = advance.partida - 1;
    const line = draft.materials?.[index];
    if (!line?.sku || !line.lote || !(Number(line.cantidad) > 0) || JSON.stringify(line) !== JSON.stringify(prior.materials?.[index])) {
      throw guideError('Esa partida no figura igual o no tiene lote en el borrador. Revisa el resumen; no cambié nada.');
    }
    let location = null;
    if (advance.ubicacion != null) {
      location = groundedLookupLocation(evidence, advance.ubicacion)
        || groundedSpokenLocation(evidence, advance.ubicacion, { lookup: true });
      if (!location || deniesLookupLocation(rawText, location)) throw guideError('Indica en qué ubicación quieres buscar. No cambié el borrador.');
      location = await validateActiveCloseLocation(db, location);
    }
    await startLotChoice(db, draft, order, 'existing', index, location, { alternativesOnly: true });
    draft.lotValidationMessage = null;
    return;
  }
  const { producto } = structuredMaterialData(rawText, { producto: advance.producto }, rawText);
  const { line, index } = await registeredReplacementByAlias(db, draft, order, producto);
  if (!line.ubicacion || !(Number(line.cantidad) > 0)) throw guideError('La partida no tiene una ubicación y cantidad verificadas. Revisa el resumen.');
  if (advance.ubicacion != null) {
    const location = groundedLookupLocation(evidence, advance.ubicacion)
      || groundedSpokenLocation(evidence, advance.ubicacion, { lookup: true });
    if (!location || normalize(location) !== normalize(line.ubicacion) || deniesLookupLocation(rawText, location)) {
      throw guideError(`La partida está registrada en ${line.ubicacion}. Para cambiar solo el lote, pide las opciones de esa ubicación. No cambié el borrador.`);
    }
  }
  await startLotChoice(db, draft, order, 'existing', index, line.ubicacion, { sameLocationOnly: true });
  draft.lotValidationMessage = null;
}

async function verifyReplacementQuantity(db, draft, order, rawText, advance, evidence) {
  const pending = draft.materialPending;
  const { producto } = structuredMaterialData(rawText, advance, evidence);
  const canHoldPending = pending?.sku && (pending.cantidad != null || pending.quantityNeedsVerification)
    && !pending.lote && (!pending.damageReport || pending.replacementDecision);
  const materials = await orderMaterials(db, order.id);
  const product = await resolveReplacementMaterial(db, producto, materials);
  if (!canHoldPending || product.siigo_code !== pending.sku) {
    if (draft.materials?.some(line => line.sku === product.siigo_code)) {
      const { line, index } = await registeredReplacementByAlias(db, draft, order, product.siigo_code);
      return `Verifica de nuevo la cantidad que repusiste de *${line.producto || line.sku}* (partida ${index + 1}). Cuando tengas el dato, dime la cantidad correcta en ${line.unidad || 'und'}. Dejé la partida y su lote sin cambios. No se modificó inventario ni se cerró la OP.`;
    }
    if (canHoldPending) throw guideError('Ese insumo no corresponde a la reposición pendiente. No cambié el borrador.');
    throw guideError('No hay una reposición pendiente de lote para verificar su cantidad. No cambié el borrador.');
  }
  if ([...(draft.materials || []), ...(draft.materialQueue || [])].some(item => item.sku === pending.sku)) {
    throw guideError('Hay más de una reposición de ese insumo. Indica cuál quieres corregir; no cambié el borrador.');
  }
  const choice = draft.materialChoice;
  if (choice?.target === 'pending' && choice.sku === pending.sku) {
    pending.quantityLookupLocation = choice.ubicacion;
    draft.materialChoice = null;
  }
  pending.cantidad = null;
  pending.quantityNeedsVerification = true;
  draft.lotValidationMessage = null;
}

async function discardPendingReplacementOrigin(db, draft, order, rawText, advance, evidence) {
  const item = draft.materialPending;
  if (!item?.sku || (item.cantidad == null && !item.quantityNeedsVerification)
    || item.lote || (item.damageReport && !item.replacementDecision)) {
    throw guideError('No hay una reposición pendiente de lote para descartar su origen. No cambié el borrador.');
  }
  const { producto } = structuredMaterialData(rawText, advance, evidence);
  const materials = await orderMaterials(db, order.id);
  const product = await resolveProductReference(db, producto, {
    productIds: materials.map(line => line.producto_id), allowContextualPartial: true,
  });
  if (product.siigo_code !== item.sku) throw guideError('Ese insumo no corresponde a la reposición pendiente. No cambié el borrador.');
  const choice = draft.materialChoice;
  const activeOrigin = choice?.target === 'pending' && choice.sku === item.sku ? choice.ubicacion : item.quantityLookupLocation ?? item.ubicacion;
  const discarded = groundedLookupLocation(evidence, advance.ubicacion_descartada);
  if (!discarded || discarded !== (item.discardedOrigin || activeOrigin)?.toUpperCase()) {
    throw guideError('Indica cuál de los orígenes de la reposición pendiente estás descartando. No cambié el borrador.');
  }
  setPendingOriginDiscarded(draft, discarded);
}

function setPendingOriginDiscarded(draft, discarded) {
  const item = draft.materialPending;
  const choice = draft.materialChoice;
  item.ubicacion = null;
  item.discardedOrigin = discarded;
  delete item.quantityLookupLocation;
  if (choice?.target === 'pending' && choice.sku === item.sku) draft.materialChoice = null;
  draft.lotValidationMessage = null;
}

function normalizeMixedLotLookup(rawText, params) {
  const lookup = params.avance_materiales;
  if (params.editar_borrador !== true || !Object.hasOwn(params, 'avance_cierre')
    || lookup?.intencion !== 'BUSCAR_LOTES') return null;
  const error = 'Separa el resultado del terminado de la consulta de lotes o vuelve a indicar ambos datos.';
  checkDraftFields(params, ['editar_borrador', 'evidencia', 'avance_cierre', 'avance_materiales', 'id_orden'], error);
  checkDraftFields(params.avance_cierre, ['conformes', 'merma_pt', 'motivo_merma_pt', 'ubicacion_pt'], error);
  assertDraftEvidence(rawText, params.evidencia);
  assertDraftEvidence(rawText, lookup.evidencia);
  const combined = params.evidencia.trim().normalize('NFC');
  const material = lookup.evidencia.trim().normalize('NFC');
  // Recover only when the two literal clauses can be separated without interpreting them.
  const finished = combined.startsWith(material) ? combined.slice(material.length)
    : combined.endsWith(material) ? combined.slice(0, -material.length) : '';
  const evidencia = finished.replace(/^[\s,;:.]+|[\s,;:.]+$/gu, '');
  if (!evidencia) throw guideError(error);
  return { ...(Object.hasOwn(params, 'id_orden') ? { id_orden: params.id_orden } : {}), reporte_cierre: {
    terminado: { ...params.avance_cierre, evidencia }, reposicion: lookup,
  } };
}

async function acknowledgeNoAdditionalReplacements(input, advance) {
  const { db, rawText, params } = input;
  const error = 'Indica solo si hubo más reposiciones. Los cambios y el cierre se hacen por separado.';
  checkDraftFields(params, ['avance_materiales', 'id_orden'], error);
  checkDraftFields(advance, ['intencion', 'evidencia'], error);
  if (input.recoveredEnvelope || confirmationAttempt(rawText)) throw guideError(error);
  assertDraftEvidence(rawText, advance.evidencia);
  const draft = await closeDraftForEdit(input);
  if ((input.requiredDraftOrderId != null && draft.orderId !== input.requiredDraftOrderId) || !draft.materials?.length) {
    throw guideError('No encontré reposiciones registradas para conservar en ese borrador. No cambié nada.');
  }
  const order = await loadOrder(db, draft.orderId);
  if (order.estado !== 'EN_PROCESO') throw guideError('La orden ya no está en proceso. No la modifiqué.');
  return {
    message: 'Entendido. Las reposiciones ya anotadas quedan tal como están. No cambié el borrador ni el inventario. La OP sigue abierta.',
    materialIntent: advance.intencion,
  };
}

async function structuredCloseMaterialIntent(input) {
  const { db, userId, rawText } = input;
  const recovered = normalizeMixedLotLookup(rawText, input.params);
  const params = recovered || input.params;
  const report = params.reporte_cierre;
  const finished = report?.terminado;
  const advance = report?.reposicion ?? params.avance_materiales ?? {};
  if (advance.intencion === 'SIN_REPOSICION_ADICIONAL') return acknowledgeNoAdditionalReplacements(input, advance);
  const reportsDamage = advance.intencion === 'REPORTAR_DANO';
  const reportsReplacement = advance.intencion === 'REGISTRAR_REPOSICION';
  const decidesReplacement = advance.intencion === 'DECIDIR_REPOSICION';
  const correctsPending = advance.intencion === 'CORREGIR_REPOSICION_PENDIENTE';
  const correctsRegistered = advance.intencion === 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA';
  const correctsBothQuantities = correctsRegistered && report && Object.hasOwn(report, 'terminado');
  const correctsReason = advance.intencion === 'CORREGIR_MOTIVO_REPOSICION_REGISTRADA';
  const completesReason = advance.intencion === 'INFORMAR_MOTIVO_REPOSICION_PENDIENTE';
  const selectsLot = advance.intencion === 'ELEGIR_LOTE_REPOSICION';
  const holdsQuantity = advance.intencion === 'CANTIDAD_REPOSICION_POR_VERIFICAR';
  const discardsOrigin = advance.intencion === 'DESCARTAR_ORIGEN_REPOSICION';
  const reportsNone = Boolean(report && advance.intencion === 'SIN_REPOSICION');
  const searchesLots = advance.intencion === 'BUSCAR_LOTES';
  const searchesNumberedLots = searchesLots && Object.hasOwn(advance, 'partida');
  const searchesRegisteredLots = searchesLots && (searchesNumberedLots || Object.hasOwn(advance, 'producto'));
  const limitedRecoveredLookup = input.recoveredEnvelope && searchesLots && !finished;
  const hasMaterials = !report || Object.hasOwn(report, 'reposicion');
  if (hasMaterials && !reportsDamage && !reportsReplacement && !decidesReplacement && !correctsPending && !correctsRegistered && !correctsReason && !completesReason && !selectsLot && !holdsQuantity && !discardsOrigin && !reportsNone && !searchesLots) {
    throw guideError('Indica qué quieres revisar de la reposición.');
  }
  const mixed = params.editar_borrador === true;
  if (correctsRegistered && (mixed || (input.recoveredEnvelope && !correctsBothQuantities))) {
    throw guideError('Indica las cantidades que quieres corregir en un solo reporte. No cambié el borrador.');
  }
  if ((correctsReason || completesReason) && ((report && Object.hasOwn(report, 'terminado')) || mixed || input.recoveredEnvelope)) {
    throw guideError('Indica el motivo de esa reposición en un mensaje separado. No cambié el borrador.');
  }
  if (selectsLot && ((report && Object.hasOwn(report, 'terminado')) || mixed || input.recoveredEnvelope)) {
    throw guideError('Elige el lote por separado, usando un número de las opciones vigentes. No cambié el borrador.');
  }
  if (holdsQuantity && ((report && Object.hasOwn(report, 'terminado')) || mixed)) {
    throw guideError('Aclara el conteo de la reposición por separado. No cambié el borrador.');
  }
  if (searchesRegisteredLots && ((report && Object.hasOwn(report, 'terminado')) || mixed)) {
    throw guideError('Pide los otros lotes de esa partida en un mensaje separado. No cambié el borrador.');
  }
  checkDraftFields(params, report ? ['reporte_cierre', 'id_orden'] : mixed
    ? ['avance_materiales', 'id_orden', 'editar_borrador', 'evidencia'] : ['avance_materiales', 'id_orden'],
    'Envía solo la acción de reposición. El cierre se confirma por separado.');
  if (report) {
    checkDraftFields(report, ['terminado', 'reposicion'], 'Indica qué datos del cierre estás reportando.');
    if (Object.hasOwn(report, 'terminado')) validateFinishedReportEvidence(rawText, finished);
  }
  const fields = reportsDamage ? ['producto', 'cantidad', 'motivo'] : reportsReplacement ? ['items']
    : decidesReplacement ? ['confirmacion_reposicion', 'lote_reposicion', 'ubicacion']
      : correctsPending || correctsRegistered ? ['producto', 'cantidad'] : correctsReason ? ['producto', 'motivo']
        : completesReason ? ['motivo'] : selectsLot ? ['opcion'] : holdsQuantity ? ['producto']
        : discardsOrigin ? ['producto', 'ubicacion_descartada'] : searchesNumberedLots ? ['ubicacion', 'partida']
          : searchesRegisteredLots ? ['ubicacion', 'producto']
          : searchesLots ? ['ubicacion'] : [];
  if (hasMaterials) checkDraftFields(advance, ['intencion', 'evidencia', ...fields],
    'Indica solo los datos de la reposición que el usuario acaba de mencionar.');
  const evidence = advance.evidencia ?? (mixed ? params.evidencia : undefined);
  if (hasMaterials && (evidence != null || !reportsReplacement)) assertDraftEvidence(rawText, evidence);
  let quantityEvidence;
  if (correctsBothQuantities) {
    checkDraftFields(finished, ['conformes', 'evidencia'], 'Indica solo la cantidad de conformes y la cantidad de esa reposición.');
    if (!Object.hasOwn(finished, 'conformes')) throw guideError('¿Cuántas unidades conformes quedaron? No cambié el borrador.');
    structuredMaterialData(rawText, { producto: advance.producto }, evidence);
    quantityEvidence = combinedQuantityEvidence(rawText, finished, advance);
  }
  if (correctsPending && advance.cantidad == null) {
    throw guideError('Dime qué dato de la reposición quieres corregir y cuál es el valor correcto. No cambié el borrador.');
  }
  if (selectsLot && (!Number.isSafeInteger(advance.opcion) || advance.opcion < 1
    || !groundedLotSelection(evidence, advance.opcion) || !groundedLotSelection(rawText, advance.opcion))) {
    throw guideError('¿Cuál opción de lote verificaste? Indica un solo número de la lista. No cambié el borrador.');
  }
  let items;
  if (reportsReplacement) {
    if ((!report && noReplacements(rawText)) || replacementsFinished(rawText)) throw guideError('¿Qué insumo repusiste? No cambié el borrador.');
    if (!Array.isArray(advance.items) || !advance.items.length || advance.items.length > 20) throw guideError('Indica los insumos que acabas de reponer.');
    items = advance.items.map(item => {
      checkDraftFields(item, ['producto', 'cantidad', 'motivo', 'lote', 'ubicacion', 'evidencia'],
        'Indica la evidencia de cada insumo repuesto.');
      if (noReplacements(item.evidencia)) throw guideError('Identifica solo los insumos que sí repusiste.');
      return structuredMaterialData(rawText, item, item.evidencia, { allowSpokenOrigin: true });
    });
  }
  if (confirmed(rawText)) throw guideError('No puedo mezclar una reposición con la confirmación del cierre.');
  const existing = report && await pendingCloseDraft(db, userId);
  const opensDraft = Boolean(report && !recovered && !correctsPending && !correctsRegistered && !correctsReason && !completesReason && !selectsLot && !holdsQuantity && !discardsOrigin && !searchesLots && !existing?.orderId);
  const prior = opensDraft ? { orderId: closeOrderReference(rawText, params) } : await closeDraftForEdit({ ...input, params });
  if (input.requiredDraftOrderId != null && prior.orderId !== input.requiredDraftOrderId) {
    throw guideError('El borrador de cierre cambió. Revisa la OP antes de registrar los datos.');
  }
  if (!prior.orderId) throw guideError('Indica el OP ID de la orden cuyo cierre quieres preparar.');
  await db.beginTransaction();
  try {
    const order = await loadOrder(db, prior.orderId, { lock: true });
    if (order.estado !== 'EN_PROCESO') throw guideError('Solo se puede editar una OP en proceso.');
    const current = await pendingCloseDraft(db, userId, { lock: true });
    if ((!opensDraft || current?.orderId) && current?.orderId !== prior.orderId) {
      throw guideError('El borrador de cierre cambió. Revisa la OP antes de continuar.');
    }
    const draft = structuredClone(current?.orderId ? current : { orderId: prior.orderId, conforming: null,
      waste: null, reason: null, location: null, materials: [], materialsAnswered: false, reviewShown: false });
    let recoveredOriginDiscard = false;
    let recoveredOriginVerified = false;
    let reasonAcknowledgement;
    let clarification;
    const registeredQuantity = correctsRegistered || (correctsPending && !draft.materialPending
      && draft.materials?.length > 0 && !(report && Object.hasOwn(report, 'terminado')) && !mixed && !input.recoveredEnvelope);
    if (draft.materialPending?.quantityNeedsVerification
      && (reportsDamage || reportsReplacement || reportsNone || searchesLots || decidesReplacement || selectsLot)) {
      throw guideError('Primero indícame cuántas unidades repusiste después de comprobar la cantidad. No seleccioné lote.');
    }
    if (draft.materialPending?.discardedOrigin && (reportsDamage || reportsReplacement || reportsNone)) {
      throw guideError('Verifica primero el origen de la reposición pendiente. No cambié el borrador.');
    }
    if (quantityEvidence && !groundedCorrectionQuantity(quantityEvidence.finished, finished.evidencia, finished.conformes,
      { cantidad: draft.conforming, unidad: 'und' })) {
      throw guideError('Verifica cuántas unidades conformes quedaron. No cambié el borrador.');
    }
    if (finished) {
      applyFinishedCloseEdit(draft, finished);
      await validateCloseFields(db, order, draft);
    }
    if (reportsDamage) {
      const data = structuredMaterialData(rawText, advance, evidence);
      await beginMaterialDamage(db, draft, order, { product: data.producto, quantity: data.cantidad, cause: data.motivo });
      if (data.cantidad != null && !['g', 'gr', 'gramo', 'gramos'].includes(normalize(draft.materialPending.unidad)) && !Number.isInteger(data.cantidad)) {
        throw guideError('Indica el número entero de unidades dañadas.');
      }
    } else if (reportsReplacement) {
      const verifiedItems = [];
      for (const { spokenOrigin, ...item } of items) {
        if (spokenOrigin) item.ubicacion = await validateActiveCloseLocation(db, spokenOrigin);
        verifiedItems.push(item);
      }
      await stageReportedMaterials(db, draft, order, verifiedItems, await orderMaterials(db, order.id));
      promoteQueuedMaterial(draft);
      await validateDraftReplacementLots(db, draft, order);
      draft.materialChoice = null;
      if (draft.materialPending?.sku && draft.materialPending.cantidad != null && !draft.materialPending.lote) {
        await startLotChoice(db, draft, order, 'pending');
      } else if (!draft.materialPending && draft.materials.some(item => item.sku && item.cantidad != null && !item.lote)) {
        await startLotChoice(db, draft, order, 'existing', draft.materials.findIndex(item => !item.lote));
      }
    } else if (decidesReplacement) {
      clarification = await decideDamagedMaterialReplacement(db, draft, order, advance, evidence,
        { clarifyRegistered: !finished && !mixed && !input.recoveredEnvelope });
    } else if (correctsReason) {
      await correctRegisteredReplacementReason(db, draft, order, rawText, advance, evidence);
    } else if (completesReason) {
      reasonAcknowledgement = await completePendingReplacementReason(db, draft, prior, order, rawText, advance, evidence);
    } else if (registeredQuantity) {
      await correctRegisteredReplacementQuantity(db, draft, order, quantityEvidence?.material ?? rawText, advance, evidence);
    } else if (correctsPending) {
      await correctPendingReplacementQuantity(db, draft, order, rawText, advance, evidence);
    } else if (selectsLot) {
      const choice = draft.materialChoice;
      const line = draft.materialPending;
      const pendingChoice = choice?.target === 'pending' && line?.sku && !line.lote && !line.discardedOrigin
        && !line.quantityNeedsVerification && (!line.damageReport || line.replacementDecision)
        && line.sku === choice.sku && Number(line.cantidad) === Number(choice.cantidad);
      const existingChoice = choice?.target === 'existing' && Boolean(choice.originalLot);
      if ((!pendingChoice && !existingChoice) || JSON.stringify(choice) !== JSON.stringify(prior.materialChoice)) {
        throw guideError('No hay opciones vigentes para esa reposición. Pide de nuevo los lotes disponibles; no cambié el borrador.');
      }
      await selectLotChoice(db, draft, order, advance.opcion);
    } else if (holdsQuantity) {
      if (input.recoveredReplacementCount
        && JSON.stringify(draft.materialPending) !== JSON.stringify(input.recoveredReplacementCount)) {
        throw guideError('La reposición pendiente cambió. Revisa el borrador antes de verificar su cantidad.');
      }
      clarification = await verifyReplacementQuantity(db, draft, order, rawText, advance, evidence);
    } else if (discardsOrigin) {
      await discardPendingReplacementOrigin(db, draft, order, rawText, advance, evidence);
    } else if (reportsNone) {
      if (draft.materialPending || draft.materials.length || draft.materialQueue?.length || draft.materialChoice) {
        throw guideError('Ya hay reposiciones anotadas o pendientes. Indica qué partida quieres corregir; no las borré.');
      }
      draft.materialsAnswered = true;
      draft.materialIssue = null;
    } else if (searchesRegisteredLots) {
      await searchRegisteredReplacementLots(db, draft, prior, order, rawText, advance, evidence);
    } else if (searchesLots) {
      const item = draft.materialPending;
      if (!item?.sku || item.cantidad == null || item.lote || (item.damageReport && !item.replacementDecision)) {
        throw guideError('Primero indica qué insumo repusiste y cuánto. Solo entonces puedo mostrar sus lotes.');
      }
      const choice = draft.materialChoice;
      const activeOrigin = choice?.target === 'pending' && choice.sku === item.sku
        ? choice.ubicacion?.toUpperCase() : item.discardedOrigin;
      const location = advance.ubicacion == null ? (activeOrigin || item.ubicacion || undefined)
        : groundedLookupLocation(evidence, advance.ubicacion);
      if (advance.ubicacion != null && !location) throw guideError('Indica la ubicación real de donde tomaste el insumo.');
      const denied = location && deniesLookupLocation(evidence, location);
      if (activeOrigin && (advance.ubicacion == null || denied) && deniesLookupLocation(evidence, activeOrigin)) {
        setPendingOriginDiscarded(draft, activeOrigin);
        recoveredOriginDiscard = true;
      } else {
        const verifiedNewOrigin = item.discardedOrigin && advance.ubicacion != null && location !== item.discardedOrigin
          && !item.quantityNeedsVerification && Number.isFinite(item.cantidad) && item.cantidad > 0
          && affirmsLookupOrigin(evidence, location);
        if (denied || (limitedRecoveredLookup && !verifiedNewOrigin)) {
          throw guideError('Verifica de dónde sacaste el insumo o indica el lote comprobado. No cambié el borrador.');
        }
        if (item.discardedOrigin && (advance.ubicacion == null || location === item.discardedOrigin)) {
          throw guideError('Verifica otra ubicación de origen o indica el lote que comprobaste físicamente. No cambié el borrador.');
        }
        if (item.discardedOrigin) {
          item.ubicacion = limitedRecoveredLookup ? await validateActiveCloseLocation(db, location) : location;
          delete item.discardedOrigin;
          recoveredOriginVerified = limitedRecoveredLookup;
        }
        await startLotChoice(db, draft, order, 'pending', null, location);
      }
    }
    if (clarification) {
      await db.commit();
      return { message: clarification, draft, materialIntent: decidesReplacement ? 'ACLARAR_ALCANCE_REPOSICION' : advance.intencion };
    }
    draft.reviewShown = (Boolean(report) || reportsReplacement || decidesReplacement || selectsLot || registeredQuantity || correctsReason || completesReason) && completeCloseDraft(draft);
    await saveDraft(db, userId, draft);
    await db.commit();
    const summary = guideSummary(order, draft, draft.suggestedLocation);
    return { message: reasonAcknowledgement ? `${reasonAcknowledgement}\n\n${summary}` : summary, draft,
      ...(recoveredOriginDiscard ? { materialDraftRecovery: 'negated-lot-origin' }
        : recoveredOriginVerified ? { materialDraftRecovery: 'verified-new-lot-origin' }
        : registeredQuantity && correctsPending ? { materialDraftRecovery: 'registered-replacement-quantity' }
        : recovered || mixed ? { materialDraftRecovery: recovered ? 'mixed-lot-lookup' : 'material-fields' } : {}),
      materialIntent: recoveredOriginDiscard ? 'DESCARTAR_ORIGEN_REPOSICION'
        : registeredQuantity ? 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA' : advance.intencion,
      ...(report ? { closeReport: true } : {}) };
  } catch (error) {
    await db.rollback().catch(() => {});
    throw error;
  }
}

function applyFinishedCloseEdit(draft, edit) {
  if (Object.hasOwn(edit, 'conformes')) {
    draft.conforming = structuredQuantity(edit.conformes, 'conformes');
    draft.conformingClarification = null;
  }
  if (Object.hasOwn(edit, 'merma_pt')) {
    if (draft.wasteClassified !== true) draft.reason = null;
    draft.waste = structuredQuantity(edit.merma_pt, 'producto terminado no conforme');
    draft.wasteClassified = true;
    draft.unclassifiedWaste = null;
  }
  if (Object.hasOwn(edit, 'motivo_merma_pt')) {
    if (!(draft.waste > 0) || draft.wasteClassified !== true) {
      throw guideError('¿Cuántas unidades de producto terminado no conformes corresponden a esa causa?');
    }
    draft.reason = draftFieldText(edit.motivo_merma_pt, 255, 'la causa de la merma');
  }
  if (draft.waste === 0) draft.reason = null;
  if (Object.hasOwn(edit, 'ubicacion_pt')) {
    if (draft.conforming === 0) throw guideError('El borrador tiene cero conformes. ¿Qué cantidad o partida estás corrigiendo?');
    draft.location = draftFieldText(edit.ubicacion_pt, 80, 'la ubicación del producto terminado')
      .toUpperCase().replace(/^([A-Z])\s+(\d+)$/u, '$1$2');
  }
  if (draft.conforming === 0) draft.location = null;
}

function isNumberedCloseReasonEdit(edit) {
  const material = edit?.material;
  return edit && Object.keys(edit).length === 1 && material && Object.keys(material).length === 2
    && Object.hasOwn(material, 'partida') && Object.hasOwn(material, 'motivo');
}

function recoverNumberedReasonDraftEdit(params) {
  const material = params.avance_cierre?.material;
  if (!material || !Object.hasOwn(material, 'partida') || !Object.hasOwn(material, 'motivo')
    || !Object.hasOwn(material, 'evidencia') || Object.hasOwn(params, 'editar_borrador')) return null;
  const error = 'Indica solo el motivo y la partida del borrador que quieres corregir. No cambié nada.';
  checkDraftFields(params, ['avance_cierre', 'id_orden'], error);
  checkDraftFields(params.avance_cierre, ['material'], error);
  checkDraftFields(material, ['partida', 'motivo', 'evidencia'], error);
  const { evidencia, ...edit } = material;
  return { ...(Object.hasOwn(params, 'id_orden') ? { id_orden: params.id_orden } : {}),
    editar_borrador: true, evidencia, avance_cierre: { material: edit } };
}

function editNumberedCloseReason(draft, prior, material, rawText, evidence) {
  const { partida, motivo } = material;
  if (!mentionsOnlyClosePart(normalize(rawText), partida) || !mentionsOnlyClosePart(normalize(evidence), partida)) {
    throw guideError('¿De qué partida del resumen quieres corregir el motivo? No cambié el borrador.');
  }
  const line = draft.materials?.[partida - 1];
  if (!line?.lote || JSON.stringify(line) !== JSON.stringify(prior.materials?.[partida - 1])) {
    throw guideError('Esa partida no figura igual o no tiene lote en el borrador. Revisa el resumen; no cambié nada.');
  }
  line.motivo = verifiedReplacementReason(rawText, evidence, motivo);
}

async function editCloseDraft(input) {
  const { db, userId, rawText, params } = input;
  if (Object.hasOwn(params, 'avance_materiales') && !Object.hasOwn(params, 'avance_cierre')) {
    checkDraftFields(params, ['editar_borrador', 'evidencia', 'id_orden', 'avance_materiales'],
      'Envía únicamente los campos de la reposición de esta OP.');
    checkDraftFields(params.avance_materiales, ['items', 'confirmacion_reposicion', 'lote_reposicion', 'finalizar'],
      'Indica qué insumo repusiste o qué dato falta de la reposición.');
    assertDraftEvidence(rawText, params.evidencia);
    const prior = await closeDraftForEdit(input);
    if (confirmed(rawText) || (!noReplacements(rawText) && !replacementsFinished(rawText)
      && !MATERIAL_START.test(rawText) && !materialLossCandidate(rawText)
      && !Array.isArray(params.avance_materiales.items)
      && !(prior.materialPending?.damageReport && /^(?:si|no)\b/u.test(normalize(rawText))))) {
      throw guideError('Indica la reposición con tus palabras. La confirmación del cierre se responde por separado.');
    }
    const { items, confirmacion_reposicion, lote_reposicion } = params.avance_materiales;
    return recoverMaterialDraft(input, prior, 'material-fields', { avance_materiales: { items, confirmacion_reposicion, lote_reposicion } });
  }
  checkDraftFields(params, ['editar_borrador', 'evidencia', 'id_orden', 'avance_cierre'],
    'Envía únicamente los campos del borrador de cierre.');
  assertDraftEvidence(rawText, params.evidencia);
  if (confirmationAttempt(rawText) || rejected(rawText)) {
    throw guideError('Indica los datos que quieres cambiar. La confirmación se responde por separado.');
  }
  const edit = params.avance_cierre;
  checkDraftFields(edit, ['conformes', 'merma_pt', 'motivo_merma_pt', 'ubicacion_pt', 'material'],
    'Indica la cantidad, merma, ubicación o partida de insumo que quieres corregir.');
  const removesMaterial = edit.material && Object.hasOwn(edit.material, 'eliminar');
  const numberedReason = isNumberedCloseReasonEdit(edit);
  if (removesMaterial) {
    checkDraftFields(edit, ['material'], 'Quita la partida en un mensaje separado para no mezclarla con otros cambios.');
    assertCloseMaterialRemoval(rawText, params.evidencia, edit.material);
  }
  const prior = await closeDraftForEdit(input);
  const damage = (Object.hasOwn(edit, 'merma_pt') || Object.hasOwn(edit, 'motivo_merma_pt')) && materialLossCandidate(rawText);
  if (damage && !explicitFinishedWaste(rawText)
    && !/\b(?:producto[s]? terminado[s]?|unidades? terminadas?)\b/u.test(normalize(rawText))) {
    const materials = await orderMaterials(db, prior.orderId);
    const product = await resolveProductReference(db, damage.product,
      { productIds: materials.map(row => row.producto_id), allowContextualPartial: true, allowScopedApproximate: true })
      .catch(error => {
        if (error.code === 'PRODUCT_REFERENCE_NOT_FOUND') return null;
        if (error.code === 'PRODUCT_REFERENCE_AMBIGUOUS') throw guideError('¿Qué insumo se dañó? Dime su nombre tal como aparece en esta OP.');
        throw error;
      });
    if (product && materials.some(row => Number(row.producto_id) === Number(product.id))) {
      return recoverMaterialDraft(input, prior, 'material-not-finished-product');
    }
  }
  await db.beginTransaction();
  try {
    // The final close takes the same locks in this order.
    const order = await loadOrder(db, prior.orderId, { lock: true });
    if (order.estado !== 'EN_PROCESO') {
      throw guideError(`La OP ID ${order.id} está ${order.estado}. Solo se puede editar un cierre en proceso.`);
    }
    const current = await pendingCloseDraft(db, userId, { lock: true });
    if (!current || current.orderId !== prior.orderId) {
      throw guideError('Cambió el borrador de cierre. Revisa el resumen antes de corregirlo.');
    }
    const draft = structuredClone(current);
    let prefix;
    if (removesMaterial) {
      prefix = await removeRegisteredCloseMaterial(db, draft, prior, order, edit.material, rawText);
    } else if (numberedReason) {
      editNumberedCloseReason(draft, prior, edit.material, rawText, params.evidencia);
    } else {
      applyFinishedCloseEdit(draft, edit);
      await validateCloseFields(db, order, draft);
      if (Object.hasOwn(edit, 'material')) {
        await editCloseMaterial(db, order, draft, edit.material);
        await validateDraftReplacementLots(db, draft, order);
        if (draft.lotValidationMessage) throw guideError(draft.lotValidationMessage);
      }
    }
    draft.reviewShown = completeCloseDraft(draft);
    await saveDraft(db, userId, draft);
    await db.commit();
    const summary = guideSummary(order, draft, draft.suggestedLocation);
    return { message: prefix ? `${prefix}\n\n${summary}` : summary, draft,
      ...(removesMaterial ? { materialIntent: 'QUITAR_REPOSICION_REGISTRADA' }
        : numberedReason ? { materialIntent: 'CORREGIR_MOTIVO_PARTIDA_REGISTRADA' } : {}) };
  } catch (error) {
    await db.rollback().catch(() => {});
    throw error;
  }
}

async function viewCloseDraft(db, userId, rawText, params) {
  const error = 'Indica el OP ID del borrador que quieres consultar, sin incluir cambios ni confirmación.';
  checkDraftFields(params, ['ver_borrador', 'id_orden'], error);
  if (params.ver_borrador !== true || confirmationAttempt(rawText)) throw guideError(error);
  const orderId = closeOrderReference(rawText, params);
  if (!orderId || referenceKey(params.id_orden) !== orderId) throw guideError(error);
  const draft = await pendingCloseDraft(db, userId);
  if (draft?.orderId !== orderId) throw guideError(`No tienes un borrador de cierre vigente para OP ID ${orderId}. No se modificó nada.`);
  const order = await loadOrder(db, orderId);
  if (order.estado !== 'EN_PROCESO') throw guideError(`La OP ID ${orderId} ya no está en proceso. No se modificó nada.`);
  return { message: guideSummary(order, draft, draft.suggestedLocation, { consultation: true }),
    closeDraftViewed: true };
}

async function advanceCloseGuide({ db, userId, from, rawText, params = {}, implicitContext = false,
  requiredDraftOrderId = null, recoveredEnvelope = false, recoveredReplacementCount = null }) {
  rawText = closeUtterance(rawText);
  if (Object.hasOwn(params, 'ver_borrador')) return viewCloseDraft(db, userId, rawText, params);
  if (Object.hasOwn(params, 'reporte_cierre') || (params.avance_materiales && Object.hasOwn(params.avance_materiales, 'intencion'))) {
    return structuredCloseMaterialIntent({ db, userId, rawText, params, implicitContext, requiredDraftOrderId,
      recoveredEnvelope, recoveredReplacementCount });
  }
  if (params.editar_borrador === true) return editCloseDraft({ db, userId, from, rawText, params, implicitContext });
  const prior = await pendingCloseDraft(db, userId);
  if (requiredDraftOrderId !== null && prior?.orderId !== requiredDraftOrderId) {
    throw guideError('El borrador activo cambió. Revisa el cierre antes de registrar la reposición.');
  }
  if (prior?.materialPending?.quantityNeedsVerification) {
    return { message: quantityVerificationMessage(prior.orderId, prior.materialPending), draft: prior };
  }
  if (prior?.materialPending?.discardedOrigin) {
    return { message: originVerificationMessage(prior.orderId, prior.materialPending), draft: prior };
  }
  const confirmationSnapshot = requiredDraftOrderId === null && prior?.reviewShown && confirmed(rawText) ? structuredClone(prior) : null;
  let spokenOrderId;
  try {
    spokenOrderId = closeOrderReference(rawText, params);
  } catch (error) {
    if (!prior?.orderId || !confirmationAttempt(rawText)) throw error;
    return { message: confirmationHelp(prior.orderId,
      'No pude verificar la referencia de tu mensaje. No se cerró nada.\n'), draft: prior };
  }
  if (spokenOrderId && prior?.orderId && spokenOrderId !== prior.orderId) {
    if (confirmationAttempt(rawText)) {
      return { message: confirmationHelp(prior.orderId,
        `Escribiste OP ID ${spokenOrderId}, pero el borrador activo es OP ID ${prior.orderId}. No se cerró nada.\n`), draft: prior };
    }
    throw guideError(`Tienes un cierre pendiente para OP ID ${prior.orderId}. Termínalo o cancélalo antes de cambiar de OP.`);
  }
  const draft = prior || { orderId: null, conforming: null, waste: null,
    reason: null, location: null, materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false, candidateOrderId: null };
  if (spokenOrderId) {
    draft.orderId = spokenOrderId;
    draft.candidateOrderId = null;
  }
  if (!draft.orderId && confirmationAttempt(rawText) && draft.candidateOrderId) {
    draft.orderId = draft.candidateOrderId;
    draft.candidateOrderId = null;
  }
  if (!draft.orderId && rejected(rawText) && draft.candidateOrderId) {
    draft.candidateOrderId = null;
  }
  if (!draft.orderId && !draft.candidateOrderId && !rejected(rawText)) {
    draft.orderId = await recentOrderContext(db, from);
  }
  if (!draft.orderId) {
    const candidate = contextualOrderCandidate(rawText, !!prior);
    if (candidate) {
      const order = await loadOrder(db, candidate);
      if (order.estado !== 'EN_PROCESO') {
        throw guideError(`La OP ID ${candidate} está ${order.estado}. Indica una OP en proceso; no se cerró nada.`);
      }
      draft.candidateOrderId = candidate;
      await saveDraft(db, userId, draft);
      return { message: `🏭 ¿Te refieres al cierre de *OP ID ${candidate}*? Responde *sí* para continuar o indica otro OP ID. No se modificó inventario.`, draft };
    }
    await saveDraft(db, userId, draft);
    return { message: '🏭 ¿Cuál es el *OP ID* de la producción que vas a cerrar? No se modificó inventario.', draft };
  }
  const order = await loadOrder(db, draft.orderId);
  if (order.estado === 'CERRADA') return { message: `La *OP ID ${order.id}* ya estaba cerrada. No se modificó inventario.`, draft };
  if (order.estado !== 'EN_PROCESO') {
    throw guideError(`La OP ID ${order.id} está ${order.estado}. Confirma primero sus materiales; no se cerró.`);
  }
  if (!draft.locationSuggestionLoaded) {
    draft.suggestedLocation = await suggestedLocation(db, order.producto_id);
    draft.locationSuggestionLoaded = true;
  }
  // Los borradores previos no guardaban el tipo de merma. Se reclasifican sin
  // inventario para que una cifra ambigua nunca termine como PT por defecto.
  if (draft.waste > 0 && draft.wasteClassified !== true) {
    draft.unclassifiedWaste ||= { quantity: draft.waste, cause: draft.reason || null };
    draft.waste = null;
    draft.reason = null;
  }
  const materialMarker = MATERIAL_START.exec(String(rawText || ''));
  const damageMarker = materialLossCandidate(rawText);
  const changedMaterialMarker = changedMaterialCandidate(rawText);
  const materialStatement = declarativeMaterialCorrection(rawText);
  const closeText = materialMarker ? String(rawText).slice(0, materialMarker.index)
    : damageMarker ? String(rawText).slice(0, damageMarker.index)
      : changedMaterialMarker || materialStatement ? '' : rawText;
  const parsed = closeFields(closeText);
  if (prior?.orderId) {
    const suggested = groundedCloseCorrection(closeText, params);
    if (parsed.conforming == null && suggested.conformes != null) parsed.conforming = suggested.conformes;
    if (!parsed.location && suggested.ubicacion) parsed.location = suggested.ubicacion;
  }
  const partTargeted = /\b(?:partida|fila|renglon)\s*#?\s*\d+\b/u.test(normalize(rawText));
  const naturalDestination = /^(?:va|van|queda|quedan|lo\s+(?:pongo|dejo|ubico))\s+(?:para|en|a)\s+(?:la\s+)?(?:ubicacion\s+)?[a-z][a-z0-9-]*\d[a-z0-9-]*[.!]?$/u.test(normalize(rawText));
  if (naturalDestination && draft.materials?.length && !draft.materialPending && draft.location) {
    return { message: 'Hay producto terminado y materiales repuestos en este cierre. ¿Qué ubicación corriges? Di «el conforme va para la C3» o «partida N va para la A14». No cambié el borrador.', draft };
  }
  const explicitPtReason = explicitFinishedWasteReason(rawText);
  const targetedPtReason = explicitPtReason
    && (!draft.materialPending || /\b(?:producto\s+terminado|no\s+conformes?)\b/u.test(normalize(rawText)))
    ? explicitPtReason : null;
  if (/^(?:correccion|correcion|corrijo|corrige|cambio|cambia|perdon|perdona)\b.*\bubicacion\b/u.test(normalize(rawText))
    && !parsed.location && !draft.materials?.length && !draft.materialPending) {
    return { message: `No pude identificar el código nuevo de ubicación. El borrador conserva ${draft.location || 'la ubicación pendiente'}. Dime, por ejemplo, «la ubicación es C3». No se modificó inventario.`, draft };
  }
  const hadPendingMaterial = Boolean(draft.materialPending);
  const choiceHandled = await applyLotChoice(db, draft, order, rawText);
  const choiceWarning = choiceHandled ? draft.lotValidationMessage : null;
  if (!choiceHandled && draft.materialChoice && !confirmationAttempt(rawText)) draft.materialChoice = null;
  const wantsLotChange = !choiceHandled && isLotChangeRequest(rawText);
  let materialWarning = null;
  if (!choiceHandled && !wantsLotChange && !targetedPtReason
    && ((!confirmationAttempt(rawText) && !rejected(rawText)) || draft.materialPending?.damageReport)) {
    try {
      await applyMaterialReport(db, draft, order, rawText, params);
    } catch (error) {
      // Un material incorrecto en un mensaje mixto no debe borrar cantidades,
      // merma ni ubicación válidas, ni autorizar el cierre incompleto.
      const hasFinishedFields = parsed.conforming != null || parsed.waste != null
        || parsed.location || parsed.reason;
      if (error.status !== 409 || !hasFinishedFields
        || !parseMaterialSegments(rawText).length) throw error;
      materialWarning = error.message;
      draft.materialIssue = materialWarning;
      draft.materialsAnswered = false;
      draft.reviewShown = false;
    }
  }
  if (draft.unclassifiedWaste && !damageMarker && !draft.materialPending) {
    await resolveUnclassifiedWaste(db, draft, order, rawText);
  }
  if (parsed.conforming != null) {
    draft.conforming = parsed.conforming;
    draft.conformingClarification = null;
  } else if (draft.conforming == null) {
    draft.conformingClarification = ambiguousConformingQuantity(closeText) ?? draft.conformingClarification ?? null;
  }
  if (parsed.waste === 0) {
    draft.waste = 0;
    draft.wasteClassified = true;
    draft.unclassifiedWaste = null;
  } else if (parsed.waste > 0 && explicitFinishedWaste(closeText)) {
    draft.waste = parsed.waste;
    draft.wasteClassified = true;
    draft.unclassifiedWaste = null;
  } else if (parsed.waste > 0) {
    draft.unclassifiedWaste = { quantity: parsed.waste, cause: parsed.reason || null };
    draft.waste = null;
    draft.reason = null;
  }
  if (draft.waste === 0) draft.reason = null;
  if (draft.conforming === 0) draft.location = null;
  if (targetedPtReason && draft.waste > 0) draft.reason = targetedPtReason;
  else if (parsed.reason && draft.waste > 0
    && (parsed.waste > 0 || (!draft.reason && !hadPendingMaterial))) draft.reason = parsed.reason;
  if (parsed.location && !hadPendingMaterial && !partTargeted && !wantsLotChange) draft.location = parsed.location;
  const singleQuantity = quantity(rawText);
  if (singleQuantity != null && parsed.conforming == null && parsed.waste == null
    && !choiceHandled && !hadPendingMaterial && !draft.unclassifiedWaste) {
    if (draft.conforming == null) draft.conforming = singleQuantity;
    else if (draft.waste == null) {
      draft.unclassifiedWaste = { quantity: singleQuantity, cause: null };
    }
  }
  if (draft.waste > 0 && !draft.reason && parsed.reason == null && !hadPendingMaterial
    && !damageMarker
    && !spokenOrderId && !parsed.location && parsed.conforming == null && parsed.waste == null
    && !confirmationAttempt(rawText) && !rejected(rawText)) {
    const candidate = String(rawText || '').trim();
    if (candidate && candidate.length <= 100 && !/[?¿]/u.test(candidate)
      && !(/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/iu.test(candidate) && /\d/u.test(candidate))) draft.reason = candidate;
  }
  if (draft.conforming > 0 && !draft.location && !spokenOrderId && !hadPendingMaterial) {
    const standalone = normalize(rawText).match(/^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/u);
    if (standalone && /\d/u.test(standalone[1])) draft.location = standalone[1].toUpperCase();
  }
  await validateCloseFields(db, order, draft);
  await validateDraftReplacementLots(db, draft, order);
  if (wantsLotChange) await requestLotChange(db, draft, order, rawText);
  else if (!draft.materialChoice && draft.materialPending?.sku
    && draft.materialPending.cantidad != null && !draft.materialPending.lote
    && (!draft.materialPending.damageReport || draft.materialPending.replacementDecision)) {
    await startLotChoice(db, draft, order, 'pending');
  } else if (!draft.materialChoice && !draft.materialPending
    && (draft.materials || []).some(item => item.sku && item.cantidad != null && !item.lote)) {
    await startLotChoice(db, draft, order, 'existing', draft.materials.findIndex(item => !item.lote));
  }
  if (choiceWarning) draft.lotValidationMessage = choiceWarning;
  const complete = completeCloseDraft(draft) && !materialWarning;
  if (confirmationSnapshot && complete && draft.reviewShown) {
    return { params: { id_orden: draft.orderId, cantidad_real: draft.conforming,
      merma: draft.waste, motivo_merma: draft.reason, ubicacion: draft.location,
      materiales_repuestos: draft.materials.map(item => ({ sku: item.sku,
        cantidad: item.cantidad, lote: item.lote, motivo: item.motivo,
        ubicacion: item.ubicacion || undefined })) }, draft, confirmationSnapshot };
  }
  if (confirmationAttempt(rawText) && complete && draft.reviewShown) {
    return { message: confirmationHelp(order.id), draft };
  }
  if (rejected(rawText)) draft.reviewShown = false;
  else draft.reviewShown = complete;
  await saveDraft(db, userId, draft);
  const summary = guideSummary(order, draft, draft.suggestedLocation);
  return { message: materialWarning
    ? `⚠️ ${materialWarning}\nConservé los datos válidos. Repite solo el material pendiente o corrige su cantidad; todavía no se puede confirmar.\n\n${summary}`
    : summary, draft };
}

module.exports = { advanceCloseGuide, closeFields, closeOrderReference, confirmed, recoverNumberedReasonDraftEdit, isNumberedCloseReasonEdit,
  finishDraft, guideSummary, hasUncertainReplacementQuantity, isCloseFollowup, isUncertainConformingCount,
  parseMaterialSegments, pendingCloseDraft, unresolvedReplacementCountSubject };
