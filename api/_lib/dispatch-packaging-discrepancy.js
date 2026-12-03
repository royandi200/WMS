const { randomUUID } = require('crypto');

const DOCUMENTS = {
  SIIGO: { table: 'despachos', pending: 'picking' },
  MAQUILA_3Q: { table: 'maquila_envios', pending: 'BORRADOR' },
};

function discrepancyError(status, message) {
  return Object.assign(new Error(message), { status });
}

function storageError(error) {
  if (error.code !== 'ER_NO_SUCH_TABLE') return error;
  return discrepancyError(503, 'El registro de discrepancias de embalaje no esta disponible. No se modifico inventario.');
}

function documentFor({ type, referenceId }) {
  if (!Object.hasOwn(DOCUMENTS, type) || !Number.isInteger(referenceId)
    || referenceId <= 0 || referenceId > 0xffffffff) {
    throw discrepancyError(400, 'Indica un tipo e ID de despacho validos.');
  }
  return DOCUMENTS[type];
}

function isObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function detailsJson(details) {
  if (!isObject(details)) throw discrepancyError(400, 'Los detalles de la discrepancia deben ser un objeto.');
  const json = JSON.stringify(details);
  if (!isObject(JSON.parse(json))) throw discrepancyError(400, 'Los detalles de la discrepancia deben ser un objeto.');
  return json;
}

function canonicalPackaging(details) {
  const packaging = details?.packaging;
  const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
  const text = value => typeof value === 'string' && value.trim().length > 0;
  if (packaging?.boxesDeclared !== true || packaging.lidsDeclared !== true
    || !Array.isArray(packaging.lines) || packaging.lines.some(line => !line
      || !positiveInteger(line.stockId) || !positiveInteger(line.quantity) || !positiveInteger(line.productId)
      || !text(line.sku) || !text(line.lot) || !text(line.location))) {
    throw discrepancyError(409, 'El embalaje cotejado no contiene partidas validas de cajas y tapas. Vuelve a cotejarlo.');
  }
  return packaging;
}

async function readCheckpoint(db, { type, referenceId }, { lock = false } = {}) {
  const [rows] = await db.execute(
    `SELECT estado, revision, detalles_json FROM despacho_embalaje_discrepancias
      WHERE tipo = ? AND referencia_id = ?${lock ? ' FOR UPDATE' : ''}`,
    [type, referenceId]
  );
  return rows.length ? checkpointFromRow(rows[0]) : null;
}

function checkpointFromRow({ estado: state, revision, detalles_json: json }) {
  const details = typeof json === 'string' ? JSON.parse(json) : json;
  return { state, revision, details };
}

async function getPackagingDiscrepancies(db, references) {
  const targets = [...new Map(references.map(ref => {
    documentFor(ref);
    return [`${ref.type}:${ref.referenceId}`, ref];
  })).values()];
  if (!targets.length) return new Map();
  const placeholders = targets.map(() => '(?, ?)').join(', ');
  try {
    const [rows] = await db.execute(`SELECT tipo, referencia_id, estado, revision, detalles_json
      FROM despacho_embalaje_discrepancias WHERE (tipo, referencia_id) IN (${placeholders})`,
    targets.flatMap(({ type, referenceId }) => [type, referenceId]));
    return new Map(rows.map(row => [`${row.tipo}:${row.referencia_id}`, checkpointFromRow(row)]));
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return new Map();
    throw error;
  }
}

async function getPackagingDiscrepancy(db, reference) {
  documentFor(reference);
  try {
    return await readCheckpoint(db, reference);
  } catch (error) {
    if (error.code === 'ER_NO_SUCH_TABLE') return null;
    throw error;
  }
}

async function withPendingDocument(db, reference, work) {
  const { table, pending } = documentFor(reference);
  await db.beginTransaction();
  try {
    // Confirmation takes this same parent lock before checking or changing anything outgoing.
    const [rows] = await db.execute(`SELECT estado FROM ${table} WHERE id = ? FOR UPDATE`, [reference.referenceId]);
    if (!rows.length) throw discrepancyError(404, 'Despacho no encontrado.');
    if (rows[0].estado !== pending) throw discrepancyError(409, 'El despacho ya no esta pendiente de confirmacion.');
    const result = await work();
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback().catch(() => {});
    throw storageError(error);
  }
}

async function openPackagingDiscrepancy(db, input) {
  const { type, referenceId, userId, details } = input;
  return withPendingDocument(db, input, async () => {
    const revision = randomUUID();
    const json = detailsJson(details);
    await db.execute(
      `INSERT INTO despacho_embalaje_discrepancias
         (tipo, referencia_id, estado, revision, detalles_json, reportado_por)
       VALUES (?, ?, 'PENDIENTE', ?, ?, ?)
       ON DUPLICATE KEY UPDATE estado = 'PENDIENTE', revision = VALUES(revision),
         detalles_json = VALUES(detalles_json), reportado_por = VALUES(reportado_por),
         reportado_en = NOW(), cotejado_por = NULL, cotejado_en = NULL`,
      [type, referenceId, revision, json, userId]
    );
    return { state: 'PENDIENTE', revision, details: JSON.parse(json) };
  });
}

async function verifyPackagingDiscrepancy(db, input) {
  const { type, referenceId, userId, revision, details } = input;
  return withPendingDocument(db, input, async () => {
    const checkpoint = await readCheckpoint(db, input, { lock: true });
    const stale = () => discrepancyError(409, 'El cotejo no corresponde a la discrepancia pendiente. Vuelve a revisar el despacho.');
    if (checkpoint?.state !== 'PENDIENTE' || checkpoint.revision !== revision) throw stale();
    const json = detailsJson(details);
    const savedDetails = JSON.parse(json);
    canonicalPackaging(savedDetails);
    const [result] = await db.execute(
      `UPDATE despacho_embalaje_discrepancias
          SET estado = 'COTEJADO', detalles_json = ?, cotejado_por = ?, cotejado_en = NOW()
        WHERE tipo = ? AND referencia_id = ? AND estado = 'PENDIENTE' AND revision = ?`,
      [json, userId, type, referenceId, revision]
    );
    if (result.affectedRows !== 1) throw stale();
    return { state: 'COTEJADO', revision, details: savedDetails };
  });
}

async function resolveConfirmationPackaging(db, { type, referenceId, packaging, packagingReviewRevision }) {
  documentFor({ type, referenceId });
  let checkpoint;
  try {
    checkpoint = await readCheckpoint(db, { type, referenceId }, { lock: true });
  } catch (error) {
    // Do not mistake a missing table for a document without a discrepancy.
    throw storageError(error);
  }
  if (!checkpoint) return packaging;
  if (checkpoint.state === 'PENDIENTE') {
    throw discrepancyError(409, 'Hay una discrepancia de embalaje pendiente. Cotejala antes de confirmar el despacho.');
  }
  const revision = packagingReviewRevision ?? packaging?.reviewRevision;
  if (checkpoint.state !== 'COTEJADO' || checkpoint.revision !== revision) {
    throw discrepancyError(409, 'La confirmacion no corresponde al cotejo vigente de embalaje. Vuelve a revisar el despacho.');
  }
  return { ...canonicalPackaging(checkpoint.details), reviewRevision: checkpoint.revision };
}

module.exports = { getPackagingDiscrepancy, getPackagingDiscrepancies, openPackagingDiscrepancy,
  verifyPackagingDiscrepancy, resolveConfirmationPackaging };
