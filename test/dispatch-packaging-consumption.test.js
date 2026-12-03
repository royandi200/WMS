const test = require('node:test');
const assert = require('node:assert/strict');
const { consumeDispatchPackaging } = require('../api/_lib/dispatch-packaging');

function fixture({ stockAvailable = true } = {}) {
  const statements = [];
  return {
    statements,
    async execute(sql, params = []) {
      statements.push({ sql, params });
      if (sql.includes('FROM stock s') && sql.includes('FOR UPDATE')) {
        if (params[0] === 112) return [[{ id: 112, producto_id: 12, bodega_id: 1,
          ubicacion_id: 3, ubicacion: 'D5', lot_id: 'TAPA-UUID', lote: 'LOTE-TAPA',
          siigo_code: '00283-TPDCJM', nombre: 'TAPA DE CAJA MASTER', clase: 'TAPA_CAJA_MASTER' }]];
        return [[{ id: 111, producto_id: 11, bodega_id: 1, ubicacion_id: 2,
          lote: 'LOTE-CAJA', siigo_code: '00040-CMV', nombre: 'CAJA MASTER VINAGRE x 24',
          clase: 'CAJA', lot_id: 'CAJA-UUID', ubicacion: 'D9' }]];
      }
      if (sql.startsWith('UPDATE stock')) return [{ affectedRows: stockAvailable ? 1 : 0 }];
      if (sql.startsWith('UPDATE lots')) return [{ affectedRows: 1 }];
      if (sql.startsWith('SELECT qty_current FROM lots')) {
        return [[{ qty_current: params[0] === 'TAPA-UUID' ? 8 : 7 }]];
      }
      return [{ affectedRows: 1 }];
    },
  };
}

const packaging = { boxesDeclared: true, lidsDeclared: true,
  lines: [{ stockId: 111, quantity: 2, sku: '00040-CMV' }] };

test('registra por separado las cajas y tapas en Kardex sin exigir un nuevo tipo de acción', async () => {
  const conn = fixture();
  const consumed = await consumeDispatchPackaging(conn,
    { type: 'SIIGO', referenceId: 60, userId: 4, packaging: { ...packaging,
      lines: [...packaging.lines, { stockId: 112, quantity: 1 }] } });
  assert.deepEqual(consumed.map(line => [line.sku, line.cantidad, line.lote, line.ubicacion]),
    [['00040-CMV', 2, 'LOTE-CAJA', 'D9'], ['00283-TPDCJM', 1, 'LOTE-TAPA', 'D5']]);
  const paramsFor = fragment => conn.statements.filter(call => call.sql.includes(fragment)).map(call => call.params);
  assert.deepEqual(paramsFor('INSERT INTO despacho_embalaje_consumos'), [
    ['SIIGO', 60, 11, 111, 1, 2, 'LOTE-CAJA', 2, 4],
    ['SIIGO', 60, 12, 112, 1, 3, 'LOTE-TAPA', 1, 4],
  ]);
  assert.deepEqual(paramsFor('INSERT INTO movimientos').map(row => row.slice(5)), [
    [60, 'despacho_embalaje', 4], [60, 'despacho_embalaje', 4],
  ]);
  const kardex = paramsFor('INSERT INTO kardex');
  assert.deepEqual(kardex.map(row => row.slice(2, 9)), [
    ['CAJA-UUID', 11, 4, 'DESPACHO', -2, 7, 'despacho_embalaje:60'],
    ['TAPA-UUID', 12, 4, 'DESPACHO', -1, 8, 'despacho_embalaje:60'],
  ]);
  assert.match(kardex[0][9], /Embalaje de despacho: CAJA; lote LOTE-CAJA; ubicación D9/u);
  assert.deepEqual(paramsFor('UPDATE stock'), [[2, 111, 2], [1, 112, 1]]);
  assert.deepEqual(paramsFor('SET qty_current = qty_current -'), [[2, 'CAJA-UUID', 2], [1, 'TAPA-UUID', 1]]);
});

test('el embalaje de 3Q queda asociado a su remisión con el tipo ya admitido por Kardex', async () => {
  const conn = fixture();
  await consumeDispatchPackaging(conn, { type: 'MAQUILA_3Q', referenceId: 60, userId: 4, packaging });
  const kardex = conn.statements.find(call => call.sql.includes('INSERT INTO kardex'));
  assert.deepEqual(kardex.params.slice(5, 9), ['ENVIO_MAQUILA_3Q', -2, 7, 'maquila_embalaje_3q:60']);
});

test('cero cajas y cero tapas no toca tablas de embalaje ni Kardex', async () => {
  const conn = fixture();
  const consumed = await consumeDispatchPackaging(conn,
    { type: 'SIIGO', referenceId: 60, userId: 4, packaging: { ...packaging, lines: [] } });
  assert.deepEqual(consumed, []);
  assert.deepEqual(conn.statements, []);
});

test('sin saldo libre se rechaza antes de registrar movimientos de embalaje', async () => {
  const conn = fixture({ stockAvailable: false });
  await assert.rejects(consumeDispatchPackaging(conn,
    { type: 'MAQUILA_3Q', referenceId: 17, userId: 4, packaging }), /Stock insuficiente/u);
  assert.equal(conn.statements.some(call => call.sql.includes('INSERT INTO movimientos')), false);
});

test('sin declaración separada de cajas y tapas no se confirma el consumo', async () => {
  const conn = fixture();
  await assert.rejects(consumeDispatchPackaging(conn,
    { type: 'SIIGO', referenceId: 60, userId: 4,
      packaging: { boxesDeclared: true, lines: [] } }), /por separado/u);
  assert.deepEqual(conn.statements, []);
});

test('un cotejo vigente revalida SKU, lote, ubicación y bodega exactos antes del descuento', async () => {
  const line = { ...packaging.lines[0], productId: 11, lot: 'LOTE-CAJA', location: 'D9',
    locationId: 2, warehouseId: 1 };
  for (const changed of [{ lot: 'OTRO' }, { location: 'D24' }, { locationId: 24 },
    { warehouseId: 2 }, { sku: '00042-CMCG' }, { productId: 12 }]) {
    const conn = fixture();
    await assert.rejects(consumeDispatchPackaging(conn, { type: 'MAQUILA_3Q', referenceId: 20,
      userId: 4, packaging: { ...packaging, reviewRevision: 'cotejo', lines: [{ ...line, ...changed }] } }),
    /partida cotejada de embalaje cambió/u);
    assert.equal(conn.statements.length, 1);
    assert.match(conn.statements[0].sql, /FOR UPDATE/u);
  }
  const conn = fixture();
  const result = await consumeDispatchPackaging(conn, { type: 'SIIGO', referenceId: 60, userId: 4,
    packaging: { ...packaging, reviewRevision: 'cotejo', lines: [line] } });
  assert.deepEqual(result.map(item => [item.lote, item.ubicacion, item.cantidad]), [['LOTE-CAJA', 'D9', 2]]);
});
