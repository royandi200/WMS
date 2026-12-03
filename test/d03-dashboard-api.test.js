const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(route, { readRows = [], checkpoints = {}, workflowError } = {}) {
  const filename = path.resolve(__dirname, '../api/v1', `${route}.js`);
  const module = { exports: {} };
  const batches = [];
  const calls = [];
  const lookup = ({ type, referenceId }) => checkpoints[`${type}:${referenceId}`] || null;
  const confirm = (workflow) => async (args) => {
    calls.push({ workflow, ...args });
    if (workflowError) throw workflowError;
    return { confirmed: true };
  };
  const mocks = {
    crypto: {},
    '../_lib/db': {
      async createConnection() { assert.fail('Dashboard review must reuse the read connection'); },
      async query(sql, params) {
        if (sql === 'mock packaging read') return params.map(lookup);
        assert.ok(readRows.length, 'Unexpected dashboard query');
        return readRows.shift();
      },
    },
    '../_lib/auth': { cors() {}, async requireCapability() { return { id: 4 }; } },
    '../_lib/capabilities': { CAPABILITIES: {} },
    '../_lib/dispatch-workflow': { confirmImportedDispatch: confirm('SIIGO') },
    '../_lib/outsourcing-workflow': { confirmOutsourcingShipment: confirm('MAQUILA_3Q') },
    '../_lib/dispatch-packaging-discrepancy': {
      async getPackagingDiscrepancies(db, references) {
        const refs = Array.from(references);
        const keys = refs.map(({ type, referenceId }) => `${type}:${referenceId}`);
        batches.push(keys);
        const [rows] = await db.execute('mock packaging read', refs);
        return new Map(keys.map((key, index) => [key, rows[index]]).filter(([, row]) => row));
      },
    },
    '../_lib/siigo.invoices': {},
    '../_lib/feature-flags': {},
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module,
    console,
    require(name) {
      assert.ok(Object.hasOwn(mocks, name), `Unexpected module: ${name}`);
      return mocks[name];
    },
  }, { filename });

  return { calls, batches, async request(method, body) {
    let status;
    let payload;
    const res = {
      status(code) { status = code; return this; },
      json(value) { payload = JSON.parse(JSON.stringify(value)); },
    };
    await module.exports({ method, body }, res);
    return { status, payload };
  } };
}

const pending = { state: 'PENDIENTE', revision: 'hidden', details: { operatorNote: 'internal' } };
const line = { sku: 'BOX-1', name: 'Caja', quantity: 2, lot: 'LOT-24', location: 'D24' };
const reviewed = {
  state: 'COTEJADO', revision: 'opaque-revision',
  details: {
    draft: { operatorNote: 'internal' },
    packaging: { boxesDeclared: true, lidsDeclared: true, lines: [{ ...line, stockId: 9, productId: 3 }] },
  },
};

test('Despachos batches distinct active references and projects only current packaging review data', async () => {
  const siigo = (id, estado = 'picking') => ({ id, estado, siigo_invoice_id: `invoice-${id}` });
  const api = fixture('dispatch', {
    readRows: [[], [siigo(20), siigo(20), siigo(21), siigo(22, 'despachado')], [
      { id: '3q-20', source_type: 'MAQUILA_3Q', source_id: 20, estado: 'picking' },
    ]],
    checkpoints: { 'SIIGO:20': pending, 'MAQUILA_3Q:20': reviewed },
  });
  const { status, payload } = await api.request('GET');
  assert.equal(status, 200);
  assert.equal(payload.data.total, 4);
  assert.deepEqual(payload.data.rows.map(({ packaging_review }) => packaging_review), [
    { state: 'PENDIENTE' }, { state: 'PENDIENTE' }, undefined, undefined,
    { state: 'COTEJADO', revision: 'opaque-revision', lines: [line] },
  ]);
  assert.deepEqual(api.batches, [['SIIGO:20', 'SIIGO:21', 'MAQUILA_3Q:20']]);
});

test('Maquila projects status only and leaves a shipment without a checkpoint unchanged', async () => {
  const shipment = (id) => ({ id, estado: 'BORRADOR', cantidad: 1, sku: 'MATERIAL' });
  const api = fixture('outsourcing', {
    readRows: [[], [], [shipment(20), shipment(20), shipment(21), shipment(22)]],
    checkpoints: { 'MAQUILA_3Q:20': reviewed, 'MAQUILA_3Q:21': pending },
  });
  const { status, payload } = await api.request('GET');
  assert.equal(status, 200);
  const shipments = payload.data.pending_shipments;
  assert.deepEqual(shipments.map(({ packaging_review }) => packaging_review), [
    { state: 'COTEJADO' }, { state: 'PENDIENTE' }, undefined,
  ]);
  assert.equal(shipments[0].items.length, 2);
  assert.deepEqual(api.batches, [['MAQUILA_3Q:20', 'MAQUILA_3Q:21', 'MAQUILA_3Q:22']]);
});

for (const [route, method, body, workflow] of [
  ['dispatch', 'PUT', { despacho_id: 20 }, 'SIIGO'],
  ['dispatch', 'PUT', { despacho_id: '3q-20', source_id: 20 }, 'MAQUILA_3Q'],
  ['outsourcing', 'POST', { action: 'CONFIRM_SHIPMENT', envio_id: 20 }, 'MAQUILA_3Q'],
]) {
  test(`${route} ${method} (${workflow}) forwards only the exact review revision`, async () => {
    const api = fixture(route);
    for (const revision of [' opaque-1 ', { revision: 'opaque-1' }, undefined]) {
      assert.equal((await api.request(method, {
        ...body, packagingReviewRevision: revision, packaging: { lines: [line] },
      })).status, 200);
    }
    assert.deepEqual(api.calls.map((call) => call.workflow), [workflow, workflow, workflow]);
    assert.deepEqual(api.calls.map((call) => call.packagingReviewRevision), [' opaque-1 ', undefined, undefined]);
    assert.ok(api.calls.every((call) => !Object.hasOwn(call, 'packaging')));
    assert.deepEqual(api.batches, []);
  });

  test(`${route} ${method} (${workflow}) propagates a shared workflow conflict`, async () => {
    const workflowError = Object.assign(new Error('Cotejo pendiente'), { status: 409 });
    const api = fixture(route, { workflowError });
    const { status, payload } = await api.request(method, body);
    assert.equal(status, 409);
    assert.deepEqual(payload, { ok: false, error: 'Cotejo pendiente' });
    assert.equal(api.calls[0].packagingReviewRevision, undefined);
  });
}
