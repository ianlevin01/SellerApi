-- Ganancia exacta por venta de Mercado Libre, parte 2: guardar en cada venta las cuotas y los cupones a
-- cargo del vendedor — lo que Mercado Pago descontó del pago además de la comisión, el envío y el
-- Ingresos Brutos (que ya se guardan). Las columnas quedan en NULL hasta que se completan (al venderse
-- / al entregarse el envío por el webhook, o para lo ya vendido con scripts/backfillFlexProfit.mjs), así
-- que correr esto no cambia nada por sí solo. IMPORTANTE: correrlo ANTES de hacer pull/reiniciar la API
-- (Rentabilidad, Mis pedidos y el webhook ya leen/escriben estas columnas).

ALTER TABLE web_orders
  ADD COLUMN IF NOT EXISTS ml_financing_cost  NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS ml_coupon_cost     NUMERIC(12,2);
-- ml_financing_cost: costo de las cuotas a cargo del vendedor (charges_details "financing_add_on_fee" del
--   pago). El interés que paga el comprador ("financing_fee") no cuenta. 0 si la venta no tuvo cuotas con costo.
-- ml_coupon_cost: cupones que Mercado Libre le cobra de vuelta al vendedor ("coupon_fee"). Si el cupón lo
--   financió Mercado Libre no cuenta. 0 si no hubo cupón a cargo del vendedor.
-- NULL en ambas = todavía no se registró.
