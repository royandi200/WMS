const { EQUIVALENCIAS } = require('./siigo.equivalencias');

const keyOf = (value) => String(value || '').trim().toUpperCase();

// Convierte las líneas de una factura de SIIGO en las que mueven inventario:
// quita envíos y servicios (SIIGO_IGNORED_CODES y los ignorados de la cuenta) y
// cambia cada código por su SKU del WMS con las unidades reales. Un combo se
// abre en una línea por producto. `bloqueo` marca lo que no se puede descontar.
function inventoryLines(items, cuenta = 'principal') {
  const table = EQUIVALENCIAS[cuenta];
  if (!table) throw new Error(`Cuenta de SIIGO sin equivalencias: ${cuenta}`);
  const ignored = new Set([
    ...String(process.env.SIIGO_IGNORED_CODES || 'env-1').split(','),
    ...table.ignorados,
  ].map(keyOf).filter(Boolean));

  return (Array.isArray(items) ? items : []).flatMap(item => {
    const key = keyOf(item?.code);
    if (ignored.has(key)) return [];
    if (Object.hasOwn(table.bloqueados, key)) return [{ ...item, bloqueo: table.bloqueados[key] }];
    if (!Object.hasOwn(table.productos, key)) return [item];

    const components = table.productos[key];
    const units = components.reduce((sum, [, quantity]) => sum + quantity, 0);
    return components.map(([sku, quantity]) => ({
      ...item,
      code: sku,
      codigo_siigo: String(item.code).trim(),
      quantity: Number((Number(item.quantity || 0) * quantity).toFixed(4)),
      // El valor de la línea se reparte por unidad, con los 6 decimales de la
      // base: si no, la factura parecería modificada en cada revisión.
      price: Number((Number(item.price || 0) / units).toFixed(6)),
    }));
  });
}

// Texto para Novedades con los códigos que impiden descontar la factura.
function blockedReason(lines) {
  return [...new Set(lines.filter(line => line.bloqueo).map(line => `${line.code}: ${line.bloqueo}`))].join(' · ');
}

module.exports = { inventoryLines, blockedReason };
