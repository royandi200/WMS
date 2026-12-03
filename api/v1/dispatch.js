// GET/POST /api/v1/dispatch
const crypto = require('crypto');
const { createConnection, query } = require('../_lib/db');
const { cors, requireCapability } = require('../_lib/auth');
const { CAPABILITIES, hasCapability } = require('../_lib/capabilities');
const { confirmImportedDispatch } = require('../_lib/dispatch-workflow');
const { confirmOutsourcingShipment } = require('../_lib/outsourcing-workflow');
const { getPackagingDiscrepancies } = require('../_lib/dispatch-packaging-discrepancy');
const { pushFacturaToSiigo } = require('../_lib/siigo.invoices');
const { workflowFlags } = require('../_lib/feature-flags');

const SHARED_SANDBOX_USERNAME = 'sandbox@siigoapi.com';
const DEFAULT_TEST_PREFIX = 'WMSQA260721';

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function fmtNumber(value) {
  const n = Number(value || 0);
  return Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

async function getDefaultBodega(conn) {
  const [rows] = await conn.execute(`SELECT id FROM bodegas WHERE activa = 1 ORDER BY id ASC LIMIT 1`);
  if (!rows.length) throw httpError(500, 'No hay bodega activa configurada');
  return rows[0].id;
}

async function lotIdByLpn(conn, lpn) {
  const [rows] = await conn.execute(`SELECT id FROM lots WHERE lpn = ? LIMIT 1`, [lpn]);
  return rows[0]?.id || null;
}

async function logKardex(conn, { productId, userId, qty, lotId, balanceAfter, reference, notes }) {
  await conn.execute(
    `INSERT INTO kardex
       (id, tx_id, lot_id, product_id, user_id, action, qty, balance_after, reference, notes, approved_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'DESPACHO', ?, ?, ?, ?, ?, NOW())`,
    [crypto.randomUUID(), crypto.randomUUID(), lotId || null, productId, userId, qty, balanceAfter, reference, notes || null, userId]
  ).catch(() => {});
}

async function getProductByLot(conn, lpn) {
  const [rows] = await conn.execute(
    `SELECT l.product_id, l.bodega_id, p.siigo_id, p.siigo_code, p.nombre
     FROM lots l
     JOIN productos p ON p.id = l.product_id
     WHERE l.lpn = ?
     LIMIT 1`,
    [lpn]
  );
  if (!rows.length) throw httpError(404, 'Lote no encontrado');
  return rows[0];
}

function canSyncSiigo(user) {
  return hasCapability(user.roles || user.rol, CAPABILITIES.SIIGO_SYNC);
}

async function validateSiigoDispatch(conn, { terceroId, product, price }) {
  if (!terceroId) throw httpError(400, 'tercero_id es obligatorio para sincronizar con SIIGO');
  if (!product.siigo_id) throw httpError(400, 'El producto no esta sincronizado con SIIGO');
  if (!Number.isFinite(price) || price <= 0) {
    throw httpError(400, 'precio_unitario debe ser positivo para sincronizar con SIIGO');
  }

  const [rows] = await conn.execute(
    `SELECT id, siigo_id, identification, nombre, nombre_comercial
     FROM terceros WHERE id = ? LIMIT 1`,
    [terceroId]
  );
  if (!rows.length || !rows[0].siigo_id) {
    throw httpError(400, 'El cliente no esta sincronizado con SIIGO');
  }

  if (String(process.env.SIIGO_USERNAME || '').toLowerCase() === SHARED_SANDBOX_USERNAME) {
    const prefix = String(process.env.SIIGO_TEST_PREFIX || DEFAULT_TEST_PREFIX).toUpperCase();
    const terceroName = `${rows[0].nombre || ''} ${rows[0].nombre_comercial || ''}`.toUpperCase();
    if (!String(product.siigo_code || '').toUpperCase().startsWith(prefix) || !terceroName.includes(prefix)) {
      throw httpError(400, `En sandbox solo se permiten registros ${prefix}`);
    }
  }

  return rows[0];
}

async function insertDispatch(conn, {
  numero, customer, terceroId, bodegaId, productId, lpn, qty, userId,
  notes, price, discount, bodegaSiigoId,
}) {
  let dispatchId = null;
  try {
    const [inserted] = await conn.execute(
      `INSERT INTO despachos
         (numero, tercero_id, cliente_nombre, bodega_id, producto_id, lote,
          cantidad, estado, usuario_id, observaciones, creado_en, despachado_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'despachado', ?, ?, NOW(), NOW())`,
      [numero, terceroId, customer || null, bodegaId, productId, lpn, qty, userId, notes || null]
    );
    dispatchId = inserted.insertId;
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR' && err.code !== 'ER_UNKNOWN_COLUMN') throw err;
    const [inserted] = await conn.execute(
      `INSERT INTO despachos
         (numero, tercero_id, cliente_nombre, bodega_id, estado, usuario_id,
          observaciones, creado_en, despachado_en)
       VALUES (?, ?, ?, ?, 'despachado', ?, ?, NOW(), NOW())`,
      [numero, terceroId, customer || null, bodegaId, userId, notes || null]
    );
    dispatchId = inserted.insertId;
  }

  await conn.execute(
    `INSERT INTO despacho_items
       (despacho_id, producto_id, lote, cantidad_sol, cantidad_des,
        precio_unitario, descuento, bodega_siigo_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [dispatchId, productId, lpn, qty, qty, price || null, discount || 0, bodegaSiigoId || null]
  ).catch(() => {});

  return dispatchId;
}

function projectPackagingReview(checkpoint) {
  if (!checkpoint) return null;
  if (checkpoint.state !== 'COTEJADO') return { state: checkpoint.state };
  const text = (value) => typeof value === 'string' ? value : null;
  const lines = checkpoint.details?.packaging?.lines;
  return {
    state: checkpoint.state,
    revision: text(checkpoint.revision),
    lines: Array.isArray(lines) ? lines.map((line) => ({
      sku: text(line?.sku), name: text(line?.name), lot: text(line?.lot), location: text(line?.location),
      quantity: Number.isSafeInteger(line?.quantity) ? line.quantity : null,
    })) : null,
  };
}

async function attachPackagingReviews(rows) {
  const targets = new Map();
  for (const row of rows) {
    if (row.estado !== 'picking') continue;
    const isOutsourcing = row.source_type === 'MAQUILA_3Q';
    if (!isOutsourcing && !row.siigo_invoice_id) continue;
    const type = isOutsourcing ? 'MAQUILA_3Q' : 'SIIGO';
    const referenceId = Number(isOutsourcing ? row.source_id : row.id);
    const key = `${type}:${referenceId}`;
    if (!targets.has(key)) targets.set(key, { reference: { type, referenceId }, rows: [] });
    targets.get(key).rows.push(row);
  }
  if (!targets.size) return;

  const batch = await getPackagingDiscrepancies(
    { execute: async (sql, params) => [await query(sql, params)] },
    [...targets.values()].map(({ reference }) => reference)
  );
  for (const [key, target] of targets) {
    const review = projectPackagingReview(batch.get(key));
    if (review) for (const row of target.rows) row.packaging_review = review;
  }
}

async function handleGet(req, res) {
  await requireCapability(req, CAPABILITIES.DISPATCH_READ);
  const requestedLimit = Number(req.query?.limit || 100);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(Math.trunc(requestedLimit), 1), 200)
    : 100;
  const columns = await query(`SHOW COLUMNS FROM despachos`).catch(() => []);
  const hasDirectItems = columns.some((c) => c.Field === 'producto_id')
    && columns.some((c) => c.Field === 'lote')
    && columns.some((c) => c.Field === 'cantidad');

  const itemProduct = hasDirectItems ? 'COALESCE(di.producto_id, d.producto_id)' : 'di.producto_id';
  const itemLot = hasDirectItems ? 'COALESCE(di.lote, d.lote)' : 'di.lote';
  const itemQty = hasDirectItems
    ? `CASE WHEN d.estado = 'despachado'
         THEN COALESCE(di.cantidad_des, d.cantidad)
         ELSE COALESCE(di.cantidad_sol, d.cantidad)
       END`
    : `CASE WHEN d.estado = 'despachado'
         THEN di.cantidad_des
         ELSE di.cantidad_sol
       END`;

  const rows = await query(
    `SELECT
       d.id,
       d.numero,
       d.cliente_nombre,
       d.estado,
       d.siigo_invoice_id,
       d.siigo_invoice_name,
       d.total_factura,
       d.creado_en,
       d.despachado_en,
       d.usuario_id,
       COALESCE((SELECT SUM(ddi.cantidad_facturada) FROM despacho_demanda_items ddi WHERE ddi.despacho_id = d.id), 0) AS cantidad_facturada,
       COALESCE((SELECT SUM(ddi.cantidad_reservada) FROM despacho_demanda_items ddi WHERE ddi.despacho_id = d.id), 0) AS cantidad_reservada,
       COALESCE((SELECT SUM(ddi.cantidad_reservada) FROM despacho_demanda_items ddi WHERE ddi.despacho_id = d.id), 0) AS cantidad_asignada,
       CASE WHEN d.estado = 'picking'
            THEN COALESCE((SELECT SUM(ddi.cantidad_reservada) FROM despacho_demanda_items ddi WHERE ddi.despacho_id = d.id), 0)
            ELSE 0 END AS reserva_activa,
       COALESCE((SELECT SUM(di2.cantidad_des) FROM despacho_items di2 WHERE di2.despacho_id = d.id), 0) AS cantidad_despachada_total,
       COALESCE((SELECT SUM(ddi.cantidad_facturada - ddi.cantidad_reservada) FROM despacho_demanda_items ddi WHERE ddi.despacho_id = d.id), 0) AS cantidad_pendiente,
       (SELECT GROUP_CONCAT(DISTINCT ddi.estado ORDER BY ddi.estado SEPARATOR ',') FROM despacho_demanda_items ddi WHERE ddi.despacho_id = d.id) AS estados_demanda,
       u.nombre AS usuario_nombre,
       ${itemProduct} AS producto_id,
       p.siigo_code AS sku,
       p.nombre AS producto_nombre,
       ${itemLot} AS lote,
       ub.codigo AS ubicacion,
       ${itemQty} AS cantidad,
       di.cantidad_sol AS cantidad_solicitada,
       di.cantidad_des AS cantidad_despachada
     FROM (
       SELECT * FROM despachos
       ORDER BY COALESCE(despachado_en, creado_en) DESC
       LIMIT ${limit}
     ) d
     LEFT JOIN despacho_items di ON di.despacho_id = d.id
     LEFT JOIN productos p ON p.id = ${itemProduct}
     LEFT JOIN ubicaciones ub ON ub.id = di.ubicacion_id
     LEFT JOIN usuarios u ON u.id = d.usuario_id
     ORDER BY COALESCE(d.despachado_en, d.creado_en) DESC, di.id ASC`
  );

  const outsourcingRows = await query(
    `SELECT CONCAT('3q-', me.id) AS id,
            me.id AS source_id, 'MAQUILA_3Q' AS source_type,
            me.numero, om.proveedor_nombre AS cliente_nombre,
            CASE me.estado WHEN 'BORRADOR' THEN 'picking'
                 WHEN 'CONFIRMADO' THEN 'despachado'
                 WHEN 'CANCELADO' THEN 'anulado' ELSE LOWER(me.estado) END AS estado,
            NULL AS siigo_invoice_id, CONCAT('MQ ID ', om.id) AS siigo_invoice_name,
            NULL AS total_factura, me.creado_en, me.confirmado_en AS despachado_en,
            me.creado_por AS usuario_id,
            (SELECT COALESCE(SUM(x.cantidad), 0) FROM maquila_envio_items x WHERE x.maquila_envio_id = me.id) AS cantidad_facturada,
            (SELECT COALESCE(SUM(x.cantidad), 0) FROM maquila_envio_items x WHERE x.maquila_envio_id = me.id) AS cantidad_reservada,
            (SELECT COALESCE(SUM(x.cantidad), 0) FROM maquila_envio_items x WHERE x.maquila_envio_id = me.id) AS cantidad_asignada,
            CASE WHEN me.estado = 'BORRADOR' THEN
              (SELECT COALESCE(SUM(x.cantidad), 0) FROM maquila_envio_items x WHERE x.maquila_envio_id = me.id)
              ELSE 0 END AS reserva_activa,
            CASE WHEN me.estado = 'CONFIRMADO' THEN
              (SELECT COALESCE(SUM(x.cantidad), 0) FROM maquila_envio_items x WHERE x.maquila_envio_id = me.id)
              ELSE 0 END AS cantidad_despachada_total,
            0 AS cantidad_pendiente,
            CASE me.estado WHEN 'BORRADOR' THEN 'LISTO_PARA_DESPACHO'
                 WHEN 'CONFIRMADO' THEN 'DESPACHADO' ELSE me.estado END AS estados_demanda,
            creator.nombre AS usuario_nombre,
            mm.producto_id, p.siigo_code AS sku, p.nombre AS producto_nombre,
            mml.lote, ub.codigo AS ubicacion, mei.cantidad,
            mei.cantidad AS cantidad_solicitada,
            CASE WHEN me.estado = 'CONFIRMADO' THEN mei.cantidad ELSE 0 END AS cantidad_despachada
       FROM maquila_envios me
       JOIN ordenes_maquila om ON om.id = me.orden_maquila_id
       JOIN maquila_envio_items mei ON mei.maquila_envio_id = me.id
       JOIN maquila_material_lotes mml ON mml.id = mei.maquila_material_lote_id
       JOIN maquila_materiales mm ON mm.id = mml.maquila_material_id
       JOIN productos p ON p.id = mm.producto_id
       LEFT JOIN ubicaciones ub ON ub.id = mml.ubicacion_origen_id
       LEFT JOIN usuarios creator ON creator.id = me.creado_por
      WHERE me.estado IN ('BORRADOR','CONFIRMADO','CANCELADO')
      ORDER BY COALESCE(me.confirmado_en, me.creado_en) DESC, me.id DESC, mei.id ASC
      LIMIT ${limit}`
  );
  const combinedRows = [...rows, ...outsourcingRows].sort((a, b) => {
    const aDate = new Date(a.despachado_en || a.creado_en || 0).getTime();
    const bDate = new Date(b.despachado_en || b.creado_en || 0).getTime();
    return bDate - aDate;
  });
  await attachPackagingReviews(combinedRows);
  const baseTotal = new Set(rows.map((row) => row.id)).size;
  const outsourcingTotal = new Set(outsourcingRows.map((row) => row.id)).size;
  const total = baseTotal + outsourcingTotal;
  return res.status(200).json({ ok: true, data: { rows: combinedRows, total } });
}

async function handlePost(req, res) {
  const user = await requireCapability(req, CAPABILITIES.DISPATCH_CONFIRM);
  if (!workflowFlags().allowDirectDispatchRequest) {
    throw httpError(409, 'El despacho directo esta desactivado. Confirma una tarea importada desde una factura de venta de Siigo.');
  }
  const body = req.body || {};
  const lpn = String(body.lot_id || body.lpn || body.lote || '').trim();
  const qty = Number(body.qty || body.cantidad);
  const customer = String(body.customer || body.cliente || '').trim();
  const syncSiigo = body.sync_siigo === true;
  const price = Number(body.precio_unitario || body.unit_price || 0);
  const discount = Number(body.descuento || 0);
  const terceroId = Number(body.tercero_id || 0) || null;

  if (!lpn) throw httpError(400, 'El lote es requerido');
  if (!Number.isFinite(qty) || qty <= 0) throw httpError(400, 'La cantidad debe ser positiva');
  if (!customer) throw httpError(400, 'El cliente es requerido');
  if (!Number.isFinite(discount) || discount < 0 || discount > 100) throw httpError(400, 'Descuento invalido');
  if (syncSiigo && discount !== 0) throw httpError(400, 'Las pruebas SIIGO requieren descuento 0');
  if (syncSiigo && !canSyncSiigo(user)) throw httpError(403, 'Solo Admin o Supervisor puede sincronizar con SIIGO');

  let conn;
  try {
    conn = await createConnection();
    await conn.beginTransaction();

    const lot = await getProductByLot(conn, lpn);
    const tercero = syncSiigo
      ? await validateSiigoDispatch(conn, { terceroId, product: lot, price })
      : null;
    const bodegaId = lot.bodega_id || await getDefaultBodega(conn);

    const [stockUpdate] = await conn.execute(
      `UPDATE stock
       SET cantidad = cantidad - ?, actualizado_en = NOW()
       WHERE producto_id = ? AND bodega_id = ? AND lote = ? AND cantidad >= ? LIMIT 1`,
      [qty, lot.product_id, bodegaId, lpn, qty]
    );
    if (stockUpdate.affectedRows !== 1) {
      throw httpError(409, `Stock insuficiente para lote ${lpn}`);
    }

    const [lotUpdate] = await conn.execute(
      `UPDATE lots SET qty_current = qty_current - ? WHERE lpn = ? AND qty_current >= ?`,
      [qty, lpn, qty]
    );
    if (lotUpdate.affectedRows !== 1) {
      throw httpError(409, `Saldo insuficiente en lote ${lpn}`);
    }
    await conn.execute(`UPDATE lots SET status = IF(qty_current <= 0, 'DESPACHADO', 'DISPONIBLE') WHERE lpn = ?`, [lpn]);

    const numero = `DSP-${Date.now()}`;
    const dispatchId = await insertDispatch(conn, {
      numero,
      customer: tercero?.nombre || customer,
      terceroId,
      bodegaId,
      productId: lot.product_id,
      lpn,
      qty,
      userId: user.id,
      notes: body.notes || body.observaciones || 'Despacho registrado desde dashboard',
      price,
      discount,
      bodegaSiigoId: body.bodega_siigo_id || null,
    });

    await conn.execute(
      `INSERT INTO movimientos
         (tipo, producto_id, bodega_orig, lote, cantidad, referencia_id,
          referencia_tipo, usuario_id, siigo_sync)
       VALUES ('salida', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [lot.product_id, bodegaId, lpn, qty, dispatchId,
       syncSiigo ? 'despacho_siigo' : 'despacho_dashboard', user.id, syncSiigo ? 0 : 1]
    );

    const [lotRows] = await conn.execute(`SELECT id, qty_current FROM lots WHERE lpn = ? LIMIT 1`, [lpn]);
    const balance = Number(lotRows[0]?.qty_current || 0);
    await logKardex(conn, {
      productId: lot.product_id,
      userId: user.id,
      qty: -qty,
      lotId: lotRows[0]?.id || null,
      balanceAfter: balance,
      reference: `despacho:${numero}`,
      notes: `Cliente: ${customer}`,
    });

    await conn.commit();
    await conn.end();
    conn = null;

    let siigo = null;
    let siigoError = null;
    if (syncSiigo) {
      try {
        siigo = await pushFacturaToSiigo(dispatchId);
      } catch (err) {
        siigoError = err.response?.data || err.message;
      }
    }

    return res.status(200).json({
      ok: true,
      data: {
        numero,
        cliente: tercero?.nombre || customer,
        sku: lot.siigo_code,
        producto: lot.nombre,
        lote: lpn,
        cantidad: qty,
        saldo_lote: balance,
        despacho_id: dispatchId,
        siigo,
        siigo_pendiente: syncSiigo && !siigo,
        siigo_error: siigoError,
        mensaje: `Despacho ${numero} registrado. Lote ${lpn}: ${fmtNumber(qty)} und.`,
      },
    });
  } catch (err) {
    if (conn) {
      try { await conn.rollback(); } catch (_) {}
    }
    throw err;
  } finally {
    if (conn) {
      try { await conn.end(); } catch (_) {}
    }
  }
}

async function handlePut(req, res) {
  const user = await requireCapability(req, CAPABILITIES.DISPATCH_CONFIRM);
  const body = req.body || {};
  const packagingReviewRevision = typeof body.packagingReviewRevision === 'string'
    ? body.packagingReviewRevision : undefined;
  const sourceType = String(body.source_type || '').trim().toUpperCase();
  const dispatchReference = String(body.despacho_id || body.dispatch_id || body.id || '').trim();
  if (sourceType === 'MAQUILA_3Q' || dispatchReference.startsWith('3q-')) {
    const data = await confirmOutsourcingShipment({
      shipmentId: body.source_id || dispatchReference.replace(/^3q-/i, ''),
      userId: user.id,
      packagingReviewRevision,
    });
    return res.status(200).json({ ok: true, data: { ...data, despacho_tipo: 'MAQUILA_3Q' } });
  }
  const data = await confirmImportedDispatch({
    dispatchId: dispatchReference,
    invoiceId: body.siigo_invoice_id,
    userId: user.id,
    packagingReviewRevision,
  });
  return res.status(200).json({ ok: true, data });
}

module.exports = async (req, res) => {
  cors(res, 'GET,POST,PUT');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    if (req.method === 'GET') return await handleGet(req, res);
    if (req.method === 'POST') return await handlePost(req, res);
    if (req.method === 'PUT') return await handlePut(req, res);
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[dispatch]', err.message);
    return res.status(500).json({ ok: false, error: 'Error interno del servidor' });
  }
};
