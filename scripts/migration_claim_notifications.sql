-- Un aviso por reclamo de Mercado Libre. Antes, cada notificación del topic post_purchase (un reclamo genera una por
-- cada mensaje, cambio de estado o novedad de la devolución) mandaba un mail al vendedor. Ahora el mail se manda
-- solo la primera vez que se ve un reclamo nuevo; esta tabla recuerda cuáles ya se avisaron.
-- Si la tabla no existe el código no manda ningún mail de reclamos (no rompe nada).

CREATE TABLE IF NOT EXISTS ml_claim_notifications (
  claim_id          TEXT PRIMARY KEY,
  seller_id         UUID NOT NULL REFERENCES sellers(id) ON DELETE CASCADE,
  ml_order_id       TEXT,
  first_notified_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
