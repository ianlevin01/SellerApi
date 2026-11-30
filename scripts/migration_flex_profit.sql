-- Ganancia exacta por venta de Mercado Libre: guardar en cada venta lo que hasta ahora no se veía —
-- de dónde es el comprador, lo que cuesta la entrega Flex con el courier, lo que Mercado Libre
-- bonifica por ese envío Flex y la retención de Ingresos Brutos que Mercado Pago descontó del pago.
-- Todas las columnas quedan en NULL hasta que se completan (al venderse, por el webhook, o para lo ya
-- vendido con scripts/backfillFlexProfit.mjs), así que correr esto no cambia nada por sí solo.
-- IMPORTANTE: correrlo ANTES de hacer pull/reiniciar la API (Rentabilidad, Mis pedidos, el panel de
-- ventas de AdminPanel y el webhook ya leen/escriben estas columnas).

ALTER TABLE web_orders
  ADD COLUMN IF NOT EXISTS ml_receiver_zip       TEXT,
  ADD COLUMN IF NOT EXISTS ml_flex_zone          TEXT,
  ADD COLUMN IF NOT EXISTS ml_flex_courier_cost  NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS ml_flex_bonus         NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS ml_payment_id         TEXT,
  ADD COLUMN IF NOT EXISTS ml_iibb_amount        NUMERIC(12,2);
-- ml_receiver_zip: código postal del comprador (receiver_address.zip_code del envío).
-- ml_flex_zone: zona del tarifario del courier (ver src/ml/flexTariff.js); NULL si no se pudo ubicar
--   la localidad (en ese caso el costo se cuenta igual con una tarifa estándar).
-- ml_flex_courier_cost: costo de la entrega Flex con el courier según el tarifario, igual para todos los
--   vendedores. Se registra al momento de la venta. Si ML agrupó varias ventas en un solo envío va solo
--   en la primera (el costo es por envío). NULL en envíos que no son Flex o que se cancelaron.
-- ml_flex_bonus: bonificación que Mercado Libre le acredita al vendedor por ese envío Flex (puede ser 0).
--   Mismo criterio que arriba: una sola vez por envío.
-- ml_payment_id: id del pago de Mercado Pago de la venta (orders[].payments[0].id).
-- ml_iibb_amount: suma de las retenciones de Ingresos Brutos que Mercado Pago descontó de ese pago
--   (charges_details de tipo "tax"); 0 si el pago no tuvo retención, NULL si todavía no se registró.
