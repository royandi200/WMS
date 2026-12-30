const test = require('node:test');
const assert = require('node:assert');
const c = require('../api/_lib/companies');

test('normaliza empresa por código o NIT', () => {
  assert.equal(c.normalizeCompany('nueva'), 'NUEVA');
  assert.equal(c.normalizeCompany('902081302-8'), 'NUEVA');
  assert.equal(c.normalizeCompany('9011897212'), 'ANTIGUA');
  assert.equal(c.normalizeCompany(''), 'ANTIGUA');
  assert.throws(() => c.normalizeCompany('OTRA'), /Empresa no válida/);
});

test('cuenta SIIGO a empresa', () => {
  assert.equal(c.companyForSiigoAccount('principal'), 'ANTIGUA');
  assert.equal(c.companyForSiigoAccount('nueva'), 'NUEVA');
});

test('agrega la columna solo si falta', async () => {
  c._resetForTests();
  const sql = [];
  const conn = { execute: async q => { sql.push(q); return q.includes('information_schema') ? [[{ n: 0 }]] : [{}]; } };
  await c.ensureLotCompanyColumn(conn);
  await c.ensureLotCompanyColumn(conn);
  assert.equal(sql.length, 2);
  assert.match(sql[1], /ADD COLUMN empresa/);
  c._resetForTests();
  const sql2 = [];
  await c.ensureLotCompanyColumn({ execute: async q => { sql2.push(q); return [[{ n: 1 }]]; } });
  assert.equal(sql2.length, 1);
});
