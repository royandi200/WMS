const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const {
  getPackagingDiscrepancy, getPackagingDiscrepancies, openPackagingDiscrepancy, verifyPackagingDiscrepancy,
} = require('../api/_lib/dispatch-packaging-discrepancy');

const line = { stockId: 50, productId: 2, quantity: 3, sku: 'CAJA', lot: 'LOT-C',
  location: 'A-1', locationId: 7, warehouseId: 1 };
const packaging = { boxesDeclared: true, lidsDeclared: true, lines: [line] };
const verifiedDetails = { draft: { reviewShown: true }, packaging };
const tableMissing = () => Object.assign(new Error('unknown table'), { code: 'ER_NO_SUCH_TABLE' });

test('dashboard batch reads keep matching numeric IDs separate across dispatch namespaces', async () => {
  const refs = [{ type: 'SIIGO', referenceId: 20 }, { type: 'MAQUILA_3Q', referenceId: 20 }];
  const db = { async execute(sql, params) {
    assert.match(sql, /\(tipo, referencia_id\) IN \(\(\?, \?\), \(\?, \?\)\)/u);
    assert.deepEqual(params, ['SIIGO', 20, 'MAQUILA_3Q', 20]);
    return [[{ tipo: 'SIIGO', referencia_id: 20, estado: 'COTEJADO', revision: 'verified', detalles_json: '{}' },
      { tipo: 'MAQUILA_3Q', referencia_id: 20, estado: 'PENDIENTE', revision: 'pending', detalles_json: {} }]];
  } };
  const batch = await getPackagingDiscrepancies(db, [...refs, refs[0]]);
  assert.equal(batch.get('SIIGO:20').state, 'COTEJADO');
  assert.equal(batch.get('MAQUILA_3Q:20').state, 'PENDIENTE');
  assert.equal((await getPackagingDiscrepancies({ execute: async () => { throw tableMissing(); } }, refs)).size, 0);
});

function checkpointDb({ storageError, states = {}, jsonStrings = false } = {}) {
  const rows = new Map();
  const calls = [];
  const key = (type, id) => `${type}:${id}`;
  let transaction = false;
  const db = {
    async beginTransaction() { assert.equal(transaction, false); transaction = true; calls.push('begin'); },
    async commit() { assert.equal(transaction, true); transaction = false; calls.push('commit'); },
    async rollback() { assert.equal(transaction, true); transaction = false; calls.push('rollback'); },
    async end() { assert.equal(transaction, false); },
    async execute(sql, params) {
      calls.push({ sql, params });
      if (/FROM (despachos|maquila_envios)\b/.test(sql)) {
        assert.ok(transaction && sql.endsWith('FOR UPDATE'));
        const type = sql.includes('FROM despachos') ? 'SIIGO' : 'MAQUILA_3Q';
        if (params[0] !== 10) return [[]];
        const estado = states[type] ?? (type === 'SIIGO' ? 'picking' : 'BORRADOR');
        return [[{ estado, id: 10, bodega_id: 1, orden_maquila_id: 30, orden_estado: 'MATERIALES_RESERVADOS' }]];
      }
      if (sql.includes('despacho_embalaje_discrepancias')) {
        if (storageError) throw storageError();
        if (sql.startsWith('SELECT')) {
          if (sql.endsWith('FOR UPDATE')) assert.ok(transaction);
          const row = rows.get(key(...params));
          return [row ? [row] : []];
        }
        assert.ok(transaction);
        if (sql.startsWith('INSERT')) {
          const [type, id, revision, json, userId] = params;
          rows.set(key(type, id), { estado: 'PENDIENTE', revision,
            detalles_json: jsonStrings ? json : JSON.parse(json), reportado_por: userId });
          return [{ affectedRows: 1 }];
        }
        const [json, userId, type, id, revision] = params;
        const row = rows.get(key(type, id));
        if (row?.estado !== 'PENDIENTE' || row.revision !== revision) return [{ affectedRows: 0 }];
        Object.assign(row, { estado: 'COTEJADO', detalles_json: jsonStrings ? json : JSON.parse(json), cotejado_por: userId });
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM despacho_demanda_items')) return [[]];
      if (sql.includes('FROM despacho_items') || sql.includes('FROM maquila_envio_items')) {
        return [[{ id: 1, producto_id: 5, lote: 'LOT', ubicacion_id: 1, cantidad_sol: 2, cantidad: 2, stock_id: 1 }]];
      }
      if (sql.includes('SELECT id, qty_current FROM lots')) return [[{ id: 'LOT-ID', qty_current: 0 }]];
      if (/^(UPDATE|INSERT INTO) /u.test(sql)) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };
  return { db, calls, rows };
}

function loadConfirmation(type, h) {
  const siigo = type === 'SIIGO';
  const filename = require.resolve(siigo ? '../api/_lib/dispatch-workflow' : '../api/_lib/outsourcing-workflow');
  const nativeRequire = createRequire(filename);
  const module = { exports: {} };
  const consumed = [];
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports,
    require(name) {
      if (name === './db') return { createConnection: async () => h.db };
      if (name === './dispatch-packaging') return {
        async consumeDispatchPackaging(conn, input) {
          assert.equal(conn, h.db);
          h.calls.push('consume');
          consumed.push(input);
          return [];
        },
      };
      return nativeRequire(name);
    },
  }, { filename });
  return { consumed, confirm: overrides => siigo
    ? module.exports.confirmImportedDispatch({ dispatchId: 10, userId: 20, ...overrides })
    : module.exports.confirmOutsourcingShipment({ shipmentId: 10, userId: 20, ...overrides }) };
}

function outgoingWrites(calls) {
  return calls.filter(call => /^(UPDATE|INSERT INTO) /u.test(call.sql)
    && !call.sql.includes('despacho_embalaje_discrepancias'));
}

test('checkpoints are keyed by document type, shared across actors, and rotate revision on every report', async () => {
  const { db, calls, rows } = checkpointDb({ jsonStrings: true });
  const siigo = { type: 'SIIGO', referenceId: 10 };
  const maquila = { type: 'MAQUILA_3Q', referenceId: 10 };
  assert.equal(await getPackagingDiscrepancy(db, siigo), null);
  calls.length = 0;
  const details = { draft: { version: 1 }, protocol: [{ reason: 'wrong lot' }] };
  const opened = await openPackagingDiscrepancy(db, { ...siigo, userId: 10, details });
  assert.deepEqual(opened, { state: 'PENDIENTE', revision: opened.revision, details });
  assert.equal(typeof opened.revision, 'string');
  assert.equal(calls[0], 'begin');
  assert.match(calls[1].sql, /FROM despachos WHERE id = \? FOR UPDATE/u);
  assert.match(calls[2].sql, /INSERT INTO despacho_embalaje_discrepancias/u);
  assert.equal(calls[3], 'commit');
  assert.deepEqual(await getPackagingDiscrepancy(db, siigo), opened);
  assert.equal(await getPackagingDiscrepancy(db, maquila), null);
  const other = await openPackagingDiscrepancy(db, { ...maquila, userId: 10, details });
  const verified = await verifyPackagingDiscrepancy(db, { ...siigo, userId: 20,
    revision: opened.revision, details: verifiedDetails });
  assert.deepEqual(verified, { state: 'COTEJADO', revision: opened.revision, details: verifiedDetails });
  assert.deepEqual(await getPackagingDiscrepancy(db, siigo), verified);
  assert.equal(rows.get('SIIGO:10').reportado_por, 10);
  assert.equal(rows.get('SIIGO:10').cotejado_por, 20);
  await assert.rejects(verifyPackagingDiscrepancy(db, { ...siigo, userId: 20,
    revision: opened.revision, details: verifiedDetails }), { status: 409 });
  const reopened = await openPackagingDiscrepancy(db, { ...siigo, userId: 20, details });
  assert.equal(reopened.state, 'PENDIENTE');
  assert.notEqual(reopened.revision, opened.revision);
  await assert.rejects(verifyPackagingDiscrepancy(db, { ...siigo, userId: 20,
    revision: opened.revision, details: verifiedDetails }), { status: 409 });
  assert.deepEqual(await getPackagingDiscrepancy(db, siigo), reopened);
  assert.deepEqual(await getPackagingDiscrepancy(db, maquila), other);
  assert.deepEqual(outgoingWrites(calls), []);
});

test('failed verification does not change the checkpoint or inventory', async () => {
  const { db, calls } = checkpointDb();
  const request = { type: 'MAQUILA_3Q', referenceId: 10, userId: 10, details: {} };
  const opened = await openPackagingDiscrepancy(db, request);
  calls.length = 0;
  await assert.rejects(verifyPackagingDiscrepancy(db, { ...request, revision: opened.revision,
    details: { packaging: { ...packaging, lines: [{ ...line, location: null }] } } }), { status: 409 });
  assert.match(calls[1].sql, /FROM maquila_envios WHERE id = \? FOR UPDATE/u);
  assert.match(calls[2].sql, /FROM despacho_embalaje_discrepancias\s+WHERE .* FOR UPDATE/u);
  assert.equal(calls[3], 'rollback');
  assert.deepEqual(await getPackagingDiscrepancy(db, request), opened);
  assert.deepEqual(outgoingWrites(calls), []);
});

test('report and verify require a pending parent and a numeric internal ID', async () => {
  const { db, calls } = checkpointDb({ states: { SIIGO: 'despachado', MAQUILA_3Q: 'CANCELADO' } });
  for (const action of [openPackagingDiscrepancy, verifyPackagingDiscrepancy]) {
    for (const type of ['SIIGO', 'MAQUILA_3Q']) {
      await assert.rejects(action(db, { type, referenceId: 10, userId: 10, details: {} }), { status: 409 });
      await assert.rejects(action(db, { type, referenceId: 11, userId: 10, details: {} }), { status: 404 });
      await assert.rejects(action(db, { type, referenceId: '10', userId: 10, details: {} }), { status: 400 });
    }
  }
  assert.equal(calls.includes('commit'), false);
  assert.ok(!calls.some(call => call.sql?.includes('despacho_embalaje_discrepancias')));
});

test('missing migration keeps the optional read working but fails typed writes and final confirmation closed', async () => {
  const h = checkpointDb({ storageError: tableMissing });
  const request = { type: 'SIIGO', referenceId: 10, userId: 10, details: {} };
  assert.equal(await getPackagingDiscrepancy(h.db, request), null);
  await assert.rejects(openPackagingDiscrepancy(h.db, request), { status: 503 });
  await assert.rejects(verifyPackagingDiscrepancy(h.db, { ...request, revision: 'any' }), { status: 503 });
  await assert.rejects(loadConfirmation('SIIGO', h).confirm(), { status: 503 });
  assert.deepEqual(outgoingWrites(h.calls), []);
  assert.equal(h.calls.filter(call => call === 'rollback').length, 3);
  const other = checkpointDb({ storageError: () => new Error('lost connection') });
  await assert.rejects(getPackagingDiscrepancy(other.db, request), /lost connection/u);
});

for (const type of ['SIIGO', 'MAQUILA_3Q']) {
  test(`${type} blocks pending and stale checkpoints before writes; valid revisions consume only stored packaging`, async () => {
    const h = checkpointDb();
    const workflow = loadConfirmation(type, h);
    const request = { type, referenceId: 10, userId: 10 };
    const opened = await openPackagingDiscrepancy(h.db, { ...request, details: { draft: {} } });
    h.calls.length = 0;
    await assert.rejects(workflow.confirm(), { status: 409 });
    await assert.rejects(workflow.confirm({ packagingReviewRevision: opened.revision, packaging }), { status: 409 });
    const details = { ...verifiedDetails, packaging: { ...packaging, reviewRevision: 'not-authoritative' } };
    await verifyPackagingDiscrepancy(h.db, { ...request, revision: opened.revision, details });
    await assert.rejects(workflow.confirm({ packagingReviewRevision: 'stale' }), { status: 409 });
    await assert.rejects(workflow.confirm({ packaging }), { status: 409 });
    assert.deepEqual(outgoingWrites(h.calls), []);
    assert.deepEqual(workflow.consumed, []);

    h.calls.length = 0;
    const bogus = { boxesDeclared: false, lines: [{ ...line, quantity: 99 }] };
    await workflow.confirm(type === 'SIIGO'
      ? { packagingReviewRevision: opened.revision, packaging: bogus }
      : { packaging: { ...bogus, reviewRevision: opened.revision } });
    assert.equal(h.calls[0], 'begin');
    assert.match(h.calls[1].sql, /FOR UPDATE$/u);
    assert.match(h.calls[2].sql, /FROM despacho_embalaje_discrepancias\s+WHERE .* FOR UPDATE/u);
    assert.ok(outgoingWrites(h.calls).length > 0);
    assert.equal(h.calls.at(-1), 'commit');
    const [input] = workflow.consumed;
    assert.equal(workflow.consumed.length, 1);
    assert.equal(input.type, type);
    assert.equal(input.referenceId, 10);
    assert.deepEqual(input.packaging, { ...packaging, reviewRevision: opened.revision });
  });

  test(`${type} leaves no-row confirmation unchanged and checks a confirmed replay before touching checkpoint storage`, async () => {
    const h = checkpointDb();
    const workflow = loadConfirmation(type, h);
    await workflow.confirm({ packaging });
    assert.equal(workflow.consumed[0].packaging, packaging);
    assert.equal(h.calls.at(-1), 'commit');

    const completed = checkpointDb({ storageError: tableMissing,
      states: { SIIGO: 'despachado', MAQUILA_3Q: 'CONFIRMADO' } });
    const result = await loadConfirmation(type, completed).confirm({ packagingReviewRevision: 'stale' });
    assert.ok(result.already_completed || result.already_confirmed);
    assert.equal(completed.calls.at(-1), 'commit');
    assert.equal(completed.calls.length, 3);
  });
}
