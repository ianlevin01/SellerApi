import pool from "../database/db.js";

// idempotency_key es UNIQUE — el INSERT con ON CONFLICT DO NOTHING es el mecanismo de
// idempotencia: si ML reintenta el mismo webhook (pasa seguido), la segunda vez no vuelve a
// insertar y devuelve null, así el servicio sabe que ya se procesó y no debe acreditar el saldo
// de nuevo. reason distingue el origen real de la reversión ('claim' = reclamo/devolución del
// comprador, 'cancelled' = el pedido se canceló sin llegar a entregarse) — son conceptualmente
// distintos aunque la mecánica de reversión de deuda sea la misma, así que se guardan
// diferenciados acá en vez de asumir que todo es una "devolución".
//
// reviewStatus default 'approved' — una cancelación se resuelve sola, nunca pasa por revisión;
// una devolución real ('claim') se inserta con reviewStatus='pending' explícito desde
// mlReturnsService.queueReturnForReview, y status (el settlement) queda en 'pending_review'
// hasta que se resuelve de verdad.
export async function claimReturn({ idempotencyKey, reason, sellerId, webOrderId, mlOrderId, amount, status, reviewStatus = "approved", trackingCode, shipmentStatus }) {
  const { rows } = await pool.query(
    `INSERT INTO ml_returns (idempotency_key, reason, seller_id, web_order_id, ml_order_id, amount, status, review_status, tracking_code, shipment_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [idempotencyKey, reason, sellerId, webOrderId, mlOrderId, amount, status, reviewStatus, trackingCode || null, shipmentStatus || null]
  );
  return rows[0] || null;
}

// Un aviso por reclamo: el INSERT con ON CONFLICT es la idempotencia — devuelve la fila solo la primera vez
// que se ve ese claim_id, así el servicio sabe que le toca mandar el mail (ver mlReturnsService.notifyNewClaim).
export async function claimNotification({ claimId, sellerId, mlOrderId }) {
  const { rows } = await pool.query(
    `INSERT INTO ml_claim_notifications (claim_id, seller_id, ml_order_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (claim_id) DO NOTHING
     RETURNING claim_id`,
    [claimId, sellerId, mlOrderId]
  );
  return rows[0] || null;
}

// Refresca tracking/estado del envío de devolución de una revisión YA encolada — se llama de
// nuevo cada vez que ML vuelve a notificar el mismo claim (ej. el envío pasó de "shipped" a
// "delivered"), sin tocar nada de la plata ni el review_status.
export async function updateShipmentInfo(webOrderId, { trackingCode, shipmentStatus }) {
  await pool.query(
    `UPDATE ml_returns SET tracking_code = COALESCE($2, tracking_code), shipment_status = $3
     WHERE web_order_id = $1 AND review_status = 'pending'`,
    [webOrderId, trackingCode || null, shipmentStatus || null]
  );
}

// Devoluciones reales esperando que el equipo de Ventaz confirme el estado físico del producto
// — para la pantalla de AdminPanel. Se trae el pedido/vendedor/producto para que el admin tenga
// contexto sin tener que ir a buscarlo aparte.
export async function getPendingReturns() {
  const { rows } = await pool.query(
    `SELECT r.id, r.ml_order_id, r.amount, r.tracking_code, r.shipment_status, r.created_at,
            wo.numero, wo.total,
            s.name AS seller_name, s.email AS seller_email,
            COALESCE(
              (SELECT string_agg(DISTINCT p.name, ', ')
               FROM web_order_items woi JOIN products p ON p.id = woi.product_id
               WHERE woi.web_order_id = r.web_order_id),
              '(sin producto asignado)'
            ) AS product_names
     FROM ml_returns r
     JOIN web_orders wo ON wo.id = r.web_order_id
     JOIN sellers s ON s.id = r.seller_id
     WHERE r.reason = 'claim' AND r.review_status = 'pending'
     ORDER BY (r.shipment_status = 'delivered') DESC, r.created_at ASC`
  );
  return rows;
}

export async function getReturnForResolve(returnId) {
  const { rows } = await pool.query(
    `SELECT r.*, wo.ml_charge_status
     FROM ml_returns r JOIN web_orders wo ON wo.id = r.web_order_id
     WHERE r.id = $1`,
    [returnId]
  );
  return rows[0] || null;
}

export async function setTrackingCode(returnId, trackingCode) {
  await pool.query(`UPDATE ml_returns SET tracking_code = $2 WHERE id = $1`, [returnId, trackingCode]);
}

export async function resolveReturnRow(returnId, { reviewStatus, status, amount }) {
  await pool.query(
    `UPDATE ml_returns SET review_status = $2, status = $3, amount = $4, reviewed_at = now() WHERE id = $1`,
    [returnId, reviewStatus, status, amount]
  );
}
