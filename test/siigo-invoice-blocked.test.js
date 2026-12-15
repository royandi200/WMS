const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const id = path.resolve(__dirname, '../api/_lib/db.js');
require.cache[id] = { id, filename: id, loaded: true, exports: {
  query: async () => [],
  createConnection: async () => { throw new Error('no debe abrir la base'); },
} };
const { importInvoice } = require('../api/_lib/siigo.invoice-import');

test('una factura con plan de tarros no reserva nada, ni sus otros productos', async () => {
  await assert.rejects(
    importInvoice({ id: 'x', name: 'FV-1', items: [{ code: '127', quantity: 1 }, { code: 'S00974', quantity: 1 }] }, 1),
    (err) => err.status === 409 && /no se puede descontar\. 127: plan/u.test(err.message)
  );
});
