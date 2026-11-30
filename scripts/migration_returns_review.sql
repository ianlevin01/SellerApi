-- Devoluciones de Mercado Libre: antes de esto, una devolución real (claim resuelto como
-- reembolso) revertía la deuda del vendedor al instante. Ahora pasa por revisión manual del
-- equipo de Ventaz (confirmar que el producto efectivamente volvió en buen estado) antes de
-- acreditar nada. Las cancelaciones (pedido nunca llegó a enviarse) NO cambian — siguen
-- procesándose al instante, como hasta ahora.

ALTER TABLE ml_returns
  ADD COLUMN review_status TEXT NOT NULL DEFAULT 'approved',
  ADD COLUMN tracking_code TEXT,
  ADD COLUMN shipment_status TEXT,
  ADD COLUMN reviewed_at TIMESTAMPTZ;
-- review_status: 'pending' (devolución real, esperando que el equipo confirme el estado físico
-- del producto) | 'approved' (confirmado en buen estado, ya se acreditó) | 'rejected' (llegó mal
-- o nunca llegó, no se acredita nada). Las filas de cancelación (reason='cancelled') quedan en
-- 'approved' desde que se crean (nunca pasan por revisión), por eso el default.
-- shipment_status: el status real del envío de devolución que da ML (pending/ready_to_ship/
-- shipped/delivered, confirmado con developers de ML 19/10) — se refresca cada vez que llega
-- una notificación nueva del claim, para saber si ya conviene ir a revisar el producto o todavía
-- no llegó.

ALTER TABLE web_orders
  ADD COLUMN return_review_status TEXT;
-- NULL = sin ninguna devolución en curso. 'pending' = hay una devolución real esperando revisión
-- — el pedido se sigue mostrando y contando normal (color no cambia) hasta que se resuelva.
-- 'approved'/'rejected' = ya se resolvió (en ese momento sí cambia color a 'refunded' o
-- 'return_rejected' y deja de contar como venta confirmada).
