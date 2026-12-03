const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const mysql = require('mysql2/promise');

const table = 'despacho_embalaje_discrepancias';
const columns = ['tipo', 'referencia_id', 'estado', 'revision', 'detalles_json',
  'reportado_por', 'cotejado_por', 'reportado_en', 'cotejado_en'];

async function inspect(conn) {
  const [rows] = await conn.execute(`SELECT COLUMN_NAME, COLUMN_KEY FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
  const found = new Set(rows.map(row => row.COLUMN_NAME));
  const primary = rows.filter(row => row.COLUMN_KEY === 'PRI').map(row => row.COLUMN_NAME);
  return { exists: rows.length > 0, missing: columns.filter(column => !found.has(column)),
    primaryKeyValid: primary.length === 2 && primary.includes('tipo') && primary.includes('referencia_id') };
}

async function main() {
  const args = process.argv.slice(2);
  const expected = args.find(arg => arg.startsWith('--expected-schema='))?.slice('--expected-schema='.length);
  const apply = args.includes('--apply');
  if (!expected || args.some(arg => arg !== '--apply' && !arg.startsWith('--expected-schema='))) {
    throw new Error('Uso: node --env-file=<archivo> scripts/apply-dispatch-packaging-discrepancies-migration.js --expected-schema=<base> [--apply]');
  }
  const env = process.env;
  const host = env.DB_HOST || env.MYSQL_HOST;
  const user = env.DB_USER || env.MYSQL_USER;
  const database = env.DB_NAME || env.MYSQL_DATABASE;
  if (!host || !user || database !== expected) throw new Error('Configura explícitamente la conexión y la base esperada.');
  const conn = await mysql.createConnection({ host, user, database,
    password: env.DB_PASSWORD || env.MYSQL_PASSWORD,
    port: Number(env.DB_PORT || env.MYSQL_PORT || 3306), connectTimeout: 10000,
    ssl: String(env.DB_SSL).toLowerCase() === 'true' ? { rejectUnauthorized: false } : undefined });
  try {
    const [[target]] = await conn.query('SELECT DATABASE() AS db');
    if (target.db !== expected) throw new Error('La conexión apunta a otra base. No se aplicó la migración.');
    const before = await inspect(conn);
    if (before.exists && (before.missing.length || !before.primaryKeyValid)) {
      throw new Error('La tabla existente no coincide con la migración. Revisar antes de publicar.');
    }
    if (apply && !before.exists) {
      await conn.query(readFileSync(resolve(__dirname, '../database/43_dispatch_packaging_discrepancies.sql'), 'utf8'));
    }
    const after = apply ? await inspect(conn) : before;
    if (apply && (!after.exists || after.missing.length || !after.primaryKeyValid)) {
      throw new Error('No se pudo verificar la migración. No publicar.');
    }
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', table, before, after }));
  } finally {
    await conn.end();
  }
}

main().catch(error => {
  console.error(error.code || error.message);
  process.exitCode = 1;
});
