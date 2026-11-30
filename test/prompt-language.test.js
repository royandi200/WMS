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
});

test('WMS classifier prompt keeps replenishment replies separate from draft edits', () => {
  const prompt = readFileSync(resolve(__dirname, '../docs/Prompt WMS.txt'), 'utf8');
  const contract = prompt.split('**Contrato de reposición en el cierre (prioridad).**')[1]?.split('Obligatorios:')[0];
  assert.ok(contract);
  assert.match(contract, /nunca lo mezcles con `avance_materiales` ni con `materiales_repuestos`/u);
  assert.match(contract, /«No repuse material», «No repuse ningún insumo»[^\n]*`"params":\{\}`/u);
  assert.match(contract, /«No, esas tapas no las repuse»[^\n]*no invalida las reposiciones/u);
  assert.match(contract, /«No hay más»[^\n]*No lo conviertas en «no repuse material»/u);
  assert.match(contract, /no uses `merma_pt` ni `motivo_merma_pt`[^\n]*"intencion":"REPORTAR_DANO"/u);
  assert.match(contract, /"REGISTRAR_REPOSICION"[^\n]+propia `evidencia` literal/u);
  assert.match(contract, /"intencion":"BUSCAR_LOTES"[^\n]*nunca selecciona un lote/u);
});
