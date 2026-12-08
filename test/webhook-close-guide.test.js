const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const dbPath = path.resolve(__dirname, '../api/_lib/db.js');
const writes = [];
let closeDraft = null;
let closeDraftUserId = 7;
let latestStartedNotice = null;
let latestReleasedNotice = null;
let lastWorkflowAction = null;
let olderWorkflowAction = null;
let draftIsActive = true;
let replacementDraftOnContextRead = null;
let closeLotOptions = null;
let closeMaterial = null;
let inactiveCloseLocation = null;
let pickReview = null;
let pickAllocations = null;
let dispatchPackagingDraft = null;
const user = { id: 7, nombre: 'Operario QA', telefono: '573150000059', activo: 1,
  rol_nombre: 'admin', email: 'qa@wms.co' };

require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { createConnection: async () => {
    let closed = false;
    return {
      async execute(sql, params = []) {
        if (closed) throw new Error('DB connection already closed');
        writes.push({ sql: String(sql), params });
        if (/SELECT GET_LOCK\(/u.test(sql)) return [[{ acquired: 1 }]];
        if (/FROM usuarios u\s+LEFT JOIN roles r/u.test(sql)) return [[user]];
        if (/FROM bodegas WHERE activa = 1/u.test(sql)) return [[{ id: 1 }]];
        if (/FROM produccion_cierre_borradores/u.test(sql)) return [closeDraft && draftIsActive && closeDraftUserId === params[0]
          ? [{ payload_json: closeDraft }] : []];
        if (dispatchPackagingDraft && /FROM despacho_embalaje_borradores/u.test(sql)) return [[{
          tipo: 'SIIGO', referencia_id: 74, payload_json: JSON.stringify(dispatchPackagingDraft),
        }]];
        if (dispatchPackagingDraft && /SELECT id, estado FROM despachos/u.test(sql)) {
          assert.deepEqual(params, [74]);
          return [[{ id: 74, estado: 'picking' }]];
        }
        if (dispatchPackagingDraft && /FROM despacho_items di/u.test(sql)) return [[{
          sku: 'PRODUCTO-QA', producto: 'Producto demo', cantidad: '2.0000', unidad: 'und', lote: 'QA-PT', ubicacion: 'B13',
        }]];
        if (dispatchPackagingDraft && /INSERT INTO despacho_embalaje_borradores/u.test(sql)) {
          dispatchPackagingDraft = JSON.parse(params[3]);
          return [{ affectedRows: 1 }];
        }
        if (/FROM produccion_alistamiento_revisiones/u.test(sql)) return [pickReview && pickReview.userId === params[0]
          ? [{ order_id: pickReview.orderId, huella: pickReview.hash,
            choice_json: pickReview.choice }] : []];
        if (/SELECT action FROM webhook_logs/u.test(sql)) {
          const extended = /INTERVAL 8 HOUR/u.test(sql);
          const action = lastWorkflowAction || (extended ? olderWorkflowAction : null);
          if (extended && replacementDraftOnContextRead) closeDraft = replacementDraftOnContextRead;
          return [action ? [{ action }] : []];
        }
        if (pickAllocations && /FROM ordenes_produccion WHERE id = \?/u.test(sql)) return [[{
          id: params[0], estado: 'APROBADA', fase: 'F0',
        }]];
        if (pickAllocations && /FROM ordenes_produccion op JOIN productos p/u.test(sql)
          && /op\.fase/u.test(sql)) return [[{ id: params[0], codigo_orden: `OP-20260930-${String(params[0]).padStart(6, '0')}`,
            estado: 'APROBADA', fase: 'F0', producto_sku: '00102-PTASH60',
            producto_nombre: 'ASHWAGANDHA X 60' }]];
        if (pickAllocations && /FROM produccion_material_lotes pml/u.test(sql)) return [pickAllocations.map(row => ({ ...row }))];
        if (pickAllocations && /FROM stock s/u.test(sql) && /JOIN lots l ON l\.lpn/u.test(sql)) {
          const stocks = [{ id: 12, lote: 'R5-260923-TRP', ubicacion_id: 2,
            ubicacion: 'A10', cantidad: 10, reservada: 0, status: 'DISPONIBLE', vence: null },
          { id: 13, lote: 'R7-260927-TRP', ubicacion_id: 2, ubicacion: 'A10',
            cantidad: 10, reservada: 0, status: 'DISPONIBLE', vence: '2027-12-31' },
          { id: 14, lote: 'R8-260928-TRP', ubicacion_id: 1, ubicacion: 'A11',
            cantidad: 10, reservada: 0, status: 'DISPONIBLE', vence: '2028-06-30' }];
          return [/UPPER\(s\.lote\)/u.test(sql)
            ? stocks.filter(stock => stock.lote === params[2]
              && (!params[5] || stock.id === Number(params[5])))
            : stocks.filter(stock => !params[2] || stock.ubicacion === params[2])];
        }
        if (closeLotOptions && /FROM stock s JOIN lots l ON BINARY/u.test(sql)) {
          return [closeLotOptions.filter(option => !params[3] || option.ubicacion === params[3])];
        }
        if (/FROM lots/u.test(sql) && /UPPER\(lpn\)/u.test(sql)) return [params[0] === '123456'
          ? [] : [{ id: 1, lpn: String(params[0]).toUpperCase(), qty_current: 100,
            status: 'DISPONIBLE', bodega_id: 1 }]];
        if (/FROM stock s JOIN ubicaciones u/u.test(sql)) return [[{
          id: 1, ubicacion_id: 8, cantidad: 100, reservada: 0, ubicacion: closeMaterial?.stockLocation || 'A8',
        }]];
        if (/FROM notificaciones_salida/u.test(sql)) return [/production_released/u.test(sql)
          ? (latestReleasedNotice ? [{ evento: `production_released:${latestReleasedNotice}` }] : [])
          : (latestStartedNotice ? [{ evento: `production_started:${latestStartedNotice}` }] : [])];
        if (/FROM ordenes_produccion op JOIN productos p/u.test(sql)) return [[{
          id: params[0], codigo_orden: `OP-20260924-${String(params[0]).padStart(6, '0')}`,
          estado: 'EN_PROCESO',
          cantidad_planeada: params[0] === 113 && closeMaterial ? '20.000'
            : params[0] === 103 ? '10.000' : params[0] === 101 ? '3.000' : '2.000', producto_id: 74,
          sku: '00102-PTASH60', producto: 'ASHWAGANDHA X 60',
        }]];
        if (/FROM ordenes_produccion op\s+LEFT JOIN usuarios/u.test(sql)) return [[{
          id: params[0], codigo_orden: 'OP-20260924-000101', estado: 'EN_PROCESO',
        }]];
        if (/FROM ubicaciones u JOIN bodegas b/u.test(sql)) {
          const code = String(params[0]).toUpperCase();
          return [code === inactiveCloseLocation ? [] : [{ codigo: code }]];
        }
        if (/FROM produccion_materiales pm JOIN productos/u.test(sql)) return [closeMaterial ? [closeMaterial] : [{
          producto_id: 6, unidad: 'und', sku: '00001-TPBI', nombre: 'TAPA TARRO CUADRADO BLANCO',
        }]];
        if (pickAllocations && /FROM producto_aliases pa/u.test(sql) && params[0] === 'gomas') {
          const row = pickAllocations.find(item => item.sku === 'GOMAS-QA');
          if (row) return [[{ id: row.producto_id, siigo_code: row.sku, nombre: row.producto,
            unit_label: row.unidad, alias: 'gomas' }]];
        }
        if (pickAllocations && /FROM producto_aliases pa/u.test(sql)
          && params[0] === 'tarros') return [[{
            id: 6, siigo_code: '00006-TRP', nombre: 'TARRO CUADRADO x 60',
            unit_label: 'und', alias: 'tarros',
          }]];
        if (pickAllocations && /FROM producto_aliases pa/u.test(sql) && params[0] === 'tapas'
          && pickAllocations.some(row => row.producto_id === 1)) return [[{
          id: 1, siigo_code: '00001-TPBI', nombre: 'TAPA TARRO CUADRADO BLANCO', unit_label: 'und', alias: 'tapas',
        }]];
        if (closeMaterial && /FROM producto_aliases pa/u.test(sql)) return [[{
          id: closeMaterial.producto_id, siigo_code: closeMaterial.sku, nombre: closeMaterial.nombre,
          unit_label: closeMaterial.unidad, alias: 'tapas',
        }]];
        if (/FROM producto_aliases pa/u.test(sql)) return [[{
          id: 6, siigo_code: '00001-TPBI', nombre: 'TAPA TARRO CUADRADO BLANCO',
          unit_label: 'und', alias: 'tapa',
        }]];
        if (pickAllocations && /FROM productos p/u.test(sql)
          && /LEFT JOIN producto_aliases pa/u.test(sql)) return [[{
            id: 6, siigo_code: '00006-TRP', nombre: 'TARRO CUADRADO x 60',
          }]];
        if (pickAllocations && /UPDATE produccion_material_lotes/u.test(sql)) {
          pickAllocations[0].stock_id = params[0];
          pickAllocations[0].lote = params[1];
          pickAllocations[0].ubicacion_id = params[2];
          pickAllocations[0].cantidad_reservada = params[3];
          pickAllocations[0].ubicacion = Number(params[2]) === 1 ? 'A11' : 'A10';
          return [{ affectedRows: 1 }];
        }
        if (/INSERT INTO produccion_alistamiento_revisiones/u.test(sql)) {
          pickReview = { userId: params[0], orderId: params[1], hash: params[2], choice: params[3] };
          return [{ affectedRows: 1 }];
        }
        if (/INSERT INTO produccion_cierre_borradores/u.test(sql)) {
          [closeDraftUserId, , closeDraft] = params;
        }
        if (/^\s*INSERT/u.test(sql)) return [{ insertId: 101, affectedRows: 1 }];
        if (/^\s*UPDATE/u.test(sql)) return [{ affectedRows: 1 }];
        return [[]];
      },
      async query(sql, params) { return this.execute(sql, params); },
      async beginTransaction() {}, async commit() {}, async rollback() {},
      async end() { closed = true; },
    };
  } },
};

process.env.BUILDERBOT_WEBHOOK_SECRET = 'qa-webhook-secret';
process.env.DISABLE_OUTBOUND_NOTIFICATIONS = 'true';
const handler = require('../api/v1/webhook/builderbot');

async function invoke(action, text, params = {}, transportText = text, serializeInfo = false, voiceText, overrides = {}) {
  const info = { '@ction': action, body: text, params };
  const req = { method: 'POST', headers: { 'x-builderbot-secret': 'qa-webhook-secret', ...overrides.headers },
    body: { from: user.telefono, body: transportText, voice_text: voiceText,
      info: serializeInfo ? JSON.stringify(info) : info, ...overrides.body } };
  const res = { statusCode: 200, body: null, setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }, end() { return this; } };
  await handler(req, res);
  return res;
}

test('el webhook conserva la corrección de embalaje de BBC y nunca la convierte en despacho', async () => {
  const action = 'CONFIRMAR_DESPACHO_SIIGO';
  const text = 'Para ese envío usé otro empaque: no usé cajas ni tapas.';
  const params = { intencion_embalaje: { tipo: 'SIN_EMBALAJE', evidencia: 'no usé cajas ni tapas' } };
  dispatchPackagingDraft = { type: 'SIIGO', referenceId: 74, boxes: [{ productId: 12, sku: '00042-CMCG', quantity: 1 }],
    lidsQuantity: 1, boxesDeclared: true, lidsDeclared: true, pendingBoxQty: null,
    reviewShown: true, reviewIncludesPicking: true, lines: [] };
  writes.length = 0;
  try {
    const oldDraft = dispatchPackagingDraft;
    const wrongAction = await invoke('CERRAR_ORDEN_PRODUCCION', text, params, text, true);
    assert.equal(wrongAction.body.ok, false);
    const forged = await invoke(action, text, params, 'Confirmo despacho ID 74', true);
    assert.equal(forged.body.ok, false);
    assert.equal(dispatchPackagingDraft, oldDraft);
    const result = await invoke(action, text, params, text, true);
    assert.equal(result.body.ok, true, result.body.message);
    assert.equal(result.body.context.dispatch_packaging_intent.kind, 'SIN_EMBALAJE');
    assert.equal(result.body.context.inventory_changed, false);
    assert.match(result.body.mensaje, /PRODUCTO-QA[\s\S]*QA-PT/u);
    assert.deepEqual(dispatchPackagingDraft.boxes, []);
    assert.equal(dispatchPackagingDraft.lidsQuantity, 0);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex)|UPDATE (?:stock|lots|despachos)/u.test(entry.sql)));
  } finally {
    dispatchPackagingDraft = null;
  }
});

test('el webhook quita solo la partida indicada y luego acepta una nueva declaración sin reposiciones', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 1, lote: 'LOTE-TAPA', ubicacion: 'B11', motivo: 'rosca' };
  const initial = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  closeDraft = JSON.stringify(initial);
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const evidencia = 'Retira la partida uno de las tapas del borrador de cierre';
    const phrase = `${evidencia}. Esa reposición no ocurrió.`;
    const params = { editar_borrador: true, evidencia,
      avance_cierre: { material: { partida: 1, producto: 'tapas', eliminar: true } } };
    const removed = await invoke(action, phrase, params, phrase, true, phrase);
    assert.equal(removed.body.ok, true, removed.body.message);
    assert.equal(removed.body.context.close_material_intent, 'QUITAR_REPOSICION_REGISTRADA');
    assert.equal(removed.body.context.inventory_changed, false);
    const { removedMaterialRequests, ...draft } = JSON.parse(closeDraft);
    assert.equal(removedMaterialRequests.length, 1);
    assert.deepEqual(draft, { ...initial, materials: [], materialsAnswered: false, reviewShown: false });

    const finished = 'Quedaron 10 unidades conformes, cero no conformes, en D3';
    const res = await invoke(action, `${finished}. No repuse materiales.`, { reporte_cierre: {
      terminado: { conformes: 10, merma_pt: 0, ubicacion_pt: 'D3', evidencia: finished },
      reposicion: { intencion: 'SIN_REPOSICION', evidencia: 'No repuse materiales' },
    } });
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.inventory_changed, false);
    const edited = JSON.parse(closeDraft);
    assert.equal(edited.conforming, 10);
    assert.equal(edited.waste, 0);
    assert.equal(edited.location, 'D3');
    assert.deepEqual(edited.materials, []);
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE|DELETE FROM) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('consultar el borrador por OP ID retoma el contexto sin modificar el borrador ni el inventario', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'Muéstrame el borrador de cierre de la OP ID 103';
  const params = { ver_borrador: true, id_orden: 103 };
  const initial = JSON.stringify({ orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [], materialsAnswered: true, reviewShown: true });
  closeDraft = initial;
  lastWorkflowAction = null;
  try {
    writes.length = 0;
    const result = await invoke(action, phrase, params, phrase, true);
    assert.equal(result.body.ok, true, result.body.message);
    assert.equal(result.body.context.close_draft_viewed, true);
    assert.equal(result.body.context.inventory_changed, false);
    assert.equal(closeDraft, initial);
    const log = writes.find(entry => /INSERT INTO webhook_logs/u.test(entry.sql) && entry.params.at(-1) === 'PROCESSED');
    assert.equal(log?.params[1], action);
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:produccion_cierre_borradores|stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);

    user.rol_nombre = 'alistador';
    writes.length = 0;
    const denied = await invoke(action, phrase, params, phrase, true);
    assert.equal(denied.body.ok, false);
    assert.match(denied.body.message, /No tienes permiso para consultar/u);
    assert.equal(writes.some(entry => /FROM produccion_cierre_borradores/u.test(entry.sql)), false);

    user.rol_nombre = 'admin';
    lastWorkflowAction = log.params[1];
    writes.length = 0;
    const evidencia = 'quedaron nueve tarros en buen estado, no ocho';
    const correction = `Ya revisé el conteo: ${evidencia}. Con ese cambio, da por cerrada la orden.`;
    const edited = await invoke(action, correction, { reporte_cierre: { terminado: { conformes: 9, evidencia } } });
    assert.equal(edited.body.ok, true, edited.body.message);
    assert.equal(edited.body.context.inventory_changed, false);
    assert.equal(JSON.parse(closeDraft).conforming, 9);
    assert.match(edited.body.mensaje, /confirmo cierre OP ID 103/u);
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    user.rol_nombre = 'admin';
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('OP 122: un reporte de terminado retoma un borrador vigente despues de dos horas sin confirmar el cierre', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const evidence = 'del producto terminado quedó una unidad conforme y ninguna quedó dañada';
  const params = { reporte_cierre: { terminado: { conformes: 1, merma_pt: 0, evidencia: evidence } } };
  const material = { sku: '00003-TPGG', producto: 'TAPA TARRO GRANDE GRIS x 120', unidad: 'und', cantidad: 2,
    lote: '2026-10-07-Tapa', ubicacion: 'B12', motivo: 'mal manejo' };
  const initial = { orderId: 122, conforming: null, waste: null, location: 'C7', materials: [material],
    materialsAnswered: true, reviewShown: false };
  lastWorkflowAction = null;
  olderWorkflowAction = action;
  closeMaterial = { sku: material.sku, nombre: material.producto, producto_id: 703, unidad: 'und', stockLocation: 'B12' };
  try {
    for (const voice of [undefined, evidence]) {
      closeDraft = JSON.stringify(initial);
      writes.length = 0;
      const result = await invoke(action, evidence, params, evidence, true, voice);
      assert.equal(result.body.ok, true, result.body.message);
      assert.deepEqual(result.body.context, { inventory_changed: false, close_draft_resumed: true, close_report: true });
      assert.deepEqual(JSON.parse(closeDraft).materials, [material]);
      assert.equal(JSON.parse(closeDraft).conforming, 1);
      assert.equal(JSON.parse(closeDraft).waste, 0);
      assert.match(result.body.message, /confirmo cierre OP ID 122/u);
      assert.ok(writes.some(({ sql }) => /INTERVAL 8 HOUR/u.test(sql) && /FROM webhook_logs/u.test(sql)));
      assert.equal(writes.some(({ sql }) => /(?:INSERT INTO|UPDATE|DELETE FROM) (?:stock|lots|kardex|movimientos|mermas|ordenes_produccion)\b/u.test(sql)), false);
    }
    const prior = closeDraft;
    const mixed = await invoke(action, evidence, { ...params, confirmar_cierre: true });
    assert.equal(mixed.body.ok, false);
    assert.equal(closeDraft, prior);
    writes.length = 0;
    const isolatedYes = await invoke(action, 'Sí');
    assert.match(isolatedYes.body.message, /confirmo cierre OP ID 122/u);
    assert.equal(writes.some(({ sql }) => /(?:INSERT INTO|UPDATE|DELETE FROM) (?:stock|lots|kardex|movimientos|mermas|ordenes_produccion)\b/u.test(sql)), false);
  } finally {
    closeDraft = null;
    olderWorkflowAction = null;
    closeMaterial = null;
  }
});

test('la vigencia de un cierre no permite inferir una OP cuando cambia el flujo, la referencia o el borrador', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const evidence = 'Del producto terminado quedó una unidad conforme y ninguna quedó dañada';
  const params = { reporte_cierre: { terminado: { conformes: 1, merma_pt: 0, evidencia: evidence } } };
  const initial = JSON.stringify({ orderId: 122, conforming: null, waste: null, materials: [] });
  const other = JSON.stringify({ orderId: 123, conforming: null, waste: null, materials: [] });
  lastWorkflowAction = null;
  try {
    for (const [overrides, verify, expectedDraft = initial] of [
      [{ older: 'CONFIRMAR_DESPACHO_SIIGO' }, () => invoke(action, evidence, params)],
      [{ active: false }, () => invoke(action, evidence, params)],
      [{ owner: 8 }, () => invoke(action, evidence, params)],
      [{ role: 'alistador' }, () => invoke(action, evidence, params)],
      [{}, () => invoke(action, evidence, { ...params, id_orden: 123 })],
      [{}, () => invoke(action, `Para la OP ID 123, ${evidence}`, { ...params, id_orden: 123 })],
      [{}, () => invoke(action, `Para la recepción OC ID 88: ${evidence}`, params)],
      [{}, () => invoke(action, '1', { reporte_cierre: { terminado: { conformes: 1, evidencia: '1' } } })],
      [{}, () => invoke(action, evidence, params, '')],
      [{ replacement: other }, () => invoke(action, evidence, params), other],
    ]) {
      closeDraft = initial;
      closeDraftUserId = overrides.owner ?? 7;
      olderWorkflowAction = overrides.older ?? action;
      draftIsActive = overrides.active ?? true;
      replacementDraftOnContextRead = overrides.replacement ?? null;
      user.rol_nombre = overrides.role ?? 'admin';
      writes.length = 0;
      const result = await verify();
      assert.equal(result.body.ok, false, result.body.message);
      assert.equal(closeDraft, expectedDraft);
      assert.equal(writes.some(({ sql }) => /INSERT INTO produccion_cierre_borradores/u.test(sql)), false);
    }
  } finally {
    closeDraft = null;
    closeDraftUserId = 7;
    olderWorkflowAction = null;
    draftIsActive = true;
    replacementDraftOnContextRead = null;
    user.rol_nombre = 'admin';
  }
});

test('un cierre incompleto devuelve la pregunta y finaliza la bandeja antes de cerrar DB', async () => {
  writes.length = 0;
  closeDraft = null;
  const res = await invoke('CERRAR_ORDEN_PRODUCCION', 'Cerramos producción OPIV 97', { id_orden: 97 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.match(res.body.mensaje, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.ok(writes.some(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
  assert.ok(writes.some(entry => /UPDATE webhook_ingress_inbox[\s\S]*status = 'PROCESSED'/u.test(entry.sql)));
  assert.ok(!writes.some(entry => /INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));

  const quantity = await invoke('MODO_CHARLA', '2 conformes', { texto: 'Entendido' });
  assert.match(quantity.body.mensaje, /0 no conformes/u);
  const waste = await invoke('REPORTE_MERMA', '0 merma', { motivo: 'merma' });
  assert.match(waste.body.mensaje, /ubicación quedará/iu);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock/u.test(entry.sql)));
});

test('una corrección PT respaldada por el audio vuelve al borrador aunque BBC diga modo charla', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 101, conforming: 2, waste: 0,
    wasteClassified: true, reason: null, location: 'C2', materials: [],
    materialsAnswered: true, materialPending: null, reviewShown: true });
  try {
    const res = await invoke('MODO_CHARLA', 'las buenas, destino C1', {
      correccion_pt: [{ campo: 'ubicacion', valor: 'C1', evidencia: 'las buenas, destino C1' }],
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.body.mensaje, /Ubicación del conforme: C1/u);
    assert.equal(JSON.parse(closeDraft).location, 'C1');
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE lots|UPDATE ordenes_produccion/u.test(entry.sql)));
  } finally {
    closeDraft = null;
  }
});

test('una edición estructurada actualiza el cierre y vuelve a mostrar el resumen sin cerrar', async () => {
  writes.length = 0;
  lastWorkflowAction = 'CERRAR_ORDEN_PRODUCCION';
  closeDraft = JSON.stringify({ orderId: 101, conforming: 2, waste: 1,
    wasteClassified: true, reason: 'empaque roto', location: 'C2', materials: [],
    materialsAnswered: true, materialPending: null, reviewShown: true });
  try {
    const phrase = 'Al final me quedaron tres buenas, las dejo en C1 y confirmo';
    const edited = await invoke('CERRAR_ORDEN_PRODUCCION', phrase, {
      editar_borrador: true, evidencia: phrase, avance_cierre: { conformes: 3, ubicacion_pt: 'C1' },
    });
    assert.equal(edited.body.ok, true);
    assert.match(edited.body.mensaje, /Producto terminado conforme: 3 und/u);
    assert.match(edited.body.mensaje, /no conforme: 1 und \| Causa: empaque roto/u);
    assert.match(edited.body.mensaje, /Ubicación del conforme: C1/u);
    assert.match(edited.body.mensaje, /Revisa el resumen/u);
    assert.equal(edited.body.context.inventory_changed, false);

    const saved = closeDraft;
    const question = await invoke('CERRAR_ORDEN_PRODUCCION', 'Esas van en B12', {
      editar_borrador: true, evidencia: 'Esas van en B12', aclarar: 'ubicacion',
    });
    assert.match(question.body.mensaje, /terminado conforme o para una partida/u);
    assert.equal(closeDraft, saved);

    const wrongOrder = await invoke('CERRAR_ORDEN_PRODUCCION', 'Para OP ID 97 dos buenas', {
      editar_borrador: true, evidencia: 'dos buenas', avance_cierre: { conformes: 2 },
    });
    assert.equal(wrongOrder.body.ok, false);
    assert.equal(closeDraft, saved);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('la aclaración de alcance no borra la reposición ni vuelve a procesar su negación', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const initial = JSON.stringify({ orderId: 122, conforming: 1, waste: 0, location: 'C7',
    materialsAnswered: true, reviewShown: true, materials: [
      { sku: '00003-TPGG', producto: 'Tapas grises', cantidad: 2, lote: 'TAPA-ACTUAL', ubicacion: 'B12' },
      { sku: '00007-TRG', producto: 'Tarro', cantidad: 1, lote: 'TARRO-ACTUAL', ubicacion: 'B18' },
    ] });
  closeDraft = initial;
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    for (const phrase of ['No se repusieron tapas', 'Volví a revisar y no se repuso ningún insumo']) {
      const res = await invoke(action, phrase, { editar_borrador: true, evidencia: phrase, aclarar: 'alcance_reposicion' });
      assert.equal(res.body.ok, true);
      assert.equal(res.body.context.inventory_changed, false);
      assert.match(res.body.mensaje, /quitar del borrador la reposición ya anotada.+o solo decir que no repusiste más/u);
      assert.equal(closeDraft, initial);
    }
    const phrase = 'Revisé lo de las tapas y al final no repuse ninguna.';
    const wrongRoute = await invoke(action, phrase, { avance_materiales: {
      intencion: 'DECIDIR_REPOSICION', confirmacion_reposicion: false, evidencia: phrase,
    } });
    assert.equal(wrongRoute.body.ok, true);
    assert.equal(wrongRoute.body.context.close_material_intent, 'ACLARAR_ALCANCE_REPOSICION');
    assert.match(wrongRoute.body.mensaje, /quitar del borrador la reposición ya anotada.+no repusiste más/u);
    assert.equal(closeDraft, initial);

    const wrongAffirmation = await invoke(action, phrase, { avance_materiales: {
      intencion: 'DECIDIR_REPOSICION', confirmacion_reposicion: true, evidencia: phrase,
    } });
    assert.equal(wrongAffirmation.body.ok, false);

    const mixed = await invoke(action, 'No se repusieron tapas', { editar_borrador: true, evidencia: 'No se repusieron tapas',
      aclarar: 'alcance_reposicion', avance_cierre: { material: { partida: 1, eliminar: true } } });
    assert.equal(mixed.body.ok, false);
    assert.equal(closeDraft, initial);
    assert.ok(!writes.some(entry => /(?:INSERT INTO|UPDATE|DELETE FROM) (?:produccion_cierre_borradores|stock|lots|kardex|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('acusar recibo de que no hubo más reposiciones conserva todas las partidas sin editar', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const intent = 'SIN_REPOSICION_ADICIONAL';
  const initial = JSON.stringify({ orderId: 122, conforming: 1, waste: 0, location: 'C7', materialsAnswered: true,
    reviewShown: true, materials: [
      { sku: '00003-TPGG', cantidad: 2, lote: 'TAPA-ACTUAL', ubicacion: 'B12' },
      { sku: '00007-TRG', cantidad: 1, lote: 'TARRO-ACTUAL', ubicacion: 'B18' },
    ] });
  const phrase = 'No repuse más tapas. Las dos tapas que ya anotaste y el tarro déjalos tal como están.';
  const params = { avance_materiales: { intencion: intent, evidencia: phrase } };
  closeDraft = initial;
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    for (const text of ['no repuse más tapas', phrase, 'Deja las reposiciones de insumos como están, no hubo nada adicional.']) {
      const res = await invoke(action, text, { avance_materiales: { intencion: intent, evidencia: text } });
      assert.equal(res.body.ok, true);
      assert.equal(res.body.context.inventory_changed, false);
      assert.equal(res.body.context.close_material_intent, intent);
      assert.match(res.body.mensaje, /reposiciones ya anotadas quedan tal como están/u);
      assert.doesNotMatch(res.body.mensaje, /¿|confirmo cierre/iu);
      assert.equal(closeDraft, initial);
    }
    for (const [text, invalid] of [
      ['otro mensaje', params],
      [phrase, { ...params, editar_borrador: true }],
      [phrase, { avance_materiales: { ...params.avance_materiales, eliminar: true } }],
      [phrase, { reporte_cierre: { terminado: { conformes: 1, evidencia: phrase }, reposicion: params.avance_materiales } }],
      ['confirmo cierre OP ID 122', { avance_materiales: { intencion: intent, evidencia: 'confirmo cierre OP ID 122' } }],
    ]) {
      const res = await invoke(action, text, invalid);
      assert.equal(res.body.ok, false);
      assert.equal(closeDraft, initial);
    }
    closeDraft = null;
    assert.equal((await invoke(action, phrase, params)).body.ok, false);
    assert.equal(closeDraft, null);
    assert.ok(!writes.some(entry => /(?:INSERT INTO|UPDATE|DELETE FROM) (?:produccion_cierre_borradores|stock|lots|kardex|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('log 23584: una duda de conteo conserva el borrador y no recalcula las opciones de A18', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'No estoy seguro si salieron ocho o nueve buenas. Déjalo como está hasta que vuelva a contar.';
  const initial = JSON.stringify({ orderId: 103, conforming: 9, waste: 0, location: 'C1',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: {
      sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: 'C1', damageReport: true, replacementDecision: true,
    }, materialChoice: { target: 'pending', sku: '00001-TPBI', ubicacion: 'A18',
      producto: 'TAPA TARRO CUADRADO BLANCO', cantidad: 2, unidad: 'und', page: 0,
      options: [{ lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' }] } });
  lastWorkflowAction = action;
  try {
    for (const [a, text, params, source] of [
      [action, phrase, { editar_borrador: true, evidencia: 'No estoy seguro si salieron ocho o nueve buenas.',
        aclarar: 'conteo_conformes' }, 'BBC_STRUCTURED'],
      ['MODO_CHARLA', phrase, { texto: '¿Cuántas unidades conformes quedaron finalmente?' }, 'USER_TEXT'],
      [action, phrase, { editar_borrador: true, evidencia: phrase, avance_cierre: { conformes: 8 } }, 'USER_TEXT'],
      ['MODO_CHARLA', 'Creo que quedaron 8 buenas, lo reviso.', {}, 'USER_TEXT'],
      ['MODO_CHARLA', 'Dudo si fueron 8 unidades conformes o 9.', {}, 'USER_TEXT'],
    ]) {
      closeDraft = initial;
      writes.length = 0;
      const res = await invoke(a, text, params, text, true, text);
      assert.equal(res.body.ok, true);
      assert.deepEqual(res.body.context.close_clarification, { field: 'conteo_conformes', source });
      assert.match(res.body.mensaje, /cuántas unidades del producto terminado quedaron conformes/u);
      assert.doesNotMatch(res.body.mensaje, /elige lote|confirmo cierre/u);
      assert.equal(closeDraft, initial);
      assert.ok(!writes.some(entry => /INSERT INTO produccion_cierre_borradores|FROM stock s JOIN lots l ON BINARY/u.test(entry.sql)));
    }

    const correction = 'Volví a contar: fueron ocho buenas, no nueve.';
    const res = await invoke(action, correction, {
      editar_borrador: true, evidencia: correction, avance_cierre: { conformes: 8 },
    });
    assert.equal(res.body.ok, true);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.conforming, 8);
    assert.deepEqual(draft.materialChoice, JSON.parse(initial).materialChoice);
    assert.equal(draft.materialPending.lote, null);
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('log 23586: BUSCAR_LOTES mal enrutado solo muestra opciones de la reposición activa', async () => {
  const action = 'BUSCAR_LOTES';
  const phrase = 'Muéstrame los lotes de A18 para las dos tapas de la reposición pendiente';
  const params = { avance_materiales: { intencion: action, ubicacion: 'A18', evidencia: phrase } };
  const previous = { orderId: 103, conforming: 9, waste: 0, location: 'C1',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: {
      sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: 'C1', damageReport: true, replacementDecision: true,
    } };
  const initial = JSON.stringify(previous);
  lastWorkflowAction = 'CERRAR_ORDEN_PRODUCCION';
  closeLotOptions = [{ lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' }];
  try {
    for (const [route, recovery] of [['CERRAR_ORDEN_PRODUCCION', undefined], [action, action]]) {
      closeDraft = initial;
      writes.length = 0;
      const res = await invoke(route, phrase, params, phrase, true);
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.inventory_changed, false);
      assert.equal(res.body.context.close_action_recovery, recovery);
      assert.match(res.body.mensaje, /132467CA/u);
      assert.doesNotMatch(res.body.mensaje, /confirmo cierre/u);
      const { materialChoice, ...unchanged } = JSON.parse(closeDraft);
      assert.deepEqual(unchanged, previous);
      assert.equal(materialChoice.ubicacion, 'A18');
      assert.deepEqual(materialChoice.options.map(item => item.lote), ['132467CA']);
      assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
    }

    for (const bad of [{}, { ...params, editar_borrador: true }, { ...params, id_orden: 101 },
      { avance_materiales: { ...params.avance_materiales, intencion: 'DECIDIR_REPOSICION' } },
      { avance_materiales: { ...params.avance_materiales, evidencia: 'de C1', ubicacion: 'C1' } }]) {
      closeDraft = initial;
      const blocked = await invoke(action, phrase, bad, phrase, true);
      assert.equal(blocked.body.ok, false);
      assert.equal(closeDraft, initial);
    }

    const malformed = JSON.stringify({ '@ction': action, body: phrase, params }) + '}';
    const blocked = await invoke(action, phrase, params, phrase, true, undefined, { body: { info: malformed } });
    assert.equal(blocked.body.error, 'INVALID_CLOSE_ENVELOPE');
    assert.equal(closeDraft, initial);

    closeDraft = null;
    const missing = await invoke(action, phrase, params);
    assert.equal(missing.body.ok, false);
    assert.equal(closeDraft, null);
  } finally {
    lastWorkflowAction = null;
    closeLotOptions = null;
    closeDraft = null;
  }
});

test('la elección por audio que llega desde BBC se aplica solo a la lista vigente del borrador', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'Ya miré la etiqueta de la caja; coincide con el segundo lote que me mostraste. Anota ese para las tres tapas.';
  const pending = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 3,
    lote: null, ubicacion: 'A8', motivo: 'ruptura' };
  closeDraft = JSON.stringify({ orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [], materialsAnswered: false, reviewShown: false,
    materialPending: pending, materialChoice: { target: 'pending', index: null, sku: pending.sku,
      producto: pending.producto, cantidad: 3, unidad: 'und', ubicacion: 'A8', page: 0,
      options: [{ lote: 'PRIMER-LOTE', ubicacion: 'A8', disponible: 20 },
        { lote: 'SEGUNDO-LOTE', ubicacion: 'A8', disponible: 30 }] } });
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const reposicion = { intencion: 'ELEGIR_LOTE_REPOSICION', opcion: 2, evidencia: phrase };
    const before = closeDraft;
    const mixed = await invoke(action, phrase, { reporte_cierre: { terminado: { conformes: 3 }, reposicion } });
    assert.equal(mixed.body.ok, false);
    assert.match(mixed.body.message, /Elige el lote por separado/u);
    assert.equal(closeDraft, before);
    const params = { reporte_cierre: { reposicion } };
    const info = JSON.stringify({ kw: 'g0m@s', '@ction': action, body: phrase, text: phrase, query: phrase, params });
    const res = await invoke(action, phrase, params, phrase, false, phrase, { body: { info, kw: 'g0m@s' } });
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_material_intent, 'ELEGIR_LOTE_REPOSICION');
    assert.equal(res.body.context.inventory_changed, false);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.materialPending, null);
    assert.equal(draft.materialChoice, null);
    assert.equal(draft.materials.length, 1);
    assert.equal(draft.materials[0].lote, 'SEGUNDO-LOTE');
    assert.equal(draft.materials[0].cantidad, 3);
    assert.equal(draft.location, 'C2');
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('el webhook abre alternativas para «cambia lote partida 2» sin editar la partida', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'cambia lote partida 2';
  const liner = { sku: '00035-LNTP60', producto: 'Liners', cantidad: 2, lote: 'LINER-QA', ubicacion: 'A14', motivo: 'ruptura' };
  const tarros = { sku: '00001-TPBI', producto: 'Tarros QA', cantidad: 2, lote: 'TARRO-ACTUAL', ubicacion: 'B18', motivo: 'mal manejo' };
  const before = { orderId: 103, conforming: 9, waste: 1, reason: 'daño de empaque', wasteClassified: true,
    location: 'D3', materials: [liner, tarros], materialsAnswered: true, reviewShown: true };
  closeDraft = JSON.stringify(before);
  closeLotOptions = [{ lote: 'TARRO-ACTUAL', ubicacion: 'B18', disponible: 220 },
    { lote: 'TARRO-NUEVO', ubicacion: 'A13', disponible: 120 }];
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const params = { avance_materiales: { intencion: 'BUSCAR_LOTES', partida: 2, evidencia: phrase } };
    const res = await invoke(action, phrase, params, phrase, true);
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_material_intent, 'BUSCAR_LOTES');
    assert.equal(res.body.context.inventory_changed, false);
    const draft = JSON.parse(closeDraft);
    assert.deepEqual(draft.materials, before.materials);
    assert.equal(draft.materialChoice.index, 1);
    assert.deepEqual(draft.materialChoice.options.map(option => option.lote), ['TARRO-NUEVO']);
    assert.match(res.body.mensaje, /B18[\s\S]+TARRO-NUEVO[\s\S]+A13/u);
    assert.doesNotMatch(res.body.mensaje, /confirmo cierre/u);
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    closeLotOptions = null;
    lastWorkflowAction = null;
  }
});

test('BBC puede mostrar y elegir otros lotes de una partida sin cambiar la ubicación ni el inventario', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'El lote de las tapas no coincide con la etiqueta. ¿Qué otros lotes de las tapas hay en la A ocho?';
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2,
    lote: 'LOTE-ACTUAL', ubicacion: 'A8', motivo: 'ruptura', validatedLotKey: '00001-TPBI|2|LOTE-ACTUAL|A8' };
  const before = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  closeDraft = JSON.stringify(before);
  closeLotOptions = [{ lote: 'ALTERNATIVA-1', ubicacion: 'A8', disponible: 50 },
    { lote: 'LOTE-ACTUAL', ubicacion: 'A8', disponible: 100 },
    { lote: 'ALTERNATIVA-2', ubicacion: 'A8', disponible: 80 },
    { lote: 'LOTE-A18', ubicacion: 'A18', disponible: 15 }];
  lastWorkflowAction = action;
  writes.length = 0;
  const send = (text, reposicion) => {
    const params = { reporte_cierre: { reposicion: { ...reposicion, evidencia: text } } };
    const info = JSON.stringify({ kw: 'g0m@s', '@ction': action, body: text, text, query: text, params });
    return invoke(action, text, params, text, false, text, { body: { info, kw: 'g0m@s' } });
  };
  try {
    const listed = await send(phrase, { intencion: 'BUSCAR_LOTES', producto: 'tapas', ubicacion: 'A8' });
    assert.equal(listed.body.ok, true, listed.body.message);
    assert.equal(listed.body.context.inventory_changed, false);
    assert.match(listed.body.mensaje, /2\. Lote \*ALTERNATIVA-2\*/u);
    assert.doesNotMatch(listed.body.mensaje, /LOTE-A18|confirmo cierre/u);
    assert.deepEqual(JSON.parse(closeDraft).materials, [line]);

    const selected = await send('Cotejé la etiqueta; coincide con la segunda opción.',
      { intencion: 'ELEGIR_LOTE_REPOSICION', opcion: 2 });
    assert.equal(selected.body.ok, true, selected.body.message);
    assert.equal(selected.body.context.close_material_intent, 'ELEGIR_LOTE_REPOSICION');
    assert.equal(selected.body.context.inventory_changed, false);
    assert.deepEqual(JSON.parse(closeDraft).materials, [{ ...line, lote: 'ALTERNATIVA-2',
      validatedLotKey: '00001-TPBI|2|ALTERNATIVA-2|A8' }]);
    assert.equal(JSON.parse(closeDraft).materialChoice, null);
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    closeLotOptions = null;
    lastWorkflowAction = null;
  }
});

test('BBC envía solo la causa del insumo pendiente y el webhook no exige nombrarlo de nuevo', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'la causa fue por mal manejo';
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2,
    lote: 'LOTE-QA', ubicacion: 'A8', motivo: null, validatedLotKey: '00001-TPBI|2|LOTE-QA|A8' };
  const before = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [], materialPending: line,
    materialQueue: [], materialsAnswered: false, reviewShown: false };
  closeDraft = JSON.stringify(before);
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const intencion = 'INFORMAR_MOTIVO_REPOSICION_PENDIENTE';
    const params = { avance_materiales: { intencion, motivo: 'mal manejo', evidencia: phrase } };
    const info = JSON.stringify({ kw: 'g0m@s', '@ction': action, body: phrase, text: phrase, query: phrase, params });
    const res = await invoke(action, phrase, params, phrase, false, phrase, { body: { info, kw: 'g0m@s' } });
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_material_intent, intencion);
    assert.equal(res.body.context.close_material_recovery, undefined);
    assert.equal(res.body.context.inventory_changed, false);
    assert.match(res.body.mensaje, /^🏭 Registré la causa de Tapas: mal manejo/u);
    assert.deepEqual(JSON.parse(closeDraft), { ...before, materials: [{ ...line, motivo: 'mal manejo' }],
      materialPending: null, materialsAnswered: true, reviewShown: true });
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('el webhook corrige el motivo de partida uno incluso con la evidencia anidada del log 23710', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'la causa de la partida uno es falta de personal capacitado';
  const motivo = 'falta de personal capacitado';
  const line = { sku: '00035-LNTP60', producto: 'Liner', cantidad: 2, lote: 'LOTE-LINER', ubicacion: 'A14', motivo: 'mal manejo' };
  const other = { sku: '00006-TRP', producto: 'Tarro', cantidad: 2, lote: 'LOTE-TARRO', ubicacion: 'B18', motivo: 'mal manejo' };
  const before = { orderId: 103, conforming: 9, waste: 1, wasteClassified: true,
    reason: 'sello incompleto', location: 'D3', materials: [line, other], materialsAnswered: true, reviewShown: true };
  const canonical = { editar_borrador: true, evidencia: phrase, avance_cierre: { material: { partida: 1, motivo } } };
  const incoming = { avance_cierre: { material: { partida: 1, motivo, evidencia: phrase } } };
  const send = (params, transportText = phrase) => invoke(action, phrase, params, transportText, true);
  lastWorkflowAction = action;
  closeDraft = JSON.stringify(before);
  try {
    writes.length = 0;
    const omitConfirmation = await send({ ...incoming, confirmar_cierre: true });
    assert.equal(omitConfirmation.body.ok, false);
    const wrongTransport = await send(incoming, 'la causa de la partida dos es falta de personal capacitado');
    assert.equal(wrongTransport.body.ok, false);
    assert.deepEqual(JSON.parse(closeDraft), before);
    assert.equal(writes.some(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)), false);

    for (const params of [canonical, incoming]) {
      writes.length = 0;
      closeDraft = JSON.stringify(before);
      const res = await send(params);
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.close_material_intent, 'CORREGIR_MOTIVO_PARTIDA_REGISTRADA');
      assert.equal(res.body.context.close_action_recovery, params === incoming ? 'numbered-reason-envelope' : undefined);
      assert.equal(res.body.context.inventory_changed, false);
      assert.deepEqual(JSON.parse(closeDraft), { ...before, materials: [{ ...line, motivo }, other] });
      assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
    }
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('BBC corrige el motivo afirmado por audio sin pedir cantidad ni tocar otros campos', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const evidence = 'Fue porque la rosca venía deformada';
  const phrase = `Te aclaro por qué tuve que reemplazar las tapas: no fue porque se rajaran al apretarlas. ${evidence}. Todo lo demás queda igual.`;
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2, lote: 'tapas-l-l-23',
    ubicacion: 'B11', motivo: 'se rajaron al apretarlas', validatedLotKey: '00001-TPBI|2|tapas-l-l-23|B11' };
  const before = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  closeDraft = JSON.stringify(before);
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const intencion = 'CORREGIR_MOTIVO_REPOSICION_REGISTRADA';
    const params = { avance_materiales: { intencion, producto: 'tapas', motivo: 'la rosca venía deformada', evidencia: evidence } };
    const info = JSON.stringify({ kw: 'g0m@s', '@ction': action, body: phrase, text: phrase, query: phrase, params });
    const res = await invoke(action, phrase, params, phrase, false, phrase, { body: { info, kw: 'g0m@s' } });
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_material_intent, intencion);
    assert.equal(res.body.context.close_material_recovery, undefined);
    assert.equal(res.body.context.inventory_changed, false);
    assert.match(res.body.mensaje, /2 und \| Lote de reposición: tapas-l-l-23 \| Causa: la rosca venía deformada \| Ubicación: B11/u);
    assert.deepEqual(JSON.parse(closeDraft), { ...before, materials: [{ ...line, motivo: 'la rosca venía deformada' }] });
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('la corrección de tres a dos tapas por alias llega al borrador sin tocar inventario', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const evidence = 'De las tres que te dije, en realidad solo usé dos';
  const phrase = `Volví a contar las tapas que usé de reemplazo. ${evidence}. Todo lo demás queda igual.`;
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 3,
    lote: 'LOTE-TAPAS', ubicacion: 'A8', motivo: 'ruptura', validatedLotKey: '00001-TPBI|3|LOTE-TAPAS|A8' };
  const before = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  closeDraft = JSON.stringify(before);
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const params = { reporte_cierre: { reposicion: { intencion: 'CORREGIR_REPOSICION_PENDIENTE',
      producto: 'tapas', cantidad: 2, evidencia: evidence } } };
    const info = JSON.stringify({ kw: 'g0m@s', '@ction': action, body: phrase, text: phrase, query: phrase, params });
    const res = await invoke(action, phrase, params, phrase, false, phrase, { body: { info, kw: 'g0m@s' } });
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_material_intent, 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA');
    assert.equal(res.body.context.close_material_recovery, 'registered-replacement-quantity');
    assert.equal(res.body.context.inventory_changed, false);
    assert.deepEqual(JSON.parse(closeDraft), { ...before, materials: [{ ...line, cantidad: 2,
      validatedLotKey: '00001-TPBI|2|LOTE-TAPAS|A8' }] });
    assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('BBC envía juntos los dos conteos de una partida registrada, aun con una única llave sobrante', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const finished = { conformes: 9, evidencia: 'los tarros que quedaron bien fueron nueve, no ocho' };
  const material = { intencion: 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA', producto: 'tapa', cantidad: 1,
    evidencia: 'para reponer al final usé una sola tapa' };
  const phrase = `Hice otro conteo: ${finished.evidencia}. Y ${material.evidencia}. Lo demás queda como está.`;
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2,
    lote: 'LOTE-TAPAS', ubicacion: 'A8', motivo: 'ruptura', validatedLotKey: '00001-TPBI|2|LOTE-TAPAS|A8' };
  const before = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true,
    reason: 'sello incompleto', location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  const payload = params => JSON.stringify({ kw: 'g0m@s', '@ction': action, body: phrase, text: phrase, query: phrase, params });
  const send = info => invoke(action, phrase, {}, phrase, false, 'Otro audio anterior con seis conformes.', { body: { info, kw: 'g0m@s' } });
  lastWorkflowAction = action;
  try {
    const report = { terminado: finished, reposicion: material };
    closeDraft = JSON.stringify(before);
    writes.length = 0;
    const prohibited = await send(`${payload({ reporte_cierre: report, confirmar_cierre: true })}}`);
    assert.equal(prohibited.body.ok, false);
    assert.deepEqual(JSON.parse(closeDraft), before);
    assert.equal(writes.some(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)), false);

    for (const extra of ['', '}']) {
      closeDraft = JSON.stringify(before);
      writes.length = 0;
      const res = await send(payload({ reporte_cierre: report }) + extra);
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.close_material_intent, material.intencion);
      assert.equal(res.body.context.close_json_recovery, extra ? 'trailing-brace' : undefined);
      assert.equal(res.body.context.close_material_recovery, undefined);
      assert.equal(res.body.context.inventory_changed, false);
      assert.deepEqual(JSON.parse(closeDraft), { ...before, conforming: 9, conformingClarification: null,
        materials: [{ ...line, cantidad: 1, validatedLotKey: '00001-TPBI|1|LOTE-TAPAS|A8' }] });
      assert.equal(writes.filter(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)).length, 1);
      assert.equal(writes.some(entry => /(?:INSERT INTO|UPDATE) (?:stock|lots|kardex|mermas|ordenes_produccion)\b/u.test(entry.sql)), false);
    }
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('log 23596: corregir una reposición sin partida cambia la cantidad y conserva el filtro A18', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const evidence = 'al final cambié una sola tapa, no dos';
  const phrase = `Me equivoqué con la reposición: ${evidence}. El lote sigue pendiente.`;
  const advance = { intencion: 'CORREGIR_REPOSICION_PENDIENTE', producto: 'tapa', cantidad: 1, evidencia: evidence };
  const pending = { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
    cantidad: 2, motivo: 'ruptura', lote: null, ubicacion: 'C1', damageReport: true, replacementDecision: true };
  const option = { lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' };
  const previous = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true, reason: 'sellado defectuoso',
    location: 'C2', materials: [], materialsAnswered: false, reviewShown: false, materialPending: pending,
    materialChoice: { target: 'pending', index: null, sku: pending.sku, producto: pending.producto,
      cantidad: 2, unidad: 'und', ubicacion: 'A18', page: 0, allowRetain: false, options: [option] } };
  const initial = JSON.stringify(previous);
  const inventoryWritten = () => writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql));
  lastWorkflowAction = action;
  closeLotOptions = [option, { lote: 'Q1123-TPBI', ubicacion: 'A8', disponible: 30 }];
  try {
    closeDraft = initial;
    writes.length = 0;
    const res = await invoke(action, phrase, { avance_materiales: advance }, phrase, true);
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_material_intent, advance.intencion);
    assert.equal(res.body.context.inventory_changed, false);
    assert.match(res.body.mensaje, /Reposición: 1 und[\s\S]*132467CA/u);
    assert.doesNotMatch(res.body.mensaje, /Q1123-TPBI|confirmo cierre/u);
    assert.deepEqual(JSON.parse(closeDraft), { ...previous, materialPending: { ...pending, cantidad: 1 },
      materialChoice: { ...previous.materialChoice, cantidad: 1 } });
    assert.deepEqual(writes.find(entry => /FROM stock s JOIN lots l ON BINARY/u.test(entry.sql))?.params.slice(1), [1, 1, 'A18', 'A18']);
    assert.equal(inventoryWritten(), false);

    // Log 23600: the two clauses are one transactional report, without a numbered line.
    const corrected = closeDraft;
    const finished = 'Corrijo el motivo de los no conformes: fue empaque deformado';
    const material = 'en la reposición cambié dos tapas, no una';
    const combined = `${finished}. Y ${material}. El lote sigue pendiente.`;
    const report = { terminado: { motivo_merma_pt: 'empaque deformado', evidencia: finished },
      reposicion: { ...advance, producto: 'tapas', cantidad: 2, evidencia: material } };
    writes.length = 0;
    const mixed = await invoke(action, combined, { reporte_cierre: report }, combined, true);
    assert.equal(mixed.body.ok, true, mixed.body.message);
    assert.equal(mixed.body.context.close_report, true);
    assert.equal(mixed.body.context.close_material_intent, advance.intencion);
    assert.match(mixed.body.mensaje, /Reposición: 2 und[\s\S]*132467CA/u);
    assert.deepEqual(JSON.parse(closeDraft), { ...previous, reason: 'empaque deformado' });
    assert.equal(inventoryWritten(), false);

    closeDraft = corrected;
    const wrong = await invoke(action, combined, { reporte_cierre: { ...report,
      reposicion: { ...report.reposicion, cantidad: 1 } } });
    assert.equal(wrong.body.ok, false);
    assert.equal(closeDraft, corrected);

    // Log 23602: same report with one extra closing brace and independent transport text.
    const pack = (params, text = combined) => JSON.stringify({ kw: 'g0m@s', '@ction': action,
      priority: 'alta', body: text, text, query: text, params });
    const envelope = pack({ reporte_cierre: report });
    const send = (info, text = combined) => invoke('MODO_CHARLA', text, {}, ` ${text}`, false, text, {
      headers: { 'x-builderbot-secret': undefined }, body: { info, kw: 'g0m@s' },
    });
    writes.length = 0;
    const repaired = await send(`${envelope}}`);
    assert.equal(repaired.body.ok, true, repaired.body.message);
    assert.equal(repaired.body.context.close_json_recovery, 'trailing-brace');
    assert.equal(repaired.body.context.inventory_changed, false);
    assert.doesNotMatch(repaired.body.mensaje, /confirmo cierre/u);
    assert.deepEqual(JSON.parse(closeDraft), { ...previous, reason: 'empaque deformado' });
    assert.equal(inventoryWritten(), false);

    const overlap = { ...report, reposicion: { ...report.reposicion, evidencia: combined } };
    for (const [payload, text] of [
      [`${envelope}}}`, combined],
      [`${envelope.replace('"cantidad":2', '"cantidad":1,"cantidad":2')}}`, combined],
      [`${pack({ reporte_cierre: overlap })}}`, combined],
      [`${pack({ reporte_cierre: report, confirmar_cierre: true })}}`, combined],
      [`${pack({ reporte_cierre: report })}}`, 'Confirmo cierre OP ID 103'],
      [`${pack({ reporte_cierre: { ...report, reposicion: { ...report.reposicion, cantidad: 1 } } })}}`, combined],
    ]) {
      closeDraft = corrected;
      writes.length = 0;
      const blocked = await send(payload, text);
      assert.equal(blocked.body.ok, false);
      assert.equal(closeDraft, corrected);
      assert.ok(!writes.some(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
      assert.equal(inventoryWritten(), false);
    }

    const uncertain = 'No sé si repuse una o dos tapas';
    for (const [text, bad] of [
      [phrase, { avance_materiales: { ...advance, cantidad: 2 } }],
      [uncertain, { avance_materiales: { ...advance, producto: 'tapas', evidencia: uncertain } }],
      [phrase, { avance_materiales: { ...advance, partida: 1 } }],
      [phrase, { avance_materiales: { ...advance, lote: option.lote } }],
      [phrase, { editar_borrador: true, evidencia: evidence, avance_cierre: { material: { partida: 1, cantidad: 1 } } }],
    ]) {
      closeDraft = initial;
      writes.length = 0;
      const blocked = await invoke(action, text, bad);
      assert.equal(blocked.body.ok, false);
      assert.equal(closeDraft, initial);
      assert.equal(inventoryWritten(), false);
    }
    const none = JSON.stringify({ ...previous, materialPending: null, materialChoice: null });
    closeDraft = none;
    const noPending = await invoke(action, phrase, { avance_materiales: advance });
    assert.equal(noPending.body.ok, false);
    assert.equal(closeDraft, none);
  } finally {
    lastWorkflowAction = null;
    closeLotOptions = null;
    closeDraft = null;
  }
});

test('una corrección conjunta de una partida numerada conserva su lote y su contrato de edición', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const line = { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
    cantidad: 1, motivo: 'ruptura', lote: 'ACC-260910-TPBI', ubicacion: 'A8' };
  const previous = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true, reason: 'sellado defectuoso',
    location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true, materialPending: null };
  const phrase = 'El motivo de los no conformes fue empaque deformado y la partida 1 de reposición fueron dos unidades.';
  lastWorkflowAction = action;
  closeDraft = JSON.stringify(previous);
  try {
    writes.length = 0;
    const res = await invoke(action, phrase, { editar_borrador: true, evidencia: phrase,
      avance_cierre: { motivo_merma_pt: 'empaque deformado', material: { partida: 1, cantidad: 2 } } });
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_report, undefined);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.reason, 'empaque deformado');
    assert.equal(draft.materialPending, null);
    assert.deepEqual(draft.materials, [{ ...line, cantidad: 2, validatedLotKey: '00001-TPBI|2|ACC-260910-TPBI|A8' }]);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('logs 23608 y 23610: descartar A8 invalida sus opciones aunque BBC envíe BUSCAR_LOTES', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const evidence = 'Corrijo lo de las dos tapas: no las saqué de A8';
  const phrase = `${evidence}. No recuerdo de dónde las saqué ni cuál era el lote. Tengo que verificarlo.`;
  const discard = { intencion: 'DESCARTAR_ORIGEN_REPOSICION', producto: 'tapas', ubicacion_descartada: 'A8', evidencia: evidence };
  const pending = { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
    motivo: 'ruptura', lote: null, ubicacion: 'C1', damageReport: true, replacementDecision: true };
  const previous = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true, reason: 'empaque deformado', location: 'C2',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: pending,
    materialChoice: { target: 'pending', sku: pending.sku, producto: pending.producto, cantidad: 2,
      unidad: 'und', ubicacion: 'A8', page: 0, options: [{ lote: 'Q1123-TPBI', ubicacion: 'A8', disponible: 30 }] } };
  const initial = JSON.stringify(previous);
  const pack = params => JSON.stringify({ kw: 'g0m@s', '@ction': action, body: phrase, text: phrase, query: phrase, params });
  const lookup = { intencion: 'BUSCAR_LOTES', evidencia: phrase };
  const stockRead = () => writes.some(entry => /FROM stock s JOIN lots l ON BINARY/u.test(entry.sql));
  const inventoryWritten = () => writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql));
  lastWorkflowAction = action;
  closeLotOptions = [{ lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' }];
  try {
    const positive = 'Las tapas salieron de A18, no de A8. Muéstrame los lotes.';
    closeDraft = initial;
    const other = await invoke(action, positive, { avance_materiales: { ...lookup, ubicacion: 'A18', evidencia: positive } });
    assert.equal(other.body.ok, true, other.body.message);
    assert.match(other.body.mensaje, /132467CA/u);
    assert.equal(JSON.parse(closeDraft).materialPending.discardedOrigin, undefined);

    const noDenial = 'No recuerdo si fue A8, muéstrame las opciones';
    const repairWithoutDiscard = JSON.stringify({ kw: 'g0m@s', '@ction': action,
      body: noDenial, text: noDenial, query: noDenial,
      params: { reporte_cierre: { reposicion: { ...lookup, evidencia: noDenial } } } }) + '}';
    closeDraft = initial;
    writes.length = 0;
    const noRepair = await invoke(action, noDenial, {}, noDenial, true, noDenial, { body: { info: repairWithoutDiscard } });
    assert.equal(noRepair.body.ok, false);
    assert.equal(closeDraft, initial);
    assert.equal(stockRead(), false);

    for (const data of [{ ...lookup, ubicacion: 'C1' }, { ...discard, ubicacion_descartada: 'C1' }]) {
      closeDraft = initial;
      writes.length = 0;
      const blocked = await invoke(action, phrase, { avance_materiales: data });
      assert.equal(blocked.body.ok, false);
      assert.equal(closeDraft, initial);
      assert.equal(stockRead(), false);
    }
    for (const [params, repaired, recovered] of [
      [{ avance_materiales: discard }, false, false],
      [{ avance_materiales: discard }, true, false],
      [{ reporte_cierre: { reposicion: discard } }, true, false],
      [{ avance_materiales: lookup }, false, true],
      [{ avance_materiales: { ...lookup, ubicacion: 'A8' } }, false, true],
      [{ reporte_cierre: { reposicion: lookup } }, false, true],
      [{ reporte_cierre: { reposicion: lookup } }, true, true],
    ]) {
      closeDraft = initial;
      writes.length = 0;
      const res = await invoke(action, phrase, params, phrase, true, phrase,
        repaired ? { body: { info: pack(params) + '}' } } : {});
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.close_material_intent, discard.intencion);
      assert.equal(res.body.context.close_json_recovery, repaired ? 'trailing-brace' : undefined);
      assert.equal(res.body.context.close_material_recovery, recovered ? 'negated-lot-origin' : undefined);
      assert.match(res.body.mensaje, /Descarté \*A8\*[\s\S]*Verifica de dónde/u);
      assert.doesNotMatch(res.body.mensaje, /Q1123-TPBI|opción 1|confirmo cierre/u);
      assert.deepEqual(JSON.parse(closeDraft), { ...previous, materialChoice: null,
        materialPending: { ...pending, ubicacion: null, discardedOrigin: 'A8' }, lotValidationMessage: null });
      assert.equal(stockRead(), false);
      assert.equal(inventoryWritten(), false);
    }

    const held = closeDraft;
    for (const text of ['opción 1', 'Confirmo cierre OP ID 103']) {
      writes.length = 0;
      const res = await invoke('MODO_CHARLA', text);
      assert.match(res.body.mensaje, /verifica el origen|no se cerró/u);
      assert.equal(closeDraft, held);
      assert.equal(inventoryWritten(), false);
    }
    const bare = 'No sé el lote, muéstrame las opciones';
    const rejected = await invoke(action, bare, { avance_materiales: { ...lookup, evidencia: bare } });
    assert.equal(rejected.body.ok, false);
    assert.equal(closeDraft, held);

    const badLot = 'Verifiqué que las tapas salieron del lote 123456';
    const rejectedLot = await invoke(action, badLot, { avance_materiales: { intencion: 'DECIDIR_REPOSICION',
      confirmacion_reposicion: true, lote_reposicion: '123456', evidencia: badLot } });
    assert.equal(rejectedLot.body.ok, false);
    assert.equal(closeDraft, held);

    const verifiedLot = 'Verifiqué que las tapas salieron del lote ACC-260910-TPBI';
    const verified = await invoke(action, verifiedLot, { avance_materiales: { intencion: 'DECIDIR_REPOSICION',
      confirmacion_reposicion: true, lote_reposicion: 'ACC-260910-TPBI', evidencia: verifiedLot } });
    assert.equal(verified.body.ok, true, verified.body.message);
    const resolved = JSON.parse(closeDraft);
    assert.equal(resolved.materialPending, null);
    assert.equal(resolved.materials[0].lote, 'ACC-260910-TPBI');
    assert.equal(resolved.materials[0].discardedOrigin, undefined);
    assert.equal(inventoryWritten(), false);

    closeDraft = held;

    const source = 'Ya verifiqué que las dos tapas salieron de A18';
    const resumed = await invoke(action, source, { avance_materiales: { ...lookup, ubicacion: 'A18', evidencia: source } });
    assert.equal(resumed.body.ok, true, resumed.body.message);
    assert.match(resumed.body.mensaje, /132467CA/u);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.materialPending.lote, null);
    assert.equal(draft.materialPending.ubicacion, 'A18');
    assert.equal(draft.materialPending.discardedOrigin, undefined);
    assert.equal(draft.materialChoice.ubicacion, 'A18');
    assert.equal(inventoryWritten(), false);
  } finally {
    lastWorkflowAction = null;
    closeLotOptions = null;
    closeDraft = null;
  }
});

test('log 23824: la duda sobre las tapas cambiadas invalida las opciones, no el conteo del terminado', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'Volví a mirar y no estoy seguro de cuántas tapas cambié. Todavía no anotes un número; voy a contarlas otra vez.';
  const pending = { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
    motivo: 'rosca deformada', lote: null, ubicacion: 'B12' };
  closeDraft = JSON.stringify({ orderId: 113, conforming: 1, materials: [], materialPending: pending,
    materialChoice: { target: 'pending', sku: pending.sku, producto: pending.producto,
      cantidad: 2, unidad: 'und', ubicacion: 'B12', options: [{ lote: 'QA-TAPA', ubicacion: 'B12' }] } });
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    const res = await invoke(action, phrase, { avance_materiales: {
      intencion: 'CANTIDAD_REPOSICION_POR_VERIFICAR', producto: 'tapas', evidencia: phrase,
    } }, phrase, true);
    assert.equal(res.body.ok, true, res.body.message);
    assert.match(res.body.mensaje, /¿Cuántas und de TAPA[^?]+repusiste\?/u);
    assert.doesNotMatch(res.body.mensaje, /producto terminado|elige lote|confirmo cierre/iu);
    assert.equal(res.body.context.inventory_changed, false);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.conforming, 1);
    assert.equal(draft.materialPending.cantidad, null);
    assert.equal(draft.materialPending.lote, null);
    assert.equal(draft.materialPending.quantityNeedsVerification, true);
    assert.equal(draft.materialChoice, null);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('log 23854: no dejar vigente el lote de B12 con cantidad de tapas por verificar', async t => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const material = { producto_id: 6, unidad: 'und', sku: '00003-TPGG', nombre: 'TAPA TARRO GRANDE GRIS x 120' };
  const pending = { sku: material.sku, producto: material.nombre, unidad: material.unidad,
    cantidad: 2, motivo: 'las originales tenían la rosca deformada', lote: null, ubicacion: 'B12' };
  const initial = { orderId: 113, conforming: 17, waste: 2, wasteClassified: true, reason: 'sello abierto',
    location: 'C7', materials: [], materialPending: pending, materialsAnswered: false, reviewShown: false,
    materialChoice: { target: 'pending', sku: pending.sku, producto: pending.producto, cantidad: 2,
      unidad: 'und', ubicacion: 'B12', page: 0, options: [{ lote: 'QA-LOTE-B12', ubicacion: 'B12' }] } };
  const stored = JSON.stringify(initial);
  const wrongCount = evidencia => ({ editar_borrador: true, aclarar: 'conteo_conformes', evidencia });
  const audio = 'Volví a mirar y no estoy seguro de cuántas tapas cambié. Todavía no anotes un número; voy a contarlas otra vez';
  const reset = (last = action, role = 'recepcion_cierre') => {
    user.rol_nombre = role;
    user.roles = [role];
    closeDraft = stored;
    closeDraftUserId = user.id;
    closeMaterial = material;
    lastWorkflowAction = last;
    writes.length = 0;
  };
  const assertNoInventory = () => assert.ok(!writes.some(({ sql }) => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(sql)));
  try {
    await t.test('el JSON equivocado se corrige por el objeto nombrado en el audio actual', async () => {
      reset();
      const decorated = `{name}="Prueba"\n[Wednesday, December 2, 2026 17:50:49]: ${audio}`;
      const { body } = await invoke(action, decorated, wrongCount(audio), audio, true);
      assert.equal(body.ok, true, body.mensaje);
      assert.match(body.mensaje, /cuántas.*tapa[^?]*repusiste/iu);
      assert.doesNotMatch(body.mensaje, /producto terminado|elige lote|confirmo cierre/iu);
      assert.equal(body.context.close_material_intent, 'CANTIDAD_REPOSICION_POR_VERIFICAR');
      assert.equal(body.context.inventory_changed, false);
      const { materialPending, materialChoice, lotValidationMessage, ...draft } = JSON.parse(closeDraft);
      const { materialPending: _pending, materialChoice: _options, ...unchanged } = initial;
      assert.deepEqual(draft, unchanged);
      assert.equal(materialChoice, null);
      assert.equal(materialPending.quantityNeedsVerification, true);
      assert.equal(materialPending.cantidad, null);
      assert.equal(materialPending.lote, null);
      assert.equal(materialPending.ubicacion, 'B12');
      assert.equal(materialPending.motivo, pending.motivo);
      assertNoInventory();

      const previous = closeDraft;
      const selection = 'opción 1';
      const stale = await invoke(action, selection, { avance_materiales: {
        intencion: 'ELEGIR_LOTE_REPOSICION', opcion: 1, evidencia: selection,
      } });
      assert.equal(stale.body.ok, false);
      assert.equal(closeDraft, previous);
      assertNoInventory();

      await invoke(action, 'Confirmo cierre OP ID 113');
      assert.equal(closeDraft, previous, 'no se puede cerrar si la cantidad del insumo está por verificar');
      assertNoInventory();
    });

    for (const [name, text] of [
      ['conteo del terminado con mención incidental de las tapas', 'No sé cuántas quedaron conformes. Las tapas ya las comprobé.'],
      ['duda de lote, no de cantidad', 'Sé que fueron dos tapas. No estoy seguro del lote de las tapas.'],
      ['dudas de ambos conteos', 'No sé cuántas tapas cambié. Tampoco sé cuántas quedaron conformes.'],
      ['mención del insumo fuera del fragmento de duda', 'No sé cuántas quedaron bien. Con las tapas no hay ningún cambio.'],
    ]) await t.test(name, async () => {
      reset();
      await invoke(action, text, wrongCount(text), text, true);
      assert.equal(closeDraft, stored);
      assertNoInventory();
    });

    await t.test('un fragmento del modelo no oculta una duda del terminado en el audio completo', async () => {
      reset();
      const fragment = 'No sé cuántas tapas cambié';
      const text = `${fragment}. Tampoco sé cuántas quedaron conformes.`;
      await invoke(action, text, wrongCount(fragment), text, true);
      assert.equal(closeDraft, stored);
      assertNoInventory();
    });

    await t.test('una referencia a otra OP no puede invalidar la propuesta de la OP 113', async () => {
      reset();
      const text = `Para la OP ID 112: ${audio}`;
      await invoke(action, text, wrongCount(audio), text, true);
      assert.equal(closeDraft, stored);
      assertNoInventory();
    });

    for (const [name, last, role, transport] of [
      ['recepción como flujo más reciente', 'AVANZAR_RECEPCION_GUIADA_OC', 'recepcion_cierre', audio],
      ['alistador sin permiso de cierre', action, 'alistador', audio],
      ['evidencia generada por el modelo que no está en el audio', action, 'recepcion_cierre', 'Verifica el borrador'],
    ]) await t.test(name, async () => {
      reset(last, role);
      await invoke(action, audio, wrongCount(audio), transport, true);
      assert.equal(closeDraft, stored);
      assertNoInventory();
    });
  } finally {
    closeDraft = null;
    closeMaterial = null;
    lastWorkflowAction = null;
    user.rol_nombre = 'admin';
    delete user.roles;
  }
});

test('log 23614: una cantidad de tapas dudosa no queda disponible para elegir lote o cerrar', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'Me equivoqué con la cantidad de tapas que repuse. Todavía no sé cuántas fueron; voy a contarlas y te aviso.';
  const hold = { intencion: 'CANTIDAD_REPOSICION_POR_VERIFICAR', producto: 'tapas', evidencia: phrase };
  const pending = { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
    motivo: 'ruptura', lote: null, ubicacion: null, damageReport: true, replacementDecision: true, discardedOrigin: 'A8' };
  const previous = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true, reason: 'empaque deformado', location: 'C2',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: pending, materialChoice: null };
  const initial = JSON.stringify(previous);
  const stockRead = () => writes.some(entry => /FROM stock s JOIN lots l ON BINARY/u.test(entry.sql));
  const inventoryWritten = () => writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql));
  lastWorkflowAction = action;
  try {
    for (const [selectedAction, params, source] of [
      [action, { avance_materiales: hold }, undefined],
      [action, { editar_borrador: true, evidencia: phrase, aclarar: 'conteo_conformes' }, 'conteo_conformes'],
      ['MODO_CHARLA', { texto: '¿Cuántas quedaron conformes?' }, 'MODO_CHARLA'],
    ]) {
      writes.length = 0;
      closeDraft = initial;
      const res = await invoke(selectedAction, phrase, params, phrase, true, phrase);
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.close_material_intent, hold.intencion);
      assert.equal(res.body.context.close_action_recovery, source);
      assert.match(res.body.mensaje, /¿Cuántas und de TAPA[^?]+repusiste\?/u);
      assert.doesNotMatch(res.body.mensaje, /producto terminado|elige lote|confirmo cierre/u);
      assert.deepEqual(JSON.parse(closeDraft), { ...previous, lotValidationMessage: null,
        materialPending: { ...pending, cantidad: null, quantityNeedsVerification: true } });
      assert.equal(stockRead(), false);
      assert.equal(inventoryWritten(), false);
    }

    const held = closeDraft;
    for (const [text, params] of [
      ['opción 1', {}],
      ['Confirmo cierre OP ID 103', {}],
      ['Ya vi que las tapas fueron de A18', { avance_materiales: { intencion: 'BUSCAR_LOTES', ubicacion: 'A18',
        evidencia: 'Ya vi que las tapas fueron de A18' } }],
      ['Verifiqué que las tapas salieron del lote ACC-260910-TPBI', { avance_materiales: { intencion: 'DECIDIR_REPOSICION',
        confirmacion_reposicion: true, lote_reposicion: 'ACC-260910-TPBI', evidencia: 'Verifiqué que las tapas salieron del lote ACC-260910-TPBI' } }],
    ]) {
      writes.length = 0;
      const blocked = await invoke(action, text, params);
      assert.doesNotMatch(blocked.body.mensaje, /elige lote|Resumen para confirmar/u);
      assert.equal(closeDraft, held);
      assert.equal(stockRead(), false);
      assert.equal(inventoryWritten(), false);
    }

    const counted = 'Ya comprobé: repuse tres tapas';
    const resumed = await invoke(action, counted, { avance_materiales: {
      intencion: 'CORREGIR_REPOSICION_PENDIENTE', producto: 'tapas', cantidad: 3, evidencia: counted,
    } });
    assert.equal(resumed.body.ok, true, resumed.body.message);
    assert.match(resumed.body.mensaje, /verifica el origen/u);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.materialPending.cantidad, 3);
    assert.equal(draft.materialPending.quantityNeedsVerification, undefined);
    assert.equal(draft.materialPending.discardedOrigin, 'A8');
    assert.equal(draft.materialChoice, null);
    assert.equal(draft.materialPending.lote, null);
    assert.equal(inventoryWritten(), false);

    const known = 'Repuse dos tapas, esa es la cantidad. No sé el lote.';
    closeDraft = initial;
    await invoke(action, known, { editar_borrador: true, evidencia: known, aclarar: 'conteo_conformes' });
    assert.equal(closeDraft, initial);
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('log 23620: una llave sobrante permite consultar el nuevo origen solo con cantidad y origen comprobados', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const phrase = 'Ya comprobé de dónde salieron las tres tapas que repuse: las saqué de A18. Todavía no sé cuál era el lote. ¿Qué lotes puedo revisar en A18?';
  const pending = { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 3,
    motivo: 'ruptura', lote: null, ubicacion: null, damageReport: true, replacementDecision: true, discardedOrigin: 'A8' };
  const previous = { orderId: 103, conforming: 8, waste: 2, wasteClassified: true, reason: 'empaque deformado', location: 'C2',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: pending, materialChoice: null };
  const option = { lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' };
  const send = (text, location) => {
    const reposicion = { intencion: 'BUSCAR_LOTES', ubicacion: location, evidencia: text };
    const info = JSON.stringify({ kw: 'g0m@s', '@ction': action, body: text, text, query: text,
      params: { reporte_cierre: { reposicion } } }) + '}';
    return invoke(action, text, {}, text, true, text, { body: { info } });
  };
  const inventoryWritten = () => writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql));
  lastWorkflowAction = action;
  closeLotOptions = [option, { lote: 'Q1123-TPBI', ubicacion: 'A8', disponible: 30 }];
  inactiveCloseLocation = 'Z99';
  try {
    for (const text of [phrase, phrase.replaceAll('A18', 'A 18')]) {
      writes.length = 0;
      closeDraft = JSON.stringify(previous);
      const res = await send(text, 'A18');
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.close_json_recovery, 'trailing-brace');
      assert.equal(res.body.context.close_material_recovery, 'verified-new-lot-origin');
      assert.equal(res.body.context.inventory_changed, false);
      assert.match(res.body.mensaje, /Reposición: 3 und[\s\S]*132467CA/u);
      assert.doesNotMatch(res.body.mensaje, /Q1123-TPBI|confirmo cierre/u);
      const draft = JSON.parse(closeDraft);
      assert.deepEqual(draft.materials, []);
      assert.equal(draft.materialPending.cantidad, 3);
      assert.equal(draft.materialPending.ubicacion, 'A18');
      assert.equal(draft.materialPending.lote, null);
      assert.equal(draft.materialPending.discardedOrigin, undefined);
      assert.deepEqual(draft.materialChoice.options, [option]);
      assert.equal(inventoryWritten(), false);
    }

    for (const [text, location, materialPending = pending] of [
      ['No sé si las saqué de A18', 'A18'],
      ['Las saqué de A18 o de A14', 'A18'],
      ['Muéstrame opciones en A18', 'A18'],
      ['Ya verifiqué: las saqué de A8', 'A8'],
      ['Ya verifiqué: las saqué de Z99', 'Z99'],
      [phrase, 'A18', { ...pending, cantidad: null, quantityNeedsVerification: true }],
      [phrase, 'A18', { ...pending, cantidad: 0 }],
      [phrase, 'A18', { ...pending, discardedOrigin: undefined }],
    ]) {
      const initial = JSON.stringify({ ...previous, materialPending });
      closeDraft = initial;
      writes.length = 0;
      const res = await send(text, location);
      assert.equal(res.body.ok, false, text);
      assert.equal(closeDraft, initial);
      assert.ok(!writes.some(entry => /FROM stock s JOIN lots l ON BINARY/u.test(entry.sql)));
      assert.equal(inventoryWritten(), false);
    }
  } finally {
    lastWorkflowAction = null;
    closeLotOptions = null;
    inactiveCloseLocation = null;
    closeDraft = null;
  }
});

test('confirmar una versión anterior del cierre se rechaza antes de mover inventario', async () => {
  const { closeProductionOrder } = require('../api/_lib/production-close');
  const firstReview = { orderId: 101, conforming: 2, waste: 0, location: 'C2',
    materials: [], materialsAnswered: true, reviewShown: true };
  closeDraft = JSON.stringify({ ...firstReview, location: 'C1' });
  writes.length = 0;
  try {
    await assert.rejects(closeProductionOrder({ orderId: 101, qtyReal: 2, qtyWaste: 0,
      locationCode: 'C2', materialsReplaced: [], userId: user.id, draftSnapshot: firstReview }),
    /borrador de cierre cambió/u);
    assert.ok(writes.some(entry => /FROM produccion_cierre_borradores[\s\S]*FOR UPDATE/u.test(entry.sql)));
    assert.ok(!writes.some(entry => /^\s*(?:INSERT|UPDATE)/u.test(entry.sql)));
  } finally {
    closeDraft = null;
  }
});

test('la no reposición general se lee del mensaje literal con parámetros vacíos', async () => {
  const original = JSON.stringify({ orderId: 101, conforming: 2, waste: 0,
    wasteClassified: true, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false });
  const action = 'CERRAR_ORDEN_PRODUCCION';
  lastWorkflowAction = action;
  writes.length = 0;
  try {
    for (const phrase of ['No repuse material', 'No repuse ningún insumo', 'No repusimos nada']) {
      closeDraft = original;
      const result = await invoke(action, phrase, {}, phrase, true);
      assert.equal(result.body.ok, true);
      assert.match(result.body.mensaje, /Resumen para confirmar/u);
      assert.match(result.body.mensaje, /Insumos repuestos[\s\S]*Ninguno/u);
      const draft = JSON.parse(closeDraft);
      assert.equal(draft.orderId, 101);
      assert.equal(draft.materialsAnswered, true);
      assert.equal(draft.reviewShown, true);
      assert.equal(draft.location, 'C2');
      assert.deepEqual(draft.materials, []);
    }
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('una ubicación negada mal clasificada como confirmación de alistamiento no inicia la OP', async () => {
  writes.length = 0;
  closeDraft = null;
  const res = await invoke('CONFIRMAR_MATERIALES_PRODUCCION',
    'los dos no estaban en la ubicación a 11 estaban en la ubicación a 10',
    { id_orden: 110 });
  assert.equal(res.statusCode, 200);
  assert.match(res.body.mensaje, /Indica la OP que vas a alistar/u);
  assert.ok(!writes.some(entry => /UPDATE stock|UPDATE lots|UPDATE ordenes_produccion|INSERT INTO movimientos/u.test(entry.sql)));
});

test('una corrección después del resumen de cierre conserva ese contexto aunque BBC diga alistamiento', async () => {
  writes.length = 0;
  lastWorkflowAction = 'CERRAR_ORDEN_PRODUCCION';
  closeDraft = JSON.stringify({ orderId: 101, conforming: 3, waste: 0,
    wasteClassified: true, reason: null, location: 'C2', materials: [],
    materialsAnswered: false, materialPending: null, reviewShown: false,
    candidateOrderId: null });
  try {
    const res = await invoke('CONFIRMAR_MATERIALES_PRODUCCION',
      'corrección, la ubicación del terminado es C2', { id_orden: 101 });
    assert.equal(res.statusCode, 200);
    assert.match(res.body.mensaje, /OP ID 101 — cierre en borrador/u);
    assert.doesNotMatch(res.body.mensaje, /Revisa el alistamiento/u);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE lots|UPDATE ordenes_produccion/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('un número de lote repetido después de guardarlo vuelve al resumen aunque BBC diga modo charla', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 115, conforming: 2, waste: 0,
    wasteClassified: true, reason: null, location: 'C2', materials: [],
    materialsAnswered: true, materialPending: null, materialChoice: null,
    reviewShown: true, candidateOrderId: null });
  try {
    const res = await invoke('MODO_CHARLA', 'opción 2', {
      texto: '¿A qué lote o partida te refieres con «opción 2»?',
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.body.mensaje, /OP ID 115 — cierre en borrador/u);
    assert.match(res.body.mensaje, /Resumen para confirmar/u);
    assert.doesNotMatch(res.body.mensaje, /¿A qué lote o partida/u);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE lots|UPDATE ordenes_produccion/u.test(entry.sql)));
  } finally {
    closeDraft = null;
  }
});

test('el webhook mantiene OP y partida entre el resumen y la corrección de alistamiento', async () => {
  writes.length = 0;
  closeDraft = null;
  pickReview = null;
  pickAllocations = [{ id: 501, produccion_material_id: 10, stock_id: 11,
    lote: 'R5-260923-TRP', ubicacion_id: 1, cantidad_reservada: 7,
    producto_id: 6, unidad: 'und', bodega_id: 1, sku: '00006-TRP',
    producto: 'TARRO CUADRADO x 60', ubicacion: 'A11' }];
  try {
    const preview = await invoke('MODO_CHARLA', 'Revisa materiales OP ID 110');
    assert.match(preview.body.mensaje, /Revisa el alistamiento de OP ID 110/u);
    assert.match(preview.body.mensaje, /de donde recoges el material/u);
    assert.equal(pickReview.orderId, 110);
    lastWorkflowAction = 'CONFIRMAR_MATERIALES_PRODUCCION';
    const correction = await invoke('MODO_CHARLA', 'corrección: partida 1, ubicación A10');
    assert.match(correction.body.mensaje, /elige el lote/u);
    assert.equal(pickAllocations[0].stock_id, 11);
    user.rol_nombre = 'alistador';
    user.roles = ['alistador'];
    const choice = await invoke('CERRAR_ORDEN_PRODUCCION', 'opción 2', {
      editar_borrador: true, evidencia: 'opción 2', aclarar: 'lote',
    });
    assert.match(choice.body.mensaje, /Corrección aplicada a la partida 1/u);
    assert.match(choice.body.mensaje, /ubicación: A10/u);
    assert.match(choice.body.mensaje, /Lote: R7-260927-TRP/u);
    assert.equal(pickAllocations[0].stock_id, 13);
    assert.ok(!writes.some(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
    assert.ok(!writes.some(entry => /UPDATE stock\s+SET cantidad = cantidad -|UPDATE ordenes_produccion\s+SET fase/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('MODO_CHARLA no impone partida si «cambiar lote de tarros» identifica una sola del alistamiento', async () => {
  writes.length = 0;
  closeDraft = null;
  pickReview = null;
  pickAllocations = [{ id: 501, produccion_material_id: 10, stock_id: 11,
    lote: 'R5-260923-TRP', ubicacion_id: 1, cantidad_reservada: 7,
    producto_id: 6, unidad: 'und', bodega_id: 1, sku: '00006-TRP',
    producto: 'TARRO CUADRADO x 60', ubicacion: 'A11' }];
  try {
    await invoke('MODO_CHARLA', 'Revisa materiales OP ID 110');
    lastWorkflowAction = 'CONFIRMAR_MATERIALES_PRODUCCION';
    const correction = await invoke('MODO_CHARLA', 'Cambiar lote de tarros', {
      texto: '¿Qué partida de tarros quieres corregir? Indica el número de partida.',
    });
    assert.equal(correction.statusCode, 200);
    assert.match(correction.body.mensaje, /Partida 1: TARRO CUADRADO/u);
    assert.match(correction.body.mensaje, /Lote R8-260928-TRP/u);
    assert.doesNotMatch(correction.body.mensaje, /Qué partida de tarros/u);
    assert.equal(pickAllocations[0].stock_id, 11);
  } finally {
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('el webhook conserva la aclaración, muestra un lote único y descarta el número tras cancelar', async () => {
  writes.length = 0;
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  closeDraft = null;
  pickReview = null;
  pickAllocations = [
    { id: 501, produccion_material_id: 10, stock_id: 11, lote: 'R5-260923-TRP', ubicacion_id: 1,
      cantidad_reservada: 1, producto_id: 6, unidad: 'und', bodega_id: 1, sku: '00006-TRP',
      producto: 'TARRO CUADRADO x 60', ubicacion: 'A11' },
    { id: 502, produccion_material_id: 10, stock_id: 12, lote: 'R5-260923-TRP', ubicacion_id: 2,
      cantidad_reservada: 2, producto_id: 6, unidad: 'und', bodega_id: 1, sku: '00006-TRP',
      producto: 'TARRO CUADRADO x 60', ubicacion: 'A10' },
  ];
  try {
    await invoke('CONFIRMAR_MATERIALES_PRODUCCION', 'Revisa materiales OP ID 121');
    lastWorkflowAction = 'CONFIRMAR_MATERIALES_PRODUCCION';
    const reply = text => invoke('CERRAR_ORDEN_PRODUCCION', text, { editar_borrador: true, evidencia: text });
    const unclear = await reply('Los tarros no están donde dice. ¿De dónde más saco?');
    assert.match(unclear.body.mensaje, /tiene 2 partidas/u);
    const locations = await reply('Los dos tarros que tengo que recoger juntos');
    assert.match(locations.body.mensaje, /Partida 2: TARRO CUADRADO/u);
    assert.match(locations.body.mensaje, /Única alternativa: A11 \| lote R8-260928-TRP/u);
    assert.match(locations.body.mensaje, /«Confirmo el cambio»/u);
    const lot = await reply('1');
    assert.match(lot.body.mensaje, /Única alternativa: A11 \| lote R8-260928-TRP/u);
    assert.match(lot.body.mensaje, /Aún no cambié la reserva/u);
    const cancel = await reply('Todavía no sé cuál es, no me cambies nada');
    assert.match(cancel.body.mensaje, /No cambié nada/u);
    assert.equal(pickReview.choice, null);
    const stale = await reply('opción 1');
    assert.match(stale.body.mensaje, /No hay una selección vigente/u);
    const staleChange = await reply('Confirmo el cambio');
    assert.match(staleChange.body.mensaje, /No hay un cambio pendiente/u);
    assert.equal(pickAllocations[1].stock_id, 12);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE ordenes_produccion|INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('el webhook toma la intención estructurada de BBC solo con rol, texto y revisión válidos', async () => {
  writes.length = 0;
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  pickReview = null;
  pickAllocations = [{ id: 501, produccion_material_id: 10, stock_id: 11, lote: 'R5-260923-TRP',
    ubicacion_id: 1, cantidad_reservada: 7, producto_id: 6, unidad: 'und', bodega_id: 1,
    sku: '00006-TRP', producto: 'TARRO CUADRADO x 60', ubicacion: 'A11' }];
  try {
    const action = 'CONFIRMAR_MATERIALES_PRODUCCION';
    const text = '¿Dónde consigo otros tarros?';
    const intent = { tipo: 'OTRA_UBICACION', producto: 'tarros', evidencia: text };
    const opts = { intencion_alistamiento: intent };
    await invoke(action, 'Revisa materiales OP ID 121');
    lastWorkflowAction = 'CERRAR_ORDEN_PRODUCCION';
    const wrongContext = await invoke(action, text, opts);
    assert.equal(wrongContext.body.error, 'PICK_REVIEW_REQUIRED');
    const summaryText = 'Enséñame qué quedó reservado para la OP 121';
    const summary = await invoke(action, summaryText,
      { intencion_alistamiento: { tipo: 'ACLARAR', evidencia: summaryText } });
    assert.match(summary.body.mensaje, /Este es el resumen de las reservas/u);
    assert.doesNotMatch(summary.body.mensaje, /Qué material quieres corregir/u);
    assert.equal(summary.body.context.picking_intent.kind, 'clarify');
    assert.equal(summary.body.context.picking_intent.resolved_kind, 'review');
    lastWorkflowAction = action;
    for (const question of ['¿Qué tengo que recoger?', 'Pásame lo que toca sacar del rack']) {
      const review = await invoke(action, question,
        { intencion_alistamiento: { tipo: 'VER_RESUMEN', evidencia: question } });
      assert.equal(review.body.ok, true, review.body.mensaje);
      assert.match(review.body.mensaje, /alistamiento de OP ID 121/u);
      assert.match(review.body.mensaje, /Materiales reservados/u);
      assert.deepEqual(review.body.context.picking_intent, { source: 'BBC_STRUCTURED', kind: 'review' });
      assert.equal(review.body.context.inventory_changed, false);
    }
    const askMaterial = '¿De dónde saco eso entonces?';
    const clarification = await invoke(action, askMaterial,
      { intencion_alistamiento: { tipo: 'ACLARAR', evidencia: askMaterial } });
    assert.match(clarification.body.mensaje.split('\n')[0], /¿Qué material quieres corregir\?/u);
    assert.doesNotMatch(clarification.body.mensaje, /Materiales reservados|Confirmo materiales/u);
    const wrongAction = await invoke('CERRAR_ORDEN_PRODUCCION', text, opts);
    assert.equal(wrongAction.body.ok, false);
    const invented = await invoke(action, text, { intencion_alistamiento: { ...intent, producto: 'tapas' } });
    assert.equal(invented.body.ok, false);
    const proposed = await invoke(action, text, opts);
    assert.equal(proposed.body.ok, true, proposed.body.mensaje);
    assert.equal(proposed.body.context.picking_intent.source, 'BBC_STRUCTURED');
    assert.match(proposed.body.mensaje, /Para la ubicación A10, elige el lote/u);
    assert.equal(pickAllocations[0].stock_id, 11);
    user.rol_nombre = 'consulta';
    user.roles = ['consulta'];
    const denied = await invoke(action, text, opts);
    assert.equal(denied.body.error, 'RBAC_DENIED');
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE ordenes_produccion|INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('la aclaración de BBC con campos de otro borrador conserva el alistamiento vigente', async () => {
  writes.length = 0;
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  const action = 'CONFIRMAR_MATERIALES_PRODUCCION';
  const text = 'No encuentro las tapas ni los tarros. ¿Dónde más puedo mirar?';
  const params = { editar_borrador: true, aclarar: 'valor' };
  lastWorkflowAction = action;
  pickAllocations = [{ id: 501, produccion_material_id: 10, stock_id: 11, lote: 'R5-260923-TRP',
    ubicacion_id: 1, cantidad_reservada: 2, producto_id: 6, unidad: 'und', bodega_id: 1,
    sku: '00006-TRP', producto: 'TARRO CUADRADO x 60', ubicacion: 'A11' }];
  pickReview = { userId: user.id, orderId: 121, hash: 'review-121',
    choice: JSON.stringify({ kind: 'lot', expiresAt: Date.now() + 60000 }) };
  const original = pickReview;
  try {
    const clarified = await invoke(action, text, params);
    assert.match(clarified.body.mensaje, /Qué material quieres revisar primero/u);
    assert.equal(clarified.body.context.picking_intent.source, 'BBC_DRAFT_CLARIFICATION');
    assert.equal(clarified.body.context.inventory_changed, false);
    assert.equal(pickReview, original);
    assert.equal((await invoke(action, text, params, 'Otro mensaje')).body.ok, false);
    lastWorkflowAction = 'AVANZAR_RECEPCION_GUIADA_OC';
    assert.equal((await invoke(action, text, params)).body.ok, false);
    lastWorkflowAction = action;
    pickReview = null;
    assert.equal((await invoke(action, text, params)).body.ok, false);
    user.rol_nombre = 'consulta';
    user.roles = ['consulta'];
    pickReview = original;
    assert.equal((await invoke(action, text, params)).body.ok, false);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE ordenes_produccion|INSERT INTO produccion_alistamiento_revisiones|INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('el webhook retoma las opciones nombradas aunque BBC clasifique la respuesta corta como charla o stock', async () => {
  writes.length = 0;
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  pickReview = null;
  pickAllocations = [{ id: 501, produccion_material_id: 10, stock_id: 11, lote: 'R5-260923-TRP',
    ubicacion_id: 1, cantidad_reservada: 2, producto_id: 6, unidad: 'und', bodega_id: 1,
    sku: '00006-TRP', producto: 'TARRO CUADRADO x 60', ubicacion: 'A11' },
  { id: 502, produccion_material_id: 11, stock_id: 21, lote: 'L-TAPA', ubicacion_id: 3,
    cantidad_reservada: 2, producto_id: 1, unidad: 'und', bodega_id: 1, sku: '00001-TPBI',
    producto: 'TAPA TARRO CUADRADO BLANCO', ubicacion: 'A8' }];
  const action = 'CONFIRMAR_MATERIALES_PRODUCCION';
  const text = 'No encuentro las tapas ni los tarros. ¿Dónde más puedo mirar?';
  const open = () => invoke(action, text, { editar_borrador: true, aclarar: 'valor' });
  try {
    await invoke(action, 'Revisa materiales OP ID 121');
    lastWorkflowAction = action;
    const question = await open();
    assert.match(question.body.mensaje.split('\n')[0], /«tapas» o «tarros»/u);
    assert.doesNotMatch(question.body.mensaje, /OP-\d|Materiales reservados|Confirmo materiales/u);
    lastWorkflowAction = 'AVANZAR_RECEPCION_GUIADA_OC';
    assert.notEqual((await invoke('MODO_CHARLA', 'tarros')).body.context?.picking_intent?.kind, 'material-reply');
    lastWorkflowAction = action;
    const tarros = await invoke('MODO_CHARLA', 'tarros');
    assert.equal(tarros.body.context.picking_intent.kind, 'material-reply');
    assert.match(tarros.body.mensaje, /TARRO CUADRADO x 60/u);
    assert.match(tarros.body.mensaje, /OP ID 121/u);
    await open();
    const tapas = await invoke('CONSULTAR_STOCK_MATERIA_PRIMA', 'tapas');
    assert.equal(tapas.body.context.picking_intent.kind, 'material-reply');
    assert.match(tapas.body.mensaje, /TAPA TARRO CUADRADO BLANCO/u);
    assert.match(tapas.body.mensaje, /OP ID 121/u);
    await open();
    pickReview.choice = JSON.stringify({ ...JSON.parse(pickReview.choice), expiresAt: Date.now() - 1 });
    const expired = await invoke('MODO_CHARLA', 'tarros');
    assert.match(expired.body.mensaje, /Esa selección ya no está vigente/u);
    assert.doesNotMatch(expired.body.mensaje, /Ubicación A10/u);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE ordenes_produccion|INSERT INTO kardex/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('una consulta de reparto con el JSON de borrador equivocado conserva la OP, la partida y las reservas', async () => {
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  pickReview = null;
  pickAllocations = [1, 2, 3].map(part => ({ id: 500 + part, produccion_material_id: 10,
    stock_id: 11 + part, lote: `L-TAPA-${part}`, ubicacion_id: 2, cantidad_reservada: 2,
    producto_id: 1, unidad: 'und', bodega_id: 1, sku: '00001-TPBI', producto: 'TAPA TARRO BLANCO', ubicacion: 'A8' }));
  const action = 'CONFIRMAR_MATERIALES_PRODUCCION';
  const text = 'De las dos tapas de la partida 3 solo encontré una. La otra tendría que recogerla en otro lugar. ¿Cómo puedo repartir la partida sin cambiar todavía la reserva?';
  const legacyFields = { editar_borrador: true, aclarar: 'partida' };
  try {
    await invoke(action, 'Revisa materiales OP ID 121');
    lastWorkflowAction = action;
    const before = structuredClone([pickAllocations, pickReview]);
    writes.length = 0;
    const preview = await invoke(action, text, legacyFields, text, true);
    assert.equal(preview.body.context.picking_intent.kind, 'split-inquiry');
    assert.match(preview.body.mensaje.split('\n')[0], /partida 3/u);
    assert.match(preview.body.mensaje, /2 und \| A8 \| lote L-TAPA-3/u);
    assert.match(preview.body.mensaje, /\*OP 121\*/u);
    assert.doesNotMatch(preview.body.mensaje, /Elige el borrador|Confirmo materiales|L-TAPA-1/u);
    const indirect = 'De la partida 3 solo encontré una tapa en A8. ¿Puedo completar con otra del mismo modelo si la encuentro en otro rack?';
    for (const question of [text, indirect]) {
      const structured = await invoke(action, question,
        { intencion_alistamiento: { tipo: 'CONSULTAR_REPARTO', evidencia: question, partida: 3 } }, question, true);
      assert.equal(structured.body.ok, true, structured.body.mensaje);
      assert.deepEqual(structured.body.context.picking_intent, { source: 'BBC_STRUCTURED', kind: 'split-inquiry' });
      assert.match(structured.body.mensaje, /partida 3[\s\S]*2 und \| A8 \| lote L-TAPA-3/u);
      assert.equal(structured.body.context.inventory_changed, false);
    }
    const narrative = '¿Podemos dividir la partida 3?';
    assert.equal((await invoke('MODO_CHARLA', narrative)).body.context.picking_intent.kind, 'split-inquiry');
    lastWorkflowAction = 'AVANZAR_RECEPCION_GUIADA_OC';
    assert.equal((await invoke(action, text, legacyFields)).body.ok, false);
    lastWorkflowAction = action;
    user.id = 8;
    assert.match((await invoke(action, text, legacyFields)).body.mensaje, /Revisa primero/u);
    user.id = 7;
    user.rol_nombre = 'consulta';
    user.roles = ['consulta'];
    assert.equal((await invoke(action, text, legacyFields)).body.ok, false);
    assert.deepEqual([pickAllocations, pickReview], before);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE ordenes_produccion|INSERT INTO kardex|INSERT INTO produccion_alistamiento_revisiones/u.test(entry.sql)));
  } finally {
    user.id = 7;
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('la confirmación real prevalece sobre la búsqueda de BBC y solo usa la propuesta vigente y propia', async () => {
  writes.length = 0;
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  pickReview = null;
  pickAllocations = [{ id: 501, produccion_material_id: 10, stock_id: 12, lote: 'R5-260923-TRP',
    ubicacion_id: 2, cantidad_reservada: 2, producto_id: 6, unidad: 'und', bodega_id: 1,
    sku: '00006-TRP', producto: 'TARRO CUADRADO x 60', ubicacion: 'A10' }];
  const action = 'CONFIRMAR_MATERIALES_PRODUCCION';
  const search = '¿Dónde consigo otros tarros?';
  const mistaken = { intencion_alistamiento: { tipo: 'OTRA_UBICACION', producto: 'tarros', evidencia: search } };
  const reserveWrites = () => writes.filter(entry => /UPDATE stock SET reservada/u.test(entry.sql));
  const confirm = () => invoke(action, 'Confirmo el cambio', mistaken);
  try {
    await invoke(action, 'Revisa materiales OP ID 121');
    lastWorkflowAction = action;
    const absent = await confirm();
    assert.match(absent.body.mensaje, /No hay un cambio pendiente/u);
    const proposal = await invoke(action, search, mistaken);
    assert.match(proposal.body.mensaje, /Única alternativa: A11 \| lote R8-260928-TRP/u);
    const invented = await invoke(action, 'Confirmo el cambio', mistaken, 'Todavía no lo he revisado');
    assert.equal(invented.body.ok, false);
    user.id = 8;
    const notOwn = await confirm();
    assert.match(notOwn.body.mensaje, /No hay un cambio pendiente/u);
    user.id = 7;
    pickReview.choice = JSON.stringify({ ...JSON.parse(pickReview.choice), expiresAt: Date.now() - 1 });
    const expired = await confirm();
    assert.match(expired.body.mensaje, /No hay un cambio pendiente/u);
    assert.equal(reserveWrites().length, 0);
    await invoke(action, search, mistaken);
    const applied = await invoke(action, search, mistaken, 'Confirmo el cambio');
    assert.match(applied.body.mensaje, /Corrección aplicada a la partida 1/u);
    assert.equal(applied.body.context.picking_confirmation.source, 'USER_TEXT');
    assert.equal(pickAllocations[0].stock_id, 14);
    assert.equal(reserveWrites().length, 2);
    assert.match((await confirm()).body.mensaje, /No hay un cambio pendiente/u);
    assert.equal(reserveWrites().length, 2);
    assert.ok(!writes.some(entry => /UPDATE stock\s+SET cantidad\b|UPDATE ordenes_produccion|INSERT INTO kardex/u.test(entry.sql)));
  } finally {
    user.id = 7;
    user.rol_nombre = 'admin';
    delete user.roles;
    pickReview = null;
    pickAllocations = null;
    lastWorkflowAction = null;
  }
});

test('alistador con audio parcial de ubicación permanece en OP 111, no entra al cierre', async () => {
  writes.length = 0;
  user.rol_nombre = 'alistador';
  user.roles = ['alistador'];
  lastWorkflowAction = 'CERRAR_ORDEN_PRODUCCION';
  latestReleasedNotice = 111;
  pickReview = null;
  pickAllocations = [
    { id: 501, produccion_material_id: 10, stock_id: 11,
      lote: 'R10-260925-LINER', ubicacion_id: 14, cantidad_reservada: 1,
      producto_id: 35, unidad: 'und', bodega_id: 1, sku: '00035-LNTP60',
      producto: 'LINER TARRO x 60', ubicacion: 'A14' },
    { id: 502, produccion_material_id: 10, stock_id: 12,
      lote: 'AA-260929-01-LINER', ubicacion_id: 14, cantidad_reservada: 4,
      producto_id: 35, unidad: 'und', bodega_id: 1, sku: '00035-LNTP60',
      producto: 'LINER TARRO x 60', ubicacion: 'A14' },
  ];
  try {
    const res = await invoke('CERRAR_ORDEN_PRODUCCION', 'a10 y no de la a14');
    assert.equal(res.statusCode, 200);
    assert.match(res.body.mensaje, /En A14 hay varias partidas \(1 y 2\)/u);
    assert.match(res.body.mensaje, /OP ID 111/u);
    assert.doesNotMatch(res.body.mensaje, /No tienes permiso|cierre en borrador/u);
    assert.ok(!writes.some(entry => /UPDATE stock|UPDATE lots|UPDATE ordenes_produccion|INSERT INTO movimientos/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    lastWorkflowAction = null;
    latestReleasedNotice = null;
    pickReview = null;
    pickAllocations = null;
  }
});

test('un número de OP aclarado en conversación queda pendiente y sí continúa el cierre', async () => {
  writes.length = 0;
  closeDraft = null;
  const first = await invoke('CERRAR_ORDEN_PRODUCCION', 'Cerramos producción OCID 97', { id_orden: 97 });
  assert.match(first.body.mensaje, /¿Te refieres al cierre de \*OP ID 97\*/u);
  const second = await invoke('MODO_CHARLA', 'El 97', { texto: 'Repite el OP ID' });
  assert.match(second.body.mensaje, /OP ID 97/u);
  const third = await invoke('MODO_CHARLA', 'Sí', { texto: 'Entendido' });
  assert.match(third.body.mensaje, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.ok(!writes.some(entry => /UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('un reporte de material dañado continúa el cierre en curso sin registrar merma anticipada', async () => {
  writes.length = 0;
  closeDraft = null;
  await invoke('CERRAR_ORDEN_PRODUCCION', 'Cerramos producción OP ID 97', { id_orden: 97 });
  const res = await invoke('MODO_CHARLA', 'hubo merma de dos tapas por destrucción');
  assert.equal(res.statusCode, 200);
  assert.match(res.body.mensaje, /¿Repusiste 2 und de TAPA/u);
  assert.equal(JSON.parse(closeDraft).materialPending.sku, '00001-TPBI');
  assert.equal(JSON.parse(closeDraft).waste, null);
  assert.ok(!writes.some(entry => /INSERT INTO produccion_merma_borradores/u.test(entry.sql)));
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock/u.test(entry.sql)));
});

test('mensaje escrito «se dañaron 2 tapas por ruptura» continúa el cierre de OP 101', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 101, conforming: 3, waste: 0,
    wasteClassified: true, reason: null, location: 'C2', materials: [],
    materialsAnswered: false, materialPending: null, reviewShown: false,
    candidateOrderId: null });
  const res = await invoke('MODO_CHARLA', 'se dañaron 2 tapas por ruptura');
  assert.equal(res.statusCode, 200);
  assert.match(res.body.mensaje, /¿Repusiste 2 und de TAPA/u);
  const draft = JSON.parse(closeDraft);
  assert.equal(draft.orderId, 101);
  assert.equal(draft.materialPending.sku, '00001-TPBI');
  assert.equal(draft.materialPending.cantidad, 2);
  assert.equal(draft.materialPending.motivo, 'ruptura');
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('los dos contratos defectuosos de BuilderBot se recuperan sin aceptar una merma de PT ni ejecutar cierre', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const initial = JSON.stringify({ orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    location: 'C2', materials: [], materialsAnswered: true, materialPending: null, reviewShown: true });
  lastWorkflowAction = action;
  closeDraft = initial;
  writes.length = 0;
  try {
    const damaged = 'Se dañaron dos tapas por ruptura al envasar';
    const result = await invoke(action, damaged, { editar_borrador: true, evidencia: damaged,
      avance_cierre: { merma_pt: 2, motivo_merma_pt: 'ruptura al envasar' } }, damaged, true);
    assert.equal(result.body.context.close_material_recovery, 'material-not-finished-product');
    assert.match(result.body.mensaje, /¿Repusiste 2 und de TAPA/u);
    assert.equal(JSON.parse(closeDraft).waste, 0);
    assert.equal(JSON.parse(closeDraft).reviewShown, false);

    closeDraft = initial;
    const replaced = 'Repuse dos tapas del lote Q1123-TPBI, de A8, porque se partieron al envasar';
    const message = await invoke(action, replaced, { editar_borrador: true, evidencia: replaced,
      avance_materiales: { items: [{ producto: 'tapas', cantidad: 2, lote: 'Q1123-TPBI', ubicacion: 'A8', motivo: 'se partieron al envasar' }] } }, replaced, true);
    assert.equal(message.body.context.close_material_recovery, 'material-fields');
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.waste, 0);
    assert.equal(draft.materials[0].lote, 'Q1123-TPBI');
    assert.equal(draft.materials[0].cantidad, 2);
    assert.equal(draft.materials[0].ubicacion, 'A8');
    assert.equal(draft.materials.length, 1);
    const rejected = await invoke(action, 'Confirmo cierre OP ID 101', { editar_borrador: true,
      evidencia: 'Confirmo cierre OP ID 101', avance_materiales: { finalizar: true } });
    assert.equal(rejected.body.ok, false);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    closeDraft = null;
    lastWorkflowAction = null;
  }
});

test('el JSON de intención del LLM llega al borrador sin depender de frases y valida el mensaje original', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const initial = JSON.stringify({ orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    location: 'C2', materials: [], materialsAnswered: true, materialPending: null, reviewShown: true });
  lastWorkflowAction = action;
  closeDraft = initial;
  writes.length = 0;
  const phrase = 'Fue necesario usar dos tapas nuevas de A8, por la fisura';
  const params = { avance_materiales: { intencion: 'REGISTRAR_REPOSICION', items: [
    { producto: 'tapas', cantidad: 2, ubicacion: 'A8', motivo: 'fisura', evidencia: phrase },
  ] } };
  try {
    assert.equal((await invoke(action, phrase, params, 'No repuse material', true)).body.ok, false);
    assert.equal(closeDraft, initial);
    const result = await invoke(action, phrase, params, phrase, true);
    assert.equal(result.body.context.close_material_intent, 'REGISTRAR_REPOSICION');
    assert.equal(result.body.context.inventory_changed, false);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.materialPending.lote, null);
    assert.equal(draft.materialPending.ubicacion, 'A8');
    assert.equal(draft.reviewShown, false);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('si la IA clasifica el daño como REPORTE_MERMA, permanece en el cierre abierto', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 101, conforming: 3, waste: 0,
    wasteClassified: true, reason: null, location: 'C2', materials: [],
    materialsAnswered: false, materialPending: null, reviewShown: false,
    candidateOrderId: null });
  const res = await invoke('REPORTE_MERMA', 'se dañaron 2 tapas por ruptura', {
    id_item: '00001-TPBI', cantidad: 2, motivo: 'ruptura',
  });
  assert.match(res.body.mensaje, /¿Repusiste 2 und de TAPA/u);
  assert.equal(JSON.parse(closeDraft).materialPending.motivo, 'ruptura');
  assert.ok(!writes.some(entry => /INSERT INTO produccion_merma_borradores|INSERT INTO mermas|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('el webhook aplica la decisión de reponer del LLM aun sin lote y conserva la OP abierta', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  lastWorkflowAction = action;
  closeDraft = JSON.stringify({ orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    location: 'C2', materials: [], materialsAnswered: false, reviewShown: false, materialPending: {
      sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: null, damageReport: true, replacementDecision: null,
    } });
  writes.length = 0;
  try {
    const phrase = 'Sí, las repuse, pero no recuerdo el lote';
    const res = await invoke(action, phrase, { avance_materiales: { intencion: 'DECIDIR_REPOSICION',
      evidencia: phrase, confirmacion_reposicion: true } }, phrase, true);
    assert.equal(res.body.context.close_material_intent, 'DECIDIR_REPOSICION');
    assert.equal(res.body.context.inventory_changed, false);
    assert.doesNotMatch(res.body.mensaje, /¿Repusiste|confirmo cierre/u);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.orderId, 101);
    assert.equal(draft.materialPending.replacementDecision, true);
    assert.equal(draft.materialPending.lote, null);
    assert.equal(draft.reviewShown, false);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('un reporte mixto abre la OP literal y guarda lo declarado sin confirmar el cierre', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  lastWorkflowAction = null;
  closeDraft = null;
  writes.length = 0;
  const finished = 'quedaron dos buenas en C2 y una no conforme por sello roto';
  const material = 'puse una tapa nueva del lote Q1123-TPBI de A8 por fisura';
  const phrase = `OP ID 101: ${material}; del terminado ${finished}`;
  const params = { id_orden: 101, reporte_cierre: {
    terminado: { conformes: 2, merma_pt: 1, motivo_merma_pt: 'sello roto', ubicacion_pt: 'C2', evidencia: finished },
    reposicion: { intencion: 'REGISTRAR_REPOSICION', items: [
      { producto: 'tapa', cantidad: 1, motivo: 'fisura', lote: 'Q1123-TPBI', ubicacion: 'A8', evidencia: material },
    ] },
  } };
  try {
    const result = await invoke(action, phrase, params, phrase, true);
    assert.equal(result.body.context.close_report, true);
    assert.equal(result.body.context.inventory_changed, false);
    assert.match(result.body.mensaje, /Resumen para confirmar/u);
    assert.equal(JSON.parse(closeDraft).orderId, 101);
    assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
  } finally {
    lastWorkflowAction = null;
    closeDraft = null;
  }
});

test('audio mixto muestra el lote del insumo pendiente, aun con el formato doble del log 23572', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const pt = 'del producto terminado quedaron 8 buenas en C1 y ninguna salió dañada';
  const material = 'las dos tapas que ya te reporté las saqué de A18 pero no anoté el lote ¿cuáles puedo revisar ahí?';
  const ptFields = { conformes: 8, ubicacion_pt: 'C1', merma_pt: 0 };
  const lookup = { intencion: 'BUSCAR_LOTES', evidencia: material, ubicacion: 'A18' };
  const initial = JSON.stringify({ orderId: 103, conforming: 7, waste: 0, location: 'C1',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: {
      sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: null, damageReport: true, replacementDecision: true,
    } });
  lastWorkflowAction = action;
  closeLotOptions = [{ lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' },
    { lote: 'Q1123-TPBI', ubicacion: 'A8', disponible: 30 }];
  const legacy = phrase => ({ editar_borrador: true, evidencia: phrase, avance_cierre: ptFields, avance_materiales: lookup });
  const mixed = (evidencia, ubicacion = 'A18') => ({ reporte_cierre: {
    terminado: { ...ptFields, evidencia: pt }, reposicion: { ...lookup, evidencia, ubicacion },
  } });
  const audio = `${pt} ${material}`;
  const spaced = material.replace('de A18', 'a 18');
  try {
    for (const [phrase, params, recovered] of [
      [audio, mixed(material), false],
      [`${pt} ${spaced}`, mixed(spaced), false],
      [`${pt} ${spaced}`, mixed(spaced, 'A 18'), false],
      [audio, legacy(audio), true],
      [`${material} ${pt}`, legacy(`${material} ${pt}`), true],
    ]) {
      writes.length = 0;
      closeDraft = initial;
      const res = await invoke(action, phrase, params, phrase, true, phrase);
      assert.equal(res.body.ok, true, res.body.message);
      assert.equal(res.body.context.close_report, true);
      assert.equal(res.body.context.close_material_recovery, recovered ? 'mixed-lot-lookup' : undefined);
      assert.equal(res.body.context.inventory_changed, false);
      assert.match(res.body.mensaje, /132467CA/u);
      assert.doesNotMatch(res.body.mensaje, /Q1123-TPBI|confirmo cierre/u);
      const d = JSON.parse(closeDraft);
      assert.equal(d.conforming, 8);
      assert.equal(d.materialPending.cantidad, 2);
      assert.equal(d.materialPending.lote, null);
      assert.equal(d.materials.length, 0);
      assert.equal(d.reviewShown, false);
      assert.ok(!writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql)));
    }

    for (const params of [
      { ...legacy(audio), avance_cierre: { ...ptFields, conformes: 2 } },
      { ...legacy(audio), avance_materiales: { ...lookup, ubicacion: 'C1' } },
      { ...legacy(audio), confirmar_cierre: true },
    ]) {
      closeDraft = initial;
      const rejected = await invoke(action, audio, params, audio, true, audio);
      assert.equal(rejected.body.ok, false);
      assert.equal(closeDraft, initial);
    }
    for (const ambiguous of ['de 18', 'de A 180', 'a 18 pesos', 'a 18:30', 'a 18,5 gramos',
      'de 8 a 18', 'de A 18 o de B 18']) {
      writes.length = 0;
      closeDraft = initial;
      const clause = material.replace('de A18', ambiguous);
      const phrase = `${pt} ${clause}`;
      const rejected = await invoke(action, phrase, mixed(clause), phrase, true, phrase);
      assert.equal(rejected.body.ok, false, ambiguous);
      assert.match(rejected.body.message, /ubicación real/u, ambiguous);
      assert.equal(closeDraft, initial);
      assert.ok(!writes.some(entry => /FROM stock s JOIN lots l ON BINARY/u.test(entry.sql)));
    }

    closeDraft = initial;
    const spacedFinished = pt.replace('C1', 'C 1');
    const phrase = `${spacedFinished} ${spaced}`;
    const strict = mixed(spaced);
    strict.reporte_cierre.terminado.evidencia = spacedFinished;
    const rejected = await invoke(action, phrase, strict, phrase, true, phrase);
    assert.equal(rejected.body.ok, false);
    assert.match(rejected.body.message, /ubicación del terminado/u);
    assert.equal(closeDraft, initial);

    closeDraft = null;
    const explicit = `OP ID 103: ${audio}`;
    const missing = await invoke(action, explicit, { ...legacy(explicit), id_orden: 103 }, explicit, true, explicit);
    assert.equal(missing.body.ok, false);
    assert.equal(closeDraft, null);
  } finally {
    lastWorkflowAction = null;
    closeLotOptions = null;
    closeDraft = null;
  }
});

test('log 23578: una llave sobrante no mezcla ubicaciones y el JSON dudoso no cambia el borrador', async () => {
  const action = 'CERRAR_ORDEN_PRODUCCION';
  const pt = 'del producto terminado quedaron 8 buenas en C1 y ninguna salió dañada';
  const material = 'las dos tapas que ya te reporté las saqué de A18 pero no anoté el lote ¿cuáles puedo revisar ahí?';
  const phrase = `${pt} ${material}`;
  const params = { reporte_cierre: {
    terminado: { conformes: 8, ubicacion_pt: 'C1', merma_pt: 0, evidencia: pt },
    reposicion: { intencion: 'BUSCAR_LOTES', ubicacion: 'A18', evidencia: material },
  } };
  const pack = (data, text = phrase) => JSON.stringify({ kw: 'g0m@s', '@ction': action, priority: 'alta',
    body: text, text, query: text, params: data });
  const envelope = pack(params);
  const initial = JSON.stringify({ orderId: 103, conforming: 8, waste: 0, location: 'C1',
    materials: [], materialsAnswered: false, reviewShown: false, materialPending: {
      sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: null, damageReport: true, replacementDecision: true,
    } });
  const send = (info, text = phrase, kw = 'g0m@s') => invoke('MODO_CHARLA', text, {}, ` ${text}`, false, text, {
    headers: { 'x-builderbot-secret': undefined }, body: { info, kw },
  });
  lastWorkflowAction = action;
  closeLotOptions = [{ lote: '132467CA', ubicacion: 'A18', disponible: 250, vence: '2028-09-30' }];
  const changedInventory = () => writes.some(entry => /INSERT INTO (?:stock|lots|kardex|mermas)|UPDATE (?:stock|lots|ordenes_produccion)/u.test(entry.sql));
  try {
    closeDraft = initial;
    writes.length = 0;
    const res = await send(`${envelope}}`);
    assert.equal(res.body.ok, true, res.body.message);
    assert.equal(res.body.context.close_json_recovery, 'trailing-brace');
    assert.equal(res.body.context.inventory_changed, false);
    assert.match(res.body.mensaje, /132467CA/u);
    assert.doesNotMatch(res.body.mensaje, /confirmo cierre/u);
    const draft = JSON.parse(closeDraft);
    assert.equal(draft.location, 'C1');
    assert.equal(draft.materialChoice.ubicacion, 'A18');
    assert.equal(draft.materialPending.ubicacion, null);
    assert.equal(draft.materialPending.lote, null);
    assert.equal(changedInventory(), false);

    const overlapping = structuredClone(params);
    overlapping.reporte_cierre.reposicion.evidencia = phrase;
    overlapping.reporte_cierre.reposicion.ubicacion = 'C1';
    for (const [malformed, text] of [
      [`${envelope}}}`, phrase],
      [envelope.slice(0, -2), phrase],
      [`${envelope.replace('"ubicacion":"A18"', '"ubicacion":"C1","ubicacion":"A18"')}}`, phrase],
      [`${pack(params, 'mensaje distinto')}}`, phrase],
      [`${pack(overlapping)}}`, phrase],
      [`${pack({}, 'Confirmo cierre OP ID 103')}}`, 'Confirmo cierre OP ID 103'],
    ]) {
      closeDraft = initial;
      writes.length = 0;
      const res = await send(malformed, text);
      assert.equal(res.body.error, 'INVALID_CLOSE_ENVELOPE');
      assert.match(res.body.mensaje, /No cambié el borrador/u);
      assert.equal(closeDraft, initial);
      assert.ok(!writes.some(entry => /INSERT INTO produccion_cierre_borradores/u.test(entry.sql)));
      assert.equal(changedInventory(), false);
    }

    const inconsistent = structuredClone(params);
    inconsistent.reporte_cierre.reposicion.ubicacion = 'C1';
    closeDraft = initial;
    const wrongLocation = await send(`${pack(inconsistent)}}`);
    assert.equal(wrongLocation.body.ok, false);
    assert.match(wrongLocation.body.mensaje, /ubicación real/u);
    assert.equal(closeDraft, initial);

    const unauthorized = await send(`${envelope}}`, phrase, 'invalid');
    assert.match(unauthorized.body.mensaje, /Webhook no autorizado/u);
    assert.equal(closeDraft, initial);
  } finally {
    lastWorkflowAction = null;
    closeLotOptions = null;
    closeDraft = null;
  }
});

test('un borrador antiguo pregunta qué fue la merma y acepta el alias sin repetir OP ID', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 97, conforming: null, waste: 1, reason: null,
    location: null, materials: [], materialsAnswered: false, materialPending: null,
    reviewShown: false, candidateOrderId: null });
  const old = await invoke('CERRAR_ORDEN_PRODUCCION', 'cerrar OP ID 97', { id_orden: 97 });
  assert.match(old.body.mensaje, /¿Fue \*producto terminado\* o un \*insumo\*/u);
  const alias = await invoke('MODO_CHARLA', 'tapas');
  assert.equal(alias.statusCode, 200);
  assert.match(alias.body.mensaje, /¿Cuántas und de TAPA/u);
  assert.equal(JSON.parse(closeDraft).materialPending.cantidad, null);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('WhatsApp conserva el contexto y acepta sí con lote en el mismo mensaje', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 97, conforming: null, waste: null,
    reason: null, location: null, materials: [], materialsAnswered: false,
    reviewShown: false, candidateOrderId: null,
    materialPending: { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 2, motivo: 'destruccion', lote: null,
      ubicacion: null, damageReport: true, replacementDecision: null } });
  const res = await invoke('MODO_CHARLA', 'Sí, fueron sacadas del lote ACC-260910-TPBI');
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(closeDraft).materialPending, null);
  assert.equal(JSON.parse(closeDraft).materials[0].lote, 'ACC-260910-TPBI');
  assert.match(res.body.mensaje, /Insumo repuesto: 2 und/u);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('la lectura contextual de IA llega al cierre y el WMS valida el lote mencionado', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 97, conforming: null, waste: null,
    reason: null, location: null, materials: [], materialsAnswered: false,
    reviewShown: false, candidateOrderId: null,
    materialPending: { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 2, motivo: 'destruccion', lote: null,
      ubicacion: null, damageReport: true, replacementDecision: null } });
  const res = await invoke('MODO_CHARLA', 'Claro, las tomé de la partida ACC 260910 TPBI', {
    avance_materiales: { confirmacion_reposicion: true, lote_reposicion: 'ACC-260910-TPBI' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(closeDraft).materials[0].lote, 'ACC-260910-TPBI');
  assert.match(res.body.mensaje, /Insumo repuesto: 2 und/u);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('WhatsApp corrige por alias el lote de una partida ya resumida sin repetir OP ID', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 97, conforming: 2, waste: 0,
    reason: null, location: 'C2', materialsAnswered: true, materialPending: null,
    reviewShown: true, materials: [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      cantidad: 2, unidad: 'und', lote: 'ACC-260910-TPBI', motivo: 'destruccion' }] });
  const res = await invoke('MODO_CHARLA', 'correción, las 2 tapas salieron de R2-260920-TPBI', {
    avance_materiales: { correccion_lote: {
      producto: 'tapas', cantidad: 2, lote: 'R2-260920-TPBI',
    } },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(closeDraft).materials[0].lote, 'R2-260920-TPBI');
  assert.match(res.body.mensaje, /Lote de reposición: R2-260920-TPBI/u);
  assert.doesNotMatch(res.body.mensaje, /ACC-260910-TPBI/u);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('WhatsApp rechaza el lote 123456 al corregir y bloquea confirmar cierre', async () => {
  writes.length = 0;
  closeDraft = JSON.stringify({ orderId: 101, conforming: 3, waste: 0,
    wasteClassified: true, reason: null, location: 'C2', materialsAnswered: true,
    materialPending: null, reviewShown: true, materials: [{ sku: '00001-TPBI',
      producto: 'TAPA TARRO CUADRADO BLANCO', cantidad: 2, unidad: 'und',
      lote: 'R4-260921-TPBI', motivo: 'ruptura' }] });
  const invalid = await invoke('MODO_CHARLA', 'corrección, las 2 tapas salieron del lote 123456');
  assert.match(invalid.body.mensaje, /lote \*123456\* no está registrado/u);
  assert.equal(JSON.parse(closeDraft).materials[0].lote, null);
  const premature = await invoke('MODO_CHARLA', 'confirmo cierre');
  assert.doesNotMatch(premature.body.mensaje, /Producción cerrada/u);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
});

test('audio «Orden OPIV 101» inicia borrador de cierre si coincide con el último aviso al encargado', async () => {
  writes.length = 0;
  closeDraft = null;
  latestStartedNotice = 101;
  const res = await invoke('UNKNOWN', 'Orden OPIV 101');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.match(res.body.mensaje, /OP ID 101/u);
  assert.match(res.body.mensaje, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.equal(JSON.parse(closeDraft).orderId, 101);
  assert.ok(!writes.some(entry => /INSERT INTO mermas|INSERT INTO lots|INSERT INTO stock|UPDATE ordenes_produccion/u.test(entry.sql)));
  latestStartedNotice = null;
});

test('una referencia OPIV aislada no inicia cierre si el aviso reciente corresponde a otra orden', async () => {
  writes.length = 0;
  closeDraft = null;
  latestStartedNotice = 100;
  const res = await invoke('UNKNOWN', 'Orden OPIV 101');
  assert.equal(res.statusCode, 200);
  assert.equal(closeDraft, null);
  assert.ok(!writes.some(entry => /INSERT INTO produccion_cierre_borradores|UPDATE ordenes_produccion/u.test(entry.sql)));
  latestStartedNotice = null;
});

test('una referencia OPIV aislada no abre cierre desde el rol de alistamiento', async () => {
  writes.length = 0;
  closeDraft = null;
  latestStartedNotice = 101;
  user.rol_nombre = 'alistador';
  try {
    await invoke('UNKNOWN', 'Orden OPIV 101');
    assert.equal(closeDraft, null);
    assert.ok(!writes.some(entry => /INSERT INTO produccion_cierre_borradores|UPDATE ordenes_produccion/u.test(entry.sql)));
  } finally {
    user.rol_nombre = 'admin';
    latestStartedNotice = null;
  }
});

test('CONSULTAR_LOTES_INSUMO respeta el último flujo y solo propone alternativas', async t => {
  const action = 'CONSULTAR_LOTES_INSUMO';
  const reception = 'AVANZAR_RECEPCION_GUIADA_OC';
  const picking = { workflow: 'CONFIRMAR_MATERIALES_PRODUCCION', producto: 'gomas',
    text: 'Quiero cambiar el lote de las gomas.' };
  const closing = { workflow: 'CERRAR_ORDEN_PRODUCCION', producto: 'tapas',
    text: '¿Qué otros lotes hay para las tapas?' };
  const allocations = [{ id: 501, produccion_material_id: 10, stock_id: 12, lote: 'R5-260923-TRP',
    ubicacion_id: 2, cantidad_reservada: 7, producto_id: 6, unidad: 'und', bodega_id: 1,
    sku: 'GOMAS-QA', producto: 'GOMAS QA', ubicacion: 'A10' }];
  const draft = { orderId: 103, conforming: 9, waste: 1, wasteClassified: true, reason: 'sello roto',
    location: 'C2', materialsAnswered: true, reviewShown: false, lotValidationMessage: null,
    materials: [{ sku: '00001-TPBI', producto: 'Tapas', cantidad: 2, unidad: 'und',
      lote: 'TAPA-ACTUAL', ubicacion: 'A8', motivo: 'ruptura' }] };
  const initialDraft = JSON.stringify(draft);
  const send = ({ text, producto }, extra = {}, nested = {}, transportText = text) => invoke(action, text,
    { consulta_lotes_insumo: { producto, evidencia: text, ...nested }, ...extra }, transportText, true);
  const assertOnlyBusinessWrites = allowed => {
    const mutations = writes.map(({ sql }) => sql.trim().replace(/\s+/gu, ' '))
      .filter(sql => /^(?:INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(sql))
      .filter(sql => !/^(?:INSERT INTO|UPDATE) webhook_(?:logs|ingress_inbox|ingress_dedupe)\b/iu.test(sql));
    assert.deepEqual(mutations.filter(sql => !allowed?.test(sql)), []);
  };
  const setRole = role => {
    user.rol_nombre = role;
    user.roles = [role];
  };

  try {
    setRole('operario');
    pickReview = null;
    pickAllocations = structuredClone(allocations);
    await invoke(picking.workflow, 'Revisa materiales OP ID 121');
    assert.equal(pickReview?.orderId, 121, 'el fixture debe crear una revisión de alistamiento real');
    const review = { ...pickReview };
    closeLotOptions = [{ lote: 'TAPA-ACTUAL', ubicacion: 'A8', disponible: 30 },
      { lote: 'TAPA-ALTERNATIVA', ubicacion: 'A8', disponible: 20 }];

    const reset = (workflow, role = 'operario') => {
      setRole(role);
      lastWorkflowAction = workflow;
      pickReview = { ...review };
      pickAllocations = structuredClone(allocations);
      closeDraft = initialDraft;
      closeDraftUserId = user.id;
      writes.length = 0;
    };

    await t.test('alistamiento: propone otro lote sin modificar la reserva ni el cierre', async () => {
      reset(picking.workflow);
      const { body } = await send(picking);
      assert.equal(body.ok, true, body.mensaje);
      assert.equal(body.context.picking_intent.source, 'BBC_STRUCTURED');
      assert.equal(body.context.picking_intent.kind, 'lot');
      assert.equal(body.context.lot_lookup.action, picking.workflow);
      assert.equal(body.context.inventory_changed, false);
      assert.match(body.mensaje, /R7-260927-TRP/u);
      assert.deepEqual(pickAllocations, allocations);
      assert.equal(closeDraft, initialDraft);
      assertOnlyBusinessWrites(/^(?:INSERT INTO|UPDATE) produccion_alistamiento_revisiones\b/iu);
    });

    await t.test('conserva el mensaje original si BuilderBot añade encabezado de remitente y hora', async () => {
      reset(picking.workflow);
      const decorated = `{name}="Prueba"\n[Wednesday, December 2, 2026 17:25:37]: ${picking.text}`;
      const { body } = await invoke(action, decorated, { consulta_lotes_insumo: {
        producto: picking.producto, evidencia: picking.text,
      } }, picking.text, true);
      assert.equal(body.ok, true, body.mensaje);
      assert.equal(body.context.lot_lookup.source, 'BBC_STRUCTURED');
      assert.equal(body.context.lot_lookup.action, picking.workflow);
      assert.deepEqual(pickAllocations, allocations);
      assertOnlyBusinessWrites(/^(?:INSERT INTO|UPDATE) produccion_alistamiento_revisiones\b/iu);
    });

    await t.test('log 23848: solo reconduce el JSON de consulta para el alistador con revisión vigente', async () => {
      const previousFormat = { avance_materiales: { intencion: 'BUSCAR_LOTES', producto: picking.producto,
        evidencia: picking.text } };
      const ask = (params = previousFormat) => invoke(closing.workflow, picking.text, params, picking.text, true);
      reset(picking.workflow, 'alistador');
      const { body } = await ask();
      assert.equal(body.ok, true, body.mensaje);
      assert.deepEqual(body.context.lot_lookup, { source: 'BBC_STRUCTURED', action: picking.workflow,
        incoming_action: closing.workflow });
      assert.match(body.mensaje, /R7-260927-TRP/u);
      assert.equal(body.context.inventory_changed, false);
      assert.deepEqual(pickAllocations, allocations);
      assert.equal(closeDraft, initialDraft);
      assertOnlyBusinessWrites(/^(?:INSERT INTO|UPDATE) produccion_alistamiento_revisiones\b/iu);

      reset(reception, 'alistador');
      assert.equal((await ask()).body.error, 'LOT_LOOKUP_CONTEXT_REQUIRED');
      assertOnlyBusinessWrites();

      reset(picking.workflow, 'alistador');
      const mixed = { avance_materiales: { ...previousFormat.avance_materiales, ubicacion: 'A10' } };
      assert.equal((await ask(mixed)).body.ok, false);
      assertOnlyBusinessWrites();
    });

    await t.test('cierre: BUSCAR_LOTES opera sobre la partida del borrador existente sin cerrarlo', async () => {
      reset(closing.workflow);
      const { body } = await send(closing);
      assert.equal(body.ok, true, body.mensaje);
      assert.equal(body.context.close_material_intent, 'BUSCAR_LOTES');
      assert.equal(body.context.lot_lookup.action, closing.workflow);
      assert.equal(body.context.inventory_changed, false);
      assert.match(body.mensaje, /TAPA-ALTERNATIVA/u);
      const { materialChoice, ...unchanged } = JSON.parse(closeDraft);
      assert.deepEqual(unchanged, draft);
      assert.equal(closeDraftUserId, user.id);
      assert.equal(materialChoice.index, 0);
      assert.deepEqual(materialChoice.options.map(({ lote }) => lote), ['TAPA-ALTERNATIVA']);
      assert.deepEqual(pickReview, review);
      assertOnlyBusinessWrites(/^INSERT INTO produccion_cierre_borradores\b/iu);
    });

    const noBusinessWrite = async (scenario, route, { workflow = route.workflow,
      role, setup, extra, nested, transportText } = {}) => t.test(scenario, async () => {
      reset(workflow, role);
      setup?.();
      const previousReview = pickReview && { ...pickReview };
      const previousDraft = closeDraft;
      const previousOwner = closeDraftUserId;
      const { body } = await send(route, extra, nested, transportText);
      assertOnlyBusinessWrites();
      assert.deepEqual(pickReview, previousReview);
      assert.deepEqual(pickAllocations, allocations);
      assert.equal(closeDraft, previousDraft);
      assert.equal(closeDraftUserId, previousOwner);
      assert.doesNotMatch(body.mensaje ?? '', /Acci[oó]n desconocida/u);
      assert.doesNotMatch(body.mensaje ?? '', /R7-260927-TRP|TAPA-ALTERNATIVA/u);
    });

    await noBusinessWrite('alistamiento con revisión ausente', picking, { setup: () => { pickReview = null; } });
    await noBusinessWrite('alistamiento con revisión ajena', picking, { setup: () => { pickReview.userId++; } });
    await noBusinessWrite('cierre con borrador ausente', closing, { setup: () => { closeDraft = null; } });
    await noBusinessWrite('cierre con borrador ajeno', closing, { setup: () => { closeDraftUserId++; } });
    await noBusinessWrite('alistamiento con rol solo de cierre', picking, { role: 'recepcion_cierre' });
    await noBusinessWrite('cierre con rol solo de alistamiento', closing, { role: 'alistador' });
    for (const [name, route] of [['alistamiento', picking], ['cierre', closing]]) {
      await noBusinessWrite(`${name} desplazado por recepción`, route, { workflow: reception });
      await noBusinessWrite(`${name} desplazado por despacho`, route, { workflow: 'CONFIRMAR_DESPACHO_SIIGO' });
      await noBusinessWrite(`${name} con campos de otro flujo`, route, {
        extra: { avance_cierre: { conformes: 9 } },
      });
      await noBusinessWrite(`${name} con un campo extra en la consulta`, route, { nested: { lote: 'QA-LOTE' } });
      await noBusinessWrite(`${name} con evidencia no literal`, route, {
        nested: { evidencia: `Muéstrame un lote distinto de ${route.producto}` },
      });
      await noBusinessWrite(`${name} con evidencia solo en el sobre de BBC`, route, {
        transportText: 'Todavía no quiero revisar nada',
      });
    }
  } finally {
    user.rol_nombre = 'admin';
    delete user.roles;
    lastWorkflowAction = null;
    pickReview = null;
    pickAllocations = null;
    closeDraft = null;
    closeDraftUserId = user.id;
    closeLotOptions = null;
  }
});
