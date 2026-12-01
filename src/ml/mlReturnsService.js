import pool from "../database/db.js";
import * as walletRepo from "./mlWalletRepository.js";
import * as returnsRepo from "./mlReturnsRepository.js";
import * as svc from "./mlService.js";
import { getValidToken } from "./mlTokenService.js";
import { sendMlReturnNotification, sendMlCancelledOrderNotification, sendMlPartialRefundNotification, sendMlClaimNotification } from "../email/buyerEmails.js";

// Confirmado con developers de ML (18/10): GET /post-purchase/v1/claims/$CLAIM_ID devuelve
// status, type, resource, resource_id, resolution.reason. Los valores de resolution.reason que
// confirman un reembolso real al comprador (con status="closed") son payment_refunded,
// partial_refunded y reimbursed — cualquier otro valor/resolución no implica devolver plata
// (mediación, producto no coincide con la descripción, fraude, etc.). resource_id solo es el
// order_id cuando resource === "order" (puede estar ligado a otro tipo de recurso).
const FULL_REFUND_REASONS = ["payment_refunded", "reimbursed"];
const PARTIAL_REFUND_REASON = "partial_refunded";

function interpretClaim(claim) {
  const reason = claim?.resolution?.reason;
  const closed = claim?.status === "closed";
  const mlOrderId = claim?.resource === "order" && claim?.resource_id != null ? String(claim.resource_id) : null;
  return {
    isFullRefund:    closed && FULL_REFUND_REASONS.includes(reason),
    isPartialRefund: closed && reason === PARTIAL_REFUND_REASON,
    mlOrderId,
  };
}

// Aviso al vendedor de un reclamo nuevo. Un reclamo genera MUCHAS notificaciones de post_purchase (cada
// mensaje, cambio de estado, novedad de la devolución, incluso después de cerrado), así que el mail sale
// una sola vez por reclamo y solo si:
//   - sigue abierto y es un reclamo de verdad (mediación o devolución — cancel_purchase/cancel_sale son
//     cancelaciones, las cubre el aviso de "venta cancelada"),
//   - se abrió hace poco (la primera notificación llega en minutos; un reclamo viejo nunca es "nuevo"),
//   - es de un pedido de Ventaz del vendedor, y
//   - todavía no se avisó (ml_claim_notifications, ver scripts/migration_claim_notifications.sql). Si la
//     tabla no existe no se manda nada.
const NOTIFIABLE_CLAIM_TYPES = {
  mediations: "El comprador abrió un reclamo y Mercado Libre está mediando. Respondelo desde tu cuenta de Mercado Libre.",
  returns:    "El comprador pidió devolver el producto. Revisalo desde tu cuenta de Mercado Libre.",
};
const NEW_CLAIM_WINDOW_MS = 3 * 60 * 60 * 1000;

async function notifyNewClaim(conn, claim) {
  const reasonText = NOTIFIABLE_CLAIM_TYPES[claim.type];
  if (claim.status !== "opened" || !reasonText) return;
  const ageMs = Date.now() - new Date(claim.date_created).getTime();
  if (!Number.isFinite(ageMs) || ageMs > NEW_CLAIM_WINDOW_MS) return;

  // El reclamo puede ser de un pedido (resource "order") o de un envío (resource "shipment").
  const column = claim.resource === "shipment" ? "ml_shipment_id" : claim.resource === "order" ? "ml_order_id" : null;
  if (!column || claim.resource_id == null) return;
  const { rows } = await pool.query(
    `SELECT wo.numero, wo.ml_order_id,
            (SELECT string_agg(DISTINCT woi.name, ', ') FROM web_order_items woi WHERE woi.web_order_id = wo.id) AS item_names
     FROM web_orders wo
     WHERE wo.seller_id = $1 AND wo.channel = 'mercadolibre' AND wo.${column} = $2
     ORDER BY wo.created_at LIMIT 1`,
    [conn.seller_id, String(claim.resource_id)]
  );
  const order = rows[0];
  if (!order) return; // no es una venta de Ventaz

  let first;
  try {
    first = await returnsRepo.claimNotification({ claimId: String(claim.id), sellerId: conn.seller_id, mlOrderId: order.ml_order_id });
  } catch (err) {
    console.error("[ml-claims] no se pudo registrar el aviso del reclamo (¿falta crear ml_claim_notifications?):", err.message);
    return;
  }
  if (!first) return; // ya se avisó

  console.log(`[ml-claims] reclamo ${claim.id} (${claim.type}) nuevo del pedido #${order.numero} — se avisa al vendedor`);
  const sellerEmail = await walletRepo.getSellerEmail(conn.seller_id);
  if (sellerEmail) {
    sendMlClaimNotification(sellerEmail, {
      itemTitle: `Pedido #${order.numero}${order.item_names ? ` — ${order.item_names}` : ""}`,
      claimReason: reasonText,
    }).catch(() => {});
  }
}

// Se llama desde mlWebhookController cuando llega un webhook del topic "post_purchase"
// (action "claims"/"claims_actions", antes "claims" a secas) — busca el detalle real del claim
// contra la API de ML y, si se resolvió como una devolución a favor del comprador, la encola
// para revisión manual. Si no es una devolución (es un reclamo de otro tipo, o todavía no se
// resolvió), no hace nada.
//
// A propósito NO se acredita nada acá, ni para reembolso total ni parcial — el producto
// devuelto tiene que pasar primero por una revisión física del equipo de Ventaz (confirmar que
// volvió en condiciones vendibles) antes de devolverle el costo al vendedor. Ver
// mlReturnsRepository.getPendingReturns / resolveReturn (AdminPanel → Mercado Libre →
// Devoluciones) para el paso que sí mueve la plata.
//
// El monto exacto de un reembolso PARCIAL tampoco lo da el claim — ML confirmó que hay que
// consultar el pago real (topic "payments", GET /collections/$PAYMENT_ID) para eso, y todavía
// no confirmamos el campo exacto del monto reembolsado ahí. Mientras tanto se encola igual, con
// el costo total del pedido como monto sugerido — el admin lo corrige a mano si corresponde al
// resolver la revisión.
export async function handleClaimEvent(conn, claimId) {
  const token = await getValidToken(conn.seller_id);
  if (!token) return;

  const claim = await svc.getClaim(token, claimId).catch(err => {
    console.error("[ml-returns] no se pudo obtener el claim", claimId, err.message);
    return null;
  });
  if (!claim) return;

  console.log(`[ml-returns] claim ${claimId}: ${claim.type}/${claim.status}/${claim.resolution?.reason ?? "-"} (${claim.resource} ${claim.resource_id})`);

  await notifyNewClaim(conn, claim).catch(err => console.error("[ml-claims] no se pudo avisar el reclamo", claimId, err.message));

  const { isFullRefund, isPartialRefund, mlOrderId } = interpretClaim(claim);
  if ((!isFullRefund && !isPartialRefund) || !mlOrderId) return;

  const { rows } = await pool.query(
    `SELECT id, seller_id, color, ml_cost_amount, return_review_status
     FROM web_orders WHERE ml_order_id = $1 AND channel = 'mercadolibre'`,
    [mlOrderId]
  );
  const order = rows[0];
  if (!order) return; // no es una venta nuestra
  // Ya se saldó por otro camino (la cancelación del pedido se acreditó sola, ver
  // mlWebhookController.handleExistingOrderUpdate): encolarla de nuevo acreditaría el costo dos veces.
  if (["cancelled", "refunded", "return_rejected"].includes(order.color)) return;

  // Confirmado con developers de ML (19/10): el tracking y estado real del envío de vuelta se
  // consultan aparte (GET /post-purchase/v2/claims/$CLAIM_ID/returns, va asociado al claim, no
  // al pack) — se pide siempre que haya una devolución real en curso, tanto para la carga
  // inicial como para refrescarlo en reintentos posteriores del mismo claim (el envío va
  // cambiando de estado con el tiempo: pending → shipped → delivered).
  const shipmentInfo = await fetchReturnShipmentInfo(token, claimId);

  if (order.return_review_status === "pending") {
    // Ya estaba encolada — esta notificación es solo una actualización del mismo claim (p. ej.
    // el envío de vuelta avanzó de estado), no una devolución nueva. Se refresca el tracking sin
    // tocar nada de la plata ni el review_status.
    if (shipmentInfo) await returnsRepo.updateShipmentInfo(order.id, shipmentInfo);
    return;
  }
  if (order.return_review_status) return; // ya se resolvió (approved/rejected) — nada que hacer

  if (!Number(order.ml_cost_amount)) return; // no generó deuda, nada que eventualmente revertir

  await queueReturnForReview({
    idempotencyKey: String(claimId),
    sellerId:   order.seller_id,
    webOrderId: order.id,
    mlOrderId,
    amount:     Number(order.ml_cost_amount),
    isPartial:  isPartialRefund,
    shipmentInfo,
  });
}

async function fetchReturnShipmentInfo(token, claimId) {
  const data = await svc.getClaimReturns(token, claimId).catch(err => {
    console.error("[ml-returns] no se pudo obtener el envío de devolución del claim", claimId, err.message);
    return null;
  });
  const shipment = data?.shipments?.[0];
  if (!shipment) return null;
  return { trackingCode: shipment.tracking_number || null, shipmentStatus: shipment.status || null };
}

// Encola una devolución real para revisión manual — NO toca la billetera ni el color del
// pedido todavía (sigue contando como venta confirmada hasta que se resuelva, a propósito: no
// cambió nada de la plata real todavía, Mercado Libre recién le saca la facturación al vendedor
// cuando se resuelve de un lado o del otro, ver resolveReturn). Solo marca return_review_status
// = 'pending' para que "Mis pedidos" lo muestre como devuelto/pendiente sin tocar el color real.
async function queueReturnForReview({ idempotencyKey, sellerId, webOrderId, mlOrderId, amount, isPartial, shipmentInfo }) {
  const claimed = await returnsRepo.claimReturn({
    idempotencyKey, reason: "claim", sellerId, webOrderId, mlOrderId, amount,
    // ml_returns.status es NOT NULL: hasta que se resuelve la revisión queda en 'pending_review'
    // (resolveReturnRow lo reemplaza por el resultado real).
    status: "pending_review", reviewStatus: "pending",
    trackingCode: shipmentInfo?.trackingCode, shipmentStatus: shipmentInfo?.shipmentStatus,
  });
  if (!claimed) return; // ML reintentó el mismo webhook, o ya se había encolado

  await pool.query(`UPDATE web_orders SET return_review_status = 'pending' WHERE id = $1`, [webOrderId]);

  if (isPartial) {
    const sellerEmail = await walletRepo.getSellerEmail(sellerId);
    if (sellerEmail) {
      sendMlPartialRefundNotification(sellerEmail, { mlOrderId, claimId: idempotencyKey }).catch(() => {});
    }
  }
}

// Pedido que Mercado Libre canceló DESPUÉS de que el paquete ya salió de nuestro depósito (se entregó
// y se reembolsó por mediación/Compra Protegida, o el envío no llegó): a diferencia de una cancelación
// previa al despacho, el producto puede no haber vuelto, así que no se acredita solo — pasa por la misma
// revisión física que una devolución. Ver mlWebhookController.handleExistingOrderUpdate.
export async function queueShippedCancellationForReview({ sellerId, webOrderId, mlOrderId, amount }) {
  return queueReturnForReview({
    idempotencyKey: `cancel-shipped-${mlOrderId}`,
    sellerId, webOrderId, mlOrderId, amount,
    isPartial: false, shipmentInfo: null,
  });
}

// Se llama desde AdminPanel (Mercado Libre → Devoluciones) cuando el equipo de Ventaz ya
// revisó el estado físico del producto devuelto. approved=true (llegó en buen estado): se
// acredita el costo al vendedor, igual que una devolución instantánea de antes. approved=false
// (llegó mal, o nunca volvió): NO se acredita nada — el vendedor ya había pagado/debía ese
// costo y se queda así. En los dos casos Mercado Libre ya le sacó la facturación de esa venta
// al vendedor del lado de ellos, así que acá el pedido deja de contar como venta confirmada
// pase lo que pase con la revisión.
export async function resolveReturn(returnId, { approved, amount, trackingCode }) {
  const ret = await returnsRepo.getReturnForResolve(returnId);
  if (!ret) { const e = new Error("Devolución no encontrada"); e.status = 404; throw e; }
  if (ret.review_status !== "pending") { const e = new Error("Esta devolución ya fue resuelta"); e.status = 400; throw e; }

  if (trackingCode !== undefined) await returnsRepo.setTrackingCode(returnId, trackingCode);

  const finalAmount = amount != null ? Number(amount) : Number(ret.amount);
  const wasCharged = ret.ml_charge_status !== "pending";

  if (approved) {
    if (wasCharged) {
      await walletRepo.insertTransaction(ret.seller_id, {
        type: "refund", method: "balance", amount: finalAmount,
        mlOrderId: ret.ml_order_id, description: `Reembolso por devolución de Mercado Libre (pedido ${ret.ml_order_id})`,
      });
    } else {
      await walletRepo.markOrdersChargeStatus([ret.web_order_id], "refunded");
    }
    await returnsRepo.resolveReturnRow(returnId, { reviewStatus: "approved", status: wasCharged ? "refunded_to_seller" : "voided", amount: finalAmount });
    await pool.query(`UPDATE web_orders SET color = 'refunded', return_review_status = 'approved' WHERE id = $1`, [ret.web_order_id]);
  } else {
    await returnsRepo.resolveReturnRow(returnId, { reviewStatus: "rejected", status: "rejected", amount: finalAmount });
    await pool.query(`UPDATE web_orders SET color = 'return_rejected', return_review_status = 'rejected' WHERE id = $1`, [ret.web_order_id]);
  }

  const sellerEmail = await walletRepo.getSellerEmail(ret.seller_id);
  if (sellerEmail) {
    sendMlReturnNotification(sellerEmail, { amount: finalAmount, mlOrderId: ret.ml_order_id, credited: approved && wasCharged }).catch(() => {});
  }
}

// Se llama desde mlWebhookController.processOrder cuando una notificación de orders_v2 de un
// pedido YA EXISTENTE en Ventaz (ya procesado como venta) trae order.status === "cancelled" —
// a diferencia de una devolución (claim), acá nunca se llegó a entregar nada, el pedido
// simplemente no se concretó. idempotencyKey prefijado "cancel-" para no colisionar nunca con
// un claim_id real de ML (son numéricos) en la misma tabla ml_returns.
export async function handleOrderCancelled({ sellerId, webOrderId, mlOrderId, amount, wasCharged, notify = true }) {
  return processReturn({
    idempotencyKey: `cancel-${mlOrderId}`,
    reason: "cancelled",
    sellerId, webOrderId, mlOrderId, amount, wasCharged, notify,
  });
}

// Separado de handleClaimEvent para que se pueda probar (o forzar manualmente desde un script)
// sin depender de la API de claims de ML — ver scripts/simulateMlReturn.mjs. reason: 'claim'
// (devolución resuelta a favor del comprador) o 'cancelled' (el pedido se canceló sin
// concretarse) — mismo mecanismo de reversión de deuda, pero con el texto correcto para cada
// caso (una cancelación NO es una devolución).
// notify=false: no le manda el mail al vendedor — para regularizar pedidos viejos desde un script (ver
// scripts/settleCancelledOrders.mjs) sin avisarle por cancelaciones de hace semanas.
export async function processReturn({ idempotencyKey, reason, sellerId, webOrderId, mlOrderId, amount, wasCharged, notify = true }) {
  const status  = wasCharged ? "refunded_to_seller" : "voided";
  const claimed = await returnsRepo.claimReturn({ idempotencyKey, reason, sellerId, webOrderId, mlOrderId, amount, status });
  if (!claimed) return; // ML reintentó el mismo webhook (o ya se había procesado) — no se duplica

  const txType = reason === "cancelled" ? "cancel_reversal" : "refund";
  const txDescription = reason === "cancelled"
    ? `Reversión por venta cancelada en Mercado Libre (pedido ${mlOrderId})`
    : `Reembolso por devolución de Mercado Libre (pedido ${mlOrderId})`;

  if (wasCharged) {
    // La venta ya se le había cobrado (saldo o tarjeta) — se le devuelve como saldo en vez de
    // una transacción real, a propósito (ver la charla del plan: nos conviene más así, tanto en
    // plata como en simplicidad de conciliación).
    await walletRepo.insertTransaction(sellerId, {
      type: txType, method: "balance", amount: Number(amount),
      mlOrderId, description: txDescription,
    });
  } else {
    // Todavía no se le había cobrado (seguía dentro de la ventana de gracia) — se anula
    // directamente, nunca se va a cobrar.
    await walletRepo.markOrdersChargeStatus([webOrderId], "refunded");
  }

  // color distingue 'refunded' (claim/devolución real) de 'cancelled' (nunca se concretó) —
  // mlStatsRepository.getKpis ya cuenta estos dos por separado (returnRate vs cancelRate, ver
  // Estadísticas), así que conviene mantener esa distinción real en vez de mezclar todo bajo
  // 'refunded'. Los dos quedan igual EXCLUIDOS de "venta confirmada" (CONFIRMED), que es lo que
  // importa para facturación/ganancia.
  const newColor = reason === "cancelled" ? "cancelled" : "refunded";
  await pool.query(`UPDATE web_orders SET color = $2 WHERE id = $1`, [webOrderId, newColor]);

  const sellerEmail = notify ? await walletRepo.getSellerEmail(sellerId) : null;
  if (sellerEmail) {
    if (reason === "cancelled") {
      sendMlCancelledOrderNotification(sellerEmail, { amount, mlOrderId, credited: wasCharged }).catch(() => {});
    } else {
      sendMlReturnNotification(sellerEmail, { amount, mlOrderId, credited: wasCharged }).catch(() => {});
    }
  }
}
