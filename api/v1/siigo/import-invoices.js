const crypto = require('crypto');
const { cors, requireRole, requireCapability } = require('../../_lib/auth');
const { CAPABILITIES } = require('../../_lib/capabilities');
const { query } = require('../../_lib/db');
const { siigoGet } = require('../../_lib/siigo.service');
const {
  importInvoice,
  cancelImportedInvoice,
  invoiceSignature,
} = require('../../_lib/siigo.invoice-import');
const {
  issuesDueForRetry,
  recordInvoiceIssue,
  resolveInvoiceIssue,
} = require('../../_lib/siigo.invoice-issues');
const { inventoryLines } = require('../../_lib/siigo.invoice-lines');
const { ensureInvoiceCustomer } = require('../../_lib/siigo.terceros');

async function syncCustomer(invoice) {
  try {
    await ensureInvoiceCustomer(invoice);
  } catch (err) {
    console.error('[siigo/import-invoices] cliente', invoice?.customer?.identification, err.message);
  }
}

const SHARED_SANDBOX_USERNAME = 'sandbox@siigoapi.com';
const DEFAULT_TEST_PREFIX = 'WMSQA260721';
const PAGE_SIZE = 50;
const MAX_INCREMENTAL_PAGES = 10;
const MAX_SANDBOX_PAGES = 3;
const COMPLETED_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Real operation starts on this date; earlier invoices never become dispatches.
const IMPORT_START_DATE = String(process.env.SIIGO_IMPORT_START_DATE || '2026-10-05').trim();

// Apagada salvo SIIGO_IMPORT_ENABLED=true: sin inventario ni equivalencias la
// importación crearía despachos de todas las facturas. Apagada no mueve el cursor.
function importEnabled() {
  return String(process.env.SIIGO_IMPORT_ENABLED || '').trim().toLowerCase() === 'true';
}

function importStartIso() {
  return new Date(`${IMPORT_START_DATE}T00:00:00${process.env.SIIGO_TIMEZONE_OFFSET || '-05:00'}`).toISOString();
}

function isBeforeImportStart(invoice) {
  const date = String(invoice?.date || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date < IMPORT_START_DATE;
}

function isSharedSandbox() {
  return String(process.env.SIIGO_USERNAME || '').toLowerCase() === SHARED_SANDBOX_USERNAME;
}

function testPrefix() {
  return String(process.env.SIIGO_TEST_PREFIX || DEFAULT_TEST_PREFIX).trim().toUpperCase();
}

function requestedIds(req) {
  const values = Array.isArray(req.body?.invoice_ids)
    ? req.body.invoice_ids
    : (req.body?.invoice_id ? [req.body.invoice_id] : []);
  return [...new Set(values.map(value => String(value || '').trim()).filter(Boolean))];
}

function validateSandboxInvoice(invoice) {
  if (!isSharedSandbox()) return;
  const prefix = testPrefix();
  const codes = (invoice.items || []).map(item => String(item.code || '').toUpperCase());
  if (!codes.length || codes.some(code => !code.startsWith(prefix))) {
    throw Object.assign(new Error(`En sandbox solo se importan facturas con productos ${prefix}`), { status: 400 });
  }
}

async function fetchByIds(ids) {
  const invoices = [];
  for (const id of ids) {
    invoices.push(await siigoGet(`/v1/invoices/${encodeURIComponent(id)}`, {
      entidad: 'factura_importada',
    }));
  }
  return invoices;
}

// SIIGO ignores updated_start on /v1/invoices, so the window is requested by
// invoice date. It starts two days before the cursor (invoices are sometimes
// registered with an earlier date) and never before the go-live date. Invoices
// that already became a dispatch are skipped; changes to them are handled by
// the pending reconciliation.
function localDate(ms) {
  const offset = String(process.env.SIIGO_TIMEZONE_OFFSET || '-05:00');
  const [, sign, hours, minutes] = offset.match(/([+-])(\d{2}):?(\d{2})/) || [null, '-', '05', '00'];
  const shift = (sign === '-' ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60 * 1000;
  return new Date(ms + shift).toISOString().slice(0, 10);
}

async function fetchIncremental(since) {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) {
    throw Object.assign(new Error('Cursor de facturas invalido'), { status: 400 });
  }
  const windowStart = localDate(sinceMs - 2 * 24 * 60 * 60 * 1000);
  const dateStart = windowStart < IMPORT_START_DATE ? IMPORT_START_DATE : windowStart;
  // SIIGO excluye el día de date_end: sin sumar uno no entrarían las de hoy.
  const dateEnd = localDate(Date.now() + 24 * 60 * 60 * 1000);
  const imported = new Set((await query(
    `SELECT siigo_invoice_id FROM despachos
      WHERE siigo_invoice_id IS NOT NULL AND creado_en >= DATE_SUB(NOW(), INTERVAL 45 DAY)`
  )).map(row => String(row.siigo_invoice_id)));
  const invoices = [];
  const maxPages = isSharedSandbox() ? MAX_SANDBOX_PAGES : MAX_INCREMENTAL_PAGES;
  for (let page = 1; page <= maxPages; page++) {
    const response = await siigoGet('/v1/invoices', {
      params: { date_start: dateStart, date_end: dateEnd, page, page_size: PAGE_SIZE },
      entidad: 'factura_importada',
      logResponse: false,
    });
    const results = response?.results ?? (Array.isArray(response) ? response : []);
    if (!results.length) break;
    for (const summary of results) {
      if (summary?.annulled === true || !summary?.id) continue;
      if (isBeforeImportStart(summary) || imported.has(String(summary.id))) continue;
      if (isSharedSandbox()) {
        const codes = (summary.items || []).map(item => String(item.code || '').toUpperCase());
        if (!codes.some(code => code.startsWith(testPrefix()))) continue;
      }
      invoices.push(await siigoGet(`/v1/invoices/${encodeURIComponent(summary.id)}`, {
        entidad: 'factura_importada',
      }));
    }
    const totalPages = Number(response?.pagination?.total_pages || 0);
    if (results.length < PAGE_SIZE || (totalPages && page >= totalPages)) break;
  }
  return invoices;
}

async function getCursor() {
  const rows = await query(`SELECT valor FROM siigo_config WHERE clave = 'invoices_import_cursor' LIMIT 1`);
  return rows[0]?.valor || new Date(Date.now() - 15 * 60 * 1000).toISOString();
}

async function setCursor(value) {
  await query(
    `INSERT INTO siigo_config (clave, valor)
     VALUES ('invoices_import_cursor', ?)
     ON DUPLICATE KEY UPDATE valor = VALUES(valor), actualizado_en = NOW()`,
    [value]
  );
}

async function getConfigValue(key) {
  const rows = await query(`SELECT valor FROM siigo_config WHERE clave = ? LIMIT 1`, [key]);
  return rows[0]?.valor || null;
}

async function setConfigValue(key, value) {
  await query(
    `INSERT INTO siigo_config (clave, valor)
     VALUES (?, ?)
     ON DUPLICATE KEY UPDATE valor = VALUES(valor), actualizado_en = NOW()`,
    [key, value]
  );
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function cronUser(req) {
  const expected = process.env.CRON_SECRET;
  const auth = String(req.headers?.authorization || '');
  const received = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!expected) throw Object.assign(new Error('CRON_SECRET no configurado'), { status: 500 });
  if (!safeEqual(received, expected)) throw Object.assign(new Error('Cron no autorizado'), { status: 401 });
  const users = await query(
    `SELECT u.id, u.nombre, u.email, r.nombre AS rol
     FROM usuarios u
     JOIN roles r ON r.id = u.rol_id
     WHERE u.activo = 1 AND LOWER(r.nombre) IN ('admin', 'supervisor')
     ORDER BY LOWER(r.nombre) = 'admin' DESC, u.id ASC
     LIMIT 1`
  );
  if (!users.length) throw Object.assign(new Error('No hay usuario de sistema para importar facturas'), { status: 500 });
  return users[0];
}

// Revisa los pendientes por turnos: cada corrida sigue donde quedó la anterior
// y vuelve al inicio, para que ninguno quede siempre fuera del límite.
async function nextPendingBatch(afterId) {
  return query(
    `SELECT id, siigo_invoice_id, siigo_invoice_name
     FROM despachos
     WHERE estado IN ('picking', 'borrador') AND siigo_invoice_id IS NOT NULL AND id > ?
     ORDER BY id ASC
     LIMIT 20`,
    [afterId]
  );
}

async function reconcilePending(user, excludedIds = new Set()) {
  const afterId = Number(await getConfigValue('invoices_pending_reconcile_after_id')) || 0;
  let pending = await nextPendingBatch(afterId);
  if (!pending.length && afterId) pending = await nextPendingBatch(0);
  const lastId = pending.length ? pending[pending.length - 1].id : 0;
  if (lastId !== afterId) await setConfigValue('invoices_pending_reconcile_after_id', String(lastId));
  const results = [];
  for (const dispatch of pending) {
    if (excludedIds.has(String(dispatch.siigo_invoice_id))) continue;
    try {
      const invoice = await siigoGet(`/v1/invoices/${encodeURIComponent(dispatch.siigo_invoice_id)}`, {
        entidad: 'factura_reconciliada',
        entidad_id: dispatch.id,
      });
      validateSandboxInvoice(invoice);
      if (invoice.annulled === true) {
        results.push(await cancelImportedInvoice(
          dispatch.siigo_invoice_id,
          `Factura ${dispatch.siigo_invoice_name} anulada en SIIGO; reserva liberada`
        ));
      } else {
        await syncCustomer(invoice);
        results.push(await importInvoice(invoice, user.id));
      }
    } catch (err) {
      const status = err.response?.status || err.status;
      if (status === 404) {
        results.push(await cancelImportedInvoice(
          dispatch.siigo_invoice_id,
          `Factura ${dispatch.siigo_invoice_name} eliminada en SIIGO; reserva liberada`
        ));
      } else if (status === 400) {
        // IDs from a previous SIIGO account (e.g. the sandbox) are rejected with
        // 400 and must not freeze the import cursor.
        results.push({ status: 'skipped', id: dispatch.id, siigo_invoice_id: dispatch.siigo_invoice_id, reason: 'factura_no_existe_en_cuenta' });
      } else {
        results.push({
          status: 'error',
          id: dispatch.id,
          siigo_invoice_id: dispatch.siigo_invoice_id,
          error: err.message,
        });
      }
    }
  }
  return results;
}

async function ensureDispatchIssuesTable() {
  await query(
    `CREATE TABLE IF NOT EXISTS despacho_novedades (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       despacho_id INT UNSIGNED NOT NULL,
       tipo VARCHAR(30) NOT NULL,
       cantidad DECIMAL(15,4) NOT NULL DEFAULT 0,
       motivo TEXT NULL,
       estado VARCHAR(20) NOT NULL DEFAULT 'ABIERTA',
       usuario_id INT UNSIGNED NULL,
       creado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       resuelto_en DATETIME NULL,
       INDEX idx_despacho_novedades_despacho (despacho_id),
       INDEX idx_despacho_novedades_estado (estado)
     )`
  );
}

async function addCompletedIssue(dispatch, type, quantity, reason, userId) {
  const existing = await query(
    `SELECT id FROM despacho_novedades
     WHERE despacho_id = ? AND tipo = ? AND estado = 'ABIERTA'
     LIMIT 1`,
    [dispatch.id, type]
  );
  if (existing.length) return false;
  await query(
    `INSERT INTO despacho_novedades
       (despacho_id, tipo, cantidad, motivo, estado, usuario_id, creado_en)
     VALUES (?, ?, ?, ?, 'ABIERTA', ?, NOW())`,
    [dispatch.id, type, Math.max(Number(quantity || 0), 0), reason, userId]
  );
  return true;
}

function signatureQuantity(signature) {
  return signature.reduce((sum, [, quantity]) => sum + Number(quantity || 0), 0);
}

async function reconcileCompleted(user, invoiceIds = [], cachedInvoices = new Map()) {
  await ensureDispatchIssuesTable();
  const ids = [...new Set(invoiceIds.map(value => String(value || '').trim()).filter(Boolean))];
  const idFilter = ids.length ? ` AND d.siigo_invoice_id IN (${ids.map(() => '?').join(',')})` : '';
  const dispatches = await query(
    `SELECT d.id, d.numero, d.siigo_invoice_id, d.siigo_invoice_name
     FROM despachos d
     WHERE d.estado = 'despachado' AND d.siigo_invoice_id IS NOT NULL
       AND d.despachado_en >= DATE_SUB(NOW(), INTERVAL 30 DAY)
       ${idFilter}
     ORDER BY d.despachado_en DESC
     LIMIT 50`,
    ids
  );
  const results = [];
  for (const dispatch of dispatches) {
    try {
      const invoice = cachedInvoices.get(String(dispatch.siigo_invoice_id))
        || await siigoGet(`/v1/invoices/${encodeURIComponent(dispatch.siigo_invoice_id)}`, {
          entidad: 'factura_completada_reconciliada',
          entidad_id: dispatch.id,
        });
      validateSandboxInvoice(invoice);
      if (invoice.annulled === true) {
        const created = await addCompletedIssue(
          dispatch,
          'FACTURA_ANULADA',
          0,
          `La factura ${dispatch.siigo_invoice_name} fue anulada despues del despacho; stock no modificado`,
          user.id
        );
        results.push({ status: created ? 'alert_created' : 'alert_exists', id: dispatch.id, type: 'FACTURA_ANULADA' });
        continue;
      }

      const localItems = await query(
        `SELECT p.siigo_code, di.cantidad_des AS cantidad_sol, di.precio_unitario,
                di.descuento, di.bodega_siigo_id
         FROM despacho_items di
         JOIN productos p ON p.id = di.producto_id
         WHERE di.despacho_id = ?`,
        [dispatch.id]
      );
      const local = invoiceSignature(localItems);
      const remote = invoiceSignature(inventoryLines(invoice.items));
      if (JSON.stringify(local) !== JSON.stringify(remote)) {
        const created = await addCompletedIssue(
          dispatch,
          'FACTURA_MODIFICADA',
          Math.abs(signatureQuantity(local) - signatureQuantity(remote)),
          `La factura ${dispatch.siigo_invoice_name} cambio despues del despacho; requiere conciliacion manual`,
          user.id
        );
        results.push({ status: created ? 'alert_created' : 'alert_exists', id: dispatch.id, type: 'FACTURA_MODIFICADA' });
      }
    } catch (err) {
      const status = err.response?.status || err.status;
      if (status === 404) {
        const created = await addCompletedIssue(
          dispatch,
          'FACTURA_ELIMINADA',
          0,
          `La factura ${dispatch.siigo_invoice_name} fue eliminada despues del despacho; stock no modificado`,
          user.id
        );
        results.push({ status: created ? 'alert_created' : 'alert_exists', id: dispatch.id, type: 'FACTURA_ELIMINADA' });
      } else if (status === 400) {
        results.push({ status: 'skipped', id: dispatch.id, reason: 'factura_no_existe_en_cuenta' });
      } else {
        results.push({ status: 'error', id: dispatch.id, error: err.message });
      }
    }
  }
  return results;
}

// Importa una factura y mantiene su novedad: la registra si falla y la
// resuelve si entra. `tracked` indica que el fallo quedó guardado.
async function importAndTrack(invoice, user) {
  try {
    validateSandboxInvoice(invoice);
    // Solo envíos o productos que no mueven inventario: no hay nada que despachar.
    if (invoice?.items?.length && !inventoryLines(invoice.items).length) {
      await resolveInvoiceIssue(invoice.id, { userId: user.id }).catch(() => {});
      return { status: 'ignored', siigo_invoice_id: invoice.id, siigo_invoice_name: invoice.name, reason: 'no_mueve_inventario' };
    }
    await syncCustomer(invoice);
    const result = await importInvoice(invoice, user.id);
    await resolveInvoiceIssue(invoice.id, { userId: user.id }).catch(() => {});
    return result;
  } catch (err) {
    const tracked = await recordInvoiceIssue(invoice, err).catch(() => false);
    return {
      status: 'error',
      siigo_invoice_id: invoice?.id || null,
      siigo_invoice_name: invoice?.name || null,
      error: err.message,
      tracked,
    };
  }
}

async function retryInvoiceById(invoiceId, user) {
  let invoice;
  try {
    [invoice] = await fetchByIds([invoiceId]);
  } catch (err) {
    const status = err.response?.status || err.status;
    if (status === 404 || status === 400) {
      const nota = status === 404 ? 'La factura fue eliminada en SIIGO' : 'La factura no existe en esta cuenta de SIIGO';
      await resolveInvoiceIssue(invoiceId, { userId: user.id, nota, estado: 'DESCARTADA' }).catch(() => {});
      return { status: 'discarded', siigo_invoice_id: invoiceId, reason: nota };
    }
    return { status: 'error', siigo_invoice_id: invoiceId, error: err.message, tracked: true };
  }
  if (invoice?.annulled === true) {
    await resolveInvoiceIssue(invoiceId, { userId: user.id, nota: 'La factura fue anulada en SIIGO', estado: 'DESCARTADA' }).catch(() => {});
    return { status: 'discarded', siigo_invoice_id: invoiceId, reason: 'anulada' };
  }
  return importAndTrack(invoice, user);
}

async function shouldReconcileCompleted(force) {
  if (force) return true;
  const last = Date.parse(await getConfigValue('invoices_completed_reconcile_at') || '');
  return !Number.isFinite(last) || Date.now() - last >= COMPLETED_RECONCILE_INTERVAL_MS;
}

module.exports = async (req, res) => {
  cors(res, 'GET,POST');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!['GET', 'POST'].includes(req.method)) {
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  try {
    const user = req.method === 'GET'
      ? await cronUser(req)
      : await requireCapability(req, CAPABILITIES.SIIGO_POLL);
    const ids = requestedIds(req);
    const startedAt = new Date();
    const requestedSince = String(req.body?.updated_start || req.query?.updated_start || await getCursor());
    const startIso = importStartIso();
    const since = Date.parse(requestedSince) < Date.parse(startIso) ? startIso : requestedSince;
    const enabled = importEnabled();
    const invoices = ids.length ? await fetchByIds(ids) : (enabled ? await fetchIncremental(since) : []);
    const results = [];

    for (const invoice of invoices) {
      results.push(await importAndTrack(invoice, user));
    }

    const processedIds = new Set(invoices.map(invoice => String(invoice?.id || '')).filter(Boolean));
    // Las facturas con novedad abierta se reintentan solas cada pocos minutos:
    // al sincronizar el producto faltante, la factura pasa sin intervención.
    const retried = [];
    for (const invoiceId of (enabled ? await issuesDueForRetry(processedIds).catch(() => []) : [])) {
      processedIds.add(invoiceId);
      retried.push(await retryInvoiceById(invoiceId, user));
    }
    const importResults = [...results, ...retried];
    results.push(...retried);
    results.push(...await reconcilePending(user, processedIds));

    const forceCompleted = req.body?.reconcile_completed === true
      || req.query?.reconcile_completed === 'true';
    let completedReconciliation = [];
    if (await shouldReconcileCompleted(forceCompleted)) {
      const cachedInvoices = new Map(
        invoices.filter(invoice => invoice?.id).map(invoice => [String(invoice.id), invoice])
      );
      completedReconciliation = await reconcileCompleted(user, ids, cachedInvoices);
      if (!completedReconciliation.some(result => result.status === 'error')) {
        await setConfigValue('invoices_completed_reconcile_at', new Date().toISOString());
      }
    }

    // Una factura con error ya no frena a las demás: queda registrada como
    // novedad (visible y reintentable), así que el cursor puede avanzar. Solo
    // se retiene si un error no pudo registrarse, para no perder la factura.
    if (enabled && !ids.length && !importResults.some(result => result.status === 'error' && !result.tracked)) {
      await setCursor(startedAt.toISOString());
    }
    const errors = results.filter(result => result.status === 'error').length
      + completedReconciliation.filter(result => result.status === 'error').length;
    const count = (status) => importResults.filter(result => result.status === status).length;
    console.log(`[siigo/import-invoices] ${ids.length ? 'targeted' : 'incremental'} since=${ids.length ? '-' : since}`
      + ` fetched=${invoices.length} retried=${retried.length} created=${count('created')} updated=${count('updated')}`
      + ` converted=${count('converted')} duplicates=${count('duplicate')} cancelled=${count('cancelled')}`
      + ` novedades=${count('error')}`
      + importResults.filter(result => result.status === 'error')
        .map(result => ` | ${result.siigo_invoice_name || result.siigo_invoice_id}: ${result.error}`).join(''));
    return res.status(errors ? 207 : 200).json({
      ok: errors === 0,
      data: {
        enabled,
        mode: ids.length ? 'targeted' : 'incremental',
        since: ids.length ? null : since,
        fetched: invoices.length,
        created: results.filter(result => result.status === 'created').length,
        updated: results.filter(result => result.status === 'updated').length,
        converted: results.filter(result => result.status === 'converted').length,
        duplicates: results.filter(result => result.status === 'duplicate').length,
        cancelled: results.filter(result => result.status === 'cancelled').length,
        errors,
        results,
        completed_reconciliation: completedReconciliation,
      },
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ ok: false, error: err.message });
    console.error('[siigo/import-invoices]', err.message);
    return res.status(500).json({ ok: false, error: 'Error importando facturas desde SIIGO' });
  }
};

module.exports.retryInvoiceById = retryInvoiceById;
