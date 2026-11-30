const { currentUserText } = require('./builderbot-user-text');

function declaresCloseReport(candidate) {
  return /(?<!\\)"(?:@ction|action)"\s*:\s*"(?:CERRAR_ORDEN_PRODUCCION|SOLICITAR_CIERRE_PRODUCCION|BUSCAR_LOTES)"|(?<!\\)"reporte_cierre"\s*:/u.test(candidate);
}

function countProperties(value) {
  const pending = [value];
  let total = 0;
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    const children = Object.values(item);
    if (!Array.isArray(item)) total += children.length;
    pending.push(...children);
  }
  return total;
}

const RECOVERABLE_REPLACEMENT_INTENTS = new Set(['BUSCAR_LOTES', 'CORREGIR_REPOSICION_PENDIENTE']);

function recoverCloseDraftReport(candidate, rawBody) {
  const text = candidate.trim();
  if (text.length > 32000 || !text.endsWith('}}')) return null;

  let info;
  try { info = JSON.parse(text.slice(0, -1)); } catch { return null; }
  const params = info?.params;
  const report = params?.reporte_cierre;
  const material = report?.reposicion ?? params?.avance_materiales;
  // The guide limits repaired standalone lookups to an explicit discard or a newly verified origin.
  const permitsNoFinished = ['DESCARTAR_ORIGEN_REPOSICION', 'CANTIDAD_REPOSICION_POR_VERIFICAR', 'BUSCAR_LOTES']
    .includes(material?.intencion);
  if (info?.['@ction'] !== 'CERRAR_ORDEN_PRODUCCION' || !params
    || (!permitsNoFinished && (!report?.terminado || !RECOVERABLE_REPLACEMENT_INTENTS.has(material?.intencion)))
    || Object.keys(info).some(key => !['kw', '@ction', 'priority', 'body', 'text', 'query', 'params'].includes(key))
    || Object.keys(params).some(key => !['id_orden', report ? 'reporte_cierre' : 'avance_materiales'].includes(key))
    || (report && Object.keys(report).some(key => !['terminado', 'reposicion'].includes(key)))) return null;
  // JSON.parse silently keeps the last copy of a duplicate key.
  const suppliedProperties = [...text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/gu)].filter(match => match[1]).length;
  if (suppliedProperties !== countProperties(info)) return null;

  const utterance = currentUserText(rawBody, {}, { allowParams: false }).trim();
  if (!utterance || !['body', 'text', 'query'].every(key =>
    typeof info[key] === 'string' && info[key].trim() === utterance)) return null;

  const original = utterance.normalize('NFC');
  const spans = (report?.terminado ? [report.terminado, material] : [material]).map(part => {
    const literal = typeof part.evidencia === 'string' && part.evidencia.trim().normalize('NFC');
    const start = literal ? original.indexOf(literal) : -1;
    return start >= 0 && start === original.lastIndexOf(literal) ? [start, start + literal.length] : null;
  });
  if (spans.some(span => !span)) return null;
  const [left, right] = spans;
  if (right && left[1] > right[0] && right[1] > left[0]) return null;

  return info;
}

module.exports = { declaresCloseReport, recoverCloseDraftReport };
