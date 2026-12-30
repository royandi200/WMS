// Razones sociales de Infinity (decisión del cliente, 17 y 23/12/2026).
//
// Una sola bodega física, dos empresas con cuenta SIIGO propia y los mismos
// códigos. El inventario del corte queda en la antigua; la nueva arranca con lo
// que entra a su nombre. Como un mismo producto puede estar en las dos, la
// empresa se guarda en cada lote (lots.empresa), no se deduce del producto.
const EMPRESAS = Object.freeze({
  ANTIGUA: Object.freeze({ codigo: 'ANTIGUA', nombre: 'INFINITY BRANDS SAS', nit: '901189721-2', cuentaSiigo: 'principal' }),
  NUEVA: Object.freeze({ codigo: 'NUEVA', nombre: 'INFINITY BRANDS GROUP SAS', nit: '902081302-8', cuentaSiigo: 'nueva' }),
});
const EMPRESA_POR_DEFECTO = 'ANTIGUA';

function normalizeCompany(value, { fallback = EMPRESA_POR_DEFECTO } = {}) {
  const code = String(value || '').trim().toUpperCase();
  if (!code) return fallback;
  if (EMPRESAS[code]) return code;
  const byNit = Object.values(EMPRESAS).find(e => e.nit.replace(/\D/g, '') === code.replace(/\D/g, ''));
  if (byNit) return byNit.codigo;
  const error = new Error(`Empresa no válida: ${value}. Use ${Object.keys(EMPRESAS).join(' o ')}`);
  error.status = 400;
  throw error;
}

function companyForSiigoAccount(account) {
  const found = Object.values(EMPRESAS).find(e => e.cuentaSiigo === String(account || 'principal'));
  return found ? found.codigo : EMPRESA_POR_DEFECTO;
}

let columnReady = false;
// Agrega lots.empresa si falta. Los lotes existentes quedan en la antigua.
async function ensureLotCompanyColumn(conn) {
  if (columnReady) return;
  const [rows] = await conn.execute(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'lots' AND COLUMN_NAME = 'empresa'`
  );
  if (!Number(rows[0]?.n)) {
    await conn.execute(
      `ALTER TABLE lots ADD COLUMN empresa ENUM('ANTIGUA','NUEVA') NOT NULL DEFAULT 'ANTIGUA' AFTER bodega_id,
         ADD INDEX idx_lots_empresa (empresa)`
    );
  }
  columnReady = true;
}

module.exports = {
  EMPRESAS, EMPRESA_POR_DEFECTO, normalizeCompany, companyForSiigoAccount, ensureLotCompanyColumn,
  _resetForTests: () => { columnReady = false; },
};
