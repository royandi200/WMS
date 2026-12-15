// Equivalencias código SIIGO → SKU del WMS, por cuenta de SIIGO (razón social).
// Fuente: docs/WMS_Equivalencias_SIIGO_respondido_2026-12-11.xlsx (validada por
// el cliente). Claves en mayúsculas. Un código que no aparece aquí se busca tal
// cual en el catálogo, porque SIIGO y el WMS comparten los SKU internos.
const EQUIVALENCIAS = {
  principal: {
    // código: [[SKU del WMS, unidades que descuenta por cada 1 facturada], ...]
    productos: {
      '7709771394853XX1': [['00125-PTVM60', 1]], // Vinagre de manzana
      'S00974': [['00106-PTCV60', 1]], // Calm Vibes
      '2X7709771394853': [['00125-PTVM60', 3]], // 2x Vinagre + una extra gratis
      '2X7709949496280PACK': [['00106-PTCV60', 2]], // Citrato de magnesio + pasiflora x2
      '7709771394853X3': [['00125-PTVM60', 3]], // Vinagre de manzana X3
      '7709949496211X1': [['00114-PTGF60', 1]], // Green Fit
      '7709949496266': [['00111-PTFUN', 1]], // Café Fungi con Melena de León
      '7709771394839X1': [['00109-PTCOL60', 1]], // Colágeno y Biotina
      '7709771394853X2': [['00125-PTVM60', 2]], // Vinagre de manzana X2
      '7709949496280X2': [['00106-PTCV60', 2]], // Bisglicinato de magnesio x2
      '1111': [['00120-PTPBT60', 1]], // Probióticos
      '3X7709771394853': [['00125-PTVM60', 4]], // 3x Vinagre + una extra gratis
      'D1321L-1': [['00105-PTBOS60', 1]], // Maca, Guaraná y Borojó
      '7709547713543': [['00231-PTRES60', 1]], // Resveratrol
      '7709949496242PACK': [['00106-PTCLT60', 2]], // Gomitas para dormir niños x2
      '7709949496280X3': [['00106-PTCV60', 3]], // Bisglicinato de magnesio x3
      '3X7709949496280PACK': [['00106-PTCV60', 3]], // Citrato de magnesio x3
      '7709030087656X2': [['00110-PTCG120', 2]], // 2 Creatina + regalos
      '2X7709949496266': [['00111-PTFUN', 2]], // Café Fungi x2
      '7709409112385X2': [['00276-PTZNASHWA', 2]], // Ashwagandha 60 cápsulas x2
      '7709547713543PACK': [['00231-PTRES60', 2]], // Colágeno hidrolizado + biotina x2
      '7709771394839X2': [['00109-PTCOL60', 2]], // Colágeno y biotina x2
      '005503BLGMX': [['005503-BLGMX', 1]], // Resveratrol LB x80
      '7709949496242': [['00106-PTCLT60', 1]], // Calm Teddys
      '7709547713529PACK': [['00102-PTASH60', 2]], // Relajación: Ashwagandha + B6 + Melisa x2
      '7709409112323X2': [['00277-PTZNREM', 2]], // Remolacha 60 cápsulas x2
      '7709030087656X3': [['00110-PTCG120', 3]], // 3 Creatina + regalos
      '7709902491321X3': [['00105-PTBOS60', 3]], // Borojó, chontaduro y maca x3
      '1X25835000922': [['00125-PTVM60', 1]], // Gomitas de vinagre + guías
      '7709547713543X3': [['00231-PTRES60', 3]], // Resveratrol x3
      '2X7709771394853CP': [['00125-PTVM60', 3]], // 2x Vinagre + una extra gratis
      '526775': [['0023-PTTDS', 1]], // Gomitas con vitamina C (2.268)
      '527667': [['00200-PTASH120', 1]], // Gomas Ashwagandha (4.536, PriceSmart)
      '2835000960': [['00109-PTCOL60', 1]], // Hair Vitamins
      '7709949496235X2': [['00120-PTPBT60', 2]], // Probióticos x2
      '7709409112385X3': [['00276-PTZNASHWA', 3]], // Ashwagandha 60 cápsulas x3
      '3X7709949496242PACK': [['00106-PTCLT60', 3]], // Gomitas para dormir niños x3
      '3X7709771394853PACK': [['00125-PTVM60', 3]], // Vinagre + fibra e inulina x3
      '7709949496280PACK': [['00106-PTCV60', 2], ['00109-PTCOL60', 1]], // Combo: Citrato x2 + Colágeno
      '2X7709771394853PACK': [['00125-PTVM60', 2]], // Vinagre + fibra e inulina x2
      '3X7709949496211PACK': [['00114-PTGF60', 3]], // Batido verde x3
      '7709997208361X2': [['00118-PTMTLS60', 2]], // Melena de León x2
      '2X7709771394855': [['00125-PTVM60', 3]], // 2x Vinagre + una extra gratis (variante)
      '2X7709949496280': [['00106-PTCV60', 3]], // 2x Citrato + una extra gratis
      '2X7709949496211CP': [['00114-PTGF60', 3]], // 2x Jugo verde + una extra gratis
      '7709949496211X2': [['00114-PTGF60', 2]], // Té verde, espirulina x2
      '7709771394839X3': [['00109-PTCOL60', 3]], // Colágeno y biotina x3
      '7709902491321X2': [['00105-PTBOS60', 2]], // Maca, guaraná y borojó x2
      '2X7709771394839PACK': [['00109-PTCOL60', 2]], // Colágeno frasco 150 g x2
      '3X7709771394853GA': [['00125-PTVM60', 4]], // 3x Vinagre + una gratis
      '7709547713543X2': [['00231-PTRES60', 2]], // Resveratrol x2
      '3X7709771394853CP': [['00125-PTVM60', 4]], // 3x Vinagre + una extra gratis
    },
    // No mueven inventario. El envío va aparte, en SIIGO_IGNORED_CODES.
    ignorados: [
      '7709578053243', // MagicHair kit Anticaída
      '7709578053250', // MagicHair kit Crecimiento
      '7709578053274', // MagicHair kit Reparación
      'ELVA', // Gomas rosadas Elva+ (1.000)
    ],
    // No se puede saber qué descontar: la factura queda en Novedades SIIGO.
    bloqueados: {
      '128': 'plan de tarros a elección del cliente: falta definir qué tarros lleva',
      '129': 'plan de tarros a elección del cliente: falta definir qué tarros lleva',
      '127': 'plan de tarros a elección del cliente: falta definir qué tarros lleva',
      '00052-MPCG': 'se facturó materia prima; debía ser 00110-PTCG120 (Creagums x120)',
      '2835000922': 'código dado de baja por el cliente',
      '00014-ETPR60': 'se facturó una etiqueta; debía ser 00120-PTPBT60 (Probióticos x60)',
    },
  },
};

module.exports = { EQUIVALENCIAS };
