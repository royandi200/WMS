const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

test('WMS classifier prompt preserves source text without language-priming examples', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  assert.doesNotMatch(prompt, /traduc|traducci|ingl[eé]s|english|idioma|language/iu);
  assert.match(prompt, /Conserva `MENSAJE_REAL` literalmente en `body`, `text` y `query`/u);
  assert.match(prompt, /Si `\{aiVoice\}` contiene texto, cópialo exactamente/u);
  assert.match(prompt, /Nunca conviertas un «sí» aislado en autorización para crear la OP/u);
});

test('WMS classifier prompt separates picking suggestions from confirmation', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  assert.match(prompt, /\bintencion_alistamiento\b/u);
  assert.match(prompt, /«¿De dónde puedo sacar otros liners\?»[^\n]*"tipo":"OTRA_UBICACION","producto":"liners"/u);
  assert.match(prompt, /La búsqueda no selecciona ni confirma nada/u);
  assert.match(prompt, /"tipo":"VER_RESUMEN"/u);
  assert.match(prompt, /"tipo":"ACLARAR_MATERIAL"/u);
});

test('WMS classifier prompt preserves the active close and separates edits from final confirmation', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const close = prompt.split('**Cierre conversacional (texto y voz).**')[1]?.split('Obligatorios:')[0];
  assert.ok(close);
  assert.match(close, /Déjalas en C2[^\n]+"ubicacion_pt":"C2"/u);
  assert.match(close, /cuatro buenas, no cinco[^\n]+"conformes":4/u);
  assert.match(close, /Se dañaron dos[^\n]+`tipo_merma`/u);
  assert.match(close, /No fue en C2[^\n]+no envíes C2/u);
  assert.match(close, /"partida":2,"lote":"LT-305"/u);
  assert.match(close, /Corrige a cuatro conformes y cierra» solo envía la edición/u);
  assert.match(close, /confirmación final se responde por separado/u);
  assert.match(close, /Los ejemplos son orientativos, no frases obligatorias/u);
  assert.match(close, /aunque hable primero de los insumos[^\n]+`reporte_cierre`/u);
  assert.match(close, /Si corrige el terminado y una partida ya registrada[^\n]+el campo de terminado y `material`/u);
  assert.match(close, /Si el insumo está pendiente de lote[^\n]+`reporte_cierre`[^\n]+`CORREGIR_REPOSICION_PENDIENTE`/u);
});

test('WMS classifier prompt keeps replenishment replies separate from draft edits', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const contract = prompt.split('**Contrato de reposición en el cierre (prioridad).**')[1]?.split('Obligatorios:')[0];
  assert.ok(contract);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /\*\*Prioridad de cierre: identifica qué se dañó[^\n]+REPORTAR_DANO[^\n]+prevalece/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad de formato para cierres por texto y voz[^\n]+`params\.reporte_cierre`[^\n]+No incluyas `editar_borrador`/u);
  assert.match(prompt, /Ejemplo de resultado y consulta de lote[^\n]+\n\s*\{\s*"reporte_cierre": \{\s*"terminado":[^\n]+\n\s*"reposicion": \{"intencion":"BUSCAR_LOTES"/u);
  assert.match(contract, /nunca lo mezcles con `avance_materiales` ni con `materiales_repuestos`/u);
  assert.match(contract, /«No repuse material», «No repuse ningún insumo»[^\n]*`"params":\{\}`/u);
  assert.match(contract, /«No, esas tapas no las repuse»[^\n]*no invalida otras reposiciones/u);
  assert.match(contract, /«No hay más»[^\n]*No lo conviertas en «no repuse material»/u);
  assert.match(contract, /no uses `merma_pt` ni `motivo_merma_pt`[^\n]*"intencion":"REPORTAR_DANO"/u);
  assert.match(contract, /"REGISTRAR_REPOSICION"[^\n]+propia `evidencia` literal/u);
  assert.match(contract, /"intencion":"BUSCAR_LOTES"[^\n]*nunca selecciona un lote/u);
  assert.match(contract, /"@ction":"CERRAR_ORDEN_PRODUCCION"[^\n]*"intencion":"BUSCAR_LOTES"/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Nunca pongas `BUSCAR_LOTES` en `@ction`/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /CORREGIR_REPOSICION_PENDIENTE[^\n]*No uses `partida`/u);
  assert.match(contract, /"intencion":"CORREGIR_REPOSICION_PENDIENTE","producto":"tapa","cantidad":1/u);
  assert.match(contract, /"reporte_cierre":\{"terminado":\{"motivo_merma_pt":"empaque deformado"[^\n]+"reposicion":\{"intencion":"CORREGIR_REPOSICION_PENDIENTE","producto":"tapas","cantidad":2/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /DESCARTAR_ORIGEN_REPOSICION[^\n]+No uses `BUSCAR_LOTES` sin filtro/u);
  assert.match(contract, /"intencion":"DESCARTAR_ORIGEN_REPOSICION","producto":"tapas","ubicacion_descartada":"A8"/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /el segundo lote que me mostraste[^\n]+"intencion":"ELEGIR_LOTE_REPOSICION","opcion":2[^\n]+lista vigente del borrador/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Cantidad de una reposición con lote ya registrado[^\n]+"intencion":"CORREGIR_CANTIDAD_REPOSICION_REGISTRADA","producto":"tapas","cantidad":2[^\n]+No envíes lote, ubicación, motivo/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Buscar y elegir otro lote de una partida registrada[^\n]+"intencion":"BUSCAR_LOTES","producto":"tapas","ubicacion":"B11"[^\n]+`ELEGIR_LOTE_REPOSICION`[^\n]+nunca confirma el cierre/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad: corregir solo el motivo[^\n]+"intencion":"CORREGIR_MOTIVO_REPOSICION_REGISTRADA","producto":"tapas","motivo":"la rosca venía deformada"[^\n]+No pidas cantidad/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad: consultar o retomar el borrador de cierre[^\n]+"params":\{"ver_borrador":true,"id_orden":113\}[^\n]+No envíes `aclarar`, `editar_borrador`/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad: quitar una partida[^\n]+"partida":1,"producto":"tapas","eliminar":true[^\n]+No uses `SIN_REPOSICION`/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad: responder la causa del insumo en curso[^\n]+"intencion":"INFORMAR_MOTIVO_REPOSICION_PENDIENTE","motivo":"mal manejo"[^\n]+no envíes `producto`/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad: corregir el motivo por número de partida[^\n]+"editar_borrador":true,"evidencia":[^\n]+"material":\{"partida":1,"motivo":"falta de personal capacitado"\}[^\n]+nunca pongas `evidencia` dentro de `material`/u);
  assert.match(prompt.split('## Variables de BuilderBot')[0], /Prioridad: buscar otros lotes por número de partida[^\n]+"intencion":"BUSCAR_LOTES","partida":2,"evidencia":"Cambia lote partida dos"[^\n]+No uses `aclarar: "partida"`[^\n]+No uses `editar_borrador` ni `avance_cierre.material` para abrir la lista/u);
  assert.match(contract, /«Partida dos» identifica `partida: 2`; no uses `aclarar: "partida"`/u);
  const combinedRule = prompt.split('\n').find(line => line.startsWith('**Prioridad: corregir juntos los conformes'));
  const sample = JSON.parse(combinedRule.match(/`(\{"reporte_cierre":.*?\})`/u)[1]).reporte_cierre;
  assert.equal(sample.terminado.conformes, 17);
  assert.equal(sample.reposicion.intencion, 'CORREGIR_CANTIDAD_REPOSICION_REGISTRADA');
  assert.equal(sample.reposicion.cantidad, 1);
  assert.deepEqual(Object.keys(sample.reposicion), ['intencion', 'producto', 'cantidad', 'evidencia']);
  assert.match(contract, /«Sí, las repuse, pero no recuerdo el lote»[^\n]*"intencion":"DECIDIR_REPOSICION","confirmacion_reposicion":true/u);
});

test('WMS classifier prioritizes a new replenishment over a lookup for its missing lot', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const priority = prompt.split('## Variables de BuilderBot')[0];
  assert.match(priority, /nuevo reporte de una búsqueda de lote[^\n]*sin dejar su cantidad en duda[^\n]*REGISTRAR_REPOSICION[^\n]*aun si pide ayuda para cotejar el lote/u);
});

test('C03 logs 23824 and 23854: a material recount is neither a draft edit nor a lot query', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const priority = prompt.split('## Variables de BuilderBot')[0];
  const rule = priority.split('**Conteo no decidido en un cierre.**')[1]
    ?.split(/\r?\n\r?\n\*\*/u)[0];
  assert.ok(rule);
  const message = 'Volví a mirar y no estoy seguro de cuántas tapas cambié. Todavía no anotes un número; voy a contarlas otra vez.';
  const line = rule.split(/\r?\n/u).find(value => value.startsWith('`{"kw":"g0m@s"'));
  assert.ok(line);
  const envelope = JSON.parse(line.slice(1, -1));
  assert.equal(envelope['@ction'], 'CERRAR_ORDEN_PRODUCCION');
  for (const key of ['body', 'text', 'query']) assert.equal(envelope[key], message);
  assert.deepEqual(envelope.params, {
    avance_materiales: { intencion: 'CANTIDAD_REPOSICION_POR_VERIFICAR', producto: 'tapas', evidencia: message },
  });
  assert.match(rule, /objeto de la duda, no el verbo[^\n]*«reponer»[^\n]*«cambiar»/u);
  assert.match(rule, /Solo una duda sobre cuántas unidades del producto terminado quedaron conformes[^\n]*"aclarar":"conteo_conformes"/u);
  assert.match(rule, /Si la duda es solo sobre el lote[^\n]*`BUSCAR_LOTES`/u);
  assert.match(rule, /Si afirma una cantidad inequívoca[^\n]*registro o corrección/u);
  assert.match(rule, /Si no puedes identificar el objeto o el turno mezcla la duda[^\n]*`aclarar: "campo"`[^\n]*sin cambiar datos/u);
  assert.match(rule, /No uses `MODO_CHARLA`/u);
  assert.equal(prompt.match(/\*\*Conteo no decidido en un cierre\.\*\*/gu)?.length, 1);
  assert.equal(prompt.match(/"intencion":"CANTIDAD_REPOSICION_POR_VERIFICAR"/gu)?.length, 1);
  assert.match(prompt, /Si el conteo sigue en duda, aplica «Conteo no decidido en un cierre»/u);
  assert.doesNotMatch(prompt, /«ocho o nueve, no sé» usa `aclarar: "conteo_conformes"`/u);
});

test('log 23830: the split inquiry is a nested picking intent, not a webhook action', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const line = prompt.split(/\r?\n/u).find(value => value.startsWith('`{"kw":"g0m@s"')
    && value.includes('"tipo":"CONSULTAR_REPARTO"'));
  assert.ok(line);
  const envelope = JSON.parse(line.slice(1, -1));
  assert.equal(envelope['@ction'], 'CONFIRMAR_MATERIALES_PRODUCCION');
  assert.deepEqual(Object.keys(envelope.params), ['intencion_alistamiento']);
  const { tipo, partida, evidencia } = envelope.params.intencion_alistamiento;
  assert.equal(tipo, 'CONSULTAR_REPARTO');
  assert.equal(partida, 3);
  assert.ok(envelope.body.includes(evidencia));
  assert.equal(envelope.body, envelope.text);
  assert.equal(envelope.body, envelope.query);
});

test('logs 23834 and 23842: let the WMS resolve context for a lot query with no explicit phase', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const priority = prompt.split('**Prioridad: consulta de lote de un insumo sin mencionar el flujo.**')[1]
    ?.split('**Prioridad en cierre:')[0];
  assert.ok(priority);
  assert.match(priority, /El WMS recupera la fase vigente del mismo operador/u);
  assert.match(priority, /No uses `MODO_CHARLA` solo porque falte la fase/u);
  assert.match(priority, /CONFIRMAR_MATERIALES_PRODUCCION[^\n]*OTRO_LOTE[^\n]*CERRAR_ORDEN_PRODUCCION[^\n]*BUSCAR_LOTES/u);
  assert.match(priority, /Si el mensaje menciona explícitamente ambos flujos sin distinguir cuál[^\n]*pregunta sin enviar una acción operativa/u);
  const line = priority.split(/\r?\n/u).find(value => value.startsWith('`{"kw":"g0m@s"'));
  assert.ok(line);
  const envelope = JSON.parse(line.slice(1, -1));
  assert.equal(envelope['@ction'], 'CONSULTAR_LOTES_INSUMO');
  assert.equal(envelope.body, envelope.text);
  assert.equal(envelope.body, envelope.query);
  assert.deepEqual(envelope.params, { consulta_lotes_insumo: { producto: 'gomas', evidencia: envelope.body } });
  assert.match(prompt, /## Acciones vigentes[\s\S]*### CONSULTAR_LOTES_INSUMO \| media[\s\S]*no son motivo de `MODO_CHARLA`/u);
  assert.match(priority, /tapas blancas[^\n]*usa la consulta neutral si no menciona la fase/u);
});

test('dispatch prompt keeps an ordinary declaration separate from review, discard and final confirmation', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const lines = prompt.split(/\r?\n/u);
  const review = lines.find(line => line.startsWith('`{"kw":"g0m@s"')
    && line.includes('"tipo":"REVISAR_BORRADOR"'));
  const envelope = JSON.parse(review.slice(1, -1));
  assert.equal(envelope['@ction'], 'CONFIRMAR_DESPACHO_SIIGO');
  assert.deepEqual(Object.keys(envelope.params), ['intencion_embalaje']);
  assert.deepEqual(Object.keys(envelope.params.intencion_embalaje), ['tipo', 'evidencia']);
  assert.match(envelope.body, /ID 3Q-19/u);
  assert.ok(envelope.body.includes(envelope.params.intencion_embalaje.evidencia));
  assert.equal(envelope.body, envelope.text);
  assert.equal(envelope.body, envelope.query);
  const declaration = lines.find(line => line.startsWith('**Cuando el operario declara qué embalaje usó'));
  assert.match(declaration, /`params: \{\}` y el texto actual literal/u);
  assert.match(declaration, /Solo `REVISAR_BORRADOR` si el turno pide abrir o ver la revisión e incluye un ID explícito/u);
  assert.match(prompt, /`DESCARTAR_BORRADOR`:[^\n]+copia el mensaje actual literal y completo/iu);
  assert.match(prompt, /la confirmación final requiere un mensaje separado con el consentimiento literal/u);
});

test('D03 prompt separates reporting the physical discrepancy, checking the lot, and confirming the shipment', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const line = prompt.split(/\r?\n/u).find(row => row.includes('"tipo":"REPORTAR_DISCREPANCIA"'));
  const params = JSON.parse(line.match(/`params: (\{.*\})`/u)[1]);
  const intent = params.intencion_embalaje;
  assert.equal(intent.ubicacion, 'D24');
  assert.equal(intent.lote, 'DEMO-MAPA-D24-00040-CMV');
  assert.ok(intent.evidencia.includes(intent.lote));
  assert.equal(Object.hasOwn(intent, 'caja_anterior'), false);
  assert.match(prompt, /Primero va el reporte aunque diga todos los datos\.[^\n]+nunca se confirma la salida/u);
});
