// =============================================================
// api/v1/webhook/builderbot.js — ÚNICO stack WMS × WhatsApp
// POST /api/v1/webhook/builderbot
// =============================================================
// Flujo BB Cloud:
//   BB Cloud → POST { info: "{aiResponse}", from: "{from}" }
//   Vercel procesa → responde 200 { ok:true, message:"...", mensaje:"..." }
//   BB Cloud lee {message} del HTTP response.
//   Se devuelven AMBOS campos para máxima compatibilidad.
// =============================================================
// Schema ordenes_produccion:
//   estado ENUM('PLANEADA','APROBADA','EN_PROCESO','CERRADA','CANCELADA')
// =============================================================
// Fixes aplicados:
//   [1]  SOLICITAR_DESPACHO         → id_item obligatorio
//   [2]  REPORTE_MERMA              → id_orden en notes kardex
//   [3]  EXCEPCION_PICKING          → lote_sugerido+lote_usado en system_logs
//   [4]  CONSULTAR_STOCK_*          → filtra tipo_producto MP/PT
//   [5]  GESTION_DEVOLUCION         → normaliza estado ENUM
//   [6]  CONSULTAR_STOCK_*          → v_stock_disponible, desglose FIFO
//   [7]  BOM query                  → insumo_id y producto_final_id correctos
//   [8]  roundQty()                 → corrige floating point en BOM
//   [9]  FLUJO PRODUCCIÓN 3 PASOS:
//        SOLICITAR_INICIO → verifica FIFO, encola, push WA supervisor
//        APROBAR          → reserva stock, push WA operario
//        CONFIRMAR        → descuenta stock + kardex CONSUMO_PRODUCCION
//  [10]  AVANCE_FASES               → ahora actualiza columna `fase` + appends notas
//  [11]  SOLICITAR_CIERRE_PRODUCCION → valida estado EN_PROCESO antes de cerrar;
//                                      cantReal con Number() para evitar '0' falsy;
//                                      guarda codigo_orden en payload para WA
//  [12]  AVANCE_FASES               → valida estado EN_PROCESO; logSystemEvent;
//                                      mensaje incluye codigo_orden
//  [13]  pushWA                     → corrige hostname, path, header y body según
//                                      API real de BuilderBot Cloud v2:
//                                      hostname: app.builderbot.cloud
//                                      path: /api/v2/{BOT_ID}/messages
//                                      header: x-api-builderbot
//                                      body: { number, messages: { content } }
//  [14]  getSupervisorPhone         → excluye usuarios bot (@wa.bot) para que nunca
//                                      se elija un bot como supervisor;
//                                      prioriza rol Supervisor sobre Admin;
//        pushWA                     → sanitiza número: elimina +, espacios y guiones
//                                      antes de enviar a BB Cloud
//  [15]  LOGGING DETALLADO:
//        getSupervisorPhone → loguea todos los candidatos encontrados en BD y el
//                             teléfono final seleccionado (o null si no hay ninguno)
//        pushWA             → loguea número sanitizado, URL destino, body enviado
//                             y respuesta completa de BB Cloud (status + body)
//        Flujos de solicitud → loguea supPhone antes del if para ver si es null
//  [16]  pushWA ASYNC:
//        Convertida a async con Promise — ya no es fire-and-forget.
//        Todos los pushWA en handlers usan await para que Vercel espere
//        la respuesta de BB Cloud antes de cerrar la función.
//        Esto corrige el bug donde Vercel mataba el proceso antes de que
//        la petición HTTP a BB Cloud terminara.
//  [17]  INTERCEPTOR LENGUAJE NATURAL:
//        parsearAprobacionNatural() detecta antes del switch si el texto
//        libre del mensaje contiene intención de aprobar/rechazar con un
//        código REQ-XXXXXX, y reencamina action/params automáticamente.
//        Patrones: apruebo, aprobar, autorizo, sí/si apruebo, ok apruebo,
//        rechazo, rechazar, no apruebo, denegar + REQ-XXXXXX (case-insensitive).
//        Mensaje WA al supervisor simplificado:
//        "Responde *apruebo REQ-xxx* o *rechazo REQ-xxx*"
//        en los tres flujos: SOLICITAR_INICIO_PRODUCCION,
//        SOLICITAR_CIERRE_PRODUCCION y SOLICITAR_DESPACHO.
//  [18]  MENSAJE POST-APROBACIÓN AL OPERARIO (lenguaje natural):
//        En executeApprovedPayload → SOLICITAR_INICIO_PRODUCCION,
//        reemplaza la instrucción técnica cruda:
//          "CONFIRMAR_MATERIALES_PRODUCCION con id_orden: X"
//        por lenguaje natural que el LLM del operario puede procesar:
//          "Cuando tengas los insumos listos, responde:
//           confirmo materiales orden X"
//        Esto evita que el operario tenga que recordar el nombre exacto
//        del comando y permite que BB Cloud lo interprete correctamente.
//  [19]  FIX RBAC getOrCreateBotUser:
//        Buscaba SOLO por email phone@wa.bot → supervisor que respondía
//        desde WhatsApp era registrado como ghost Operario, bloqueando RBAC.
//        Fix: primero busca por `telefono` en usuarios reales (activos, no
//        bots); sólo si no hay match crea/retorna el ghost bot.
// =============================================================
const { createConnection: DB } = require('../../_lib/db');
const { draftQuantitySummary } = require('../../_lib/quantity-totals');
const { currentUserText } = require('../../_lib/builderbot-user-text');
const { productionRequestIntent, productionDestinationReply,
  contextualProductionReply } = require('../../_lib/stock-production-intent');
const { advanceProductionReleaseGuide, correctionFields,
  productionReleaseAffirmation, productionReleaseConfirmation, productionReleaseFollowup,
  productionReleaseSummary } = require('../../_lib/production-release-guide');
const { materialConfirmationInput } = require('../../_lib/material-confirmation-input');
const { additionalOperationInput, currentText } = require('../../_lib/additional-operation-input');
const { assertDraftEvidence, checkDraftFields, clarifyDraft, draftInputError } = require('../../_lib/builderbot-draft-input');
const {
  assertOperationalIntent, assertWasteReasonEvidence, isGenericWasteReason,
  publicOperationalError,
} = require('../../_lib/operational-intent-guard');
const https  = require('https');
const { randomUUID, timingSafeEqual } = require('crypto');
const { requireWebhookSecret } = require('../../_lib/auth');
const { CAPABILITIES, capabilityForAction, hasCapability } = require('../../_lib/capabilities');
const { loadUserRolesFromConnection } = require('../../_lib/user-roles');
const { confirmImportedDispatch } = require('../../_lib/dispatch-workflow');
const { confirmOutsourcingShipment } = require('../../_lib/outsourcing-workflow');
const { advanceDispatchPackaging, pendingDispatchPackagingDraft,
  clearDispatchPackagingDraft } = require('../../_lib/dispatch-packaging-guide');
const { createCustomerReturn, parseCustomerReturnReferences } = require('../../_lib/returns-workflow');
const { assertDocumentHasSameMessageInstruction } = require('../../_lib/document-message-policy');
const { assertApprovalActionSupported } = require('../../_lib/approval-policy');
const { reportWaste, parseWasteReferences } = require('../../_lib/waste-workflow');
const { advanceWasteGuide, finishDraft: finishWasteDraft, parseCauseReply,
  parseWasteMessage, pendingWasteDraft } = require('../../_lib/production-waste-guide');
const { releaseProductionOrder, confirmProductionMaterials } = require('../../_lib/production-workflow');
const { advanceProductionPick, structuredPickIntent, explicitPickChangeConfirmation,
  isPickCorrection, isPickReviewIntent, isPlainPickReview, isPickDialogueReply, isPickSplitInquiry,
  pickOptionNumber, pendingPickReview, pickedMaterial, previewPickSplit, recentPickNotificationReference } = require('../../_lib/production-pick-guide');
const {
  assertCustomerOrderEvidence,
  resolveProductionOrigin,
} = require('../../_lib/production-origin-evidence');
const { adjustProductionMaterials } = require('../../_lib/production-materials');
const {
  cancelProductionReplenishment,
  confirmProductionReplenishment,
  prepareProductionReplenishment,
} = require('../../_lib/production-replenishment');
const { closeProductionOrder } = require('../../_lib/production-close');
const { closedProductionMessage } = require('../../_lib/production-close-message');
const { advanceCloseGuide,
  closeOrderReference, finishDraft: finishCloseDraft, hasUncertainReplacementQuantity, isCloseFollowup,
  isNumberedCloseReasonEdit, isUncertainConformingCount, pendingCloseDraft, recoverNumberedReasonDraftEdit,
  unresolvedReplacementCountSubject } = require('../../_lib/production-close-guide');
const { groundedCloseCorrection } = require('../../_lib/production-close-correction');
const {
  hasProductionCloseIntent,
  normalizeProductionCloseParams,
  parseProductionCloseFromText: parseProductionCloseInput,
} = require('../../_lib/production-close-input');
const { workflowFlags } = require('../../_lib/feature-flags');
const { retiredActionMessage } = require('../../_lib/retired-flows');
const { formatPendingApprovals } = require('../../_lib/pending-approvals');
const { formatCapacityCheck, getEligibleStock } = require('../../_lib/manufacturing-capacity');
const { assertInternalProductionProduct } = require('../../_lib/product-modes');
const { resolveProductReference } = require('../../_lib/product-references');
const {
  balancesByMovement,
  paginateMessage,
  productionMaterialSummaries,
  productionUseSummaries,
  productionReservationSummaries,
} = require('../../_lib/traceability-presentation');
const { registerWarehouseDocumentDraft } = require('../../_lib/warehouse-document-intake');
const {
  downloadBuilderBotPdf,
  registerPurchaseOrderDocumentDraft,
} = require('../../_lib/purchase-order-document-intake');
const { nativePdfEvidence } = require('../../_lib/document-pdf-evidence');
const { detectDocumentTypeMarkers } = require('../../_lib/document-type-markers');
const { reconcileCustomerOrderId, reconcileCustomerOrderItemId } = require('../../_lib/customer-order-reference');
const { explicitReferences, reconcileProductionOrderId } = require('../../_lib/production-order-reference');
const { guideProductionReplenishment } = require('../../_lib/production-replenishment-guide');
const { listCustomerOrders } = require('../customer-orders');
const {
  listAvailablePurchaseOrderReceptions,
  listAvailableOutsourcingReceptions,
  purchaseOrderReceptionIdentifier,
  reviewPurchaseOrderDocumentDraft,
  confirmPurchaseOrderDocumentDraft,
  prepareReceptionFromPurchaseOrder,
  confirmReceptionFromWhatsApp,
  activeFinalReceptionPreview,
  recentlyDisplayedFinalReceptionPreview,
  findPurchaseOrder,
  prepareReceptionFromOutsourcing,
  confirmOutsourcingReceptionFromWhatsApp,
  validateOutsourcingReceiptDocument,
} = require('../../_lib/builderbot-reception');
const { buildPendingReceptionsMessage } = require('../../_lib/pending-receptions-message');
const { advanceGuidedReception, hasPendingSkuReview, hasSelectedGuidedSku,
  hasRecentReceptionContext, isReceptionCorrectionRequest, isReceptionContextualField,
  currentMessageText, skuReviewReply, documentMismatch, guidedReceptionResume } = require('../../_lib/builderbot-guided-reception');

// BB Cloud API token y Bot ID
const { recoverReceptionPreview } = require('../../_lib/reception-json-envelope');
const { declaresCloseReport, recoverCloseDraftReport } = require('../../_lib/production-close-json-envelope');
const { receptionPartidas } = require('../../_lib/reception-partidas');
const {
  preparationIntentFromText,
  typedReceptionReferences,
  noisySpokenReceptionConfirmationReference,
  preparationClarificationCandidate,
  purchaseOrderParamsFromText,
  confirmedPreparationReference,
  clarifiedPreparationReference,
} = require('../../_lib/typed-reception-reference');
const { dispatchConfirmationInput } = require('../../_lib/dispatch-confirmation-input');
const { formatWhatsAppMessage } = require('../../_lib/whatsapp-message');
const {
  buildIngressIdentity,
  claimIngress,
  completeIngress,
  failIngress,
} = require('../../_lib/builderbot-ingress-dedupe');
const {
  completeInboxEvent,
  createInboxEvent,
  failInboxEvent,
  markInboxDuplicate,
  startInboxProcessing,
} = require('../../_lib/builderbot-durable-inbox');
const BB_TOKEN  = process.env.BUILDERBOT_API_TOKEN || '';
const BB_BOT_ID = process.env.BUILDERBOT_BOT_ID || '';

function normalizeWhatsAppPhone(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (/^3\d{9}$/.test(digits)) return `57${digits}`;
  if (/^573\d{9}$/.test(digits)) return digits;
  return null;
}

function builderbotResponse(res, status, body) {
  const msg = formatWhatsAppMessage(body.mensaje || body.message || '');
  return res.status(status).json({
    ...body,
    message: msg,
    mensaje: msg,
    buttons: Array.isArray(body.buttons) ? body.buttons : [],
    context: body.context && typeof body.context === 'object' ? body.context : {},
  });
}

function parseBuilderBotInfo(rawBody, envelope) {
  const candidates = [
    rawBody.info,
    rawBody.aiResponse,
    rawBody.ai_response,
    rawBody.response,
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate === 'string') {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        if (envelope && declaresCloseReport(candidate)) {
          const recovered = recoverCloseDraftReport(candidate, rawBody);
          envelope.closeJson = recovered ? 'trailing-brace' : 'rejected';
          return recovered || {};
        }
        return recoverReceptionPreview(candidate, rawBody) || {};
      }
    }
    if (typeof candidate === 'object') return candidate;
  }

  return rawBody && typeof rawBody === 'object' ? rawBody : {};
}

function getUserText(rawBody, info) {
  return currentUserText(rawBody, info);
}

function getContractUserText(rawBody, info) {
  return currentUserText(rawBody, info, { allowParams: false });
}

const INCOMPLETE_RECEPTION_CONFIRMATION = /^\s*(?:s[ií][,.:]?\s+)?confirm(?:o|a|ar)\s*(?:(?:la\s+)?recepci[oó]n|(?:OC|IO)\s*(?:ID\s*)?\d+)?[.!?]*\s*$/iu;
const BUILDERBOT_MESSAGE_TIMESTAMP = /^\[(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4} \d{2}:\d{2}:\d{2}\]:\s*/u;

function incompleteReceptionAttempt(rawBody, info, rawText) {
  // BBC puede repetir el mensaje actual con nombre y hora dentro de info.body.
  // Solo este detector informativo usa las variantes del transporte; nunca
  // sirven para autorizar el cierre ni para reconstruir los ítems recibidos.
  const independent = [rawBody?.body, rawBody?.text, rawBody?.query]
    .find(value => typeof value === 'string' && value.trim()
      && !/^_event_document__[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(value.trim()));
  const candidates = independent ? [independent]
    : [info?.body, info?.text, info?.query, rawText];
  for (const value of candidates) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const utterance = currentMessageText(value)
      .replace(BUILDERBOT_MESSAGE_TIMESTAMP, '').trim();
    if (INCOMPLETE_RECEPTION_CONFIRMATION.test(utterance)) return utterance;
  }
  return null;
}

function isGreeting(text) {
  return /^(hola|buenas|buenos dias|buenos d[ií]as|buenas tardes|buenas noches|hello|hi)\b/i
    .test(String(text || '').trim());
}

function builderbotKw(info, rawBody) {
  return info.kw ||
         info.keyword ||
         rawBody.kw ||
         rawBody.keyword ||
         '';
}

function requireBuilderBotAccess(req, info, rawBody) {
  try {
    requireWebhookSecret(req);
    return;
  } catch (err) {
    const expectedKw = process.env.BUILDERBOT_KW || 'g0m@s';
    const receivedKw = builderbotKw(info, rawBody);
    if (receivedKw && expectedKw && safeKwEqual(receivedKw, expectedKw)) {
      return;
    }
    throw err;
  }
}

function safeKwEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && timingSafeEqual(left, right);
}

// ─────────────────────────────────────────────────────────────
// RBAC
// ─────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────
// [FIX 17] parsearAprobacionNatural
// Detecta en texto libre si el supervisor está aprobando o
// rechazando una solicitud, sin necesidad de comando exacto.
// Retorna { action, params } si lo detecta, o null si no.
// ─────────────────────────────────────────────────────────────
function parsearAprobacionNatural(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;

  const txt = rawText.trim().toLowerCase();

  // Extraer código REQ-XXXXXX (case-insensitive, con o sin guion)
  const matchReq = rawText.match(/REQ-\d{4,8}/i);
  if (!matchReq) return null;
  const idSolicitud = matchReq[0].toUpperCase();

  // Patrones de APROBACIÓN
  const patronesAprobacion = [
    /\baprueb[oa]\b/,
    /\baprobar\b/,
    /\bautorizo\b/,
    /\bautorizar\b/,
    /\bconfirmo\b/,
    /\bconfirmar\b/,
    /\bsi\s+aprueb[oa]\b/,
    /\bs[íi]\s+aprueb[oa]\b/,
    /\bsi\s+autorizo\b/,
    /\bs[íi]\s+autorizo\b/,
    /\bok\s+aprueb[oa]\b/,
    /\bproceder\b/,
    /\bprocede\b/,
    /\baprobado\b/,
    /\bautorizado\b/,
    /\bdar paso\b/,
    /\bvisto bueno\b/,
    /\bvb\b/,
  ];

  // Patrones de RECHAZO
  const patronesRechazo = [
    /\brechaz[oa]\b/,
    /\brechazar\b/,
    /\bno\s+aprueb[oa]\b/,
    /\bno\s+autorizo\b/,
    /\bdeneg[ao]\b/,
    /\bdenegar\b/,
    /\bcancelar\b/,
    /\bcancelo\b/,
    /\bno\s+procede\b/,
    /\brechazado\b/,
    /\bno\s+autorizado\b/,
  ];

  for (const patron of patronesAprobacion) {
    if (patron.test(txt)) {
      console.log(`[parsearAprobacionNatural] ✅ Detectada APROBACIÓN natural: "${rawText.slice(0,80)}" → id_solicitud="${idSolicitud}"`);
      return { action: 'APROBAR_SOLICITUD', params: { id_solicitud: idSolicitud } };
    }
  }

  for (const patron of patronesRechazo) {
    if (patron.test(txt)) {
      // Intentar extraer motivo: todo lo que viene después del REQ-xxx
      const motivoMatch = rawText.match(/REQ-\d{4,8}\s*[,\-–]?\s*(.+)/i);
      const motivo = motivoMatch ? motivoMatch[1].trim() : null;
      console.log(`[parsearAprobacionNatural] ❌ Detectado RECHAZO natural: "${rawText.slice(0,80)}" → id_solicitud="${idSolicitud}" motivo="${motivo}"`);
      return { action: 'RECHAZAR_SOLICITUD', params: { id_solicitud: idSolicitud, motivo } };
    }
  }

  return null;
}

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

function hasDispatchIntent(text) {
  return /\b(despach|envi|mandar|sacar|salida)\w*\b/i.test(String(text || ''));
}

async function triggerInvoiceImport() {
  const baseUrl = String(process.env.WMS_PUBLIC_URL || '').trim();
  const secret = String(process.env.CRON_SECRET || '').trim();
  if (!baseUrl || !secret) throw new Error('WMS_PUBLIC_URL o CRON_SECRET no configurado');
  const url = new URL('/api/v1/siigo/import-invoices', baseUrl);
  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 207) {
    throw new Error(payload.error || `Error HTTP ${response.status} al consultar Siigo`);
  }
  return payload;
}

function inferProductionCloseReasonFromText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const explicit = raw.match(/(?:por|porque|motivo|causa)\s+(.+)$/i);
  if (explicit) return explicit[1].trim();

  const clean = raw
    .replace(/^(?:motivo|causa|raz[oó]n)\s*[:\-]?\s*/i, '')
    .trim();
  if (!clean) return null;
  if (/^\d+(?:[.,]\d+)?\s*(?:und|unidad(?:es)?|uds?|u)?$/i.test(clean)) return null;
  if (/\b(?:OP|ORD|P)-[A-Z0-9-]+\b/i.test(clean)) return null;
  if (/\b(cerr|cierre|cerramos|finaliz|termin|producci[oó]n|produccion|conforme|resultante|merma)\w*\b/i.test(clean)) return null;
  if (clean.length < 4) return null;
  return clean;
}

function asObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function findRecentProductionCloseReason(db, from, orderId) {
  if (!from) return null;
  const [rows] = await db.execute(
    `SELECT payload
     FROM webhook_logs
     WHERE from_phone = ?
       AND created_at >= DATE_SUB(NOW(), INTERVAL 20 MINUTE)
     ORDER BY created_at DESC
     LIMIT 12`,
    [from]
  ).catch(() => [[]]);

  for (const row of rows) {
    const payload = asObject(row.payload);
    const info = parseBuilderBotInfo(payload);
    const action = info['@ction'] || info.action || payload['@ction'] || payload.action || '';
    const params = normalizeOperationalParams(action, info.params || {});
    const rawText = getUserText(payload, info);

    if (params.motivo_merma || params.motivo) return params.motivo_merma || params.motivo;

    const parsedClose = parseProductionCloseInput(rawText);
    if (parsedClose?.params?.motivo_merma) {
      if (!orderId || parsedClose.params.id_orden === String(orderId).toUpperCase()) {
        return parsedClose.params.motivo_merma;
      }
    }

    const inferred = inferProductionCloseReasonFromText(rawText);
    if (inferred && (action === 'CERRAR_ORDEN_PRODUCCION' || action === 'SOLICITAR_CIERRE_PRODUCCION' || action === 'MODO_CHARLA' || action === 'UNKNOWN' || !action)) {
      return inferred;
    }
  }

  return null;
}

async function findContextualReceptionPreparationReference(db, from, rawText, { action, params } = {}) {
  if (!from) return null;
  const shortYes = /^(?:SI|SÍ|CORRECTO|EXACTO|ASÍ ES)[.!]?$/iu
    .test(String(rawText || '').trim());
  const shortReference = String(rawText || '').trim().replace(/^(?:la|el)\s+/iu, '');
  const candidate = preparationClarificationCandidate(shortReference);
  const isPrep = ['PREPARAR_RECEPCION_OC', 'PREPARAR_RECEPCION_MAQUILA'].includes(action);
  const inputId = action === 'PREPARAR_RECEPCION_MAQUILA' ? params?.orden_maquila_id : params?.orden_compra_id;
  const modelId = isPrep ? Number(inputId) : 0;
  const hasModelId = Number.isSafeInteger(modelId) && modelId > 0;
  if (!shortYes && !candidate && !hasModelId) return null;
  const [rows] = await db.execute(
    `SELECT payload, response, action
       FROM webhook_logs
      WHERE from_phone = ? AND status = 'PROCESSED'
        AND created_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
      ORDER BY id DESC LIMIT 1`,
    [from]
  );
  const prior = rows[0];
  if (!prior) return null;
  const response = asObject(prior.response);
  if (prior.action === 'CONSULTAR_RECEPCIONES_PENDIENTES') {
    const { available_receptions: purchases, available_outsourcing_receptions: outsourcing } = response.context || {};
    const visible = [
      ...(Array.isArray(purchases) ? purchases : []).flatMap(row => {
        const kind = row?.reception_type === 'IN_OUT' ? 'IO'
          : row?.reception_type === 'INSUMOS_MP' ? 'OC' : null;
        return kind ? [{ kind, id: Number(row.purchase_order_id) }] : [];
      }),
      ...(Array.isArray(outsourcing) ? outsourcing : [])
        .map(row => ({ kind: 'MQ', id: Number(row?.outsourcing_order_id) })),
    ];
    if (candidate) {
      const positive = /^(?:O[\s.]*C|I[\s.]*O|M[\s.]*Q)/iu.test(shortReference);
      if (!positive && hasModelId) throw draftInputError('¿Cuál de las recepciones de la lista quieres abrir?');
      return positive && visible.some(row => row.kind === candidate.kind && row.id === candidate.id)
        ? candidate : null;
    }
    if (!hasModelId) return null;
    if (/^\s*[¿¡]?\s*no\b/iu.test(rawText)) {
      throw draftInputError('¿Cuál de las recepciones de la lista quieres abrir?');
    }
    const statedIds = String(rawText || '').match(/\d+/gu) || [];
    if (statedIds.length && (statedIds.length !== 1 || Number(statedIds[0]) !== modelId)) return null;
    const selection = params?.seleccion_recepcion;
    if (!statedIds.length && !selection) return null;
    if (selection) {
      checkDraftFields(selection, ['id', 'evidencia'], 'Indica solo el ID que quieres seleccionar.');
      if (selection.id !== modelId) return null;
      assertDraftEvidence(rawText, selection.evidencia);
    }
    const explicit = typedReceptionReferences(rawText);
    if (explicit.length > 1 || (explicit.length === 1 && explicit[0].id !== modelId)) return null;
    const matches = visible.filter(row => row.id === modelId && (!explicit.length || row.kind === explicit[0].kind));
    if (matches.length > 1) {
      throw draftInputError(`¿Te refieres a ${matches.map(row => `${row.kind} ID ${row.id}`).join(' o ')}?`);
    }
    const selected = matches[0];
    if (selected && (selected.kind === 'MQ') === (action === 'PREPARAR_RECEPCION_MAQUILA')) return selected;
    return null;
  }
  const payload = asObject(prior.payload);
  const previousUserText = getUserText(payload, parseBuilderBotInfo(payload));
  const previousBotMessage = response.message || response.mensaje;
  return confirmedPreparationReference(rawText, previousUserText, previousBotMessage)
    || clarifiedPreparationReference(rawText, previousUserText, previousBotMessage);
}

async function findRecentProductionDestinationQuestion(db, from, rawText) {
  if (!from || !productionDestinationReply(rawText)) return null;
  const [rows] = await db.execute(
    `SELECT payload, response
       FROM webhook_logs
      WHERE from_phone = ? AND status IN ('PROCESSED', 'REJECTED', 'ERROR')
        AND created_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
      ORDER BY id DESC LIMIT 1`,
    [from]
  );
  const prior = rows[0];
  if (!prior) return null;
  const payload = asObject(prior.payload);
  const response = asObject(prior.response);
  return contextualProductionReply(rawText,
    getUserText(payload, parseBuilderBotInfo(payload)),
    response.message || response.mensaje || response.error);
}

async function pendingStockProductionDraft(db, from) {
  if (!from) return null;
  const [rows] = await db.execute(
    `SELECT action, response, created_at >= DATE_SUB(NOW(), INTERVAL 45 MINUTE) AS revision_vigente
       FROM webhook_logs
      WHERE from_phone = ? AND status = 'PROCESSED'
        AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
        AND (action NOT IN ('MODO_CHARLA', 'UNKNOWN')
          OR JSON_EXTRACT(response, '$.context.stock_production_draft.status') IS NOT NULL)
      ORDER BY id DESC LIMIT 1`, [from]
  );
  const row = rows[0];
  if (!row || row.action !== 'LIBERAR_ORDEN_PRODUCCION') return null;
  const draft = asObject(asObject(asObject(row.response).context).stock_production_draft);
  if (draft.status !== 'PENDING' || !draft.sku || !draft.quantity) return null;
  return { draft, needsReview: draft.renewal_required === true || Number(row.revision_vigente) !== 1 };
}

function stockQuantityClarification(message) {
  const text = String(message || '').normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase().replace(/\s+/gu, ' ');
  const quantity = text.match(/\b(?:deseas|quieres)\s+cambiar\s+la\s+cantidad\s+a\s+(\d+)\s+unidades?\b/u)?.[1];
  return quantity && /\b(?:op|orden)\s+de\s+stock\s+de\s+seguridad\b/u.test(text)
    ? Number(quantity) : null;
}

async function acknowledgedStockQuantity(db, from, rawText) {
  if (!from || !productionReleaseAffirmation(rawText)) return null;
  const [rows] = await db.execute(
    `SELECT action, payload, response FROM webhook_logs
      WHERE from_phone = ? AND status = 'PROCESSED'
        AND created_at >= DATE_SUB(NOW(), INTERVAL 10 MINUTE)
      ORDER BY id DESC LIMIT 8`, [from]
  );
  const firstResponse = asObject(rows[0]?.response);
  const amount = stockQuantityClarification(firstResponse.mensaje || firstResponse.message);
  if (!amount || rows[0]?.action !== 'MODO_CHARLA') return null;
  let operatorSaidAmount = false;
  for (const row of rows) {
    if (row.action === 'LIBERAR_ORDEN_PRODUCCION') {
      const draft = asObject(asObject(row.response).context).stock_production_draft;
      return operatorSaidAmount && draft?.status === 'PENDING' && draft.sku && draft.quantity
        ? { draft, quantity: amount } : null;
    }
    const response = asObject(row.response);
    if (row.action !== 'MODO_CHARLA'
      || stockQuantityClarification(response.mensaje || response.message) !== amount) return null;
    const payload = asObject(row.payload);
    const said = getUserText(payload, parseBuilderBotInfo(payload));
    const stated = correctionFields(said).quantity;
    if (stated === amount) operatorSaidAmount = true;
    else if (!productionReleaseAffirmation(said)) return null;
  }
  return null;
}

async function notifiedProductionCloseReference(db, from, text) {
  if (!from) return null;
  const normalized = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase().replace(/\s+/gu, ' ').trim();
  // An audio can lose the verb "cerrar" and leave only "Orden OPIV 101".
  // Treat that as the close flow only when it matches the latest start notice
  // delivered to this closer; this merely opens a draft, never closes stock.
  if (!/^(?:(?:la|el)\s+)?(?:orden(?:\s+de\s+produccion)?\s+)?op\s*(?:i\s*[dv]?|iv|y\s+de)?\s*#?\s*[1-9]\d*[.!]?$/u.test(normalized)) {
    return null;
  }
  const orderId = closeOrderReference(text);
  if (!orderId) return null;
  const [notices] = await db.execute(
    `SELECT evento FROM notificaciones_salida
      WHERE destinatario = ? AND estado = 'ENVIADA'
        AND evento LIKE 'production_started:%'
        AND creado_en >= DATE_SUB(NOW(), INTERVAL 2 HOUR)
      ORDER BY id DESC LIMIT 1`, [from]
  );
  return notices[0]?.evento === `production_started:${orderId}` ? orderId : null;
}

function firstDefined(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

function formatDateOnly(value) {
  if (!value) return 'N/A';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return date.toLocaleDateString('es-CO', { timeZone: 'UTC' });
}

function formatBogotaDateTime(value) {
  if (!value) return 'sin fecha';
  return new Date(value).toLocaleString('es-CO', {
    timeZone: 'America/Bogota',
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

function normalizeOperationalParams(action, params, rawText = '') {
  const next = { ...(params || {}) };
  if ([
    'REPORTE_MERMA',
    'PREPARAR_REPOSICION_PRODUCCION',
    'GUIAR_REPOSICION_PRODUCCION',
    'CONFIRMAR_REPOSICION_PRODUCCION',
    'CANCELAR_REPOSICION_PRODUCCION',
    'CERRAR_ORDEN_PRODUCCION',
    'AJUSTAR_MATERIALES_PRODUCCION',
    'CONFIRMAR_MATERIALES_PRODUCCION',
  ].includes(action)) {
    next.id_orden = reconcileProductionOrderId(next, rawText);
  }
  if (action === 'CERRAR_ORDEN_PRODUCCION' || action === 'SOLICITAR_CIERRE_PRODUCCION') {
    return normalizeProductionCloseParams(next);
  }
  if (action === 'SOLICITAR_DESPACHO') {
    next.id_lote = firstDefined(next.id_lote, next.lote, next.lpn);
    next.id_item = firstDefined(next.id_item, next.sku, next.producto, next.product_id, next.producto_id);
    next.cliente_destino = firstDefined(next.cliente_destino, next.cliente, next.customer);
  }
  return next;
}

async function saveLog(db, { from, action, priority, payload, response, status }) {
  const safePayload = sanitizeWebhookLogPayload(payload, action);
  await db.execute(
    `INSERT INTO webhook_logs (from_phone, action, priority, payload, response, status)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [from || null, action, priority || 'baja',
     JSON.stringify(safePayload), JSON.stringify(response || {}), status]
  ).catch(() => {});
}

const LOT_LOOKUP_ACTION = 'CONSULTAR_LOTES_INSUMO';
const PICK_WORKFLOW_ACTION = 'CONFIRMAR_MATERIALES_PRODUCCION';
const CLOSE_WORKFLOW_ACTION = 'CERRAR_ORDEN_PRODUCCION';

async function lastProcessedWorkflowAction(db, from, { includeOtherWorkflows = false, closeDraftWindow = false } = {}) {
  if (!from) return null;
  const workflowFilter = includeOtherWorkflows
    ? `action NOT IN ('MODO_CHARLA', 'UNKNOWN', '${LOT_LOOKUP_ACTION}')
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(response, '$.duplicate')), 'false') <> 'true'`
    : `action IN ('CONFIRMAR_MATERIALES_PRODUCCION',
          'PREPARAR_RECEPCION_OC', 'AVANZAR_RECEPCION_GUIADA_OC',
          'CONFIRMAR_RECEPCION_OC', 'PREPARAR_RECEPCION_MAQUILA',
          'CONFIRMAR_RECEPCION_MAQUILA', 'CERRAR_ORDEN_PRODUCCION')`;
  const [rows] = await db.execute(
    `SELECT action FROM webhook_logs
      WHERE from_phone = ? AND status = 'PROCESSED'
        AND ${workflowFilter}
        AND created_at >= DATE_SUB(NOW(), INTERVAL ${closeDraftWindow ? 8 : 2} HOUR)
      ORDER BY id DESC LIMIT 1`, [from]
  );
  return rows[0]?.action || null;
}

function isUnreferencedFinishedReport(text, params) {
  const report = params.reporte_cierre;
  const evidence = report?.terminado?.evidencia;
  return typeof evidence === 'string' && !Object.hasOwn(report, 'reposicion')
    && /\b(?:productos?\s+terminados?|unidades?\s+terminadas?|conformes?)\b/iu.test(evidence)
    && !/[¿?]/u.test(text) && !isUncertainConformingCount(text)
    && !typedReceptionReferences(text).length && !hasDispatchIntent(text) && !isPickReviewIntent(text)
    && closeOrderReference(text, params) === null;
}

function lotLookupError(code, message) {
  return Object.assign(draftInputError(message), { code });
}

function lotLookupInput(rawBody, info, action, { legacyCloseLabel = false } = {}) {
  const invalid = 'Envía solo la consulta de lotes, con el nombre del insumo tal como lo dijiste.';
  const actions = [info['@ction'], info.action, rawBody['@ction'], rawBody.action];
  const expectedAction = legacyCloseLabel ? CLOSE_WORKFLOW_ACTION : LOT_LOOKUP_ACTION;
  if (action !== expectedAction || actions.some(value => value != null && value !== expectedAction)) {
    throw draftInputError(invalid);
  }
  const readParams = params => {
    if (legacyCloseLabel) {
      checkDraftFields(params, ['avance_materiales'], invalid);
      const lookup = params.avance_materiales;
      checkDraftFields(lookup, ['intencion', 'producto', 'evidencia'], invalid);
      if (lookup.intencion !== 'BUSCAR_LOTES') throw draftInputError(invalid);
      return lookup;
    }
    checkDraftFields(params, ['consulta_lotes_insumo'], invalid);
    const lookup = params.consulta_lotes_insumo;
    checkDraftFields(lookup, ['producto', 'evidencia'], invalid);
    return lookup;
  };
  const lookup = readParams(info.params);
  if (info !== rawBody && Object.hasOwn(rawBody, 'params')) {
    const outer = readParams(rawBody.params);
    if (outer.producto !== lookup.producto || outer.evidencia !== lookup.evidencia) {
      throw draftInputError(invalid);
    }
  }

  const text = currentUserText(rawBody, {}, { allowParams: false }).trim().normalize('NFC');
  const conflictingText = [rawBody, info].some(source => ['body', 'text', 'query'].some(key => {
    const value = source[key];
    if (typeof value !== 'string' || !value.trim() || documentEventMessage(value)) return false;
    const copy = currentUserText(rawBody, { [key]: value }, { allowParams: false });
    return copy.trim().normalize('NFC') !== text;
  }));
  if (!text || documentEventMessage(text) || conflictingText) {
    throw lotLookupError('LOT_LOOKUP_TEXT_MISMATCH', 'No pude comprobar el mensaje original de la consulta.');
  }

  const product = typeof lookup.producto === 'string' ? lookup.producto.trim().normalize('NFC') : '';
  const evidence = typeof lookup.evidencia === 'string' ? lookup.evidencia.trim().normalize('NFC') : '';
  assertDraftEvidence(text, evidence);
  if (product.length > 200 || !/[\p{L}\p{N}]/u.test(product)) throw draftInputError(invalid);
  const escaped = product.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alias = new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'giu');
  // Check the alias boundaries in the original text, not in a clipped quote.
  const grounded = [...text.matchAll(alias)].some(({ index }) => {
    const start = text.lastIndexOf(evidence, index);
    return start >= 0 && index + product.length <= start + evidence.length;
  });
  if (!grounded) throw draftInputError(invalid);
  return { text, product, evidence };
}

async function assertLotLookupOrder(db, text, orderId) {
  const spokenId = closeOrderReference(text);
  const codes = [...new Set(explicitReferences(text).filter(reference => typeof reference === 'string'))];
  const otherReferences = typedReceptionReferences(text).length;
  if (otherReferences || codes.length > 1 || (spokenId !== null && spokenId !== orderId)) {
    throw lotLookupError('LOT_LOOKUP_REFERENCE_MISMATCH', 'La referencia no corresponde al contexto de la consulta. Retoma el flujo correcto.');
  }
  if (codes.length) {
    const [[order]] = await db.execute('SELECT codigo_orden FROM ordenes_produccion WHERE id = ?', [orderId]);
    if (String(order?.codigo_orden || '').toUpperCase() !== codes[0]) {
      throw lotLookupError('LOT_LOOKUP_REFERENCE_MISMATCH', 'El código de OP no coincide con el contexto de la consulta.');
    }
  }
}

async function resolveLotLookup({ db, from, userId, userRoles, lookup }) {
  const lastAction = await lastProcessedWorkflowAction(db, from, { includeOtherWorkflows: true });
  const isPick = lastAction === PICK_WORKFLOW_ACTION;
  const isClose = lastAction === CLOSE_WORKFLOW_ACTION;
  if (!isPick && !isClose) {
    throw lotLookupError('LOT_LOOKUP_CONTEXT_REQUIRED',
      '¿Quieres consultar lotes del alistamiento o del cierre? Retoma ese flujo antes de pedir los lotes.');
  }
  if (!hasCapability(userRoles, isPick ? CAPABILITIES.PRODUCTION_PICK : CAPABILITIES.PRODUCTION_CLOSE)) {
    throw lotLookupError('RBAC_DENIED', 'No tienes permiso para consultar lotes en ese flujo.');
  }
  const active = isPick ? await pendingPickReview(db, userId) : await pendingCloseDraft(db, userId);
  const orderId = Number(isPick ? active?.order_id : active?.orderId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw lotLookupError('LOT_LOOKUP_CONTEXT_REQUIRED', isPick
      ? 'Revisa primero los materiales de la OP que quieres alistar.'
      : 'Retoma primero el borrador de cierre pendiente de la OP.');
  }
  const { text, product, evidence } = lookup;
  await assertLotLookupOrder(db, text, orderId);

  if (isPick) {
    const intent = structuredPickIntent({ intencion_alistamiento: {
      tipo: 'OTRO_LOTE', producto: product, evidencia: evidence,
    } }, text);
    const result = await advanceProductionPick({ db, userId, from, rawText: text, intent, requiredReviewOrderId: orderId });
    return { message: result.message, resolvedAction: lastAction,
      context: { picking_intent: { source: 'BBC_STRUCTURED', kind: 'lot',
        ...(result.resolvedKind && result.resolvedKind !== 'lot' ? { resolved_kind: result.resolvedKind } : {}) } } };
  }
  const result = await advanceCloseGuide({ db, userId, rawText: text, implicitContext: true,
    params: { id_orden: orderId, avance_materiales: { intencion: 'BUSCAR_LOTES', producto: product, evidencia: evidence } },
  });
  return { message: result.message, resolvedAction: lastAction,
    context: { close_material_intent: result.materialIntent, close_material_source: 'BBC_STRUCTURED' } };
}

function guidedReceptionContext(result) {
  return {
    guided: true,
    reception_id: result.reception_id,
    purchase_order_id: result.purchase_order_id,
    reception_number: result.reception_number,
    review_sku: result.review_sku,
    selected_sku: result.selected_sku,
    sku_review: Boolean(result.sku_review),
    inventory_changed: false,
    requires_confirmation: Boolean(result.requires_confirmation),
    item_count: result.item_count || 0,
  };
}

function sanitizeWebhookLogPayload(payload, action) {
  const normalizedAction = String(action || '').toUpperCase();
  const documentActions = new Set([
    'REGISTRAR_BORRADOR_ORDEN_COMPRA_DOCUMENTO',
    'REGISTRAR_BORRADOR_OC_CLIENTE_DOCUMENTO',
    'REGISTRAR_BORRADOR_SALIDA_3Q_DOCUMENTO',
  ]);
  const receptionActions = new Set([
    'CONSULTAR_RECEPCIONES_PENDIENTES',
    'REVISAR_BORRADOR_ORDEN_COMPRA',
    'CONFIRMAR_BORRADOR_ORDEN_COMPRA',
    'PREPARAR_RECEPCION_OC',
    'AVANZAR_RECEPCION_GUIADA_OC',
    'CONFIRMAR_RECEPCION_OC',
    'PREPARAR_RECEPCION_MAQUILA',
    'CONFIRMAR_RECEPCION_MAQUILA',
    'REGISTRAR_VISTA_PREVIA_RECEPCION_MAQUILA_DOCUMENTO',
  ]);
  const source = payload && typeof payload === 'object' ? payload : {};
  if (receptionActions.has(normalizedAction)) {
    const info = parseBuilderBotInfo(source);
    const params = info.params && typeof info.params === 'object' ? info.params : {};
    return {
      reception_workflow: true,
      action: normalizedAction,
      reference: params.numero_oc || params.referencia_documento
        || params.codigo_maquila || params.orden_maquila_id || null,
      item_count: Array.isArray(params.partidas)
        ? params.partidas.length
        : Array.isArray(params.items) ? params.items.length : 0,
      final_confirmation: params.confirmacion_final === true || params.confirmacion_final === 'true',
    };
  }
  if (!documentActions.has(normalizedAction)) {
    const sanitized = { ...source };
    if (documentEventMessage(source.body || source.text || source.query)) {
      sanitized.document_context = {
        url_received: Boolean(builderBotDocumentValue(source.document_url)),
        text_received: Boolean(builderBotDocumentValue(source.document_text)),
        name_received: Boolean(builderBotDocumentValue(source.document_name)),
      };
    }
    delete sanitized.document_text;
    delete sanitized.document_url;
    delete sanitized.document_name;
    return sanitized;
  }
  const info = parseBuilderBotInfo(source);
  const params = info.params && typeof info.params === 'object' ? info.params : {};
  return {
    document_intake: true,
    action: normalizedAction,
    reference: params.referencia_documento || null,
    document_type: params.tipo_documento || null,
    item_count: Array.isArray(params.items) ? params.items.length : 0,
    pdf_reference_received: Boolean(source.document_url),
  };
}

function builderBotDocumentValue(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (/^\{[^{}]+\}$/u.test(normalized)) return '';
  return normalized;
}

function documentEventMessage(value) {
  return /^_event_document__[A-Za-z0-9-]+$/u.test(String(value || '').trim());
}

async function recoverRejectedDocumentAction({ db, rawBody, action, params, eventText }) {
  if (!['UNKNOWN', 'MODO_CHARLA'].includes(String(action || '').toUpperCase())) return null;
  if (!documentEventMessage(eventText)) return null;
  const documentUrl = builderBotDocumentValue(rawBody.document_url);
  if (!documentUrl) return { recovered: false, status: 'MISSING_DOCUMENT_URL' };

  try {
    const document = await downloadBuilderBotPdf(
      documentUrl,
      builderBotDocumentValue(rawBody.document_name) || params.nombre_archivo || ''
    );
    const evidence = await nativePdfEvidence(db, document, { params: { ...params } });
    const recovered = evidence.body?.params && typeof evidence.body.params === 'object'
      ? evidence.body.params
      : evidence.body;
    const markers = detectDocumentTypeMarkers(evidence.text);
    if (Object.values(markers).filter(Boolean).length !== 1 || !Array.isArray(recovered?.items) || !recovered.items.length) {
      return {
        recovered: false,
        status: 'NATIVE_DOCUMENT_INCOMPLETE',
        diagnostics: evidence.diagnostics,
      };
    }

    if (markers.purchaseOrder
      && recovered.tipo_documento === 'ORDEN_COMPRA'
      && recovered.referencia_documento
      && recovered.fecha_documento
      && recovered.proveedor_nombre) {
      return {
        recovered: true,
        status: 'NATIVE_APPLIED',
        action: 'REGISTRAR_BORRADOR_ORDEN_COMPRA_DOCUMENTO',
        params: recovered,
        diagnostics: evidence.diagnostics,
      };
    }

    if (markers.customerPurchaseOrder
      && recovered.tipo_documento === 'ORDEN_COMPRA_CLIENTE'
      && recovered.referencia_documento
      && recovered.fecha_documento
      && recovered.nombre_cliente) {
      return {
        recovered: true,
        status: 'NATIVE_APPLIED',
        action: 'REGISTRAR_BORRADOR_OC_CLIENTE_DOCUMENTO',
        params: recovered,
        diagnostics: evidence.diagnostics,
      };
    }

    if (markers.outsourcingExit
      && recovered.tipo_documento === 'SALIDA_BODEGA_3Q'
      && recovered.referencia_documento
      && recovered.fecha_documento
      && recovered.nombre_cliente) {
      return {
        recovered: true,
        status: 'NATIVE_APPLIED',
        action: 'REGISTRAR_BORRADOR_SALIDA_3Q_DOCUMENTO',
        params: recovered,
        diagnostics: evidence.diagnostics,
      };
    }
    return {
      recovered: false,
      status: 'NATIVE_REQUIRED_FIELDS_MISSING',
      diagnostics: evidence.diagnostics,
    };
  } catch (error) {
    console.warn('[webhook] No se pudo recuperar el evento documental rechazado:', error.message);
    return {
      recovered: false,
      status: error.documentDiagnostics?.status || 'NATIVE_DOCUMENT_READ_FAILED',
    };
  }
}

async function logSystemEvent(db, { nivel, modulo, mensaje, usuario_id, payload }) {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS system_logs (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       nivel ENUM('INFO','WARN','ERROR','DEBUG') NOT NULL DEFAULT 'INFO',
       modulo VARCHAR(50) NOT NULL DEFAULT 'webhook',
       mensaje TEXT NOT NULL,
       usuario_id INT UNSIGNED NULL,
       payload JSON NULL,
       created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       INDEX idx_syslogs_nivel (nivel),
       INDEX idx_syslogs_modulo (modulo),
       INDEX idx_syslogs_created (created_at)
     )`
  ).catch(() => {});
  await db.execute(
    `INSERT INTO system_logs (nivel, modulo, mensaje, usuario_id, payload, created_at)
     VALUES (?, ?, ?, ?, ?, NOW())`,
    [nivel || 'INFO', modulo || 'webhook', mensaje, usuario_id || null,
     payload ? JSON.stringify(payload) : null]
  ).catch(() => {});
}

async function ensureWasteTable(db) {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS mermas (
       id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
       numero VARCHAR(40) NOT NULL UNIQUE,
       tipo VARCHAR(60) NOT NULL,
       producto_id INT UNSIGNED NOT NULL,
       lote VARCHAR(100) NULL,
       orden_produccion_id INT UNSIGNED NULL,
       cantidad DECIMAL(15,4) NOT NULL,
       motivo TEXT NULL,
       usuario_id INT UNSIGNED NULL,
       creado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
       INDEX idx_mermas_creado_en (creado_en),
       INDEX idx_mermas_producto (producto_id),
       INDEX idx_mermas_lote (lote),
       INDEX idx_mermas_op (orden_produccion_id)
     )`
  );
}

async function recordProductionCloseWaste(db, { orden, qtyWaste, reason, userId }) {
  if (!(Number(qtyWaste) > 0)) return null;
  await ensureWasteTable(db);
  const numero = `MER-${Date.now()}`;
  await db.execute(
    `INSERT INTO mermas
       (numero, tipo, producto_id, lote, orden_produccion_id, cantidad, motivo, usuario_id, creado_en)
     VALUES (?, 'MERMA_CIERRE_WIP', ?, NULL, ?, ?, ?, ?, NOW())`,
    [numero, orden.producto_id, orden.id, qtyWaste, reason || null, userId]
  );
  return numero;
}

async function createLot(db, { lpn, product_id, bodega_id, qty, supplier, origin, received_by, notes, expiry_date }) {
  const id = randomUUID();
  await db.execute(
    `INSERT INTO lots
       (id, lpn, product_id, bodega_id, qty_initial, qty_current, supplier, origin, status, received_by, notes, expiry_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DISPONIBLE', ?, ?, ?)`,
    [id, lpn, product_id, bodega_id, qty, qty,
     supplier || null, origin || 'RECEPCION', received_by || null,
     notes || null, expiry_date || null]
  ).catch(e => console.error('[createLot]', e.message));
  return id;
}

async function lotIdByLpn(db, lpn) {
  if (!lpn) return null;
  const [rows] = await db.execute(
    `SELECT id FROM lots WHERE lpn = ? LIMIT 1`, [lpn]
  ).catch(() => [[]]);
  return rows[0]?.id || null;
}

async function logKardex(db, { product_id, user_id, action, qty,
                               lot_id, balance_after, reference, notes, approved_by }) {
  await db.execute(
    `INSERT INTO kardex
       (id, tx_id, lot_id, product_id, user_id, action, qty, balance_after, reference, notes, approved_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [randomUUID(), randomUUID(), lot_id || null, product_id, user_id,
     action, qty, balance_after ?? null, reference || null,
     notes || null, approved_by || null]
  ).catch(e => console.error('[logKardex]', e.message, action, product_id));
}

async function getStockBalance(db, product_id, bodega_id) {
  const [rows] = await db.execute(
    `SELECT COALESCE(SUM(cantidad), 0) AS total FROM stock WHERE producto_id = ? AND bodega_id = ?`,
    [product_id, bodega_id]
  );
  return parseFloat(rows[0]?.total || 0);
}

async function findProductBySku(db, sku) {
  return resolveProductReference(db, sku);
}

async function getDefaultBodega(db) {
  const [rows] = await db.execute(
    `SELECT id FROM bodegas WHERE activa = 1 ORDER BY id ASC LIMIT 1`
  );
  if (!rows.length) throw { status: 500, message: 'No hay bodegas configuradas' };
  return rows[0].id;
}

async function getOrCreateBotUser(db, phone) {
  // [FIX 19] Buscar primero por teléfono en usuarios reales.
  // Resuelve el caso del supervisor que responde desde WhatsApp
  // con su número real en vez de con su email.
  const [realRows] = await db.execute(
    `SELECT u.*, r.nombre AS rol_nombre FROM usuarios u
     LEFT JOIN roles r ON r.id = u.rol_id
     LEFT JOIN usuario_whatsapp_aliases uwa ON uwa.usuario_id = u.id
     WHERE (u.telefono = ? OR uwa.alias = ?)
       AND u.activo = 1
       AND u.email NOT LIKE '%@wa.bot'
     LIMIT 1`, [phone, phone]
  );
  if (realRows.length) {
    const roles = await loadUserRolesFromConnection(db, realRows[0].id, realRows[0].rol_nombre);
    console.log(`[getOrCreateBotUser] ✅ Usuario real por identidad WhatsApp: id=${realRows[0].id} roles=${roles.join(',')}`);
    return { ...realRows[0], roles };
  }

  // [FIX 20] Número no registrado → null. NO se crean ghost bots.
  // Un número desconocido no tiene por qué acceder al sistema.
  // El handler principal intercepta null y devuelve 403.
  console.warn(`[getOrCreateBotUser] ⛔ Número no registrado: ${phone} — acceso denegado`);
  return null;
}

async function nextRecepcionNumero(db) {
  const d = new Date();
  const prefix = `REC-${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt FROM recepciones WHERE numero LIKE ?`, [`${prefix}%`]
  );
  const seq = String((rows[0].cnt || 0) + 1).padStart(4, '0');
  return `${prefix}-${seq}`;
}

async function nextSolicitudCodigo(db) {
  const [rows] = await db.execute(`SELECT COUNT(*) AS cnt FROM aprobaciones`);
  return `REQ-${String((rows[0].cnt || 0) + 1).padStart(6, '0')}`;
}

async function upsertStock(db, { producto_id, bodega_id, lote, cantidad }) {
  const [ex] = await db.execute(
    `SELECT id FROM stock
     WHERE producto_id=? AND bodega_id=? AND (lote=? OR (lote IS NULL AND ? IS NULL)) LIMIT 1`,
    [producto_id, bodega_id, lote, lote]
  );
  if (ex.length) {
    await db.execute(`UPDATE stock SET cantidad = cantidad + ? WHERE id = ?`, [cantidad, ex[0].id]);
  } else {
    await db.execute(
      `INSERT INTO stock (producto_id, bodega_id, lote, cantidad) VALUES (?,?,?,?)`,
      [producto_id, bodega_id, lote || null, cantidad]
    );
  }
}

async function nextCodigoOrden(db) {
  const d = new Date();
  const prefix = `OP-${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`;
  const [rows] = await db.execute(
    `SELECT COUNT(*) AS cnt FROM ordenes_produccion WHERE codigo_orden LIKE ?`, [`${prefix}%`]
  );
  return `${prefix}-${String((rows[0].cnt || 0) + 1).padStart(4,'0')}`;
}

function normalizarEstadoDevolucion(estado) {
  const map = {
    'recuperable': 'RECUPERABLE',
    'destruccion': 'DESTRUCCION',
    'destrucción': 'DESTRUCCION',
    'cuarentena':  'CUARENTENA',
  };
  return map[(estado || '').toLowerCase()] || 'CUARENTENA';
}

function roundQty(n) {
  return parseFloat(parseFloat(n).toFixed(4));
}

// ─────────────────────────────────────────────────────────────
// [FIX 16] pushWA — async, retorna Promise. No es fire-and-forget.
// ─────────────────────────────────────────────────────────────
async function pushWA(phone, text) {
  return new Promise((resolve) => {
    try {
      const rawPhone = String(phone);
      const number   = normalizeWhatsAppPhone(rawPhone);

      console.log(`[pushWA] Intentando enviar WA`);
      console.log(`[pushWA]   phone original  : "${rawPhone}"`);
      console.log(`[pushWA]   number sanitizado: "${number}"`);
      console.log(`[pushWA]   destino URL     : app.builderbot.cloud/api/v2/${BB_BOT_ID}/messages`);
      console.log(`[pushWA]   texto (primeros 120 chars): ${String(text).slice(0, 120)}`);

      if (!number) {
        console.warn('[pushWA] ⚠️  Número vacío tras sanitizar — se omite envío.');
        return resolve({ status: 'INVALID_PHONE', body: `Telefono invalido: ${rawPhone}` });
      }

      if (!BB_TOKEN || !BB_BOT_ID) {
        console.warn('[pushWA] BuilderBot no configurado; se omite envio.');
        return resolve({
          status: 'CONFIG_MISSING',
          body: JSON.stringify({ hasToken: Boolean(BB_TOKEN), hasBotId: Boolean(BB_BOT_ID) }),
        });
      }

      const body = JSON.stringify({
        number,
        messages: { content: formatWhatsAppMessage(text) },
      });

      console.log(`[pushWA]   body JSON: ${body.slice(0, 300)}`);

      const req = https.request({
        hostname: 'app.builderbot.cloud',
        path:     `/api/v2/${BB_BOT_ID}/messages`,
        method:   'POST',
        headers:  {
          'Content-Type':     'application/json',
          'x-api-builderbot': BB_TOKEN,
          'Authorization':    `Bearer ${BB_TOKEN}`,
          'Content-Length':   Buffer.byteLength(body),
        },
      }, res => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 400) {
            console.error(`[pushWA] ❌ BB Cloud respondió ${res.statusCode} para "${number}":`, raw.slice(0, 400));
          } else {
            console.log(`[pushWA] ✅ BB Cloud respondió ${res.statusCode} para "${number}":`, raw.slice(0, 200));
          }
          resolve({ status: res.statusCode, body: raw.slice(0, 400) });
        });
      });

      req.on('error', e => {
        console.error('[pushWA] Error de red:', e.message);
        resolve({ status: 'NETWORK_ERROR', body: e.message });
      });

      req.write(body);
      req.end();

    } catch (e) {
      console.error('[pushWA] Excepcion:', e.message);
      resolve({ status: 'EXCEPTION', body: e.message });
    }
  });
}

// ─────────────────────────────────────────────────────────────
// getSupervisorPhone — logging detallado
// ─────────────────────────────────────────────────────────────
async function getSupervisorPhone(db) {
  const [candidates] = await db.execute(
    `SELECT u.id, u.nombre, u.email, u.telefono, u.activo, LOWER(r.nombre) AS rol
     FROM usuarios u
     JOIN roles r ON r.id = u.rol_id
     WHERE LOWER(r.nombre) IN ('supervisor','admin')
     ORDER BY FIELD(LOWER(r.nombre), 'supervisor', 'admin') ASC, u.id ASC
     LIMIT 20`
  ).catch(() => [[]]);

  console.log(`[getSupervisorPhone] Candidatos supervisor/admin en BD (${candidates.length} total):`);
  for (const c of candidates) {
    const esBot    = c.email && c.email.endsWith('@wa.bot');
    const tienetel = c.telefono != null && String(c.telefono).trim() !== '';
    console.log(
      `[getSupervisorPhone]   id=${c.id} | rol=${c.rol} | activo=${c.activo}` +
      ` | telefono=${c.telefono === null ? 'NULL' : `"${c.telefono}"`}` +
      ` | email=${c.email}` +
      ` | esBot=${esBot} | tienetel=${tienetel}` +
      ` | APTO=${!esBot && tienetel && c.activo == 1}`
    );
  }

  const [rows] = await db.execute(
    `SELECT u.telefono FROM usuarios u
     JOIN roles r ON r.id = u.rol_id
     WHERE LOWER(r.nombre) IN ('supervisor','admin')
       AND u.activo = 1
       AND u.telefono IS NOT NULL
       AND u.email NOT LIKE '%@wa.bot'
     ORDER BY FIELD(LOWER(r.nombre), 'supervisor', 'admin') ASC,
              u.id ASC
     LIMIT 20`
  ).catch(() => [[]]);

  const phone = rows.map(r => normalizeWhatsAppPhone(r.telefono)).find(Boolean) || null;
  if (phone) {
    console.log(`[getSupervisorPhone] ✅ Teléfono seleccionado: "${phone}"`);
  } else {
    console.warn('[getSupervisorPhone] ⚠️  No se encontró ningún supervisor/admin activo con teléfono registrado.');
  }
  return phone;
}

// getSupervisorPhones — retorna TODOS los teléfonos de supervisores/admin activos
async function getSupervisorPhones(db) {
  const [rows] = await db.execute(
    `SELECT u.telefono FROM usuarios u
     JOIN roles r ON r.id = u.rol_id
     WHERE LOWER(r.nombre) IN ('supervisor','admin')
       AND u.activo = 1
       AND u.telefono IS NOT NULL
       AND u.email NOT LIKE '%@wa.bot'
     ORDER BY FIELD(LOWER(r.nombre), 'supervisor', 'admin') ASC,
              u.id ASC`
  ).catch(() => [[]]);
  const phones = [...new Set(rows.map(r => normalizeWhatsAppPhone(r.telefono)).filter(Boolean))];
  console.log(`[getSupervisorPhones] ${phones.length} destinatario(s): [${phones.join(', ')}]`);
  return phones;
}

function estadoLoteDevolucion(estado) {
  if (estado === 'RECUPERABLE') return 'DISPONIBLE';
  if (estado === 'CUARENTENA') return 'CUARENTENA';
  return 'PENDIENTE_DISPOSICION';
}

function pushWasAccepted(result) {
  return result && Number(result.status) >= 200 && Number(result.status) < 300;
}

async function notifySupervisorPhones(db, { phones, text, action, codigo, userId }) {
  if (!phones.length) {
    await logSystemEvent(db, {
      modulo: 'whatsapp',
      nivel: 'WARN',
      mensaje: `Sin destinatarios para notificar ${codigo || action}`,
      usuario_id: userId,
      payload: { action, codigo, phones: [] },
    });
    return { ok: false, accepted: [], failed: [], results: [] };
  }

  const results = await Promise.all(phones.map(async (phone) => {
    const result = await pushWA(phone, text);
    return {
      phone,
      status: result?.status || null,
      ok: pushWasAccepted(result),
      body: result?.body || null,
    };
  }));
  const accepted = results.filter(r => r.ok).map(r => r.phone);
  const failed = results.filter(r => !r.ok).map(r => ({ phone: r.phone, status: r.status, body: String(r.body || '').slice(0, 300) }));

  await logSystemEvent(db, {
    modulo: 'whatsapp',
    nivel: accepted.length ? 'INFO' : 'ERROR',
    mensaje: `Notificacion ${codigo || action}: ${accepted.length}/${phones.length} aceptada(s) por BuilderBot`,
    usuario_id: userId,
    payload: { action, codigo, accepted, failed },
  });

  return { ok: accepted.length > 0, accepted, failed, results };
}

function supervisorNotificationLine(notification) {
  if (notification?.ok) return 'El supervisor fue notificado.';
  return 'No pude confirmar la notificacion al supervisor. La solicitud quedo pendiente en dashboard.';
}

async function queryStockDisponible(db, { sku, bodega, tipoFiltro }) {
  const { STOCK_JOINS_SQL, AVAILABLE_STOCK_SQL } = require('../../_lib/inventory-availability');
  if (sku) {
    const [rows] = await db.execute(
      `SELECT s.lote, ${AVAILABLE_STOCK_SQL} AS disponible,
              s.cantidad AS saldo_fisico,
              COALESCE(l.expiry_date, s.fecha_venc) AS vence,
              l.status AS estado_lote, u.codigo AS ubicacion
         FROM stock s JOIN productos p ON p.id = s.producto_id ${STOCK_JOINS_SQL}
        WHERE p.siigo_code = ? AND b.codigo = ? AND s.cantidad > 0
        ORDER BY CASE WHEN vence IS NULL THEN 1 ELSE 0 END, vence ASC, s.id ASC`,
      [sku, bodega]
    );
    return { modo: 'stock_elegible', rows };
  }
  const [rows] = await db.execute(
    `SELECT p.siigo_code AS sku, p.nombre, p.unit_label AS unidad,
            COALESCE(SUM(${AVAILABLE_STOCK_SQL}), 0) AS total
       FROM stock s JOIN productos p ON p.id = s.producto_id ${STOCK_JOINS_SQL}
      WHERE p.activo = 1 AND p.tipo_producto = ? AND b.codigo = ?
      GROUP BY p.id, p.siigo_code, p.nombre, p.unit_label
      ORDER BY total DESC LIMIT 10`,
    [tipoFiltro, bodega]
  );
  return { modo: 'stock_elegible_resumen', rows };
}

// findFifoLot — selecciona el lote FIFO más antiguo con stock disponible
async function findFifoLot(db, sku, bodegaId) {
  try {
    const [bodRow] = await db.execute(
      `SELECT codigo FROM bodegas WHERE id = ? LIMIT 1`, [bodegaId]
    ).catch(() => [[]]);
    const bodCod = bodRow[0]?.codigo || 'BG-PPAL';

    const [rows] = await db.execute(
      `SELECT lote, disponible, vence
       FROM v_stock_disponible
       WHERE sku = ? AND bodega = ?
         AND estado_lote = 'DISPONIBLE'
         AND lote IS NOT NULL
         AND disponible > 0
       ORDER BY CASE WHEN vence IS NULL THEN 1 ELSE 0 END, vence ASC, lote ASC`,
      [sku, bodCod]
    );

    const lots = rows.map(r => ({
      lpn: r.lote,
      disponible: parseFloat(r.disponible || 0),
      vence: r.vence || null,
      modo: 'vista'
    }));
    if (lots.length) return lots[0];
  } catch (_) {}

  const [rows] = await db.execute(
    `SELECT s.lote,
            (s.cantidad - s.reservada) AS disponible,
            l.expiry_date AS vence
     FROM stock s
     JOIN productos p ON p.id = s.producto_id
     LEFT JOIN lots l ON l.lpn = s.lote
     WHERE p.siigo_code = ?
       AND s.bodega_id = ?
       AND s.lote IS NOT NULL
       AND (s.cantidad - s.reservada) > 0
       AND COALESCE(l.status, 'DISPONIBLE') = 'DISPONIBLE'
     ORDER BY CASE WHEN l.expiry_date IS NULL THEN 1 ELSE 0 END,
              l.expiry_date ASC, s.id ASC`,
    [sku, bodegaId]
  ).catch(() => [[]]);

  const lots = rows.map(r => ({
    lpn: r.lote,
    disponible: parseFloat(r.disponible || 0),
    vence: r.vence || null,
    modo: 'fallback'
  }));
  return lots[0] || null;
}

// ─────────────────────────────────────────────────────────────
// executeApprovedPayload — acciones que requieren aprobación
// ─────────────────────────────────────────────────────────────
async function executeApprovedPayload(db, { accion, payload, aprobador_id, bodegaId }) {
  switch (accion) {

    case 'SOLICITAR_INICIO_PRODUCCION': {
      const [ordenRows] = await db.execute(
        `SELECT op.*, p.siigo_code, p.modalidad_operativa
         FROM ordenes_produccion op
         JOIN productos p ON p.id = op.producto_id
         WHERE op.id = ? LIMIT 1`, [payload.order_id]
      );
      if (!ordenRows.length) throw { status: 404, message: `Orden #${payload.order_id} no encontrada` };
      const orden = ordenRows[0];
      assertInternalProductionProduct(orden);

      const [bom] = await db.execute(
        `SELECT b.insumo_id, b.cantidad_por_unidad, b.unidad,
                pr.siigo_code, pr.nombre
         FROM bom b
         JOIN productos pr ON pr.id = b.insumo_id
         WHERE b.producto_final_id = ? AND b.etapa = 'PRODUCCION'`, [orden.producto_id]
      ).catch(() => [[]]);

      const reservados = [];
      for (const item of bom) {
        const cantInsumo = roundQty(parseFloat(item.cantidad_por_unidad) * parseFloat(orden.cantidad_planeada));
        if (cantInsumo <= 0) continue;
        await db.execute(
          `UPDATE stock
           SET reservada = reservada + ?
           WHERE producto_id = ? AND bodega_id = ?
             AND (cantidad - reservada) >= 0
           ORDER BY id ASC LIMIT 1`,
          [cantInsumo, item.insumo_id, bodegaId]
        ).catch(() => {});
        reservados.push(`  • ${item.siigo_code}: ${cantInsumo} ${item.unidad}`);
      }

      await db.execute(
        `UPDATE ordenes_produccion
         SET estado = 'APROBADA', aprobado_por = ?
         WHERE id = ?`,
        [aprobador_id, orden.id]
      );

      // [FIX 18] Mensaje al operario en lenguaje natural para que BB Cloud
      // lo procese correctamente sin necesidad de comando técnico exacto.
      if (payload.operario_phone) {
        console.log(`[APROBAR_SOLICITUD] Enviando WA confirmación al operario: "${payload.operario_phone}"`);
        await pushWA(
          payload.operario_phone,
          [
            `✅ *Orden ${orden.codigo_orden} APROBADA*`,
            `Tu solicitud fue validada. Los materiales están reservados.`,
            `Cuando tengas los insumos listos físicamente, responde:`,
            `*confirmo materiales orden ${orden.codigo_orden}*`,
            ``, `📦 *Materiales reservados:*`,
            ...reservados
          ].join('\n')
        );
      } else {
        console.warn(`[APROBAR_SOLICITUD] operario_phone no está en el payload — no se notificará al operario.`);
      }

      return { orden: orden.codigo_orden, estado: 'APROBADA', reservados: reservados.length };
    }

    case 'SOLICITAR_CIERRE_PRODUCCION': {
      const [rows] = await db.execute(
        `SELECT * FROM ordenes_produccion WHERE id = ? LIMIT 1`, [payload.order_id]
      );
      if (!rows.length) throw { status: 404, message: `Orden #${payload.order_id} no encontrada` };
      const orden = rows[0];

      if (orden.estado !== 'EN_PROCESO') {
        throw {
          status: 409,
          message: `La orden ${orden.codigo_orden} está en estado "${orden.estado}" y no puede cerrarse. Debe estar EN_PROCESO.`,
        };
      }

      const cantReal = payload.qty_real != null
        ? Number(payload.qty_real)
        : Number(orden.cantidad_planeada);
      const qtyWaste = Number(payload.qty_waste ?? payload.merma ?? 0);
      const motivoMerma = payload.motivo_merma || payload.motivo || null;

      await db.execute(
        `UPDATE ordenes_produccion
         SET estado='CERRADA', cantidad_real=?, aprobado_por=?, cerrado_en=NOW()
         WHERE id=?`,
        [cantReal, aprobador_id, orden.id]
      );
      const [prodRows] = await db.execute(
        `SELECT siigo_code FROM productos WHERE id = ? LIMIT 1`,
        [orden.producto_id]
      );
      const skuPT = prodRows[0]?.siigo_code || `PT-${orden.producto_id}`;
      const lpnOP = `L-${skuPT}-${orden.codigo_orden}-${Date.now()}`;

      const lotId = await createLot(db, {
        lpn: lpnOP, product_id: orden.producto_id, bodega_id: bodegaId,
        qty: cantReal, origin: 'PRODUCCION', received_by: aprobador_id,
        notes: `Orden de producción ${orden.codigo_orden}`,
      });
      await upsertStock(db, { producto_id: orden.producto_id, bodega_id: bodegaId, lote: lpnOP, cantidad: cantReal });
      await db.execute(
        `INSERT INTO movimientos (tipo, producto_id, bodega_dest, lote, cantidad, referencia_id, referencia_tipo, usuario_id)
         VALUES ('entrada',?,?,?,?,?,'orden_produccion',?)`,
        [orden.producto_id, bodegaId, lpnOP, cantReal, orden.id, aprobador_id]
      );
      const balance = await getStockBalance(db, orden.producto_id, bodegaId);
      await logKardex(db, {
        product_id: orden.producto_id, user_id: aprobador_id,
        action: 'CIERRE_PRODUCCION', qty: cantReal, lot_id: lotId,
        balance_after: balance, reference: `orden_produccion:${orden.id}`,
        notes: qtyWaste > 0 ? `Merma cierre: ${qtyWaste} | Motivo: ${motivoMerma || 'No especificado'}` : 'Cierre sin merma',
        approved_by: aprobador_id,
      });
      const numeroMerma = await recordProductionCloseWaste(db, {
        orden,
        qtyWaste,
        reason: motivoMerma,
        userId: aprobador_id,
      });
      await logSystemEvent(db, {
        modulo: 'produccion', nivel: 'INFO',
        mensaje: `Orden ${orden.codigo_orden} CERRADA — ${cantReal} und producidas`,
        usuario_id: aprobador_id,
        payload: { orden_id: orden.id, codigo_orden: orden.codigo_orden, cantReal, lote: lpnOP, merma: qtyWaste, numero_merma: numeroMerma },
      });
      if (payload.operario_phone) {
        console.log(`[CIERRE_PRODUCCION] Enviando WA confirmación al operario: "${payload.operario_phone}"`);
        await pushWA(
          payload.operario_phone,
          `✅ *Cierre de orden ${orden.codigo_orden} aprobado*\nPT ingresado: ${cantReal} und — Lote ${lpnOP}`
        );
      } else {
        console.warn(`[CIERRE_PRODUCCION] operario_phone no está en el payload — no se notificará al operario.`);
      }
      return { orden: orden.codigo_orden, lote: lpnOP, cantidad: cantReal, merma: qtyWaste, numero_merma: numeroMerma };
    }

    case 'SOLICITAR_DESPACHO': {
  const cantDesp  = Number(payload.qty) || 0;
  const lotIdDesp = await lotIdByLpn(db, payload.lpn);

  if (payload.lpn) {
    const [stockUpdate] = await db.execute(
      `UPDATE stock SET cantidad = cantidad - ?
       WHERE producto_id=? AND bodega_id=? AND lote=? AND cantidad >= ? LIMIT 1`,
      [cantDesp, payload.product_id, bodegaId, payload.lpn, cantDesp]
    );
    if (stockUpdate.affectedRows !== 1) {
      throw { status: 409, message: `Stock insuficiente para despachar lote ${payload.lpn}` };
    }

    // [FIX 27b] Dos queries separadas: primero actualizar qty, luego evaluar status
    // con el valor ya actualizado. Un solo SET doble tiene ambigüedad en MySQL.
    const [lotUpdate] = await db.execute(
      `UPDATE lots SET qty_current = qty_current - ? WHERE lpn = ? AND qty_current >= ?`,
      [cantDesp, payload.lpn, cantDesp]
    );
    if (lotUpdate.affectedRows !== 1) {
      throw { status: 409, message: `Stock insuficiente para despachar lote ${payload.lpn}` };
    }
    await db.execute(
      `UPDATE lots SET status = IF(qty_current <= 0, 'DESPACHADO', 'DISPONIBLE') WHERE lpn = ?`,
      [payload.lpn]
    ).catch(() => {});
  }

  // [FIX 27] balance_after = saldo del lote específico (no suma total del producto)
  const [lotBalRow] = payload.lpn
    ? await db.execute(`SELECT qty_current FROM lots WHERE lpn = ? LIMIT 1`, [payload.lpn]).catch(() => [[]])
    : [[]];
  const lotBalance = lotBalRow[0] != null ? parseFloat(lotBalRow[0].qty_current) : 0;

  const numeroDespacho = `DSP-${Date.now()}`;

 const [despIns] = await db.execute(
  `INSERT INTO despachos
     (numero, cliente_nombre, bodega_id, producto_id, lote, cantidad, estado, usuario_id, observaciones, creado_en, despachado_en)
   VALUES (?, ?, ?, ?, ?, ?, 'despachado', ?, ?, NOW(), NOW())`,
  [
    numeroDespacho,
    payload.customer || null,
    bodegaId,
    payload.product_id,
    payload.lpn || null,
    cantDesp,
    aprobador_id,
    `Despacho aprobado desde WhatsApp`
  ]
);

  await db.execute(
    `INSERT INTO despacho_items
       (despacho_id, producto_id, ubicacion_id, lote, cantidad_sol, cantidad_des)
     VALUES (?, ?, NULL, ?, ?, ?)`,
    [despIns.insertId, payload.product_id, payload.lpn || null, cantDesp, cantDesp]
  ).catch(() => {});

  await db.execute(
    `INSERT INTO movimientos (tipo, producto_id, bodega_orig, lote, cantidad, referencia_id, referencia_tipo, usuario_id)
     VALUES ('salida',?,?,?,?,?,'despacho_aprobado',?)`,
    [payload.product_id, bodegaId, payload.lpn || null, cantDesp, despIns.insertId, aprobador_id]
  );

  await logKardex(db, {
    product_id: payload.product_id,
    user_id: aprobador_id,
    action: 'DESPACHO',
    qty: -cantDesp,
    lot_id: lotIdDesp,
    balance_after: lotBalance,
    reference: `despacho:${numeroDespacho}`,
    notes: payload.customer ? `Cliente: ${payload.customer}` : null,
    approved_by: aprobador_id,
  });

  if (payload.operario_phone) {
    const saldoLinea = payload.lpn ? `\nSaldo lote: ${lotBalance} und` : '';
    await pushWA(
      payload.operario_phone,
      `✅ *Despacho aprobado*\nNro despacho: ${numeroDespacho}\nDespachado: ${cantDesp} und${saldoLinea}`
    );
  }

  return {
    despachado: cantDesp,
    numero_despacho: numeroDespacho
  };

    }     

    default:
      throw { status: 422, message: `No hay handler de aprobación para: ${accion}` };
  }
}

// ─────────────────────────────────────────────────────────────
// HANDLER PRINCIPAL
// ─────────────────────────────────────────────────────────────

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.BUILDERBOT_ALLOWED_ORIGIN || 'https://app.builderbot.cloud');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-BuilderBot-Secret, X-Webhook-Secret, Idempotency-Key, X-Message-Id, X-WhatsApp-Message-Id, X-Event-Id');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    const msg = 'Metodo no permitido';
    return builderbotResponse(res, 200, { ok: false, message: msg, mensaje: msg, error: 'METHOD_NOT_ALLOWED' });
  }

  const rawBody = req.body || {};
  const envelope = {};
  let info = parseBuilderBotInfo(rawBody, envelope);
  if (!info || typeof info !== 'object') info = {};

  try {
    requireBuilderBotAccess(req, envelope.closeJson ? {} : info, rawBody);
  } catch (err) {
    const msg = err.status === 500
      ? 'Auth no configurada'
      : 'Webhook no autorizado';
    return builderbotResponse(res, 200, {
      ok: false,
      message: msg,
      mensaje: msg,
      error: err.message,
    });
  }

  const from     = rawBody.from || info.from || rawBody.number || info.number;
  let action     = envelope.closeJson === 'rejected' ? 'CERRAR_ORDEN_PRODUCCION'
    : info['@ction'] || info.action || rawBody['@ction'] || rawBody.action || 'UNKNOWN';
  let params     = info.params || {};
  const hasContextualLotLookup = action === LOT_LOOKUP_ACTION || Object.hasOwn(params, 'consulta_lotes_insumo');
  const hasStructuredPickIntent = Object.hasOwn(params, 'intencion_alistamiento');
  const hasStructuredPackagingIntent = Object.hasOwn(params, 'intencion_embalaje');
  const priority = info.priority || 'baja';
  const rawText  = getUserText(rawBody, info);
  const contractUserText = getContractUserText(rawBody, info);
  const responseContext = {};

  if (!hasContextualLotLookup && !hasStructuredPickIntent && !hasStructuredPackagingIntent
    && (action === 'UNKNOWN' || action === 'accion_correspondiente') && rawText) {
    action = 'MODO_CHARLA';
    params = {
      ...params,
      texto: isGreeting(rawText)
        ? 'Hola. Soy el asistente del WMS. Puedo ayudarte con stock, recepcion, produccion, despachos y trazabilidad. ¿Que necesitas?'
        : (params.texto || params.mensaje || params.message || 'No entendi tu mensaje. ¿Puedes ser mas especifico?'),
    };
  }

  // ── [FIX 17] Interceptor de lenguaje natural ──────────────
  // Si BuilderBot no pudo extraer una acción estructurada (UNKNOWN o
  // MODO_CHARLA), intentamos detectar aprobación/rechazo en el texto
  // libre del mensaje original antes de entrar al switch.
  if (!hasContextualLotLookup && !hasStructuredPickIntent && !hasStructuredPackagingIntent
    && (action === 'UNKNOWN' || action === 'MODO_CHARLA')) {
    const detectado = parsearAprobacionNatural(rawText);
    if (detectado) {
      console.log(`[webhook] 🔄 Redirigiendo "${action}" → "${detectado.action}" por lenguaje natural`);
      action = detectado.action;
      params = detectado.params;
    }
  }

  console.log(`[webhook] ▶ action="${action}" from="${from}" priority="${priority}"`);

  let db = null;
  let ingressClaim = null;
  let inboxEvent = null;
  try {
    // La conexión también debe quedar dentro del manejo de errores. Si falla antes
    // del try, BuilderBot no recibe un cuerpo nuevo y puede reutilizar el mensaje
    // que conservaba de la petición HTTP anterior.
    db = await DB();
    const ingressIdentity = buildIngressIdentity({ req, rawBody, info, from });
    inboxEvent = await createInboxEvent(db, {
      identity: ingressIdentity,
      rawBody,
      info,
      from,
      action,
      priority,
    });
    ingressClaim = await claimIngress(db, ingressIdentity, action);
    if (ingressClaim.duplicate) {
      const duplicateContext = {
        ingress_dedupe: {
          duplicate: true,
          identity_kind: ingressClaim.identity.kind,
          window_seconds: ingressClaim.identity.windowSeconds,
        },
      };
      await markInboxDuplicate(db, inboxEvent, ingressClaim);
      await saveLog(db, {
        from,
        action,
        priority,
        payload: rawBody,
        response: { duplicate: true, context: duplicateContext },
        status: 'PROCESSED',
      });
      console.warn(`[webhook] Duplicado de ingreso omitido action="${action}" kind="${ingressClaim.identity.kind}"`);
      return builderbotResponse(res, 200, {
        ok: true,
        message: '',
        mensaje: '',
        duplicate: true,
        context: duplicateContext,
      });
    }

    await startInboxProcessing(db, inboxEvent, ingressClaim);

    const finalizeHandledResponse = async body => {
      await completeIngress(db, ingressClaim, action).catch(error => {
        console.error('[webhook] No se pudo cerrar la marca de idempotencia:', error.message);
      });
      await completeInboxEvent(db, inboxEvent, body);
      return builderbotResponse(res, 200, body);
    };

    await saveLog(db, { from, action, priority, payload: rawBody, response: null, status: 'RECEIVED' });

    const user     = await getOrCreateBotUser(db, from);

    // [FIX 20] Bloquear números no registrados antes de cualquier operación
    if (!user) {
      const msg = `⛔ Aún no eres parte del equipo GummyBox.\nContacta con un administrador para solicitar acceso.`;
      await saveLog(db, { from, action, priority, payload: rawBody, response: { error: 'UNREGISTERED_PHONE', mensaje: msg }, status: 'REJECTED' });
      // Retornar 200 para que BuilderBot Cloud pueda renderizar el mensaje en WhatsApp.
      // El 4xx impide que BBC lea el body y muestra el placeholder {mensaje} literal.
      return await finalizeHandledResponse({ ok: false, message: msg, mensaje: msg, error: 'UNREGISTERED_PHONE' });
    }

    const userRoles = user.roles || [user.rol_nombre].filter(Boolean);
    if (envelope.closeJson === 'rejected') {
      const msg = 'No pude leer el reporte de cierre con seguridad. No cambié el borrador. Envía de nuevo el resultado o consulta los lotes en un mensaje aparte.';
      const body = { ok: false, message: msg, mensaje: msg, error: 'INVALID_CLOSE_ENVELOPE',
        context: { inventory_changed: false } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'REJECTED' });
      return await finalizeHandledResponse(body);
    }

    const closeLabelLookup = action === CLOSE_WORKFLOW_ACTION && Object.keys(params).length === 1
      && params.avance_materiales?.intencion === 'BUSCAR_LOTES'
      && Object.hasOwn(params.avance_materiales, 'producto')
      && Object.hasOwn(params.avance_materiales, 'evidencia')
      && Object.keys(params.avance_materiales).length === 3
      && hasCapability(userRoles, CAPABILITIES.PRODUCTION_PICK)
      && !hasCapability(userRoles, CAPABILITIES.PRODUCTION_CLOSE);
    if (hasContextualLotLookup || closeLabelLookup) {
      let resolved;
      try {
        const lookup = lotLookupInput(rawBody, info, action, { legacyCloseLabel: closeLabelLookup });
        resolved = await resolveLotLookup({ db, from, userId: user.id, userRoles, lookup });
      } catch (error) {
        if (![404, 409].includes(error.status)) throw error;
        const body = { ok: false, message: error.message, mensaje: error.message,
          error: error.code || 'LOT_LOOKUP_REJECTED', context: { inventory_changed: false } };
        await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'REJECTED' });
        return await finalizeHandledResponse(body);
      }
      action = resolved.resolvedAction;
      const body = { ok: true, message: resolved.message, mensaje: resolved.message,
        context: { ...resolved.context, lot_lookup: { source: 'BBC_STRUCTURED', action,
          ...(closeLabelLookup ? { incoming_action: CLOSE_WORKFLOW_ACTION } : {}) }, inventory_changed: false } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }

    if (hasStructuredPackagingIntent) {
      if (action !== 'CONFIRMAR_DESPACHO_SIIGO') {
        throw draftInputError('Revisa el despacho que quieres corregir. No se modificó inventario.');
      }
      if (!hasCapability(userRoles, CAPABILITIES.DISPATCH_CONFIRM)) {
        const msg = 'No tienes permiso para editar el embalaje del despacho.';
        const body = { ok: false, message: msg, mensaje: msg, error: 'RBAC_DENIED' };
        await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'REJECTED' });
        return await finalizeHandledResponse(body);
      }
      const dispatchText = currentUserText(rawBody, {}, { allowParams: false }).trim();
      if (!dispatchText || dispatchText !== currentText(rawBody, info).trim()) {
        throw draftInputError('No pude comprobar el mensaje original del embalaje. No se modificó inventario.');
      }
      const result = await advanceDispatchPackaging({ db, userId: user.id, rawText: dispatchText, params });
      if (!result.message || result.packaging) {
        throw draftInputError('Revisa el embalaje y confirma por separado. No se modificó inventario.');
      }
      const body = { ok: true, message: result.message, mensaje: result.message,
        context: { dispatch_packaging_intent: { source: 'BBC_STRUCTURED', kind: params.intencion_embalaje.tipo }, inventory_changed: false } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }

    const structuredCountQuestion = action === 'CERRAR_ORDEN_PRODUCCION'
      && params.editar_borrador === true && params.aclarar === 'conteo_conformes';
    let replacementCountRecovery;
    if (!Object.hasOwn(params, 'ver_borrador')
      && ['CERRAR_ORDEN_PRODUCCION', 'SOLICITAR_CIERRE_PRODUCCION', 'BUSCAR_LOTES', 'REPORTE_MERMA', 'UNKNOWN', 'MODO_CHARLA'].includes(action)
      && hasCapability(userRoles, CAPABILITIES.PRODUCTION_CLOSE)) {
      const independentText = currentUserText(rawBody, {}, { allowParams: false });
      const countText = independentText || contractUserText;
      const finishedCountUncertain = isUncertainConformingCount(countText);
      const finishedCountQuestion = structuredCountQuestion || finishedCountUncertain;
      const checkPendingMaterial = structuredCountQuestion || (!finishedCountUncertain
        && ['UNKNOWN', 'MODO_CHARLA'].includes(action) && hasUncertainReplacementQuantity(independentText));
      const draft = (finishedCountQuestion || checkPendingMaterial) ? await pendingCloseDraft(db, user.id) : null;
      if (draft?.orderId) {
        if (structuredCountQuestion) {
          checkDraftFields(params, ['editar_borrador', 'evidencia', 'aclarar'], 'Resuelve la duda antes de editar el borrador.');
          assertDraftEvidence(countText, params.evidencia);
        }
        const evidence = structuredCountQuestion ? params.evidencia : independentText;
        const product = checkPendingMaterial ? unresolvedReplacementCountSubject(independentText, draft.materialPending) : null;
        if (product && (!structuredCountQuestion
          || unresolvedReplacementCountSubject(evidence, draft.materialPending) === product)) {
          replacementCountRecovery = { text: independentText, source: structuredCountQuestion ? params.aclarar : action,
            pending: draft.materialPending };
          action = 'CERRAR_ORDEN_PRODUCCION';
          params = { id_orden: draft.orderId, avance_materiales: {
            intencion: 'CANTIDAD_REPOSICION_POR_VERIFICAR', producto: product, evidencia: evidence,
          } };
        } else if (finishedCountQuestion) {
          // Clarifications never advance the guide or regenerate a pending lot choice.
          action = 'CERRAR_ORDEN_PRODUCCION';
          const msg = clarifyDraft(action, 'conteo_conformes');
          const body = { ok: true, message: msg, mensaje: msg, context: { inventory_changed: false,
            close_clarification: { field: 'conteo_conformes', source: structuredCountQuestion ? 'BBC_STRUCTURED' : 'USER_TEXT' } } };
          await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'REJECTED' });
          return await finalizeHandledResponse(body);
        }
      }
    }

    const handleCloseDraft = async (userText, recoveredAction = null, recoveredReplacementCount = null) => {
      const recentAction = await lastProcessedWorkflowAction(db, from,
        { includeOtherWorkflows: Boolean(recoveredReplacementCount) });
      const implicitContext = recentAction === action;
      if (recoveredReplacementCount && !implicitContext) {
        throw draftInputError('Retoma el borrador de cierre antes de verificar esa cantidad. No cambié el borrador.');
      }
      let resumedOrderId = null;
      const transportText = currentUserText(rawBody, {}, { allowParams: false }).trim();
      if (!recentAction && action === CLOSE_WORKFLOW_ACTION && !recoveredAction && !envelope.closeJson
        && transportText && transportText === userText.trim() && isUnreferencedFinishedReport(transportText, params)) {
        const draft = await pendingCloseDraft(db, user.id);
        // The longer window only restores the context of a report, never a confirmation or a lot selection.
        if (draft?.orderId) {
          const lastAction = await lastProcessedWorkflowAction(db, from, { includeOtherWorkflows: true, closeDraftWindow: true });
          if (!lastAction || lastAction === CLOSE_WORKFLOW_ACTION) resumedOrderId = draft.orderId;
        }
      }
      const result = await advanceCloseGuide({ db, userId: user.id, rawText: userText, params,
        implicitContext: implicitContext || resumedOrderId !== null, requiredDraftOrderId: resumedOrderId, recoveredReplacementCount,
        recoveredEnvelope: envelope.closeJson === 'trailing-brace' });
      if (!result.message) throw draftInputError('Revisa el borrador y envía la confirmación por separado.');
      const context = { inventory_changed: false,
        ...(resumedOrderId !== null ? { close_draft_resumed: true } : {}),
        ...(result.closeDraftViewed ? { close_draft_viewed: true } : {}),
        ...(result.closeReport ? { close_report: true } : {}),
        ...(result.materialIntent ? { close_material_intent: result.materialIntent } : {}),
        ...(result.materialDraftRecovery ? { close_material_recovery: result.materialDraftRecovery } : {}),
        ...(envelope.closeJson ? { close_json_recovery: envelope.closeJson } : {}),
        ...(recoveredAction ? { close_action_recovery: recoveredAction } : {}),
      };
      const body = { ok: true, message: result.message, mensaje: result.message, context };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    };

    if (Object.hasOwn(params, 'ver_borrador')) {
      if (action !== 'CERRAR_ORDEN_PRODUCCION') throw draftInputError('Indica qué borrador de cierre quieres consultar.');
      if (!hasCapability(userRoles, CAPABILITIES.PRODUCTION_CLOSE)) {
        throw draftInputError('No tienes permiso para consultar este borrador de cierre.');
      }
      return await handleCloseDraft(currentUserText(rawBody, {}, { allowParams: false }));
    }

    if (replacementCountRecovery) {
      return await handleCloseDraft(replacementCountRecovery.text, replacementCountRecovery.source, replacementCountRecovery.pending);
    }
    if (envelope.closeJson === 'trailing-brace') {
      if (!hasCapability(userRoles, capabilityForAction(action))) throw draftInputError('No tienes permiso para editar este borrador.');
      return await handleCloseDraft(currentUserText(rawBody, {}, { allowParams: false }));
    }

    if (action === 'BUSCAR_LOTES') {
      const msg = 'Indica qué lotes quieres consultar para la reposición pendiente. No cambié el borrador.';
      checkDraftFields(params, ['id_orden', 'avance_materiales'], msg);
      if (params.avance_materiales?.intencion !== 'BUSCAR_LOTES') throw draftInputError(msg);
      if (!hasCapability(userRoles, CAPABILITIES.PRODUCTION_CLOSE)) {
        throw draftInputError('No tienes permiso para revisar este borrador de cierre.');
      }
      action = 'CERRAR_ORDEN_PRODUCCION';
      return await handleCloseDraft(currentUserText(rawBody, {}, { allowParams: false }), 'BUSCAR_LOTES');
    }

    const canPick = hasCapability(userRoles, CAPABILITIES.PRODUCTION_PICK);
    const nativeText = currentText(rawBody, {}).trim();
    const splitText = currentUserText(rawBody, {}, { allowParams: false }).trim();
    if (!hasStructuredPickIntent && canPick && isPickSplitInquiry(splitText) && ['MODO_CHARLA', 'CONFIRMAR_MATERIALES_PRODUCCION',
      'CERRAR_ORDEN_PRODUCCION', 'AJUSTAR_MATERIALES_PRODUCCION'].includes(action)) {
      const hasPickContext = await lastProcessedWorkflowAction(db, from) === 'CONFIRMAR_MATERIALES_PRODUCCION'
        && !await hasRecentReceptionContext(db, user.id, from);
      if (hasPickContext || action === 'CONFIRMAR_MATERIALES_PRODUCCION') {
        action = 'CONFIRMAR_MATERIALES_PRODUCCION';
        const { message } = hasPickContext ? await previewPickSplit({ db, userId: user.id, rawText: splitText })
          : { message: 'Revisa primero los materiales de la OP que quieres repartir. No cambié las reservas.' };
        const body = { ok: hasPickContext, message, mensaje: message, context: {
          picking_intent: { source: 'USER_TEXT', kind: 'split-inquiry' }, inventory_changed: false,
        } };
        await saveLog(db, { from, action, priority, payload: rawBody, response: body,
          status: hasPickContext ? 'PROCESSED' : 'REJECTED' });
        return await finalizeHandledResponse(body);
      }
    }
    const materialReview = !hasStructuredPickIntent && canPick && nativeText && nativeText === rawText.trim() && nativeText.length <= 120
      && ['MODO_CHARLA', 'CONFIRMAR_MATERIALES_PRODUCCION', 'CERRAR_ORDEN_PRODUCCION',
        'CONSULTAR_STOCK_MATERIA_PRIMA', 'CONSULTAR_STOCK_PRODUCTO_TERMINADO'].includes(action)
      ? await pendingPickReview(db, user.id) : null;
    if (pickedMaterial(materialReview?.choice, nativeText)
      && await lastProcessedWorkflowAction(db, from) === 'CONFIRMAR_MATERIALES_PRODUCCION'
      && !await hasRecentReceptionContext(db, user.id, from)) {
      action = 'CONFIRMAR_MATERIALES_PRODUCCION';
      const result = await advanceProductionPick({ db, userId: user.id, from, rawText: nativeText,
        intent: { kind: 'material-reply', review: materialReview } });
      const body = { ok: true, message: result.message, mensaje: result.message, context: {
        picking_intent: { source: 'USER_TEXT', kind: 'material-reply' }, inventory_changed: false,
      } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }
    if (hasStructuredPickIntent) {
      if (action !== 'CONFIRMAR_MATERIALES_PRODUCCION') {
        throw draftInputError('La consulta de alternativas debe hacerse desde el alistamiento. No cambié las reservas.');
      }
      if (!canPick) {
        const msg = 'No tienes permiso para revisar el alistamiento de producción.';
        await saveLog(db, { from, action, priority, payload: rawBody, response: { error: 'RBAC_DENIED' }, status: 'REJECTED' });
        return await finalizeHandledResponse({ ok: false, message: msg, mensaje: msg, error: 'RBAC_DENIED' });
      }
      const transportText = nativeText;
      const confirmedChange = explicitPickChangeConfirmation(transportText);
      const source = confirmedChange ? transportText : currentText(rawBody, info).trim();
      if (!confirmedChange && (!source || source !== rawText.trim())) {
        throw draftInputError('No pude comprobar el mensaje original. Dime qué material buscas. No cambié las reservas.');
      }
      const intent = confirmedChange ? null : structuredPickIntent(params, source);
      const explicitReview = (intent?.kind === 'review' || isPlainPickReview(source))
        && explicitReferences(source).length > 0;
      if (!explicitReview && await lastProcessedWorkflowAction(db, from) !== 'CONFIRMAR_MATERIALES_PRODUCCION') {
        const msg = 'Revisa primero los materiales de la OP que quieres alistar. No cambié las reservas.';
        const body = { ok: false, message: msg, mensaje: msg, error: 'PICK_REVIEW_REQUIRED' };
        await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'REJECTED' });
        return await finalizeHandledResponse(body);
      }
      const result = await advanceProductionPick({ db, userId: user.id, from, rawText: source, intent });
      const body = { ok: true, message: result.message, mensaje: result.message,
        context: confirmedChange ? { picking_confirmation: { source: 'USER_TEXT' } }
          : { picking_intent: { source: 'BBC_STRUCTURED', kind: intent.kind,
            ...(result.resolvedKind && result.resolvedKind !== intent.kind ? { resolved_kind: result.resolvedKind } : {}) },
          inventory_changed: false } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }
    const pickOnlyOperator = canPick && !hasCapability(userRoles, CAPABILITIES.PRODUCTION_CLOSE);
    if (pickOnlyOperator && action === 'CONFIRMAR_MATERIALES_PRODUCCION'
      && params.editar_borrador === true && params.aclarar === 'valor'
      && rawText.trim() && currentText(rawBody, {}).trim() === rawText.trim()
      && await pendingPickReview(db, user.id)
      && await lastProcessedWorkflowAction(db, from) === action
      && !await hasRecentReceptionContext(db, user.id, from)) {
      // BBC asked for clarification with draft fields, not a picking selection.
      const { message: msg } = await advanceProductionPick({ db, userId: user.id, from, rawText,
        intent: { kind: 'legacy-clarify-material' } });
      const body = { ok: true, message: msg, mensaje: msg, context: {
        picking_intent: { source: 'BBC_DRAFT_CLARIFICATION', resolved_kind: 'clarify-material' },
        inventory_changed: false,
      } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }
    const possibleMisroutedPick = action === 'CERRAR_ORDEN_PRODUCCION'
      && params.editar_borrador === true;
    const possiblePickFollowup = ['UNKNOWN', 'MODO_CHARLA', 'CERRAR_ORDEN_PRODUCCION',
      'CONFIRMAR_MATERIALES_PRODUCCION'].includes(action) && isPickDialogueReply(rawText);
    const pickEvidence = pickOnlyOperator && (possibleMisroutedPick || possiblePickFollowup)
      ? currentText(rawBody, info).trim() : '';
    const misroutedExplicitReview = possibleMisroutedPick && isPlainPickReview(pickEvidence)
      && explicitReferences(pickEvidence).length > 0;
    // Recover a picking correction before checking permissions for the wrong workflow.
    if (misroutedExplicitReview && pickEvidence === rawText.trim()
      && !await hasRecentReceptionContext(db, user.id, from)) {
      action = 'CONFIRMAR_MATERIALES_PRODUCCION';
      params = {};
    } else if (pickEvidence && pickEvidence === rawText.trim() && !hasProductionCloseIntent(pickEvidence)
      && !isPickReviewIntent(pickEvidence)) {
      const needsReview = possiblePickFollowup || pickOptionNumber(pickEvidence) !== null;
      if (needsReview || isPickCorrection(pickEvidence)) {
        const pickingReview = await pendingPickReview(db, user.id);
        const matchingContext = needsReview
          ? Boolean(pickingReview && await lastProcessedWorkflowAction(db, from) === 'CONFIRMAR_MATERIALES_PRODUCCION')
          : pickingReview || await recentPickNotificationReference(db, from);
        if (matchingContext && !await hasRecentReceptionContext(db, user.id, from)) {
          action = 'CONFIRMAR_MATERIALES_PRODUCCION';
          params = {};
        }
      }
    }

    const recoveredNumberedReason = action === 'CERRAR_ORDEN_PRODUCCION' ? recoverNumberedReasonDraftEdit(params) : null;
    if (recoveredNumberedReason) params = recoveredNumberedReason;
    const editingDraft = Object.hasOwn(params, 'editar_borrador');
    const materialCloseIntent = action === 'CERRAR_ORDEN_PRODUCCION'
      && (Object.hasOwn(params, 'reporte_cierre')
        || (params.avance_materiales && Object.hasOwn(params.avance_materiales, 'intencion')));
    if (editingDraft || materialCloseIntent) {
      const receptionEdit = action === 'AVANZAR_RECEPCION_GUIADA_OC';
      if (editingDraft && (params.editar_borrador !== true || (!receptionEdit && action !== 'CERRAR_ORDEN_PRODUCCION'))) {
        throw draftInputError('Elige el borrador de recepción o de cierre que quieres corregir.');
      }
      if (!hasCapability(userRoles, capabilityForAction(action))) {
        const msg = 'No tienes permiso para editar este borrador.';
        await saveLog(db, { from, action, priority, payload: rawBody, response: { error: 'RBAC_DENIED' }, status: 'REJECTED' });
        return await finalizeHandledResponse({ ok: false, message: msg, mensaje: msg, error: 'RBAC_DENIED' });
      }
      const numberedReason = action === 'CERRAR_ORDEN_PRODUCCION' && isNumberedCloseReasonEdit(params.avance_cierre);
      const userText = numberedReason ? currentUserText(rawBody, {}, { allowParams: false }) : materialCloseIntent
        ? (currentUserText(rawBody, {}, { allowParams: false }) || contractUserText)
        : currentText(rawBody, info);
      if (Object.hasOwn(params, 'aclarar')) {
        checkDraftFields(params, ['editar_borrador', 'evidencia', 'aclarar'],
          'Resuelve la duda antes de editar el borrador.');
        assertDraftEvidence(userText, params.evidencia);
        const msg = clarifyDraft(action, params.aclarar);
        const body = { ok: true, message: msg, mensaje: msg, context: { inventory_changed: false } };
        // A clarification is not the active workflow's new review.
        await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'REJECTED' });
        return await finalizeHandledResponse(body);
      }
      if (!receptionEdit) return await handleCloseDraft(userText, recoveredNumberedReason ? 'numbered-reason-envelope' : null);
      const result = await advanceGuidedReception({ db, params, rawText: userText, user, from });
      if (!result.message) throw draftInputError('Revisa el borrador y envía la confirmación por separado.');
      const body = { ok: true, message: result.message, mensaje: result.message,
        context: { reception: guidedReceptionContext(result) } };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }

    const recoveredDocument = await recoverRejectedDocumentAction({
      db,
      rawBody,
      action,
      params,
      eventText: contractUserText,
    });
    if (recoveredDocument) {
      responseContext.document_recovery = {
        source: 'PDF_TEXT_LAYER',
        original_action: info['@ction'] || info.action || 'UNKNOWN',
        status: recoveredDocument.status,
        diagnostics: recoveredDocument.diagnostics,
      };
      if (recoveredDocument.recovered) {
        console.log(`[webhook] Documento recuperado por texto nativo: "${action}" → "${recoveredDocument.action}"`);
        action = recoveredDocument.action;
        params = recoveredDocument.params;
      }
    }

    // Un borrador de despacho pendiente tiene prioridad sobre los extractores
    // genéricos de producción: «0 cajas y 0 tapas» pertenece al embalaje.
    if (rawText && hasCapability(user.roles || [user.rol_nombre], CAPABILITIES.DISPATCH_CONFIRM)
      && ['UNKNOWN', 'MODO_CHARLA', 'CONFIRMAR_DESPACHO_SIIGO',
        'CERRAR_ORDEN_PRODUCCION', 'REPORTE_MERMA'].includes(action)) {
      const packagingDraft = await pendingDispatchPackagingDraft(db, user.id);
      if (packagingDraft && /\b(?:cajas?|tapas?|opci[oó]n|embalaje|despacho|borrador)\b|^\s*\d+\s*$/iu.test(rawText)) {
        action = 'CONFIRMAR_DESPACHO_SIIGO';
        params = {};
      }
    }

    // El mensaje inicial puede omitir el destino. Guardamos la solicitud en el
    // log de la pregunta; una respuesta corta solo retoma la pregunta más
    // reciente del mismo remitente, nunca una OP ni un destino por defecto.
    const productionRequest = productionRequestIntent(contractUserText);
    let activeStockProductionDraft = null;
    let acknowledgedStockCorrection = null;
    if (!productionRequest && productionReleaseFollowup(contractUserText)
      && ['UNKNOWN', 'MODO_CHARLA', 'LIBERAR_ORDEN_PRODUCCION',
        'CONFIRMAR_MATERIALES_PRODUCCION', 'AJUSTAR_MATERIALES_PRODUCCION',
        'CONSULTAR_PEDIDOS_CLIENTE_PENDIENTES'].includes(action)) {
      activeStockProductionDraft = await pendingStockProductionDraft(db, from);
      if (productionReleaseAffirmation(contractUserText)) {
        const acknowledged = await acknowledgedStockQuantity(db, from, contractUserText);
        if (acknowledged) activeStockProductionDraft = { draft: acknowledged.draft, needsReview: false };
        acknowledgedStockCorrection = acknowledged?.quantity || null;
      }
      if (activeStockProductionDraft) {
        action = 'LIBERAR_ORDEN_PRODUCCION';
        params = {};
      }
    }
    if (productionRequest && ['UNKNOWN', 'MODO_CHARLA', 'LIBERAR_ORDEN_PRODUCCION',
      'CONSULTAR_PEDIDOS_CLIENTE_PENDIENTES'].includes(action)) {
      action = 'LIBERAR_ORDEN_PRODUCCION';
      params = productionRequest;
    } else if (['UNKNOWN', 'MODO_CHARLA', 'LIBERAR_ORDEN_PRODUCCION',
      'CONSULTAR_PEDIDOS_CLIENTE_PENDIENTES'].includes(action)) {
      const pendingProduction = await findRecentProductionDestinationQuestion(db, from, contractUserText);
      if (pendingProduction?.origin === 'STOCK_SEGURIDAD') {
        action = 'LIBERAR_ORDEN_PRODUCCION';
        params = { ...pendingProduction.request, origen_tipo: 'STOCK_SEGURIDAD' };
      } else if (pendingProduction?.origin === 'OC_CLIENTE') {
        action = 'CONSULTAR_PEDIDOS_CLIENTE_PENDIENTES';
        params = {};
        responseContext.pending_production = pendingProduction.request;
      }
    }

    const contextualPickCorrection = Boolean(rawText && isPickCorrection(rawText)
      && !isPickReviewIntent(rawText));
    const pendingPickOption = rawText && pickOptionNumber(rawText) !== null
      && hasCapability(user.roles || [user.rol_nombre], CAPABILITIES.PRODUCTION_PICK)
      ? (await pendingPickReview(db, user.id))?.choice : null;
    const lastWorkflowAction = contextualPickCorrection
      ? await lastProcessedWorkflowAction(db, from) : null;
    // La respuesta libre de BBC no debe desplazar una corrección inequívoca del
    // último alistamiento. Exigimos además un resumen activo del mismo usuario.
    const activePickCorrection = contextualPickCorrection
      && lastWorkflowAction === 'CONFIRMAR_MATERIALES_PRODUCCION'
      && hasCapability(user.roles || [user.rol_nombre], CAPABILITIES.PRODUCTION_PICK)
      ? await pendingPickReview(db, user.id) : null;
    if (activePickCorrection && ['UNKNOWN', 'MODO_CHARLA',
      'CERRAR_ORDEN_PRODUCCION', 'CONFIRMAR_MATERIALES_PRODUCCION'].includes(action)) {
      action = 'CONFIRMAR_MATERIALES_PRODUCCION';
      params = {};
    }
    // Un alistador no puede cerrar una OP. Si una transcripción parcial expresa
    // una corrección de materiales, no se debe enviar al cierre ni a su RBAC.
    // La guía de alistamiento pedirá OP/partida si el contexto no es inequívoco.
    if (pickOnlyOperator && contextualPickCorrection
      && !await hasRecentReceptionContext(db, user.id, from)
      && ['CERRAR_ORDEN_PRODUCCION', 'SOLICITAR_CIERRE_PRODUCCION',
        'UNKNOWN', 'MODO_CHARLA', 'CONFIRMAR_MATERIALES_PRODUCCION'].includes(action)) {
      action = 'CONFIRMAR_MATERIALES_PRODUCCION';
      params = {};
    }
    if (pendingPickOption && ['UNKNOWN', 'MODO_CHARLA', 'CERRAR_ORDEN_PRODUCCION',
      'CONFIRMAR_MATERIALES_PRODUCCION'].includes(action)) {
      action = 'CONFIRMAR_MATERIALES_PRODUCCION';
      params = {};
    }
    // La clasificación del modelo no prevalece sobre el último resumen real:
    // una corrección breve tras recepción o cierre no pertenece al alistamiento.
    if (action === 'CONFIRMAR_MATERIALES_PRODUCCION' && contextualPickCorrection
      && !pickOnlyOperator
      && lastWorkflowAction && lastWorkflowAction !== 'CONFIRMAR_MATERIALES_PRODUCCION') {
      action = 'MODO_CHARLA';
      params = {};
    }

    let confirmedReceptionReference = null;
    let selectedPreparationReference = null;
    if (['UNKNOWN', 'MODO_CHARLA', 'PREPARAR_RECEPCION_OC', 'PREPARAR_RECEPCION_MAQUILA',
      'CONFIRMAR_RECEPCION_OC'].includes(action)) {
      const receptionIntent = preparationIntentFromText(rawText, {
        allowTruncated: ['PREPARAR_RECEPCION_OC', 'PREPARAR_RECEPCION_MAQUILA'].includes(action),
      });
      confirmedReceptionReference = receptionIntent
        ? null
        : await findContextualReceptionPreparationReference(db, from, rawText, { action, params });
      const selected = receptionIntent || confirmedReceptionReference;
      if (selected) {
        selectedPreparationReference = selected;
        action = selected.kind === 'MQ' ? 'PREPARAR_RECEPCION_MAQUILA' : 'PREPARAR_RECEPCION_OC';
        params = selected.kind === 'MQ'
          ? { orden_maquila_id: selected.id }
          : { orden_compra_id: selected.id };
      }
    }
    if (!selectedPreparationReference && skuReviewReply(rawText)
      && ['UNKNOWN', 'MODO_CHARLA', 'PREPARAR_RECEPCION_OC', 'CONFIRMAR_RECEPCION_OC',
        'CERRAR_ORDEN_PRODUCCION', 'CONFIRMAR_MATERIALES_PRODUCCION', 'REPORTE_MERMA'].includes(action)
      && await hasPendingSkuReview(db, user.id, from)
      && await hasRecentReceptionContext(db, user.id, from)) {
      action = 'AVANZAR_RECEPCION_GUIADA_OC';
      params = { avance: {} };
    }
    const correctionReferences = isReceptionCorrectionRequest(rawText)
      ? typedReceptionReferences(rawText) : [];
    const explicitReceptionCorrection = correctionReferences.length === 1
      && ['OC', 'IO'].includes(correctionReferences[0].kind);
    if (!selectedPreparationReference && isReceptionCorrectionRequest(rawText)
      && ['UNKNOWN', 'MODO_CHARLA', 'PREPARAR_RECEPCION_OC', 'CONFIRMAR_RECEPCION_OC',
        'CERRAR_ORDEN_PRODUCCION', 'REPORTE_MERMA'].includes(action)
      && (explicitReceptionCorrection || await hasRecentReceptionContext(db, user.id, from))) {
      action = 'AVANZAR_RECEPCION_GUIADA_OC';
      params = { avance: params.avance || {}, correccion: true };
    }
    if (!selectedPreparationReference && isReceptionContextualField(rawText)
      && ['UNKNOWN', 'MODO_CHARLA', 'PREPARAR_RECEPCION_OC', 'CONFIRMAR_RECEPCION_OC',
        'CERRAR_ORDEN_PRODUCCION', 'REPORTE_MERMA'].includes(action)
      && await hasRecentReceptionContext(db, user.id, from)) {
      action = 'AVANZAR_RECEPCION_GUIADA_OC';
      params = { avance: {} };
    }
    const spokenReceptionConfirmation = noisySpokenReceptionConfirmationReference(rawText);
    if (spokenReceptionConfirmation && !selectedPreparationReference
      && ['UNKNOWN', 'MODO_CHARLA', 'CONFIRMAR_RECEPCION_OC',
        'AVANZAR_RECEPCION_GUIADA_OC'].includes(action)) {
      const preview = await recentlyDisplayedFinalReceptionPreview(db, user.id, from)
        || await activeFinalReceptionPreview(db, user.id, spokenReceptionConfirmation.id);
      if (Number(preview?.orden_compra_id) === spokenReceptionConfirmation.id) {
        const order = await findPurchaseOrder(db, { orden_compra_id: preview.orden_compra_id });
        const identifier = purchaseOrderReceptionIdentifier(order);
        if (identifier === `${spokenReceptionConfirmation.kind} ID ${spokenReceptionConfirmation.id}`) {
          action = 'CONFIRMAR_RECEPCION_OC';
          params = { orden_compra_id: spokenReceptionConfirmation.id, confirmacion_final: true };
        }
      }
    }
    const receptionAttempt = incompleteReceptionAttempt(rawBody, info, rawText);
    const receiptNamedInAttempt = /\brecepci[oó]n\b|\b(?:OC|IO)\s*(?:ID\s*)?\d+\b/iu.test(receptionAttempt || '');
    const incompleteReceptionPreview = receptionAttempt && !receiptNamedInAttempt
      ? await recentlyDisplayedFinalReceptionPreview(db, user.id, from) : null;
    const guideIncompleteReception = Boolean(receptionAttempt)
      && (receiptNamedInAttempt || action === 'CONFIRMAR_RECEPCION_OC'
        || Boolean(incompleteReceptionPreview));
    if (guideIncompleteReception) {
      action = 'CONFIRMAR_RECEPCION_OC';
      params = {};
    }
    const mismatch = documentMismatch(rawText);
    if (!selectedPreparationReference && (mismatch.lote || mismatch.fecha_vencimiento)
      && ['UNKNOWN', 'MODO_CHARLA', 'PREPARAR_RECEPCION_OC', 'CONFIRMAR_RECEPCION_OC'].includes(action)
      && await hasSelectedGuidedSku(db, user.id, from)) {
      action = 'AVANZAR_RECEPCION_GUIADA_OC';
      params = { avance: {} };
    }

    // El texto del alistador es la fuente de verdad. Una corrección (incluida
    // una negación mal transcrita) nunca puede activar el consumo de materiales,
    // aunque el modelo la haya clasificado como confirmación.
    if (rawText && ['UNKNOWN', 'MODO_CHARLA', 'CONFIRMAR_MATERIALES_PRODUCCION',
      'EXCEPCION_PICKING', 'AJUSTAR_MATERIALES_PRODUCCION', 'CERRAR_ORDEN_PRODUCCION'].includes(action)) {
      const pickReviewIntent = isPickReviewIntent(rawText);
      const pickCorrection = isPickCorrection(rawText);
      if (action === 'CONFIRMAR_MATERIALES_PRODUCCION' || pickReviewIntent || pickCorrection) {
        const activePick = pickCorrection && !pickReviewIntent
          ? await pendingPickReview(db, user.id) : null;
        const notifiedPick = pickCorrection && !activePick
          && !/RECEPCION/u.test(lastWorkflowAction || '')
          && lastWorkflowAction !== 'CERRAR_ORDEN_PRODUCCION'
          ? await recentPickNotificationReference(db, from) : null;
        if (action === 'CONFIRMAR_MATERIALES_PRODUCCION'
          || pickReviewIntent || (pickCorrection && activePick
            && lastWorkflowAction === 'CONFIRMAR_MATERIALES_PRODUCCION')
          || (pickCorrection && notifiedPick)) {
          action = 'CONFIRMAR_MATERIALES_PRODUCCION';
          params = {};
        }
      }
    }

    if (['UNKNOWN', 'MODO_CHARLA'].includes(action) && rawText
      && hasCapability(user.roles || [user.rol_nombre], CAPABILITIES.PRODUCTION_CLOSE)) {
      const notifiedOrderId = await notifiedProductionCloseReference(db, from, rawText);
      if (notifiedOrderId) {
        action = 'CERRAR_ORDEN_PRODUCCION';
        params = { id_orden: notifiedOrderId };
      }
    }

    const closeContextAction = ['CERRAR_ORDEN_PRODUCCION', 'REPORTE_MERMA', 'UNKNOWN', 'MODO_CHARLA'].includes(action);
    const activeCloseDraft = rawText && closeContextAction
      ? await pendingCloseDraft(db, user.id) : null;
    const standaloneMaterialWaste = Boolean(parseWasteMessage(rawText)?.product)
      && !hasProductionCloseIntent(rawText);
    if (standaloneMaterialWaste && activeCloseDraft?.orderId
      && ['UNKNOWN', 'MODO_CHARLA', 'REPORTE_MERMA'].includes(action)) {
      action = 'CERRAR_ORDEN_PRODUCCION';
      params = {};
    } else if (action === 'CERRAR_ORDEN_PRODUCCION' && standaloneMaterialWaste
      && !activeCloseDraft?.orderId) {
      action = 'REPORTE_MERMA';
      params = {};
    }
    if (['UNKNOWN', 'MODO_CHARLA', 'REPORTE_MERMA'].includes(action) && rawText) {
      const explicitWasteReport = /^\s*(?:reporta|registra|registrar)\s+(?:una\s+)?merma\b/iu.test(rawText);
      const groundedFinishedCorrection = activeCloseDraft?.orderId
        && Object.keys(groundedCloseCorrection(rawText, params)).length > 0;
      if ((['UNKNOWN', 'MODO_CHARLA'].includes(action) && hasProductionCloseIntent(rawText))
        || ((isCloseFollowup(rawText, activeCloseDraft) || groundedFinishedCorrection)
          && !explicitWasteReport && !standaloneMaterialWaste)) {
        action = 'CERRAR_ORDEN_PRODUCCION';
        params = { ...(groundedFinishedCorrection ? { correccion_pt: params.correccion_pt } : {}),
          ...(activeCloseDraft?.materialPending?.damageReport || activeCloseDraft?.materials?.length
            ? { avance_materiales: params.avance_materiales } : {}) };
      }
    }

    if (['UNKNOWN', 'MODO_CHARLA'].includes(action) && rawText) {
      const activeWaste = parseCauseReply(rawText)
        ? await pendingWasteDraft(db, user.id) : null;
      if (parseWasteMessage(rawText) || activeWaste) {
        action = 'REPORTE_MERMA';
        params = activeWaste ? {} : params;
      }
    }

    const bodegaId = await getDefaultBodega(db);

    params = normalizeOperationalParams(action, params, rawText);

    const cierreDetectado = parseProductionCloseInput(rawText);
    if (cierreDetectado && (action === 'UNKNOWN' || action === 'MODO_CHARLA' || action === 'CERRAR_ORDEN_PRODUCCION' || action === 'SOLICITAR_CIERRE_PRODUCCION')) {
      action = 'CERRAR_ORDEN_PRODUCCION';
      params = normalizeOperationalParams(action, {
        ...cierreDetectado.params,
        ...params,
        id_orden: firstDefined(cierreDetectado.params.id_orden, params.id_orden),
        cantidad_real: firstDefined(cierreDetectado.params.cantidad_real, params.cantidad_real),
        merma: firstDefined(cierreDetectado.params.merma, params.merma),
        motivo_merma: firstDefined(params.motivo_merma, cierreDetectado.params.motivo_merma),
        ubicacion: firstDefined(params.ubicacion, cierreDetectado.params.ubicacion),
        fecha_venc: firstDefined(params.fecha_venc, cierreDetectado.params.fecha_venc),
      }, rawText);
    }

    if (action === 'CONSULTAR_TRAZABILIDAD_LOTE' && hasDispatchIntent(rawText)) {
      action = 'MODO_CHARLA';
      params = {
        texto: 'El despacho debe originarse en una factura de venta de Siigo. Puedo consultar nuevas facturas o confirmar una tarea de despacho existente.',
      };
    }

    // Un borrador de OP de stock abierto conserva su propia conversación aunque
    // el clasificador intente mover una corrección de producto/cantidad a otro flujo.
    if (activeStockProductionDraft && productionReleaseFollowup(contractUserText)) {
      action = 'LIBERAR_ORDEN_PRODUCCION';
      params = {};
    }

    // Flujos retirados (depuracion 2026-09-17): se responde con la guia hacia
    // el flujo vigente y no se ejecuta ninguna operacion.
    const retiredMessage = retiredActionMessage(action);
    if (retiredMessage) {
      const msg = `⚠️ ${retiredMessage}`;
      await saveLog(db, { from, action, priority, payload: rawBody, response: { error: 'RETIRED_FLOW' }, status: 'REJECTED' });
      return await finalizeHandledResponse({ ok: false, message: msg, mensaje: msg, error: 'RETIRED_FLOW' });
    }

    const rolRaw = user.rol_nombre || '';
    const roles = user.roles || [rolRaw].filter(Boolean);
    const requiredCapability = capabilityForAction(action);
    if (requiredCapability && !hasCapability(roles, requiredCapability)) {
      const msg = `🚫 No tienes permiso para ejecutar *${action}*.\nTus roles: ${roles.join(', ') || 'sin rol'}`;
      await saveLog(db, { from, action, priority, payload: rawBody, response: { error: 'RBAC_DENIED' }, status: 'REJECTED' });
      return await finalizeHandledResponse({ ok: false, message: msg, mensaje: msg, error: 'RBAC_DENIED', rol: rolRaw, roles });
    }

    if (guideIncompleteReception) {
      const references = typedReceptionReferences(receptionAttempt);
      const requestedReference = references.length === 1
        && ['OC', 'IO'].includes(references[0].kind) ? references[0] : null;
      let preview = incompleteReceptionPreview
        || await recentlyDisplayedFinalReceptionPreview(db, user.id, from);
      if (requestedReference && Number(preview?.orden_compra_id) !== requestedReference.id) {
        preview = null;
      }
      if (!preview) {
        try {
          preview = await activeFinalReceptionPreview(db, user.id,
            requestedReference?.id || null);
        } catch (error) {
          if (error.status !== 409) throw error;
        }
      }
      const order = preview
        ? await findPurchaseOrder(db, { orden_compra_id: preview.orden_compra_id }) : null;
      const identifier = order ? purchaseOrderReceptionIdentifier(order).replace(/\*/gu, '') : null;
      const referenceMatches = !requestedReference || identifier?.startsWith(requestedReference.kind);
      const msg = identifier && referenceMatches
        ? `🧾 Vas bien, pero ese mensaje está incompleto y no confirmó la recepción ${identifier}. Revisa el resumen y envía esta frase completa en un solo mensaje: «Confirmo la recepción ${identifier}». No se modificó inventario.`
        : requestedReference
          ? `🧾 No encuentro una recepción ${requestedReference.kind} ID ${requestedReference.id} lista para confirmar en tu usuario. Solicita o revisa su resumen antes de continuar; solo entonces envía «Confirmo la recepción ${requestedReference.kind} ID ${requestedReference.id}» en un solo mensaje. No se modificó inventario.`
          : '🧾 Ese mensaje no confirmó ninguna recepción. Revisa el resumen de la recepción que quieres cerrar y envía en un solo mensaje «Confirmo la recepción OC ID [número]» (o «IO ID [número]», según la orden). No se modificó inventario.';
      if (preview) responseContext.reception = {
        reception_id: preview.recepcion_id,
        purchase_order_id: preview.orden_compra_id,
        requires_confirmation: true,
        inventory_changed: false,
      };
      const body = { ok: true, message: msg, mensaje: msg, context: responseContext };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }

    let mensaje = '';

    if (action === 'REPORTE_MERMA' && !params.id_lote
      && !parseWasteReferences(rawText).id_lote) {
      const msg = '🏭 Si el material se dañó durante una *orden de producción*, repórtalo únicamente al *cerrar la producción*. En ese cierre indicarás las unidades conformes y no conformes, y cada material repuesto con cantidad, lote y causa. No necesitas reportar la merma ahora ni volver a indicar la OP en este paso.\n\nSi se trata de una merma de bodega ajena a una OP, indica el lote y la ubicación para registrarla.\n\nTodavía no se registró merma ni se modificó inventario.';
      const body = { ok: true, message: msg, mensaje: msg, context: responseContext };
      await saveLog(db, { from, action, priority, payload: rawBody, response: body, status: 'PROCESSED' });
      return await finalizeHandledResponse(body);
    }

    assertOperationalIntent(action, rawBody, info);
    params = additionalOperationInput(action, params, rawBody, info);

    let guidedWasteDraft = null;
    let wasteReasonSupported = false;
    if (action === 'REPORTE_MERMA' && params.motivo) {
      try {
        assertWasteReasonEvidence(currentText(rawBody, info), params.motivo);
        wasteReasonSupported = true;
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
    if (action === 'REPORTE_MERMA' && !params.confirmar_nueva_merma
      && (!params.id_item || !params.cantidad || !params.motivo
        || isGenericWasteReason(params.motivo) || !wasteReasonSupported
        || (!params.id_orden && !params.id_lote)
        || (params.id_orden && !explicitReferences(currentText(rawBody, info)).length))) {
      const guided = await advanceWasteGuide({ db, userId: user.id, from,
        rawText: currentText(rawBody, info), params });
      if (guided.message) {
        const body = { ok: true, message: guided.message, mensaje: guided.message,
          context: responseContext };
        await saveLog(db, { from, action, priority, payload: rawBody,
          response: body, status: 'PROCESSED' });
        return await finalizeHandledResponse(body);
      }
      params = guided.params;
      guidedWasteDraft = guided.draft;
    }

    let guidedCloseDraft = null;
    let closeConfirmationSnapshot = null;
    if (action === 'CERRAR_ORDEN_PRODUCCION') {
      const closeText = currentText(rawBody, info);
      const guided = await advanceCloseGuide({ db, userId: user.id, from,
        rawText: closeText, params });
      if (guided.message) {
        const body = { ok: true, message: guided.message, mensaje: guided.message,
          context: responseContext };
        await saveLog(db, { from, action, priority, payload: rawBody,
          response: body, status: 'PROCESSED' });
        return await finalizeHandledResponse(body);
      }
      params = guided.params;
      guidedCloseDraft = guided.draft;
      closeConfirmationSnapshot = guided.confirmationSnapshot;
    }

    switch (action) {

      case 'CONSULTAR_RECEPCIONES_PENDIENTES': {
        let [available, outsourcing] = await Promise.all([
          listAvailablePurchaseOrderReceptions({ db, limit: 10 }),
          listAvailableOutsourcingReceptions({ db, limit: 10 }),
        ]);
        if (!available.length && !outsourcing.length) {
          mensaje = 'No hay recepciones pendientes disponibles.';
        } else {
          const compact = buildPendingReceptionsMessage({ available, outsourcing, formatDateOnly });
          mensaje = compact.message;
          available = compact.shownAvailable;
          outsourcing = compact.shownOutsourcing;
        }
        responseContext.available_receptions = available.map(order => ({
          purchase_order_id: Number(order.id),
          purchase_order_number: order.numero,
          reception_type: order.tipo_recepcion,
          pending_items: order.items.length,
        }));
        responseContext.available_outsourcing_receptions = outsourcing.map(order => ({
          outsourcing_order_id: Number(order.id),
          outsourcing_order_code: order.codigo,
          purchase_order_id: Number(order.orden_compra_id),
          reception_type: 'MAQUILA_3Q',
          pending_quantity: order.cantidad_pendiente,
        }));
        responseContext.inventory_changed = false;
        break;
      }

      case 'REVISAR_BORRADOR_ORDEN_COMPRA': {
        const draft = await reviewPurchaseOrderDocumentDraft({ db, params });
        const items = draft.items.map(item =>
          `- ${item.sku} - ${item.descripcion || 'Producto'}: ${Number(item.cantidad)} ${item.unidad || ''}`
        );
        mensaje = [
          `Revision de OC ID ${draft.id} | ${draft.referencia_documento}.`,
          `Proveedor: ${draft.destinatario_nombre || 'N/A'}`,
          `Fecha: ${formatDateOnly(draft.fecha_documento)}`,
          ...items,
          ...(draft.warnings || []).map(warning => `Advertencia: ${warning}`),
          draft.orden_compra_id
            ? `Ya fue creada como OC operativa #${draft.orden_compra_id}.`
            : draft.estado === 'PENDIENTE_REVISION' && !(draft.warnings || []).length
              ? `Para crearla escribe: Confirmo la orden de compra ID ${draft.id}`
              : 'Debe corregirse desde el dashboard antes de crear la OC.',
          'No se modifico inventario.',
        ].join('\n');
        responseContext.purchase_order_draft = {
          id: draft.id,
          state: draft.estado,
          purchase_order_id: draft.orden_compra_id || null,
          inventory_changed: false,
        };
        break;
      }

      case 'CONFIRMAR_BORRADOR_ORDEN_COMPRA': {
        const order = await confirmPurchaseOrderDocumentDraft({ db, params, rawText, user });
        mensaje = order.duplicate
          ? `La OC ${order.numero} ya estaba creada. No se duplico y no se modifico inventario.`
          : `OC ${order.numero} creada y disponible para recepcion fisica. No se modifico inventario.`;
        responseContext.purchase_order = {
          id: order.id,
          number: order.numero,
          state: order.estado,
          duplicate: Boolean(order.duplicate),
          inventory_changed: false,
        };
        break;
      }

      case 'PREPARAR_RECEPCION_OC': {
        const prepared = await prepareReceptionFromPurchaseOrder({
          db,
          params: purchaseOrderParamsFromText(params, rawText),
          userId: user.id,
          rawText,
          requireExplicitTextReference: true,
          confirmedReference: confirmedReceptionReference,
        });
        if (prepared.alreadyCompleted) {
          mensaje = `${purchaseOrderReceptionIdentifier(prepared.order)} | ${prepared.order.numero} ya fue recibida en ${prepared.reception.numero}. No se modifico inventario.`;
          responseContext.reception = {
            reception_id: prepared.reception.id,
            purchase_order_id: prepared.order.id,
            already_completed: true,
          };
          break;
        }
        const resume = prepared.reception.duplicate
          ? await guidedReceptionResume(db, prepared.order, prepared.reception, user.id) : null;
        if (resume) {
          mensaje = resume;
          responseContext.reception = {
            reception_id: prepared.reception.id,
            reception_number: prepared.reception.numero,
            purchase_order_id: prepared.order.id,
            inventory_changed: false,
          };
          break;
        }
        const pending = prepared.reception.items.map(item =>
          `- ${item.sku} - ${item.producto}: ${Number(item.cantidad_pendiente)} ${item.unidad || ''}`
          + `${item.lote_interno_sugerido ? ` | lote interno a generar ${item.lote_interno_sugerido} (proveedor sin lote)`
            : item.lote_documento ? ` | PDF propone lote ${item.lote_documento}` : ' | lote proveedor requerido'}`
          + `${item.fecha_vencimiento_documento ? ` | PDF propone vencimiento ${item.fecha_vencimiento_documento}` : ''}`
          + `${item.ubicacion_sugerida ? ` | ubicacion sugerida ${item.ubicacion_sugerida}` : ''}`
        );
        mensaje = [
          `Recepcion preparada para ${purchaseOrderReceptionIdentifier(prepared.order)} | ${prepared.order.numero}.`,
          `Borrador: ${prepared.reception.numero}`,
          `Proveedor: ${prepared.order.proveedor_nombre || 'N/A'}`,
          'Pendiente fisico:',
          ...pending,
          '¿Con qué SKU o producto quieres comenzar? Responde solo con el SKU o nombre; esta recepción ya está seleccionada. Después puedes enviar cantidad, condición y ubicación juntas o por separado. Si el PDF trae lote y vencimiento, se propondrán para que los verifiques con la etiqueta física.',
          prepared.reception.items.some(item => item.lote_interno_sugerido)
            ? 'Los SKU configurados sin lote del proveedor tendrán el lote interno indicado; no necesitas dictarlo. El vencimiento siempre debe verificarse con el producto físico.' : null,
          'Tambien puedes enviar el reporte completo de todos los productos como hasta ahora. Si interpreto una palabra por contexto, lo mostrare en el resumen para que la verifiques.',
          `Antes de afectar inventario deberas escribir: Confirmo la recepcion ${purchaseOrderReceptionIdentifier(prepared.order)}`,
        ].filter(Boolean).join('\n');
        responseContext.reception = {
          reception_id: prepared.reception.id,
          reception_number: prepared.reception.numero,
          purchase_order_id: prepared.order.id,
          inventory_changed: false,
        };
        break;
      }

      case 'CONFIRMAR_RECEPCION_OC': {
        const confirmation = await confirmReceptionFromWhatsApp({
          db,
          params: receptionPartidas(purchaseOrderParamsFromText(params, rawText), { rawText }),
          rawText,
          user,
        });
        if (confirmation.requires_confirmation) {
          mensaje = confirmation.message;
          responseContext.reception = {
            reception_id: confirmation.recepcion_id,
            reception_number: confirmation.numero,
            purchase_order_id: confirmation.orden_compra_id,
            item_count: confirmation.item_count,
            requires_confirmation: true,
            inventory_changed: false,
          };
        } else if (confirmation.already_completed) {
          mensaje = `${purchaseOrderReceptionIdentifier({ id: confirmation.orden_compra_id, tipo_recepcion: confirmation.tipo_recepcion })} | ${confirmation.orden_compra_numero} ya fue recibida en ${confirmation.numero}. No se modifico inventario.`;
          responseContext.reception = confirmation;
        } else {
          const lines = (confirmation.items || []).flatMap(item => [
            `- ${item.sku}: recibido ${Number(item.recibido || 0)}, disponible ${Number(item.disponible || item.aceptado || 0)}, cuarentena ${Number(item.cuarentena || 0)}, rechazado ${Number(item.rechazado || item.danado || 0)}`,
            ...(item.distribuciones || []).filter(part => part.internalLot).map(part =>
              `  ${part.condition}: ${Number(part.quantity)} ${part.internalSource ? '· lote interno de origen' : '· lote del proveedor'} ${part.supplierLot} · lote interno de ${part.condition.toLowerCase()} ${part.lot}`
            ),
          ]);
          mensaje = [
            `Recepcion ${confirmation.numero} confirmada contra ${purchaseOrderReceptionIdentifier({ id: confirmation.orden_compra_id, tipo_recepcion: confirmation.tipo_recepcion })} | ${confirmation.orden_compra_numero}.`,
            ...lines,
            confirmation.diferencia
              ? 'Se registraron diferencias para seguimiento.'
              : 'La recepcion coincide con las cantidades esperadas.',
          ].join('\n');
          responseContext.reception = confirmation;
        }
        break;
      }

      case 'AVANZAR_RECEPCION_GUIADA_OC': {
        const result = await advanceGuidedReception({ db, params, rawText, user, from });
        mensaje = result.message;
        responseContext.reception = guidedReceptionContext(result);
        break;
      }

      case 'PREPARAR_RECEPCION_MAQUILA': {
        const prepared = await prepareReceptionFromOutsourcing({
          db,
          params,
          userId: user.id,
          rawText,
          requireExplicitTextReference: true,
          confirmedReference: selectedPreparationReference,
        });
        if (prepared.alreadyCompleted) {
          mensaje = `La orden ${prepared.order.codigo} ya fue recibida en ${prepared.reception.numero}. No se modifico inventario.`;
          responseContext.reception = {
            reception_id: prepared.reception.id,
            purchase_order_id: prepared.order.orden_compra_id,
            outsourcing_order_id: prepared.order.id,
            already_completed: true,
            inventory_changed: false,
          };
          break;
        }
        const pending = prepared.reception.items.map(item =>
          `- ${item.sku} - ${item.producto}: ${Number(item.cantidad_pendiente)} ${item.unidad || ''}`
          + `${item.lote_interno_sugerido ? ` | lote interno a generar ${item.lote_interno_sugerido} (proveedor sin lote)` : ''}`
          + `${item.ubicacion_sugerida ? ` | ubicacion sugerida ${item.ubicacion_sugerida}` : ''}`
        );
        mensaje = [
          `Recepcion preparada para MQ ID ${prepared.order.id} | ${prepared.order.codigo}.`,
          `OC conciliada: ${prepared.order.orden_compra_numero}`,
          `Borrador: ${prepared.reception.numero}`,
          `Proveedor: ${prepared.order.proveedor_nombre || '3Q'}`,
          'Pendiente fisico:',
          ...pending,
          'Indica cantidad, condicion, lote, vencimiento y ubicacion. Puedes escribir los datos o adjuntar el PDF de entrega 3Q con la instruccion y el MQ ID.',
          prepared.reception.items.some(item => item.lote_interno_sugerido)
            ? 'Para los SKU configurados sin lote del proveedor, no necesitas dictar el lote interno indicado. Verifica siempre el vencimiento físico.' : null,
          `Antes de afectar inventario deberas escribir: Confirmo la recepcion MQ ID ${prepared.order.id}`,
        ].filter(Boolean).join('\n');
        responseContext.reception = {
          reception_id: prepared.reception.id,
          reception_number: prepared.reception.numero,
          purchase_order_id: prepared.order.orden_compra_id,
          outsourcing_order_id: prepared.order.id,
          inventory_changed: false,
        };
        break;
      }

      case 'CONFIRMAR_RECEPCION_MAQUILA': {
        const confirmation = await confirmOutsourcingReceptionFromWhatsApp({
          db,
          params: receptionPartidas(params, { rawText }),
          rawText,
          user,
        });
        if (confirmation.requires_confirmation) {
          mensaje = confirmation.message;
          responseContext.reception = {
            reception_id: confirmation.recepcion_id,
            reception_number: confirmation.numero,
            purchase_order_id: confirmation.orden_compra_id,
            outsourcing_order_id: confirmation.orden_maquila_id,
            item_count: confirmation.item_count,
            requires_confirmation: true,
            inventory_changed: false,
          };
        } else if (confirmation.already_completed) {
          mensaje = `La recepcion ${confirmation.numero} para MQ ID ${confirmation.orden_maquila_id} ya habia sido confirmada. No se modifico inventario.`;
          responseContext.reception = confirmation;
        } else {
          const lines = (confirmation.items || []).map(item =>
            `- ${item.sku}: recibido ${Number(item.recibido || 0)}, disponible ${Number(item.disponible || item.aceptado || 0)}, cuarentena ${Number(item.cuarentena || 0)}, rechazado ${Number(item.rechazado || item.danado || 0)}`
          );
          mensaje = [
            `Recepcion ${confirmation.numero} confirmada para MQ ID ${confirmation.orden_maquila_id} | ${confirmation.orden_maquila_codigo}.`,
            `OC conciliada: ${confirmation.orden_compra_numero}`,
            ...lines,
            confirmation.diferencia
              ? 'Se registraron diferencias para seguimiento.'
              : 'La recepcion coincide con la cantidad de esta entrega 3Q.',
          ].join('\n');
          responseContext.reception = confirmation;
        }
        break;
      }

      case 'REGISTRAR_VISTA_PREVIA_RECEPCION_MAQUILA_DOCUMENTO': {
        const documentParams = validateOutsourcingReceiptDocument(
          params,
          builderBotDocumentValue(rawBody.document_text)
        );
        const confirmation = await confirmOutsourcingReceptionFromWhatsApp({
          db,
          params: receptionPartidas(documentParams),
          rawText: documentParams.codigo_maquila,
          user,
        });
        if (confirmation.already_completed) {
          mensaje = `La recepcion ${confirmation.numero} para ${confirmation.orden_maquila_codigo} ya habia sido confirmada. No se modifico inventario.`;
        } else {
          mensaje = confirmation.message;
        }
        responseContext.reception = {
          ...confirmation,
          source: 'WHATSAPP_PDF',
          inventory_changed: false,
        };
        break;
      }

      // A purchase-order PDF creates a reviewable draft. Conversion remains a
      // separate, explicit action in dashboard or WhatsApp.
      case 'REGISTRAR_BORRADOR_ORDEN_COMPRA_DOCUMENTO':
      case 'REGISTRAR_BORRADOR_OC_CLIENTE_DOCUMENTO': {
        assertDocumentHasSameMessageInstruction(action, contractUserText);
        const documentUrl = builderBotDocumentValue(rawBody.document_url);
        const documentName = builderBotDocumentValue(rawBody.document_name) || params.nombre_archivo || '';
        const uploadedDocument = await downloadBuilderBotPdf(documentUrl, documentName);
        const precomputedEvidence = await nativePdfEvidence(db, uploadedDocument, params);
        const markers = detectDocumentTypeMarkers(precomputedEvidence.text);
        const recoveredParams = precomputedEvidence.body?.params || precomputedEvidence.body;
        const customerDocument = markers.customerPurchaseOrder
          || recoveredParams?.tipo_documento === 'ORDEN_COMPRA_CLIENTE';
        const common = {
          db,
          body: precomputedEvidence.body,
          userId: user.id,
          evidenceText: builderBotDocumentValue(rawBody.document_text),
          documentUrl,
          documentName,
          uploadedDocument,
          precomputedEvidence,
        };
        const draft = customerDocument
          ? await registerWarehouseDocumentDraft(common)
          : await registerPurchaseOrderDocumentDraft(common);
        const warningLines = (draft.warnings || []).slice(0, 5).map((warning) => `- ${warning}`);
        mensaje = customerDocument ? [
          draft.duplicate
            ? `La OC de cliente ${draft.referencia_documento} ya estaba registrada. No se duplicó.`
            : `OC de cliente ${draft.referencia_documento} guardada como borrador.`,
          `Borrador ID ${draft.id}`,
          `Referencias: ${draft.skuCount} SKU`,
          `Cantidad solicitada: ${await draftQuantitySummary(db, draft.id)}`,
          `Estado: ${draft.estado}`,
          warningLines.length ? 'Revisiones necesarias:' : null,
          ...warningLines,
          'Un administrador debe revisarla en Producción > Pedidos de cliente. Hasta entonces no está disponible para liberar una OP. No aparece en Recepciones pendientes ni modifica inventario.',
        ].filter(Boolean).join('\n\n') : [
          draft.duplicate
            ? `La orden ${draft.referencia_documento} ya estaba registrada. No se duplico.`
            : `Orden ${draft.referencia_documento} leida y guardada como borrador.`,
          `Items: ${draft.itemCount}\nTotales: ${await draftQuantitySummary(db, draft.id)}`,
          `Estado: ${draft.estado}`,
          draft.ordenCompraId
            ? `Ya fue convertida en la OC operativa #${draft.ordenCompraId}.`
            : 'Revisa los datos y las observaciones en Recepciones > Ordenes de compra del dashboard. No se modifico inventario.',
        ].filter(Boolean).join('\n');
        responseContext.document_draft_id = draft.id;
        responseContext.purchase_order_id = customerDocument ? null : draft.ordenCompraId || null;
        responseContext.customer_order_draft = customerDocument;
        responseContext.document_extraction = draft.extractionDiagnostics;
        responseContext.inventory_changed = false;
        break;
      }

      // Document extraction only creates a reviewable draft. It never reserves,
      // confirms a shipment or changes inventory.
      case 'REGISTRAR_BORRADOR_SALIDA_3Q_DOCUMENTO': {
        assertDocumentHasSameMessageInstruction(action, contractUserText);
        const draft = await registerWarehouseDocumentDraft({
          db,
          body: params,
          userId: user.id,
          origin: 'BUILDERBOT',
          evidenceText: builderBotDocumentValue(rawBody.document_text) || rawText,
          documentUrl: builderBotDocumentValue(rawBody.document_url),
          documentName: builderBotDocumentValue(rawBody.document_name) || params.nombre_archivo || '',
        });
        const warningLines = (draft.warnings || []).slice(0, 5).map((warning) => `- ${warning}`);
        mensaje = [
          draft.duplicate
            ? `El documento ${draft.referencia_documento} ya estaba registrado. No se duplico.`
            : `Documento ${draft.referencia_documento} leido y guardado como borrador.`,
          `Borrador WMS: #${draft.id}`,
          `Items: ${draft.itemCount}\nTotales: ${await draftQuantitySummary(db, draft.id)}`,
          `Estado: ${draft.estado}`,
          warningLines.length ? 'Revisiones necesarias:' : null,
          ...warningLines,
          'Revisalo en Maquila 3Q > Documentos leidos y usa Preparar salida. Los materiales se tomaran del documento; la OC se vincula manualmente despues. No se modifico inventario.',
        ].filter(Boolean).join('\n');
        responseContext.document_draft_id = draft.id;
        responseContext.document_extraction = draft.extractionDiagnostics;
        responseContext.inventory_changed = false;
        break;
      }

      // ── 1. INGRESO_RECEPCION ──────────────────────────────────
      case 'INGRESO_RECEPCION': {
        if (!workflowFlags().allowManualReception) {
          throw { status: 409, message: 'La recepcion libre esta desactivada. Usa una orden de compra cargada.' };
        }
        const p         = await findProductBySku(db, params.id_item);
        const numero    = await nextRecepcionNumero(db);
        const cantTotal = Number(params.cantidad) || 0;
        const cantMala  = Number(params.cantidad_mala) || 0;
        const cantBuena = cantTotal - cantMala;
        const lpnBuena  = `L-${p.siigo_code}-${Date.now()}`;

        const [recIns] = await db.execute(
          `INSERT INTO recepciones (numero, bodega_id, proveedor_nombre, estado, usuario_id)
           VALUES (?,?,?,'completada',?)`,
          [numero, bodegaId, params.proveedor || null, user.id]
        );
        const recepcionId = recIns.insertId;

        let lotIdBuena = null;
        if (cantBuena > 0) {
          lotIdBuena = await createLot(db, {
            lpn: lpnBuena, product_id: p.id, bodega_id: bodegaId,
            qty: cantBuena, supplier: params.proveedor || null,
            origin: 'RECEPCION', received_by: user.id,
          });
          await db.execute(
            `INSERT INTO recepcion_items (recepcion_id, producto_id, lote, cantidad_esp, cantidad_rec)
             VALUES (?,?,?,?,?)`,
            [recepcionId, p.id, lpnBuena, cantBuena, cantBuena]
          );
          await upsertStock(db, { producto_id: p.id, bodega_id: bodegaId, lote: lpnBuena, cantidad: cantBuena });
          await db.execute(
            `INSERT INTO movimientos (tipo, producto_id, bodega_dest, lote, cantidad, referencia_id, referencia_tipo, usuario_id)
             VALUES ('entrada',?,?,?,?,?,'recepcion',?)`,
            [p.id, bodegaId, lpnBuena, cantBuena, recepcionId, user.id]
          );
          const balance = await getStockBalance(db, p.id, bodegaId);
          await logKardex(db, {
            product_id: p.id, user_id: user.id, action: 'INGRESO_RECEPCION',
            qty: cantBuena, lot_id: lotIdBuena, balance_after: balance,
            reference: `recepcion:${numero}`,
            notes: params.proveedor ? `Proveedor: ${params.proveedor}` : null,
          });
        }

        let msgMala = '';
        if (cantMala > 0) {
          const lpnNov   = `L-NOV-${p.siigo_code}-${Date.now()}`;
          const lotIdNov = await createLot(db, {
            lpn: lpnNov, product_id: p.id, bodega_id: bodegaId,
            qty: cantMala, supplier: params.proveedor || null,
            origin: 'RECEPCION', received_by: user.id, notes: 'Novedad en recepción',
          });
          await db.execute(
            `INSERT INTO recepcion_items (recepcion_id, producto_id, lote, cantidad_esp, cantidad_rec)
             VALUES (?,?,?,?,?)`,
            [recepcionId, p.id, lpnNov, cantMala, cantMala]
          );
          const balanceNov = await getStockBalance(db, p.id, bodegaId);
          await logKardex(db, {
            product_id: p.id, user_id: user.id, action: 'INGRESO_NOVEDAD',
            qty: cantMala, lot_id: lotIdNov, balance_after: balanceNov,
            reference: `recepcion:${numero}`,
            notes: `Cantidad con novedad — lote ${lpnNov}`,
          });
          msgMala = `\n⚠️ Novedad: ${cantMala} und → Lote ${lpnNov}`;
        }

        await logSystemEvent(db, { modulo: 'recepcion', nivel: 'INFO',
          mensaje: `Recepción ${numero} — ${cantBuena} buenas, ${cantMala} novedad`,
          usuario_id: user.id, payload: { numero, producto: params.id_item } });

        mensaje = [
          `✅ *Recepción registrada: ${numero}*`,
          `Producto: ${params.id_item}`,
          `Buenos: ${cantBuena} und → Lote ${lpnBuena}`,
          msgMala,
          params.proveedor ? `Proveedor: ${params.proveedor}` : ''
        ].filter(Boolean).join('\n');
        break;
      }

      // ── 2. SOLICITAR_INICIO_PRODUCCION ───────────────────────
      case 'SOLICITAR_INICIO_PRODUCCION': {
        const p        = await findProductBySku(db, params.id_producto_final);
        assertInternalProductionProduct(p);
        const cantPlan = Number(params.cantidad_planificada) || 0;

        const [bom] = await db.execute(
          `SELECT b.insumo_id, b.cantidad_por_unidad, b.unidad,
                  pr.siigo_code, pr.nombre
           FROM bom b
           JOIN productos pr ON pr.id = b.insumo_id
           WHERE b.producto_final_id = ? AND b.etapa = 'PRODUCCION'`, [p.id]
        ).catch(() => [[]]);

        const faltantes = [];
        const picking   = [];
        for (const item of bom) {
          const needed = roundQty(parseFloat(item.cantidad_por_unidad) * cantPlan);
          if (needed <= 0) continue;
          const [st] = await db.execute(
            `SELECT COALESCE(SUM(cantidad - reservada), 0) AS disponible
             FROM stock WHERE producto_id = ? AND bodega_id = ?`,
            [item.insumo_id, bodegaId]
          );
          const disponible = parseFloat(st[0]?.disponible || 0);
          const ok = disponible >= needed;
          picking.push(`  ${ok ? '🟢' : '⚠️'} ${item.siigo_code} — ${item.nombre}: necesita ${needed}, disponible ${disponible} ${item.unidad}`);
          if (!ok) faltantes.push(`${item.siigo_code} (falta ${roundQty(needed - disponible)} ${item.unidad})`);
        }

        if (faltantes.length) {
          mensaje = [
            `❌ *No se puede iniciar producción de ${params.id_producto_final}*`,
            `Cantidad: ${cantPlan}`,
            ``, `📋 *Verificación de materiales:*`,
            ...picking,
            ``, `⚠️ *Faltantes:* ${faltantes.join(', ')}`
          ].join('\n');
          break;
        }

        const codigoOrden = await nextCodigoOrden(db);
        const [ins] = await db.execute(
          `INSERT INTO ordenes_produccion
             (codigo_orden, producto_id, cantidad_planeada, estado, creado_por, notas)
           VALUES (?,?,?,'PLANEADA',?,?)`,
          [codigoOrden, p.id, cantPlan, user.id,
           `Creada desde WhatsApp por ${from}`]
        );
        const orderId = ins.insertId;

        const codigo = await nextSolicitudCodigo(db);
        await db.execute(
          `INSERT INTO aprobaciones (codigo_solicitud, accion, payload, solicitado_por, estado, creado_en)
           VALUES (?, 'SOLICITAR_INICIO_PRODUCCION', ?, ?, 'PENDIENTE', NOW())`,
          [codigo, JSON.stringify({
            order_id:       orderId,
            operario_phone: from,
          }), user.id]
        );

        const supPhones1 = await getSupervisorPhones(db);
        console.log(`[SOLICITAR_INICIO_PRODUCCION] supPhones=[${supPhones1.join(',')}] | solicitud="${codigo}" | orden="${codigoOrden}"`);
        let supervisorNotification1 = { ok: false };
        if (supPhones1.length) {
          const textoWA1 = [
            `🏭 *Solicitud de inicio de producción: ${codigo}*`,
            `Orden: ${codigoOrden}`,
            `Producto: ${params.id_producto_final} — ${cantPlan} uds`,
            `Solicitado por: ${user.nombre}`,
            ``, `📋 *Disponibilidad de materiales:*`,
            ...picking,
            ``,
            `Para aprobar responde: *apruebo ${codigo}*`,
            `Para rechazar responde: *rechazo ${codigo}*`
          ].join('\n');
          supervisorNotification1 = await notifySupervisorPhones(db, { phones: supPhones1, text: textoWA1, action: 'SOLICITAR_INICIO_PRODUCCION', codigo, userId: user.id });
          responseContext.notification = supervisorNotification1;
        } else {
          console.warn(`[SOLICITAR_INICIO_PRODUCCION] ⚠️  No hay supervisores activos — no se enviará WA.`);
        }

        await logSystemEvent(db, { modulo: 'produccion', nivel: 'INFO',
          mensaje: `Solicitud ${codigo} — inicio producción ${codigoOrden}`,
          usuario_id: user.id, payload: { codigo, codigoOrden, producto: params.id_producto_final } });

        mensaje = [
          `⏳ *Solicitud enviada: ${codigo}*`,
          `Orden creada: ${codigoOrden}`,
          `Producto: ${params.id_producto_final} — ${cantPlan} uds`,
          ``, `📋 *Disponibilidad verificada:*`,
          ...picking,
          ``, supervisorNotificationLine(supervisorNotification1)
        ].join('\n');
        break;
      }

      // ── 3. AVANCE_FASES ───────────────────────────────────────
      case 'AVANCE_FASES': {
        const [rows] = await db.execute(
          `SELECT id, codigo_orden, estado, fase FROM ordenes_produccion
           WHERE id = ? OR codigo_orden = ? LIMIT 1`,
          [params.id_orden, params.id_orden]
        );
        if (!rows.length) throw { status: 404, message: `Orden ${params.id_orden} no encontrada` };
        const orden = rows[0];

        if (orden.estado !== 'EN_PROCESO') {
          throw {
            status: 409,
            message: `La orden ${orden.codigo_orden} está en estado "${orden.estado}". Solo se pueden registrar avances de fase en órdenes EN_PROCESO.`,
          };
        }

        const faseAnterior = orden.fase || 'F0';
        await db.execute(
          `UPDATE ordenes_produccion
           SET fase  = ?,
               notas = CONCAT(IFNULL(notas,''), ?)
           WHERE id  = ?`,
          [
            params.fase_destino,
            `\nAvance ${faseAnterior} → ${params.fase_destino} — ${new Date().toISOString()}`,
            orden.id,
          ]
        );

        await logSystemEvent(db, {
          modulo: 'produccion', nivel: 'INFO',
          mensaje: `Orden ${orden.codigo_orden}: avance de fase ${faseAnterior} → ${params.fase_destino}`,
          usuario_id: user.id,
          payload: { orden_id: orden.id, codigo_orden: orden.codigo_orden, faseAnterior, faseDestino: params.fase_destino },
        });

        mensaje = `📦 *Avance registrado*\nOrden: ${orden.codigo_orden}\nFase: ${faseAnterior} → ${params.fase_destino}`;
        break;
      }

      // ── 4. REPORTE_MERMA ──────────────────────────────────────
      case 'REPORTE_MERMA': {
        const inferred = parseWasteReferences(rawText);
        let wasteParams = { ...inferred, ...params };
        wasteParams.id_orden = reconcileProductionOrderId(wasteParams, rawText);
        const additionalWaste = params.confirmar_nueva_merma === true && params.id_merma_existente;
        if (additionalWaste) {
          const existingWasteId = String(params.id_merma_existente).trim();
          const [existingWasteRows] = await db.execute(
            `SELECT m.id, m.numero, m.cantidad, m.motivo, m.lote,
                    p.siigo_code, op.codigo_orden, u.codigo AS ubicacion
               FROM mermas m
               JOIN productos p ON p.id = m.producto_id
               LEFT JOIN ordenes_produccion op ON op.id = m.orden_produccion_id
               LEFT JOIN ubicaciones u ON u.id = m.ubicacion_id
              WHERE m.id = ? OR m.numero = ?
              LIMIT 2`,
            [/^\d+$/.test(existingWasteId) ? Number(existingWasteId) : 0, existingWasteId]
          );
          if (existingWasteRows.length !== 1) {
            throw { status: 409, message: 'No fue posible identificar una unica merma base para el registro adicional' };
          }
          const existing = existingWasteRows[0];
          if (isGenericWasteReason(existing.motivo)) {
            throw { status: 409, message: 'La merma base no tiene una causa concreta. Corrige ese registro antes de repetirlo; no se modificó inventario.' };
          }
          wasteParams = {
            id_item: existing.siigo_code,
            cantidad: Number(existing.cantidad),
            motivo: existing.motivo,
            ...(existing.codigo_orden
              ? { id_orden: existing.codigo_orden }
              : { id_lote: existing.lote, ubicacion: existing.ubicacion }),
            confirmar_nueva_merma: true,
            id_merma_existente: existing.id,
          };
        } else {
          wasteParams.motivo = assertWasteReasonEvidence(currentText(rawBody, info), wasteParams.motivo);
        }
        const result = await reportWaste(
          wasteParams,
          user.id,
          { allowGeneratedReference: true }
        );
        if (guidedWasteDraft) await finishWasteDraft(db, user.id, guidedWasteDraft).catch(error => {
          console.error('[webhook] La merma se registró, pero no se pudo cerrar su borrador:', error.message);
        });
        mensaje = result.requires_confirmation
          ? [
              `Ya existe una merma igual registrada como *${result.numero}*. No se modificó inventario.`,
              `Si es una pérdida nueva, responde: confirma una nueva merma adicional como ${result.numero}.`,
            ].join('\n')
          : result.already_completed
          ? `La merma *${result.numero}* ya estaba registrada. No se modificó inventario.`
          : [
              result.codigo_orden ? '*Merma de proceso registrada*' : '*Merma de bodega registrada*',
              '',
              `Merma: *${result.numero}*`,
              result.codigo_orden ? `Orden: *OP ID ${result.order_id}* | ${result.codigo_orden}` : '',
              `Producto: ${result.producto} (${result.sku})`,
              `Cantidad: ${result.cantidad}`,
              `Motivo: ${result.motivo}`,
              `${result.generated_reference ? 'Referencia generada por WMS' : 'Referencia'}: ${result.referencia_externa}`,
              result.lote ? `Lote: ${result.lote}` : '',
              result.ubicacion ? `Ubicación: ${result.ubicacion}` : '',
              result.balance_disponible != null
                ? `Disponible en bodega después de la merma: ${result.balance_disponible}`
                : 'Se registró para conciliar la OP; este reporte no descontó material adicional de bodega.',
            ].filter(Boolean).join('\n');
        break;
      }

      // ── 5. SOLICITAR_CIERRE_PRODUCCION → encolar ─────────────
      case 'SOLICITAR_CIERRE_PRODUCCION': {
        const [rows] = await db.execute(
          `SELECT * FROM ordenes_produccion WHERE id = ? OR codigo_orden = ? LIMIT 1`,
          [params.id_orden, params.id_orden]
        );
        if (!rows.length) throw { status: 404, message: `Orden ${params.id_orden} no encontrada` };
        const orden = rows[0];

        if (['CERRADA','CANCELADA'].includes(orden.estado)) {
          throw { status: 409, message: `La orden ${orden.codigo_orden} ya está en estado "${orden.estado}" y no puede cerrarse nuevamente.` };
        }

        if (orden.estado !== 'EN_PROCESO') {
          throw {
            status: 409,
            message: orden.estado === 'APROBADA'
              ? `La orden ${orden.codigo_orden} esta APROBADA, pero aun no esta EN_PROCESO. Primero confirma materiales para descontar insumos; luego solicita el cierre.`
              : `La orden ${orden.codigo_orden} esta en estado "${orden.estado}" y debe estar EN_PROCESO para solicitar cierre.`
          };
        }

        const mermaDeclaradaRaw = params.merma ?? params.qty_waste ?? params.cantidad_merma ?? params.cantidad_no_conforme;
        if (mermaDeclaradaRaw == null) {
          throw { status: 400, message: 'Para cerrar produccion debes declarar la merma/no conforme, incluso si es 0.' };
        }
        const mermaDeclarada = Number(mermaDeclaradaRaw);
        if (!Number.isFinite(mermaDeclarada) || mermaDeclarada < 0) {
          throw { status: 400, message: 'La merma/no conforme debe ser un numero mayor o igual a 0.' };
        }
        if (mermaDeclarada > 0 && !(params.motivo_merma || params.motivo)) {
          const inferredReason =
            inferProductionCloseReasonFromText(rawText) ||
            await findRecentProductionCloseReason(db, from, orden.codigo_orden);
          if (inferredReason) {
            params.motivo_merma = inferredReason;
          }
        }
        if (mermaDeclarada > 0 && !(params.motivo_merma || params.motivo)) {
          const detalle = rawText
            ? 'Si hay merma de cierre, debes indicar el motivo.'
            : 'BuilderBot no envio motivo_merma ni el mensaje original en body/text/query. Ajusta el JSON del agente para incluir motivo_merma cuando merma > 0.';
          throw { status: 400, message: detalle };
        }
        const codigo = await nextSolicitudCodigo(db);
        await db.execute(
          `INSERT INTO aprobaciones (codigo_solicitud, accion, payload, solicitado_por, estado, creado_en)
           VALUES (?, 'SOLICITAR_CIERRE_PRODUCCION', ?, ?, 'PENDIENTE', NOW())`,
          [codigo, JSON.stringify({
            order_id:       orden.id,
            codigo_orden:   orden.codigo_orden,
            qty_real:       params.cantidad_real != null ? params.cantidad_real : null,
            qty_waste:      mermaDeclarada,
            motivo_merma:   params.motivo_merma || params.motivo || null,
            operario_phone: from,
          }), user.id]
        );

        const supPhones2 = await getSupervisorPhones(db);
        console.log(`[SOLICITAR_CIERRE_PRODUCCION] supPhones=[${supPhones2.join(',')}] | solicitud="${codigo}" | orden="${orden.codigo_orden}"`);
        let supervisorNotification2 = { ok: false };
        if (supPhones2.length) {
          const cantPlan2  = parseFloat(orden.cantidad_planeada) || 0;
          const cantReal2  = params.cantidad_real != null ? parseFloat(params.cantidad_real) : cantPlan2;
          const merma2     = mermaDeclarada;
          const mermaLinea = merma2 > 0
            ? `📉 *Merma: ${merma2.toFixed(1)} und (${((merma2 / cantPlan2) * 100).toFixed(1)}%) — REQUIERE REVISIÓN*`
            : merma2 < 0
              ? `📈 Excedente: ${Math.abs(merma2).toFixed(1)} und sobre lo planeado`
              : `ℹ️ Sin merma`;
          const textoWA2 = [
            `🏭 *Solicitud cierre de producción: ${codigo}*`,
            `Orden: ${orden.codigo_orden}`,
            `Estado actual: ${orden.estado}`,
            `Planeado: ${cantPlan2} und | Real: ${cantReal2} und`,
            mermaLinea,
            mermaDeclarada > 0 ? `Motivo merma: ${params.motivo_merma || params.motivo}` : '',
            `Operario: ${user.nombre}`,
            ``,
            `Para aprobar responde: *apruebo ${codigo}*`,
            `Para rechazar responde: *rechazo ${codigo}*`
          ].join('\n');
          supervisorNotification2 = await notifySupervisorPhones(db, { phones: supPhones2, text: textoWA2, action: 'SOLICITAR_CIERRE_PRODUCCION', codigo, userId: user.id });
          responseContext.notification = supervisorNotification2;
        } else {
          console.warn(`[SOLICITAR_CIERRE_PRODUCCION] ⚠️  No hay supervisores activos — no se enviará WA.`);
        }

        mensaje = [
          `⏳ *Solicitud enviada: ${codigo}*`,
          `Orden: ${orden.codigo_orden}`,
          `Cantidad real: ${params.cantidad_real ?? orden.cantidad_planeada}`,
          `Merma declarada: ${mermaDeclarada}`,
          supervisorNotificationLine(supervisorNotification2)
        ].join('\n');
        break;
      }

      // ── 6. SOLICITAR_DESPACHO → encolar (FIFO auto si no viene id_lote) ────
      case 'SOLICITAR_DESPACHO': {
        if (!workflowFlags().allowDirectDispatchRequest) {
          throw { status: 409, message: 'El despacho debe originarse en una factura de venta de Siigo. Consulta Siigo o confirma una tarea existente.' };
        }
        if (!params.id_item && params.id_lote) {
          const [lotProductRows] = await db.execute(
            `SELECT p.siigo_code
             FROM lots l
             JOIN productos p ON p.id = l.product_id
             WHERE l.lpn = ?
             LIMIT 1`,
            [params.id_lote]
          ).catch(() => [[]]);
          params.id_item = lotProductRows[0]?.siigo_code || null;
        }
        if (!params.id_item) throw { status: 400, message: 'id_item es obligatorio para SOLICITAR_DESPACHO' };
        const p = await findProductBySku(db, params.id_item);

        // FIFO auto-select: si el operario no especificó lote, tomamos el más antiguo disponible
        let lpnDespacho = params.id_lote || null;
        let fifoAuto    = false;
        if (!lpnDespacho) {
          const fifoLot = await findFifoLot(db, p.siigo_code, bodegaId);
          if (!fifoLot || !fifoLot.lpn) throw { status: 409, message: `Sin lote disponible para ${params.id_item}. El stock existe sin LPN o no hay lote FIFO disponible.` };
          const cantSol = Number(params.cantidad) || 0;
          if (cantSol > fifoLot.disponible) {
            throw { status: 409, message: `Stock insuficiente. Disponible en lote FIFO: ${fifoLot.disponible} und (${fifoLot.lpn})` };
          }
          lpnDespacho = fifoLot.lpn;
          fifoAuto    = true;
          console.log(`[SOLICITAR_DESPACHO] FIFO auto-seleccionado: lpn="${lpnDespacho}"`);
        }

        const lot    = await lotIdByLpn(db, lpnDespacho);
        const codigo = await nextSolicitudCodigo(db);
        await db.execute(
          `INSERT INTO aprobaciones (codigo_solicitud, accion, payload, solicitado_por, estado, creado_en)
           VALUES (?, 'SOLICITAR_DESPACHO', ?, ?, 'PENDIENTE', NOW())`,
          [codigo, JSON.stringify({
            lot_id:         lot,
            lpn:            lpnDespacho,
            product_id:     p.id,
            qty:            params.cantidad,
            customer:       params.cliente_destino,
            operario_phone: from,
            fifo_auto:      fifoAuto,
          }), user.id]
        );

        const loteModo  = fifoAuto ? `${lpnDespacho} ⤵️ FIFO auto` : lpnDespacho;
        const supPhones3 = await getSupervisorPhones(db);
        console.log(`[SOLICITAR_DESPACHO] supPhones=[${supPhones3.join(',')}] | solicitud="${codigo}" | lote="${lpnDespacho}" | fifoAuto=${fifoAuto}`);
        let supervisorNotification3 = { ok: false };
        if (supPhones3.length) {
          const textoWA3 = [
            `📦 *Solicitud de despacho: ${codigo}*`,
            `Producto: ${params.id_item}`,
            `Lote: ${loteModo} — Cantidad: ${params.cantidad}`,
            `Cliente: ${params.cliente_destino || 'N/A'}`,
            ``,
            `Para aprobar responde: *apruebo ${codigo}*`,
            `Para rechazar responde: *rechazo ${codigo}*`
          ].join('\n');
          supervisorNotification3 = await notifySupervisorPhones(db, { phones: supPhones3, text: textoWA3, action: 'SOLICITAR_DESPACHO', codigo, userId: user.id });
          responseContext.notification = supervisorNotification3;
        } else {
          console.warn(`[SOLICITAR_DESPACHO] ⚠️  No hay supervisores activos — no se enviará WA.`);
        }

        const lpnCortoDisp = lpnDespacho && lpnDespacho.length > 30
          ? lpnDespacho.slice(0, 30) + '…'
          : lpnDespacho;
        mensaje = [
          `⏳ *Solicitud de despacho: ${codigo}*`,
          `Producto: ${params.id_item}`,
          `Lote: ${lpnCortoDisp}${fifoAuto ? ' (FIFO auto)' : ''}`,
          `Cantidad: ${params.cantidad}`,
          supervisorNotificationLine(supervisorNotification3)
        ].join('\n');
        break;
      }

      // ── 7. GESTION_DEVOLUCION ─────────────────────────────────
      case 'GESTION_DEVOLUCION': {
        let returnParams = {
          ...parseCustomerReturnReferences(rawText),
          ...params,
        };
        if (params.confirmar_nueva_devolucion === true && params.id_devolucion_existente) {
          const existingReturnId = String(params.id_devolucion_existente).trim();
          const [existingReturnRows] = await db.execute(
            `SELECT dv.id, dv.numero, dv.cantidad, dv.estado, dv.lote_origen,
                    dv.cliente_origen, dv.observaciones, p.siigo_code,
                    u.codigo AS ubicacion, d.numero AS despacho_numero
               FROM devoluciones dv
               JOIN productos p ON p.id = dv.producto_id
               JOIN despachos d ON d.id = dv.despacho_id
               LEFT JOIN ubicaciones u ON u.id = dv.ubicacion_id
              WHERE dv.id = ? OR dv.numero = ?
              LIMIT 2`,
            [/^\d+$/.test(existingReturnId) ? Number(existingReturnId) : 0, existingReturnId]
          );
          if (existingReturnRows.length !== 1) {
            throw { status: 409, message: 'No fue posible identificar una unica devolucion base para el incidente adicional' };
          }
          const existing = existingReturnRows[0];
          returnParams = {
            id_despacho: existing.despacho_numero,
            id_item: existing.siigo_code,
            lote_origen: existing.lote_origen,
            cliente_origen: existing.cliente_origen,
            cantidad: Number(existing.cantidad),
            estado: existing.estado,
            ubicacion: existing.estado === 'RECUPERABLE' ? existing.ubicacion : undefined,
            observaciones: existing.observaciones,
            confirmar_nueva_devolucion: true,
            id_devolucion_existente: existing.id,
          };
        }
        const returned = await createCustomerReturn({
          ...returnParams,
        }, user.id);
        mensaje = returned.requires_confirmation
          ? [
              `Ya existe una devolucion igual registrada como ${returned.numero}. No se modifico inventario.`,
              `Si corresponde a un incidente nuevo, responde: confirma una nueva devolucion adicional como ${returned.numero}.`,
            ].join('\n')
          : returned.already_completed
          ? `La devolucion ${returned.numero} ya estaba registrada. No se modifico inventario.`
          : [
              `Devolucion ${returned.numero} registrada.`,
              returned.generated_reference
                ? `Referencia generada por WMS: ${returned.referencia_externa}`
                : `Referencia: ${returned.referencia_externa}`,
              `Factura: ${returned.siigo_invoice_name}`,
              `Despacho: ${returned.despacho_numero}`,
              `Cliente: ${returned.cliente_origen}`,
              `Producto: ${returned.sku}`,
              `Cantidad: ${returned.cantidad}`,
              `Lote origen: ${returned.lote_origen}`,
              `Nuevo lote: ${returned.lote}`,
              `Ubicacion: ${returned.ubicacion}`,
              `Destino: ${returned.destino}`,
            ].join('\n');
        responseContext.return = returned;
        break;
      }

      // ── 8. APROBAR_SOLICITUD ──────────────────────────────────
      case 'APROBAR_SOLICITUD': {
        let solicitud;
        let execResult;
        await db.beginTransaction();
        try {
        const [rows] = await db.execute(
          `SELECT * FROM aprobaciones WHERE codigo_solicitud = ? AND estado = 'PENDIENTE' LIMIT 1 FOR UPDATE`,
          [params.id_solicitud]
        );
        if (!rows.length) {
          // Solicitud ya procesada: buscar quién la procesó
          const [proc] = await db.execute(
            `SELECT a.estado, a.procesado_en, a.motivo_rechazo,
                    u.nombre AS procesado_nombre
             FROM aprobaciones a
             LEFT JOIN usuarios u ON u.id = a.procesado_por
             WHERE a.codigo_solicitud = ? LIMIT 1`,
            [params.id_solicitud]
          );
          if (proc.length) {
            const p      = proc[0];
            const quien  = p.procesado_nombre || 'otro supervisor';
            const cuando = p.procesado_en
              ? formatBogotaDateTime(p.procesado_en)
              : '';
            const label  = p.estado === 'APROBADO' ? '✅ aprobada' : p.estado === 'RECHAZADO' ? '❌ rechazada' : p.estado;
            const motivo = p.motivo_rechazo ? `\nMotivo: ${p.motivo_rechazo}` : '';
            throw { status: 409, message: `${params.id_solicitud} ya fue ${label} por ${quien}${cuando ? ` el ${cuando}` : ''}${motivo}` };
          }
          throw { status: 404, message: `Solicitud ${params.id_solicitud} no encontrada` };
        }
        solicitud = rows[0];
        assertApprovalActionSupported(solicitud.accion);
        const payload   = typeof solicitud.payload === 'string'
          ? JSON.parse(solicitud.payload) : solicitud.payload;
        console.log(`[APROBAR_SOLICITUD] Procesando solicitud="${params.id_solicitud}" accion="${solicitud.accion}"`);
        execResult = await executeApprovedPayload(db, {
          accion: solicitud.accion, payload, aprobador_id: user.id, bodegaId,
        });
        const [approvalUpdate] = await db.execute(
          `UPDATE aprobaciones SET estado='APROBADO', procesado_por=?, procesado_en=NOW() WHERE codigo_solicitud=? AND estado='PENDIENTE'`,
          [user.id, params.id_solicitud]
        );
        if (approvalUpdate.affectedRows !== 1) {
          throw { status: 409, message: 'La solicitud cambio de estado durante la aprobacion' };
        }
        await logSystemEvent(db, { modulo: 'aprobaciones', nivel: 'INFO',
          mensaje: `Solicitud ${params.id_solicitud} aprobada`,
          usuario_id: user.id, payload: execResult });
        await db.commit();
        } catch (err) {
          try { await db.rollback(); } catch (_) {}
          throw err;
        }
        mensaje = [
          `✅ *${params.id_solicitud} Aprobada*`,
          `Acción: ${solicitud.accion.replace(/_/g,' ')}`,
          [
            execResult?.orden ? `Orden: ${execResult.orden}` : '',
            execResult?.estado ? `Estado: ${execResult.estado}` : '',
            execResult?.numero_despacho ? `Despacho: ${execResult.numero_despacho}` : '',
            execResult?.despachado ? `Cantidad despachada: ${execResult.despachado} und` : '',
            execResult?.lote ? `Lote: ${execResult.lote}` : '',
            execResult?.cantidad ? `Cantidad: ${execResult.cantidad} und` : '',
            execResult?.reservados != null ? `Materiales reservados: ${execResult.reservados}` : '',
            ...(Array.isArray(execResult?.lotes) ? execResult.lotes.map(l => `Lote ${l.lpn}: ${l.qty} und${l.saldo_lote != null ? ` | saldo ${l.saldo_lote}` : ''}`) : [])
          ].filter(Boolean).join('\n')
        ].join('\n');
        break;
      }

      // ── 9. RECHAZAR_SOLICITUD ─────────────────────────────────
      case 'RECHAZAR_SOLICITUD': {
        const [rows] = await db.execute(
          `SELECT * FROM aprobaciones WHERE codigo_solicitud = ? AND estado = 'PENDIENTE' LIMIT 1`,
          [params.id_solicitud]
        );
        if (!rows.length) {
          // Solicitud ya procesada: buscar quién la procesó
          const [proc] = await db.execute(
            `SELECT a.estado, a.procesado_en, a.motivo_rechazo,
                    u.nombre AS procesado_nombre
             FROM aprobaciones a
             LEFT JOIN usuarios u ON u.id = a.procesado_por
             WHERE a.codigo_solicitud = ? LIMIT 1`,
            [params.id_solicitud]
          );
          if (proc.length) {
            const p      = proc[0];
            const quien  = p.procesado_nombre || 'otro supervisor';
            const cuando = p.procesado_en
              ? formatBogotaDateTime(p.procesado_en)
              : '';
            const label  = p.estado === 'APROBADO' ? '✅ aprobada' : p.estado === 'RECHAZADO' ? '❌ rechazada' : p.estado;
            const motivo = p.motivo_rechazo ? `\nMotivo: ${p.motivo_rechazo}` : '';
            throw { status: 409, message: `${params.id_solicitud} ya fue ${label} por ${quien}${cuando ? ` el ${cuando}` : ''}${motivo}` };
          }
          throw { status: 404, message: `Solicitud ${params.id_solicitud} no encontrada` };
        }
        const payload = typeof rows[0].payload === 'string'
          ? JSON.parse(rows[0].payload) : rows[0].payload;
        await db.execute(
          `UPDATE aprobaciones SET estado='RECHAZADO', procesado_por=?, procesado_en=NOW(),
           motivo_rechazo=? WHERE codigo_solicitud=?`,
          [user.id, params.motivo || null, params.id_solicitud]
        );
        if (payload?.operario_phone) {
          await pushWA(
            payload.operario_phone,
            [
              `❌ *Solicitud ${params.id_solicitud} RECHAZADA*`,
              params.motivo ? `Motivo: ${params.motivo}` : ''
            ].filter(Boolean).join('\n')
          );
        }
        await logSystemEvent(db, { modulo: 'aprobaciones', nivel: 'WARN',
          mensaje: `Solicitud ${params.id_solicitud} rechazada`,
          usuario_id: user.id, payload: { motivo: params.motivo } });
        mensaje = [
          `❌ *${params.id_solicitud} Rechazada*`,
          params.motivo ? `Motivo: ${params.motivo}` : ''
        ].filter(Boolean).join('\n');
        break;
      }

      // ── 10. AJUSTE_INVENTARIO ─────────────────────────────────
      case 'AJUSTE_INVENTARIO': {
        const p    = await findProductBySku(db, params.id_item);
        const diff = Number(params.cantidad);
        if (!Number.isFinite(diff) || diff === 0) {
          throw { status: 400, message: 'AJUSTE_INVENTARIO requiere cantidad numerica distinta de cero' };
        }
        const lotIdAjuste = await lotIdByLpn(db, params.id_lote);
        if (params.id_lote) {
          const needed = Math.abs(Math.min(diff, 0));
          const [stockUpdate] = await db.execute(
            `UPDATE stock
             SET cantidad = cantidad + ?
             WHERE producto_id=? AND lote=? AND (? >= 0 OR cantidad >= ?)`,
            [diff, p.id, params.id_lote, diff, needed]
          );
          if (stockUpdate.affectedRows !== 1) {
            throw { status: 409, message: `Stock insuficiente para ajustar lote ${params.id_lote}` };
          }
          const [lotUpdate] = await db.execute(
            `UPDATE lots
             SET qty_current = qty_current + ?
             WHERE lpn = ? AND (? >= 0 OR qty_current >= ?)`,
            [diff, params.id_lote, diff, needed]
          );
          if (lotUpdate.affectedRows !== 1) {
            throw { status: 409, message: `Lote insuficiente para ajuste ${params.id_lote}` };
          }
          await db.execute(
            `UPDATE lots SET status = IF(qty_current <= 0, 'AGOTADO', 'DISPONIBLE') WHERE lpn = ?`,
            [params.id_lote]
          );
        } else {
          const needed = Math.abs(Math.min(diff, 0));
          const [stockUpdate] = await db.execute(
            `UPDATE stock
             SET cantidad = cantidad + ?
             WHERE producto_id=? AND bodega_id=? AND (? >= 0 OR cantidad >= ?)
             ORDER BY id ASC LIMIT 1`,
            [diff, p.id, bodegaId, diff, needed]
          );
          if (stockUpdate.affectedRows !== 1) {
            throw { status: 409, message: `Stock insuficiente para ajustar ${params.id_item}` };
          }
        }
        await db.execute(
          `INSERT INTO movimientos (tipo, producto_id, bodega_orig, lote, cantidad, referencia_tipo, usuario_id)
           VALUES ('ajuste',?,?,?,?,'ajuste_manual',?)`,
          [p.id, bodegaId, params.id_lote || null, diff, user.id]
        );
        const balance = await getStockBalance(db, p.id, bodegaId);
        await logKardex(db, {
          product_id: p.id, user_id: user.id, action: 'AJUSTE_MANUAL',
          qty: diff, lot_id: lotIdAjuste, balance_after: balance,
          reference: params.id_lote ? `lote:${params.id_lote}` : null,
          notes: params.motivo || null,
        });
        await logSystemEvent(db, { modulo: 'inventario', nivel: 'WARN',
          mensaje: `Ajuste manual: ${diff > 0 ? '+' : ''}${diff} und de ${params.id_item}`,
          usuario_id: user.id, payload: { producto: params.id_item, diff, lote: params.id_lote } });
        mensaje = [
          `🔧 *Ajuste registrado*`,
          `Producto: ${params.id_item}`,
          `Ajuste: ${diff > 0 ? '+' : ''}${diff} und`,
          `Saldo nuevo: ${balance} und`,
          params.motivo ? `Motivo: ${params.motivo}` : ''
        ].filter(Boolean).join('\n');
        break;
      }

      // ── 11. CONSULTAR_SOLICITUDES_PENDIENTES ──────────────────
      case 'CONSULTAR_SOLICITUDES_PENDIENTES': {
        const [rows] = await db.execute(
          `SELECT a.codigo_solicitud, a.accion, a.payload, a.creado_en, u.nombre AS operario
           FROM aprobaciones a
           LEFT JOIN usuarios u ON u.id = a.solicitado_por
           WHERE a.estado = 'PENDIENTE'
           ORDER BY a.creado_en ASC LIMIT 10`
        );
        mensaje = formatPendingApprovals(rows);
        break;
      }

      case 'SINCRONIZAR_FACTURAS_SIIGO': {
        const syncResult = await triggerInvoiceImport();
        const rows = Array.isArray(syncResult.results) ? syncResult.results : [];
        const created = rows.filter(row => ['created', 'updated', 'converted'].includes(row.status));
        const pending = rows.filter(row => ['pending_customer'].includes(row.status) || (row.shortages || []).length > 0);
        const errors = rows.filter(row => row.status === 'error');
        mensaje = [
          'Consulta de facturas Siigo completada.',
          `Tareas creadas o actualizadas: ${created.length}`,
          `Pendientes de datos o stock: ${pending.length}`,
          `Errores: ${errors.length}`,
        ].join('\n');
        responseContext.siigo = { created: created.length, pending: pending.length, errors: errors.length };
        break;
      }

      case 'CONSULTAR_DESPACHOS_PENDIENTES': {
        const [dispatches] = await db.execute(
          `SELECT d.id, d.numero, d.siigo_invoice_name, d.cliente_nombre, d.estado, d.creado_en
             FROM despachos d
            WHERE d.estado = 'picking'
              AND (d.siigo_invoice_id IS NOT NULL OR d.siigo_invoice_name IS NOT NULL)
            ORDER BY d.creado_en ASC, d.id ASC
            LIMIT 10`
        );
        const [outsourcingDispatches] = await db.execute(
          `SELECT me.id, me.numero, me.creado_en,
                  om.id AS orden_maquila_id, om.codigo AS orden_codigo,
                  om.proveedor_nombre
             FROM maquila_envios me
             JOIN ordenes_maquila om ON om.id = me.orden_maquila_id
            WHERE me.estado = 'BORRADOR'
              AND om.estado NOT IN ('COMPLETADA', 'CANCELADA')
            ORDER BY me.creado_en ASC, me.id ASC
            LIMIT 10`
        );
        const ids = dispatches.map(dispatch => Number(dispatch.id));
        const outsourcingIds = outsourcingDispatches.map(dispatch => Number(dispatch.id));
        const [items] = ids.length ? await db.execute(
            `SELECT di.despacho_id, p.siigo_code AS sku, p.nombre AS producto,
                    di.lote, u.codigo AS ubicacion, SUM(di.cantidad_sol) AS cantidad
               FROM despacho_items di
               JOIN productos p ON p.id = di.producto_id
               LEFT JOIN ubicaciones u ON u.id = di.ubicacion_id
              WHERE di.despacho_id IN (${ids.map(() => '?').join(',')})
              GROUP BY di.despacho_id, p.id, p.siigo_code, p.nombre, di.lote, u.id, u.codigo
              ORDER BY di.despacho_id, p.siigo_code, di.lote`,
            ids
          ) : [[]];
        const [demand] = ids.length ? await db.execute(
            `SELECT ddi.despacho_id, p.siigo_code AS sku, p.nombre AS producto,
                    ddi.cantidad_facturada AS solicitada,
                    ddi.cantidad_reservada AS reservada,
                    GREATEST(ddi.cantidad_facturada - ddi.cantidad_reservada, 0) AS faltante,
                    ddi.estado
               FROM despacho_demanda_items ddi
               JOIN productos p ON p.id = ddi.producto_id
              WHERE ddi.despacho_id IN (${ids.map(() => '?').join(',')})
              ORDER BY ddi.despacho_id, p.siigo_code`,
            ids
          ) : [[]];
        const [outsourcingItems] = outsourcingIds.length ? await db.execute(
          `SELECT mei.maquila_envio_id, p.siigo_code AS sku, p.nombre AS producto,
                  mei.cantidad, mml.lote, u.codigo AS ubicacion
             FROM maquila_envio_items mei
             JOIN maquila_material_lotes mml ON mml.id = mei.maquila_material_lote_id
             JOIN maquila_materiales mm ON mm.id = mml.maquila_material_id
             JOIN productos p ON p.id = mm.producto_id
             LEFT JOIN ubicaciones u ON u.id = mml.ubicacion_origen_id
            WHERE mei.maquila_envio_id IN (${outsourcingIds.map(() => '?').join(',')})
            ORDER BY mei.maquila_envio_id, p.siigo_code, mml.lote`,
          outsourcingIds
        ) : [[]];
        const itemsByDispatch = new Map();
        for (const item of items) {
          const list = itemsByDispatch.get(Number(item.despacho_id)) || [];
          list.push(item);
          itemsByDispatch.set(Number(item.despacho_id), list);
        }
        const demandByDispatch = new Map();
        for (const item of demand) {
          const list = demandByDispatch.get(Number(item.despacho_id)) || [];
          list.push(item);
          demandByDispatch.set(Number(item.despacho_id), list);
        }
        const outsourcingItemsByDispatch = new Map();
        for (const item of outsourcingItems) {
          const list = outsourcingItemsByDispatch.get(Number(item.maquila_envio_id)) || [];
          list.push(item);
          outsourcingItemsByDispatch.set(Number(item.maquila_envio_id), list);
        }
        const readiness = new Map(dispatches.map(dispatch => {
            const requested = demandByDispatch.get(Number(dispatch.id)) || [];
            const allocations = itemsByDispatch.get(Number(dispatch.id)) || [];
            const ready = requested.length > 0
              && allocations.length > 0
              && requested.every(item => Number(item.faltante || 0) <= 0.000001);
            return [Number(dispatch.id), ready];
        }));
        const entries = [
          ...dispatches.map(dispatch => ({
            createdAt: dispatch.creado_en,
            ready: readiness.get(Number(dispatch.id)),
            confirmationReference: `ID ${dispatch.id}`,
            lines: [
              `*DSP ID ${dispatch.id} | ${dispatch.numero}*`,
              '  Origen: Factura de Siigo',
              `  Factura: ${dispatch.siigo_invoice_name || 'N/A'}`,
              `  Cliente: ${dispatch.cliente_nombre || 'Cliente N/A'}`,
              `  Estado: ${readiness.get(Number(dispatch.id)) ? 'LISTO PARA CONFIRMAR' : 'PENDIENTE_STOCK'}`,
              '',
              '*Productos solicitados*',
              ...(demandByDispatch.get(Number(dispatch.id)) || []).flatMap((item, index) => [
                `${index + 1}. *${item.sku}* - ${item.producto}`,
                `   Solicitado: ${Number(item.solicitada)} und`,
                `   Reservado: ${Number(item.reservada)} und`,
                `   Faltante: ${Number(item.faltante)} und`,
              ]),
              '',
              '*Picking FEFO*',
              ...(itemsByDispatch.get(Number(dispatch.id)) || []).length
                ? (itemsByDispatch.get(Number(dispatch.id)) || []).flatMap((item, index) => [
                    `${index + 1}. *${item.sku}*`,
                    `   Cantidad: ${Number(item.cantidad)} und`,
                    `   Lote: ${item.lote || 'SIN ASIGNAR'}`,
                    `   Ubicación: ${item.ubicacion || 'SIN ASIGNAR'}`,
                  ])
                : ['Sin lotes asignados.'],
            ],
          })),
          ...outsourcingDispatches.map(dispatch => {
            const assigned = outsourcingItemsByDispatch.get(Number(dispatch.id)) || [];
            return {
              createdAt: dispatch.creado_en,
              ready: assigned.length > 0,
              confirmationReference: `ID 3Q-${dispatch.id}`,
              lines: [
                `*DSP ID 3Q-${dispatch.id} | ${dispatch.numero}*`,
                '  Origen: Salida de materiales hacia maquila 3Q',
                `  Maquilador: ${dispatch.proveedor_nombre}`,
                `  Orden: MQ ID ${dispatch.orden_maquila_id} | ${dispatch.orden_codigo}`,
                `  Estado: ${assigned.length ? 'LISTO PARA CONFIRMAR' : 'PENDIENTE_STOCK'}`,
                '',
                '*Picking FEFO*',
                ...assigned.length
                  ? assigned.flatMap((item, index) => [
                      `${index + 1}. *${item.sku}* - ${item.producto}`,
                      `   Cantidad: ${Number(item.cantidad)} und`,
                      `   Lote: ${item.lote || 'SIN ASIGNAR'}`,
                      `   Ubicación: ${item.ubicacion || 'SIN ASIGNAR'}`,
                    ])
                  : ['Sin lotes asignados.'],
              ],
            };
          }),
        ].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        if (!entries.length) {
          mensaje = 'No hay despachos pendientes disponibles.';
        } else {
          const firstReady = entries.find(entry => entry.ready);
          mensaje = [
            `*Despachos pendientes (${entries.length})*`,
            ...entries.flatMap(entry => ['', ...entry.lines]),
            '',
            '*Siguiente paso*',
            firstReady
              ? `Escribe: confirma el despacho ${firstReady.confirmationReference}.`
              : 'Ningún despacho tiene cobertura completa; no debe confirmarse hasta reservar todo el stock.',
            '',
            'Esta consulta no modifica inventario.',
          ].join('\n');
        }
        responseContext.inventory_changed = false;
        break;
      }

      case 'CONSULTAR_PEDIDOS_CLIENTE_PENDIENTES': {
        const orders = await listCustomerOrders({ pendingOnly: true });
        const requestReminder = responseContext.pending_production
          ? `Entendí que quieres producir ${responseContext.pending_production.cantidad_planificada} und de ${responseContext.pending_production.id_producto_final}. Todavía no se creó ni reservó una OP.\n\n`
          : '';
        mensaje = orders.length ? [
          ...(requestReminder ? [requestReminder.trimEnd(), ''] : []),
          `*Pedidos de cliente pendientes (${orders.length})*`,
          ...orders.flatMap((order) => [
            '',
            `*PED ID ${order.id}* | ${order.cliente_nombre}`,
            `Referencia del documento: ${order.referencia}`,
            ...order.items.filter((item) => item.cantidad_pendiente > 0)
              .map((item) => `- Item ID ${item.id}: ${item.producto} (${item.sku}) - pendiente ${item.cantidad_pendiente} und`),
          ]),
          '',
          `Para crear la OP, elige un pedido de esta lista. Por ejemplo: produce el PED ID ${orders[0].id}. Si tiene varios productos pendientes, indica también el Item ID.`,
          'Esta consulta no reserva ni modifica inventario.',
        ].join('\n') : `${requestReminder}No hay pedidos de cliente aprobados con unidades pendientes de producir.`;
        responseContext.customer_orders = orders;
        responseContext.inventory_changed = false;
        break;
      }

      case 'LIBERAR_ORDEN_PRODUCCION': {
        let releaseParams = { ...params };
        let confirmedStockRelease = null;
        const additionalOrder = params.confirmar_nueva_orden === true && Boolean(params.id_orden_existente);
        const stockContext = activeStockProductionDraft
          || (additionalOrder ? null : await pendingStockProductionDraft(db, from));
        const stockDraft = stockContext?.needsReview
          ? { ...stockContext.draft, renewal_required: true } : stockContext?.draft;
        const missingAdditionalBase = info.params?.confirmar_nueva_orden === true && !info.params.id_orden_existente;
        if (!stockDraft && !productionRequest && !additionalOrder
          && productionReleaseFollowup(contractUserText)) {
          mensaje = 'No hay un resumen de OP de stock de seguridad pendiente para confirmar o corregir. Indica producto, cantidad y destino para preparar uno nuevo. No se creó ninguna orden.';
          responseContext.inventory_changed = false;
          break;
        }
        if (stockDraft && !productionRequest && productionReleaseFollowup(contractUserText)) {
          if (stockContext.needsReview && productionReleaseConfirmation(contractUserText)) {
            mensaje = 'Recuperé tu borrador; no se creó la OP.\n\n'
              + productionReleaseSummary(stockDraft);
            responseContext.stock_production_draft = stockDraft;
            responseContext.inventory_changed = false;
            break;
          }
          const review = await advanceProductionReleaseGuide({
            db, rawText: acknowledgedStockCorrection
              ? `son ${acknowledgedStockCorrection} unidades` : contractUserText,
            draft: stockDraft,
          });
          if (review.status !== 'CONFIRMED') {
            mensaje = review.message;
            responseContext.stock_production_draft = review.draft || { status: review.status };
            responseContext.inventory_changed = false;
            break;
          }
          confirmedStockRelease = review.release;
          responseContext.stock_production_draft = { status: 'COMPLETED' };
        }
        if (!confirmedStockRelease && !productionRequest && missingAdditionalBase) {
          mensaje = stockDraft
            ? (stockContext.needsReview
              ? 'No pude validar la confirmación. Recuperé tu borrador sin crear la OP.\n\n'
              : 'No pude validar la confirmación. Tu borrador sigue abierto. Revisa el resumen y confirma por escrito si está correcto.\n\n')
              + productionReleaseSummary(stockDraft)
            : 'No pude identificar la orden base. Indica su OP ID si vas a pedir una orden adicional. No se creó ninguna orden.';
          if (stockDraft) responseContext.stock_production_draft = stockDraft;
          responseContext.inventory_changed = false;
          break;
        }
        if (additionalOrder) {
          const existingOrderId = String(params.id_orden_existente).trim();
          const [existingOrders] = await db.execute(
            `SELECT o.id, o.codigo_orden, o.cantidad_planeada, o.origen_tipo,
                    o.referencia_cliente, o.cliente_final, p.siigo_code
               FROM ordenes_produccion o
               JOIN productos p ON p.id = o.producto_id
              WHERE o.id = ? OR o.codigo_orden = ?
              LIMIT 2`,
            [/^\d+$/.test(existingOrderId) ? Number(existingOrderId) : 0, existingOrderId]
          );
          if (existingOrders.length !== 1) {
            throw { status: 409, message: 'No fue posible identificar una unica orden base para la produccion adicional' };
          }
          const existing = existingOrders[0];
          releaseParams = {
            ...releaseParams,
            id_producto_final: existing.siigo_code,
            cantidad_planificada: Number(existing.cantidad_planeada),
            origen_tipo: existing.origen_tipo,
            referencia_cliente: existing.referencia_cliente,
            cliente_final: existing.cliente_final,
          };
        }
        const selectedCustomerOrderId = confirmedStockRelease
          ? null : reconcileCustomerOrderId(releaseParams, contractUserText);
        let originType;
        try {
          originType = confirmedStockRelease ? 'STOCK_SEGURIDAD'
          : selectedCustomerOrderId ? 'OC_CLIENTE'
          : params.confirmar_nueva_orden === true && params.id_orden_existente
          ? releaseParams.origen_tipo
          : resolveProductionOrigin(contractUserText, releaseParams.origen_tipo);
        } catch (error) {
          if (error.status === 400 && productionRequest && !productionRequest.origen_tipo) {
            error.message = `Entendí ${productionRequest.cantidad_planificada} und de ${productionRequest.id_producto_final}. ¿Es para stock de seguridad o para un pedido de cliente? Responde solo el destino; conservaré el producto y la cantidad. No se creó la orden ni se reservó inventario.`;
          }
          throw error;
        }
        const customerOrder = selectedCustomerOrderId
          ? { customerReference: null, finalCustomer: null }
          : originType === 'OC_CLIENTE'
          ? params.confirmar_nueva_orden === true && params.id_orden_existente
            ? {
                customerReference: releaseParams.referencia_cliente,
                finalCustomer: releaseParams.cliente_final,
              }
            : assertCustomerOrderEvidence(
                contractUserText,
                releaseParams.referencia_cliente || releaseParams.oc_cliente,
                releaseParams.cliente_final
              )
          : { customerReference: null, finalCustomer: null };
        if (originType === 'STOCK_SEGURIDAD' && !confirmedStockRelease
          && params.confirmar_nueva_orden !== true) {
          const review = await advanceProductionReleaseGuide({
            db, rawText: contractUserText,
            request: {
              product: releaseParams.id_producto_final || releaseParams.id_item || releaseParams.sku,
              quantity: releaseParams.cantidad_planificada || releaseParams.cantidad,
            },
          });
          mensaje = review.message;
          responseContext.stock_production_draft = review.draft;
          responseContext.inventory_changed = false;
          break;
        }
        const productionResult = await releaseProductionOrder({
          product: confirmedStockRelease?.product
            || releaseParams.id_producto_final || releaseParams.id_item || releaseParams.sku,
          quantity: confirmedStockRelease?.quantity
            || releaseParams.cantidad_planificada || releaseParams.cantidad,
          originType,
          customerReference: customerOrder.customerReference,
          finalCustomer: customerOrder.finalCustomer,
          customerOrderId: selectedCustomerOrderId,
          customerOrderItemId: selectedCustomerOrderId
            ? reconcileCustomerOrderItemId(releaseParams, contractUserText)
            : null,
          notes: params.notas || params.observaciones,
          confirmNew: params.confirmar_nueva_orden === true,
          existingOrderId: params.id_orden_existente,
          userId: user.id,
        });
        if (productionResult.requires_confirmation) {
          mensaje = [
            `Ya existe la orden ${productionResult.order_code} con el mismo producto, cantidad y destino. No se modifico inventario.`,
            `Si necesitas una orden adicional identica, responde: confirma una nueva produccion adicional para OP ID ${productionResult.order_id}.`,
          ].join('\n');
          responseContext.production = productionResult;
          break;
        }
        if (productionResult.already_released) {
          mensaje = `La orden adicional ${productionResult.order_code} ya habia sido liberada. No se modifico inventario.`;
          responseContext.production = productionResult;
          break;
        }
        const picking = productionResult.picking.flatMap((item, index) => [
          `${index + 1}. *${item.sku}* - ${item.producto}`,
          `   Cantidad: ${item.cantidad} ${item.unidad || ''}`,
          `   Lote: ${item.lote}`,
          `   Ubicacion: ${item.ubicacion || item.ubicacion_id}`,
          '',
        ]);
        mensaje = [
          '*Orden de produccion liberada*',
          '',
          `Orden: OP ID ${productionResult.order_id} | ${productionResult.order_code}`,
          `Producto: ${productionResult.product.nombre}`,
          `SKU: ${productionResult.product.siigo_code}`,
          `Cantidad planeada interpretada: ${productionResult.planned_quantity} und`,
          `Destino: ${productionResult.customer_order_id ? `PED ID ${productionResult.customer_order_id} | ` : ''}${productionResult.origin_type === 'OC_CLIENTE' ? `OC ${productionResult.customer_reference} - ${productionResult.final_customer}` : 'stock de seguridad'}`,
          '',
          '*Alistamiento FEFO*',
          ...picking,
          '*Siguiente paso*',
          `El alistador fue notificado. OP ID ${productionResult.order_id} quedara EN_PROCESO cuando confirme los materiales.`,
        ].join('\n');
        responseContext.production = productionResult;
        break;
      }

      case 'CERRAR_ORDEN_PRODUCCION': {
        const closure = await closeProductionOrder({
          orderId: params.id_orden,
          qtyReal: params.cantidad_real,
          qtyWaste: params.merma,
          wasteReason: params.motivo_merma,
          locationId: params.ubicacion_id,
          locationCode: params.ubicacion,
          materialsReplaced: params.materiales_repuestos,
          userId: user.id,
          draftSnapshot: closeConfirmationSnapshot,
        });
        if (guidedCloseDraft) await finishCloseDraft(db, user.id, guidedCloseDraft).catch(error => {
          console.error('[webhook] La OP se cerró, pero no se pudo cerrar su borrador:', error.message);
        });
        const closedWhen = closure.closed_at
          ? new Date(closure.closed_at).toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' })
          : null;
        let suggestedLocation = null;
        if (!closure.already_closed && closure.qty_real > 0) {
          try {
            const [locations] = await db.execute(
              `SELECT u.codigo FROM ordenes_produccion op
               JOIN producto_ubicaciones pu ON pu.producto_id = op.producto_id AND pu.activa = 1
               JOIN ubicaciones u ON u.id = pu.ubicacion_id AND u.activa = 1
               JOIN bodegas b ON b.id = u.bodega_id AND b.activa = 1
               WHERE op.id = ? ORDER BY pu.prioridad, u.codigo LIMIT 1`,
              [closure.order_id]
            );
            suggestedLocation = locations[0]?.codigo || null;
          } catch (error) {
            // El cierre ya se confirmó: una sugerencia opcional no debe ocultar el resultado.
            console.error('[webhook] No se pudo consultar la ubicación sugerida del PT:', error.message);
          }
        }
        mensaje = closure.already_closed
          ? `🏭 La *OP ID ${closure.order_id}* | ${closure.order_code} ya estaba cerrada${closure.closed_by ? ` por ${closure.closed_by}` : ''}${closedWhen ? ` el ${closedWhen}` : ''}. No se modificó inventario.`
          : closedProductionMessage(closure, suggestedLocation);
        responseContext.production_close = closure;
        break;
      }

      case 'CONFIRMAR_DESPACHO_SIIGO': {
        const dispatchText = currentText(rawBody, info);
        const existingPackaging = await pendingDispatchPackagingDraft(db, user.id);
        if (!existingPackaging) {
          const dispatchInput = dispatchConfirmationInput(dispatchText, params);
          if (/\bID\s+3Q-\d+\b/iu.test(dispatchText) && dispatchInput.expectedQuantity != null) {
            throw { status: 409, message: 'La salida 3Q debe confirmarse completa, sin modificar la cantidad de materiales enviados.' };
          }
          params = { ...params, ...dispatchInput };
        }
        const guided = await advanceDispatchPackaging({ db, userId: user.id,
          rawText: dispatchText, params });
        if (guided.message) {
          mensaje = guided.message;
          break;
        }
        const independentDispatchText = currentUserText(rawBody, {}, { allowParams: false }).trim();
        if (!independentDispatchText || independentDispatchText !== dispatchText.trim()) {
          throw draftInputError('No pude verificar una confirmación enviada en este mensaje. No se modificó inventario.');
        }
        dispatchConfirmationInput(independentDispatchText, {});
        if (guided.type === 'MAQUILA_3Q') {
          const outsourcingShipmentId = guided.referenceId;
          const shipment = await confirmOutsourcingShipment({
            shipmentId: outsourcingShipmentId,
            userId: user.id,
            packaging: guided.packaging,
          });
          await clearDispatchPackagingDraft(db, user.id, guided).catch(error => {
            console.error(`[webhook] Despacho 3Q confirmado; no se pudo limpiar borrador de embalaje: ${error.message}`);
          });
          mensaje = shipment.already_confirmed
            ? [
                '*Despacho ya confirmado*',
                '',
                `Despacho: DSP ID 3Q-${outsourcingShipmentId} | ${shipment.shipment_number}`,
                '',
                'No se modificó inventario.',
              ].join('\n')
            : [
                '*Salida a maquila 3Q confirmada*',
                '',
                `Despacho: DSP ID 3Q-${outsourcingShipmentId} | ${shipment.shipment_number}`,
                `Orden: MQ ID ${shipment.order_id} | ${shipment.order_code}`,
                'Custodia externa: 3Q',
                '',
                '*Materiales enviados*',
                ...shipment.dispatched.flatMap((item, index) => [
                  `${index + 1}. *${item.sku}*`,
                  `   Cantidad: ${item.cantidad} und`,
                  `   Lote: ${item.lote}`,
                  `   Ubicación de origen: ${item.ubicacion_origen}`,
                ]),
                '', '*Embalaje consumido*',
                ...(shipment.embalaje?.length
                  ? shipment.embalaje.map(item => `• ${item.nombre} (${item.sku}): ${item.cantidad} und | lote ${item.lote} | ubicación ${item.ubicacion}`)
                  : ['• Sin cajas ni tapas']),
              ].join('\n');
          responseContext.dispatch = { ...shipment, dispatch_id: `3Q-${outsourcingShipmentId}` };
          break;
        }
        const dispatchResult = await confirmImportedDispatch({
          dispatchId: guided.referenceId,
          userId: user.id,
          expectedQuantity: guided.expectedQuantity,
          packaging: guided.packaging,
        });
        await clearDispatchPackagingDraft(db, user.id, guided).catch(error => {
          console.error(`[webhook] Despacho Siigo confirmado; no se pudo limpiar borrador de embalaje: ${error.message}`);
        });
        const lots = (dispatchResult.lotes || []).flatMap((item, index) => [
          `${index + 1}. *${item.sku}*`,
          `   Cantidad: ${item.cantidad} und`,
          `   Lote: ${item.lote}`,
        ]);
        mensaje = dispatchResult.already_completed
          ? [
              '*Despacho ya confirmado*',
              '',
              `Despacho: DSP ID ${dispatchResult.despacho_id} | ${dispatchResult.numero}`,
              '',
              'No se modificó inventario.',
            ].join('\n')
          : [
              '*Despacho confirmado*',
              '',
              `Despacho: DSP ID ${dispatchResult.despacho_id} | ${dispatchResult.numero}`,
              `Factura: ${dispatchResult.siigo_invoice_name || dispatchResult.siigo_invoice_id}`,
              '',
              '*Productos despachados*',
              ...lots,
              '', '*Embalaje consumido*',
              ...(dispatchResult.embalaje?.length
                ? dispatchResult.embalaje.map(item => `• ${item.nombre} (${item.sku}): ${item.cantidad} und | lote ${item.lote} | ubicación ${item.ubicacion}`)
                : ['• Sin cajas ni tapas']),
            ].join('\n');
        responseContext.dispatch = dispatchResult;
        break;
      }

      case 'AJUSTAR_MATERIALES_PRODUCCION': {
        params = await materialConfirmationInput(db, params, rawText, user.id);
        const adjustment = await adjustProductionMaterials({
          orderId: params.id_orden,
          productTerm: params.id_item || params.sku,
          lot: params.id_lote || params.lote,
          locationId: params.ubicacion_id,
          locationCode: params.ubicacion,
          type: params.tipo,
          quantity: params.cantidad,
          reason: params.motivo,
          confirmNew: params.confirmar_nuevo_ajuste === true,
          existingAdjustmentId: params.id_ajuste_existente,
          userId: user.id,
        });
        if (adjustment.requires_confirmation) {
          mensaje = [
            `Ese movimiento ya fue registrado para ${adjustment.order_code}. No se modifico inventario.`,
            `Si se trata de otro movimiento identico, confirma un ajuste nuevo como el movimiento ID ${adjustment.movement_id}.`,
          ].join('\n');
          responseContext.production_material = adjustment;
          break;
        }
        const adjustmentLabel = adjustment.tipo === 'DEVOLUCION'
          ? 'Devolucion de material registrada'
          : 'Entrega adicional registrada';
        mensaje = adjustment.already_recorded
          ? `El movimiento adicional ID ${adjustment.movement_id} ya estaba registrado. No se modifico inventario.`
          : [
          `*${adjustmentLabel}*`,
          '',
          `Movimiento: ID ${adjustment.movement_id}`,
          `Orden: ${adjustment.order_code}`,
          `Producto: ${adjustment.producto} (${adjustment.sku})`,
          `Cantidad: ${adjustment.cantidad} ${adjustment.unidad || ''}`,
          `Lote: ${adjustment.lote}`,
          `Ubicacion: ${adjustment.ubicacion || adjustment.ubicacion_id}`,
        ].join('\n');
        responseContext.production_material = adjustment;
        break;
      }

      case 'PREPARAR_REPOSICION_PRODUCCION': {
        const replenishment = await prepareProductionReplenishment({
          orderId: params.id_orden,
          quantity: params.cantidad_unidades,
          reason: params.motivo,
          fullBomConfirmed: params.confirma_bom_completo,
          userId: user.id,
        });
        mensaje = replenishment.already_prepared
          ? `La reposición *REP ID ${replenishment.replenishment_id}* de *OP ID ${replenishment.order_id}* ya estaba preparada. No se duplicaron reservas.`
          : [
              '*Reposición de materiales preparada*',
              '',
              `Orden: *OP ID ${replenishment.order_id}* | ${replenishment.order_code}`,
              `Reposición: *REP ID ${replenishment.replenishment_id}* | ${replenishment.replenishment_code}`,
              replenishment.mode === 'SKU'
                ? `Alcance: ${new Set(replenishment.picking.map(item => item.sku)).size} SKU específico(s).`
                : `Objetivo: material para ${replenishment.target_quantity} unidad(es) adicional(es).`,
              `Motivo: ${replenishment.reason}`,
              '',
              '*Materiales reservados por FEFO*',
              ...replenishment.picking.flatMap((item, index) => [
                `${index + 1}. *${item.sku}*`,
                `   Cantidad: ${item.cantidad} ${item.unidad || ''}`,
                `   Lote: ${item.lote}`,
                `   Ubicación: ${item.ubicacion || item.ubicacion_id}`,
                '',
              ]),
              '*Siguiente paso*',
              `El alistador puede responder: confirmo la reposición de OP ID ${replenishment.order_id}.`,
              'La preparación solo reservó materiales; todavía no los descontó.',
            ].join('\n');
        responseContext.production_replenishment = replenishment;
        break;
      }

      case 'GUIAR_REPOSICION_PRODUCCION': {
        const guide = await guideProductionReplenishment({
          userId: user.id,
          from,
          orderId: params.id_orden,
          params,
          rawText,
          confirm: params.confirmacion_final === true,
        });
        mensaje = guide.confirmed
          ? guide.replenishment.already_prepared
            ? `La reposición *REP ID ${guide.replenishment.replenishment_id}* de *OP ID ${guide.replenishment.order_id}* ya estaba preparada. No se duplicaron reservas.`
            : [
              '*Reposición preparada*',
              '',
              `Orden: *OP ID ${guide.replenishment.order_id}*`,
              `Reposición: *REP ID ${guide.replenishment.replenishment_id}*`,
              `Alcance: ${new Set(guide.replenishment.picking.map(item => item.sku)).size} SKU.`,
              '',
              'Los materiales están reservados por FEFO. El alistador fue notificado; todavía no se descontó inventario.',
            ].join('\n')
          : guide.message;
        responseContext.production_replenishment_guide = guide;
        break;
      }

      case 'CONFIRMAR_REPOSICION_PRODUCCION': {
        const replenishment = await confirmProductionReplenishment({
          replenishmentId: params.id_reposicion || params.codigo_reposicion,
          orderId: params.id_orden,
          reason: params.motivo,
          userId: user.id,
        });
        mensaje = replenishment.already_confirmed
          ? `La reposición *REP ID ${replenishment.replenishment_id}* de *OP ID ${replenishment.order_id}* ya estaba confirmada. No se modificó inventario.`
          : [
              '*Reposición de materiales confirmada*',
              '',
              `Orden: *OP ID ${replenishment.order_id}* | ${replenishment.order_code}`,
              `Reposición: *REP ID ${replenishment.replenishment_id}* | ${replenishment.replenishment_code}`,
              replenishment.mode === 'SKU'
                ? `Alcance: ${new Set(replenishment.consumed.map(item => item.sku)).size} SKU específico(s).`
                : `Material adicional para ${replenishment.target_quantity} unidad(es).`,
              '',
              '*Materiales entregados*',
              ...replenishment.consumed.flatMap((item, index) => [
                `${index + 1}. *${item.sku}* - ${item.producto}`,
                `   Cantidad: ${item.cantidad} ${item.unidad || ''}`,
                `   Lote: ${item.lote}`,
                `   Ubicación: ${item.ubicacion || 'N/A'}`,
                '',
              ]),
              '*Estado*',
              'La OP sigue EN_PROCESO. El material ya fue descontado; falta registrar el resultado final.',
            ].join('\n');
        responseContext.production_replenishment = replenishment;
        break;
      }

      case 'CANCELAR_REPOSICION_PRODUCCION': {
        const replenishment = await cancelProductionReplenishment({
          replenishmentId: params.id_reposicion || params.codigo_reposicion,
          orderId: params.id_orden,
          userId: user.id,
        });
        mensaje = replenishment.already_cancelled
          ? `La reposicion ${replenishment.replenishment_code} ya estaba cancelada. No se modifico inventario.`
          : `Reposicion ${replenishment.replenishment_code} cancelada para ${replenishment.order_code}. Se liberaron las reservas y no se desconto inventario.`;
        responseContext.production_replenishment = replenishment;
        break;
      }

      // ── Consultas de stock ────────────────────────────────────
      case 'CONSULTAR_STOCK_MATERIA_PRIMA':
      case 'CONSULTAR_STOCK_PRODUCTO_TERMINADO': {
        const tipoFiltro = action === 'CONSULTAR_STOCK_MATERIA_PRIMA' ? 'MP' : 'PT';
        const label      = tipoFiltro === 'MP' ? 'Materia Prima' : 'Producto Terminado';

        const [bodegaRow] = await db.execute(
          `SELECT codigo FROM bodegas WHERE id = ? LIMIT 1`, [bodegaId]
        );
        const bodegaCodigo = bodegaRow[0]?.codigo || 'BG-PPAL';

        const requestedProduct = params.id_item
          ? await resolveProductReference(db, params.id_item, {
            allowContextualPartial: true,
            allowCatalogContextual: true,
          })
          : null;
        const operationalType = requestedProduct?.modalidad_operativa === 'PR'
          ? 'Producto terminado - produccion propia'
          : requestedProduct?.modalidad_operativa === 'PT'
            ? 'Producto terminado - maquila 3Q'
            : requestedProduct?.modalidad_operativa === 'IO'
              ? 'Producto terminado - in and out'
              : 'Insumo';
        const canonicalSku = requestedProduct?.siigo_code || null;
        const productLabel = requestedProduct
          ? `${requestedProduct.nombre} (${requestedProduct.siigo_code})`
          : null;
        const stockUnit = requestedProduct?.unit_label || 'und';
        let preferredLocations = [];
        if (requestedProduct) {
          const [locationRows] = await db.execute(
            `SELECT u.codigo, pu.tipo_asignacion
               FROM producto_ubicaciones pu
               JOIN ubicaciones u ON u.id = pu.ubicacion_id
              WHERE pu.producto_id = ? AND pu.activa = 1 AND u.activa = 1
              ORDER BY pu.prioridad, u.codigo LIMIT 5`,
            [requestedProduct.id]
          ).catch(() => [[]]);
          preferredLocations = locationRows;
        }
        const result = await queryStockDisponible(db, {
          sku: canonicalSku,
          bodega: bodegaCodigo,
          tipoFiltro,
        });

        if (params.id_item) {
          const totalDisp = result.rows.reduce((s, r) => s + parseFloat(r.disponible || 0), 0);
          if (!result.rows.length) {
            mensaje = [
              `📊 *Stock: ${productLabel}*`,
              `Tipo operativo: ${operationalType}`,
              'Sin stock disponible.',
              preferredLocations.length
                ? `Ubicaciones asignadas: ${preferredLocations.map(item => `${item.codigo} (${item.tipo_asignacion.toLowerCase()})`).join(', ')}`
                : 'Ubicaciones asignadas: sin configuracion',
            ].join('\n');
          } else {
            // [FIX 22] Separar lotes por estado: vencidos, cuarentena, disponibles
            const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
            const lotesVencidosInfo = [];
            const lotesCuarentenaInfo = [];
            const lotesDispLines = [];
            let totalNeto = 0;

            for (const r of result.rows) {
              const disp = parseFloat(r.disponible || 0);
              const lpnCorto = r.lote && r.lote.length > 26 ? r.lote.slice(0, 26) + '…' : (r.lote || 'sin lote');

              // 1) Vencido por fecha
              if (r.vence) {
                const fv = new Date(r.vence); fv.setHours(0, 0, 0, 0);
                if (fv < hoy) {
                  lotesVencidosInfo.push({ lpnCorto, disp, fecha: fv.toLocaleDateString('es-CO') });
                  continue;
                }
              }
              // 2) En cuarentena por estado_lote
              if (r.estado_lote === 'CUARENTENA') {
                lotesCuarentenaInfo.push({ lpnCorto, disp: Number(r.saldo_fisico || 0) });
                continue;
              }
              // 3) Disponible real
              const venceStr = r.vence ? ` (vence ${new Date(r.vence).toLocaleDateString('es-CO')})` : '';
              if (disp > 0) {
                lotesDispLines.push(`  • ${lpnCorto}: *${disp} ${stockUnit}* | ubicacion ${r.ubicacion || 'sin ubicacion'}${venceStr}`);
                totalNeto += disp;
              }
            }

            const secDisp = lotesDispLines.length
              ? [`📦 *Lotes FEFO:*`, ...lotesDispLines].join('\n')
              : `📦 *Lotes FEFO:*\n  (Sin lotes disponibles)`;

            const secCuarentena = lotesCuarentenaInfo.length
              ? `\n⚠️ *En cuarentena (${lotesCuarentenaInfo.length} lote${lotesCuarentenaInfo.length > 1 ? 's' : ''}):*\n`
                + lotesCuarentenaInfo.map(l => `  🔒 ${l.lpnCorto}: *${l.disp} ${stockUnit}*`).join('\n')
                + `\n_No disponible para despacho. Requiere aprobación._`
              : '';

            const secVencidos = lotesVencidosInfo.length
              ? `\n⛔ *ALERTA — ${lotesVencidosInfo.length} lote${lotesVencidosInfo.length > 1 ? 's' : ''} VENCIDO${lotesVencidosInfo.length > 1 ? 'S' : ''}:*\n`
                + lotesVencidosInfo.map(l => `  ❌ ${l.lpnCorto} 🚨 *VENCIÓ ${l.fecha}*`).join('\n')
                + `\n_Requiere disposición inmediata. Notifica al supervisor._`
              : '';

            mensaje = [
              `📊 *Stock: ${productLabel}*`,
              `Tipo operativo: ${operationalType}`,
              `Total disponible: *${totalNeto} ${stockUnit}*`,
              preferredLocations.length
                ? `Ubicaciones asignadas: ${preferredLocations.map(item => `${item.codigo} (${item.tipo_asignacion.toLowerCase()})`).join(', ')}`
                : 'Ubicaciones asignadas: sin configuracion',
              ``,
              secDisp,
              secCuarentena,
              secVencidos
            ].filter(Boolean).join('\n');
          }
        } else {
          const lines = result.rows.length
            ? result.rows.map(r => `  • ${r.sku}: *${parseFloat(r.total)} ${r.unidad || 'sin unidad'}*`).join('\n')
            : '  (Sin stock registrado)';
          mensaje = `📦 *Stock ${label} — Top 10:*\n${lines}`;
        }
        break;
      }

      // ── Consulta estado de orden ──────────────────────────────
      case 'CONSULTAR_ESTADO_PRODUCCION': {
        if (!params.id_orden) {
          const [activeOrders] = await db.execute(
            `SELECT o.id, o.codigo_orden, o.estado, o.cantidad_planeada,
                    p.nombre AS producto, p.siigo_code
               FROM ordenes_produccion o
               JOIN productos p ON p.id = o.producto_id
              WHERE o.estado NOT IN ('CERRADA', 'CANCELADA')
              ORDER BY o.creado_en DESC, o.id DESC
              LIMIT 10`
          );
          mensaje = activeOrders.length
            ? [
                `Ordenes de produccion activas (${activeOrders.length}):`,
                ...activeOrders.map(order =>
                  `- OP ID ${order.id} | ${order.codigo_orden} | ${order.siigo_code} - ${order.producto} | ${Number(order.cantidad_planeada)} und | ${order.estado}`
                ),
                `Para continuar usa el ID corto; por ejemplo: consulta OP ID ${activeOrders[0].id}.`,
                'Esta consulta no modifica inventario.',
              ].join('\n')
            : 'No hay ordenes de produccion activas.';
          responseContext.inventory_changed = false;
          break;
        }
        const [rows] = await db.execute(
          `SELECT o.id, o.codigo_orden, o.estado, o.fase,
                  o.cantidad_planeada, o.cantidad_real,
                  o.creado_en, o.cerrado_en,
                  p.nombre AS producto, p.siigo_code
           FROM ordenes_produccion o
           JOIN productos p ON p.id = o.producto_id
           WHERE o.id = ? OR o.codigo_orden = ? LIMIT 1`,
          [params.id_orden, params.id_orden]
        );
        if (!rows.length) throw { status: 404, message: `Orden ${params.id_orden} no encontrada` };
        const o = rows[0];
        mensaje = [
          `🔍 *OP ID ${o.id} | ${o.codigo_orden || o.id}*`,
          `Producto: ${o.producto} (${o.siigo_code})`,
          `Estado: ${o.estado}  |  Fase: ${o.fase || 'F0'}`,
          `Planeado: ${o.cantidad_planeada} und`,
          `Producido: ${o.cantidad_real > 0 ? o.cantidad_real + ' und' : 'En proceso'}`,
          o.cerrado_en ? `Cerrado: ${new Date(o.cerrado_en).toLocaleDateString('es-CO')}` : ''
        ].filter(Boolean).join('\n');
        break;
      }

      // ── Trazabilidad de lote ──────────────────────────────────
      case 'CONSULTAR_TRAZABILIDAD_LOTE': {
  const { receptionLotPartitions, partitionTraceText } = require('../../_lib/reception-lot-trace');
  const receiptPartitions = await receptionLotPartitions(db, params.id_lote);
  const selectedPartition = receiptPartitions.find(row => row.lote === params.id_lote)
    || receiptPartitions.find(row => row.condicion === 'DISPONIBLE') || receiptPartitions[0];
  const requestedSupplierLot = params.id_lote;
  if (selectedPartition) params = { ...params, id_lote: selectedPartition.lote };
  const [lotRows] = await db.execute(
    `SELECT l.*, p.nombre, p.siigo_code,
            COALESCE(NULLIF(p.unit_label, ''), 'und') AS unidad
     FROM lots l
     JOIN productos p ON p.id = l.product_id
     WHERE l.lpn = ?
     LIMIT 1`,
    [params.id_lote]
  ).catch(() => [[]]);

  if (lotRows.length) {
    const l = lotRows[0];

    const [kRows] = await db.execute(
      `SELECT
         k.id,
         k.action,
         k.qty,
         k.balance_after,
         k.reference,
         k.notes,
         k.created_at,
         (SELECT u.codigo
          FROM lots kl
          JOIN stock ks ON ks.lote = kl.lpn
          JOIN ubicaciones u ON u.id = ks.ubicacion_id
          WHERE kl.id = k.lot_id
          ORDER BY ks.id LIMIT 1) AS ubicacion_codigo,
         dv.cantidad AS cantidad_fisica_devolucion,
         dv.estado AS estado_devolucion
       FROM kardex k
       LEFT JOIN devoluciones dv ON k.reference = CONCAT('devolucion:', dv.numero)
       WHERE k.lot_id = ?
       ORDER BY k.created_at ASC`,
      [l.id]
    ).catch(() => [[]]);

    const traceBalances = balancesByMovement(kRows, Number(l.qty_current || 0));
    const history = kRows.length
      ? kRows.map(k => {
          const fecha = formatBogotaDateTime(k.created_at);
          const lotBalance = traceBalances.get(k.id);
          if (k.action === 'DEVOLUCION' && Number(k.cantidad_fisica_devolucion) > 0) {
            const availableDelta = k.estado_devolucion === 'RECUPERABLE'
              ? Number(k.cantidad_fisica_devolucion)
              : 0;
            return `  ${fecha} | DEVOLUCION_${k.estado_devolucion}: +${k.cantidad_fisica_devolucion} ${l.unidad} fisicas (disponible +${availableDelta}; saldo lote: ${lotBalance})${k.notes ? ` | ${k.notes}` : ''}`;
          }
          let extra = '';

          if (['CIERRE_PRODUCCION', 'INGRESO_RECEPCION'].includes(k.action) && k.ubicacion_codigo) {
            extra = ` | Ubicacion ${k.ubicacion_codigo}`;
          } else if (k.notes) {
            extra = ` | ${k.notes}`;
          }

          return `  ${fecha} | ${k.action}: ${k.qty > 0 ? '+' : ''}${k.qty} (saldo lote: ${lotBalance})${extra}`;
        }).join('\n')
      : '  (Sin movimientos en kardex)';

    const [dispatchRows] = await db.execute(
      `SELECT d.numero, d.cliente_nombre, d.siigo_invoice_name, d.despachado_en, di.cantidad_des AS cantidad
       FROM despacho_items di
       JOIN despachos d ON d.id = di.despacho_id
       WHERE di.lote = ? AND d.estado = 'despachado' AND di.cantidad_des > 0
       ORDER BY COALESCE(d.despachado_en, d.creado_en) ASC
       LIMIT 10`,
      [params.id_lote]
    ).catch(() => [[]]);
    const dispatchHistory = dispatchRows.length
      ? dispatchRows.map(d => `  - ${d.numero} / ${d.siigo_invoice_name || 'sin factura'}: ${d.cantidad} ${l.unidad} -> ${d.cliente_nombre || 'Cliente N/A'} (${formatBogotaDateTime(d.despachado_en)})`).join('\n')
      : l.origin === 'DEVOLUCION'
        ? '  (Este lote devuelto no registra despachos posteriores)'
        : '  (Sin despachos registrados)';

    const [returnRows] = await db.execute(
      `SELECT dv.numero, dv.referencia_externa, dv.cliente_origen, dv.cantidad,
              dv.estado, dv.lote, dv.lote_origen, dv.creado_en,
              d.numero AS despacho_numero, d.siigo_invoice_name,
              u.codigo AS ubicacion
       FROM devoluciones dv
       LEFT JOIN despachos d ON d.id = dv.despacho_id
       LEFT JOIN ubicaciones u ON u.id = dv.ubicacion_id
       WHERE dv.lote = ? OR dv.lote_origen = ?
       ORDER BY dv.creado_en ASC
       LIMIT 10`,
      [params.id_lote, params.id_lote]
    ).catch(() => [[]]);
    const returnHistory = returnRows.length
      ? returnRows.map(d => [
          `  - ${d.numero} / ${d.referencia_externa || 'sin referencia'}: ${d.cantidad} ${l.unidad} | ${d.estado}`,
          `    ${d.lote_origen || 'lote origen N/A'} -> ${d.lote || 'lote devuelto N/A'} | ${d.ubicacion || 'sin ubicacion'}`,
          `    ${d.despacho_numero || 'sin despacho'} / ${d.siigo_invoice_name || 'sin factura'} -> ${d.cliente_origen || 'Cliente N/A'}`,
        ].join('\n')).join('\n')
      : '  (Sin devoluciones registradas)';

    const [bomRows] = await db.execute(
      `SELECT i.siigo_code, i.nombre, b.cantidad_por_unidad, b.unidad
       FROM bom b
       JOIN productos i ON i.id = b.insumo_id
       WHERE b.producto_final_id = ?
       ORDER BY i.siigo_code ASC
       LIMIT 12`,
      [l.product_id]
    ).catch(() => [[]]);
    const bomHistory = bomRows.length
      ? bomRows.map(b => `  - ${b.siigo_code}: ${b.cantidad_por_unidad} ${b.unidad}/und`).join('\n')
      : '  (Sin BOM registrado para este producto)';

    const [receptionRows] = await db.execute(
      `SELECT numero, siigo_purchase_name, proveedor_nombre, orden_compra,
              condicion, cantidad, ubicacion
       FROM (
         SELECT r.numero, r.siigo_purchase_name, r.proveedor_nombre,
                oc.numero AS orden_compra, rd.condicion, rd.cantidad,
                u.codigo AS ubicacion, rd.creado_en AS evento
         FROM recepcion_distribuciones rd
         JOIN recepciones r ON r.id = rd.recepcion_id
         LEFT JOIN ordenes_compra_proveedor oc ON oc.id = r.orden_compra_id
         LEFT JOIN ubicaciones u ON u.id = rd.ubicacion_id
         WHERE rd.lote = ?
         UNION ALL
         SELECT r.numero, r.siigo_purchase_name, r.proveedor_nombre,
                NULL AS orden_compra, CONCAT('DEVOLUCION_', dv.estado) AS condicion,
                dv.cantidad, u.codigo AS ubicacion, dv.creado_en AS evento
         FROM devoluciones dv
         JOIN recepciones r ON r.id = dv.recepcion_id
         LEFT JOIN ubicaciones u ON u.id = dv.ubicacion_id
         WHERE dv.lote = ?
       ) origen
       ORDER BY evento ASC`,
      [params.id_lote, params.id_lote]
    ).catch(() => [[]]);
    const receptionHistory = receptionRows.length
      ? receptionRows.map(r => `  - ${r.numero} | OC ${r.orden_compra || 'N/A'} | Siigo ${r.siigo_purchase_name || 'N/A'} | ${r.proveedor_nombre || 'Proveedor N/A'} | ${r.condicion} ${r.cantidad} ${l.unidad} | ${r.ubicacion || 'sin ubicacion'}`).join('\n')
      : '  (Sin recepcion vinculada)';

    const [materialRows] = l.production_order_id ? await db.execute(
      `SELECT p.siigo_code, p.nombre, COALESCE(NULLIF(pm.unidad, ''), p.unit_label, 'und') AS unidad,
              pml.lote, u.codigo AS ubicacion,
              pml.cantidad_consumida, pml.cantidad_devuelta,
              (SELECT COALESCE(SUM(m.cantidad), 0) FROM mermas m
               WHERE m.orden_produccion_id = pm.orden_produccion_id
                 AND m.producto_id = pm.producto_id) AS merma_proceso,
              ol.supplier, rr.siigo_purchase_name, oc.numero AS orden_compra
       FROM produccion_materiales pm
       JOIN produccion_material_lotes pml ON pml.produccion_material_id = pm.id
       JOIN productos p ON p.id = pm.producto_id
       LEFT JOIN ubicaciones u ON u.id = pml.ubicacion_id
       LEFT JOIN lots ol ON ol.lpn = pml.lote
       LEFT JOIN recepcion_distribuciones rd ON rd.lote = pml.lote
       LEFT JOIN recepciones rr ON rr.id = rd.recepcion_id
       LEFT JOIN ordenes_compra_proveedor oc ON oc.id = rr.orden_compra_id
       WHERE pm.orden_produccion_id = ? ORDER BY pm.id, pml.id`,
      [l.production_order_id]
    ).catch(() => [[]]) : [[]];
    const materialHistory = materialRows.length
      ? productionMaterialSummaries(materialRows).map(m => [
          `  - ${m.sku} - ${m.name}: neto entregado ${m.netDelivered} ${m.unit}, merma proceso ${m.processWaste} ${m.unit}, uso productivo estimado ${m.productiveUse} ${m.unit}`,
          ...m.lots.map(lot => `    lote ${lot.lot}, ubicacion ${lot.location}: ${lot.quantity} ${m.unit} | OC ${lot.purchaseOrder} | Siigo ${lot.siigo} | ${lot.supplier}`),
        ].join('\n')).join('\n')
      : '  (Sin consumo real de materiales registrado)';

    const [productionRows] = l.production_order_id ? await db.execute(
      `SELECT op.codigo_orden, op.estado, op.cantidad_planeada, op.cantidad_real,
              op.cerrado_en, u.nombre AS cerrado_por
       FROM ordenes_produccion op
       LEFT JOIN usuarios u ON u.id = op.aprobado_por
       WHERE op.id = ? LIMIT 1`,
      [l.production_order_id]
    ).catch(() => [[]]) : [[]];
    const productionHistory = productionRows.length
      ? productionRows.map(op => `  - ${op.codigo_orden} | ${op.estado} | plan ${op.cantidad_planeada} | conformes ${op.cantidad_real} | cerro ${op.cerrado_por || 'N/A'} | ${formatBogotaDateTime(op.cerrado_en)}`).join('\n')
      : '  (Sin orden de produccion vinculada)';

    const [wasteRows] = l.production_order_id ? await db.execute(
      `SELECT m.numero, p.siigo_code, COALESCE(NULLIF(p.unit_label, ''), 'und') AS unidad,
              m.cantidad, m.motivo,
              m.referencia_externa, m.creado_en
       FROM mermas m JOIN productos p ON p.id = m.producto_id
       WHERE m.orden_produccion_id = ? ORDER BY m.creado_en, m.id`,
      [l.production_order_id]
    ).catch(() => [[]]) : [[]];
    const wasteHistory = wasteRows.length
      ? wasteRows.map(m => `  - ${m.numero}: ${m.siigo_code} | ${m.cantidad} ${m.unidad} | ${m.motivo || 'sin motivo'} | ${m.referencia_externa ? `proceso ${m.referencia_externa}` : 'cierre de produccion'}`).join('\n')
      : '  (Sin mermas asociadas)';

    const [productionUseRows] = await db.execute(
      `SELECT op.codigo_orden, op.estado, pt.siigo_code AS producto_final,
              COALESCE(NULLIF(pm.unidad, ''), mat.unit_label, 'und') AS unidad,
              pml.cantidad_consumida, pml.cantidad_devuelta, pml.cantidad_reservada,
              pml.reposicion_id, pr.estado AS reposicion_estado,
              (SELECT COALESCE(SUM(m.cantidad), 0) FROM mermas m
               WHERE m.orden_produccion_id = op.id
                 AND m.producto_id = pm.producto_id) AS merma_proceso
       FROM produccion_material_lotes pml
       JOIN produccion_materiales pm ON pm.id = pml.produccion_material_id
       JOIN ordenes_produccion op ON op.id = pm.orden_produccion_id
       JOIN productos pt ON pt.id = op.producto_id
       JOIN productos mat ON mat.id = pm.producto_id
       LEFT JOIN produccion_reposiciones pr ON pr.id = pml.reposicion_id
       WHERE pml.lote = ? ORDER BY op.creado_en ASC`,
      [params.id_lote]
    ).catch(() => [[]]);
    const consumedProduction = productionUseSummaries(productionUseRows);
    const reservedProduction = productionReservationSummaries(productionUseRows);
    const productionUses = consumedProduction.length
      ? consumedProduction.map(p =>
          `  - ${p.order} -> ${p.finalProduct}: neto entregado ${p.netDelivered} ${p.unit}, merma proceso ${p.processWaste} ${p.unit}, uso productivo estimado ${p.productiveUse} ${p.unit}`
        ).join('\n')
      : '  (No consumido en produccion)';

    const [outsourcingRows] = await db.execute(
      `SELECT om.codigo AS orden_maquila, om.estado AS estado_maquila,
              om.cantidad_objetivo, mr.creado_en AS recibido_en,
              r.numero AS recepcion_numero, me.numero AS remision_numero,
              me.tipo AS remision_tipo, me.confirmado_en AS enviado_en,
              mp.siigo_code AS material_sku, mp.nombre AS material_nombre,
              COALESCE(mm.unidad, mp.unit_label) AS unidad,
              mei.cantidad, mml.lote AS material_lote,
              u.codigo AS ubicacion_origen
         FROM recepcion_distribuciones rd
         JOIN maquila_recepciones mr
           ON mr.recepcion_id = rd.recepcion_id AND mr.producto_id = ?
         JOIN ordenes_maquila om ON om.id = mr.orden_maquila_id
         JOIN recepciones r ON r.id = mr.recepcion_id
         LEFT JOIN maquila_envios me
           ON me.orden_maquila_id = om.id AND me.estado = 'CONFIRMADO'
         LEFT JOIN maquila_envio_items mei ON mei.maquila_envio_id = me.id
         LEFT JOIN maquila_material_lotes mml ON mml.id = mei.maquila_material_lote_id
         LEFT JOIN maquila_materiales mm ON mm.id = mml.maquila_material_id
         LEFT JOIN productos mp ON mp.id = mm.producto_id
         LEFT JOIN ubicaciones u ON u.id = mml.ubicacion_origen_id
        WHERE rd.lote = ?
        ORDER BY me.confirmado_en, me.id, mei.id`,
      [l.product_id, params.id_lote]
    ).catch(() => [[]]);
    const outsourcingHistory = outsourcingRows.length
      ? [
          `  - Orden 3Q ${outsourcingRows[0].orden_maquila} | ${outsourcingRows[0].estado_maquila} | objetivo ${outsourcingRows[0].cantidad_objetivo} und`,
          `    Recepcion: ${outsourcingRows[0].recepcion_numero} | ${formatBogotaDateTime(outsourcingRows[0].recibido_en)}`,
          ...outsourcingRows.filter(row => row.material_sku).map(row =>
            `    ${row.remision_numero || 'Sin remision'} (${row.remision_tipo || 'N/A'}): ${row.material_sku} - ${row.material_nombre} | ${Number(row.cantidad)} ${row.unidad || ''} | lote ${row.material_lote || 'N/A'} | origen ${row.ubicacion_origen || 'N/A'}`
          ),
        ].join('\n')
      : '';

    const [outsourcingSourceRows] = await db.execute(
      `SELECT DISTINCT om.id AS orden_id, om.codigo AS orden_maquila,
              om.estado AS estado_maquila, om.cantidad_objetivo,
              me.numero AS remision_numero, me.tipo AS remision_tipo,
              me.confirmado_en AS enviado_en, mei.cantidad AS cantidad_enviada,
              COALESCE(NULLIF(mm.unidad, ''), p.unit_label, 'und') AS unidad
         FROM maquila_material_lotes mml
         JOIN maquila_materiales mm ON mm.id = mml.maquila_material_id
         JOIN ordenes_maquila om ON om.id = mm.orden_maquila_id
         JOIN productos p ON p.id = mm.producto_id
         JOIN maquila_envio_items mei ON mei.maquila_material_lote_id = mml.id
         JOIN maquila_envios me ON me.id = mei.maquila_envio_id AND me.estado = 'CONFIRMADO'
        WHERE mml.lote = ? AND mm.producto_id = ?
        ORDER BY om.id, me.confirmado_en, me.id`,
      [params.id_lote, l.product_id]
    );
    const sourceOrderIds = [...new Set(outsourcingSourceRows.map(row => Number(row.orden_id)).filter(Boolean))];
    const outsourcingSourceReceipts = sourceOrderIds.length ? await db.execute(
      `SELECT mr.orden_maquila_id AS orden_id, r.numero AS recepcion_numero,
              r.completado_en AS recibido_en, p.siigo_code AS producto_sku,
              p.nombre AS producto_nombre, rd.lote AS lote_pt, rd.cantidad, rd.condicion,
              COALESCE(NULLIF(p.unit_label, ''), 'und') AS unidad
         FROM maquila_recepciones mr
         JOIN recepciones r ON r.id = mr.recepcion_id
         JOIN recepcion_items ri ON ri.recepcion_id = r.id AND ri.producto_id = mr.producto_id
         JOIN recepcion_distribuciones rd ON rd.recepcion_id = r.id AND rd.recepcion_item_id = ri.id
         JOIN productos p ON p.id = ri.producto_id
        WHERE mr.orden_maquila_id IN (${sourceOrderIds.map(() => '?').join(',')})
          AND r.estado = 'completada'
        ORDER BY r.completado_en, r.id, rd.id`,
      sourceOrderIds
    ).then(([rows]) => rows) : [];
    const receivedPtLots = [...new Set(outsourcingSourceReceipts.map(row => row.lote_pt).filter(Boolean))];
    const outsourcingSourceDispatches = receivedPtLots.length ? await db.execute(
      `SELECT di.lote AS lote_pt, d.numero AS despacho_numero,
              d.siigo_invoice_name, d.cliente_nombre, di.cantidad_des,
              d.despachado_en
         FROM despacho_items di
         JOIN despachos d ON d.id = di.despacho_id
        WHERE di.lote IN (${receivedPtLots.map(() => '?').join(',')})
          AND d.estado = 'despachado' AND di.cantidad_des > 0
        ORDER BY d.despachado_en, d.id`,
      receivedPtLots
    ).then(([rows]) => rows) : [];
    const outsourcingSourceHistory = outsourcingSourceRows.length
      ? sourceOrderIds.map(orderId => {
          const orderRows = outsourcingSourceRows.filter(row => Number(row.orden_id) === orderId);
          const receipts = outsourcingSourceReceipts.filter(row => Number(row.orden_id) === orderId);
          return [
            `  - Orden 3Q ${orderRows[0].orden_maquila} | ${orderRows[0].estado_maquila} | objetivo ${Number(orderRows[0].cantidad_objetivo)} und`,
            ...orderRows.filter(row => row.remision_numero).map(row =>
              `    Envio ${row.remision_numero} (${row.remision_tipo}): ${Number(row.cantidad_enviada)} ${row.unidad} | ${formatBogotaDateTime(row.enviado_en)}`
            ),
            ...receipts.map(row =>
              `    Recibido ${row.recepcion_numero}: ${row.producto_sku} - ${row.producto_nombre} | ${Number(row.cantidad)} ${row.unidad} | ${row.condicion} | lote PT ${row.lote_pt} | ${formatBogotaDateTime(row.recibido_en)}`
            ),
            ...receipts.flatMap(receipt => outsourcingSourceDispatches
              .filter(dispatch => dispatch.lote_pt === receipt.lote_pt)
              .map(dispatch =>
                `      Despacho ${dispatch.despacho_numero} / ${dispatch.siigo_invoice_name || 'sin factura'}: ${Number(dispatch.cantidad_des)} ${receipt.unidad} -> ${dispatch.cliente_nombre || 'Cliente N/A'} | ${formatBogotaDateTime(dispatch.despachado_en)}`
              )),
          ].join('\n');
        }).join('\n')
      : '';

    const traceSections = [
      receiptPartitions.some(row => row.lote !== row.lote_proveedor)
        ? ['*Recepcion por condicion (cantidades recibidas):*', partitionTraceText(receiptPartitions)] : null,
      ['📋 *Historial:*', history],
      dispatchRows.length ? ['*Despachos / clientes:*', dispatchHistory] : null,
      returnRows.length ? ['*Devoluciones:*', returnHistory] : null,
      receptionRows.length ? ['*Recepcion / origen documental:*', receptionHistory] : null,
      outsourcingRows.length ? ['*Maquila externa 3Q:*', outsourcingHistory] : null,
      outsourcingSourceRows.length ? ['*Destino del material en maquila 3Q:*', outsourcingSourceHistory] : null,
      materialRows.length ? ['*Consumo real de materias primas:*', materialHistory] : null,
      productionRows.length ? ['*Produccion / resultado:*', productionHistory] : null,
      wasteRows.length ? ['*Mermas asociadas:*', wasteHistory] : null,
      consumedProduction.length ? ['*Ordenes que consumieron este lote:*', productionUses] : null,
      reservedProduction.length ? ['*Reservas de produccion (aun no consumidas):*',
        reservedProduction.map(p => `  - ${p.order} -> ${p.finalProduct}: ${p.reserved} ${p.unit}`).join('\n')] : null,
      bomRows.length ? ['*Materias primas esperadas segun BOM:*', bomHistory] : null,
    ].filter(Boolean).flatMap(([title, content]) => ['', title, content]);

    const fullTraceMessage = [
      `🔎 *Lote: ${params.id_lote}*`,
      selectedPartition && selectedPartition.lote !== requestedSupplierLot
        ? `Consulta por lote proveedor: ${requestedSupplierLot}. Saldo e historial siguientes corresponden a la partida ${selectedPartition.lote}.` : null,
      `Producto: ${l.nombre} (${l.siigo_code})`,
      l.notes ? `Referencia: ${l.notes}` : '',
      `Inicial: ${l.qty_initial} ${l.unidad}`,
      `Actual: ${l.qty_current} ${l.unidad}`,
      `Estado: ${l.status}  |  Origen: ${l.origin}`,
      `Creado: ${formatBogotaDateTime(l.created_at)}`,
      `Vence: ${formatDateOnly(l.expiry_date)}`,
      ...traceSections,
    ].filter(Boolean).join('\n');
    const tracePages = paginateMessage(fullTraceMessage);
    const requestedPage = Number(params.pagina || 1);
    if (!Number.isInteger(requestedPage) || requestedPage < 1 || requestedPage > tracePages.length) {
      throw { status: 400, message: `Pagina de trazabilidad invalida. Usa un numero entre 1 y ${tracePages.length}` };
    }
    mensaje = tracePages.length > 1
      ? [
          tracePages[requestedPage - 1],
          '',
          `Pagina ${requestedPage} de ${tracePages.length}.`,
          requestedPage < tracePages.length
            ? `Para continuar pide: pagina ${requestedPage + 1} de la trazabilidad del lote ${params.id_lote}.`
            : 'Fin de la trazabilidad.',
        ].join('\n')
      : fullTraceMessage;
    responseContext.traceability = {
      lot: params.id_lote,
      page: requestedPage,
      pages: tracePages.length,
      inventory_changed: false,
    };

  } else {
    const [rows] = await db.execute(
      `SELECT s.*, p.nombre, p.siigo_code
       FROM stock s
       JOIN productos p ON p.id = s.producto_id
       WHERE s.lote = ?
       LIMIT 1`,
      [params.id_lote]
    );

    if (!rows.length) {
      throw { status: 404, message: `Lote "${params.id_lote}" no encontrado` };
    }

    const s = rows[0];

    mensaje = [
      `🔎 *Lote: ${params.id_lote}*`,
      `Producto: ${s.nombre} (${s.siigo_code})`,
      `Cantidad: ${s.cantidad} und`,
      `Vence: ${s.fecha_venc || 'N/A'}`
    ].join('\n');
  }
  break;
}

      // ── Capacidad de fabricación ──────────────────────────────
      case 'CONSULTAR_CAPACIDAD_FABRICACION': {
        const productReference = params.id_producto_final || params.id_item;
        if (!productReference) {
          throw { status: 400, message: 'CONSULTAR_CAPACIDAD_FABRICACION requiere id_producto_final' };
        }
        const desiredRaw = params.cantidad_deseada;
        const desired = desiredRaw == null || desiredRaw === '' ? null : Number(desiredRaw);
        if (desired != null && (!Number.isFinite(desired) || desired <= 0)) {
          throw { status: 400, message: 'cantidad_deseada debe ser positiva' };
        }
        const p = await findProductBySku(db, productReference);
        assertInternalProductionProduct(p);
        const [bom] = await db.execute(
          `SELECT b.*, pr.siigo_code, pr.nombre, pr.id AS insumo_id FROM bom b
           JOIN productos pr ON pr.id = b.insumo_id
           WHERE b.producto_final_id = ? AND b.etapa = 'PRODUCCION'`, [p.id]
        ).catch(() => [[]]);
        if (!bom.length) {
          throw { status: 409, message: `${productReference} no tiene BOM configurado` };
        }
        let puedeProd = true;
        let capacidadMaxima = Infinity;
        const checks  = [];
        const capacities = [];
        for (const item of bom) {
          const perUnit = Number(item.cantidad_por_unidad);
          if (!Number.isFinite(perUnit) || perUnit <= 0) {
            throw { status: 409, message: `El BOM de ${item.siigo_code} tiene una cantidad por unidad invalida` };
          }
          const disp = await getEligibleStock(db, item.insumo_id, bodegaId);
          const componentCapacity = Math.max(Math.floor(disp / perUnit), 0);
          capacidadMaxima = Math.min(capacidadMaxima, componentCapacity);
          capacities.push({ sku: item.siigo_code, nombre: item.nombre, capacity: componentCapacity });
          if (desired == null) {
            checks.push(`  ${item.nombre} (${item.siigo_code}): disponible ${disp} ${item.unidad}, consumo ${perUnit} ${item.unidad}/ud, capacidad ${componentCapacity} uds`);
          } else {
            const needed = roundQty(perUnit * desired);
            const check = formatCapacityCheck({ sku: item.siigo_code, name: item.nombre, unit: item.unidad }, needed, disp);
            if (!check.ok) puedeProd = false;
            checks.push(check.line);
          }
        }
        const limiting = capacities
          .filter(item => item.capacity === capacidadMaxima)
          .map(item => `${item.nombre} (${item.sku})`)
          .join(', ');
        mensaje = desired == null
          ? [
              `*Capacidad actual de ${p.nombre} (${p.siigo_code}): ${Number.isFinite(capacidadMaxima) ? capacidadMaxima : 0} uds*`,
              `Limitante: ${limiting || 'sin determinar'}.`,
              ...checks,
            ].join('\n')
          : [
              `${puedeProd ? '🟢' : '⚠️'} *Capacidad para ${desired} uds de ${p.nombre} (${p.siigo_code}):*`,
              ...checks,
            ].join('\n');
        break;
      }

      // ── CONFIRMAR_MATERIALES_PRODUCCION ──────────────────────
      case 'CONFIRMAR_MATERIALES_PRODUCCION': {
        const guided = await advanceProductionPick({ db, userId: user.id, from, rawText });
        if (guided.message) {
          mensaje = guided.message;
          break;
        }
        const confirmation = await confirmProductionMaterials({ orderId: guided.orderId,
          userId: user.id, requireReviewedPick: true });
        mensaje = confirmation.already_confirmed
          ? [
              `Los materiales de OP ID ${confirmation.order_id} | ${confirmation.order_code} ya estaban confirmados. No se modifico inventario.`,
              `Lote asignado de producto terminado: *${confirmation.lpn_terminado}*.`,
            ].join('\n')
          : [
              `Materiales confirmados para OP ID ${confirmation.order_id} | ${confirmation.order_code}.`,
              'Orden en proceso.',
              `Lote asignado de producto terminado: *${confirmation.lpn_terminado}*.`,
              'Identifica con este lote la producción. El PT conforme ingresará a inventario al cerrar la OP.',
              ...confirmation.consumed.map(item => `- ${item.product} (${item.sku}): ${item.qty_taken} ${item.unit || ''} | lote ${item.lpn} | ubicacion ${item.location || 'N/A'}`),
            ].join('\n');
        responseContext.production_confirmation = confirmation;
        break;
      }

      // ── Excepción picking ─────────────────────────────────────
      case 'EXCEPCION_PICKING': {
        if (!params.lote_sugerido || !params.lote_usado) {
          throw { status: 400, message: 'EXCEPCION_PICKING requiere lote_sugerido y lote_usado' };
        }
        const [lotInfoRows] = await db.execute(
          `SELECT l.lpn, l.status, l.qty_current, p.siigo_code, p.nombre
           FROM lots l
           JOIN productos p ON p.id = l.product_id
           WHERE l.lpn IN (?, ?)
           ORDER BY FIELD(l.lpn, ?, ?)`,
          [params.lote_sugerido, params.lote_usado, params.lote_sugerido, params.lote_usado]
        ).catch(() => [[]]);
        const lotDetails = lotInfoRows.length
          ? lotInfoRows.map(l => `Lote ${l.lpn}: ${l.nombre} (${l.siigo_code}), estado ${l.status}, saldo ${l.qty_current} und`).join('\n')
          : 'No se encontro detalle de los lotes en maestro de lots.';
        await logSystemEvent(db, {
          modulo: 'picking', nivel: 'WARN',
          mensaje: `Excepción picking: lote ${params.lote_sugerido} reemplazado por ${params.lote_usado}`,
          usuario_id: user.id,
          payload: {
            lote_sugerido: params.lote_sugerido,
            lote_usado:    params.lote_usado,
            id_orden:      params.id_orden  || null,
            id_item:       params.id_item   || null,
          },
        });

        mensaje = [
          `⚠️ *Excepción de picking registrada*`,
          `Lote sugerido: ${params.lote_sugerido}`,
          `Lote usado:    ${params.lote_usado}`,
          lotDetails,
          params.id_orden ? `Orden: ${params.id_orden}` : '',
          params.id_item  ? `Producto: ${params.id_item}` : ''
        ].filter(Boolean).join('\n');
        break;
      }

      case 'MODO_CHARLA': {
        mensaje = params.texto ||
                  params.mensaje ||
                  params.message ||
                  info.texto ||
                  info.mensaje ||
                  info.message ||
                  'Hola. Soy el asistente del WMS. Puedo ayudarte con stock, recepcion, produccion, despachos y trazabilidad. ¿Que necesitas?';
        break;
      }

      default:
        throw { status: 400, message: `Acción desconocida: ${action}` };
    }

    const successBody = { ok: true, message: mensaje, mensaje, context: responseContext };
    await saveLog(db, { from, action, priority, payload: rawBody, response: successBody, status: 'PROCESSED' });
    await completeIngress(db, ingressClaim, action).catch(error => {
      console.error('[webhook] No se pudo cerrar la marca de idempotencia:', error.message);
    });
    await completeInboxEvent(db, inboxEvent, successBody);
    console.log(`[webhook] ✅ action="${action}" completado OK`);
    return builderbotResponse(res, 200, successBody);

} catch (err) {
  const errMsg = err.message || 'Error interno';
  const statusCode = Number(err.status || 500);
  const isBusinessError = statusCode >= 400 && statusCode < 500;
  const databaseUnavailable = !db;

  console.error(`[webhook] ❌ action="${action}" error:`, errMsg);

  if (db) {
    await failIngress(db, ingressClaim, action, errMsg).catch(error => {
      console.error('[webhook] No se pudo marcar el ingreso fallido:', error.message);
    });
    await failInboxEvent(db, inboxEvent, err).catch(error => {
      console.error('[webhook] No se pudo marcar el evento durable como fallido:', error.message);
    });

    await saveLog(db, {
      from,
      action,
      priority,
      payload: rawBody,
      response: { error: errMsg, statusCode, ...(err.documentDiagnostics ? { document_extraction: err.documentDiagnostics } : {}) },
      status: isBusinessError ? 'REJECTED' : 'ERROR'
    }).catch(() => {});
  }

  const publicMessage = databaseUnavailable
    ? 'No pude conectar con el WMS. Intenta nuevamente en unos segundos.'
    : publicOperationalError(err);
  const body = {
    ok: false,
    message: `❌ ${publicMessage}`,
    mensaje: `❌ ${publicMessage}`,
    error: publicMessage,
    status: statusCode
  };

  if (isBusinessError) {
    return builderbotResponse(res, 200, body);
  }

  return builderbotResponse(res, 200, body);
} finally {
    if (db) await db.end().catch(() => {});
  }
};

