const test = require('node:test');
const assert = require('node:assert/strict');
const { advanceDispatchPackaging, pendingDispatchPackagingDraft,
  parseDeclarations } = require('../api/_lib/dispatch-packaging-guide');
const { checkedPackaging } = require('../api/_lib/dispatch-packaging');
const { openPackagingDiscrepancy } = require('../api/_lib/dispatch-packaging-discrepancy');
const { normalizeProductReference } = require('../api/_lib/product-references');

function fixture({ draft = null, expired = false, concurrentDraft, state = 'picking', shipmentState = 'BORRADOR', picking = [
  { sku: 'PRODUCTO-QA', producto: 'Producto demo', cantidad: '1.0000', unidad: 'und', lote: 'PT-A', ubicacion: 'B13' },
  { sku: 'PRODUCTO-QA', producto: 'Producto demo', cantidad: '2.0000', unidad: 'und', lote: 'PT-B', ubicacion: 'B14' },
] } = {}) {
  let saved = draft;
  let checkpoint = null;
  let writes = 0;
  const boxes = [
    { id: 11, sku: '00040-CMV', name: 'CAJA MASTER VINAGRE x 24', class: 'CAJA', alias: 'Vinagre' },
    { id: 12, sku: '00042-CMCG', name: 'CAJA MASTER CREA GUMS x 24', class: 'CAJA', alias: 'CreaGums' },
    { id: 14, sku: 'QA-CAJA', name: 'CAJA MASTER DE PRUEBA x 24', class: 'CAJA', alias: 'Demo' },
  ];
  const lids = [{ id: 13, sku: '00283-TPDCJM', name: 'TAPA DE CAJA MASTER', class: 'TAPA_CAJA_MASTER' }];
  const products = boxes.map(box => ({ id: box.id, siigo_code: box.sku, nombre: box.name, alias: box.alias }));
  return {
    get saved() { return saved; },
    get checkpoint() { return checkpoint; },
    get writes() { return writes; },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    async execute(sql, params = []) {
      if (sql.includes('FROM despacho_embalaje_discrepancias')) {
        return [checkpoint && checkpoint.type === params[0] && checkpoint.referenceId === params[1]
          ? [{ estado: checkpoint.state, revision: checkpoint.revision, detalles_json: checkpoint.details }] : []];
      }
      if (sql.includes('SELECT estado FROM despachos WHERE id')) return [[{ estado: state }]];
      if (sql.includes('SELECT estado FROM maquila_envios WHERE id')) return [[{ estado: shipmentState }]];
      if (sql.includes('INSERT INTO despacho_embalaje_discrepancias')) {
        const [type, referenceId, revision, details] = params;
        checkpoint = { type, referenceId, state: 'PENDIENTE', revision, details: JSON.parse(details) };
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('UPDATE despacho_embalaje_discrepancias')) {
        assert.equal(params[4], checkpoint.revision);
        checkpoint = { ...checkpoint, state: 'COTEJADO', details: JSON.parse(params[0]) };
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('FROM despacho_embalaje_discrepancias')) return [[]];
      if (sql.includes('SELECT tipo, referencia_id, payload_json FROM despacho_embalaje_borradores')) {
        assert.match(sql, /expira_en > NOW\(\)/u);
        return [saved && !expired ? [{ payload_json: JSON.stringify(saved) }] : []];
      }
      if (sql.includes('INSERT INTO despacho_embalaje_borradores')) {
        if (concurrentDraft) {
          assert.match(sql, /payload_json = IF\(expira_en <= NOW\(\)/u);
          saved = concurrentDraft;
          concurrentDraft = null;
          return [{ affectedRows: 0 }];
        }
        writes += 1;
        saved = JSON.parse(params[3]);
        expired = false;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('DELETE FROM despacho_embalaje_borradores')) {
        assert.deepEqual(params.slice(1), [saved?.type, saved?.referenceId]);
        writes += 1;
        saved = null;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT id, estado FROM despachos')) {
        assert.deepEqual(params, [60]);
        return [state ? [{ id: 60, estado: state }] : []];
      }
      if (sql.includes('SELECT id, estado FROM maquila_envios')) {
        assert.deepEqual(params, [17]);
        return [[{ id: 17, estado: shipmentState }]];
      }
      if (sql.includes('FROM despacho_items di')) {
        assert.deepEqual(params, [60]);
        return [picking];
      }
      if (sql.includes('FROM maquila_envio_items mei')) {
        assert.deepEqual(params, [17]);
        return [[{ sku: 'INSUMO-QA', producto: 'Insumo demo', cantidad: '125.5000', unidad: 'g', lote: 'MP-A', ubicacion: 'C2' }]];
      }
      if (sql.includes('FROM despacho_embalaje_catalogo c')) {
        return [params[0] === 'CAJA' ? boxes : lids];
      }
      if (sql.includes('LEFT JOIN skus s')) {
        return [products.filter(row => params.slice(3).includes(row.id)
          && (row.id === params[0] || row.siigo_code === params[1].toUpperCase()))];
      }
      if (sql.includes('FROM producto_aliases pa')) {
        return [products.filter(row => params.slice(1).includes(row.id)
          && normalizeProductReference(row.alias) === params[0])];
      }
      if (sql.includes('LEFT JOIN producto_aliases pa')) {
        return [products.filter(row => params.includes(row.id))];
      }
      if (sql.includes('FROM stock s')) {
        const id = Number(params[0]);
        return [[{ stock_id: id + 100, producto_id: id, lote: `L-${id}`,
          ubicacion: 'A1', libre: 8, lote_libre: 8, vence: '2028-01-01' },
        { stock_id: id + 200, producto_id: id, lote: `L-${id}-D24`, ubicacion: 'D24',
          ubicacion_id: 24, bodega_id: 1, libre: 2, lote_libre: 2, vence: '2028-01-01' }]];
      }
      throw new Error(`SQL inesperado: ${sql}`);
    },
  };
}

test('interpreta cantidades de cajas y tapas por separado, incluso cero', () => {
  assert.deepEqual(parseDeclarations('0 cajas y 0 tapas'),
    { boxes: [], lids: 0, noBoxes: true, pendingBox: null });
  assert.deepEqual(parseDeclarations('2 cajas master vinagre y 1 tapa de caja master'),
    { boxes: [{ quantity: 2, term: 'master vinagre' }], lids: 1,
      noBoxes: false, pendingBox: null });
});

function sendPackagingIntent(db, tipo, rawText, evidencia = rawText, extra = {}) {
  return advanceDispatchPackaging({ db, userId: 4, rawText,
    params: { intencion_embalaje: { tipo, evidencia, ...extra } } });
}

test('D03 opens a shared hold, requires a separate physical check and preserves all unaffected packaging lines', async () => {
  const db = fixture();
  const send = rawText => advanceDispatchPackaging({ db, userId: 4, rawText });
  await send('Confirma el despacho ID 3Q-17');
  await send('1 caja Vinagre y 1 tapa de caja máster');
  const phrase = 'La caja máster de Vinagre no la saqué de A1. La tomé de D24, lote L-11-D24. La tapa sí coincide.';
  const reported = await sendPackagingIntent(db, 'REPORTAR_DISCREPANCIA', phrase, phrase,
    { producto: 'Vinagre', ubicacion: 'D24', lote: 'L-11-D24' });
  assert.equal(db.checkpoint.state, 'PENDIENTE');
  assert.match(reported.message, /quedó bloqueada/u);
  assert.doesNotMatch(reported.message, /confirmo despacho/iu);
  const stale = await send('confirmo despacho ID 3Q-17');
  assert.equal(stale.packaging, undefined);
  assert.match(stale.message, /quedó bloqueada/u);
  await sendPackagingIntent(db, 'DESCARTAR_BORRADOR', 'Descarta el borrador de embalaje.');
  assert.equal(db.saved, null);
  assert.equal(db.checkpoint.state, 'PENDIENTE');
  const reopened = await sendPackagingIntent(db, 'REVISAR_BORRADOR', 'Revisa el despacho ID 3Q-17');
  assert.match(reopened.message, /quedó bloqueada/u);
  assert.equal((await sendPackagingIntent(db, 'COTEJAR_PARTIDA', 'Creo que ya cotejé esa partida')).packaging, undefined);
  assert.equal((await sendPackagingIntent(db, 'COTEJAR_PARTIDA', 'Verifica esa partida')).packaging, undefined);
  assert.equal(db.checkpoint.state, 'PENDIENTE');
  const previousRevision = db.checkpoint.revision;
  await openPackagingDiscrepancy(db, { type: 'MAQUILA_3Q', referenceId: 17, userId: 5,
    details: db.checkpoint.details });
  assert.notEqual(db.checkpoint.revision, previousRevision);
  const late = await sendPackagingIntent(db, 'COTEJAR_PARTIDA', 'Ya cotejé esa partida');
  assert.match(late.message, /quedó bloqueada/u);
  assert.equal(db.checkpoint.state, 'PENDIENTE');
  const verified = await sendPackagingIntent(db, 'COTEJAR_PARTIDA', 'Ya cotejé esa partida');
  assert.equal(db.checkpoint.state, 'COTEJADO');
  assert.equal(verified.packaging, undefined);
  assert.match(verified.message, /L-11-D24 \| D24/u);
  assert.match(verified.message, /L-13 \| A1/u);
  assert.doesNotMatch(verified.message, /lote L-11 \| A1/u);
  const final = await send('confirmo despacho ID 3Q-17');
  assert.equal(final.packaging.reviewRevision, db.checkpoint.revision);
  assert.deepEqual(final.packaging.lines.map(line => [line.stockId, line.quantity]), [[211, 1], [113, 1]]);
});

test('D03 cannot borrow a reported lot when the physical check gives a different location or no unique stock', async () => {
  const db = fixture();
  const send = rawText => advanceDispatchPackaging({ db, userId: 4, rawText });
  await send('Confirma el despacho ID 60');
  await send('1 caja Vinagre y 1 tapa');
  const phrase = 'Tomé la caja Vinagre de D24, lote L-11-D24.';
  await sendPackagingIntent(db, 'REPORTAR_DISCREPANCIA', phrase, phrase,
    { producto: 'Vinagre', ubicacion: 'D24', lote: 'L-11-D24' });
  const partial = 'Ya cotejé que está en A1.';
  const result = await sendPackagingIntent(db, 'COTEJAR_PARTIDA', partial, partial, { ubicacion: 'A1' });
  assert.match(result.message, /indica juntos el lote y la ubicación/u);
  const missing = 'Cotejé el lote AUSENTE en D24.';
  const rejected = await sendPackagingIntent(db, 'COTEJAR_PARTIDA', missing, missing,
    { ubicacion: 'D24', lote: 'AUSENTE' });
  assert.match(rejected.message, /no está disponible/u);
  assert.equal(db.checkpoint.state, 'PENDIENTE');
  assert.equal((await send('confirmo despacho ID 60')).packaging, undefined);
});

test('typed review opens customer or 3Q picking directly without offering final consent on an empty draft', async () => {
  const scenarios = [
    ['Quiero revisar el embalaje del despacho ID 60.', 'SIIGO', 60, /lote PT-A \| ubicación B13/u],
    ['Muéstrame cómo va la salida 3Q-17', 'MAQUILA_3Q', 17, /lote MP-A \| ubicación C2/u],
  ];
  for (const [phrase, type, ref, picking] of scenarios) {
    const db = fixture();
    const result = await sendPackagingIntent(db, 'REVISAR_BORRADOR', phrase);
    assert.deepEqual([db.saved.type, db.saved.referenceId], [type, ref]);
    assert.match(result.message, picking);
    assert.match(result.message, /Cuántas cajas/u);
    assert.doesNotMatch(result.message, /confirmo despacho/iu);
    assert.equal(result.packaging, undefined);
    assert.equal(db.writes, 1);
    await sendPackagingIntent(db, 'REVISAR_BORRADOR', phrase);
    assert.equal(db.writes, 1);
  }
});

test('typed review rejects ambiguous or absent references and does not replace a different active draft', async () => {
  const existing = { type: 'MAQUILA_3Q', referenceId: 60, boxes: [{ quantity: 1 }] };
  const db = fixture({ draft: existing });
  await assert.rejects(sendPackagingIntent(db, 'REVISAR_BORRADOR', 'Revisa el despacho ID 60'), /3Q-60/u);
  assert.deepEqual(db.saved, existing);
  assert.equal(db.writes, 0);

  for (const [phrase, evidence, extra] of [
    ['Revisa despacho ID 60 e ID 61'], ['Revisa el embalaje'], ['Revisa despacho ID 60-A'],
    ['Revisa despacho ID 60.4'], ['Revisa despacho ID 60', 'Revisa despacho ID 61'],
    ['Revisa despacho ID 60', 'Revisa despacho', {}],
    ['Revisa despacho ID 60', 'Revisa despacho ID 60', { confirmacion: true }],
  ]) {
    const empty = fixture();
    await assert.rejects(sendPackagingIntent(empty, 'REVISAR_BORRADOR', phrase, evidence, extra));
    assert.equal(empty.writes, 0);
  }
  const expired = fixture({ draft: existing, expired: true });
  await sendPackagingIntent(expired, 'REVISAR_BORRADOR', 'Revisa despacho ID 60');
  assert.equal(expired.saved.type, 'SIIGO');
  assert.deepEqual(expired.saved.boxes, []);

  const concurrent = fixture({ concurrentDraft: existing });
  await assert.rejects(sendPackagingIntent(concurrent, 'REVISAR_BORRADOR', 'Revisa despacho ID 60'), /3Q-60/u);
  assert.deepEqual(concurrent.saved, existing);
});

test('typed discard clears only the addressed packaging draft, not a disputed or instructional request', async () => {
  const db = fixture();
  await sendPackagingIntent(db, 'REVISAR_BORRADOR', 'Quiero revisar el despacho ID 60');
  for (const [phrase, evidence] of [
    ['Revisa el borrador de embalaje'], ['¿Cómo descarto el borrador?'],
    ['No borres el borrador'], ['Descarta el borrador y confirma'],
    ['Descarta el borrador del ID 3Q-60'], ['Por favor descarta el borrador', 'descarta el borrador'],
  ]) {
    await assert.rejects(sendPackagingIntent(db, 'DESCARTAR_BORRADOR', phrase, evidence));
    assert.equal(db.saved.referenceId, 60);
  }
  const discarded = await sendPackagingIntent(db, 'DESCARTAR_BORRADOR', '¿Puedes descartar este borrador de embalaje?');
  assert.match(discarded.message, /sigue pendiente/u);
  assert.equal(discarded.packaging, undefined);
  assert.equal(db.saved, null);
  const retry = await sendPackagingIntent(db, 'DESCARTAR_BORRADOR', 'Descarta el borrador de embalaje');
  assert.match(retry.message, /No hay un borrador/u);
  assert.equal(db.writes, 2);
});

test('an unresolved box correction invalidates the prior review until explicitly resolved', async () => {
  const db = fixture();
  const send = rawText => advanceDispatchPackaging({ db, userId: 4, rawText });
  await send('Confirma el despacho ID 60');
  await send('1 caja Vinagre y 1 tapa de caja máster');
  assert.equal(db.saved.reviewShown, true);
  await send('2 cajas de tipo desconocido');
  assert.equal(db.saved.reviewShown, false);
  assert.deepEqual(db.saved.lines, []);
  const early = await send('confirmo despacho ID 60');
  assert.equal(early.packaging, undefined);
  assert.match(early.message, /opción N/u);
  assert.doesNotMatch(early.message, /confirmo despacho/iu);
  await send('2 cajas Vinagre');
  assert.equal(db.saved.pendingBoxQty, null);
  assert.equal((await send('confirmo despacho ID 60')).packaging.lines[0].quantity, 2);
});

test('zero declaration recognizes own warehouse qualification but refuses a doubt about it', async () => {
  const db = fixture();
  await advanceDispatchPackaging({ db, userId: 4, rawText: 'Confirma el despacho ID 60' });
  await advanceDispatchPackaging({ db, userId: 4, rawText: '1 caja Vinagre y 1 tapa' });
  const fragment = 'No usé cajas ni tapas de caja máster de la bodega';
  await assert.rejects(sendPackagingIntent(db, 'SIN_EMBALAJE', `Creo que ${fragment}.`, fragment));
  await assert.rejects(sendPackagingIntent(db, 'SIN_EMBALAJE', `${fragment}, todavía está por verificar.`, fragment));
  await assert.rejects(sendPackagingIntent(db, 'SIN_EMBALAJE', `No estoy seguro. ${fragment}.`));
  await assert.rejects(sendPackagingIntent(db, 'SIN_EMBALAJE', `${fragment}. En realidad usé una tapa.`));
  await assert.rejects(sendPackagingIntent(db, 'SIN_EMBALAJE', `¿${fragment}?`));
  assert.equal(db.saved.lidsQuantity, 1);
  const result = await sendPackagingIntent(db, 'SIN_EMBALAJE',
    `Me corrijo: este pedido salió con el embalaje que ya traía. ${fragment}.`);
  assert.match(result.message, /0 cajas[\s\S]*Tapas de caja máster\*: 0 und/u);
  assert.deepEqual(db.saved.lines, []);
  assert.equal(result.packaging, undefined);
});

test('una base sin migrar no interrumpe otros mensajes ni autoriza el despacho', async () => {
  const db = { execute: async () => { throw Object.assign(new Error('missing'), { code: 'ER_NO_SUCH_TABLE' }); } };
  assert.equal(await pendingDispatchPackagingDraft(db, 4), null);
  await assert.rejects(advanceDispatchPackaging({ db, userId: 4,
    rawText: 'confirma despacho ID 60' }), /missing/u);
});

test('un despacho Siigo exige resumen y segunda confirmación sin inferir capacidad', async () => {
  const db = fixture();
  const base = { db, userId: 4, params: {} };
  const first = await advanceDispatchPackaging({ ...base, rawText: 'Confirma el despacho ID 60' });
  assert.match(first.message, /cuántas cajas/iu);
  assert.match(first.message, /0 cajas y 0 tapas/u);
  const choices = await advanceDispatchPackaging({ ...base, rawText: '2 cajas y 1 tapa' });
  assert.match(choices.message, /00040-CMV/u);
  const review = await advanceDispatchPackaging({ ...base, rawText: 'opción 1' });
  assert.match(review.message, /2 und/u);
  assert.match(review.message, /Tapas de caja máster\*: 1 und/u);
  assert.match(review.message, /Verifica si es correcto/u);
  assert.match(review.message, /\*Productos alistados\*[\s\S]+Producto demo\* \(PRODUCTO-QA\)\n +1 und \| lote PT-A \| ubicación B13[\s\S]+2 und \| lote PT-B \| ubicación B14[\s\S]+\*Embalaje que se descontará al confirmar\*/u);
  assert.match(review.message, /Si la cantidad, el lote o la ubicación de alguna partida no coincide[^.]+no confirmes/u);
  assert.equal((review.message.match(/\*confirmo despacho ID 60\*/gu) || []).length, 1);
  const correction = await advanceDispatchPackaging({ ...base, rawText: '3 cajas' });
  assert.match(correction.message, /00040-CMV\): 3 und/u);
  const final = await advanceDispatchPackaging({ ...base, rawText: 'confirmo despacho ID 60' });
  assert.equal(final.type, 'SIIGO');
  assert.deepEqual(final.packaging.lines.map(line => [line.sku, line.quantity]),
    [['00040-CMV', 3], ['00283-TPDCJM', 1]]);
  assert.deepEqual(checkedPackaging(final.packaging), [
    { stockId: 111, quantity: 3 }, { stockId: 113, quantity: 1 },
  ]);
});

test('una salida 3Q admite cero cajas y cero tapas, pero no otro ID durante el borrador', async () => {
  const db = fixture();
  const base = { db, userId: 4, params: { id_despacho: 17 } };
  await advanceDispatchPackaging({ ...base, rawText: 'Confirma el despacho ID 3Q-17' });
  const review = await advanceDispatchPackaging({ ...base, rawText: '0 cajas y 0 tapas' });
  assert.match(review.message, /0 cajas/u);
  assert.match(review.message, /\*Materiales alistados para 3Q\*[\s\S]+125\.5 g \| lote MP-A \| ubicación C2[\s\S]+\*Cajas declaradas\*/u);
  await assert.rejects(
    advanceDispatchPackaging({ ...base, rawText: 'confirmo despacho ID 18' }),
    /no coincide/u
  );
  const final = await advanceDispatchPackaging({ ...base, rawText: 'confirmo despacho ID 3Q-17' });
  assert.equal(final.type, 'MAQUILA_3Q');
  assert.deepEqual(final.packaging.lines, []);
});

test('un borrador anterior al resumen combinado muestra las partidas antes de poder confirmar', async () => {
  const draft = { type: 'SIIGO', referenceId: 60, reviewShown: true,
    boxesDeclared: true, lidsDeclared: true, lidsQuantity: 0, boxes: [], lines: [] };
  const base = { db: fixture({ draft }), userId: 4, rawText: 'confirmo despacho ID 60' };
  const refresh = await advanceDispatchPackaging(base);
  assert.match(refresh.message, /Productos alistados/u);
  assert.equal(refresh.packaging, undefined);
  assert.deepEqual((await advanceDispatchPackaging(base)).packaging.lines, []);
});

test('sin partidas alistadas no se muestra una confirmación', async () => {
  const base = { db: fixture({ picking: [] }), userId: 4 };
  await advanceDispatchPackaging({ ...base, rawText: 'Confirma el despacho ID 60' });
  const reply = await advanceDispatchPackaging({ ...base, rawText: '0 cajas y 0 tapas' });
  assert.match(reply.message, /No hay partidas alistadas/u);
  assert.doesNotMatch(reply.message, /\*confirmo despacho/u);
  assert.equal(reply.draft.reviewShown, false);
});

test('puede escoger una caja sin SKU y confirmar la frase copiada, nunca un ID solo', async () => {
  const base = { db: fixture(), userId: 4 };
  const advance = rawText => advanceDispatchPackaging({ ...base, rawText });
  const first = await advance('*confirmo despacho ID 60*');
  assert.match(first.message, /cuántas cajas/iu);
  assert.equal(first.packaging, undefined);

  const choices = await advance('Usé una caja y una tapa');
  assert.match(choices.message, /2\. CAJA MASTER CREA GUMS/u);
  const review = await advance('opción 2');
  assert.match(review.message, /00042-CMCG\): 1 und/u);
  assert.match(review.message, /Tapas de caja máster\*: 1 und/u);

  for (const rawText of ['ID 60', '*ID 60*', '*confirmo despacho ID 60', '*confirmo despacho ID 60* y solo una unidad']) {
    const response = await advance(rawText);
    assert.equal(response.packaging, undefined);
  }
  await assert.rejects(advance('*confirmo despacho ID 61*'), /no coincide/u);
  const final = await advance('*Confirmo el despacho ID 60*');
  assert.deepEqual(final.packaging.lines.map(row => [row.sku, row.quantity]), [['00042-CMCG', 1], ['00283-TPDCJM', 1]]);
});

const creaBox = { productId: 12, sku: '00042-CMCG', name: 'CAJA MASTER CREA GUMS x 24', quantity: 3 };
const demoBox = { productId: 14, sku: 'QA-CAJA', name: 'CAJA MASTER DE PRUEBA x 24', quantity: 1 };
const vinagreBox = { productId: 11, sku: '00040-CMV', name: 'CAJA MASTER VINAGRE x 24', quantity: 2 };

function reviewedDraft(overrides = {}) {
  return { type: 'SIIGO', referenceId: 60, boxes: [creaBox], boxesDeclared: true,
    lidsQuantity: 1, lidsDeclared: true, reviewShown: true, reviewIncludesPicking: true,
    lines: [{ stockId: 112, quantity: 3 }, { stockId: 113, quantity: 1 }], ...overrides };
}

function structured(db, rawText, intent, params = {}) {
  return advanceDispatchPackaging({ db, userId: 4, rawText,
    params: { intencion_embalaje: intent, ...params } });
}

test('D01 reemplaza por alias, conserva las otras cajas, tapas y picking, y requiere otra confirmación', async () => {
  const db = fixture({ draft: reviewedDraft({ boxes: [creaBox, demoBox] }) });
  const evidencia = 'cambia las tres cajas de CreaGums por dos cajas máster de Vinagre';
  const result = await structured(db, `Despacho ID 60: ${evidencia}; confirmo despacho ID 60.`,
    { tipo: 'REEMPLAZAR_CAJA', caja_anterior: 'CreaGums', caja_nueva: 'Vinagre', cantidad: 2, evidencia });
  assert.equal(result.packaging, undefined);
  assert.doesNotMatch(result.message, /00042-CMCG/u);
  assert.match(result.message, /PT-A[\s\S]+PT-B[\s\S]+00040-CMV\): 2 und[\s\S]+QA-CAJA\): 1 und/u);
  assert.match(result.message, /Tapas de caja máster\*: 1 und/u);
  assert.match(result.message, /\*confirmo despacho ID 60\*/u);
  assert.deepEqual(db.saved.boxes, [vinagreBox, demoBox]);
  assert.equal(db.writes, 1);

  const final = await advanceDispatchPackaging({ db, userId: 4, rawText: 'confirmo despacho ID 60' });
  assert.deepEqual(checkedPackaging(final.packaging), [
    { stockId: 111, quantity: 2 }, { stockId: 114, quantity: 1 }, { stockId: 113, quantity: 1 },
  ]);
  assert.equal(db.writes, 1);
});

test('D01 usa la única caja anterior y mantiene la cantidad si no se declara otra', async () => {
  const db = fixture({ draft: reviewedDraft() });
  const evidencia = 'La caja correcta fue 00040-CMV';
  const intent = { tipo: 'REEMPLAZAR_CAJA', caja_nueva: '00040-CMV', evidencia };
  for (let i = 0; i < 2; i += 1) {
    const result = await structured(db, evidencia, intent);
    assert.equal(result.packaging, undefined);
    assert.deepEqual(result.draft.boxes, [{ ...vinagreBox, quantity: 3 }]);
  }
});

test('D01 rechaza ambigüedad, SKU ya declarado y datos no literales o no ligados a la caja nueva', async () => {
  const cases = [
    [[creaBox, demoBox], 'cambia a la caja de Vinagre', {}, /una sola caja/u],
    [[creaBox, vinagreBox], 'cambia CreaGums por Vinagre', { caja_anterior: 'CreaGums' }, /ya está declarada/u],
    [[creaBox], 'cambia Demo por Vinagre', { caja_anterior: 'Demo' }, /ya declarada/u],
    [[creaBox], 'cambia a la caja master', { caja_nueva: 'caja master' }, /inequívoco/u],
    [[creaBox], 'cambia a Vinagreta', {}, /literalmente/u],
    [[creaBox], 'cambia a Vinagreta', { evidencia: 'cambia a Vinagre' }, /palabras completas/u],
    [[creaBox], 'cambia a Vinagre', { caja_anterior: 'CreaGums' }, /literalmente/u],
    [[creaBox], 'cambia a Vinagre', { evidencia: 'usé Vinagre' }, /quieres registrar o cambiar/u],
    [[creaBox], 'cambia a Vinagre', { evidencia: 'cambia a' }, /literalmente/u],
    [[creaBox], 'cambia 2 cajas de CreaGums por una caja de Vinagre', { cantidad: 2 }, /cantidad entera/u],
    [[creaBox], 'cambia 2 cajas de CreaGums por la caja de Vinagre', { cantidad: 2 }, /cantidad entera/u],
    [[creaBox], 'cambia a 2 cajas de Vinagre', { cantidad: '2' }, /cantidad entera/u],
    [[creaBox], 'cambia a 1,2 cajas de Vinagre', { cantidad: 2 }, /cantidad entera/u],
    [[creaBox], 'cambia a -2 cajas de Vinagre', { cantidad: 2 }, /cantidad entera/u],
    [[creaBox], 'despacho ID 60 Caja master Vinagre',
      { caja_nueva: 'Caja master Vinagre', cantidad: 60 }, /cantidad entera/u],
  ];
  for (const [boxes, text, changes, error] of cases) {
    const draft = reviewedDraft({ boxes });
    const db = fixture({ draft });
    await assert.rejects(structured(db, text, { tipo: 'REEMPLAZAR_CAJA', caja_nueva: 'Vinagre',
      evidencia: text, ...changes }), error, text);
    assert.equal(db.writes, 0, text);
    assert.deepEqual(db.saved, draft, text);
  }
});

test('D02 declara ambos ceros, borra la opción pendiente y deja solo picking tras la corrección', async () => {
  const cases = [
    ['Para ese envío usé otro empaque: no usé cajas ni tapas.', 'no usé cajas ni tapas'],
    ['Corrijo: no utilicé ni cajas ni tapas máster.', 'no utilicé ni cajas ni tapas máster'],
    ['No se usaron cajas ni tapas.', 'No se usaron cajas ni tapas'],
    ['Para el despacho ID 60, 0 cajas y 0 tapas.', '0 cajas y 0 tapas'],
    ['Sin embalaje propio, despacho 60', 'Sin embalaje propio'],
  ];
  for (const [text, evidencia] of cases) {
    const db = fixture({ draft: reviewedDraft({ pendingBoxQty: 2 }) });
    const result = await structured(db, text, { tipo: 'SIN_EMBALAJE', evidencia });
    assert.equal(result.packaging, undefined, text);
    assert.match(result.message, /PT-A[\s\S]+PT-B[\s\S]+0 cajas[\s\S]+Tapas de caja máster\*: 0 und/u);
    assert.doesNotMatch(result.message, /00042-CMCG|00283-TPDCJM/u);
    assert.deepEqual(db.saved.boxes, []);
    assert.deepEqual(db.saved.lines, []);
    assert.equal(db.saved.boxesDeclared, true);
    assert.equal(db.saved.lidsDeclared, true);
    assert.equal(db.saved.lidsQuantity, 0);
    assert.equal(db.saved.pendingBoxQty, null);
    assert.equal(db.writes, 1);

    const final = await advanceDispatchPackaging({ db, userId: 4, rawText: 'confirmo despacho ID 60' });
    assert.deepEqual(final.packaging, { boxesDeclared: true, lidsDeclared: true, lines: [] });
  }
});

test('D02 no borra ante una negación parcial, duda o contradicción', async () => {
  const cases = [
    ['No usé cajas', 'No usé cajas'],
    ['No usé cajas de Vinagre ni tapas', 'No usé cajas de Vinagre ni tapas'],
    ['No usé cajas ni tapas de Vinagre', 'No usé cajas ni tapas'],
    ['No usé cajas ni tapas, pero usé 1 tapa', 'No usé cajas ni tapas'],
    ['No usé cajas ni tapas; en realidad usé cajas', 'No usé cajas ni tapas'],
    ['¿No usé cajas ni tapas?', 'No usé cajas ni tapas'],
    ['No es cierto que no usé cajas ni tapas', 'no usé cajas ni tapas'],
  ];
  for (const [text, evidencia] of cases) {
    const draft = reviewedDraft();
    const db = fixture({ draft });
    await assert.rejects(structured(db, text, { tipo: 'SIN_EMBALAJE', evidencia }), /explícitamente/u, text);
    assert.equal(db.writes, 0, text);
    assert.deepEqual(db.saved, draft);
  }
});

test('D02 mantiene el picking de una remisión 3Q pendiente en el resumen nuevo', async () => {
  const db = fixture({ draft: reviewedDraft({ type: 'MAQUILA_3Q', referenceId: 17 }) });
  const evidencia = 'No usé ninguna caja ni ninguna tapa';
  const result = await structured(db, `Despacho ID 3Q-17: ${evidencia}.`, { tipo: 'SIN_EMBALAJE', evidencia });
  assert.equal(result.packaging, undefined);
  assert.match(result.message, /125\.5 g \| lote MP-A \| ubicación C2[\s\S]+0 cajas[\s\S]+confirmo despacho ID 3Q-17/u);
});

test('las correcciones requieren un borrador vigente de un despacho aún pendiente', async () => {
  const evidencia = 'No usé cajas ni tapas';
  const intent = { tipo: 'SIN_EMBALAJE', evidencia };
  for (const [options, error] of [
    [{}, /borrador de embalaje vigente/u],
    [{ draft: reviewedDraft(), expired: true }, /borrador de embalaje vigente/u],
    [{ draft: reviewedDraft(), state: 'despachado' }, /ya está confirmado/u],
    [{ draft: reviewedDraft(), state: 'anulado' }, /no está en picking/u],
    [{ draft: reviewedDraft(), state: null }, /no existe/u],
    [{ draft: reviewedDraft({ type: 'MAQUILA_3Q', referenceId: 17 }), shipmentState: 'CONFIRMADO' }, /ya está confirmado/u],
  ]) {
    const db = fixture(options);
    const ref = options.draft?.type === 'MAQUILA_3Q' ? '3Q-17' : '60';
    await assert.rejects(structured(db, `Despacho ID ${ref}: ${evidencia}`, intent), error);
    assert.equal(db.writes, 0);
  }
});

test('manda el ID literal del borrador, no un ID o confirmación modelados ni un segundo ID del mensaje', async () => {
  const db = fixture({ draft: reviewedDraft() });
  const evidencia = 'No usé cajas ni tapas';
  const intent = { tipo: 'SIN_EMBALAJE', evidencia };
  for (const other of ['ID 61', 'despacho 61', '3Q-60']) {
    await assert.rejects(structured(db, `ID 60: ${evidencia} para ${other}`, intent), /no coincide/u);
  }
  for (const extra of [{ id_despacho: 60 }, { confirmacion: true }]) {
    await assert.rejects(structured(db, evidencia, intent, extra), /solo la intención/u);
  }
  await assert.rejects(structured(db, evidencia, { ...intent, confirmacion: true }), /campos que no corresponden/u);
  await assert.rejects(structured(db, '*confirmo despacho ID 60*', intent), /quieres registrar o cambiar/u);
  assert.equal(db.writes, 0);
});

test('si no se puede generar el nuevo resumen no se reutiliza la revisión anterior', async () => {
  const db = fixture({ draft: reviewedDraft(), picking: [] });
  const evidencia = 'No usé cajas ni tapas';
  const result = await structured(db, evidencia, { tipo: 'SIN_EMBALAJE', evidencia });
  assert.match(result.message, /No hay partidas alistadas/u);
  assert.doesNotMatch(result.message, /\*confirmo despacho/u);
  assert.equal(db.saved.reviewShown, false);
  assert.equal(db.saved.reviewIncludesPicking, false);
  const next = await advanceDispatchPackaging({ db, userId: 4, rawText: 'confirmo despacho ID 60' });
  assert.equal(next.packaging, undefined);
});
