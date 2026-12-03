const crypto = require('crypto');
const { createConnection } = require('./db');
const { resolvePrimaryWarehouse } = require('./warehouses');
const { PRODUCT_MODES } = require('./product-modes');
const { resolveProductReference } = require('./product-references');
const { addPreferredLocations } = require('./product-locations');
const { documentDraftStatus } = require('./document-draft-status');
const { resolveConfirmationPackaging } = require('./dispatch-packaging-discrepancy');
const {
  normalizeOutsourcingOrderInput,
  normalizePurchaseOrderLinkInput,
  normalizeAdditionalShipmentInput,
  normalizeDocumentOutsourcingInput,
  outsourcingStateForReceipt,
  roundQty,
} = require('./outsourcing-domain');

function httpError(status, message, data) {
  const error = new Error(message);
  error.status = status;
  error.data = data;
  return error;
}

function codeForId(prefix, id) {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${date}-${String(id).padStart(6, '0')}`;
}

async function allocateFefo(conn, { productId, warehouseId, quantity }) {
  let remaining = roundQty(quantity);
  const [rows] = await conn.execute(
    `SELECT s.id, s.producto_id, s.bodega_id, s.ubicacion_id, s.lote,
            COALESCE(l.expiry_date, s.fecha_venc) AS fecha_venc,
            (s.cantidad - COALESCE(s.reservada, 0)) AS disponible,
            u.codigo AS ubicacion
       FROM stock s
       JOIN lots l ON l.lpn = s.lote AND l.product_id = s.producto_id
       JOIN ubicaciones u ON u.id = s.ubicacion_id AND u.activa = 1
      WHERE s.producto_id = ? AND s.bodega_id = ?
        AND l.status = 'DISPONIBLE'
        AND (s.cantidad - COALESCE(s.reservada, 0)) > 0
        AND (COALESCE(l.expiry_date, s.fecha_venc) IS NULL
             OR COALESCE(l.expiry_date, s.fecha_venc) >= CURDATE())
      ORDER BY CASE WHEN COALESCE(l.expiry_date, s.fecha_venc) IS NULL THEN 1 ELSE 0 END,
               COALESCE(l.expiry_date, s.fecha_venc), l.created_at, s.id
      FOR UPDATE`,
    [productId, warehouseId]
  );
  const allocations = [];
  for (const stock of rows) {
    if (remaining <= 0.0001) break;
    const quantityTaken = roundQty(Math.min(Number(stock.disponible), remaining));
    allocations.push({ ...stock, quantity: quantityTaken });
    remaining = roundQty(remaining - quantityTaken);
  }
  if (remaining > 0.0001) throw httpError(409, 'Stock insuficiente para preparar el envio a 3Q', { faltante: remaining });
  return allocations;
}

async function insertShipment(conn, { orderId, type, reason, userId, idempotencyKey = crypto.randomUUID() }) {
  const temporary = `TMP-3Q-${crypto.randomBytes(8).toString('hex')}`;
  const [created] = await conn.execute(
    `INSERT INTO maquila_envios
       (numero, orden_maquila_id, tipo, estado, motivo, clave_idempotencia,
        creado_por, creado_en)
     VALUES (?, ?, ?, 'BORRADOR', ?, ?, ?, NOW())`,
    [temporary, orderId, type, reason || null, idempotencyKey, userId]
  );
  const number = codeForId('REM-3Q', created.insertId);
  await conn.execute(`UPDATE maquila_envios SET numero = ? WHERE id = ?`, [number, created.insertId]);
  return { id: created.insertId, number };
}

async function createOutsourcingOrder({ body, userId }) {
  const input = normalizeOutsourcingOrderInput(body);
  const conn = await createConnection();
  try {
    await conn.beginTransaction();
    if (input.idempotencyKey) {
      const [replayed] = await conn.execute(
        `SELECT me.id AS shipment_id, me.numero AS shipment_number,
                om.id AS order_id, om.codigo AS order_code, om.estado,
                om.cantidad_objetivo, p.siigo_code AS sku, p.nombre
           FROM maquila_envios me
           JOIN ordenes_maquila om ON om.id = me.orden_maquila_id
           JOIN productos p ON p.id = om.producto_id
          WHERE me.clave_idempotencia = ? LIMIT 1 FOR UPDATE`,
        [input.idempotencyKey]
      );
      if (replayed.length) {
        await conn.commit();
        return { ...replayed[0], duplicate: true, picking: [] };
      }
    }

    let purchaseOrder = null;
    let supplier = null;
    if (input.purchaseOrderId) {
      const [orders] = await conn.execute(
        `SELECT oc.*,
                EXISTS(SELECT 1 FROM orden_compra_documentos d
                        WHERE d.orden_compra_id = oc.id AND d.activo = 1) AS tiene_pdf
           FROM ordenes_compra_proveedor oc
          WHERE oc.id = ? LIMIT 1 FOR UPDATE`,
        [input.purchaseOrderId]
      );
      if (!orders.length) throw httpError(404, 'Orden de compra no encontrada');
      purchaseOrder = orders[0];
      if (['CANCELADA', 'CERRADA'].includes(purchaseOrder.estado)) {
        throw httpError(409, `La orden de compra esta ${purchaseOrder.estado}`);
      }
      if (!purchaseOrder.tiene_pdf) throw httpError(409, 'La orden de compra no tiene PDF de soporte');
      if (!purchaseOrder.tercero_id) {
        throw httpError(409, 'La orden de compra no tiene un proveedor sincronizado');
      }
      supplier = { id: purchaseOrder.tercero_id, name: purchaseOrder.proveedor_nombre || '3Q' };
    } else {
      const [suppliers] = await conn.execute(
        `SELECT id, COALESCE(NULLIF(nombre_comercial, ''), nombre) AS nombre
           FROM terceros
          WHERE id = ? AND tipo = 'Supplier' AND activo = 1 LIMIT 1 FOR UPDATE`,
        [input.supplierId]
      );
      if (!suppliers.length) throw httpError(404, 'Maquilador activo no encontrado');
      supplier = { id: suppliers[0].id, name: suppliers[0].nombre };
    }

    const finalProduct = await resolveProductReference(conn, input.product, { modes: [PRODUCT_MODES.OUTSOURCED] });
    if (finalProduct.modalidad_operativa !== PRODUCT_MODES.OUTSOURCED) {
      throw httpError(409, `${finalProduct.siigo_code} no es un producto de maquila tercerizada`);
    }
    if (purchaseOrder) {
      const [orderedItems] = await conn.execute(
        `SELECT COALESCE(SUM(cantidad_ordenada), 0) AS cantidad
           FROM orden_compra_proveedor_items
          WHERE orden_compra_id = ? AND producto_id = ?`,
        [purchaseOrder.id, finalProduct.id]
      );
      const orderedQuantity = Number(orderedItems[0]?.cantidad || 0);
      if (orderedQuantity <= 0) throw httpError(409, 'El producto no esta incluido en la orden de compra');
      const [alreadyPlannedRows] = await conn.execute(
        `SELECT COALESCE(SUM(cantidad_objetivo), 0) AS cantidad
           FROM ordenes_maquila
          WHERE orden_compra_id = ? AND producto_id = ? AND estado <> 'CANCELADA'
          FOR UPDATE`,
        [purchaseOrder.id, finalProduct.id]
      );
      const alreadyPlanned = Number(alreadyPlannedRows[0]?.cantidad || 0);
      const [existingOutsourcing] = await conn.execute(
        `SELECT id, codigo, cantidad_objetivo, estado
           FROM ordenes_maquila
          WHERE orden_compra_id = ? AND producto_id = ? AND estado <> 'CANCELADA'
          LIMIT 1`,
        [purchaseOrder.id, finalProduct.id]
      );
      if (existingOutsourcing.length) {
        throw httpError(409, `Ya existe la orden ${existingOutsourcing[0].codigo} para este producto y OC`);
      }
      if (alreadyPlanned + input.quantity > orderedQuantity + 0.0001) {
        throw httpError(409, 'La cantidad de maquila supera lo ordenado en la OC', {
          cantidad_oc: orderedQuantity,
          ya_programada: alreadyPlanned,
          solicitada: input.quantity,
        });
      }
    }

    const [bom] = await conn.execute(
      `SELECT b.insumo_id, b.cantidad_por_unidad, b.unidad,
              p.siigo_code AS sku, p.nombre
         FROM bom b
         JOIN productos p ON p.id = b.insumo_id
        WHERE b.producto_final_id = ? AND b.etapa = 'ENVIO'
        ORDER BY b.id`,
      [finalProduct.id]
    );
    if (!bom.length) throw httpError(422, `No existe BOM de envio para ${finalProduct.siigo_code}`);

    const warehouseId = await resolvePrimaryWarehouse(conn);
    const plan = [];
    for (const component of bom) {
      const required = roundQty(Number(component.cantidad_por_unidad) * input.quantity);
      const allocations = await allocateFefo(conn, { productId: component.insumo_id, warehouseId, quantity: required });
      plan.push({ component, required, allocations });
    }

    const temporary = `TMP-MQ-${crypto.randomBytes(8).toString('hex')}`;
    const [created] = await conn.execute(
      `INSERT INTO ordenes_maquila
         (codigo, orden_compra_id, tercero_id, proveedor_nombre, producto_id,
          cantidad_objetivo, estado, notas, creado_por, creado_en, actualizado_en)
       VALUES (?, ?, ?, ?, ?, ?, 'MATERIALES_RESERVADOS', ?, ?, NOW(), NOW())`,
      [temporary, purchaseOrder?.id || null, supplier.id,
       supplier.name, finalProduct.id, input.quantity,
       input.notes, userId]
    );
    const orderCode = codeForId('MQ-3Q', created.insertId);
    await conn.execute(`UPDATE ordenes_maquila SET codigo = ? WHERE id = ?`, [orderCode, created.insertId]);
    const shipment = await insertShipment(conn, {
      orderId: created.insertId,
      type: 'INICIAL',
      userId,
      idempotencyKey: input.idempotencyKey || crypto.randomUUID(),
    });

    const picking = [];
    for (const item of plan) {
      const [material] = await conn.execute(
        `INSERT INTO maquila_materiales
           (orden_maquila_id, producto_id, cantidad_teorica, cantidad_reservada,
            unidad, creado_en, actualizado_en)
         VALUES (?, ?, ?, ?, ?, NOW(), NOW())`,
        [created.insertId, item.component.insumo_id, item.required, item.required, item.component.unidad]
      );
      for (const allocation of item.allocations) {
        const [reserved] = await conn.execute(
          `UPDATE stock SET reservada = reservada + ?, actualizado_en = NOW()
            WHERE id = ? AND (cantidad - reservada) >= ?`,
          [allocation.quantity, allocation.id, allocation.quantity]
        );
        if (reserved.affectedRows !== 1) throw httpError(409, 'El inventario cambio durante la reserva');
        const [lot] = await conn.execute(
          `INSERT INTO maquila_material_lotes
             (maquila_material_id, stock_id, bodega_origen_id, ubicacion_origen_id,
              lote, cantidad_reservada, es_adicional, estado, creado_en, actualizado_en)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'RESERVADO', NOW(), NOW())`,
          [material.insertId, allocation.id, allocation.bodega_id,
           allocation.ubicacion_id, allocation.lote, allocation.quantity]
        );
        await conn.execute(
          `INSERT INTO maquila_envio_items
             (maquila_envio_id, maquila_material_lote_id, cantidad, creado_en)
           VALUES (?, ?, ?, NOW())`,
          [shipment.id, lot.insertId, allocation.quantity]
        );
        picking.push({
          sku: item.component.sku,
          producto: item.component.nombre,
          cantidad: allocation.quantity,
          unidad: item.component.unidad,
          lote: allocation.lote,
          ubicacion: allocation.ubicacion,
          vence: allocation.fecha_venc,
        });
      }
    }
    await conn.commit();
    return {
      order_id: created.insertId,
      order_code: orderCode,
      shipment_id: shipment.id,
      shipment_number: shipment.number,
      status: 'MATERIALES_RESERVADOS',
      product: finalProduct,
      quantity: input.quantity,
      purchase_order_pending: !purchaseOrder,
      picking,
    };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    await conn.end().catch(() => {});
  }
}

function unitKey(value) {
  return String(value || '').trim().toLowerCase();
}

function storedWarnings(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function addMaterialQuantity(target, row, quantity, unit) {
  const productId = Number(row.producto_id || row.insumo_id);
  const current = target.get(productId);
  if (current && unitKey(current.unit) !== unitKey(unit)) {
    throw httpError(409, `El SKU ${row.sku} aparece con unidades incompatibles`);
  }
  target.set(productId, {
    productId,
    sku: row.sku,
    name: row.nombre,
    unit: unit || current?.unit || null,
    quantity: roundQty(Number(current?.quantity || 0) + Number(quantity)),
  });
}

function validateDocumentMaterials(documentMaterials, bomMaterials) {
  const differences = [];
  for (const expected of bomMaterials.values()) {
    const documented = documentMaterials.get(expected.productId);
    if (!documented) {
      differences.push(`${expected.sku}: falta en el documento (${expected.quantity} ${expected.unit || ''})`);
      continue;
    }
    if (unitKey(documented.unit) !== unitKey(expected.unit)) {
      differences.push(`${expected.sku}: unidad ${documented.unit || '-'}; BOM ${expected.unit || '-'}`);
    }
    if (Math.abs(documented.quantity - expected.quantity) > 0.0001) {
      differences.push(`${expected.sku}: documento ${documented.quantity}; BOM ${expected.quantity}`);
    }
  }
  for (const documented of documentMaterials.values()) {
    if (!bomMaterials.has(documented.productId)) {
      differences.push(`${documented.sku}: no pertenece al BOM de envio del producto terminado`);
    }
  }
  if (differences.length) {
    throw httpError(409, 'El documento no coincide con el BOM y la cantidad objetivo', { diferencias: differences });
  }
}

async function createOutsourcingOrderFromDocument({ body, userId }) {
  const input = normalizeDocumentOutsourcingInput(body);
  const conn = await createConnection();
  try {
    await conn.beginTransaction();
    const [drafts] = await conn.execute(
      `SELECT id, origen, referencia_documento, destinatario_nombre, estado,
              maquila_envio_id, advertencias
         FROM documentos_bodega_borrador
        WHERE id = ? AND tipo_documento = 'SALIDA_BODEGA_3Q'
        LIMIT 1 FOR UPDATE`,
      [input.documentId]
    );
    if (!drafts.length) throw httpError(404, 'Borrador de salida 3Q no encontrado');
    const draft = drafts[0];
    if (draft.maquila_envio_id) {
      const [linked] = await conn.execute(
        `SELECT me.id AS shipment_id, me.numero AS shipment_number, me.estado AS shipment_status,
                om.id AS order_id, om.codigo AS order_code, om.estado AS status,
                om.cantidad_objetivo AS quantity, p.siigo_code AS sku, p.nombre AS product_name
           FROM maquila_envios me
           JOIN ordenes_maquila om ON om.id = me.orden_maquila_id
           JOIN productos p ON p.id = om.producto_id
          WHERE me.id = ? LIMIT 1`,
        [draft.maquila_envio_id]
      );
      if (!linked.length) throw httpError(409, 'El documento apunta a una remision inexistente');
      await conn.commit();
      return { ...linked[0], document_id: draft.id, document_reference: draft.referencia_documento, duplicate: true, picking: [] };
    }
    const reviewable = ['PENDIENTE_REVISION', 'REQUIERE_CORRECCION'].includes(draft.estado);
    const effectiveStatus = reviewable
      ? documentDraftStatus(storedWarnings(draft.advertencias))
      : draft.estado;
    if (effectiveStatus !== 'PENDIENTE_REVISION') {
      throw httpError(409, `El documento esta ${effectiveStatus} y no puede preparar una salida`);
    }

    const [documentRows] = await conn.execute(
      `SELECT i.producto_id, i.sku_extraido AS sku, i.cantidad, i.unidad,
              p.nombre, p.activo
         FROM documento_bodega_borrador_items i
         LEFT JOIN productos p ON p.id = i.producto_id
        WHERE i.documento_id = ?
        ORDER BY i.id FOR UPDATE`,
      [draft.id]
    );
    if (!documentRows.length) throw httpError(409, 'El documento no tiene materiales');
    const unresolved = documentRows.filter((row) => !row.producto_id || Number(row.activo) !== 1);
    if (unresolved.length) {
      throw httpError(409, 'Todos los SKU del documento deben existir y estar activos', {
        sku_pendientes: unresolved.map((row) => row.sku),
      });
    }

    const [suppliers] = await conn.execute(
      `SELECT id, COALESCE(NULLIF(nombre_comercial, ''), nombre) AS nombre
         FROM terceros
        WHERE id = ? AND tipo = 'Supplier' AND activo = 1
          AND siigo_id IS NOT NULL AND siigo_id <> ''
        LIMIT 1 FOR UPDATE`,
      [input.supplierId]
    );
    if (!suppliers.length) throw httpError(404, 'Maquilador sincronizado y activo no encontrado');
    const supplier = suppliers[0];
    const finalProduct = await resolveProductReference(conn, input.product, { modes: [PRODUCT_MODES.OUTSOURCED] });
    if (finalProduct.modalidad_operativa !== PRODUCT_MODES.OUTSOURCED) {
      throw httpError(409, `${finalProduct.siigo_code} no es un producto de maquila tercerizada`);
    }

    const [bom] = await conn.execute(
      `SELECT b.insumo_id, b.cantidad_por_unidad, b.unidad,
              p.siigo_code AS sku, p.nombre
         FROM bom b
         JOIN productos p ON p.id = b.insumo_id AND p.activo = 1
        WHERE b.producto_final_id = ? AND b.etapa = 'ENVIO'
        ORDER BY b.id`,
      [finalProduct.id]
    );
    if (!bom.length) throw httpError(422, `No existe BOM de envio para ${finalProduct.siigo_code}`);

    const documentMaterials = new Map();
    for (const row of documentRows) {
      addMaterialQuantity(documentMaterials, row, row.cantidad, row.unidad);
    }
    const bomMaterials = new Map();
    for (const row of bom) {
      addMaterialQuantity(
        bomMaterials,
        row,
        Number(row.cantidad_por_unidad) * input.quantity,
        row.unidad
      );
    }
    validateDocumentMaterials(documentMaterials, bomMaterials);

    const warehouseId = await resolvePrimaryWarehouse(conn);
    const plan = [];
    for (const material of documentMaterials.values()) {
      const allocations = await allocateFefo(conn, {
        productId: material.productId,
        warehouseId,
        quantity: material.quantity,
      });
      plan.push({ material, allocations });
    }

    const temporary = `TMP-MQ-${crypto.randomBytes(8).toString('hex')}`;
    const documentNote = `Preparada desde documento ${draft.referencia_documento}`;
    const notes = input.notes ? `${documentNote}. ${input.notes}` : documentNote;
    const [created] = await conn.execute(
      `INSERT INTO ordenes_maquila
         (codigo, orden_compra_id, tercero_id, proveedor_nombre, producto_id,
          cantidad_objetivo, estado, notas, creado_por, creado_en, actualizado_en)
       VALUES (?, NULL, ?, ?, ?, ?, 'MATERIALES_RESERVADOS', ?, ?, NOW(), NOW())`,
      [temporary, supplier.id, supplier.nombre, finalProduct.id, input.quantity, notes, userId]
    );
    const orderCode = codeForId('MQ-3Q', created.insertId);
    await conn.execute(`UPDATE ordenes_maquila SET codigo = ? WHERE id = ?`, [orderCode, created.insertId]);
    const shipment = await insertShipment(conn, {
      orderId: created.insertId,
      type: 'INICIAL',
      reason: `Salida tomada del documento ${draft.referencia_documento}`,
      userId,
    });

    const picking = [];
    for (const item of plan) {
      const [material] = await conn.execute(
        `INSERT INTO maquila_materiales
           (orden_maquila_id, producto_id, cantidad_teorica, cantidad_reservada,
            unidad, creado_en, actualizado_en)
         VALUES (?, ?, ?, ?, ?, NOW(), NOW())`,
        [created.insertId, item.material.productId, item.material.quantity,
         item.material.quantity, item.material.unit]
      );
      for (const allocation of item.allocations) {
        const [reserved] = await conn.execute(
          `UPDATE stock SET reservada = reservada + ?, actualizado_en = NOW()
            WHERE id = ? AND (cantidad - reservada) >= ?`,
          [allocation.quantity, allocation.id, allocation.quantity]
        );
        if (reserved.affectedRows !== 1) throw httpError(409, 'El inventario cambio durante la reserva');
        const [lot] = await conn.execute(
          `INSERT INTO maquila_material_lotes
             (maquila_material_id, stock_id, bodega_origen_id, ubicacion_origen_id,
              lote, cantidad_reservada, es_adicional, estado, creado_en, actualizado_en)
           VALUES (?, ?, ?, ?, ?, ?, 0, 'RESERVADO', NOW(), NOW())`,
          [material.insertId, allocation.id, allocation.bodega_id,
           allocation.ubicacion_id, allocation.lote, allocation.quantity]
        );
        await conn.execute(
          `INSERT INTO maquila_envio_items
             (maquila_envio_id, maquila_material_lote_id, cantidad, creado_en)
           VALUES (?, ?, ?, NOW())`,
          [shipment.id, lot.insertId, allocation.quantity]
        );
        picking.push({
          sku: item.material.sku,
          producto: item.material.name,
          cantidad: allocation.quantity,
          unidad: item.material.unit,
          lote: allocation.lote,
          ubicacion: allocation.ubicacion,
          vence: allocation.fecha_venc,
        });
      }
    }

    const [linked] = await conn.execute(
      `UPDATE documentos_bodega_borrador
          SET estado = 'VINCULADO', maquila_envio_id = ?, revisado_por = ?,
              revisado_en = NOW(), actualizado_en = NOW()
        WHERE id = ? AND estado IN ('PENDIENTE_REVISION', 'REQUIERE_CORRECCION')
          AND maquila_envio_id IS NULL`,
      [shipment.id, userId, draft.id]
    );
    if (linked.affectedRows !== 1) throw httpError(409, 'El documento cambio mientras se preparaba la salida');
    await conn.execute(
      `INSERT INTO system_logs (modulo, nivel, mensaje, usuario_id, payload, created_at)
       VALUES ('outsourcing', 'INFO', ?, ?, ?, NOW())`,
      [`Documento 3Q ${draft.referencia_documento} vinculado a ${shipment.number}`, userId,
       JSON.stringify({ documento_id: draft.id, orden_maquila_id: created.insertId, maquila_envio_id: shipment.id })]
    );
    await conn.commit();
    return {
      document_id: draft.id,
      document_reference: draft.referencia_documento,
      order_id: created.insertId,
      order_code: orderCode,
      shipment_id: shipment.id,
      shipment_number: shipment.number,
      status: 'MATERIALES_RESERVADOS',
      product: finalProduct,
      quantity: input.quantity,
      purchase_order_pending: true,
      duplicate: false,
      picking,
    };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    await conn.end().catch(() => {});
  }
}

async function linkOutsourcingPurchaseOrder({ body, userId }) {
  const input = normalizePurchaseOrderLinkInput(body);
  const conn = await createConnection();
  try {
    await conn.beginTransaction();
    const [orders] = await conn.execute(
      `SELECT id, codigo, orden_compra_id, tercero_id, producto_id,
              cantidad_objetivo, estado
         FROM ordenes_maquila
        WHERE id = ? OR codigo = ? LIMIT 1 FOR UPDATE`,
      [Number(input.orderId) || 0, input.orderId]
    );
    if (!orders.length) throw httpError(404, 'Orden de maquila no encontrada');
    const order = orders[0];
    if (order.orden_compra_id) {
      if (Number(order.orden_compra_id) === input.purchaseOrderId) {
        await conn.commit();
        return { order_id: order.id, order_code: order.codigo, purchase_order_id: input.purchaseOrderId, duplicate: true };
      }
      throw httpError(409, `La orden ${order.codigo} ya tiene una OC vinculada`);
    }
    if (!['MATERIALES_RESERVADOS', 'EN_3Q_PENDIENTE_OC'].includes(order.estado)) {
      throw httpError(409, `La orden ${order.codigo} esta ${order.estado} y no admite vincular una OC`);
    }
    const [purchaseOrders] = await conn.execute(
      `SELECT oc.*,
              EXISTS(SELECT 1 FROM orden_compra_documentos d
                      WHERE d.orden_compra_id = oc.id AND d.activo = 1) AS tiene_pdf
         FROM ordenes_compra_proveedor oc
        WHERE oc.id = ? LIMIT 1 FOR UPDATE`,
      [input.purchaseOrderId]
    );
    if (!purchaseOrders.length) throw httpError(404, 'Orden de compra no encontrada');
    const purchaseOrder = purchaseOrders[0];
    if (['CANCELADA', 'CERRADA'].includes(purchaseOrder.estado)) {
      throw httpError(409, `La orden de compra esta ${purchaseOrder.estado}`);
    }
    if (!purchaseOrder.tiene_pdf) throw httpError(409, 'La orden de compra no tiene PDF de soporte');
    if (Number(purchaseOrder.tercero_id) !== Number(order.tercero_id)) {
      throw httpError(409, 'La OC pertenece a un proveedor diferente del maquilador de la remision');
    }
    const [items] = await conn.execute(
      `SELECT COALESCE(SUM(cantidad_ordenada), 0) AS cantidad
         FROM orden_compra_proveedor_items
        WHERE orden_compra_id = ? AND producto_id = ?`,
      [purchaseOrder.id, order.producto_id]
    );
    const orderedQuantity = Number(items[0]?.cantidad || 0);
    if (orderedQuantity + 0.0001 < Number(order.cantidad_objetivo)) {
      throw httpError(409, 'La OC no cubre el producto y cantidad esperados de la remision', {
        cantidad_oc: orderedQuantity,
        cantidad_maquila: Number(order.cantidad_objetivo),
      });
    }
    const [conflicts] = await conn.execute(
      `SELECT codigo FROM ordenes_maquila
        WHERE orden_compra_id = ? AND producto_id = ? AND estado <> 'CANCELADA'
        LIMIT 1 FOR UPDATE`,
      [purchaseOrder.id, order.producto_id]
    );
    if (conflicts.length) throw httpError(409, `La OC ya esta vinculada a ${conflicts[0].codigo}`);

    const nextState = order.estado === 'EN_3Q_PENDIENTE_OC' ? 'EN_3Q' : order.estado;
    await conn.execute(
      `UPDATE ordenes_maquila
          SET orden_compra_id = ?, proveedor_nombre = ?, estado = ?,
              oc_vinculada_por = ?, oc_vinculada_en = NOW(), actualizado_en = NOW()
        WHERE id = ? AND orden_compra_id IS NULL`,
      [purchaseOrder.id, purchaseOrder.proveedor_nombre || '3Q', nextState, userId, order.id]
    );
    await conn.commit();
    return {
      order_id: order.id,
      order_code: order.codigo,
      purchase_order_id: purchaseOrder.id,
      purchase_order_number: purchaseOrder.numero,
      state: nextState,
      duplicate: false,
    };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    await conn.end().catch(() => {});
  }
}

async function prepareAdditionalShipment({ body, userId }) {
  const input = normalizeAdditionalShipmentInput(body);
  const conn = await createConnection();
  try {
    await conn.beginTransaction();
    const [orders] = await conn.execute(
      `SELECT * FROM ordenes_maquila WHERE id = ? OR codigo = ? LIMIT 1 FOR UPDATE`,
      [Number(input.orderId) || 0, input.orderId]
    );
    if (!orders.length) throw httpError(404, 'Orden de maquila no encontrada');
    const order = orders[0];
    if (!['EN_3Q', 'RECIBIDA_PARCIAL'].includes(order.estado)) {
      throw httpError(409, `La orden esta ${order.estado} y no admite material adicional`);
    }
    const product = await resolveProductReference(conn, input.product);
    const [replays] = await conn.execute(
      `SELECT id, numero, estado, orden_maquila_id
         FROM maquila_envios WHERE clave_idempotencia = ? LIMIT 1`,
      [input.idempotencyKey]
    );
    if (replays.length) {
      if (Number(replays[0].orden_maquila_id) !== Number(order.id)) {
        throw httpError(409, 'La clave de idempotencia ya fue utilizada');
      }
      await conn.commit();
      return {
        order_code: order.codigo,
        shipment_id: replays[0].id,
        shipment_number: replays[0].numero,
        state: replays[0].estado,
        already_prepared: true,
      };
    }
    const [materials] = await conn.execute(
      `SELECT * FROM maquila_materiales
        WHERE orden_maquila_id = ? AND producto_id = ? LIMIT 1 FOR UPDATE`,
      [order.id, product.id]
    );
    if (!materials.length) throw httpError(409, 'El material no pertenece al BOM de envio de la orden');
    const warehouseId = await resolvePrimaryWarehouse(conn);
    const allocations = await allocateFefo(conn, { productId: product.id, warehouseId, quantity: input.quantity });
    const shipment = await insertShipment(conn, {
      orderId: order.id,
      type: 'ADICIONAL',
      reason: input.reason,
      userId,
      idempotencyKey: input.idempotencyKey,
    });
    for (const allocation of allocations) {
      const [reserved] = await conn.execute(
        `UPDATE stock SET reservada = reservada + ?, actualizado_en = NOW()
          WHERE id = ? AND (cantidad - reservada) >= ?`,
        [allocation.quantity, allocation.id, allocation.quantity]
      );
      if (reserved.affectedRows !== 1) throw httpError(409, 'El inventario cambio durante la reserva');
      const [lot] = await conn.execute(
        `INSERT INTO maquila_material_lotes
           (maquila_material_id, stock_id, bodega_origen_id, ubicacion_origen_id,
            lote, cantidad_reservada, es_adicional, estado, creado_en, actualizado_en)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'RESERVADO', NOW(), NOW())`,
        [materials[0].id, allocation.id, allocation.bodega_id,
         allocation.ubicacion_id, allocation.lote, allocation.quantity]
      );
      await conn.execute(
        `INSERT INTO maquila_envio_items
           (maquila_envio_id, maquila_material_lote_id, cantidad, creado_en)
         VALUES (?, ?, ?, NOW())`,
        [shipment.id, lot.insertId, allocation.quantity]
      );
    }
    await conn.execute(
      `UPDATE maquila_materiales
          SET cantidad_reservada = cantidad_reservada + ?, actualizado_en = NOW()
        WHERE id = ?`,
      [input.quantity, materials[0].id]
    );
    await conn.commit();
    return {
      order_code: order.codigo,
      shipment_id: shipment.id,
      shipment_number: shipment.number,
      sku: product.siigo_code,
      quantity: input.quantity,
      reason: input.reason,
      picking: allocations.map(item => ({
        sku: product.siigo_code,
        cantidad: item.quantity,
        lote: item.lote,
        ubicacion: item.ubicacion,
      })),
    };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    await conn.end().catch(() => {});
  }
}

async function cancelOutsourcingShipment({ shipmentId, userId }) {
  const shipmentReference = String(shipmentId || '').trim();
  if (!shipmentReference) throw httpError(400, 'envio_id es obligatorio');
  const conn = await createConnection();
  try {
    await conn.beginTransaction();
    const [shipments] = await conn.execute(
      `SELECT me.*, om.codigo AS orden_codigo
         FROM maquila_envios me
         JOIN ordenes_maquila om ON om.id = me.orden_maquila_id
        WHERE me.id = ? OR me.numero = ? LIMIT 1 FOR UPDATE`,
      [Number(shipmentReference) || 0, shipmentReference]
    );
    if (!shipments.length) throw httpError(404, 'Remision 3Q no encontrada');
    const shipment = shipments[0];
    if (shipment.estado === 'CANCELADO') {
      await conn.commit();
      return { shipment_number: shipment.numero, already_cancelled: true };
    }
    if (shipment.estado !== 'BORRADOR') throw httpError(409, 'Una remision confirmada no se puede cancelar');
    const [items] = await conn.execute(
      `SELECT mei.cantidad, mml.id AS material_lote_id, mml.stock_id,
              mml.maquila_material_id
         FROM maquila_envio_items mei
         JOIN maquila_material_lotes mml ON mml.id = mei.maquila_material_lote_id
        WHERE mei.maquila_envio_id = ? FOR UPDATE`,
      [shipment.id]
    );
    for (const item of items) {
      const quantity = Number(item.cantidad);
      const [released] = await conn.execute(
        `UPDATE stock SET reservada = reservada - ?, actualizado_en = NOW()
          WHERE id = ? AND reservada >= ?`,
        [quantity, item.stock_id, quantity]
      );
      if (released.affectedRows !== 1) throw httpError(409, 'No fue posible liberar una reserva de la remision');
      await conn.execute(
        `UPDATE maquila_material_lotes SET estado = 'CANCELADO', actualizado_en = NOW() WHERE id = ?`,
        [item.material_lote_id]
      );
      const [materialReleased] = await conn.execute(
        `UPDATE maquila_materiales
            SET cantidad_reservada = cantidad_reservada - ?, actualizado_en = NOW()
          WHERE id = ? AND cantidad_reservada >= ?`,
        [quantity, item.maquila_material_id, quantity]
      );
      if (materialReleased.affectedRows !== 1) throw httpError(409, 'La reserva agregada de material es inconsistente');
    }
    await conn.execute(
      `UPDATE maquila_envios SET estado = 'CANCELADO', cancelado_por = ?, cancelado_en = NOW() WHERE id = ?`,
      [userId, shipment.id]
    );
    if (shipment.tipo === 'INICIAL') {
      await conn.execute(
        `UPDATE ordenes_maquila SET estado = 'CANCELADA', actualizado_en = NOW() WHERE id = ?`,
        [shipment.orden_maquila_id]
      );
      await conn.execute(
        `UPDATE documentos_bodega_borrador
            SET maquila_envio_id = NULL, estado = 'PENDIENTE_REVISION', actualizado_en = NOW()
          WHERE maquila_envio_id = ? AND tipo_documento = 'SALIDA_BODEGA_3Q'`,
        [shipment.id]
      );
    }
    await conn.commit();
    return { shipment_number: shipment.numero, order_code: shipment.orden_codigo, state: 'CANCELADO' };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    await conn.end().catch(() => {});
  }
}

async function confirmOutsourcingShipment({ shipmentId, userId, packaging, packagingReviewRevision }) {
  const shipmentReference = String(shipmentId || '').trim();
  if (!shipmentReference) throw httpError(400, 'envio_id es obligatorio');
  const conn = await createConnection();
  try {
    await conn.beginTransaction();
    const [shipments] = await conn.execute(
      `SELECT me.*, om.codigo AS orden_codigo, om.estado AS orden_estado,
              om.orden_compra_id
         FROM maquila_envios me
         JOIN ordenes_maquila om ON om.id = me.orden_maquila_id
        WHERE me.id = ? OR me.numero = ? LIMIT 1 FOR UPDATE`,
      [Number(shipmentReference) || 0, shipmentReference]
    );
    if (!shipments.length) throw httpError(404, 'Remision 3Q no encontrada');
    const shipment = shipments[0];
    if (shipment.estado === 'CONFIRMADO') {
      await conn.commit();
      return {
        shipment_number: shipment.numero,
        order_id: shipment.orden_maquila_id,
        order_code: shipment.orden_codigo,
        already_confirmed: true,
      };
    }
    if (shipment.estado !== 'BORRADOR') throw httpError(409, `La remision esta ${shipment.estado}`);
    const confirmedPackaging = await resolveConfirmationPackaging(conn, {
      type: 'MAQUILA_3Q', referenceId: shipment.id, packaging, packagingReviewRevision,
    });
    if (['COMPLETADA', 'CANCELADA'].includes(shipment.orden_estado)) {
      throw httpError(409, `La orden esta ${shipment.orden_estado}`);
    }
    const [items] = await conn.execute(
      `SELECT mei.cantidad, mml.id AS material_lote_id, mml.stock_id,
              mml.bodega_origen_id, mml.ubicacion_origen_id, mml.lote,
              mml.maquila_material_id, mml.es_adicional,
              mm.producto_id, p.siigo_code AS sku, p.nombre,
              u.codigo AS ubicacion
         FROM maquila_envio_items mei
         JOIN maquila_material_lotes mml ON mml.id = mei.maquila_material_lote_id
         JOIN maquila_materiales mm ON mm.id = mml.maquila_material_id
         JOIN productos p ON p.id = mm.producto_id
         JOIN ubicaciones u ON u.id = mml.ubicacion_origen_id
        WHERE mei.maquila_envio_id = ?
        ORDER BY mei.id FOR UPDATE`,
      [shipment.id]
    );
    if (!items.length) throw httpError(409, 'La remision no tiene materiales');
    const dispatched = [];
    for (const item of items) {
      const quantity = Number(item.cantidad);
      const [stockUpdate] = await conn.execute(
        `UPDATE stock
            SET cantidad = cantidad - ?, reservada = reservada - ?, actualizado_en = NOW()
          WHERE id = ? AND cantidad >= ? AND reservada >= ?`,
        [quantity, quantity, item.stock_id, quantity, quantity]
      );
      if (stockUpdate.affectedRows !== 1) throw httpError(409, `La reserva del lote ${item.lote} ya no esta disponible`);
      const [lotUpdate] = await conn.execute(
        `UPDATE lots SET qty_current = qty_current - ?, updated_at = NOW()
          WHERE lpn = ? AND product_id = ? AND qty_current >= ?`,
        [quantity, item.lote, item.producto_id, quantity]
      );
      if (lotUpdate.affectedRows !== 1) throw httpError(409, `Saldo insuficiente en lote ${item.lote}`);
      await conn.execute(
        `UPDATE lots SET status = IF(qty_current <= 0, 'AGOTADO', 'DISPONIBLE')
          WHERE lpn = ? AND product_id = ?`,
        [item.lote, item.producto_id]
      );
      await conn.execute(
        `UPDATE maquila_material_lotes
            SET cantidad_enviada = cantidad_enviada + ?, estado = 'ENVIADO', actualizado_en = NOW()
          WHERE id = ?`,
        [quantity, item.material_lote_id]
      );
      await conn.execute(
        `UPDATE maquila_materiales
            SET cantidad_reservada = cantidad_reservada - ?,
                cantidad_enviada = cantidad_enviada + ?, actualizado_en = NOW()
          WHERE id = ?`,
        [quantity, quantity, item.maquila_material_id]
      );
      await conn.execute(
        `INSERT INTO movimientos
           (tipo, producto_id, bodega_orig, ubicacion_orig, lote, cantidad,
            referencia_id, referencia_tipo, usuario_id, siigo_sync)
         VALUES ('salida', ?, ?, ?, ?, ?, ?, 'maquila_envio_3q', ?, 0)`,
        [item.producto_id, item.bodega_origen_id, item.ubicacion_origen_id,
         item.lote, quantity, shipment.id, userId]
      );
      const [lotRows] = await conn.execute(
        `SELECT id, qty_current FROM lots WHERE lpn = ? AND product_id = ? LIMIT 1`,
        [item.lote, item.producto_id]
      );
      await conn.execute(
        `INSERT INTO kardex
           (id, tx_id, lot_id, product_id, user_id, action, qty, balance_after,
            reference, notes, approved_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'ENVIO_MAQUILA_3Q', ?, ?, ?, ?, ?, NOW())`,
        [crypto.randomUUID(), crypto.randomUUID(), lotRows[0]?.id || null, item.producto_id,
         userId, -quantity, Number(lotRows[0]?.qty_current || 0),
         `maquila:${shipment.orden_codigo}`,
         `Remision ${shipment.numero}; custodia externa 3Q; origen ${item.ubicacion}`,
         userId]
      );
      dispatched.push({ sku: item.sku, cantidad: quantity, lote: item.lote, ubicacion_origen: item.ubicacion, adicional: Boolean(item.es_adicional) });
    }
    const packagingConsumed = confirmedPackaging
      ? await require('./dispatch-packaging').consumeDispatchPackaging(conn,
        { type: 'MAQUILA_3Q', referenceId: shipment.id, userId, packaging: confirmedPackaging }) : [];
    await conn.execute(
      `UPDATE maquila_envios
          SET estado = 'CONFIRMADO', confirmado_por = ?, confirmado_en = NOW()
        WHERE id = ?`,
      [userId, shipment.id]
    );
    await conn.execute(
      `UPDATE ordenes_maquila
          SET estado = CASE
                WHEN estado = 'MATERIALES_RESERVADOS' AND orden_compra_id IS NULL
                  THEN 'EN_3Q_PENDIENTE_OC'
                WHEN estado = 'MATERIALES_RESERVADOS' THEN 'EN_3Q'
                ELSE estado
              END,
              enviado_por = COALESCE(enviado_por, ?), enviado_en = COALESCE(enviado_en, NOW()),
              actualizado_en = NOW()
        WHERE id = ?`,
      [userId, shipment.orden_maquila_id]
    );
    await conn.commit();
    return {
      shipment_number: shipment.numero,
      order_id: shipment.orden_maquila_id,
      order_code: shipment.orden_codigo,
      state: 'CONFIRMADO',
      order_state: shipment.orden_compra_id ? 'EN_3Q' : 'EN_3Q_PENDIENTE_OC',
      external_custody: '3Q',
      dispatched,
      embalaje: packagingConsumed,
    };
  } catch (error) {
    await conn.rollback().catch(() => {});
    throw error;
  } finally {
    await conn.end().catch(() => {});
  }
}

async function reconcileOutsourcingReception(conn, { outsourcingOrderId, userId }) {
  if (!outsourcingOrderId) return null;
  const [orders] = await conn.execute(
    `SELECT * FROM ordenes_maquila WHERE id = ? LIMIT 1 FOR UPDATE`,
    [outsourcingOrderId]
  );
  if (!orders.length) throw httpError(404, 'Orden de maquila no encontrada');
  const order = orders[0];
  if (!['EN_3Q', 'RECIBIDA_PARCIAL', 'COMPLETADA'].includes(order.estado)) {
    throw httpError(409, `La orden de maquila esta ${order.estado} y no puede recibir producto`);
  }
  const [totals] = await conn.execute(
    `SELECT
       COALESCE(SUM(CASE WHEN rd.condicion = 'DISPONIBLE' THEN rd.cantidad ELSE 0 END), 0) AS disponible,
       COALESCE(SUM(CASE WHEN rd.condicion = 'CUARENTENA' THEN rd.cantidad ELSE 0 END), 0) AS cuarentena,
       COALESCE(SUM(CASE WHEN rd.condicion IN ('RECHAZADO','PENDIENTE_DISPOSICION') THEN rd.cantidad ELSE 0 END), 0) AS rechazado
       FROM maquila_recepciones mr
       JOIN recepciones r ON r.id = mr.recepcion_id
       JOIN recepcion_items ri ON ri.recepcion_id = r.id AND ri.producto_id = ?
       JOIN recepcion_distribuciones rd ON rd.recepcion_id = r.id AND rd.recepcion_item_id = ri.id
      WHERE mr.orden_maquila_id = ? AND r.estado <> 'anulada'`,
    [order.producto_id, order.id]
  );
  const available = roundQty(totals[0]?.disponible || 0);
  const state = outsourcingStateForReceipt(available, order.cantidad_objetivo);
  if (state === 'COMPLETADA') {
    const [pendingShipments] = await conn.execute(
      `SELECT COUNT(*) AS cantidad FROM maquila_envios
        WHERE orden_maquila_id = ? AND estado = 'BORRADOR'`,
      [order.id]
    );
    if (Number(pendingShipments[0]?.cantidad || 0) > 0) {
      throw httpError(409, `La orden ${order.codigo} tiene remisiones pendientes de confirmar o cancelar`);
    }
  }
  await conn.execute(
    `UPDATE ordenes_maquila
        SET cantidad_recibida = ?, estado = ?,
            completado_por = IF(? = 'COMPLETADA', COALESCE(completado_por, ?), completado_por),
            completado_en = IF(? = 'COMPLETADA', COALESCE(completado_en, NOW()), completado_en),
            actualizado_en = NOW()
      WHERE id = ?`,
    [available, state, state, userId, state, order.id]
  );
  if (state === 'COMPLETADA' && order.estado !== 'COMPLETADA') {
    await conn.execute(
      `UPDATE maquila_materiales mm
       JOIN (
         SELECT maquila_material_id,
                SUM(CASE WHEN es_adicional = 0 THEN cantidad_enviada ELSE 0 END) AS inicial,
                SUM(CASE WHEN es_adicional = 1 THEN cantidad_enviada ELSE 0 END) AS adicional
           FROM maquila_material_lotes
          GROUP BY maquila_material_id
       ) sent ON sent.maquila_material_id = mm.id
          SET mm.cantidad_conciliada = sent.inicial,
              mm.cantidad_merma = sent.adicional,
              mm.actualizado_en = NOW()
        WHERE mm.orden_maquila_id = ?`,
      [order.id]
    );
  }
  return {
    order_id: order.id,
    order_code: order.codigo,
    state,
    target: Number(order.cantidad_objetivo),
    available,
    quarantine: roundQty(totals[0]?.cuarentena || 0),
    rejected: roundQty(totals[0]?.rechazado || 0),
  };
}

async function prepareOutsourcingReception(conn, { orderId, quantity, userId }) {
  const reference = String(orderId || '').trim();
  if (!reference) throw httpError(400, 'orden_maquila_id es obligatorio');
  const [orders] = await conn.execute(
    `SELECT om.id, om.codigo, om.orden_compra_id, om.tercero_id,
            om.proveedor_nombre, om.producto_id, om.cantidad_objetivo,
            om.cantidad_recibida, om.estado, oc.numero AS orden_compra_numero,
            p.siigo_code AS sku, p.nombre AS producto, p.requiere_lote,
            p.unit_label AS unidad
       FROM ordenes_maquila om
       LEFT JOIN ordenes_compra_proveedor oc ON oc.id = om.orden_compra_id
       JOIN productos p ON p.id = om.producto_id
      WHERE om.id = ? OR om.codigo = ? LIMIT 1 FOR UPDATE`,
    [Number(reference) || 0, reference]
  );
    if (!orders.length) throw httpError(404, 'Orden de maquila no encontrada');
    const order = orders[0];
    const [lotRules] = await conn.execute(
      `SELECT sigla, dias_retroceso FROM recepcion_lote_reglas
        WHERE producto_id = ? AND tercero_id = ? AND activa = 1 LIMIT 1`,
      [order.producto_id, order.tercero_id || 0]
    );
    const internalLotHint = (receptionId, createdAt) => lotRules.length
      ? require('./reception-auto-lot').generatedReceptionLot({ receptionId, itemNumber: 1,
        receivedOn: createdAt, ...lotRules[0] }) : null;
    if (!order.orden_compra_id) {
      throw httpError(409, `Vincula una orden de compra a ${order.codigo} antes de recibir producto terminado`);
    }
  if (!['EN_3Q', 'RECIBIDA_PARCIAL'].includes(order.estado)) {
    throw httpError(409, `La orden ${order.codigo} esta ${order.estado} y no puede recibir producto`);
  }

  const preparationKey = `MAQUILA_3Q:${order.id}`;
  const [preparedRows] = await conn.execute(
    `SELECT r.id, r.numero, r.estado, r.bodega_id, r.creado_en, ri.id AS item_id, ri.cantidad_esp
       FROM recepciones r
       JOIN recepcion_items ri ON ri.recepcion_id = r.id AND ri.producto_id = ?
      WHERE r.preparacion_clave = ? AND r.estado IN ('borrador','en_proceso')
      LIMIT 1`,
    [order.producto_id, preparationKey]
  );
  if (preparedRows.length) {
    const existingItems = await addPreferredLocations(conn, [{
      item_id: preparedRows[0].item_id,
      producto_id: order.producto_id,
      sku: order.sku,
      producto: order.producto,
      modalidad_operativa: PRODUCT_MODES.OUTSOURCED,
      requiere_lote: Boolean(order.requiere_lote),
      cantidad_pendiente: Number(preparedRows[0].cantidad_esp),
      unidad: order.unidad || 'und',
      orden_maquila_id: order.id,
      orden_maquila_codigo: order.codigo,
      lote_interno_sugerido: internalLotHint(preparedRows[0].id, preparedRows[0].creado_en),
    }]);
    return {
      id: preparedRows[0].id,
      numero: preparedRows[0].numero,
      orden_compra_id: order.orden_compra_id,
      orden_compra_numero: order.orden_compra_numero,
      orden_maquila_id: order.id,
      orden_maquila_codigo: order.codigo,
      proveedor_nombre: order.proveedor_nombre,
      bodega_id: preparedRows[0].bodega_id,
      estado: preparedRows[0].estado,
      items: existingItems,
      duplicate: true,
    };
  }

  const remaining = roundQty(Number(order.cantidad_objetivo) - Number(order.cantidad_recibida));
  if (remaining <= 0) throw httpError(409, `La orden ${order.codigo} no tiene cantidades pendientes`);
  const deliveryQuantity = quantity == null || quantity === '' ? remaining : roundQty(Number(quantity));
  if (!Number.isFinite(deliveryQuantity) || deliveryQuantity <= 0) {
    throw httpError(400, 'La cantidad de esta entrega debe ser positiva');
  }
  if (deliveryQuantity > remaining + 0.0001) {
    throw httpError(409, 'La cantidad de esta entrega supera el saldo pendiente de la orden 3Q', {
      saldo_pendiente: remaining,
      cantidad_entrega: deliveryQuantity,
    });
  }

  const warehouseId = await resolvePrimaryWarehouse(conn);
  const [sequenceRows] = await conn.execute(
    `SELECT COUNT(*) AS cantidad FROM recepciones
      WHERE orden_compra_id = ? AND numero LIKE ?`,
    [order.orden_compra_id, `REC-3Q-${order.id}-%`]
  );
  const sequence = Number(sequenceRows[0]?.cantidad || 0) + 1;
  const number = `REC-3Q-${order.id}-${String(sequence).padStart(3, '0')}`;
  const [created] = await conn.execute(
    `INSERT INTO recepciones
       (numero, orden_compra_id, tercero_id, proveedor_nombre, bodega_id, estado,
        usuario_id, observaciones, preparacion_clave, creado_en)
     VALUES (?, ?, ?, ?, ?, 'borrador', ?, ?, ?, NOW())`,
    [number, order.orden_compra_id, order.tercero_id, order.proveedor_nombre,
     warehouseId, userId,
     `Recepcion fisica preparada desde orden 3Q ${order.codigo}`,
     preparationKey]
  );
  const [createdItem] = await conn.execute(
    `INSERT INTO recepcion_items
       (recepcion_id, producto_id, cantidad_esp, cantidad_rec)
     VALUES (?, ?, ?, 0)`,
    [created.insertId, order.producto_id, deliveryQuantity]
  );
  const [createdRows] = await conn.execute(
    'SELECT creado_en FROM recepciones WHERE id = ? LIMIT 1', [created.insertId]
  );
  if (!createdRows.length) throw httpError(409, 'No se pudo verificar la fecha de la recepción');
  const items = await addPreferredLocations(conn, [{
    item_id: createdItem.insertId,
    producto_id: order.producto_id,
    sku: order.sku,
    producto: order.producto,
    modalidad_operativa: PRODUCT_MODES.OUTSOURCED,
    requiere_lote: Boolean(order.requiere_lote),
    cantidad_ordenada: Number(order.cantidad_objetivo),
    cantidad_aceptada: Number(order.cantidad_recibida),
    cantidad_pendiente: deliveryQuantity,
    saldo_orden_maquila: remaining,
    unidad: order.unidad || 'und',
    orden_maquila_id: order.id,
    orden_maquila_codigo: order.codigo,
    lote_interno_sugerido: internalLotHint(created.insertId, createdRows[0].creado_en),
  }]);
  return {
    id: created.insertId,
    numero: number,
    orden_compra_id: order.orden_compra_id,
    orden_compra_numero: order.orden_compra_numero,
    orden_maquila_id: order.id,
    orden_maquila_codigo: order.codigo,
    proveedor_nombre: order.proveedor_nombre,
    bodega_id: warehouseId,
    estado: 'borrador',
    cantidad_entrega: deliveryQuantity,
    saldo_orden_maquila: remaining,
    items,
    duplicate: false,
  };
}

module.exports = {
  createOutsourcingOrder,
  createOutsourcingOrderFromDocument,
  linkOutsourcingPurchaseOrder,
  prepareAdditionalShipment,
  confirmOutsourcingShipment,
  cancelOutsourcingShipment,
  prepareOutsourcingReception,
  reconcileOutsourcingReception,
};
