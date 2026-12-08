const test = require('node:test');
const assert = require('node:assert/strict');
const {
  advanceCloseGuide, closeFields, closeOrderReference, confirmed, guideSummary, isCloseFollowup,
  isUncertainConformingCount,
} = require('../api/_lib/production-close-guide');
const { hasProductionCloseIntent } = require('../api/_lib/production-close-input');

const grayCap = { producto_id: 703, unidad: 'und', sku: '00003-TPGG', nombre: 'TAPA TARRO GRANDE GRIS x 120' };
const otherGrayCap = { producto_id: 704, unidad: 'und', sku: 'QA-TAPA-GRIS', nombre: 'TAPA ROSCA GRIS' };

test('distingue un conteo conforme dudoso de una corrección o una duda sobre el insumo', () => {
  for (const phrase of ['No sé cuántas conformes quedaron', 'Quizá quedaron ocho buenas',
    'No estoy seguro del conteo', 'Fueron ocho buenas o nueve, lo reviso', 'Salieron 8 o 9 unidades conformes']) {
    assert.equal(isUncertainConformingCount(phrase), true, phrase);
  }
  for (const phrase of ['Fueron ocho buenas, no nueve', 'Quedaron nueve buenas y no sé si repuse dos tapas',
    'Quedaron nueve buenas y cambié dos o tres tapas', 'No sé si hubo uno o dos no conformes',
    'Hubo nueve buenas y no recuerdo el lote, ¿qué opciones hay en A18?']) {
    assert.equal(isUncertainConformingCount(phrase), false, phrase);
  }
});

function fakeDb({ orderId = 97, planned = 2, initialDraft = null,
  invalidLots = [], stockAvailable = 100, replacementOptions = null, withGomas = false,
  withTarros = false, extraMaterials = [],
  stockLocations = {}, inactiveLocations = [] } = {}) {
  let stored = initialDraft;
  let freeStock = stockAvailable;
  const writes = [];
  const queries = [];
  const aliasTerms = [];
  return {
    writes, queries, aliasTerms,
    async beginTransaction() {}, async commit() {}, async rollback() {},
    setFreeStock(value) { freeStock = value; },
    async execute(sql, params) {
      queries.push(sql);
      if (sql.includes('FROM produccion_cierre_borradores')) return [stored ? [{ payload_json: stored }] : []];
      if (sql.includes('FROM lots') && sql.includes('UPPER(lpn)')) return [invalidLots.includes(params[0])
        ? [] : [{ id: 1, lpn: String(params[0]).toUpperCase(), qty_current: Math.max(freeStock, 100),
          status: 'DISPONIBLE', bodega_id: 1 }]];
      if (sql.includes('FROM stock s JOIN lots l')) return [(replacementOptions || [
        { lote: 'ACC-260910-TPBI', ubicacion: 'A8', disponible: freeStock, vence: '2027-09-30' },
        { lote: 'R5-260923-LINER', ubicacion: 'A14', disponible: freeStock, vence: '2028-06-30' },
        { lote: 'AA-260929-01-ETASH', ubicacion: 'A1', disponible: freeStock, vence: '2028-06-30' },
      ]).filter(row => Number(row.disponible) >= Number(params[1])
        && (replacementOptions || row.ubicacion === (Number(params[0]) === 35 ? 'A14'
          : Number(params[0]) === 17 ? 'A1' : 'A8'))
        && (!params[3] || row.ubicacion === params[3]))];
      if (sql.includes('FROM stock s JOIN ubicaciones u')) return [[{
        id: 1, ubicacion_id: stockLocations[params[1]] === 'A14' ? 14
          : Number(params[0]) === 35 ? 14 : Number(params[0]) === 17 ? 1 : 8,
        cantidad: freeStock, reservada: 0,
        ubicacion: stockLocations[params[1]] || (Number(params[0]) === 35 ? 'A14' : Number(params[0]) === 17 ? 'A1' : 'A8'),
      }]];
      if (sql.includes('FROM webhook_logs')) return [[]];
      if (sql.includes('FROM notificaciones_salida')) return [[{ evento: `production_started:${orderId}` }]];
      if (sql.includes('FROM ordenes_produccion op')) return [[{
        id: orderId, codigo_orden: `OP-20260924-${String(orderId).padStart(6, '0')}`, estado: 'EN_PROCESO',
        cantidad_planeada: Number(planned).toFixed(3), producto_id: 74,
        sku: '00102-PTASH60', producto: 'ASHWAGANDHA X 60',
      }]];
      if (sql.includes('FROM producto_ubicaciones')) return [[{ codigo: 'C2' }]];
      if (sql.includes('FROM ubicaciones u JOIN bodegas b')) {
        const codigo = String(params[0]).toUpperCase();
        return [inactiveLocations.includes(codigo) ? [] : [{ codigo }]];
      }
      if (sql.includes('FROM produccion_materiales pm JOIN productos')) return [[{
        producto_id: 6, unidad: 'und', sku: '00001-TPBI', nombre: 'TAPA TARRO CUADRADO BLANCO',
      }, { producto_id: 17, unidad: 'und', sku: '00017-ETASH60', nombre: 'ETIQUETA ASHWAGANDHA' },
      { producto_id: 35, unidad: 'und', sku: '00035-LNTP60', nombre: 'LINER TARRO x 60' },
      ...(withTarros ? [{ producto_id: 36, unidad: 'und', sku: '00006-TRP', nombre: 'TARRO CUADRADO x 60' }] : []),
      ...(withGomas ? [{ producto_id: 50, unidad: 'g', sku: '00050-MPRO', nombre: 'GOMAS PROBIOTICOS' }] : []),
      ...extraMaterials]];
      if (sql.includes('FROM productos p') && sql.includes('LEFT JOIN skus')) {
        const products = [
          { id: 6, siigo_code: '00001-TPBI', nombre: 'TAPA TARRO CUADRADO BLANCO' },
          { id: 17, siigo_code: '00017-ETASH60', nombre: 'ETIQUETA ASHWAGANDHA' },
          { id: 35, siigo_code: '00035-LNTP60', nombre: 'LINER TARRO x 60' },
          ...(withTarros ? [{ id: 36, siigo_code: '00006-TRP', nombre: 'TARRO CUADRADO x 60' }] : []),
          ...[grayCap, otherGrayCap].map(row => ({ id: row.producto_id, siigo_code: row.sku, nombre: row.nombre, unit_label: row.unidad })),
        ];
        const scoped = params.slice(3);
        return [products.filter(item => (!scoped.length || scoped.includes(item.id))
          && (Number(params[0]) === item.id
            || String(params[1]).toUpperCase() === item.siigo_code))];
      }
      if (sql.includes('FROM producto_aliases pa')) { aliasTerms.push(params[0]); return [[/gomas?/u.test(params[0]) && withGomas ? {
        id: 50, siigo_code: '00050-MPRO', nombre: 'GOMAS PROBIOTICOS',
        unit_label: 'g', alias: 'gomas',
      } : /^tarros?$/u.test(params[0]) && withTarros ? {
        id: 36, siigo_code: '00006-TRP', nombre: 'TARRO CUADRADO x 60',
        unit_label: 'und', alias: 'tarros',
      } : /^liners?$/u.test(params[0]) ? {
        id: 35, siigo_code: '00035-LNTP60', nombre: 'LINER TARRO x 60',
        unit_label: 'und', alias: 'liners',
      } : /^etiquetas?$/u.test(params[0]) ? {
        id: 17, siigo_code: '00017-ETASH60', nombre: 'ETIQUETA ASHWAGANDHA',
        unit_label: 'und', alias: 'etiqueta',
      } : {
        id: 6, siigo_code: '00001-TPBI', nombre: 'TAPA TARRO CUADRADO BLANCO',
        unit_label: 'und', alias: 'tapa',
      }]]; }
      if (sql.includes('INSERT INTO produccion_cierre_borradores')) {
        stored = params[2]; writes.push(sql); return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
}

test('quitar una partida explícita modifica solo el borrador y no se reaplica a una partida renumerada', async () => {
  const first = { sku: '00001-TPBI', producto: 'Tapas', cantidad: 1, unidad: 'und', lote: 'TPBI-1', ubicacion: 'B11', motivo: 'rosca' };
  const other = { sku: '00035-LNTP60', producto: 'Liner', cantidad: 2, unidad: 'und', lote: 'LINER-2', ubicacion: 'A14', motivo: 'ruptura' };
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, wasteClassified: true, reason: 'la tapa no selló',
    location: 'C2', materials: [first, other], materialsAnswered: true, reviewShown: true };
  const db = fakeDb({ orderId: 113, planned: 20, initialDraft });
  const text = 'Quita la partida 1 de las tapas del borrador de cierre. Esa reposición no ocurrió.';
  const send = ({ rawText = text, evidencia = rawText, edit = { partida: 1, eliminar: true }, fields = {} } = {}) =>
    advanceCloseGuide({ db, userId: 7, rawText, implicitContext: true, params: { editar_borrador: true, evidencia,
      avance_cierre: { material: edit, ...fields } } });
  for (const rawText of ['No quites la partida 1.', '¿Puedo quitar la partida 1?', 'Elimina la partida 1 y 2.',
    'No repuse materiales en la partida 1.', 'Cambia la cantidad de la partida 1.', 'Quita el lote de la partida 1.']) {
    await assert.rejects(send({ rawText }), /Indica explícitamente/u, rawText);
  }
  await assert.rejects(send({ edit: { partida: 2, eliminar: true } }), /Indica explícitamente/u);
  await assert.rejects(send({ fields: { conformes: 20 } }), /en un mensaje separado/u);
  await assert.rejects(send({ edit: { partida: 1, eliminar: true, cantidad: 0 } }), /Indica explícitamente/u);
  await assert.rejects(send({ rawText: 'Retira la partida 1 de los liners.',
    edit: { partida: 1, producto: 'liners', eliminar: true } }), /no coincide/u);
  assert.equal(db.writes.length, 0);

  const removed = await send();
  assert.equal(removed.materialIntent, 'QUITAR_REPOSICION_REGISTRADA');
  assert.match(removed.message, /Quité la partida 1/u);
  assert.deepEqual(removed.draft.materials, [other]);
  assert.equal(removed.draft.conforming, 18);
  assert.equal(removed.draft.waste, 2);
  assert.equal(removed.draft.location, 'C2');
  assert.equal(removed.params, undefined);
  await assert.rejects(send(), /ya quitó una partida/u);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
});

test('consultar un borrador por ID solo muestra el borrador vigente del mismo operador', async () => {
  const initialDraft = { orderId: 113, conforming: 17, waste: 2, reason: 'la tapa no selló',
    wasteClassified: true, location: 'C2', materials: [], materialsAnswered: true, reviewShown: true };
  const db = fakeDb({ orderId: 113, planned: 20, initialDraft });
  const text = 'Muéstrame el borrador de cierre de la OP ID 113';
  const send = (rawText = text, params = { ver_borrador: true, id_orden: 113 }, connection = db) =>
    advanceCloseGuide({ db: connection, userId: 7, rawText, params, implicitContext: false });
  for (const [message, fields] of [['Muéstrame el borrador', undefined], ['Confirmo cierre OP ID 113', undefined],
    [text, { ver_borrador: true, id_orden: 113, editar_borrador: true }],
    [text, { ver_borrador: true, id_orden: 113, confirmar_cierre: true }],
    [text, { ver_borrador: false, id_orden: 113 }]]) {
    await assert.rejects(send(message, fields), /sin incluir cambios ni confirmación/u);
  }
  await assert.rejects(send(text, { ver_borrador: true, id_orden: 114 }), /no coincide con el audio/u);
  await assert.rejects(send('Ver borrador OP ID 114', { ver_borrador: true, id_orden: 114 }), /No tienes un borrador/u);
  const noDraft = fakeDb({ orderId: 113 });
  await assert.rejects(send(text, undefined, noDraft), /No tienes un borrador/u);
  assert.equal(noDraft.queries.some(sql => /FROM ordenes_produccion op/u.test(sql)), false);
  for (const message of [text, 'Volvamos al resumen del borrador de la OP 113']) {
    const result = await send(message);
    assert.equal(result.closeDraftViewed, true);
    assert.equal(result.params, undefined);
    assert.match(result.message, /17 und[\s\S]+no lo edité ni cerré la orden/u);
    assert.doesNotMatch(result.message, /confirmo cierre OP/u);
  }
  assert.equal(db.writes.length, 0);
});

test('el resumen de solo lectura incluye las dos partidas aunque haya una revisión de lote abierta', async () => {
  const materials = [
    { producto: grayCap.nombre, sku: grayCap.sku, cantidad: 2, unidad: 'und', lote: 'TAPA-ACTUAL', ubicacion: 'B12', motivo: 'rotura' },
    { producto: 'Tarro', sku: '00007-TRG', cantidad: 1, unidad: 'und', lote: 'TARRO-ACTUAL', ubicacion: 'B18', motivo: 'hundido' },
  ];
  const rawText = 'Muéstrame lo anotado para el cierre de la OP ID 122.';
  for (const options of [[], [{ lote: 'TAPA-ALTERNA', ubicacion: 'B12', disponible: 20 }]]) {
    const initialDraft = { orderId: 122, conforming: 1, waste: 0, location: 'C7', materials,
      materialsAnswered: true, reviewShown: false, materialChoice: { target: 'existing', sku: grayCap.sku,
        producto: grayCap.nombre, originalLot: 'TAPA-ACTUAL', ubicacion: 'B12', options } };
    const db = fakeDb({ orderId: 122, initialDraft });
    const initial = structuredClone(initialDraft);
    const result = await advanceCloseGuide({ db, userId: 7, rawText, params: { ver_borrador: true, id_orden: 122 } });
    assert.equal(result.closeDraftViewed, true);
    assert.match(result.message, /Conformes: 1 und[\s\S]+No conformes.+0 und[\s\S]+C7/u);
    assert.match(result.message, /Partida 1.+TAPA-ACTUAL.+rotura.+B12/u);
    assert.match(result.message, /Partida 2.+TARRO-ACTUAL.+hundido.+B18/u);
    assert.match(result.message, options.length ? /Sigue pendiente el cotejo/u : /No hay otros lotes/u);
    assert.doesNotMatch(result.message, /elige lote|confirmo cierre/iu);
    assert.deepEqual(initialDraft, initial);
    assert.deepEqual(db.writes, []);
  }
});

test('el LLM distingue daño de insumo y consulta por ubicación sin depender del verbo ni elegir un lote', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: {
    orderId: 103, conforming: 8, waste: 0, wasteClassified: true, location: 'C1',
    materials: [], materialsAnswered: true, reviewShown: true,
  }, replacementOptions: [
    { lote: 'LOTE-A8', ubicacion: 'A8', disponible: 9, vence: '2028-01-01' },
    { lote: 'LOTE-A18', ubicacion: 'A18', disponible: 20, vence: '2028-01-01' },
  ] });
  const base = { db, userId: 7, implicitContext: true };
  const damage = 'Las del tarro se astillaron: fueron dos tapas';
  const reported = await advanceCloseGuide({ ...base, rawText: damage, params: { avance_materiales: {
    intencion: 'REPORTAR_DANO', producto: 'tapas', cantidad: 2, motivo: 'se astillaron', evidencia: damage,
  } } });
  assert.equal(reported.draft.waste, 0);
  assert.match(reported.message, /¿Repusiste 2 und de TAPA/u);
  await advanceCloseGuide({ ...base, rawText: 'Sí, las repuse' });
  const query = 'No guardé la referencia, pero las tomé de A8';
  const ask = ubicacion => advanceCloseGuide({ ...base, rawText: query, params: { avance_materiales: {
    intencion: 'BUSCAR_LOTES', evidencia: query, ubicacion,
  } } });
  await assert.rejects(ask('A18'), /ubicación real/u);
  const filtered = await ask('A8');
  assert.match(filtered.message, /LOTE-A8/u);
  assert.doesNotMatch(filtered.message, /LOTE-A18|confirmo cierre/u);
  assert.equal(filtered.draft.materialPending.lote, null);
  assert.equal(filtered.draft.materials.length, 0);
  assert.equal(filtered.draft.reviewShown, false);
  assert.equal((await advanceCloseGuide({ ...base, rawText: 'Confirmo cierre OP ID 103' })).params, undefined);
});

test('una reposición nueva con ubicación pero sin recordar el lote muestra opciones sin elegir', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: {
    orderId: 103, conforming: 8, waste: 0, wasteClassified: true, location: 'C1',
    materials: [], materialsAnswered: true, reviewShown: true,
  } });
  const base = { db, userId: 7, implicitContext: true };
  const phrase = 'Repuse dos tapas de A8 porque se partieron, pero no sé el lote';
  const result = await advanceCloseGuide({ ...base, rawText: phrase, params: { avance_materiales: {
    items: [{ producto: 'tapas', cantidad: 2, motivo: 'se partieron', ubicacion: 'A8' }],
  } } });
  assert.equal(result.draft.materialPending.ubicacion, 'A8');
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialPending.cantidad, 2);
  assert.equal(result.draft.materialPending.motivo, 'se partieron');
  assert.equal(result.draft.reviewShown, false);
  assert.match(result.message, /No elijas uno sin verificarlo/u);
});

test('una reposición interpretada por el LLM admite una frase indirecta y no inventa su lote', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: {
    orderId: 103, conforming: 8, waste: 0, wasteClassified: true, location: 'C1',
    materials: [], materialsAnswered: true, reviewShown: true,
  } });
  const base = { db, userId: 7, implicitContext: true };
  const phrase = 'Por la fisura hubo que usar dos tapas nuevas, de la caja de A8';
  const send = item => advanceCloseGuide({ ...base, rawText: phrase, params: { avance_materiales: {
    intencion: 'REGISTRAR_REPOSICION', items: [{ producto: 'tapas', cantidad: 2,
      evidencia: phrase, motivo: 'fisura', ubicacion: 'A8', ...item }],
  } } });
  await assert.rejects(send({ lote: 'ACC-260910-TPBI' }), /lote que viste físicamente/u);
  const result = await send({});
  assert.equal(result.materialIntent, 'REGISTRAR_REPOSICION');
  assert.equal(result.draft.waste, 0);
  assert.equal(result.draft.location, 'C1');
  assert.equal(result.draft.materialPending.cantidad, 2);
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialChoice.ubicacion, 'A8');
  assert.equal(result.draft.reviewShown, false);
  assert.match(result.message, /Elige el lote que verificaste físicamente/u);
});

test('C02: tapas grises requiere un único material compatible en la OP y no elige el lote', async () => {
  const initialDraft = { orderId: 113, materials: [], materialsAnswered: false, reviewShown: false };
  const replacementOptions = [
    { lote: 'TAPAS-B11', ubicacion: 'B11', disponible: 20 },
    { lote: '2026-10-07-Tapa', ubicacion: 'B12', disponible: 20 },
  ];
  const evidence = 'Para reponer, agarré dos tapas grises del B doce. No anoté el código del lote.';
  const send = (db, rawText = evidence) => advanceCloseGuide({ db, userId: 7, implicitContext: true,
    rawText, params: { avance_materiales: { intencion: 'REGISTRAR_REPOSICION', items: [{
      producto: 'tapas grises', cantidad: 2, ubicacion: 'B12', evidencia: rawText,
    }] } },
  });
  const opener = extraMaterials => fakeDb({ orderId: 113, planned: 20, initialDraft, replacementOptions, extraMaterials });
  const wrongCategory = { producto_id: 705, unidad: 'und', sku: 'QA-LINER', nombre: 'LINER PARA TAPA GRIS' };
  for (const [materials, error] of [[[], /No identifiqué el material/u],
    [[wrongCategory], /No identifiqué el material/u], [[grayCap, otherGrayCap], /varios productos/u]]) {
    const db = opener(materials);
    await assert.rejects(send(db), error);
    assert.equal(db.writes.length, 0);
    assert.equal(db.queries.some(sql => sql.includes('FROM stock s JOIN lots l')), false);
    assert.equal(db.queries.some(sql => sql.includes('LEFT JOIN skus')), false);
  }

  const db = opener([grayCap, grayCap]);
  await assert.rejects(send(db, 'Agarré dos tapas blancas del B doce.'), /qué insumo/u);
  assert.equal(db.writes.length, 0);
  const result = await send(db);
  assert.equal(result.materialIntent, 'REGISTRAR_REPOSICION');
  assert.equal(result.params, undefined);
  assert.equal(result.draft.materialPending.sku, grayCap.sku);
  assert.equal(result.draft.materialPending.cantidad, 2);
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialPending.ubicacion, 'B12');
  assert.deepEqual(result.draft.materials, []);
  assert.equal(result.draft.reviewShown, false);
  assert.deepEqual(result.draft.materialChoice.options.map(option => option.lote), ['2026-10-07-Tapa']);
  assert.match(result.message, /Elige el lote que verificaste físicamente/u);
  assert.doesNotMatch(result.message, /TAPAS-B11|confirmo cierre/u);
  assert.deepEqual(db.aliasTerms, []);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
});

test('C03: el conteo dudoso invalida la cantidad y el menú hasta recibir un conteo comprobado', async () => {
  const pending = { sku: grayCap.sku, producto: grayCap.nombre, cantidad: 2, unidad: 'und',
    lote: null, ubicacion: 'B12', motivo: 'ruptura' };
  const replacementOptions = [
    { lote: 'TAPAS-2', ubicacion: 'B12', disponible: 2 },
    { lote: 'TAPAS-5', ubicacion: 'B12', disponible: 5 },
  ];
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, wasteClassified: true, reason: 'sello abierto',
    location: 'C7', materials: [], materialsAnswered: false, reviewShown: false, materialPending: pending,
    materialChoice: { target: 'pending', sku: grayCap.sku, cantidad: 2, ubicacion: 'B12', options: replacementOptions } };
  const db = fakeDb({ orderId: 113, planned: 20, initialDraft, replacementOptions, extraMaterials: [grayCap] });
  const send = (rawText, advance) => advanceCloseGuide({ db, userId: 7, rawText, implicitContext: true,
    params: advance ? { avance_materiales: { evidencia: rawText, ...advance } } : {} });
  const hold = { intencion: 'CANTIDAD_REPOSICION_POR_VERIFICAR', producto: 'tapas grises' };
  const raw = 'Volví a mirar y no estoy seguro de cuántas tapas grises cambié. Todavía no anotes un número.';
  const stockQueries = () => db.queries.filter(sql => sql.includes('FROM stock s JOIN lots l')).length;
  await assert.rejects(send(raw, { ...hold, evidencia: 'No sé cuántas tapas grises repuse.' }), /Dime qué dato/u);
  await assert.rejects(send(raw, { ...hold, producto: undefined }), /insumo/u);
  await assert.rejects(send('No sé cuántos liners repuse.', { ...hold, producto: 'liners' }), /no corresponde/u);
  assert.equal(db.writes.length, 0);

  const held = await send(raw, hold);
  assert.equal(held.materialIntent, hold.intencion);
  assert.deepEqual(held.draft.materialPending, { ...pending, cantidad: null, quantityNeedsVerification: true,
    quantityLookupLocation: 'B12' });
  assert.equal(held.draft.materialChoice, null);
  assert.match(held.message, /Cuántas und de TAPA TARRO GRANDE GRIS x 120 repusiste/u);
  assert.doesNotMatch(held.message, /producto terminado|elige lote|confirmo cierre/u);

  await assert.rejects(send('opción 1', { intencion: 'ELEGIR_LOTE_REPOSICION', opcion: 1 }), /después de comprobar/u);
  await assert.rejects(send('Busca las opciones de B12', { intencion: 'BUSCAR_LOTES', ubicacion: 'B12' }), /después de comprobar/u);
  const correct = { intencion: 'CORREGIR_REPOSICION_PENDIENTE', producto: 'tapas grises', cantidad: 2 };
  await assert.rejects(send('Creo que repuse dos tapas grises.', { ...correct, evidencia: 'repuse dos tapas grises' }), /nueva cantidad/u);
  await assert.rejects(send('Repuse dos tapas grises o tres.', { ...correct, evidencia: 'Repuse dos tapas grises' }), /nueva cantidad/u);
  const attempt = await send('Confirmo cierre OP ID 113');
  assert.equal(attempt.params, undefined);
  assert.deepEqual(attempt.draft, held.draft);
  assert.equal(stockQueries(), 0);
  assert.equal(db.writes.length, 1);

  const verified = await send('Para la OP ID 113, ya comprobé: repuse tres tapas grises.', {
    ...correct, cantidad: 3, evidencia: 'repuse tres tapas grises',
  });
  assert.equal(verified.params, undefined);
  assert.deepEqual(verified.draft.materialPending, { ...pending, cantidad: 3 });
  assert.equal(verified.draft.materialChoice.cantidad, 3);
  assert.deepEqual(verified.draft.materialChoice.options.map(option => option.lote), ['TAPAS-5']);
  assert.deepEqual(verified.draft.materials, []);
  assert.equal(verified.draft.conforming, 18);
  assert.equal(verified.draft.waste, 2);
  assert.equal(verified.draft.location, 'C7');
  assert.equal(verified.draft.reviewShown, false);
  assert.equal(stockQueries(), 1);
  assert.equal(db.writes.length, 2);
  assert.ok(db.writes.every(sql => sql.includes('INSERT INTO produccion_cierre_borradores')));
});

test('la reposición sin lote acepta B once como B11 solo si el origen es claro y está activo', async () => {
  const initialDraft = {
    orderId: 113, conforming: 18, waste: 2, reason: 'la tapa no selló', wasteClassified: true, location: 'C2',
    materials: [], materialsAnswered: false, reviewShown: false,
  };
  const replacementOptions = [
    { lote: 'TAPAS-B11', ubicacion: 'B11', disponible: 20 },
    { lote: 'TAPAS-B12', ubicacion: 'B12', disponible: 20 },
  ];
  const db = fakeDb({ orderId: 113, planned: 20, initialDraft, replacementOptions });
  const audio = 'Me tocó sacar tres tapas más de la B once porque se rajaron al apretarlas. El número del lote no lo alcancé a mirar.';
  const send = (rawText, ubicacion = 'B11', connection = db) => advanceCloseGuide({
    db: connection, userId: 7, implicitContext: true, rawText, params: { reporte_cierre: {
      reposicion: { intencion: 'REGISTRAR_REPOSICION', items: [{ producto: 'tapas', cantidad: 3,
        ubicacion, evidencia: rawText, ...(rawText === audio ? { motivo: 'se rajaron al apretarlas' } : {}) }] },
    } },
  });
  for (const phrase of [
    'Saqué tres tapas, pero no de la B once.',
    'Saqué tres tapas, pero no del B once.',
    'Saqué tres tapas de la B once o la B doce, no recuerdo.',
    'Saqué tres tapas de la B once y la B doce.',
    'Saqué tres tapas de la B once o de B12.',
    'Creo que saqué tres tapas de la B once.',
    'Saqué tres tapas de la B once, pero no sé si fue de ahí.',
    'Saqué tres tapas y la etiqueta dice B once.',
  ]) await assert.rejects(send(phrase), /ubicación real/u, phrase);
  await assert.rejects(send(audio, 'B12'), /ubicación real/u);
  assert.equal(db.writes.length, 0);
  const inactive = fakeDb({ orderId: 113, planned: 20, initialDraft, replacementOptions, inactiveLocations: ['B11'] });
  await assert.rejects(send(audio, 'B11', inactive), /B11 no existe o no está activa/u);
  assert.equal(inactive.writes.length, 0);

  const result = await send(audio);
  assert.equal(result.draft.materialPending.ubicacion, 'B11');
  assert.equal(result.draft.materialPending.cantidad, 3);
  assert.equal(result.draft.materialPending.motivo, 'se rajaron al apretarlas');
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.location, 'C2');
  assert.equal(result.draft.conforming, 18);
  assert.equal(result.draft.waste, 2);
  assert.deepEqual(result.draft.materials, []);
  assert.equal(result.draft.reviewShown, false);
  assert.match(result.message, /TAPAS-B11/u);
  assert.doesNotMatch(result.message, /TAPAS-B12|confirmo cierre/u);
  assert.equal(result.params, undefined);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
});

function pendingDecisionDraft(materials = []) {
  return { orderId: 103, conforming: 8, waste: 0, wasteClassified: true, location: 'C1',
    materials, materialsAnswered: false, reviewShown: false, materialPending: {
      sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: null, damageReport: true, replacementDecision: null,
    } };
}

test('la elección ordinal de BBC usa las opciones vigentes y completa solo la reposición pendiente', async () => {
  const options = [
    { lote: 'TAPAS-B11-1', ubicacion: 'B11', disponible: 20 },
    { lote: 'TPGG-2610-A', ubicacion: 'B11', disponible: 20 },
    { lote: 'TAPAS-B11-3', ubicacion: 'B11', disponible: 20 },
  ];
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, reason: 'la tapa no selló',
    wasteClassified: true, location: 'C2', materials: [], materialsAnswered: false, reviewShown: false,
    materialPending: { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 3,
      lote: null, ubicacion: 'B11', motivo: 'se rajaron al apretarlas' },
    materialChoice: { target: 'pending', index: null, sku: '00001-TPBI', producto: 'Tapas',
      cantidad: 3, unidad: 'und', ubicacion: 'B11', page: 0, options } };
  const makeDb = (draft = initialDraft, extra = {}) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft,
    stockLocations: { 'TPGG-2610-A': 'B11' }, replacementOptions: options, ...extra });
  const db = makeDb();
  const audio = 'Ya miré la etiqueta de la caja; coincide con el segundo lote que me mostraste. Anota ese para las tres tapas.';
  const send = (rawText = audio, { connection = db, opcion = 2, evidence = rawText, fields = {} } = {}) =>
    advanceCloseGuide({ db: connection, userId: 7, implicitContext: true, rawText, params: { avance_materiales: {
      intencion: 'ELEGIR_LOTE_REPOSICION', opcion, evidencia: evidence, ...fields,
    } } });
  for (const phrase of ['¿Cuál es el segundo lote?', 'No elijas el segundo lote', 'No verifiqué el segundo lote',
    'Creo que era el segundo lote', 'El segundo lote o el tercero', 'No el segundo lote; mejor el tercer lote']) {
    await assert.rejects(send(phrase), /opción de lote verificaste/u, phrase);
  }
  await assert.rejects(send(audio, { opcion: 3 }), /opción de lote verificaste/u);
  await assert.rejects(send('No es el segundo lote.', { evidence: 'el segundo lote' }), /opción de lote verificaste/u);
  await assert.rejects(send(audio, { fields: { lote: 'TPGG-2610-A' } }), /datos de la reposición/u);
  await assert.rejects(send(audio, { connection: makeDb({ ...initialDraft, materialChoice: null }) }), /opciones vigentes/u);
  await assert.rejects(send(audio, { connection: makeDb({ ...initialDraft,
    materialPending: { ...initialDraft.materialPending, cantidad: 2 } }) }), /opciones vigentes/u);
  assert.equal(db.writes.length, 0);

  const wrongPage = makeDb({ ...initialDraft, materialChoice: { ...initialDraft.materialChoice, page: 1 } });
  const notVisible = await send(audio, { connection: wrongPage });
  assert.equal(notVisible.draft.materialPending.lote, null);
  assert.match(notVisible.message, /no está en la página mostrada/u);
  const unavailable = await send(audio, { connection: makeDb(initialDraft, { invalidLots: ['TPGG-2610-A'] }) });
  assert.equal(unavailable.draft.materialPending.lote, null);
  assert.match(unavailable.message, /ya no está disponible/u);

  const result = await send();
  assert.equal(result.materialIntent, 'ELEGIR_LOTE_REPOSICION');
  assert.equal(result.draft.materialPending, null);
  assert.equal(result.draft.materialChoice, null);
  assert.equal(result.draft.materials.length, 1);
  assert.equal(result.draft.materials[0].lote, 'TPGG-2610-A');
  assert.equal(result.draft.materials[0].ubicacion, 'B11');
  assert.equal(result.draft.materials[0].cantidad, 3);
  assert.equal(result.draft.materials[0].motivo, 'se rajaron al apretarlas');
  assert.equal(result.draft.conforming, 18);
  assert.equal(result.draft.waste, 2);
  assert.equal(result.draft.location, 'C2');
  assert.equal(result.params, undefined);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
  await assert.rejects(send(), /opciones vigentes/u);
  assert.equal(db.writes.length, 1);
});

test('buscar lotes por partida numerada conserva el lote y la ubicación hasta una elección explícita', async () => {
  const liner = { sku: '00035-LNTP60', producto: 'Liners', cantidad: 2, unidad: 'und', lote: 'LINER-QA', ubicacion: 'A14', motivo: 'ruptura' };
  const tarros = { sku: '00006-TRP', producto: 'Tarros', cantidad: 2, unidad: 'und', lote: 'TARRO-ACTUAL', ubicacion: 'B18', motivo: 'mal manejo' };
  const initialDraft = { orderId: 113, conforming: 19, waste: 1, reason: 'daño de empaque',
    wasteClassified: true, location: 'D3', materials: [liner, tarros], materialsAnswered: true, reviewShown: true };
  const replacementOptions = [{ lote: 'TARRO-ACTUAL', ubicacion: 'B18', disponible: 220 },
    { lote: 'TARRO-NUEVO', ubicacion: 'A13', disponible: 120 }, { lote: 'SIN-SALDO', ubicacion: 'B18', disponible: 1 }];
  const makeDb = (draft = initialDraft, extra = {}) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft, withTarros: true,
    replacementOptions, stockLocations: { 'TARRO-NUEVO': 'A13' }, ...extra });
  const db = makeDb();
  const phrase = 'cambia lote partida 2';
  const instruct = (connection, rawText, advance) => advanceCloseGuide({ db: connection, userId: 7, implicitContext: true, rawText,
    params: { avance_materiales: { ...advance, evidencia: rawText } } });
  const ask = (connection = db, rawText = phrase, fields = {}) => instruct(connection, rawText, { intencion: 'BUSCAR_LOTES', partida: 2, ...fields });
  const choose = (connection = db) => instruct(connection, 'Verifiqué la etiqueta y coincide con la primera opción.',
    { intencion: 'ELEGIR_LOTE_REPOSICION', opcion: 1 });
  await assert.rejects(ask(db, phrase, { partida: 1 }), /Para qué partida/u);
  await assert.rejects(ask(db, '¿Hay otros lotes para la primera o segunda partida?'), /Para qué partida/u);
  await assert.rejects(ask(db, phrase, { ubicacion: 'A13' }), /en qué ubicación/u);
  await assert.rejects(ask(db, phrase, { cantidad: 3 }), /datos de la reposición/u);
  await assert.rejects(choose(), /No hay opciones vigentes/u);
  assert.equal(db.writes.length, 0);

  const menu = await ask();
  assert.deepEqual(menu.draft.materials, [liner, tarros]);
  assert.equal(menu.draft.materialChoice.index, 1);
  assert.deepEqual(menu.draft.materialChoice.options.map(option => option.lote), ['TARRO-NUEVO']);
  assert.match(menu.message, /Lote actual: \*TARRO-ACTUAL\* \| ubicación: \*B18\*[\s\S]+TARRO-NUEVO[\s\S]+A13/u);
  assert.doesNotMatch(menu.message, /SIN-SALDO|confirmo cierre/u);
  const filtered = await ask(makeDb(), '¿Hay otros lotes para la segunda partida en B18?', { ubicacion: 'B18' });
  assert.deepEqual(filtered.draft.materialChoice.options, []);
  assert.deepEqual(filtered.draft.materials, [liner, tarros]);
  const stale = makeDb({ ...menu.draft, materials: [liner, { ...tarros, ubicacion: 'A13' }] });
  await assert.rejects(choose(stale), /partida o sus opciones cambiaron/u);
  assert.equal(stale.writes.length, 0);

  const selected = await choose();
  assert.deepEqual(selected.draft.materials, [liner, { ...tarros, lote: 'TARRO-NUEVO', ubicacion: 'A13',
    validatedLotKey: '00006-TRP|2|TARRO-NUEVO|A13' }]);
  assert.equal(selected.draft.materialChoice, null);
  assert.equal(selected.draft.conforming, 19);
  assert.equal(selected.draft.waste, 1);
  assert.equal(selected.draft.location, 'D3');
  assert.equal(selected.params, undefined);
  assert.ok(db.writes.every(sql => /INSERT INTO produccion_cierre_borradores/u.test(sql)));
});

test('el buscador de lotes resuelve un alias calificado o una partida explícita sin elegir el lote', async () => {
  const line = { sku: grayCap.sku, producto: grayCap.nombre, cantidad: 2, unidad: 'und', lote: 'LOTE-ACTUAL',
    ubicacion: 'B12', motivo: 'rotura', validatedLotKey: '00003-TPGG|2|LOTE-ACTUAL|B12' };
  const initialDraft = { orderId: 122, conforming: 1, waste: 0, location: 'C7',
    materials: [line], materialsAnswered: true, reviewShown: true };
  const replacementOptions = [{ lote: line.lote, ubicacion: 'B12', disponible: 18 },
    { lote: 'OTRO-RACK', ubicacion: 'B11', disponible: 30 }];
  const send = (rawText, selector, materials = [line]) => {
    const db = fakeDb({ orderId: 122, initialDraft: { ...initialDraft, materials }, replacementOptions, extraMaterials: [grayCap] });
    return { db, reply: advanceCloseGuide({ db, userId: 7, implicitContext: true, rawText, params: { avance_materiales: {
      intencion: 'BUSCAR_LOTES', ubicacion: 'B12', evidencia: rawText, ...selector,
    } } }) };
  };
  for (const [rawText, selector] of [
    ['¿Qué otro lote de las tapas grises puedo cotejar en B12?', { producto: 'tapas grises' }],
    ['¿Qué otro lote de la partida 1 puedo revisar en B12?', { partida: 1 }],
    ['Para la primera partida, ¿hay otros lotes en B12?', { partida: 1 }],
  ]) {
    const { db, reply } = send(rawText, selector);
    const result = await reply;
    assert.deepEqual(result.draft.materials, [line]);
    assert.deepEqual(result.draft.materialChoice.options, []);
    assert.match(result.message, /No encontré|No hay/u);
    assert.doesNotMatch(result.message, /OTRO-RACK|confirmo cierre/iu);
    assert.equal(result.params, undefined);
    assert.equal(db.writes.length, 1);
    assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
  }
  const wrongPart = send('¿Hay otro lote de la partida 1 en B12?', { partida: 2 });
  await assert.rejects(wrongPart.reply, /qué partida/u);
  assert.deepEqual(wrongPart.db.writes, []);
  const ambiguous = send('¿Hay otro lote de las tapas grises en B12?', { producto: 'tapas grises' },
    [line, { ...line, lote: 'SEGUNDO' }]);
  await assert.rejects(ambiguous.reply, /más de una reposición/u);
  assert.deepEqual(ambiguous.db.writes, []);
});

test('recontar una reposición ya registrada es una indicación de solo lectura', async () => {
  const line = { sku: grayCap.sku, producto: grayCap.nombre, cantidad: 2, unidad: 'und', lote: 'LOTE-ACTUAL',
    ubicacion: 'B12', motivo: 'rotura', validatedLotKey: '00003-TPGG|2|LOTE-ACTUAL|B12' };
  const initialDraft = { orderId: 122, conforming: 1, waste: 0, location: 'C7',
    materials: [line], materialsAnswered: true, reviewShown: true,
    materialChoice: { target: 'existing', index: 0, sku: line.sku, originalLot: line.lote,
      originalLocation: 'B12', options: [{ lote: 'OTRO', ubicacion: 'B12' }] } };
  const db = fakeDb({ orderId: 122, initialDraft, extraMaterials: [grayCap] });
  const send = (rawText, extra = {}) => advanceCloseGuide({ db, userId: 7, implicitContext: true, rawText,
    params: { avance_materiales: { intencion: 'CANTIDAD_REPOSICION_POR_VERIFICAR', producto: 'tapas grises',
      evidencia: rawText, ...extra } } });
  for (const rawText of [
    'No estoy seguro de cuántas tapas grises repuse. No cambies la cantidad todavía.',
    'Voy a revisar el total de tapas grises otra vez, todavía no tengo el dato.',
  ]) {
    const result = await send(rawText);
    assert.match(result.message, /Verifica de nuevo la cantidad.*partida 1/u);
    assert.doesNotMatch(result.message, /elige lote|confirma el cierre/iu);
    assert.deepEqual(result.draft, initialDraft);
    assert.equal(result.params, undefined);
  }
  await assert.rejects(send('Todavía no tengo el dato de las tapas grises.', { cantidad: 2 }), /datos de la reposición/u);
  await assert.rejects(send('Todavía no tengo el dato de los tarros.', { producto: 'tapas grises' }), /qué insumo/u);
  assert.deepEqual(db.writes, []);
});

test('consultar otros lotes de la partida registrada conserva B11 y solo cambia el lote al elegir', async () => {
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2, lote: 'TPGG-2610-A',
    ubicacion: 'B11', motivo: 'se rajaron al apretarlas', validatedLotKey: '00001-TPBI|2|TPGG-2610-A|B11' };
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, reason: 'la tapa no selló', wasteClassified: true,
    location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  const replacementOptions = [
    { lote: 'TAPAS-OCTUBRE', ubicacion: 'B11', disponible: 80 },
    { lote: line.lote, ubicacion: 'B11', disponible: 120 },
    { lote: 'TAPAS-L-L-23', ubicacion: 'B11', disponible: 60 },
    { lote: 'SIN-SALDO', ubicacion: 'B11', disponible: 1 },
    { lote: 'OTRA-UBICACION', ubicacion: 'B12', disponible: 20 },
  ];
  const makeDb = (draft = initialDraft, extra = {}) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft, replacementOptions,
    stockLocations: { 'TAPAS-L-L-23': 'B11' }, ...extra });
  const db = makeDb();
  const phrase = 'El lote que quedó anotado para las tapas no coincide con la etiqueta. ¿Qué otros lotes de esas tapas hay en la B once para que pueda compararlos?';
  const ask = (connection = db, rawText = phrase, ubicacion = 'B11', extra = {}) => advanceCloseGuide({
    db: connection, userId: 7, implicitContext: true, rawText, params: { reporte_cierre: { reposicion: {
      intencion: 'BUSCAR_LOTES', producto: 'tapas', ubicacion, evidencia: rawText, ...extra,
    } } } });
  const selection = 'Cotejé la etiqueta y es la segunda opción que me mostraste.';
  const choose = (connection, rawText = selection, opcion = 2) => advanceCloseGuide({ db: connection, userId: 7,
    implicitContext: true, rawText, params: { avance_materiales: { intencion: 'ELEGIR_LOTE_REPOSICION', opcion, evidencia: rawText } } });
  await assert.rejects(ask(db, '¿Qué otros lotes de tapas hay en B12?', 'B12'), /partida está registrada en B11/u);
  await assert.rejects(ask(db, '¿Qué otros lotes de tapas hay?', 'B11'), /partida está registrada en B11/u);
  await assert.rejects(ask(db, phrase, 'B11', { cantidad: 3 }), /datos de la reposición/u);
  await assert.rejects(ask(makeDb({ ...initialDraft, materials: [line, { ...line, lote: 'OTRO' }] })), /más de una reposición/u);
  await assert.rejects(choose(db), /No hay opciones vigentes/u);
  assert.equal(db.writes.length, 0);

  const menu = await ask();
  assert.deepEqual(menu.draft.materials, [line]);
  assert.equal(menu.draft.reviewShown, false);
  assert.equal(menu.draft.materialChoice.target, 'existing');
  assert.deepEqual(menu.draft.materialChoice.options.map(option => option.lote), ['TAPAS-OCTUBRE', 'TAPAS-L-L-23']);
  assert.match(menu.message, /Lote actual: \*TPGG-2610-A\*[\s\S]+2\. Lote \*TAPAS-L-L-23\*/u);
  assert.doesNotMatch(menu.message, /OTRA-UBICACION|SIN-SALDO|confirmo cierre/u);
  assert.equal(menu.params, undefined);

  const invalid = await choose(db, 'opción 3', 3);
  assert.deepEqual(invalid.draft.materials, [line]);
  assert.match(invalid.message, /no está en la página mostrada/u);
  await assert.rejects(choose(db, '¿Cuál es la segunda opción?'), /Cuál opción de lote verificaste/u);
  const unavailable = makeDb(menu.draft, { invalidLots: ['TAPAS-L-L-23'] });
  const rejected = await choose(unavailable);
  assert.deepEqual(rejected.draft.materials, [line]);
  assert.equal(rejected.draft.materialChoice.sameLocationOnly, true);
  assert.doesNotMatch(rejected.message, /OTRA-UBICACION/u);
  const stale = makeDb({ ...menu.draft, materials: [{ ...line, lote: 'OTRO' }] });
  await assert.rejects(choose(stale), /partida o sus opciones cambiaron/u);
  assert.equal(stale.writes.length, 0);

  const selected = await choose(db);
  assert.deepEqual(selected.draft.materials, [{ ...line, lote: 'TAPAS-L-L-23', validatedLotKey: '00001-TPBI|2|TAPAS-L-L-23|B11' }]);
  assert.equal(selected.draft.materialChoice, null);
  assert.equal(selected.draft.conforming, 18);
  assert.equal(selected.draft.waste, 2);
  assert.equal(selected.draft.location, 'C2');
  assert.equal(selected.params, undefined);
  assert.ok(db.writes.every(sql => /INSERT INTO produccion_cierre_borradores/u.test(sql)));
});

test('una respuesta de causa completa el insumo en curso y muestra los lotes del siguiente sin elegirlos', async () => {
  const liner = { sku: '00035-LNTP60', producto: 'Liners', cantidad: 2, unidad: 'und', lote: '2026-10-07-Liner',
    ubicacion: 'A14', motivo: null, validatedLotKey: '00035-LNTP60|2|2026-10-07-Liner|A14' };
  const tarros = { sku: '00006-TRP', producto: 'Tarros', cantidad: 2, unidad: 'und', lote: null, ubicacion: null, motivo: null };
  const initialDraft = { orderId: 113, conforming: 20, waste: 0, reason: null, location: 'D3',
    materials: [], materialPending: liner, materialQueue: [tarros], materialsAnswered: false, reviewShown: false };
  const replacementOptions = [{ lote: 'TARRO-QA', ubicacion: 'A11', disponible: 12 }];
  const makeDb = (draft = initialDraft, extra = {}) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft,
    withTarros: true, replacementOptions, ...extra });
  const db = makeDb();
  const intention = 'INFORMAR_MOTIVO_REPOSICION_PENDIENTE';
  const phrase = 'la causa fue por mal manejo';
  const send = ({ connection = db, text = phrase, motivo = 'mal manejo', extra = {} } = {}) => advanceCloseGuide({
    db: connection, userId: 7, implicitContext: true, rawText: text, params: { avance_materiales: {
      intencion: intention, motivo, evidencia: text, ...extra,
    } },
  });
  await assert.rejects(send({ motivo: 'desgaste' }), /motivo correcto/u);
  await assert.rejects(send({ text: 'No fue por mal manejo.' }), /motivo correcto/u);
  await assert.rejects(send({ text: '2', motivo: '2' }), /motivo correcto/u);
  await assert.rejects(send({ extra: { producto: 'Liners' } }), /datos de la reposición/u);
  await assert.rejects(send({ connection: makeDb({ ...initialDraft, materialPending: { ...liner, lote: null } }) }), /esperando solo su causa/u);
  await assert.rejects(send({ connection: makeDb({ ...initialDraft, materialPending: { ...liner, motivo: 'ruptura' } }) }), /esperando solo su causa/u);
  await assert.rejects(send({ connection: makeDb({ ...initialDraft, materials: [liner] }) }), /Ya hay una partida/u);
  const unavailable = makeDb(initialDraft, { invalidLots: [liner.lote] });
  await assert.rejects(send({ connection: unavailable }), /No cambié el borrador/u);
  assert.equal(unavailable.writes.length, 0);
  assert.equal(db.writes.length, 0);

  const saved = await send();
  assert.equal(saved.materialIntent, intention);
  assert.deepEqual(saved.draft.materials, [{ ...liner, motivo: 'mal manejo' }]);
  assert.deepEqual(saved.draft.materialPending, tarros);
  assert.deepEqual(saved.draft.materialQueue, []);
  assert.deepEqual(saved.draft.materialChoice.options.map(option => option.lote), ['TARRO-QA']);
  assert.equal(saved.draft.materialChoice.sku, tarros.sku);
  assert.equal(saved.draft.materialsAnswered, false);
  assert.equal(saved.draft.conforming, 20);
  assert.equal(saved.draft.waste, 0);
  assert.equal(saved.draft.location, 'D3');
  assert.match(saved.message, /^Registré la causa de Liners: mal manejo\.[\s\S]+TARRO-QA/u);
  assert.equal(saved.params, undefined);
  await assert.rejects(send(), /esperando solo su causa/u);
  assert.equal(db.writes.length, 1);
});

test('una corrección aislada por partida reconoce el número hablado y guarda solo el motivo afirmado', async () => {
  const liner = { sku: '00035-LNTP60', producto: 'Liner', cantidad: 2, lote: 'LINER-QA', ubicacion: 'A14', motivo: 'mal manejo' };
  const tarro = { sku: '00006-TRP', producto: 'Tarro', cantidad: 2, lote: 'TARRO-QA', ubicacion: 'B18', motivo: 'mal manejo' };
  const draft = { orderId: 113, conforming: 19, waste: 1, reason: 'mala suerte', location: 'D3',
    materials: [liner, tarro], materialsAnswered: true, reviewShown: true };
  const db = fakeDb({ orderId: 113, planned: 20, initialDraft: draft });
  const phrase = 'la causa de la partida uno es falta de personal capacitado';
  const motivo = 'falta de personal capacitado';
  const send = (rawText = phrase, partida = 1, value = motivo, evidencia = rawText) => advanceCloseGuide({
    db, userId: 7, rawText, implicitContext: true, params: { editar_borrador: true, evidencia,
      avance_cierre: { material: { partida, motivo: value } } },
  });
  await assert.rejects(send(phrase, 2), /De qué partida/u);
  await assert.rejects(send('La causa de la partida uno o dos es falta de personal capacitado'), /De qué partida/u);
  await assert.rejects(send(phrase, 1, 'empaque dañado'), /motivo correcto/u);
  await assert.rejects(send('La causa de la partida uno no fue falta de personal capacitado'), /motivo correcto/u);
  await assert.rejects(send(phrase, 1, motivo, 'falta de personal capacitado'), /De qué partida/u);
  assert.equal(db.writes.length, 0);

  const accepted = await send();
  assert.equal(accepted.materialIntent, 'CORREGIR_MOTIVO_PARTIDA_REGISTRADA');
  assert.deepEqual(accepted.draft, { ...draft, materials: [{ ...liner, motivo }, tarro] });
  assert.equal(accepted.params, undefined);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
});

test('la corrección de motivo aplica solo la causa afirmada que envía BBC', async () => {
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2, lote: 'tapas-l-l-23',
    ubicacion: 'B11', motivo: 'se rajaron al apretarlas', validatedLotKey: '00001-TPBI|2|tapas-l-l-23|B11' };
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, reason: 'la tapa no selló', wasteClassified: true,
    location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  const makeDb = (draft = initialDraft) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft });
  const db = makeDb();
  const evidence = 'Fue porque la rosca venía deformada';
  const audio = `Te aclaro por qué tuve que reemplazar las tapas: no fue porque se rajaran al apretarlas. ${evidence}. Todo lo demás queda igual.`;
  const intention = 'CORREGIR_MOTIVO_REPOSICION_REGISTRADA';
  const send = ({ rawText = audio, literal = evidence, motivo = 'la rosca venía deformada', connection = db,
    extra = {}, nested = false } = {}) => {
    const advance = { intencion: intention, producto: 'tapas', motivo, evidencia: literal, ...extra };
    return advanceCloseGuide({ db: connection, userId: 7, implicitContext: true, rawText,
      params: nested ? { reporte_cierre: { reposicion: advance } } : { avance_materiales: advance } });
  };
  await assert.rejects(send({ motivo: 'se rajaran al apretarlas', literal: 'se rajaran al apretarlas' }), /motivo correcto/u);
  await assert.rejects(send({ motivo: 'fragilidad del empaque' }), /motivo correcto/u);
  await assert.rejects(send({ rawText: 'En las tapas, ¿la rosca venía deformada?', literal: 'la rosca venía deformada' }), /motivo correcto/u);
  await assert.rejects(send({ extra: { cantidad: 3, lote: 'OTRO', ubicacion: 'B12' } }), /datos de la reposición/u);
  const multiple = makeDb({ ...initialDraft, materials: [line, { ...line, lote: 'OTRO' }] });
  await assert.rejects(send({ connection: multiple }), /más de una reposición/u);
  assert.equal(multiple.writes.length, 0);
  await assert.rejects(advanceCloseGuide({ db, userId: 7, implicitContext: true, rawText: audio,
    params: { avance_materiales: { intencion: 'CORREGIR_REPOSICION_PENDIENTE', producto: 'tapas', evidencia: evidence } } }),
  /qué dato de la reposición quieres corregir/u);
  assert.equal(db.writes.length, 0);

  const result = await send({ nested: true });
  assert.deepEqual(result.draft, { ...initialDraft, materials: [{ ...line, motivo: 'la rosca venía deformada' }] });
  assert.equal(result.materialIntent, intention);
  assert.equal(result.params, undefined);
  assert.equal(db.writes.length, 1);
  assert.match(db.writes[0], /INSERT INTO produccion_cierre_borradores/u);
  const variant = await send({ connection: makeDb(), rawText: 'Cambié las tapas por rebabas en el borde, no por el color.',
    literal: 'por rebabas en el borde', motivo: 'rebabas en el borde' });
  assert.equal(variant.draft.materials[0].motivo, 'rebabas en el borde');
});

test('un solo reporte corrige conformes y cantidad de una partida registrada con evidencias separadas', async () => {
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 2, lote: 'tapas-l-l-23',
    ubicacion: 'B11', motivo: 'la rosca venía deformada', validatedLotKey: '00001-TPBI|2|tapas-l-l-23|B11' };
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, reason: 'la tapa no selló',
    wasteClassified: true, location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  const makeDb = (draft = initialDraft, extra = {}) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft,
    stockLocations: { 'TAPAS-L-L-23': 'B11' }, ...extra });
  const finished = { conformes: 17, evidencia: 'los tarros que quedaron bien fueron diecisiete, no dieciocho' };
  const material = { intencion: 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA', producto: 'tapa', cantidad: 1,
    evidencia: 'para reponer al final usé una sola tapa' };
  const rawText = `Hice otro conteo: ${finished.evidencia}. Y ${material.evidencia}. Lo demás queda como está.`;
  const db = makeDb();
  const send = ({ connection = db, text = rawText, terminado = finished, reposicion = material, recoveredEnvelope = false } = {}) =>
    advanceCloseGuide({ db: connection, userId: 7, implicitContext: true, rawText: text, recoveredEnvelope,
      params: { reporte_cierre: { terminado, reposicion } } });
  await assert.rejects(send({ terminado: { ...finished, conformes: 18 } }), /cuántas unidades conformes/u);
  await assert.rejects(send({ terminado: { ...finished, evidencia: rawText } }), /Separa la evidencia/u);
  await assert.rejects(send({ reposicion: { ...material, lote: 'OTRO', ubicacion: 'B12' } }), /datos de la reposición/u);
  await assert.rejects(send({ reposicion: { ...material, intencion: 'CORREGIR_REPOSICION_PENDIENTE' } }), /No hay una reposición pendiente/u);
  const negatedText = `${finished.evidencia}. No usé una sola tapa.`;
  await assert.rejects(send({ text: negatedText, terminado: { ...finished, evidencia: `${finished.evidencia}. No usé` },
    reposicion: { ...material, evidencia: 'una sola tapa' } }), /cantidad nueva/u);
  const multiple = makeDb({ ...initialDraft, materials: [line, { ...line, lote: 'OTRO' }] });
  await assert.rejects(send({ connection: multiple }), /más de una reposición/u);
  assert.equal(multiple.writes.length, 0);
  const unavailable = makeDb(initialDraft, { invalidLots: [line.lote] });
  await assert.rejects(send({ connection: unavailable }), /Conservé la cantidad, el lote y la ubicación/u);
  assert.equal(unavailable.writes.length, 0);
  assert.equal(db.writes.length, 0);

  for (const { text, recoveredEnvelope } of [{ text: rawText },
    { text: `Primero, ${material.evidencia}. En cuanto al terminado, ${finished.evidencia}.`, recoveredEnvelope: true }]) {
    const connection = makeDb();
    const result = await send({ connection, text, recoveredEnvelope });
    assert.equal(result.materialIntent, material.intencion);
    assert.equal(result.materialDraftRecovery, undefined);
    assert.deepEqual(result.draft, { ...initialDraft, conforming: 17,
      conformingClarification: null, materials: [{ ...line, cantidad: 1, validatedLotKey: '00001-TPBI|1|tapas-l-l-23|B11' }] });
    assert.equal(result.params, undefined);
    assert.equal(connection.writes.length, 1);
    assert.match(connection.writes[0], /INSERT INTO produccion_cierre_borradores/u);
  }
});

test('la corrección de cantidad por alias conserva el lote de la única partida registrada', async () => {
  const line = { sku: '00001-TPBI', producto: 'Tapas', unidad: 'und', cantidad: 3, lote: 'TPGG-2610-A',
    ubicacion: 'B11', motivo: 'se rajaron al apretarlas', validatedLotKey: '00001-TPBI|3|TPGG-2610-A|B11' };
  const initialDraft = { orderId: 113, conforming: 18, waste: 2, reason: 'la tapa no selló',
    wasteClassified: true, location: 'C2', materials: [line], materialsAnswered: true, reviewShown: true };
  const makeDb = (draft = initialDraft, extra = {}) => fakeDb({ orderId: 113, planned: 20, initialDraft: draft,
    stockLocations: { 'TPGG-2610-A': 'B11' }, ...extra });
  const db = makeDb();
  const intention = 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA';
  const evidence = 'De las tres que te dije, en realidad solo usé dos';
  const audio = `Volví a contar las tapas que usé de reemplazo. ${evidence}. Todo lo demás queda igual.`;
  const send = ({ rawText = audio, literal = rawText === audio ? evidence : rawText, amount = 2,
    fields = {}, connection = db, nested = false, intent = intention } = {}) => {
    const data = { intencion: intent, producto: 'tapas', cantidad: amount, evidencia: literal, ...fields };
    return advanceCloseGuide({ db: connection, userId: 7, implicitContext: true, rawText,
      params: nested ? { reporte_cierre: { reposicion: data } } : { avance_materiales: data } });
  };
  for (const rawText of ['Para las tapas no usé dos; usé tres.', 'Creo que usé dos tapas.',
    'No sé si repuse dos o tres tapas.', 'Usé dos o tres tapas.', 'Fueron dos gramos de tapas.',
    'Había dicho cinco tapas, pero usé dos.']) {
    await assert.rejects(send({ rawText }), /cantidad nueva/u, rawText);
  }
  await assert.rejects(send({ amount: 3 }), /cantidad nueva/u);
  await assert.rejects(send({ literal: 'De las tres que te dije' }), /cantidad nueva/u);
  await assert.rejects(send({ fields: { lote: 'OTRO', ubicacion: 'B12' } }), /datos de la reposición/u);
  const multiple = makeDb({ ...initialDraft, materials: [line, { ...line, lote: 'OTRO' }] });
  await assert.rejects(send({ connection: multiple }), /más de una reposición/u);
  assert.equal(multiple.writes.length, 0);
  const pending = makeDb({ ...initialDraft, materialPending: { ...line, lote: null } });
  await assert.rejects(send({ connection: pending }), /más de una reposición/u);
  assert.equal(pending.writes.length, 0);
  const unavailable = makeDb(initialDraft, { stockAvailable: 1 });
  await assert.rejects(send({ connection: unavailable }), /Conservé la cantidad, el lote y la ubicación/u);
  assert.equal(unavailable.writes.length, 0);
  assert.equal(db.writes.length, 0);

  for (const intent of [intention, 'CORREGIR_REPOSICION_PENDIENTE']) {
    const connection = makeDb();
    const result = await send({ connection, intent, nested: intent !== intention });
    assert.equal(result.materialIntent, intention);
    assert.deepEqual(result.draft.materials, [{ ...line, cantidad: 2, validatedLotKey: '00001-TPBI|2|TPGG-2610-A|B11' }]);
    assert.equal(result.draft.conforming, 18);
    assert.equal(result.draft.waste, 2);
    assert.equal(result.draft.location, 'C2');
    assert.equal(result.draft.reviewShown, true);
    assert.equal(result.params, undefined);
    assert.equal(connection.writes.length, 1);
    assert.match(connection.writes[0], /INSERT INTO produccion_cierre_borradores/u);
  }
});

test('sí repuso pero no recuerda el lote: el contrato anterior no vuelve a preguntar si repuso', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: pendingDecisionDraft() });
  const base = { db, userId: 7, params: { avance_materiales: { confirmacion_reposicion: true } } };
  const unsure = await advanceCloseGuide({ ...base, rawText: 'Sí, pero no las repuse' });
  assert.equal(unsure.draft.materialPending.replacementDecision, null);
  const result = await advanceCloseGuide({ ...base, rawText: 'Sí, las repuse, pero no recuerdo el lote' });
  assert.equal(result.draft.materialPending.replacementDecision, true);
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.reviewShown, false);
  assert.match(result.message, /Lotes disponibles/u);
  assert.doesNotMatch(result.message, /¿Repusiste|confirmo cierre/u);
});

test('la decisión del LLM permite afirmar y filtrar por ubicación sin confirmar el lote ni el cierre', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: pendingDecisionDraft(), replacementOptions: [
    { lote: 'LOTE-A8', ubicacion: 'A8', disponible: 9 },
    { lote: 'LOTE-A18', ubicacion: 'A18', disponible: 20 },
  ] });
  const base = { db, userId: 7, implicitContext: true };
  const phrase = 'Tocó poner unas nuevas de A18; el número no me lo sé';
  const send = (extra = {}) => advanceCloseGuide({ ...base, rawText: phrase, params: { avance_materiales: {
    intencion: 'DECIDIR_REPOSICION', confirmacion_reposicion: true, evidencia: phrase, ubicacion: 'A18', ...extra,
  } } });
  await assert.rejects(send({ lote_reposicion: 'LOTE-A18' }), /lote que cotejaste/u);
  const result = await send();
  assert.equal(result.draft.materialPending.replacementDecision, true);
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.reviewShown, false);
  assert.equal(result.draft.waste, 0);
  assert.equal(result.draft.location, 'C1');
  assert.equal(result.draft.materials.length, 0);
  assert.match(result.message, /LOTE-A18/u);
  assert.doesNotMatch(result.message, /LOTE-A8|confirmo cierre/u);
  assert.equal((await advanceCloseGuide({ ...base, rawText: 'Confirmo cierre OP ID 103' })).params, undefined);
});

test('negar la reposición del insumo en curso no borra una reposición anterior', async () => {
  const prior = { sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und', cantidad: 1,
    motivo: 'ruptura', lote: 'R5-260923-LINER', ubicacion: 'A14' };
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: pendingDecisionDraft([prior]) });
  const phrase = 'Esas tapas quedaron aparte; no las cambiamos';
  const result = await advanceCloseGuide({ db, userId: 7, implicitContext: true, rawText: phrase, params: { avance_materiales: {
    intencion: 'DECIDIR_REPOSICION', confirmacion_reposicion: false, evidencia: phrase,
  } } });
  assert.equal(result.draft.materialPending, null);
  assert.deepEqual(result.draft.materials, [prior]);
  assert.equal(result.draft.waste, 0);
  assert.equal(result.draft.reviewShown, false);
});

test('una decisión afirmativa con el lote cotejado completa solo la reposición del borrador', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: pendingDecisionDraft() });
  const phrase = 'Claro, las tomé de la partida ACC 260910 TPBI';
  const result = await advanceCloseGuide({ db, userId: 7, implicitContext: true, rawText: phrase, params: {
    avance_materiales: { intencion: 'DECIDIR_REPOSICION', confirmacion_reposicion: true,
      evidencia: phrase, lote_reposicion: 'ACC-260910-TPBI' },
  } });
  assert.equal(result.params, undefined);
  assert.equal(result.draft.materialPending, null);
  assert.equal(result.draft.materials[0].lote, 'ACC-260910-TPBI');
  assert.equal(result.draft.materials[0].cantidad, 2);
  assert.equal(result.draft.reviewShown, true);
});

test('un reporte completo abre un borrador aunque el audio mencione la reposición primero', async () => {
  const db = fakeDb({ orderId: 103, planned: 10 });
  const replacement = 'tomé una tapa nueva del lote ACC-260910-TPBI porque se partió';
  const finished = 'quedaron ocho buenas en C2 y dos no conformes por sello defectuoso';
  const rawText = `Para la OP ID 103, ${replacement}; del producto terminado ${finished}`;
  const report = { terminado: { conformes: 8, merma_pt: 2, motivo_merma_pt: 'sello defectuoso',
    ubicacion_pt: 'C2', evidencia: finished }, reposicion: { intencion: 'REGISTRAR_REPOSICION', items: [
    { producto: 'tapa', cantidad: 1, lote: 'ACC-260910-TPBI', motivo: 'se partió', evidencia: replacement },
  ] } };
  await assert.rejects(advanceCloseGuide({ db, userId: 7, rawText: `${replacement}; ${finished}`,
    params: { id_orden: 103, reporte_cierre: report } }), /Indica el OP ID/u);
  const result = await advanceCloseGuide({ db, userId: 7, rawText, params: { id_orden: 103, reporte_cierre: report } });
  assert.equal(result.closeReport, true);
  assert.equal(result.params, undefined);
  assert.equal(result.draft.orderId, 103);
  assert.equal(result.draft.waste, 2);
  assert.equal(result.draft.reason, 'sello defectuoso');
  assert.equal(result.draft.materials[0].motivo, 'se partió');
  assert.equal(result.draft.reviewShown, true);
  assert.match(result.message, /Resumen para confirmar/u);
});

test('un reporte parcial conserva el terminado y mantiene el cierre bloqueado si no conoce el lote', async () => {
  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: {
    orderId: 103, conforming: null, waste: null, location: null,
    materials: [], materialsAnswered: false, reviewShown: false,
  } });
  const replacement = 'para reemplazar las que se rompieron usé dos tapas de A8';
  const finished = 'por ahora conté ocho buenas';
  const rawText = `${replacement}; ${finished}`;
  const result = await advanceCloseGuide({ db, userId: 7, implicitContext: true, rawText, params: { reporte_cierre: {
    terminado: { conformes: 8, evidencia: finished }, reposicion: { intencion: 'REGISTRAR_REPOSICION', items: [
      { producto: 'tapas', cantidad: 2, ubicacion: 'A8', motivo: 'se rompieron', evidencia: replacement },
    ] },
  } } });
  assert.equal(result.draft.conforming, 8);
  assert.equal(result.draft.waste, null);
  assert.equal(result.draft.location, null);
  assert.equal(result.draft.materialPending.ubicacion, 'A8');
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialChoice.ubicacion, 'A8');
  assert.equal(result.draft.reviewShown, false);
  assert.doesNotMatch(result.message, /confirmo cierre/u);
});

test('un reporte sin reposición permite revisar el cierre, pero no borra reposiciones previas', async () => {
  const finished = 'dejé las diez buenas en C2 y ninguna salió mal';
  const noReplacement = 'no hizo falta sacar insumos extra';
  const params = { reporte_cierre: {
    terminado: { conformes: 10, merma_pt: 0, ubicacion_pt: 'C2', evidencia: finished },
    reposicion: { intencion: 'SIN_REPOSICION', evidencia: noReplacement },
  } };
  const initialDraft = { orderId: 103, conforming: null, waste: null, location: null,
    materials: [], materialsAnswered: false, reviewShown: false };
  const input = { userId: 7, implicitContext: true, rawText: `${finished}; ${noReplacement}`, params };
  const result = await advanceCloseGuide({ ...input, db: fakeDb({ orderId: 103, planned: 10, initialDraft }) });
  assert.equal(result.draft.materialsAnswered, true);
  assert.equal(result.draft.reviewShown, true);
  assert.equal(result.params, undefined);

  const db = fakeDb({ orderId: 103, planned: 10, initialDraft: { ...initialDraft,
    materials: [{ sku: '00001-TPBI', cantidad: 1, lote: 'ACC-260910-TPBI' }] } });
  await assert.rejects(advanceCloseGuide({ ...input, db }), /Ya hay reposiciones anotadas o pendientes/u);
});

test('cierre guiado conserva datos entre audios y solo entrega parámetros tras revisar y confirmar', async () => {
  const db = fakeDb();
  const base = { db, userId: 7 };
  const first = await advanceCloseGuide({ ...base,
    rawText: 'Cerramos producción OPIV 97', params: { id_orden: 97 } });
  assert.match(first.message, /OP ID 97/u);
  assert.match(first.message, /2 und/u);
  assert.match(first.message, /Ubicación sugerida para el producto terminado conforme: \*C2\*/u);
  assert.match(first.message, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.equal(first.params, undefined);

  const second = await advanceCloseGuide({ ...base, rawText: '2 conformes' });
  assert.match(second.message, /Conformes: 2 und/u);
  assert.match(second.message, /Falta:.*cantidad no conforme de producto terminado, ubicación del producto terminado/u);
  assert.match(second.message, /0 no conformes/u);

  const third = await advanceCloseGuide({ ...base, rawText: 'cero merma' });
  assert.match(third.message, /Ubicación sugerida para el producto terminado conforme: \*C2\*/u);

  const fourth = await advanceCloseGuide({ ...base, rawText: 'C2' });
  assert.match(fourth.message, /¿Repusiste algún material/u);
  assert.equal(fourth.params, undefined);

  const fifth = await advanceCloseGuide({ ...base, rawText: 'no repuse material' });
  assert.match(fifth.message, /confirmo cierre/u);
  assert.equal(fifth.params, undefined);
  const sixth = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 97' });
  assert.deepEqual(sixth.params, { id_orden: 97, cantidad_real: 2, merma: 0,
    motivo_merma: null, ubicacion: 'C2', materiales_repuestos: [] });
  assert.equal(db.writes.length, 5);
});

test('confirma con OP ID explícito solo si coincide con el borrador completo y revisado', async () => {
  for (const phrase of ['confirmo cierre OP ID 109',
    'Confirmo el cierre de la OP ID 109',
    'confirmo el cierre de producción de la OP ID 109']) {
    const db = fakeDb({ orderId: 109, planned: 1 });
    const base = { db, userId: 7 };
    const preview = await advanceCloseGuide({ ...base,
      rawText: 'Cerramos OP ID 109: 1 conforme, 0 no conformes, ubicación C2, no repuse material' });
    assert.match(preview.message, /confirmo cierre OP ID 109/u);
    assert.equal(preview.params, undefined);
    const confirmedClose = await advanceCloseGuide({ ...base, rawText: phrase });
    assert.deepEqual(confirmedClose.params, { id_orden: 109, cantidad_real: 1, merma: 0,
      motivo_merma: null, ubicacion: 'C2', materiales_repuestos: [] });
    assert.equal(db.writes.length, 1);
    assert.equal(isCloseFollowup(phrase, preview.draft), true);
  }
});

test('transcripciones inequívocas de OP ID confirman solo la orden revisada', async () => {
  const variants = ['Confirmo cierre OPIB 115', 'confirmo cierre OPIV 115',
    'confirmo cierre OPI 115', 'confirmo cierre OP 115', 'confirmo cierre OP y de 115'];
  for (const phrase of variants) {
    const db = fakeDb({ orderId: 115, planned: 5 });
    const base = { db, userId: 7 };
    const preview = await advanceCloseGuide({ ...base,
      rawText: 'Cerrar OP ID 115: 5 conformes, 0 no conformes, ubicación C2, no repuse material' });
    assert.equal(closeOrderReference(phrase), 115, phrase);
    assert.equal(confirmed(phrase), true, phrase);
    assert.equal(isCloseFollowup(phrase, preview.draft), true, phrase);
    const result = await advanceCloseGuide({ ...base, rawText: phrase,
      params: { id_orden: 115 } });
    assert.equal(result.params.id_orden, 115, phrase);
  }
});

test('OPIB no autoriza cierre sin verbo, con otro número o con referencia inventada', async () => {
  const db = fakeDb({ orderId: 115, planned: 5 });
  const base = { db, userId: 7 };
  await advanceCloseGuide({ ...base,
    rawText: 'Cerrar OP ID 115: 5 conformes, 0 no conformes, ubicación C2, no repuse material' });
  for (const phrase of ['confirmo cierre OPIB', 'OPIB 115', 'confirmo cierre OPIB 116']) {
    const result = await advanceCloseGuide({ ...base, rawText: phrase });
    assert.equal(result.params, undefined, phrase);
    assert.equal(result.draft.orderId, 115, phrase);
  }
  const inferred = await advanceCloseGuide({ ...base,
    rawText: 'confirmo cierre', params: { id_orden: 115 } });
  assert.equal(inferred.params, undefined);
  const mismatch = await advanceCloseGuide({ ...base,
    rawText: 'confirmo cierre OPIB 115', params: { id_orden: 116 } });
  assert.equal(mismatch.params, undefined);
  assert.match(mismatch.message, /No pude verificar la referencia/u);
  const valid = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OPIB 115' });
  assert.equal(valid.params.id_orden, 115);
});

test('BBC puede envolver el mensaje actual sin perder la confirmación explícita', async () => {
  const db = fakeDb({ orderId: 108, planned: 5 });
  const base = { db, userId: 18 };
  const preview = await advanceCloseGuide({ ...base,
    rawText: 'Cerrar OP ID 108: 5 conformes, 0 no conformes, ubicación C3, no repuse material' });
  assert.doesNotMatch(preview.message, /o \*confirmo cierre\*/u);
  const wrap = text => `{name}="Operario"\n[Wednesday, September 30, 2026 19:49:05]: ${text}`;
  assert.equal(isCloseFollowup(wrap('confirmo cierre'), preview.draft), true);
  assert.equal(isCloseFollowup(wrap('confirmo op 108'), preview.draft), true);
  assert.equal(isCloseFollowup(wrap('confirmo cierre OP ID 108'), preview.draft), true);
  const final = await advanceCloseGuide({ ...base, rawText: wrap('confirmo cierre OP ID 108'),
    params: { id_orden: 108 } });
  assert.equal(final.params.id_orden, 108);
  assert.equal(final.params.ubicacion, 'C3');
  assert.equal(db.writes.length, 1);
});

test('sin OP ID o con uno equivocado, ayuda igual en intentos repetidos y no cierra', async () => {
  const db = fakeDb({ orderId: 108, planned: 5 });
  const base = { db, userId: 19 };
  const preview = await advanceCloseGuide({ ...base,
    rawText: 'Cerrar OP ID 108: 5 conformes, 0 no conformes, ubicación C3, no repuse material' });
  assert.match(preview.message, /responde \*confirmo cierre OP ID 108\*\./u);
  for (const phrase of ['confirmo cierre', 'confirmo cierre',
    'confirmo op 108', 'confirmo op 108',
    'confirmo cierre OP ID 109', 'confirmo cierre OP ID 109']) {
    const reply = await advanceCloseGuide({ ...base, rawText: phrase });
    assert.equal(reply.params, undefined);
    assert.match(reply.message, /confirmo cierre OP ID 108/u);
    assert.match(reply.message, /no se modificó inventario/u);
    assert.equal(reply.draft.orderId, 108);
  }
  assert.equal(db.writes.length, 1);
  const confirmedClose = await advanceCloseGuide({ ...base,
    rawText: 'confirmo cierre OP ID 108' });
  assert.equal(confirmedClose.params.id_orden, 108);
});

test('el cierre pendiente conserva contexto para OP ID y cerrar durante la jornada', async () => {
  const db = fakeDb({ orderId: 108, planned: 5, initialDraft: {
    orderId: 108, conforming: 5, waste: 0, wasteClassified: true,
    reason: null, location: 'C3', materials: [], materialsAnswered: true,
    materialPending: null, reviewShown: true, candidateOrderId: null,
  } });
  const base = { db, userId: 5 };
  const wrap = text => `{name}="Operario"\n[Wednesday, September 30, 2026 20:48:29]: ${text}`;
  assert.equal(isCloseFollowup(wrap('op id 108'), { orderId: 108 }), true);
  assert.equal(isCloseFollowup(wrap('cerrar'), { orderId: 108 }), true);
  const reference = await advanceCloseGuide({ ...base, rawText: wrap('op id 108') });
  assert.equal(reference.params, undefined);
  assert.match(reference.message, /Ubicación del conforme: C3/u);
  assert.match(reference.message, /confirmo cierre OP ID 108/u);
  const close = await advanceCloseGuide({ ...base, rawText: wrap('cerrar') });
  assert.equal(close.params, undefined);
  assert.match(close.message, /confirmo cierre OP ID 108/u);
  assert.doesNotMatch(close.message, /confirma cierre OP ID/u);
  assert.ok(db.queries.some(sql => sql.includes('actualizado_en > DATE_SUB(NOW(), INTERVAL 8 HOUR)')));
  assert.ok(db.writes.some(sql => sql.includes('DATE_ADD(NOW(), INTERVAL 8 HOUR)')));
});

test('una referencia inventada por IA no autoriza el cierre y vuelve a guiar', async () => {
  const db = fakeDb({ orderId: 108, planned: 5 });
  const base = { db, userId: 20 };
  await advanceCloseGuide({ ...base,
    rawText: 'Cerrar OP ID 108: 5 conformes, 0 no conformes, ubicación C3, no repuse material' });
  const mismatch = await advanceCloseGuide({ ...base,
    rawText: 'confirmo cierre OP ID 108', params: { id_orden: 109 } });
  assert.equal(mismatch.params, undefined);
  assert.match(mismatch.message, /No pude verificar la referencia/u);
  assert.match(mismatch.message, /confirmo cierre OP ID 108/u);
  assert.equal(db.writes.length, 1);
});

test('un OP ID distinto o una revisión incompleta no cierran la producción', async () => {
  const db = fakeDb({ orderId: 109, planned: 1 });
  const base = { db, userId: 7 };
  const incomplete = await advanceCloseGuide({ ...base, rawText: 'Cerramos OP ID 109' });
  const premature = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.equal(premature.params, undefined);
  assert.equal(premature.draft.reviewShown, false);
  assert.match(premature.message, /Falta:/u);
  assert.equal(db.writes.length, 2);
  assert.equal(incomplete.params, undefined);

  await advanceCloseGuide({ ...base,
    rawText: '1 conforme, 0 no conformes, ubicación C2, no repuse material' });
  const writesBeforeMismatch = db.writes.length;
  const mismatch = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 110' });
  assert.equal(mismatch.params, undefined);
  assert.match(mismatch.message, /Escribiste OP ID 110, pero el borrador activo es OP ID 109/u);
  assert.match(mismatch.message, /confirmo cierre OP ID 109/u);
  assert.equal(db.writes.length, writesBeforeMismatch);
});

test('transcripciones reales de OP 103 registran conformes y cero no conformes sin repetir la pregunta', async () => {
  const db = fakeDb({ orderId: 103, planned: 10 });
  const base = { db, userId: 23 };
  const first = await advanceCloseGuide({ ...base, rawText: 'cerramos op y de 103',
    params: { id_orden: 103 } });
  assert.match(first.message, /Ubicación sugerida para el producto terminado conforme: \*C2\*/u);
  const amounts = await advanceCloseGuide({ ...base,
    rawText: '10 productos conformes, 0 productos no conformes',
    params: { avance_materiales: { cantidad_real: 10, merma: 0 } } });
  assert.equal(amounts.draft.conforming, 10);
  assert.equal(amounts.draft.waste, 0);
  assert.match(amounts.message, /Conformes: 10 und/u);
  assert.match(amounts.message, /No conformes de producto terminado: 0 und/u);
  assert.doesNotMatch(amounts.message, /Falta:.*cantidad no conforme/u);
  const repeated = await advanceCloseGuide({ ...base, rawText: 'cero productos no conformes' });
  assert.equal(repeated.draft.waste, 0);
  assert.match(repeated.message, /¿En qué ubicación quedará/u);
  assert.equal(repeated.params, undefined);
});

test('el operario puede declarar conformes y no conformes juntos y completar lo faltante por partes', async () => {
  const db = fakeDb({ planned: 20 });
  const base = { db, userId: 7 };
  const first = await advanceCloseGuide({ ...base,
    rawText: 'Cerramos OP ID 97: hay 10 conformes y 10 no conformes' });
  assert.equal(first.draft.conforming, 10);
  assert.equal(first.draft.waste, 10);
  assert.equal(first.draft.wasteClassified, true);
  assert.match(first.message, /Conformes: 10 und/u);
  assert.match(first.message, /No conformes de producto terminado: 10 und/u);
  assert.match(first.message, /Falta:.*causa del producto no conforme.*ubicación del producto terminado.*reposición de insumos/u);
  assert.equal(first.params, undefined);

  const reason = await advanceCloseGuide({ ...base, rawText: 'por ruptura' });
  assert.equal(reason.draft.reason, 'ruptura');
  const location = await advanceCloseGuide({ ...base, rawText: 'C2' });
  assert.equal(location.draft.location, 'C2');
  const preview = await advanceCloseGuide({ ...base, rawText: 'no repuse material' });
  assert.match(preview.message, /Resumen para confirmar/u);
  assert.equal(preview.params, undefined);
  const confirmedClose = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 97' });
  assert.deepEqual(confirmedClose.params, { id_orden: 97, cantidad_real: 10, merma: 10,
    motivo_merma: 'ruptura', ubicacion: 'C2', materiales_repuestos: [] });
});

test('el operario puede dar todos los datos del cierre en un mensaje y aun debe revisar antes de confirmar', async () => {
  const db = fakeDb({ planned: 20 });
  const base = { db, userId: 8 };
  const preview = await advanceCloseGuide({ ...base,
    rawText: 'Cerramos OP ID 97: 10 conformes y 10 no conformes por ruptura, ubicación C2, no repuse material' });
  assert.equal(preview.draft.conforming, 10);
  assert.equal(preview.draft.waste, 10);
  assert.equal(preview.draft.reason, 'ruptura');
  assert.equal(preview.draft.location, 'C2');
  assert.equal(preview.draft.materialsAnswered, true);
  assert.match(preview.message, /Resumen para confirmar/u);
  assert.equal(preview.params, undefined);
  const confirmedClose = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 97' });
  assert.deepEqual(confirmedClose.params, { id_orden: 97, cantidad_real: 10, merma: 10,
    motivo_merma: 'ruptura', ubicacion: 'C2', materiales_repuestos: [] });
});

test('corrige la ubicación del PT con expresiones naturales sin cerrar la OP', async () => {
  for (const phrase of [
    'corrección la ubicación es C3',
    'corrijo: la ubicación correcta es C3',
    'la ubicación del producto terminado será C3',
    'corrección ubicación de C2 a C3',
    'corrección ubicación C2 a C3',
    'corrección la ubicación no es C2, es C3',
    'corrección la ubicación es C 3',
  ]) {
    const db = fakeDb({ orderId: 108, planned: 5 });
    const base = { db, userId: 7 };
    await advanceCloseGuide({ ...base,
      rawText: 'OP ID 108: 5 unidades conformes, 0 no conformes, ubicación C2 y no repuse material' });
    const corrected = await advanceCloseGuide({ ...base, rawText: phrase,
      params: { avance_materiales: { correccion_lote: { ubicacion: 'C3' } } } });
    assert.equal(corrected.draft.location, 'C3', phrase);
    assert.match(corrected.message, /Ubicación del conforme: C3/u);
    assert.equal(corrected.params, undefined);
  }
});

test('corrige el destino del producto conforme con distintas intenciones y sin alterar insumos', async () => {
  const materials = [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
    cantidad: 2, lote: 'ACC-260910-TPBI', motivo: 'daño', ubicacion: 'A8' }];
  for (const phrase of [
    'Cambiamos ubicación del producto conforme a C1',
    'la ubicación del producto conforme es C1',
    'la ubicación de los conformes será C1',
    'El producto conforme va a C1',
    'el producto terminado va para C1',
    'las unidades conformes van a C1',
    'los conformes quedan en C1',
    'pasemos los conformes para C1',
  ]) {
    const db = fakeDb({ orderId: 116, planned: 6, initialDraft: {
      orderId: 116, conforming: 5, waste: 1, wasteClassified: true,
      reason: 'mala calidad', location: 'C2', materials: structuredClone(materials),
      materialsAnswered: true, materialPending: null, reviewShown: true,
    } });
    assert.equal(isCloseFollowup(phrase, { orderId: 116, materials }), true, phrase);
    const result = await advanceCloseGuide({ db, userId: 7, rawText: phrase });
    assert.equal(result.draft.location, 'C1', phrase);
    assert.equal(result.draft.materials.length, 1, phrase);
    for (const [key, value] of Object.entries(materials[0])) {
      assert.equal(result.draft.materials[0][key], value, `${phrase}: ${key}`);
    }
    assert.match(result.message, /Ubicación del conforme: C1/u, phrase);
    assert.equal(result.params, undefined, phrase);
  }
});

test('la cantidad conforme admite frases declarativas además de comandos de corrección', () => {
  for (const phrase of ['5 conformes', 'conformes a 5', 'los conformes son 5',
    'los conformes eran 5', 'quedan 5 unidades conformes',
    'la cantidad de conformes es 5']) {
    assert.equal(closeFields(phrase).conforming, 5, phrase);
  }
});

test('el respaldo del clasificador corrige solo campos no entendidos por el parser', async () => {
  const db = fakeDb({ orderId: 116, planned: 6, initialDraft: {
    orderId: 116, conforming: 4, waste: 1, wasteClassified: true,
    reason: 'mala calidad', location: 'C2', materials: [], materialsAnswered: true,
    materialPending: null, reviewShown: true,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'La producción buena, cinco unidades; las buenas, destino C1',
    params: { correccion_pt: [
      { campo: 'conformes', valor: 5, evidencia: 'producción buena, cinco unidades' },
      { campo: 'ubicacion', valor: 'C1', evidencia: 'las buenas, destino C1' },
    ] } });
  assert.equal(result.draft.conforming, 5);
  assert.equal(result.draft.location, 'C1');
  assert.equal(result.params, undefined);
  assert.match(result.message, /Ubicación del conforme: C1/u);

  const rejected = await advanceCloseGuide({ db, userId: 7,
    rawText: 'las buenas, destino C3',
    params: { correccion_pt: [
      { campo: 'ubicacion', valor: 'C4', evidencia: 'las buenas, destino C4' },
    ] } });
  assert.equal(rejected.draft.location, 'C1');
});

test('un destino del producto no conforme no cambia la ubicación de los conformes', async () => {
  for (const phrase of ['el producto no conforme va para C1',
    'la ubicación del producto no conforme es C1']) {
    const db = fakeDb({ orderId: 116, planned: 6, initialDraft: {
      orderId: 116, conforming: 5, waste: 1, wasteClassified: true,
      reason: 'mala calidad', location: 'C2', materials: [], materialsAnswered: true,
      materialPending: null, reviewShown: true,
    } });
    const result = await advanceCloseGuide({ db, userId: 7, rawText: phrase });
    assert.equal(result.draft.location, 'C2', phrase);
    assert.equal(result.params, undefined, phrase);
  }
});

test('una corrección de ubicación incomprensible informa que conservó la anterior', async () => {
  const db = fakeDb({ orderId: 108, planned: 5 });
  const base = { db, userId: 7 };
  await advanceCloseGuide({ ...base,
    rawText: 'OP ID 108: 5 unidades conformes, 0 no conformes, ubicación C2 y no repuse material' });
  const reply = await advanceCloseGuide({ ...base, rawText: 'corrección la ubicación es allá' });
  assert.match(reply.message, /El borrador conserva C2/u);
  assert.equal(reply.draft.location, 'C2');
  assert.equal(reply.params, undefined);
});

test('an operator can begin a close using the sole notified OP without repeating its ID', async () => {
  const db = fakeDb();
  const result = await advanceCloseGuide({ db, userId: 21, from: '573001234567',
    rawText: 'cerramos producción' });
  assert.match(result.message, /OP ID 97/u);
  assert.equal(result.draft.orderId, 97);
  assert.equal(result.params, undefined);
});

test('«se dañaron 2 tapas por ruptura» conserva el cierre y pregunta por su reposición', async () => {
  const db = fakeDb({ orderId: 101, planned: 3, initialDraft: {
    orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'se dañaron 2 tapas por ruptura' });
  assert.equal(result.draft.orderId, 101);
  assert.equal(result.draft.materialPending.sku, '00001-TPBI');
  assert.equal(result.draft.materialPending.cantidad, 2);
  assert.equal(result.draft.materialPending.motivo, 'ruptura');
  assert.match(result.message, /¿Repusiste 2 und de TAPA/u);
  assert.equal(result.params, undefined);
});

test('el lote de un liner dañado no se mezcla con el nombre ni se supone que fue repuesto', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Se dañaron dos liners del lote 1234.' });
  assert.equal(result.draft.materialPending.sku, '00035-LNTP60');
  assert.equal(result.draft.materialPending.cantidad, 2);
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialPending.replacementDecision, null);
  assert.match(result.message, /¿Repusiste 2 und de LINER/u);
  assert.deepEqual(db.aliasTerms, ['liners']);
});

test('la reposición narrada junto al daño separa el liner y valida su lote antes del cierre', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, invalidLots: ['1234'], initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Se dañaron dos liners y fueron repuestos del lote 1234' });
  assert.equal(result.draft.materialPending.sku, '00035-LNTP60');
  assert.equal(result.draft.materialPending.replacementDecision, true);
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialPending.loteIntentado, '1234');
  assert.match(result.message, /lote \*1234\* no está registrado/u);
  assert.match(result.message, /Lotes disponibles para LINER/u);
  assert.deepEqual(db.aliasTerms, ['liners']);
});

test('una causa seguida de reposición conserva ambos datos del liner', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Se dañaron dos liners por ruptura y fueron repuestos del lote R2-LINER' });
  assert.equal(result.draft.materialPending, null);
  assert.equal(result.draft.materials[0].sku, '00035-LNTP60');
  assert.equal(result.draft.materials[0].motivo, 'ruptura');
  assert.equal(result.draft.materials[0].lote, 'R2-LINER');
  assert.match(result.message, /confirmo cierre/u);
});

test('el lote «es el 1234» no se interpreta como «es» y la causa excluye el lote', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, invalidLots: ['1234'], initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
      unidad: 'und', cantidad: 2, lote: null, motivo: null, ubicacion: null },
    reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'La causa fue por ruptura y el lote es el 1234.' });
  assert.equal(result.draft.materials[0].motivo, 'ruptura');
  assert.equal(result.draft.materials[0].loteIntentado, '1234');
  assert.match(result.message, /lote \*1234\* no está registrado/u);
});

test('una corrección breve de causa y lote repara la partida de liner en curso', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [{
      sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und', cantidad: 2,
      lote: null, loteIntentado: 'es', motivo: 'fue por ruptura y el lote es el 1234.', ubicacion: null,
    }], materialsAnswered: false, materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const lot = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Salieron del lote R5-260923-Liner' });
  assert.equal(lot.draft.materials[0].lote, 'R5-260923-LINER');
  const reason = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Corrección, la causa fue ruptura.',
    params: { avance_materiales: { items: [{ motivo: 'ruptura' }] } } });
  assert.equal(reason.draft.materials[0].motivo, 'ruptura');
  assert.equal(reason.draft.materials[0].lote, 'R5-260923-LINER');
  assert.match(reason.message, /confirmo cierre/u);
});

test('«Corrección, el lote es ...» acepta el identificador existente sin exigir SKU', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [{
      sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und', cantidad: 2,
      lote: null, loteIntentado: '1234', motivo: 'ruptura', ubicacion: null,
    }], materialsAnswered: false, materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Corrección, el lote es R5-260923-Liner' });
  assert.equal(result.draft.materials[0].lote, 'R5-260923-LINER');
  assert.equal(result.draft.materials[0].motivo, 'ruptura');
  assert.match(result.message, /confirmo cierre/u);
});

test('«Corrección, el lote fue ...» no interpreta «fue» como identificador', async () => {
  const db = fakeDb({ orderId: 102, planned: 3, initialDraft: {
    orderId: 102, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [{
      sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und', cantidad: 2,
      lote: null, loteIntentado: 'fue', motivo: 'ruptura', ubicacion: null,
    }], materialsAnswered: false, materialPending: null, reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Corrección, el lote fue R5-260923-Liner' });
  assert.equal(result.draft.materials[0].lote, 'R5-260923-LINER');
  assert.equal(result.draft.materials[0].motivo, 'ruptura');
  assert.match(result.message, /confirmo cierre/u);
});

test('el audio sin cantidades no puede convertirse en cierre por los parámetros del modelo', async () => {
  const db = fakeDb();
  const result = await advanceCloseGuide({ db, userId: 9,
    rawText: 'Cerramos producción OPIV 97',
    params: { id_orden: 97, cantidad_real: 2, merma: 0, ubicacion: 'C2' } });
  assert.equal(result.params, undefined);
  assert.match(result.message, /Aún no hay datos del cierre/u);
  assert.match(result.message, /Falta:.*cantidad conforme, cantidad no conforme de producto terminado/u);
  assert.match(result.message, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.match(result.message, /responder el siguiente paso o dar varios datos juntos/u);
});

test('conserva el OP ID propuesto ante una transcripción OCID y acepta sí sin repetir el prefijo', async () => {
  const db = fakeDb();
  const base = { db, userId: 11 };
  const first = await advanceCloseGuide({ ...base,
    rawText: 'Cerramos producción OCID 97', params: { id_orden: 97 } });
  assert.match(first.message, /¿Te refieres al cierre de \*OP ID 97\*/u);
  assert.equal(first.draft.orderId, null);
  assert.equal(first.draft.candidateOrderId, 97);

  const second = await advanceCloseGuide({ ...base, rawText: 'Sí' });
  assert.match(second.message, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.equal(second.draft.orderId, 97);
  assert.equal(second.params, undefined);
});

test('mantiene el candidato cuando el operario aclara el número y luego responde sí', async () => {
  const db = fakeDb();
  const base = { db, userId: 12 };
  await advanceCloseGuide({ ...base, rawText: 'Cerramos producción' });
  const candidate = await advanceCloseGuide({ ...base, rawText: 'El 97' });
  assert.match(candidate.message, /OP ID 97/u);
  assert.equal(candidate.draft.candidateOrderId, 97);
  assert.equal(isCloseFollowup('El 97', candidate.draft), true);
  const confirmedCandidate = await advanceCloseGuide({ ...base, rawText: 'sí' });
  assert.match(confirmedCandidate.message, /¿Cuántas unidades de producto terminado salieron conformes/iu);
  assert.equal(confirmedCandidate.draft.orderId, 97);
  assert.equal(confirmedCandidate.params, undefined);
});

test('una merma genérica queda sin clasificar hasta que el operario precise el tipo', async () => {
  assert.deepEqual(closeFields('quedó una unidad conforme y una merma por destrucción'), {
    conforming: 1, waste: 1, reason: 'destruccion', location: null,
  });
  const db = fakeDb();
  const base = { db, userId: 13 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 97' });
  const result = await advanceCloseGuide({ ...base,
    rawText: 'quedó una unidad conforme y una merma por destrucción' });
  assert.match(result.message, /Conformes: 1 und/u);
  assert.equal(result.draft.waste, null);
  assert.deepEqual(result.draft.unclassifiedWaste, { quantity: 1, cause: 'destruccion' });
  assert.match(result.message, /¿Fue \*producto terminado\* o un \*insumo\*/u);
  assert.equal(result.params, undefined);
  const classified = await advanceCloseGuide({ ...base, rawText: 'sí, producto terminado' });
  assert.equal(classified.draft.waste, 1);
  assert.equal(classified.draft.reason, 'destruccion');
  assert.match(classified.message, /Ubicación sugerida para el producto terminado conforme: \*C2\*/u);
});

test('audio ambiguo de OP 100 y merma posterior de tapas conservan el mismo cierre sin descontar inventario', async () => {
  const db = fakeDb({ orderId: 100, planned: 5 });
  const base = { db, userId: 100 };
  const first = await advanceCloseGuide({ ...base,
    rawText: 'cerramos op y de 100 con cuatro tarros conformes y una merma',
    params: { id_orden: 100, cantidad_real: 4, merma: 1 } });
  assert.equal(first.draft.orderId, 100);
  assert.equal(first.draft.conforming, null);
  assert.equal(first.draft.waste, null);
  assert.equal(first.draft.unclassifiedWaste.quantity, 1);
  assert.match(first.message, /¿Fue \*producto terminado\* o un \*insumo\*/u);
  assert.equal(first.params, undefined);

  const second = await advanceCloseGuide({ ...base,
    rawText: 'hubo merma de dos tapas por destrucción',
    params: { avance_materiales: { items: [{ producto: 'tapas', cantidad: 2, motivo: 'destrucción' }] } } });
  assert.equal(second.draft.waste, null, 'el daño de tapas no clasifica la merma genérica como producto terminado');
  assert.equal(second.draft.unclassifiedWaste.quantity, 1);
  assert.equal(second.draft.materialPending.cantidad, 2);
  assert.equal(second.draft.materialPending.sku, '00001-TPBI');
  assert.equal(second.draft.materialPending.motivo, 'destruccion');
  assert.match(second.message, /¿Repusiste 2 und de TAPA/u);
  assert.equal(second.params, undefined);
  const affirmed = await advanceCloseGuide({ ...base, rawText: 'sí' });
  assert.match(affirmed.message, /Lotes disponibles para TAPA/u);
  const lot = await advanceCloseGuide({ ...base, rawText: 'lote ACC-260910-TPBI' });
  assert.equal(lot.draft.materials[0].cantidad, 2);
  assert.equal(lot.draft.materials[0].lote, 'ACC-260910-TPBI');
  assert.equal(lot.draft.waste, null);
  const conforming = await advanceCloseGuide({ ...base, rawText: '4 conformes' });
  assert.equal(conforming.draft.conforming, 4);
  const classified = await advanceCloseGuide({ ...base, rawText: 'merma de producto terminado por rotura' });
  assert.equal(classified.draft.waste, 1);
  assert.equal(classified.draft.reason, 'rotura');
  const review = await advanceCloseGuide({ ...base, rawText: 'ubicación C2' });
  assert.match(review.message, /confirmo cierre/u);
  const confirmation = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 100' });
  assert.equal(confirmation.params.cantidad_real, 4);
  assert.equal(confirmation.params.merma, 1);
  assert.deepEqual(confirmation.params.materiales_repuestos, [{
    sku: '00001-TPBI', cantidad: 2, lote: 'ACC-260910-TPBI',
    motivo: 'destruccion', ubicacion: undefined,
  }]);
  assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
});

test('un borrador anterior con merma positiva exige reclasificación antes de confirmar', async () => {
  const db = fakeDb({ orderId: 100, planned: 5, initialDraft: {
    orderId: 100, conforming: 4, waste: 1, reason: 'rotura', location: 'C2',
    materials: [], materialsAnswered: true, materialPending: null,
    reviewShown: true, candidateOrderId: null,
  } });
  const base = { db, userId: 100 };
  const blocked = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre' });
  assert.equal(blocked.params, undefined);
  assert.equal(blocked.draft.waste, null);
  assert.deepEqual(blocked.draft.unclassifiedWaste, { quantity: 1, cause: 'rotura' });
  assert.match(blocked.message, /Merma sin clasificar:.*1 und/u);
  const material = await advanceCloseGuide({ ...base, rawText: 'fue de las tapas' });
  assert.equal(material.draft.unclassifiedWaste, null);
  assert.equal(material.draft.waste, null);
  assert.equal(material.draft.materialPending.sku, '00001-TPBI');
  assert.equal(material.draft.materialPending.cantidad, null);
  assert.match(material.message, /¿Cuántas und de TAPA/u);
  const corrected = await advanceCloseGuide({ ...base, rawText: '2 tapas' });
  assert.equal(corrected.draft.materialPending.cantidad, 2);
  assert.match(corrected.message, /¿Repusiste 2 und de TAPA/u);
});

test('la corrección completa en un audio toma cantidad, alias y causa sin volver a pedir la OP', async () => {
  const db = fakeDb({ orderId: 100, planned: 5, initialDraft: {
    orderId: 100, conforming: null, waste: 1, reason: null, location: null,
    materials: [], materialsAnswered: false, materialPending: null,
    reviewShown: false, candidateOrderId: null,
  } });
  const result = await advanceCloseGuide({ db, userId: 101,
    rawText: 'corrección: fueron 2 tapas dañadas por ruptura' });
  assert.equal(result.draft.orderId, 100);
  assert.equal(result.draft.waste, null);
  assert.equal(result.draft.unclassifiedWaste, null);
  assert.equal(result.draft.materialPending.cantidad, 2);
  assert.equal(result.draft.materialPending.sku, '00001-TPBI');
  assert.equal(result.draft.materialPending.motivo, 'ruptura');
  assert.match(result.message, /¿Repusiste 2 und de TAPA/u);
  assert.equal(result.params, undefined);
});

test('sí y lote de reposición en una sola frase completan el insumo pendiente', async () => {
  const db = fakeDb({ orderId: 100, planned: 5, initialDraft: {
    orderId: 100, conforming: null, waste: null, reason: null, location: null,
    materials: [], materialsAnswered: false, reviewShown: false,
    materialPending: { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 2, motivo: 'destruccion', lote: null, ubicacion: null,
      damageReport: true, replacementDecision: null },
  } });
  const answer = await advanceCloseGuide({ db, userId: 102,
    rawText: 'Sí, fueron sacadas del lote ACC-260910-TPBI' });
  assert.equal(answer.params, undefined);
  assert.equal(answer.draft.materialPending, null);
  assert.equal(answer.draft.materialsAnswered, true);
  const { validatedLotKey, ...material } = answer.draft.materials[0];
  assert.equal(validatedLotKey, '00001-TPBI|2|ACC-260910-TPBI|');
  assert.deepEqual(material, {
    sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
    unidad: 'und', cantidad: 2, motivo: 'destruccion',
    lote: 'ACC-260910-TPBI', ubicacion: null,
  });
  assert.match(answer.message, /Insumo repuesto: 2 und/u);
  assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
});

test('un lote inexistente se rechaza al informarlo, antes de confirmar el cierre', async () => {
  const db = fakeDb({ orderId: 101, planned: 3, invalidLots: ['123456'], initialDraft: {
    orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    reviewShown: false, materialPending: { sku: '00001-TPBI',
      producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      motivo: 'ruptura', lote: null, ubicacion: null,
      damageReport: true, replacementDecision: null },
  } });
  const invalid = await advanceCloseGuide({ db, userId: 102,
    rawText: 'Sí, salieron del lote 123456' });
  assert.match(invalid.message, /El lote \*123456\* no está registrado para \*00001-TPBI\*/u);
  assert.equal(invalid.draft.materials[0].lote, null);
  assert.equal(invalid.draft.reviewShown, false);
  const premature = await advanceCloseGuide({ db, userId: 102, rawText: 'confirmo cierre' });
  assert.equal(premature.params, undefined);
  assert.match(premature.message, /elige lote/u);
});

test('una corrección a lote inválido pausa el cierre hasta recibir uno válido', async () => {
  const db = fakeDb({ orderId: 101, planned: 3, invalidLots: ['123456'], initialDraft: {
    orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materialsAnswered: true, reviewShown: true,
    materialPending: null, materials: [{ sku: '00001-TPBI',
      producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      lote: 'R4-260921-TPBI', motivo: 'ruptura', ubicacion: null }],
  } });
  const invalid = await advanceCloseGuide({ db, userId: 103,
    rawText: 'corrección, las 2 tapas salieron del lote 123456' });
  assert.match(invalid.message, /El lote \*123456\* no está registrado para \*00001-TPBI\*/u);
  assert.equal(invalid.draft.materials[0].lote, null);
  assert.equal(invalid.draft.materials[0].loteAnterior, 'R4-260921-TPBI');
  assert.equal(invalid.draft.reviewShown, false);
  const blocked = await advanceCloseGuide({ db, userId: 103, rawText: 'confirmo cierre' });
  assert.equal(blocked.params, undefined);
  const corrected = await advanceCloseGuide({ db, userId: 103,
    rawText: 'corrección, las 2 tapas salieron del lote R4-260921-TPBI' });
  assert.equal(corrected.draft.materials[0].lote, 'R4-260921-TPBI');
  assert.equal(corrected.draft.materials[0].loteAnterior, undefined);
  assert.match(corrected.message, /Resumen para confirmar/u);
});

test('un borrador anterior con lote inválido tampoco puede cerrarse tras el despliegue', async () => {
  const db = fakeDb({ orderId: 101, planned: 3, invalidLots: ['123456'], initialDraft: {
    orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materialsAnswered: true, reviewShown: true,
    materialPending: null, materials: [{ sku: '00001-TPBI',
      producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      lote: '123456', motivo: 'ruptura', ubicacion: null }],
  } });
  const result = await advanceCloseGuide({ db, userId: 105, rawText: 'confirmo cierre' });
  assert.equal(result.params, undefined);
  assert.equal(result.draft.materials[0].lote, null);
  assert.match(result.message, /El lote \*123456\* no está registrado/u);
  assert.equal(result.draft.reviewShown, false);
});

test('un lote existente sin saldo suficiente se rechaza en el borrador', async () => {
  const db = fakeDb({ orderId: 101, planned: 3, stockAvailable: 1, initialDraft: {
    orderId: 101, conforming: 3, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materialsAnswered: true, reviewShown: false,
    materialPending: null, materials: [{ sku: '00001-TPBI',
      producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 2,
      lote: 'R4-260921-TPBI', motivo: 'ruptura', ubicacion: null }],
  } });
  const result = await advanceCloseGuide({ db, userId: 104, rawText: 'revisa el cierre' });
  assert.match(result.message, /Saldo insuficiente de \*00001-TPBI\*/u);
  assert.equal(result.draft.materials[0].lote, null);
  assert.equal(result.draft.reviewShown, false);
});

test('la interpretación de IA ayuda con una frase libre pero no puede inventar el lote', async () => {
  const pending = { orderId: 100, conforming: null, waste: null, reason: null,
    location: null, materials: [], materialsAnswered: false, reviewShown: false,
    materialPending: { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 2, motivo: 'destruccion', lote: null,
      ubicacion: null, damageReport: true, replacementDecision: null } };
  const db = fakeDb({ orderId: 100, planned: 5, initialDraft: structuredClone(pending) });
  const result = await advanceCloseGuide({ db, userId: 103,
    rawText: 'Claro, las tomé de la partida ACC 260910 TPBI',
    params: { avance_materiales: { confirmacion_reposicion: true,
      lote_reposicion: 'ACC-260910-TPBI' } } });
  assert.equal(result.draft.materialPending, null);
  assert.equal(result.draft.materials[0].lote, 'ACC-260910-TPBI');

  const unsafeDb = fakeDb({ orderId: 100, planned: 5, initialDraft: structuredClone(pending) });
  const unsafe = await advanceCloseGuide({ db: unsafeDb, userId: 104,
    rawText: 'Claro, las tomé de la partida ACC 260910 TPBI',
    params: { avance_materiales: { confirmacion_reposicion: true,
      lote_reposicion: 'OTRO-LOTE' } } });
  assert.equal(unsafe.draft.materialPending.lote, null);
  assert.equal(unsafe.draft.materialPending.replacementDecision, null);
  assert.equal(unsafe.draft.materials.length, 0);
});

test('material repuesto se reúne por partes, exige lote y causa y solo sale en confirmación final', async () => {
  const db = fakeDb();
  const base = { db, userId: 14 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 97' });
  await advanceCloseGuide({ ...base, rawText: '2 conformes, 0 merma, ubicación C2' });
  const product = await advanceCloseGuide({ ...base, rawText: 'repuse una tapa' });
  assert.match(product.message, /Lotes disponibles para TAPA/u);
  assert.doesNotMatch(product.message, /Registrado hasta ahora|Resumen para confirmar|Causa: pendiente/u);
  const lot = await advanceCloseGuide({ ...base, rawText: 'lote ACC-260910-TPBI' });
  assert.match(lot.message, /Lote: ACC-260910-TPBI/u);
  const reason = await advanceCloseGuide({ ...base, rawText: 'por ruptura' });
  assert.match(reason.message, /Causa: ruptura/u);
  assert.match(reason.message, /confirmo cierre/u);
  assert.equal(reason.params, undefined);
  const done = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 97' });
  assert.deepEqual(done.params.materiales_repuestos, [{
    sku: '00001-TPBI', cantidad: 1, lote: 'ACC-260910-TPBI',
    motivo: 'ruptura', ubicacion: undefined,
  }]);
});

test('un solo audio puede cerrar el resultado y declarar dos materiales sin duplicar el OP ID', async () => {
  const db = fakeDb();
  const base = { db, userId: 15 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 97' });
  const review = await advanceCloseGuide({ ...base,
    rawText: '2 conformes, 0 merma, ubicación C2; repuse una tapa del lote L-TPBI por ruptura y una etiqueta del lote L-ET por defecto',
  });
  assert.equal(review.params, undefined);
  assert.deepEqual(db.aliasTerms, ['tapa', 'etiqueta']);
  assert.match(review.message, /00001-TPBI/u);
  assert.match(review.message, /00017-ETASH60/u);
  const done = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 97' });
  assert.equal(done.params.materiales_repuestos.length, 2);
  assert.equal(done.params.materiales_repuestos[0].motivo, 'ruptura');
  assert.equal(done.params.materiales_repuestos[1].lote, 'L-ET');
});

test('un mensaje compuesto conserva el PT y tres reposiciones sin causa ni lote inventados por IA', async () => {
  const db = fakeDb({ orderId: 116, planned: 6, withTarros: true });
  const base = { db, userId: 116 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 116' });
  const text = 'salieron 5 unidades conformes, una no conforme, el motivo fue mal de calidad van para la ubicación C2 y se repusieron 2 tapas, 2 liners y 2 tarros';
  const first = await advanceCloseGuide({ ...base, rawText: text,
    params: { avance_materiales: { items: [
      { producto: 'tapas', cantidad: 2, motivo: 'reposición' },
      { producto: 'liners', cantidad: 2, motivo: 'reposición' },
      { producto: 'tarros', cantidad: 2, motivo: 'reposición' },
    ] } } });
  assert.equal(first.params, undefined);
  assert.equal(first.draft.conforming, 5);
  assert.equal(first.draft.waste, 1);
  assert.equal(first.draft.reason, 'mal de calidad');
  assert.equal(first.draft.location, 'C2');
  assert.equal(first.draft.materialPending.sku, '00001-TPBI');
  assert.equal(first.draft.materialPending.cantidad, 2);
  assert.equal(first.draft.materialPending.motivo, null);
  assert.deepEqual(first.draft.materialQueue.map(item => [item.sku, item.cantidad, item.motivo]), [
    ['00035-LNTP60', 2, null], ['00006-TRP', 2, null],
  ]);
  assert.match(first.message, /Lotes disponibles para TAPA/u);
  assert.ok(db.writes.length >= 2, 'el borrador debe persistirse');

  const lidLot = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(lidLot.draft.materialPending.motivo, null);
  assert.match(lidLot.message, /causa concreta/u);
  const lidCause = await advanceCloseGuide({ ...base, rawText: 'ruptura' });
  assert.equal(lidCause.draft.materials[0].motivo, 'ruptura');
  assert.equal(lidCause.draft.materialPending.sku, '00035-LNTP60');
  assert.match(lidCause.message, /Lotes disponibles para LINER/u);
  assert.equal(lidCause.params, undefined);
});

test('una lista de insumos sin cantidades conserva cero no conformes junto a ubicación C2', async () => {
  const message = 'Cantidad conforme 3\nVan a la ubicación c 2\nNo conforme 0\nRepuse tapas, tarros y liner';
  assert.deepEqual(closeFields(message), { conforming: 3, waste: 0, reason: null, location: 'C2' });
  for (const params of [{}, { avance_materiales: { items: [
    { producto: 'tapas', cantidad: null },
    { producto: 'tarros', cantidad: null },
    { producto: 'liner', cantidad: null },
  ] } }]) {
    const db = fakeDb({ orderId: 120, planned: 3, withTarros: true });
    const base = { db, userId: 120 };
    await advanceCloseGuide({ ...base, rawText: 'Cerramos producción OP ID 120' });
    const result = await advanceCloseGuide({ ...base, rawText: message, params });
    assert.equal(result.draft.conforming, 3);
    assert.equal(result.draft.waste, 0);
    assert.equal(result.draft.location, 'C2');
    assert.equal(result.draft.materialPending.sku, '00001-TPBI');
    assert.equal(result.draft.materialPending.cantidad, null);
    assert.deepEqual(result.draft.materialQueue.map(item => [item.sku, item.cantidad]), [
      ['00006-TRP', null], ['00035-LNTP60', null],
    ]);
    assert.match(result.message, /¿Cuánto TAPA TARRO CUADRADO BLANCO repusiste/u);
    assert.equal(result.params, undefined);
    const amount = await advanceCloseGuide({ ...base, rawText: '2 unidades' });
    assert.match(amount.message, /Lotes disponibles para TAPA/u);
    const lot = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
    assert.match(lot.message, /causa concreta/u);
    const cause = await advanceCloseGuide({ ...base, rawText: 'ruptura' });
    assert.equal(cause.draft.materials[0].sku, '00001-TPBI');
    assert.equal(cause.draft.materialPending.sku, '00006-TRP');
    assert.deepEqual(cause.draft.materialQueue.map(item => item.sku), ['00035-LNTP60']);
  }
});

test('la interpretación de una causa de PT no se copia a materiales sin motivo propio', async () => {
  const db = fakeDb({ orderId: 117, planned: 4 });
  const base = { db, userId: 117 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 117' });
  const partial = await advanceCloseGuide({ ...base,
    rawText: '3 conformes, 1 no conforme por sello defectuoso, ubicación C2; repuse 1 tapa por ruptura y 2 liners',
    params: { avance_materiales: { items: [
      { producto: 'tapa', cantidad: 1, motivo: 'ruptura' },
      { producto: 'liners', cantidad: 2, motivo: 'sello defectuoso' },
    ] } } });
  assert.equal(partial.draft.reason, 'sello defectuoso');
  assert.equal(partial.draft.materialPending.motivo, 'ruptura');
  assert.equal(partial.draft.materialQueue[0].motivo, null);
  assert.equal(partial.params, undefined);
});

test('en varias reposiciones, lote y ubicación de una no se asignan a las demás', async () => {
  const db = fakeDb({ orderId: 118, planned: 3 });
  const base = { db, userId: 118 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 118' });
  const result = await advanceCloseGuide({ ...base,
    rawText: '3 conformes, 0 no conformes, ubicación C2; repuse 1 tapa lote L1 ubicación A8 por ruptura y 2 liners',
    params: { avance_materiales: { items: [
      { producto: 'tapa', cantidad: 1, lote: 'L1', ubicacion: 'A8', motivo: 'ruptura' },
      { producto: 'liners', cantidad: 2, lote: 'L1', ubicacion: 'A8', motivo: 'ruptura' },
    ] } } });
  assert.equal(result.draft.materials.length, 1);
  assert.equal(result.draft.materials[0].lote, 'L1');
  assert.equal(result.draft.materials[0].ubicacion, 'A8');
  assert.equal(result.draft.materialPending.sku, '00035-LNTP60');
  assert.equal(result.draft.materialPending.lote, null);
  assert.equal(result.draft.materialPending.ubicacion, null);
  assert.equal(result.draft.materialPending.motivo, null);
  assert.equal(result.draft.reviewShown, false);
});

test('un insumo inválido en mensaje mixto no descarta el PT ni otra reposición válida', async () => {
  const db = fakeDb({ orderId: 119, planned: 4 });
  const base = { db, userId: 119 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 119' });
  const result = await advanceCloseGuide({ ...base,
    rawText: '3 conformes, 1 no conforme por defecto, ubicación C2; repuse 1 tapa lote L1 por ruptura y 1.5 liners por daño',
  });
  assert.equal(result.draft.conforming, 3);
  assert.equal(result.draft.waste, 1);
  assert.equal(result.draft.reason, 'defecto');
  assert.equal(result.draft.location, 'C2');
  assert.equal(result.draft.materials.length, 1);
  assert.equal(result.draft.materials[0].sku, '00001-TPBI');
  assert.equal(result.draft.materials[0].cantidad, 1);
  assert.equal(result.draft.materialsAnswered, false);
  assert.match(result.draft.materialIssue, /unidades enteras/u);
  assert.equal(result.draft.reviewShown, false);
  assert.match(result.message, /Conservé los datos válidos/u);
  assert.match(result.message, /LINER TARRO x 60 debe informarse en unidades enteras/u);
  const pending = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 119' });
  assert.equal(pending.params, undefined);
  const corrected = await advanceCloseGuide({ ...base, rawText: 'repuse 2 liners por daño' });
  assert.match(corrected.message, /Lotes disponibles para LINER/u);
  const lot = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(lot.draft.materials.length, 2);
  assert.equal(lot.draft.reviewShown, false);
  assert.match(lot.message, /no hay más materiales/u);
  const review = await advanceCloseGuide({ ...base, rawText: 'no hay más materiales' });
  assert.equal(review.draft.materialIssue, null);
  assert.match(review.message, /Resumen para confirmar/u);
});

test('si solo dice que repuso material, pregunta producto y conserva la OP', async () => {
  const db = fakeDb();
  const base = { db, userId: 16 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 97' });
  await advanceCloseGuide({ ...base, rawText: '2 conformes, 0 merma, ubicación C2' });
  const partial = await advanceCloseGuide({ ...base, rawText: 'sí repuse materiales' });
  assert.match(partial.message, /¿Qué producto o alias repusiste/u);
  assert.equal(partial.draft.orderId, 97);
  const selected = await advanceCloseGuide({ ...base, rawText: 'tapa' });
  assert.match(selected.message, /00001-TPBI/u);
  assert.match(selected.message, /¿Cuánto/u);
});

test('corrige lote y cantidad dentro del borrador antes de confirmar', async () => {
  const db = fakeDb();
  const base = { db, userId: 17 };
  await advanceCloseGuide({ ...base, rawText: 'cerrar OP ID 97' });
  await advanceCloseGuide({ ...base,
    rawText: '2 conformes, 0 merma, ubicación C2; repuse una tapa lote L-VIEJO por ruptura',
  });
  const correctedLot = await advanceCloseGuide({ ...base, rawText: 'corrige lote de tapa a L-NUEVO' });
  assert.match(correctedLot.message, /L-NUEVO/u);
  assert.doesNotMatch(correctedLot.message, /L-VIEJO/u);
  const correctedQuantity = await advanceCloseGuide({ ...base, rawText: 'corrige cantidad de tapa a 2' });
  assert.match(correctedQuantity.message, /00001-TPBI\): 2 und/u);
  const done = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 97' });
  assert.equal(done.params.materiales_repuestos[0].lote, 'L-NUEVO');
  assert.equal(done.params.materiales_repuestos[0].cantidad, 2);
});

test('corrige la causa de un material inequívoco aunque haya otras reposiciones', async () => {
  const db = fakeDb({ orderId: 117, planned: 2, initialDraft: {
    orderId: 117, conforming: 2, waste: 0, reason: null, location: 'C2',
    materials: [
      { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
        cantidad: 1, unidad: 'und', lote: 'ACC-260910-TPBI', motivo: 'ruptura' },
      { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
        cantidad: 2, unidad: 'und', lote: 'R5-260923-LINER', motivo: 'rotura' },
    ],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const text = 'Cambia la causa de los liners a mala calidad';
  assert.equal(isCloseFollowup(text, { orderId: 117 }), true);
  const corrected = await advanceCloseGuide({ db, userId: 117, rawText: text });
  assert.equal(corrected.params, undefined);
  assert.equal(corrected.draft.materials[0].motivo, 'ruptura');
  assert.equal(corrected.draft.materials[1].motivo, 'mala calidad');
  assert.match(corrected.message, /Causa: mala calidad/u);
  assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
});

test('una causa por alias no elige entre dos lotes del mismo material', async () => {
  const db = fakeDb({ orderId: 117, planned: 2, initialDraft: {
    orderId: 117, conforming: 2, waste: 0, reason: null, location: 'C2',
    materials: [
      { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
        cantidad: 1, unidad: 'und', lote: 'L1', motivo: 'rotura' },
      { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
        cantidad: 1, unidad: 'und', lote: 'L2', motivo: 'rotura' },
    ],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  await assert.rejects(advanceCloseGuide({ db, userId: 117,
    rawText: 'Cambia la causa de los liners a mala calidad' }), /varios lotes/u);
  assert.equal(db.writes.length, 0);
});

test('la corrección del motivo admite el artículo y la contracción del material', async () => {
  const db = fakeDb({ orderId: 117, planned: 2, initialDraft: {
    orderId: 117, conforming: 2, waste: 0, reason: null, location: 'C2',
    materials: [{ sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
      cantidad: 2, unidad: 'und', lote: 'R5-260923-LINER', motivo: 'rotura' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const corrected = await advanceCloseGuide({ db, userId: 117,
    rawText: 'Modifica el motivo del liner a mala calidad' });
  assert.equal(corrected.draft.materials[0].motivo, 'mala calidad');
});

test('declaraciones inequívocas corrigen datos del insumo sin exigir un verbo fijo', async () => {
  for (const [phrase, field, expected] of [
    ['La causa de los liners es mala calidad', 'motivo', 'mala calidad'],
    ['El motivo del liner fue mala calidad', 'motivo', 'mala calidad'],
    ['Los liners, la causa es mala calidad', 'motivo', 'mala calidad'],
    ['El lote de los liners es L-NUEVO', 'lote', 'L-NUEVO'],
    ['La cantidad de los liners es 3 unidades', 'cantidad', 3],
    ['La ubicación de los liners es A14', 'ubicacion', 'A14'],
  ]) {
    const db = fakeDb({ orderId: 117, planned: 3, initialDraft: {
      orderId: 117, conforming: 2, waste: 1, wasteClassified: true,
      reason: 'defecto del producto terminado', location: 'C2',
      materials: [
        { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
          cantidad: 1, unidad: 'und', lote: 'ACC-260910-TPBI', motivo: 'ruptura' },
        { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
          cantidad: 2, unidad: 'und', lote: 'R5-260923-LINER', motivo: 'rotura' },
      ],
      materialsAnswered: true, materialPending: null, reviewShown: true,
    } });
    assert.equal(isCloseFollowup(phrase, { orderId: 117 }), true, phrase);
    const corrected = await advanceCloseGuide({ db, userId: 117, rawText: phrase });
    assert.equal(corrected.params, undefined, phrase);
    assert.equal(corrected.draft.materials[1][field], expected, phrase);
    assert.equal(corrected.draft.materials[0].motivo, 'ruptura', phrase);
    assert.equal(corrected.draft.reason, 'defecto del producto terminado', phrase);
  }
});

test('una causa declarada para varios lotes de liners exige distinguir la partida', async () => {
  const db = fakeDb({ orderId: 117, planned: 2, initialDraft: {
    orderId: 117, conforming: 2, waste: 0, reason: null, location: 'C2',
    materials: [
      { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
        cantidad: 1, unidad: 'und', lote: 'L1', motivo: 'rotura' },
      { sku: '00035-LNTP60', producto: 'LINER TARRO x 60',
        cantidad: 1, unidad: 'und', lote: 'L2', motivo: 'rotura' },
    ],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  await assert.rejects(advanceCloseGuide({ db, userId: 117,
    rawText: 'La causa de los liners es mala calidad' }), /varios lotes/u);
  assert.equal(db.writes.length, 0);
});

test('corrige el lote con la frase natural y su transcripción imperfecta sin cerrar la OP', async () => {
  for (const phrase of ['corrección, las 2 tapas salieron de R2-260920-TPBI',
    'correción, las 2 tapas salieron de R2-260920-TPBI']) {
    const db = fakeDb({ orderId: 100, planned: 5, initialDraft: {
      orderId: 100, conforming: 5, waste: 0, reason: null, location: 'C2',
      materials: [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
        cantidad: 2, unidad: 'und', lote: 'ACC-260910-TPBI', motivo: 'destruccion' }],
      materialsAnswered: true, materialPending: null, reviewShown: true,
    } });
    assert.equal(isCloseFollowup(phrase, { orderId: 100 }), true);
    const corrected = await advanceCloseGuide({ db, userId: 105, rawText: phrase });
    assert.equal(corrected.params, undefined);
    assert.match(corrected.message, /Lote de reposición: R2-260920-TPBI/u);
    assert.doesNotMatch(corrected.message, /ACC-260910-TPBI/u);
    assert.equal(corrected.draft.materials[0].lote, 'R2-260920-TPBI');
    assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
    const final = await advanceCloseGuide({ db, userId: 105, rawText: 'confirmo cierre OP ID 100' });
    assert.equal(final.params.materiales_repuestos[0].lote, 'R2-260920-TPBI');
  }
});

test('la IA no puede cambiar a un lote que el operario no mencionó', async () => {
  const db = fakeDb({ orderId: 100, planned: 5, initialDraft: {
    orderId: 100, conforming: 5, waste: 0, reason: null, location: 'C2',
    materials: [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      cantidad: 2, unidad: 'und', lote: 'ACC-260910-TPBI', motivo: 'destruccion' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const result = await advanceCloseGuide({ db, userId: 106,
    rawText: 'corrección: las tapas eran de otra partida',
    params: { avance_materiales: { correccion_lote: {
      producto: 'tapas', lote: 'R2-260920-TPBI', cantidad: 2,
    } } } });
  assert.equal(result.draft.materials[0].lote, 'ACC-260910-TPBI');
  assert.equal(result.params, undefined);
});

test('la IA interpreta una corrección libre del lote sin inventar otro material', async () => {
  const db = fakeDb({ orderId: 100, planned: 5, initialDraft: {
    orderId: 100, conforming: 5, waste: 0, reason: null, location: 'C2',
    materials: [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      cantidad: 2, unidad: 'und', lote: 'ACC-260910-TPBI', motivo: 'destruccion' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const corrected = await advanceCloseGuide({ db, userId: 107,
    rawText: 'Perdón, la partida correcta es R2-260920-TPBI',
    params: { avance_materiales: { correccion_lote: {
      producto: 'tapas', lote: 'R2-260920-TPBI',
    } } } });
  assert.equal(corrected.draft.materials[0].lote, 'R2-260920-TPBI');
  assert.match(corrected.message, /confirmo cierre/u);
  assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
});

test('parsea cantidades y causas expresas sin tomar el OP ID como unidades', () => {
  assert.equal(closeOrderReference('Cerramos producción OPIV 97', { id_orden: 97 }), 97);
  assert.equal(hasProductionCloseIntent('Cerramos OPIV97'), true);
  assert.throws(() => closeOrderReference('Cerrar OPIV 97 y OPIV 95', {}), /más de una OP/u);
  assert.deepEqual(closeFields('Cerramos producción OPIV 97'), {
    conforming: null, waste: null, reason: null, location: null,
  });
  assert.deepEqual(closeFields('cerramos OP ID 57 con 47 conformes, 3 mermas por daño en etiquetas, dejar en PPAL-A-1-01'), {
    conforming: 47, waste: 3, reason: 'dano en etiquetas', location: 'PPAL-A-1-01',
  });
  assert.deepEqual(closeFields('1 producto terminado conforme, 1 producto terminado no conforme por ruptura'), {
    conforming: 1, waste: 1, reason: 'ruptura', location: null,
  });
  assert.equal(confirmed('sí'), false);
  assert.equal(confirmed('confirmo cierre'), false);
  assert.equal(confirmed('confirmo cierre OP ID 97'), true);
  assert.equal(isCloseFollowup('C2', { orderId: 97 }), true);
  assert.equal(isCloseFollowup('cuánto stock queda', { orderId: 97 }), false);
});

test('OP 109 permite escoger el lote repuesto por número y revisar todo antes de cerrar', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sellado defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const base = { db, userId: 7 };
  const options = await advanceCloseGuide({ ...base, rawText: 'repuse 1 liner por ruptura' });
  assert.match(options.message, /Lotes disponibles para LINER/u);
  assert.match(options.message, /1\. Lote \*R5-260923-LINER\* \| ubicación \*A14\*/u);
  assert.match(options.message, /No necesitas escribir ni deletrear el lote/u);
  assert.match(options.message, /OP ID 109 — elige lote/u);
  assert.doesNotMatch(options.message, /Plan:|Registrado hasta ahora|Resumen para confirmar|Siguiente paso/u);
  assert.equal(options.params, undefined);
  assert.equal(isCloseFollowup('opción 1', options.draft), true);

  const review = await advanceCloseGuide({ ...base, rawText: 'opción uno' });
  assert.match(review.message, /Resumen para confirmar/u);
  assert.match(review.message, /Producto terminado no conforme: 1 und \| Causa: sellado defectuoso/u);
  assert.match(review.message, /Lote de reposición: R5-260923-LINER \| Causa: ruptura \| Ubicación: A14/u);
  assert.match(review.message, /1 conforme\(s\) \+ 1 no conforme\(s\) = 2 und frente a 2 planeadas/u);
  assert.equal(review.params, undefined);

  const confirmedClose = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.deepEqual(confirmedClose.params.materiales_repuestos, [{
    sku: '00035-LNTP60', cantidad: 1, lote: 'R5-260923-LINER',
    motivo: 'ruptura', ubicacion: 'A14',
  }]);
  assert.equal(confirmedClose.params.merma, 1);
  assert.equal(confirmedClose.params.motivo_merma, 'sellado defectuoso');
  assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
});

test('OP 109 conserva «un liner» aunque la interpretación omita la cantidad', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sello defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const result = await advanceCloseGuide({ db, userId: 52,
    rawText: 'repuse un liner por ruptura',
    params: { avance_materiales: { items: [{ producto: 'liner', cantidad: null, motivo: 'ruptura' }] } },
  });
  assert.equal(result.draft.materialPending.cantidad, 1);
  assert.equal(result.draft.materialPending.motivo, 'ruptura');
  assert.match(result.message, /Lotes disponibles para LINER/u);
  assert.equal(result.params, undefined);
});

test('OP 109 acepta cifras o palabras al completar el mismo liner sin duplicarlo', async () => {
  for (const reply of ['se repuso 1 unidad de liner', 'se repuso una unidad de liner']) {
    const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
      orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
      reason: 'sello defectuoso', location: 'C2', materials: [], materialsAnswered: false,
      materialPending: { sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und',
        cantidad: null, lote: null, motivo: 'ruptura', ubicacion: null }, reviewShown: false,
    } });
    const result = await advanceCloseGuide({ db, userId: 53, rawText: reply,
      params: { avance_materiales: { items: [{ producto: 'liner', cantidad: null }] } },
    });
    assert.equal(result.draft.materialPending.cantidad, 1);
    assert.equal(result.draft.materials.length, 0);
    assert.match(result.message, /Lotes disponibles para LINER/u);
    assert.equal(result.params, undefined);
  }
});

test('el texto explícito del operario prevalece ante un SKU distinto interpretado por IA', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sello defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const result = await advanceCloseGuide({ db, userId: 55,
    rawText: 'repuse 1 liner por ruptura',
    params: { avance_materiales: { items: [{ producto: 'tapa', cantidad: 9, motivo: 'otro' }] } },
  });
  assert.equal(result.draft.materialPending.sku, '00035-LNTP60');
  assert.equal(result.draft.materialPending.cantidad, 1);
  assert.equal(result.draft.materialPending.motivo, 'ruptura');
});

test('no añade otro SKU mientras el anterior espera cantidad o lote', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sello defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: { sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und',
      cantidad: null, lote: null, motivo: 'ruptura', ubicacion: null }, reviewShown: false,
  } });
  await assert.rejects(
    advanceCloseGuide({ db, userId: 56, rawText: 'repuse 1 tapa por defecto' }),
    /Primero completa LINER TARRO x 60/u
  );
  assert.equal(db.writes.length, 0);
});

test('varios SKU sin lote quedan en cola y se muestran lotes de cada uno antes del cierre', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sello defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const base = { db, userId: 54 };
  const first = await advanceCloseGuide({ ...base,
    rawText: 'repuse un liner por ruptura y una tapa por defecto' });
  assert.equal(first.draft.materialPending.sku, '00035-LNTP60');
  assert.equal(first.draft.materialQueue.length, 1);
  assert.equal(first.draft.materialQueue[0].sku, '00001-TPBI');
  assert.match(first.message, /Lotes disponibles para LINER/u);
  assert.doesNotMatch(first.message, /TAPA TARRO CUADRADO BLANCO|Registrado hasta ahora/u);
  const second = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(second.draft.materials.length, 1);
  assert.equal(second.draft.materialPending.sku, '00001-TPBI');
  assert.match(second.message, /Lotes disponibles para TAPA/u);
  const review = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(review.draft.materials.length, 2);
  assert.match(review.message, /Resumen para confirmar/u);
  assert.match(review.message, /00035-LNTP60/u);
  assert.match(review.message, /00001-TPBI/u);
  const done = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.equal(done.params.materiales_repuestos.length, 2);
  assert.equal(done.params.materiales_repuestos[0].motivo, 'ruptura');
  assert.equal(done.params.materiales_repuestos[1].motivo, 'defecto');
});

test('después del primer resumen se puede añadir otro SKU antes de confirmar', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sello defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const base = { db, userId: 57 };
  await advanceCloseGuide({ ...base, rawText: 'repuse un liner por ruptura' });
  const firstReview = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.match(firstReview.message, /Si repusiste otro SKU/u);
  const secondOptions = await advanceCloseGuide({ ...base, rawText: 'repuse una tapa por defecto' });
  assert.match(secondOptions.message, /Lotes disponibles para TAPA/u);
  assert.equal(secondOptions.draft.materials.length, 1);
  const finalReview = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(finalReview.draft.materials.length, 2);
  assert.match(finalReview.message, /Resumen para confirmar/u);
});

test('«cambio de etiquetas» identifica un insumo de la OP y pregunta lo que falta', async () => {
  const db = fakeDb({ orderId: 110, planned: 8, initialDraft: {
    orderId: 110, conforming: 7, waste: 1, wasteClassified: true,
    reason: 'defecto', location: 'C2', materials: [], materialsAnswered: true,
    materialPending: null, reviewShown: true,
  } });
  const started = await advanceCloseGuide({ db, userId: 7, rawText: 'cambio de etiquetas' });
  assert.equal(started.draft.materialPending?.sku, '00017-ETASH60');
  assert.equal(started.draft.materialPending?.cantidad, null);
  assert.match(started.message, /¿Cuánto ETIQUETA ASHWAGANDHA repusiste\?/u);
  assert.equal(isCloseFollowup('cambio de etiquetas', started.draft), true);
  assert.equal(started.draft.reason, 'defecto');
  assert.equal(started.draft.materialChoice == null, true);
});

test('«cambié dos etiquetas» toma la cantidad sin inventar lote ni alterar otra reposición', async () => {
  const db = fakeDb({ orderId: 110, planned: 8, initialDraft: {
    orderId: 110, conforming: 7, waste: 1, wasteClassified: true,
    reason: 'defecto', location: 'C2', materials: [{ sku: '00001-TPBI',
      producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und', cantidad: 1,
      lote: 'ACC-260910-TPBI', motivo: 'ruptura', ubicacion: 'A8' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'cambié dos etiquetas por mala impresión' });
  assert.equal(result.draft.materialPending?.sku, '00017-ETASH60');
  assert.equal(result.draft.materialPending?.cantidad, 2);
  assert.equal(result.draft.materialPending?.motivo, 'mala impresion');
  assert.equal(result.draft.materials[0].cantidad, 1);
  assert.match(result.message, /elige lote/u);
});

test('«cambio de etiquetas» no duplica una reposición ya registrada', async () => {
  const db = fakeDb({ orderId: 110, planned: 8, initialDraft: {
    orderId: 110, conforming: 7, waste: 1, wasteClassified: true,
    reason: 'defecto', location: 'C2', materials: [{ sku: '00017-ETASH60',
      producto: 'ETIQUETA ASHWAGANDHA', unidad: 'und', cantidad: 2,
      lote: 'AA-260929-01-ETASH', motivo: 'impresión', ubicacion: 'A1' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  await assert.rejects(() => advanceCloseGuide({ db, userId: 7,
    rawText: 'cambio de etiquetas' }), /¿Quieres corregirla o agregar otra reposición\?/u);
  assert.equal(db.writes.length, 0);
});

test('OP 110 acepta una causa breve del insumo sin cambiar la merma del producto terminado', async () => {
  const db = fakeDb({ orderId: 110, planned: 8 });
  const base = { db, userId: 58 };
  await advanceCloseGuide({ ...base, rawText: 'cerramos op id 110' });
  const quantities = await advanceCloseGuide({ ...base,
    rawText: '7 conformes, 1 no conforme, ubicación C2' });
  assert.equal(quantities.draft.waste, 1);
  const ptCause = await advanceCloseGuide({ ...base,
    rawText: 'Motivo de la merma Tapa defectuosa' });
  assert.equal(ptCause.draft.reason, 'tapa defectuosa');
  const lid = await advanceCloseGuide({ ...base, rawText: 'Repuse una tapa' });
  assert.match(lid.message, /elige lote/u);
  const selected = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(selected.draft.materialPending?.sku, '00001-TPBI');
  assert.ok(selected.draft.materialPending?.lote);
  const direct = await advanceCloseGuide({ ...base, rawText: 'rupturaa' });
  assert.equal(direct.draft.reason, 'tapa defectuosa');
  assert.equal(direct.draft.materialPending, null, JSON.stringify(direct.draft));
  assert.equal(direct.draft.materials[0].motivo, 'ruptura');
  assert.match(direct.message, /Resumen para confirmar/u);
  const label = await advanceCloseGuide({ ...base,
    rawText: 'repuse 2 etiquetas y la causa fue mala impresión' });
  assert.match(label.message, /elige lote/u);
  assert.equal(label.draft.materialPending?.motivo, 'mala impresión', JSON.stringify(label.draft));
  const review = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.equal(review.draft.reason, 'tapa defectuosa');
  assert.equal(review.draft.materials.length, 2, JSON.stringify(review.draft));
  assert.equal(review.draft.materials[0].motivo, 'ruptura');
  assert.equal(review.draft.materials[1].motivo, 'mala impresión');
  assert.match(review.message, /Producto terminado no conforme: 1 und \| Causa: tapa defectuosa/u);
  const done = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 110' });
  assert.equal(done.params.motivo_merma, 'tapa defectuosa');
  assert.equal(done.params.materiales_repuestos.length, 2);
  assert.ok(db.writes.every(sql => sql.includes('produccion_cierre_borradores')));
});

test('la frase completa de causa de reposición se limpia y no sobrescribe la causa del PT', async () => {
  const db = fakeDb({ orderId: 110, planned: 8, initialDraft: {
    orderId: 110, conforming: 7, waste: 1, wasteClassified: true,
    reason: 'tapa defectuosa', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 1, lote: 'ACC-260910-TPBI', motivo: null,
      ubicacion: 'A8' }, reviewShown: false,
  } });
  const result = await advanceCloseGuide({ db, userId: 59,
    rawText: 'a causa de la reposición fue ruptura' });
  assert.equal(result.draft.reason, 'tapa defectuosa');
  assert.equal(result.draft.materials[0].motivo, 'ruptura');
  assert.match(result.message, /Resumen para confirmar/u);
});

test('la causa de merma del PT se puede corregir sin alterar dos materiales ya revisados', async () => {
  const db = fakeDb({ orderId: 110, planned: 8, initialDraft: {
    orderId: 110, conforming: 7, waste: 1, wasteClassified: true,
    reason: 'de la reposición fue ruptura', location: 'C2', materialsAnswered: true,
    materials: [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 1, lote: 'ACC-260910-TPBI', motivo: 'de la reposición fue ruptura', ubicacion: 'A8' },
    { sku: '00017-ETASH60', producto: 'ETIQUETA ASHWAGANDHA',
      unidad: 'und', cantidad: 2, lote: 'AA-260929-01-ETASH', motivo: 'fue mala impresión', ubicacion: 'A1' }],
    materialPending: null, reviewShown: true,
  } });
  const base = { db, userId: 60 };
  const correctedPt = await advanceCloseGuide({ ...base,
    rawText: 'corrección: motivo de la merma es tapa defectuosa' });
  assert.equal(correctedPt.draft.reason, 'tapa defectuosa');
  assert.equal(correctedPt.draft.materials.length, 2);
  assert.equal(correctedPt.draft.materials[0].motivo, 'de la reposición fue ruptura');
  const correctedLid = await advanceCloseGuide({ ...base,
    rawText: 'corrige causa de tapa a ruptura' });
  assert.equal(correctedLid.draft.reason, 'tapa defectuosa');
  assert.equal(correctedLid.draft.materials[0].motivo, 'ruptura');
  assert.equal(correctedLid.draft.materials[1].motivo, 'fue mala impresión');
  const corrected = await advanceCloseGuide({ ...base,
    rawText: 'corrige causa de etiqueta a mala impresión' });
  assert.equal(corrected.draft.reason, 'tapa defectuosa');
  assert.equal(corrected.draft.materials.length, 2);
  assert.equal(corrected.draft.materials[0].motivo, 'ruptura');
  assert.equal(corrected.draft.materials[1].motivo, 'mala impresión');
  assert.match(corrected.message, /Producto terminado no conforme: 1 und \| Causa: tapa defectuosa/u);
  assert.equal(corrected.params, undefined);
});

test('corrige causa y cantidad del no conforme sin mencionar merma ni tocar materiales', async () => {
  const originalMaterials = [
    { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 1, lote: 'ACC-260910-TPBI', motivo: 'ruptura', ubicacion: 'A8' },
    { sku: '00017-ETASH60', producto: 'ETIQUETA ASHWAGANDHA',
      unidad: 'und', cantidad: 2, lote: 'AA-260929-01-ETASH', motivo: 'mala impresión', ubicacion: 'A1' },
  ];
  const db = fakeDb({ orderId: 116, planned: 8, initialDraft: {
    orderId: 116, conforming: 6, waste: 1, wasteClassified: true,
    reason: 'fue mal de calidad van para la', location: 'C2',
    materials: originalMaterials, materialsAnswered: true,
    materialPending: null, reviewShown: true,
  } });
  const base = { db, userId: 116 };
  for (const [utterance, expected] of [
    ['Corrección, la causa del producto no conforme fue mala calidad', 'mala calidad'],
    ['La causa del no conforme es sello defectuoso', 'sello defectuoso'],
    ['El motivo de las unidades no conformes era mal sellado', 'mal sellado'],
    ['Cambia la causa del producto terminado no conforme a rotura', 'rotura'],
  ]) {
    const result = await advanceCloseGuide({ ...base, rawText: utterance });
    assert.equal(result.draft.reason, expected, utterance);
    assert.deepEqual(result.draft.materials.map(item => [item.sku, item.lote, item.motivo]),
      originalMaterials.map(item => [item.sku, item.lote, item.motivo]));
    assert.match(result.message, /Producto terminado no conforme: 1 und/u);
    assert.match(result.message, /la causa del producto no conforme es \[nuevo motivo\]/u);
  }
  const quantityCorrection = await advanceCloseGuide({ ...base,
    rawText: 'El no conforme fue 2' });
  assert.equal(quantityCorrection.draft.waste, 2);
  assert.equal(quantityCorrection.draft.reason, 'rotura');
  assert.equal(quantityCorrection.params, undefined);
});

test('la causa explícita del no conforme no se aplica al insumo en curso', async () => {
  const db = fakeDb({ orderId: 116, planned: 2, initialDraft: {
    orderId: 116, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'causa anterior', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 1, lote: 'ACC-260910-TPBI', motivo: null,
      ubicacion: 'A8' }, reviewShown: false,
  } });
  const result = await advanceCloseGuide({ db, userId: 117,
    rawText: 'La causa de los no conformes fue mala calidad' });
  assert.equal(result.draft.reason, 'mala calidad');
  assert.equal(result.draft.materialPending.motivo, null);
  assert.equal(result.draft.materials.length, 0);
  assert.match(result.message, /causa concreta de reponer TAPA/u);
});

test('un lote elegido se revalida y no permite confirmar si desapareció el saldo', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 1, waste: 1, wasteClassified: true,
    reason: 'sellado defectuoso', location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const base = { db, userId: 7 };
  await advanceCloseGuide({ ...base, rawText: 'repuse 1 liner por ruptura' });
  db.setFreeStock(0);
  const stale = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.match(stale.message, /opción ya no está disponible/u);
  assert.equal(stale.params, undefined);
  const attempted = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.equal(attempted.params, undefined);
});

test('si el saldo cambia después de escoger lote, la confirmación vuelve al borrador', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, initialDraft: {
    orderId: 109, conforming: 2, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const base = { db, userId: 7 };
  await advanceCloseGuide({ ...base, rawText: 'repuse 1 liner por ruptura' });
  const reviewed = await advanceCloseGuide({ ...base, rawText: 'opción 1' });
  assert.match(reviewed.message, /Resumen para confirmar/u);
  db.setFreeStock(0);
  const blocked = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.equal(blocked.params, undefined);
  assert.match(blocked.message, /Saldo insuficiente/u);
  assert.match(blocked.message, /elige lote/u);
});

test('el resumen permite volver a escoger el lote sin dictar el nuevo código', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, replacementOptions: [
    { lote: 'L-UNO', ubicacion: 'A14', disponible: 4, vence: '2027-09-30' },
    { lote: 'L-DOS', ubicacion: 'A14', disponible: 5, vence: '2028-06-30' },
  ], initialDraft: {
    orderId: 109, conforming: 2, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [{ sku: '00035-LNTP60',
      producto: 'LINER TARRO x 60', unidad: 'und', cantidad: 1,
      lote: 'L-UNO', motivo: 'ruptura', ubicacion: 'A14' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const base = { db, userId: 7 };
  const options = await advanceCloseGuide({ ...base, rawText: 'quiero cambiar el lote' });
  assert.match(options.message, /1\. Lote \*L-UNO\*/u);
  assert.match(options.message, /2\. Lote \*L-DOS\*/u);
  assert.equal(options.params, undefined);
  const review = await advanceCloseGuide({ ...base, rawText: 'opción 2' });
  assert.match(review.message, /Lote de reposición: L-DOS/u);
  assert.equal(review.params, undefined);
  const done = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.equal(done.params.materiales_repuestos[0].lote, 'L-DOS');
});

test('cambiar lote ofrece otras ubicaciones cuando ambas cubren la reposición', async () => {
  const db = fakeDb({ orderId: 113, planned: 20,
    stockAvailable: 60, stockLocations: { 'LOTE-B11': 'B11', 'LOTE-C5': 'C5' },
    replacementOptions: [
      { lote: 'LOTE-B11', ubicacion: 'B11', disponible: 60 },
      { lote: 'LOTE-C5', ubicacion: 'C5', disponible: 20 },
    ], initialDraft: { orderId: 113, conforming: 19, waste: 1,
      wasteClassified: true, reason: 'defecto', location: 'C7',
      materials: [{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
        unidad: 'und', cantidad: 2, lote: 'LOTE-B11', motivo: 'ruptura', ubicacion: 'B11' }],
      materialsAnswered: true, materialPending: null, reviewShown: true } });
  const base = { db, userId: 7 };
  const options = await advanceCloseGuide({ ...base, rawText: 'cambia lote de partida 1' });
  assert.match(options.message, /Lote \*LOTE-B11\* \| ubicación \*B11\*/u);
  assert.match(options.message, /Lote \*LOTE-C5\* \| ubicación \*C5\*/u);
  assert.equal(options.draft.location, 'C7');
  const chosen = await advanceCloseGuide({ ...base, rawText: 'opción 2' });
  assert.equal(chosen.draft.materials[0].lote, 'LOTE-C5');
  assert.equal(chosen.draft.materials[0].ubicacion, 'C5');
  assert.equal(chosen.draft.location, 'C7');

  const filtered = await advanceCloseGuide({ ...base,
    rawText: 'cambia lote de partida 1 en B11' });
  assert.match(filtered.message, /Lote \*LOTE-B11\*/u);
  assert.doesNotMatch(filtered.message, /Lote \*LOTE-C5\*/u);
  assert.equal(filtered.draft.location, 'C7');
});

test('OP 115 acepta cambiar el lote de etiquetas por nombre o SKU sin pedir partida', async () => {
  const materials = [
    { sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und',
      cantidad: 1, lote: 'R5-260923-LINER', motivo: 'ruptura', ubicacion: 'A14' },
    { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
      cantidad: 1, lote: 'ACC-260910-TPBI', motivo: 'mal olor', ubicacion: 'A8' },
    { sku: '00017-ETASH60', producto: 'ETIQUETA ASHWAGANDHA', unidad: 'und',
      cantidad: 1, lote: 'AA-260929-01-ETASH', motivo: 'mala impresión', ubicacion: 'A1' },
  ];
  for (const phrase of ['Cambio de lote en etiquetas',
    'el lote de las etiquetas es otro', 'cambia lote de 00017-ETASH60']) {
    const db = fakeDb({ orderId: 115, planned: 5,
      replacementOptions: [
        { lote: 'AA-260929-01-ETASH', ubicacion: 'A1', disponible: 10 },
        { lote: 'AA-260930-14-ETASH', ubicacion: 'B1', disponible: 10 },
      ], stockLocations: { 'AA-260930-14-ETASH': 'B1' },
      initialDraft: { orderId: 115, conforming: 4, waste: 1, wasteClassified: true,
        reason: 'daño', location: 'C2', materials: structuredClone(materials),
        materialsAnswered: true, materialPending: null, reviewShown: true } });
    const base = { db, userId: 7 };
    assert.equal(isCloseFollowup(phrase, { orderId: 115, materials }), true, phrase);
    const options = await advanceCloseGuide({ ...base, rawText: phrase });
    assert.equal(options.draft.materialChoice.target, 'existing', phrase);
    assert.equal(options.draft.materialChoice.index, 2, phrase);
    assert.match(options.message, /elige lote/u);
    assert.match(options.message, /AA-260930-14-ETASH/u);
    assert.equal(options.draft.materials[2].lote, 'AA-260929-01-ETASH', phrase);
    assert.equal(options.draft.location, 'C2', phrase);
    assert.equal(options.params, undefined, phrase);
    const chosen = await advanceCloseGuide({ ...base, rawText: 'opción 2' });
    assert.equal(chosen.draft.materials[2].lote, 'AA-260930-14-ETASH', phrase);
    assert.equal(chosen.draft.materials[2].ubicacion, 'B1', phrase);
    assert.equal(chosen.draft.materials[0].lote, 'R5-260923-LINER', phrase);
    assert.equal(chosen.draft.materials[1].lote, 'ACC-260910-TPBI', phrase);
    assert.match(chosen.message, /Insumo que aparece una sola vez/u);
    const materialsBeforeRepeat = structuredClone(chosen.draft.materials);
    assert.equal(isCloseFollowup('opción 2', chosen.draft), true, phrase);
    const repeated = await advanceCloseGuide({ ...base, rawText: 'opción 2' });
    assert.match(repeated.message, /Resumen para confirmar/u);
    assert.deepEqual(repeated.draft.materials, materialsBeforeRepeat);
    assert.equal(repeated.params, undefined);
  }
});

test('el cierre entiende peticiones naturales de cambiar el lote de un material único', async () => {
  const materials = [
    { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
      cantidad: 2, lote: 'ACC-260910-TPBI', motivo: 'averiadas', ubicacion: 'A8' },
    { sku: '00035-LNTP60', producto: 'LINER TARRO x 60', unidad: 'und',
      cantidad: 2, lote: 'R5-260923-LINER', motivo: 'estado rotos', ubicacion: 'A14' },
  ];
  for (const phrase of ['Cambiemos el lote de las tapas', 'Cambiamos el lote de las tapas',
    'Podemos cambiar el lote de las tapas', 'Modifiquemos el lote de las tapas',
    'El lote de las tapas es otro']) {
    const db = fakeDb({ orderId: 116, planned: 6, initialDraft: {
      orderId: 116, conforming: 5, waste: 1, wasteClassified: true,
      reason: 'mala calidad', location: 'C2', materials: structuredClone(materials),
      materialsAnswered: true, materialPending: null, reviewShown: true,
    } });
    assert.equal(isCloseFollowup(phrase, { orderId: 116, materials }), true, phrase);
    const result = await advanceCloseGuide({ db, userId: 7, rawText: phrase });
    assert.equal(result.draft.materialChoice?.target, 'existing', phrase);
    assert.equal(result.draft.materialChoice?.index, 0, phrase);
    assert.match(result.message, /elige lote/u, phrase);
    assert.equal(result.draft.materials[0].lote, 'ACC-260910-TPBI', phrase);
    assert.equal(result.draft.materials[1].lote, 'R5-260923-LINER', phrase);
  }
});

test('cambiar lote por producto exige partida solo cuando ese producto se repuso varias veces', async () => {
  const db = fakeDb({ orderId: 115, planned: 5, initialDraft: {
    orderId: 115, conforming: 4, waste: 1, wasteClassified: true,
    reason: 'daño', location: 'C2', materials: [
      { sku: '00017-ETASH60', producto: 'ETIQUETA ASHWAGANDHA', unidad: 'und',
        cantidad: 1, lote: 'AA-260929-01-ETASH', motivo: 'mala impresión', ubicacion: 'A1' },
      { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
        cantidad: 1, lote: 'ACC-260910-TPBI', motivo: 'ruptura', ubicacion: 'A8' },
      { sku: '00017-ETASH60', producto: 'ETIQUETA ASHWAGANDHA', unidad: 'und',
        cantidad: 1, lote: 'AA-260930-14-ETASH', motivo: 'mala impresión', ubicacion: 'A1' },
    ], materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const base = { db, userId: 7 };
  await assert.rejects(() => advanceCloseGuide({ ...base,
    rawText: 'Cambio de lote en etiquetas' }), /Hay 2 partidas de ETIQUETA ASHWAGANDHA/u);
  await assert.rejects(() => advanceCloseGuide({ ...base,
    rawText: 'Cambiemos el lote de las etiquetas' }), /Hay 2 partidas de ETIQUETA ASHWAGANDHA/u);
  const selected = await advanceCloseGuide({ ...base,
    rawText: 'cambia lote de partida 3' });
  assert.equal(selected.draft.materialChoice.index, 2);
  assert.equal(selected.draft.materials[0].lote, 'AA-260929-01-ETASH');
  assert.equal(selected.params, undefined);
});

test('las opciones de reposición se limitan a la ubicación declarada y permiten paginar', async () => {
  const replacementOptions = Array.from({ length: 9 }, (_, index) => ({
    lote: `L-${index + 1}`, ubicacion: 'A14', disponible: 5,
    vence: `2028-01-${String(index + 1).padStart(2, '0')}`,
  }));
  replacementOptions.push({ lote: 'L-OTRA', ubicacion: 'B14', disponible: 5, vence: '2028-01-15' });
  const db = fakeDb({ orderId: 109, planned: 2, replacementOptions,
    initialDraft: { orderId: 109, conforming: 2, waste: 0, wasteClassified: true,
      reason: null, location: 'C2', materials: [], materialsAnswered: false,
      materialPending: null, reviewShown: false } });
  const base = { db, userId: 7 };
  const first = await advanceCloseGuide({ ...base,
    rawText: 'repuse 1 liner ubicación A14 por ruptura' });
  assert.match(first.message, /1\. Lote \*L-1\*/u);
  assert.doesNotMatch(first.message, /L-OTRA/u);
  assert.match(first.message, /más opciones/u);
  const more = await advanceCloseGuide({ ...base, rawText: 'más opciones' });
  assert.match(more.message, /9\. Lote \*L-9\*/u);
  const review = await advanceCloseGuide({ ...base, rawText: 'opción 9' });
  assert.match(review.message, /Lote de reposición: L-9/u);
});

test('una corrección sin lotes aptos bloquea el cierre hasta conservar expresamente el anterior', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, replacementOptions: [], initialDraft: {
    orderId: 109, conforming: 2, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [{ sku: '00035-LNTP60',
      producto: 'LINER TARRO x 60', unidad: 'und', cantidad: 1,
      lote: 'R5-260923-LINER', motivo: 'ruptura', ubicacion: 'A14' }],
    materialsAnswered: true, materialPending: null, reviewShown: true,
  } });
  const base = { db, userId: 7 };
  const blocked = await advanceCloseGuide({ ...base, rawText: 'quiero cambiar el lote' });
  assert.match(blocked.message, /No hay lotes/u);
  const premature = await advanceCloseGuide({ ...base, rawText: 'confirmo cierre OP ID 109' });
  assert.equal(premature.params, undefined);
  assert.match(premature.message, /No hay lotes/u);
  const retained = await advanceCloseGuide({ ...base, rawText: 'conservar lote anterior' });
  assert.match(retained.message, /Resumen para confirmar/u);
  assert.equal(retained.params, undefined);
});

test('si ningún lote cubre la cantidad, el operario puede corregirla y volver a ver opciones', async () => {
  const db = fakeDb({ orderId: 109, planned: 2, replacementOptions: [
    { lote: 'L-DOS', ubicacion: 'A14', disponible: 2, vence: '2028-06-30' },
  ], initialDraft: {
    orderId: 109, conforming: 2, waste: 0, wasteClassified: true,
    reason: null, location: 'C2', materials: [], materialsAnswered: false,
    materialPending: null, reviewShown: false,
  } });
  const base = { db, userId: 7 };
  const unavailable = await advanceCloseGuide({ ...base, rawText: 'repuse 3 liner por ruptura' });
  assert.match(unavailable.message, /No hay lotes/u);
  const corrected = await advanceCloseGuide({ ...base, rawText: 'corrige cantidad a 1' });
  assert.match(corrected.message, /1\. Lote \*L-DOS\*/u);
  assert.equal(corrected.draft.materialPending.cantidad, 1);
});

function gomasDraft(materials) {
  return { orderId: 113, conforming: 19, waste: 1, wasteClassified: true,
    reason: 'defecto', location: 'C2', materials, materialsAnswered: true,
    materialPending: null, materialChoice: null, reviewShown: true };
}

function gomasLine(quantity, lot = 'GOMEZ-L24', location = 'A8') {
  return { sku: '00050-MPRO', producto: 'GOMAS PROBIOTICOS', unidad: 'g',
    cantidad: quantity, lote: lot, motivo: 'derrame', ubicacion: location };
}

test('resumen parcial identifica partidas y explica cómo corregir un insumo único', () => {
  const draft = { ...gomasDraft([gomasLine(120)]), materialsAnswered: false };
  const message = guideSummary({ id: 113, producto: 'GOMAS PROBIOTICOS', sku: '00050-MPRO',
    cantidad_planeada: 20 }, draft, 'C2');
  assert.match(message, /Registrado hasta ahora/u);
  assert.match(message, /Partida 1 — Insumo repuesto: 120 g de GOMAS PROBIOTICOS/u);
  assert.match(message, /Si necesitas corregir algo registrado/u);
  assert.match(message, /cambio de lote en gomas/u);
  assert.match(message, /la cantidad de gomas es 100 g/u);
  assert.match(message, /la causa de gomas es \[nuevo motivo\]/u);
  assert.match(message, /la ubicación de gomas es \[nueva ubicación\]/u);
  assert.match(message, /No necesitas decir «corrección» ni el número de partida/u);
  assert.doesNotMatch(message, /conformes a 18/u);
});

test('resumen final distingue partidas repetidas y conserva confirmación exacta', () => {
  const draft = gomasDraft([gomasLine(120), gomasLine(80, 'LOTE-2')]);
  const message = guideSummary({ id: 113, producto: 'GOMAS PROBIOTICOS', sku: '00050-MPRO',
    cantidad_planeada: 20 }, draft, 'C2');
  assert.match(message, /Resumen para confirmar/u);
  assert.match(message, /Partida 1 — GOMAS PROBIOTICOS/u);
  assert.match(message, /Partida 2 — GOMAS PROBIOTICOS/u);
  assert.match(message, /partida 1.*cantidad 100 g/u);
  assert.match(message, /mismo insumo figura en varias partidas/u);
  assert.doesNotMatch(message, /basta nombrarlo/u);
  assert.match(message, /confirmo cierre OP ID 113/u);
});

test('OP 113 corrige 120 a 100 g en la partida existente sin pedir de nuevo el lote', async () => {
  for (const phrase of ['Corrección partida 1, la reposición fue de 100 gramos.',
    'Corrección partida 1, 100 gramos', 'corrijo partida 1 a 100 g',
    'la reposición de gomas fue de 100 gramos', 'corrige cantidad de gomas a 100 gramos']) {
    const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
      initialDraft: gomasDraft([gomasLine(120)]) });
    const result = await advanceCloseGuide({ db, userId: 7, rawText: phrase });
    assert.equal(result.draft.materials[0].cantidad, 100, phrase);
    assert.equal(result.draft.materials.length, 1, phrase);
    assert.equal(result.draft.materialPending, null, phrase);
    assert.equal(result.draft.materialChoice, null, phrase);
    assert.match(result.message, /GOMAS PROBIOTICOS.*100 g/u);
    assert.doesNotMatch(result.message, /elige lote/u);
  }
});

test('una unidad singular también corrige cantidad de un insumo por partida', async () => {
  const db = fakeDb({ orderId: 113, planned: 20,
    initialDraft: gomasDraft([{ sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO',
      unidad: 'und', cantidad: 2, lote: 'ACC-260910-TPBI', motivo: 'ruptura', ubicacion: 'A8' }]) });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección partida 1, 1 unidad' });
  assert.equal(result.draft.materials[0].cantidad, 1);
  assert.equal(result.draft.materials[0].lote, 'ACC-260910-TPBI');
});

test('OP 113 acepta corrección directa de partida 3 y no inventa cantidad si falta', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
    stockAvailable: 200, initialDraft: gomasDraft([
      { sku: '00001-TPBI', producto: 'TAPA TARRO CUADRADO BLANCO', unidad: 'und',
        cantidad: 2, lote: 'ACC-260910-TPBI', motivo: 'ruptura', ubicacion: 'A8' },
      { sku: '00017-ETASH60', producto: 'ETIQUETA ASHWAGANDHA', unidad: 'und',
        cantidad: 3, lote: 'AA-260929-01-ETASH', motivo: 'defecto', ubicacion: 'A1' },
      gomasLine(120),
    ]) });
  const incomplete = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección partida 3' });
  assert.equal(incomplete.draft.materials[2].cantidad, 120);
  await assert.rejects(() => advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección partida 3, 100 unidades' }), /se registra en g/u);
  const changed = await advanceCloseGuide({ db, userId: 7,
    rawText: 'Corrección partida 3, 100 gramos' });
  assert.equal(changed.draft.materials[2].cantidad, 100);
  assert.equal(changed.draft.materials[2].lote, 'GOMEZ-L24');
  assert.equal(changed.draft.materials.length, 3);
  assert.equal(changed.draft.materialChoice, null);
  assert.match(changed.message, /GOMAS PROBIOTICOS.*100 g/u);
});

test('una opción de lote duplicada sale del bucle y permite corregir el total', async () => {
  const draft = gomasDraft([gomasLine(120)]);
  draft.materialPending = { ...gomasLine(100), lote: null, motivo: null, ubicacion: null };
  draft.materialsAnswered = false;
  draft.materialChoice = { target: 'pending', index: null, sku: '00050-MPRO',
    producto: 'GOMAS PROBIOTICOS', cantidad: 100, unidad: 'g', page: 0,
    options: [{ lote: 'GOMEZ-L24', ubicacion: 'A8', disponible: 200 }] };
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true, stockAvailable: 200,
    replacementOptions: draft.materialChoice.options, initialDraft: draft });
  const choice = await advanceCloseGuide({ db, userId: 7, rawText: 'opción 1' });
  assert.equal(choice.draft.materialPending, null);
  assert.equal(choice.draft.materialChoice, null);
  assert.equal(choice.draft.materials[0].cantidad, 120);
  assert.match(choice.message, /No agregué una segunda reposición/u);
  assert.doesNotMatch(choice.message, /elige lote/u);
  const correction = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección: partida 1, cantidad 100 gramos' });
  assert.equal(correction.draft.materials[0].cantidad, 100);
  assert.equal(correction.draft.materials.length, 1);
});

test('con varias partidas del mismo SKU exige número y conserva lote y ubicación', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true, stockAvailable: 200,
    stockLocations: { 'LOTE-2': 'A14' }, initialDraft: gomasDraft([
      gomasLine(120), gomasLine(80, 'LOTE-2', 'A14'),
    ]) });
  await assert.rejects(() => advanceCloseGuide({ db, userId: 7,
    rawText: 'la reposición de gomas fue de 100 gramos' }), /Hay 2 partidas/u);
  const corrected = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección: partida 2, cantidad 100 gramos' });
  assert.deepEqual(corrected.draft.materials.map(line => [line.cantidad, line.lote, line.ubicacion]),
    [[120, 'GOMEZ-L24', 'A8'], [100, 'LOTE-2', 'A14']]);
});

test('corrige causa y ubicación de una partida específica sin afectar la otra', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
    stockAvailable: 200, stockLocations: { 'LOTE-2': 'A14' },
    initialDraft: gomasDraft([gomasLine(120), gomasLine(80, 'LOTE-2', 'A14')]) });
  const cause = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección: partida 2, causa contaminación' });
  assert.equal(cause.draft.materials[1].motivo, 'contaminacion');
  assert.equal(cause.draft.materials[0].motivo, 'derrame');
  const location = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección: partida 2, ubicación es A14' });
  assert.equal(location.draft.materials[1].ubicacion, 'A14');
  assert.equal(location.draft.materials[0].ubicacion, 'A8');
  assert.equal(location.draft.materials.length, 2);
});

test('una partida repuesta puede cambiar de ubicación con lenguaje natural sin mover el terminado', async () => {
  for (const phrase of ['partida 1 va para la A14',
    'corrección: partida 1 queda en la A14']) {
    const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
      stockAvailable: 200, stockLocations: { 'LOTE-OLD': 'A8', 'LOTE-NEW': 'A14' },
      replacementOptions: [
        { lote: 'LOTE-OLD', ubicacion: 'A8', disponible: 200 },
        { lote: 'LOTE-NEW', ubicacion: 'A14', disponible: 200 },
      ], initialDraft: gomasDraft([gomasLine(120, 'LOTE-OLD', 'A8')]) });
    const changed = await advanceCloseGuide({ db, userId: 7, rawText: phrase });
    assert.equal(changed.draft.materials[0].ubicacion, 'A14', phrase);
    assert.equal(changed.draft.location, 'C2', phrase);
    assert.equal(changed.draft.materials[0].lote, null, phrase);
    assert.deepEqual(changed.draft.materialChoice.options.map(row => row.lote), ['LOTE-NEW'], phrase);
  }
});

test('un destino sin objeto claro pide distinguir terminado y material', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
    initialDraft: gomasDraft([gomasLine(100)]) });
  const ambiguous = await advanceCloseGuide({ db, userId: 7, rawText: 'va para la C3' });
  assert.match(ambiguous.message, /¿Qué ubicación corriges\?/u);
  assert.equal(ambiguous.draft.location, 'C2');
  assert.equal(ambiguous.draft.materials[0].ubicacion, 'A8');
  const finished = await advanceCloseGuide({ db, userId: 7,
    rawText: 'el conforme va para la C3' });
  assert.equal(finished.draft.location, 'C3');
  assert.equal(finished.draft.materials[0].ubicacion, 'A8');
  assert.equal(isCloseFollowup('va para la C3', finished.draft), true);
});

test('con varios lotes, cambiar lote de partida 2 abre opciones sin tratar «de» como lote', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
    stockAvailable: 200, stockLocations: { 'LOTE-2': 'A14' },
    replacementOptions: [{ lote: 'LOTE-3', ubicacion: 'A14', disponible: 200 }],
    initialDraft: gomasDraft([gomasLine(120), gomasLine(80, 'LOTE-2', 'A14')]) });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'cambia lote de partida 2' });
  assert.equal(result.draft.materialChoice.target, 'existing');
  assert.equal(result.draft.materialChoice.index, 1);
  assert.equal(result.draft.materials[1].lote, 'LOTE-2');
  assert.match(result.message, /elige lote/u);
});

test('al corregir ubicación de un insumo solo ofrece lotes de la ubicación nueva', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
    stockAvailable: 200, stockLocations: { 'LOTE-OLD': 'A8', 'LOTE-NEW': 'A14' },
    replacementOptions: [
      { lote: 'LOTE-OLD', ubicacion: 'A8', disponible: 200 },
      { lote: 'LOTE-NEW', ubicacion: 'A14', disponible: 200 },
    ], initialDraft: gomasDraft([gomasLine(120, 'LOTE-OLD', 'A8')]) });
  const changed = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección: partida 1, ubicación A14' });
  assert.equal(changed.draft.materials[0].ubicacion, 'A14');
  assert.equal(changed.draft.materials[0].lote, null);
  assert.deepEqual(changed.draft.materialChoice.options.map(row => row.lote), ['LOTE-NEW']);
});

test('corrige conformes, no conformes y ubicación sin tocar las reposiciones', async () => {
  const db = fakeDb({ orderId: 113, planned: 20, withGomas: true,
    initialDraft: gomasDraft([gomasLine(100)]) });
  const result = await advanceCloseGuide({ db, userId: 7,
    rawText: 'corrección: conformes a 18, no conformes a 2, ubicación del conforme a C3' });
  assert.equal(result.draft.conforming, 18);
  assert.equal(result.draft.waste, 2);
  assert.equal(result.draft.location, 'C3');
  assert.equal(result.draft.materials[0].cantidad, 100);
  assert.equal(result.draft.reviewShown, true);
});
