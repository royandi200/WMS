const test = require('node:test');
const assert = require('node:assert/strict');
const { guideSummary } = require('../api/_lib/production-close-guide');

const order = { id: 122, producto: 'PROBIOTICOS 120', sku: '00201-PTPBS120', cantidad_planeada: 1 };
const pending = { producto: 'TAPAS GRISES', sku: '00003-TPGG', cantidad: 2, unidad: 'und',
  lote: '2026-10-07-Tapa', ubicacion: 'B12', motivo: null };
const draft = { conforming: null, waste: null, materials: [], materialsAnswered: false, materialPending: pending };

test('el cierre distingue la reposición anotada del motivo que falta', () => {
  const before = structuredClone(draft);
  const summary = guideSummary(order, draft, 'C7', { consultation: true });
  assert.match(summary, /Reposición anotada en el borrador: TAPAS GRISES \(00003-TPGG\) \| Cantidad: 2 und \| Lote: 2026-10-07-Tapa \| Origen: B12/u);
  assert.match(summary, /Falta:.*cantidad conforme.*cantidad no conforme.*motivo de la reposición de TAPAS GRISES/u);
  assert.doesNotMatch(summary, /Falta:.*reposición de insumos|confirmo cierre/u);
  assert.match(summary, /¿Cuántas unidades de producto terminado salieron conformes\?/u);
  assert.deepEqual(draft, before);
});

test('el resumen distingue lote faltante de una reposición que todavía no se ha confirmado', () => {
  const lookup = guideSummary(order, { ...draft, materialPending: { ...pending, lote: null } });
  assert.match(lookup, /Falta:.*lote y motivo de la reposición de TAPAS GRISES/u);
  const damage = guideSummary(order, { ...draft, materialPending: { ...pending, lote: null, damageReport: true } });
  assert.match(damage, /Daño anotado, reposición por confirmar/u);
  assert.match(damage, /Falta:.*confirmar si repusiste TAPAS GRISES/u);
  assert.doesNotMatch(damage, /Reposición anotada en el borrador/u);
});

test('un borrador con una reposición completa distingue si falta declarar otros insumos', () => {
  const summary = guideSummary(order, { ...draft, materialPending: null,
    materials: [{ ...pending, motivo: 'rosca deformada' }] });
  assert.match(summary, /Partida 1 — Insumo repuesto: 2 und de TAPAS GRISES/u);
  assert.match(summary, /Falta:.*indicar si repusiste otro insumo/u);
  assert.doesNotMatch(summary, /confirmo cierre/u);
});
