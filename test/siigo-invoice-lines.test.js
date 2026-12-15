const test = require('node:test');
const assert = require('node:assert/strict');
const { inventoryLines, blockedReason } = require('../api/_lib/siigo.invoice-lines');

test('ignora solo los códigos de envío exactos', () => {
  assert.deepEqual(inventoryLines([{ code: 'ENV-1 ' }, { code: 'env-10' }, { code: '127' }]).map(i => i.code), ['env-10', '127']);
  assert.deepEqual(inventoryLines(undefined), []);
});

const { EQUIVALENCIAS } = require('../api/_lib/siigo.equivalencias');
const { invoiceSignature } = require('../api/_lib/siigo.invoice-import');
const brief = (items) => inventoryLines(items).map(i => [i.code, i.quantity]);

test('cambia el código de SIIGO por el SKU del WMS con las unidades reales', () => {
  assert.deepEqual(brief([{ code: '2x7709771394853', quantity: 2 }]), [['00125-PTVM60', 6]], 'la unidad gratis descuenta');
  assert.deepEqual(brief([{ code: '7709902491321x3', quantity: 1 }]), [['00105-PTBOS60', 3]], 'no distingue mayúsculas');
  assert.deepEqual(brief([{ code: '7709547713543PACK', quantity: 1 }]), [['00231-PTRES60', 2]], 'corrección del cliente');
  assert.deepEqual(brief([{ code: '7709949496280PACK', quantity: 2 }]), [['00106-PTCV60', 4], ['00109-PTCOL60', 2]], 'abre el combo');
  assert.deepEqual(brief([{ code: '00102-PTASH60', quantity: 5 }]), [['00102-PTASH60', 5]], 'un SKU del WMS pasa igual');
  assert.deepEqual(inventoryLines([{ code: 'elva' }, { code: '7709578053243' }, { code: 'env-1' }]), []);
});

test('el precio se guarda como en la base para no ver la factura como modificada', () => {
  const [line] = inventoryLines([{ code: '2x7709771394853', quantity: 1, price: 100000, warehouse: { id: 1 } }]);
  assert.equal(line.price, 33333.333333);
  const stored = [1, 2].map(quantity => ({ siigo_code: '00125-PTVM60', cantidad_sol: String(quantity), precio_unitario: '33333.333333', descuento: '0.00', bodega_siigo_id: 1 }));
  assert.deepEqual(invoiceSignature([line]), invoiceSignature(stored));
});

test('los planes y los códigos facturados por error se frenan con su motivo', () => {
  const lines = inventoryLines([{ code: '128', quantity: 1 }, { code: 'S00974', quantity: 1 }]);
  assert.match(blockedReason(lines), /^128: plan de tarros/u);
  assert.match(blockedReason(inventoryLines([{ code: '00052-MPCG', quantity: 13 }])), /00110-PTCG120/u);
  assert.equal(blockedReason(inventoryLines([{ code: 'S00974', quantity: 1 }])), '');
});

test('la tabla no repite códigos entre grupos y cada cuenta es independiente', () => {
  for (const { productos, ignorados, bloqueados } of Object.values(EQUIVALENCIAS)) {
    const all = [...Object.keys(productos), ...ignorados, ...Object.keys(bloqueados)];
    assert.equal(new Set(all).size, all.length);
    assert.ok(all.every(code => code === code.toUpperCase()));
    assert.ok(Object.values(productos).flat().every(([sku, units]) => sku && Number.isInteger(units) && units > 0));
  }
  assert.throws(() => inventoryLines([], 'otra'), /sin equivalencias/u);
});
