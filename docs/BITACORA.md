# Bitácora del proyecto WMS

Registro corto del avance trabajado con Claude. Se lee al empezar cada sesión y se
actualiza al cerrar cada bloque de trabajo (junto con el commit). Lo detallado vive en
`docs/PROJECT_CHANGELOG.md` y `docs/bitacora-pruebas-manuales-2026-09.md`.

## Estado actual (2026-12-02)

- El bot de pruebas tiene en Entrada y Voz la intención de solo lectura para consultar el
  alistamiento sin repetir el OP ID. No cambió el código del servidor ni el ruteo interno.

- Despachos por WhatsApp: los casos QA con y sin embalaje están validados. El consumo usa
  los tipos existentes de Kardex y una referencia propia por despacho o remisión, sin migración.
  También se validaron la elección de caja por número y la confirmación copiada con negrita.

- 2026-11-23, continuidad de borradores de OP: una corrección posterior a la
  ventana de 45 minutos perdía cantidad, producto y destino aunque el JSON
  fuera correcto. El WMS permite retomar el último borrador hasta 24 horas;
  una confirmación sobre revisión vencida exige renovar el resumen primero.

- 2026-11-23, correcciones de OP: la prueba de WhatsApp confirmó que el LLM
  seleccionó el SKU correcto, pero el intérprete del borrador incluyó «correcta es»
  como parte del producto. Se corrigió la extracción y se cubrió la edición sin
  liberar la OP. Queda por validar el reintento en WhatsApp.

- 2026-11-23, recepción WhatsApp: la negrita que añade el WMS podía impedir
  confirmar al copiar su propia instrucción. La validación acepta los asteriscos
  balanceados alrededor de la referencia sin cambiar el ID, el tipo ni los
  requisitos de la vista previa. Se cubre también el reintento sin movimientos.

- Prueba de publicación GitHub → Vercel iniciada el 03/11 con un cambio cosmético en el pie del menú.
- En producción (`wms-seven-ebon.vercel.app`) desde el 05/10. Agente WhatsApp operativo.
- **Ventas SIIGO: importación en `main`, apagada.** Simulador 05/10–25/11: 567 facturas, 0 pasarían
  (equivalencias, inventario y clientes; ver Pendientes 1–3). No se ha importado ninguna factura real.
- En preparación para salir de pruebas (ver «Plan de salida» en Pendientes).
- Compras: OC por PDF (web y WhatsApp) probadas y ajustadas el 07/10; recepción guiada OK.
- Producción (liberar, alistar, cerrar con reposición) probada por WhatsApp el 05 y 08/10.

## Decisiones vigentes

- Cliente (30/09 y 02/10): bodega única Infinity; todas las facturas salen de ahí; el WMS
  manda en inventario y **solo lee** SIIGO; compras nacen de la OC (PDF), no de la factura
  de compra; ventas desde 2026-10-05; la clienta corrige desde su usuario las facturas
  que no pasan. Reporte de stock WMS vs SIIGO (Etapa 1) aceptado, sin frecuencia ni
  destinatario definidos.
- Rol `recepcion_cierre` no crea OC (solo admin/supervisor).
- Confirmar materiales en dashboard exige revisar y marcar cada partida.
- Webhooks SIIGO de facturas, compras y notas crédito desactivados (410): la importación
  es por consulta cada 2 minutos.
- No hacer facturas de prueba en SIIGO: la cuenta es real y cada factura va a la DIAN.
  Validar con el simulador (solo lectura).

- Usuario (25/11): todo va a `main`, sin ramas abiertas; lo riesgoso se sube apagado. El trabajo se hace
  aquí y a Juan (socio) se le informa, sin asignarle tareas; él avisa antes de subir.
- Usuario (25/11): sin pantalla de carga de saldos; script de un solo uso, carga todo o nada, probado
  antes en una copia de la base.

- Cliente (17/12): dos razones sociales, cada una con su cuenta SIIGO y los mismos códigos. Antigua: insumos, gomas y
  producto en proceso. Nueva (factura desde el 03/11): todo el producto terminado. Sin pedidos mixtos; lo producido
  queda en la nueva como venta entre ellas. Reemplaza lo dicho el 15/12. El material en 3Q se ve aparte, no disponible.

## Pendientes (en orden)

**Plan de salida:** a) probar por WhatsApp los cambios del 23/11 (número y datos QA) → b) respaldo de la
base (falta definir acceso a MySQL; por el dashboard solo hay listados) → c) limpiar datos QA, con lista
aprobada por el usuario → d) cargar saldos y lotes de Sofi → e) definir planes de tarros y encender ventas (equivalencias ya programadas).
Inventario final recibido (corte 30/11). Esperando de Sofi, que asumió lo de Rosa: dudas del archivo
(11 códigos, 2 sin lote, 1 sin cantidad, lotes CM, filas en amarillo), tabla de equivalencias, SKU de
OC-1-354, facturas sin despachar y OC por recibir al corte, frecuencia y destinatario del reporte. Groq: probar con un PDF real.

1. **Códigos SIIGO ≠ SKU del WMS.** Las facturas usan códigos de SIIGO/Shopify
   (`7709771394853XX1`, `S00974`, `127` plan 2 tarros, `env-1` envío…) que nunca han tenido
   lotes; el inventario está en los SKU internos (`00102-PTASH60`…). Falta tabla de
   equivalencias código SIIGO → SKU WMS con factor (X2, planes/combos) validada por el cliente.
   Borrador enviado a validar el 13/10 (20 códigos: 16 con SKU propuesto, planes 127/128/129
   por definir, `env-1` ignorar). Además, casi todos los PT del WMS tienen stock 0: falta
   cargar inventario inicial de producto terminado o las facturas quedarán PENDIENTE_STOCK.
2. **Importación de ventas en `main`, apagada** (`SIIGO_IMPORT_ENABLED` sin definir). Encender solo con
   inventario cargado (las equivalencias ya están aplicadas), fijando antes
   `SIIGO_IMPORT_START_DATE` en la fecha de corte. No encender por error: entran todas las ventas desde esa fecha.
3. (Hecho 15/12) Equivalencias y combos SIIGO → SKU. Falta definir los planes 127/128/129 (hoy bloqueados).
4. (Hecho 25/11) Ignora `env-1` y revisa pendientes por turnos.
5. Alertas de factura cambiada después de despachar: sin pantalla.
6. Reporte stock WMS vs SIIGO (Etapa 1): comparación hecha el 09/11; falta frecuencia y destinatario.
7. Guía operativa v2 (frases cambiadas: «confirmo cierre OP ID n», «Revisa materiales OP ID n»).
8. Hallazgos menores: cuarentena en misma ubicación que disponible; lote interno de
   cuarentena ilegible; lote demo `DEMO-MAPA-*` como disponible; artículos de suscripción
   en el catálogo; renovar token de sesión del dashboard (hoy cierra a las 8 h).
9. Limpieza de pruebas del 07/10: OC 64 quedó con proveedor equivocado (3Q demo en vez
    del NIT del PDF; anular, no se puede editar) y borradores de OC por PDF 84–95 sin descartar.
10. OC real de SIIGO (OC-1-354, Alnature, 05/11): no trae código, solo descripción. Ya se
    asigna SKU por descripción con aviso «confírmalo»; validar con Rosa qué SKU es «GOMA DE
    GELATINA - CREATINA, FOS Y PROBIOTICOS» (¿00052-MPCG Creagums o 00050-MPRO Probióticos?).

## Registro (más reciente primero)

### 2026-12-17
- Inventario con corte 15/12 recibido (no está en el repo): posición, lote y vencimiento de todo el producto terminado;
  subtotales cuadran. Reemplaza el del 30/11. Falta validarlo contra el catálogo y resolver sus dudas.
- Propuesta sin aprobar: deducir la empresa por tipo de producto (terminado = nueva; insumo y goma = antigua) y descontar
  ventas solo con facturas de la nueva. No encender la importación con la cuenta actual sin revisar a quién le factura.
- Técnico: 9 lotes se repiten entre productos y `lots.lpn` es único: el cargador debe crear un lote interno por producto.
- Sin respuesta: planes 127/128/129, despacho antes de facturar, Zenova Queen x2, API de la cuenta nueva.
- 23/12 Sofía: vencimientos tal como el Excel (se asignan al envasar, por producto); lo marcado «dar de baja» no se
  carga; insumos en varias posiciones se cargan como están en la maestra. Aclaró que envió una sola hoja (el archivo trae también
  la pestaña «Cruce vs 10-12»; se toma la hoja «Inventario 15-12»). Siguen: usuario/API SIIGO nueva, datos de las
  2.800 de 3Q, planes de tarros, despacho vs factura, Zenova x2.
- 23/12 Sofía (respuesta completa + «INVENTARIO INICIAL INFINITY BRANDS GROUP»): la nueva arranca en 0; solo tiene
  00202-PTRESV120 lote 660-42 (vence 12/2028): +3.177 el 18/12, -2.784 el 21/12 = 393. El inventario del 15/12 queda en
  la antigua (lo rojo se carga en la antigua y se da de baja en la nueva). OJO: un mismo producto terminado puede estar en
  las dos, así que la empresa NO sale del tipo de producto: hay que marcar empresa por lote. Cantidades buenas: ETVM60 790,
  ETLBRES 1.298, SEP 0, 34FLB 8.735. Varias posiciones: lo resolvemos nosotros. Planes: tendrán código propio; el
  descuento lo hace bodega con la guía de despacho. No se despacha sin factura. Zenova Queen x2 = 2 tarros.
  Usuario SIIGO de la nueva en creación. Green Fit Naps sigue sin fecha (dejó «12/2027 / 12/2029»). Ofrece corte final.
- 30/12: `scripts/saldos/validar_corte.py` valida el corte por empresa sin escribir en la base: 114 filas listas,
  1 error (Green Fit Naps sin código). `api/_lib/companies.js` crea `lots.empresa` (lo existente queda en la antigua).
  Falta usarla en recepción, producción y despachos, y la ubicación de 3Q.
- 30/12 Sofía envió el corte final al 30/12, un archivo por empresa. El validador lo lee sin errores: 125 filas.
  Green Fit Naps ya tiene código (000298-PTGFNAPS60, vence 12/2027). Lo de baja y no conforme se carga bloqueado.
  Por definir al cargar: ubicaciones ECOMMERCE, PLANTA e IMPOGRUP; Naps «en proceso»; código nuevo 00288-VINI.

### 2026-12-15
- Equivalencias programadas (`siigo.equivalencias.js`, por cuenta de SIIGO) y aplicadas en importación, simulador y
  conciliación. 52 códigos, 4 ignorados además del envío, y 6 bloqueados que dejan la factura completa en Novedades sin
  reservar: planes 127/128/129, `00052-MPCG`, `00014-ETPR60` y `2835000922`. La importación sigue apagada.
- Simulador en producción, 05/10–15/12: 591 facturas, 0 pasarían. Ningún código de SIIGO quedó sin traducir. 176 tienen
  código bloqueado (171 por planes); el resto espera inventario cargado. El cliente no sincronizado se crea al importar.
- 14 códigos del inventario del 03/12 no están en el catálogo (última sincronización con SIIGO: 05/11): `0023-PTTDS`,
  `0022-ASHKSM66`, `00210-PTBLA 120`, `00502-BLGMW`, `001-COLLILI`, `005503-BLGMX`, 4 Doy Pack, `CMASH-0001`,
  `0001-KSM66`, `000292- ETLBASH` (existe sin espacio) y `00284-SEP`. Los 4 que ya se vendieron: PTTDS, COLLILI y los 2 LB.
- En diciembre se facturaron 864 de `00205-PTCV120` y el inventario (corte 30/11) trae 16: hubo producción después del
  corte, así que ese archivo solo no sirve para cargar. También 1.080 de `00204-PTVM120` contra 1.378.
- Se factura por tandas (19–20/11: 168; 09/12: 16) y no hay planes desde el 26/11. Preguntar si ya facturan por la nueva
  razón social. `00280-PTZNQUE` dice «x 2 unidades»: confirmar si descuenta 1 o 2.
- Sofía pide dos inventarios por razón social: el actual se factura con la antigua hasta agotarse; las OC nuevas (p. ej.
  2.800 Resveratrol de 3Q) entran a la nueva. Propuesta sin confirmar: una bodega, cada lote marcado con su empresa, y
  los dos SIIGO conectados a la vez con interruptor y fecha propios. Preguntas enviadas por el usuario; sin respuesta.
  Debe estar listo antes de recibir esas 2.800, o se mezclan con el stock de la antigua.
- Tabla de equivalencias respondida (65/65; archivo guardado el 11/12): `docs/WMS_Equivalencias_SIIGO_respondido_2026-12-11.xlsx`.
  52 SÍ y 13 NO con corrección. La unidad gratis sí descuenta; los regalos de Creatina no.
- Correcciones: `7709547713543PACK` = Resveratrol x60 x2; `526775` = `0023-PTTDS`; `2835000960` = `00109-PTCOL60`;
  MagicHair y `ELVA` no mueven inventario; `2835000922` y Mentalis x60 de baja; Booster x60 ahora se llama MACA X 60.
  `00052-MPCG` y `00014-ETPR60` se facturaron por error (debían ser `00110-PTCG120` y `00120-PTPBT60`).
- Abierto: en los planes 127/128/129 (171 de 682 apariciones de códigos) el cliente elige los tarros; SIIGO no lo
  trae, está en la base de confirmación y la guía de despacho. Falta definir cómo entra al WMS.
- La respuesta anuncia un inventario con los códigos finales; el último que tenemos es el del 03/12 (corte 30/11).
  Ese no trae `00102-PTASH60` (112 en la hoja del 30/11) y Calm Vibes x60 queda en 11 unidades.

### 2026-12-03
- Sofía envió el inventario final (corte 30/11, conciliado por lote el 02/12): 115 filas en una
  hoja «Inventario final» (PT 36, Doy Pack 4, Zenova 7, gomas a granel 29, insumos 39 con conteo
  del 26/11). Formato nuevo: `validar_saldos.py` espera la hoja «Inventario» y hay que adaptarlo.
- 11 códigos no están en el catálogo local (KSM66 x120, Vit. C x120, LB x80, 4 Doy Pack, 3 insumos);
  verificar en producción. Sin lote: `00287-PTVV`, `00286-PTCOLV`. Sin cantidad: `000293-ETLBRES`.
  Lotes dudosos con prefijo CM en vinagre (`2600509CM-TB`, `260620CM-TB`, `260828CM-TB`).
- Sofía asume los pendientes de Rosa (equivalencias, OC-1-354, reporte); pidió reunión el 04/12 en la mañana.
  El usuario no aceptó la reunión: le envió el contexto y las preguntas para que las resuelva primero.
- Usuario: se le envía la tabla del 25/11 tal cual. Cuando Sofía devuelva las equivalencias se
  revisa todo (incluidas las ventas desde el 26/11) y se carga el inventario.

### 2026-12-02

- OP 121: «¿Qué tengo que recoger?» se clasificó como charla pese a una revisión activa
  (log `23802`); las siete reservas quedaron intactas. La consulta con ID se había
  clasificado como estado de producción (log `23796`).
- Se ajustaron los prompts de Entrada y Voz en el bot de pruebas para enviar `VER_RESUMEN`
  al WMS, conservando el mensaje original. Se verificó por lectura que los prompts quedaron
  guardados sin cambiar modelos ni reglas. Pasaron 98 pruebas locales. Por WhatsApp,
  la misma pregunta sin ID retomó la OP 121 vía `BBC_STRUCTURED` / `review` (log `23804`),
  con siete reservas intactas, sin inicio ni consumo.
- Ensayo local de embalaje con base simulada, sin WhatsApp ni inventario: una corrección por
  sustitución conservó ambas cajas cuando el mensaje nombró las dos con cantidades; una
  discrepancia de lote y ubicación repitió la partida anterior y permitió seguir al paso de
  confirmación. «No usé cajas ni tapas» borró las cajas pero conservó una tapa; `0 cajas y 0
  tapas` sí dejó ambas cantidades en cero. Pendientes de contrastar por WhatsApp con borradores QA.
- Primer lote local en paralelo: alistamiento (descarte, selección por cantidad y consulta de
  reparto), cierre (reportes nuevos, tapa gris inequívoca y cantidad por verificar) y embalaje
  (reemplazo y ambos ceros). La suite final local pasó 930 pruebas. No se desplegó ni se cambió
  BuilderBot en este lote. El cambio de lote físico de embalaje queda separado porque el bloqueo
  debe respetarse también en el dashboard.
- Publicación autorizada de `3eda413` en `main`, con comprobación Vercel exitosa, seguida
  de Entrada y Voz en el bot de pruebas. A06 inicialmente puso `CONSULTAR_REPARTO` como acción
  principal (log `23830`); se aclaró el JSON anidado en ambos prompts. El reintento `23832`
  retomó la partida 3 de la OP 121 sin ID, con siete reservas intactas y sin inicio ni consumo.
- La consulta corta de lote de las gomas aparecía como cierre (`23842`) y después como charla
  (`23844`), aunque el WMS pudo recuperar el alistamiento. La variante sobre la etiqueta sí
  llegó estructurada (`23846`). El ajuste separa la intención de consultar lotes de la fase:
  `CONSULTAR_LOTES_INSUMO` entrega alias y evidencia; el WMS comprueba rol, flujo reciente y
  sesión vigente antes de mostrar opciones. No cambia reservas ni autoriza confirmaciones.
- En `b355a9e` (954 pruebas locales, Vercel correcto) el LLM todavía eligió cierre para la
  consulta de gomas (`23848`). La compatibilidad reconoce solo el JSON de `BUSCAR_LOTES`
  sin campos de escritura para un alistador sin permiso de cierre y con revisión vigente;
  no depende de frases. La acción neutral se agregó al catálogo del prompt. Suite: 955 pruebas.
- El audio de OP 113 (`23854`) nombró las tapas, pero BuilderBot lo clasificó como duda de
  conformes. La corrección refuerza el objeto del conteo en Entrada y Voz y usa evidencia
  del mensaje actual y del borrador propio para impedir que una cantidad de insumo dudosa
  deje un menú de lotes utilizable. No altera los 17 conformes ni cierra la OP.

### 2026-12-01
- WhatsApp pide las cajas y tapas realmente usadas, incluido cero, antes de la confirmación final.
- El consumo confirmado registra SKU, lote, ubicación, cantidad y referencia de embalaje en la
  misma transacción; usa `DESPACHO` o `ENVIO_MAQUILA_3Q` en Kardex, sin ampliar su `ENUM`.
- El dashboard conserva su flujo previo. No se ejecutó DDL ni se modificó BuilderBot.
- Datos QA: 3 tapas `00283-TPDCJM` en el lote `QA-EMBAL-20261201-TPDCJM`, D11, con ajuste
  en Kardex. Despachos sintéticos `71` (CreaGums) y `72` (Zenova In & Out) preparados con
  reservas de lotes demo, sin descontar existencias ni operar en Siigo.
- WhatsApp `DSP ID 71` (1:59:16 p. m. Bogotá; evento `23750`, versión `704be28`): confirmado con
  24 CreaGums y una caja y tapa de prueba. Kardex y movimientos registraron ambas partidas;
  saldos de caja 30 → 29 y tapa 3 → 2. La frase copiada con asteriscos (evento `23748`)
  solo volvió a mostrar el resumen y no movió inventario; en texto plano sí confirmó.
- WhatsApp `DSP ID 72` (2:02:37 p. m. Bogotá; evento `23760`): confirmado con cero cajas y tapas;
  se descontaron solo dos Zenova (24 → 22). Cajas y tapas quedaron con 29 y 2 respectivamente,
  sin registros de embalaje en consumos, movimientos ni Kardex para esa salida. Enviar solo
  `id 72` fue rechazado antes de la vista previa (evento `23754`), sin modificar existencias.
- La confirmación admite una pareja de asteriscos alrededor de la frase completa, sin cambiar
  el ID ni saltarse el resumen, el rol o los controles de cantidad. Se prueba también la selección
  de una caja por opción numerada cuando el operario no sabe el SKU. `DSP ID 73` preparado con
  12 CreaGums de lote demo, sin descontar existencias ni operar en Siigo.
- WhatsApp `DSP ID 73` (versión `4ad63d6`, 907 pruebas locales): «No me sé la referencia; usé una
  caja y una tapa» mostró opciones a las 3:35:52 p. m. Bogotá (`23764`). Responder `7` mostró el
  resumen de CreaGums en D5 y tapa en D11 sin descontar stock (3:37:07 p. m., `23766`).
- En el mismo despacho, `id 73` no confirmó ni cambió el inventario (3:38:47 p. m., `23768`).
  `*confirmo despacho ID 73*` sí confirmó (3:39:41 p. m., `23770`); se verificó en SQL el descuento
  de 12 CreaGums (24 → 12), una caja (29 → 28) y una tapa (2 → 1), dos consumos de embalaje,
  dos movimientos y dos asientos de Kardex asociados al despacho. Borrador cerrado y reserva en cero.
- WhatsApp `DSP ID 74` (3:56:00 p. m. Bogotá, `23774`): «Lo empaqué en una caja de CreaGums y una
  tapa» resolvió por nombre `00042-CMCG` y mostró el resumen con una caja en D5 y una tapa máster
  `00283-TPDCJM` en D11. No pidió SKU ni número de opción. Se dejó en picking, sin consumo ni
  asientos de embalaje; saldos de caja 28 y tapa 1, dos CreaGums de demo reservados.
- El resumen previo a confirmar muestra primero las partidas alistadas de SIIGO o materiales
  para 3Q, con cantidad, unidad, lote y ubicación, y luego el embalaje declarado. Una sola
  confirmación para el resumen completo; los borradores previos muestran la revisión actualizada
  antes de poder confirmar. 909 pruebas locales y lectura del despacho 74 sin escribir en la base.
- WhatsApp `DSP ID 74` (4:13:04 p. m. Bogotá, evento `23776`, versión `bbdd67c`): la consulta
  mostró 2 CreaGums con lote y ubicación C13, después caja en D5 y tapa en D11, el aviso de
  no confirmar si hay diferencias y una sola instrucción final. Sigue en picking; los saldos y
  las reservas no cambiaron y no hubo consumos, movimientos ni Kardex de embalaje.
- WhatsApp `DSP ID 74` (4:14:38 p. m. Bogotá, evento `23778`): una confirmación con negrita cerró
  el despacho. SQL verificó 2 CreaGums de C13 (12 → 10, reserva en cero), una caja de D5
  (28 → 27) y una tapa de D11 (1 → 0), con dos consumos, dos movimientos y dos asientos de Kardex
  de embalaje vinculados al despacho. Borrador retirado al completar.
- Reenvío del `DSP ID 74` (5:02:55 p. m. Bogotá, evento `23780`): la misma frase con negrita
  informó que ya estaba confirmado. Saldos de producto/caja/tapa en 10/27/0 y sin cambios en
  reservas, consumos, movimientos ni Kardex de producto o embalaje.
- Remisión QA `DSP ID 3Q-19` (`REM-3Q-20261201-000019`, `MQ ID 18`), objetivo 2 Booster x60:
  quedó en borrador con dos etiquetas A1, dos tarros A11, dos tapas de tarro A8 y dos liners A14,
  todos de lotes QA/demo. Se agregaron lotes QA de etiquetas y tapas de tarro, y dos tapas máster
  en D11, con ajuste de Kardex. No se envió nada a 3Q ni a Siigo.
- WhatsApp `3Q-19`: el mensaje directo (5:09:11 p. m. Bogotá, `23782`) se clasificó como charla
  y dijo que el ID no era válido sin consultar el flujo. «¿Qué despachos pendientes hay?»
  (5:10:10 p. m., `23784`) mostró la remisión y las cuatro partidas. Queda pendiente abrir el
  resumen con caja y tapa desde esa lista. Sin confirmación, descuentos ni movimientos de salida.
- WhatsApp `3Q-19`, después de listar: la misma frase abrió el embalaje (5:11:10 p. m., `23786`).
  «Usé una caja de CreaGums y una tapa» mostró el resumen combinado (5:11:33 p. m., `23788`):
  cuatro partidas de dos unidades con lote/ubicación, una caja D5 y una tapa máster D11.
  SQL: sigue en borrador, reservas y saldos intactos, sin consumos, movimientos ni Kardex de salida.
- Corrección de embalaje `3Q-19` (5:20:52 p. m. Bogotá, `23790`): «Corrijo: no usé cajas de
  CreaGums; usé una caja de Vinagre» reemplazó la caja D5 por una `00040-CMV` de C17 y conservó
  la tapa de D11 y las cuatro partidas de insumos. Sin descuentos. La escucha de confirmación
  venció sin recibir el mensaje; la remisión permanece en borrador.
- Confirmación posterior de `3Q-19` (5:47:10 p. m. Bogotá, `23792`): `*confirmo despacho ID 3Q-19*`
  cerró la remisión QA; la orden quedó `EN_3Q_PENDIENTE_OC`. Se descontaron 2 de cada uno de los
  cuatro insumos, una caja de Vinagre (30 → 29) y una tapa máster (2 → 1). La caja CreaGums siguió
  en 27. SQL: reservas de las cuatro partidas en cero, dos consumos de embalaje, seis movimientos
  y seis asientos `ENVIO_MAQUILA_3Q`; el borrador quedó retirado.

### 2026-11-25
- Pruebas WhatsApp (agente +57 317 3292904, tras reiniciar el bot en BBC: no respondía): selección natural
  de recepción («la segunda») OK; confirmación con negrita OK; corrección de producto en OP de stock OK;
  «cancela esta orden» descarta sin crear. Pendiente probar borrador vencido (>45 min).
- «cancelar» en recepción no confirma la cancelación (vuelve a pedir OC). Borrador REC-OC-65-002 sin confirmar.
- Usuario QA (id 24) quedó con admin temporal para probar OP: quitarlo al terminar.
- Sofi aclara que el «Stock actual» del Excel es conteo físico. Propuesta (sin confirmar): usarlo
  como saldo inicial sin movimientos, con corte el 27/11, 13 reconteos y lotes actualizados.
- `scripts/saldos/validar_saldos.py`: valida el Excel sin escribir en la base. Hoy rechaza 49
  puntos: 44 productos sin lotes, 3 con stock sin código y 2 sin stock.
- `siigo-importacion-por-fecha` fusionada en `main` con la importación apagada (pedido del usuario: sin
  ramas abiertas; rama borrada). Verificado en producción `7ec8c5a`: corre y trae 0. Ignora `env-1` (`SIIGO_IGNORED_CODES`) y revisa pendientes por turnos de 20.
- Revisión en producción (solo lectura, API con la sesión del dashboard): Groq responde 200; lo que
  falla es el tamaño del pedido (413, último 23/11), probablemente por el catálogo completo (494 productos).
- SIIGO excluye el día de `date_end`: corregido en el simulador (main) y la importación.
- Simulador 05/10–25/11 completo: 567 facturas, 0 pasarían (1 anulada). Tabla de 65 códigos para
  Rosa en `docs/WMS_Equivalencias_SIIGO_2026-11-25.xlsx`; enviada por el usuario (propuestas sin validar).
- Groq: se envían como máximo 80 productos relacionados con el PDF; ante 413 reintenta con 25.
- Datos actuales: 20 productos con stock, 47 lotes, 33 OP (6 en proceso, 2 aprobadas), 43 OC, 48
  recepciones, 10 despachos. Varios lotes y los despachos son demo; falta clasificarlos.
- 11 códigos del Excel no salen en el listado de productos (p. ej. `000292- ETLBASH` vs `000292-ETLBASH`).
- La fecha de corte también fija `SIIGO_IMPORT_START_DATE`, para no descontar ventas anteriores al conteo.
- El cron de importación y la comparación de stock tienen timeouts de SIIGO (20 s) ocasionales.

### 2026-11-09
- Inventario > «Comparar con SIIGO» (Admin/Supervisor): saldo WMS vs saldo SIIGO por producto,
  descontando lo facturado sin despachar; marca bodegas de SIIGO en negativo. Solo lee SIIGO.
  Cron diario 11:00 UTC (6 a. m. Colombia) guarda el resultado en `siigo_stock_comparaciones`.
- Inventario WMS↔SIIGO: verificado en la documentación de la API de SIIGO que no existe
  endpoint de ajuste de stock; el inventario de SIIGO solo cambia con documentos (compras,
  facturas, notas). Por eso el WMS no escribe en SIIGO y el saldo inicial se carga en ambos.
- Chequeo de SIIGO: `GET /api/v1/siigo/health?stock=COD1,COD2` (solo lectura) muestra la
  cantidad y los campos que SIIGO devuelve por producto, para confirmar el reporte de comparación.

### 2026-11-05
- Prueba con Rosa: la OC real de SIIGO (OC-1-354) quedaba sin ítems porque SIIGO no imprime
  código de producto. La lectura con IA recibe el catálogo y propone el SKU por descripción
  con advertencia para confirmar; las filas sin coincidencia se avisan en vez de perderse.
- Segundo intento: «requiere número visible». El encabezado de SIIGO («No. OC-1-354»,
  «Fecha», dos «Nit» entrelazados) ahora se lee sin IA; el proveedor sale de terceros por
  NIT. Groq se reintenta una vez si falla (sin acceso a logs de Vercel: 403).
- Tercer intento: «al menos un ítem». La IA debe elegir siempre el SKU más probable y listar
  alternativas en el aviso; el error sin ítems ahora muestra el motivo.
- Cuarto intento confirmó que **Groq no responde en producción** (revisar clave/cuota en
  Vercel). Se agregó lector propio de la tabla de OC SIIGO (descripción + cantidad, SKU por
  palabras del nombre con alternativas) y la validación acepta SKU asignado por descripción.
- Lector sin IA de OC SIIGO probado con 5 OC reales (349, 351–354): lee la tabla en el orden
  del PDF; propone SKU solo si el tipo coincide (funda/etiqueta/tapa/goma) y es claro. 349
  (fundas NAPS) y 353 (tampografía, servicio) no tienen producto en el WMS: se avisan.
- Productos: el catálogo NO se sincroniza solo desde SIIGO (se cargó del Excel del cliente).
  Botón «Traer productos nuevos de SIIGO» (admin, Catálogos > Productos): solo agrega
  productos faltantes; no toca los existentes (la sync completa sobrescribe activo/stock).
- Hallazgo: las OC de SIIGO usan texto libre, no productos (OC-1-354 «goma creatina/FOS/
  probióticos» no existe en SIIGO; 58398789001/5839878900 son Creagums vit. D3). Las filas sin
  equivalente quedan «por asignar» en el borrador y se eligen en Revisar; sin SKU no se crea la OC.
  Sugerir a contabilidad usar productos de SIIGO en las OC.
- Manual de validación para la persona de SIIGO (Claude Docs): parte A de lectura, posible hoy;
  parte B venta→despacho, tras activar la integración.
- Rosa aclaró `527667` (FE 17775, PriceSmart): fueron 4.536 tarros de Ashwagandha x120 →
  `00200-PTASH120`, factor 1. Verifica si Ashwagandha x60 y Calm Vibes x60 comparten código.
- Siguen sin respuesta: `2835000921`, planes 127/128/129, `28350010101`, conteo y fecha de inicio.

### 2026-11-03
- Se preparó una prueba de publicación con un cambio solo tipográfico en el pie del menú lateral; no altera flujos ni inventario.
- Se verificará el commit en `main` y la publicación de Vercel antes de continuar con ajustes funcionales.

### 2026-10-29
- Guía de pruebas SIIGO con contabilidad (`docs/WMS_Guia_Pruebas_SIIGO_Contabilidad_2026-10-29.pdf`):
  5 pruebas posibles hoy (lectura de ventas con el simulador, validar equivalencias,
  productos, OC en PDF de SIIGO, stock WMS vs SIIGO) y fase 2 venta→despacho con requisitos.
- Equivalencias SIIGO→SKU siguen sin respuesta del cliente (el Excel volvió vacío el 16/10).

### 2026-10-20
- Formato enviado a la persona de Sysplus (según el usuario; pendiente su respuesta).
- Revisión de la bitácora: faltaban los commits del 14–16/10 (abajo). La sesión de Juan
  no está aplicando la regla de `CLAUDE.md`.

### 2026-10-14 / 16 (Juan)
- Embalaje separado en despachos SIIGO y 3Q: el operario declara cajas y tapas de caja
  máster al confirmar; se descuentan por lote (`database/42_dispatch_packaging.sql`,
  migración manual `scripts/apply-dispatch-packaging-migration.js`; sin confirmar si ya
  se aplicó en producción). Sin declarar embalaje, el despacho funciona como antes.
- Cierre de OP: «0 no conformes» y listas de materiales por nombre.
- Recepción guiada: afirmaciones naturales al revisar SKU.
- Webhook BuilderBot: usa el mensaje actual cuando BuilderBot repite texto con hora.

### 2026-10-13
- Manual de pruebas SIIGO–WMS (doc en Claude Docs).
- Simulador de facturas reales SIIGO (solo lectura) en Despachos > Novedades SIIGO.
  Resultado: 24 facturas, 0 pasarían → Pendientes 1–3.
- Borrador de equivalencias SIIGO→SKU (Excel) para validación del cliente; hallado stock 0
  en casi todos los PT del WMS.
- Clientes faltantes: la importación los trae de SIIGO al vuelo y reintenta los despachos en
  borrador (en main). Consulta por fecha en rama aparte, pendiente de fusionar.

### 2026-10-07 / 08 (otra sesión, Juan y royandi200)
- PDF de OC por web: proveedor debe coincidir con el NIT, filas con códigos numéricos,
  advertencia por SKU fuera de catálogo, lectura con IA (Groq) + verificación nativa.
- Cierre de OP y alistamiento: muchas correcciones en lenguaje natural y voz.

### 2026-10-05
- Revisión de código + pruebas WhatsApp R1–R3, P2, B1 (OK). Corregidos: «7» suelto al
  elegir lote, «tapas sacadas del lote X» en cierre, «1 liner del lote X» en merma.
- Recepción no crea OC; revisión obligatoria de partidas en dashboard.
- Autocompletado y tablas ordenables en el dashboard; favicon y manifiesto.
- Carga de PDF de OC en la web (mismo lector que WhatsApp).
- Webhooks SIIGO inseguros desactivados (auditoría F-01).
- Novedades SIIGO: fallos de importación visibles y corregibles; el cursor ya no se
  congela por una factura.
- Usuario de pruebas «QA Pruebas» (573142365266) creado en producción.
