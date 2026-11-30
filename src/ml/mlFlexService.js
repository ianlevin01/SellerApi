// Economía real de cada venta de Mercado Libre que la API de ventas no trae directamente, para que
// la ganancia (Mis pedidos y Rentabilidad) sea exacta. Se registra AL MOMENTO DE LA VENTA, igual
// que el costo del producto y la comisión (ver mlWebhookController.processOrder):
//   - Lo que Mercado Pago descontó del pago de esa venta además de la comisión y el envío (charges_details):
//       ml_iibb_amount: retención de Ingresos Brutos (líneas "tax"). Depende de la provincia del
//         comprador y no es una tasa fija: puede ser 0, 0,025% o varios %, por eso se lee de cada pago.
//       ml_financing_cost: cuotas — el cargo de financiación a cargo del vendedor ("financing_add_on_fee").
//         El "financing_fee" que paga el comprador (interés de las cuotas) NO es un costo del vendedor.
//       ml_coupon_cost: cupones que Mercado Libre le cobra de vuelta al vendedor ("coupon_fee"). Si el
//         cupón lo financia Mercado Libre ("coupon_code", de ML al comprador) no es un costo.
//   - Solo envíos Flex (self_service):
//       ml_flex_courier_cost: costo de la entrega con el courier, según el tarifario por zona
//         (flexTariff.js) — igual para todos los vendedores.
//       ml_flex_bonus: bonificación que Mercado Libre le acredita al vendedor por ese envío.
//       ml_receiver_zip / ml_flex_zone: CP del comprador y zona del tarifario.
// Lo ya vendido antes de esto se completa con scripts/backfillFlexProfit.mjs.
import pool from "../database/db.js";
import { resolveFlexZone } from "./flexTariff.js";

const ML_API = "https://api.mercadolibre.com";
const MP_API = "https://api.mercadopago.com";

const round2 = (n) => Math.round(Number(n) * 100) / 100;

async function authGet(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) {
    const e = new Error(`GET ${url.replace(/^https:\/\/[^/]+/, "")} → HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

export const getShipmentCosts = (token, shipmentId) => authGet(`${ML_API}/shipments/${shipmentId}/costs`, token);

// Bonificación que ML le paga al vendedor por un envío Flex. Sale de GET /shipments/{id}/costs y se
// validó contra el libro mayor de Mercado Pago de una cuenta real (créditos "bonificaciones_flex_fc",
// que llegan ~8 días después de la entrega):
//   - el vendedor tiene costo de envío (venta con envío gratis, senders[0].cost > 0): la bonificación es
//     senders[0].save — coincidió exacto en cantidad y monto con el libro mayor.
//   - sin costo para el vendedor y con descuento "loyal" para el comprador (ML se hace cargo del envío por
//     su programa de lealtad): la bonificación es el gross_amount completo del envío.
//   - sin costo y sin descuento al comprador (pagó él el envío): no hay bonificación.
// Devuelve null si ML no trae los costos (no confirmar nada a ciegas).
export function computeFlexBonus(costs) {
  const sender = costs?.senders?.[0];
  if (!sender) return null;
  if (Number(sender.cost) > 0) return round2(sender.save || 0);
  const loyal = (costs.receiver?.discounts || []).some(d => d.type === "loyal");
  return loyal ? round2(costs.gross_amount || 0) : 0;
}

// Todo lo que se sabe de un envío Flex a partir del shipment y sus costos. Un envío cancelado no
// cuesta ni bonifica nada. Salvo la consulta a Georef de resolveFlexZone, es una función pura.
export async function deriveFlexFields({ shipment, costs, lookup = true }) {
  const addr = shipment?.receiver_address || {};
  const zip = addr.zip_code ? String(addr.zip_code) : null;
  const { zone, price, partido, estimated } = await resolveFlexZone(
    { state: addr.state?.name, city: addr.city?.name, zip }, { lookup },
  );
  const cancelled = shipment?.status === "cancelled";
  return {
    zip, zone, partido, estimated,
    province: addr.state?.name || null, city: addr.city?.name || null,
    courierCost: cancelled ? null : round2(price),
    bonus:       cancelled || !costs ? null : computeFlexBonus(costs),
  };
}

// Guarda en las ventas de este envío lo que ya se sabe. Nunca pisa un dato ya guardado (COALESCE).
// ML agrupa a veces varias ventas en UN solo envío: el costo del courier y la bonificación son por
// envío, no por venta, así que van solo en la primera venta del grupo — si se repartieran en todas se
// contarían varias veces.
export async function saveFlexFields(shipmentId, fields) {
  await pool.query(
    `UPDATE web_orders
     SET ml_receiver_zip = COALESCE(ml_receiver_zip, $1), ml_flex_zone = COALESCE(ml_flex_zone, $2),
         ml_receiver_province = COALESCE(ml_receiver_province, $4), ml_receiver_city = COALESCE(ml_receiver_city, $5)
     WHERE ml_shipment_id = $3 AND channel = 'mercadolibre'`,
    [fields.zip, fields.zone, String(shipmentId), fields.province, fields.city]
  );
  if (fields.bonus == null && fields.courierCost == null) return;
  await pool.query(
    `UPDATE web_orders
     SET ml_flex_bonus = COALESCE(ml_flex_bonus, $1), ml_flex_courier_cost = COALESCE(ml_flex_courier_cost, $2)
     WHERE id = (SELECT id FROM web_orders WHERE ml_shipment_id = $3 AND channel = 'mercadolibre' ORDER BY created_at, id LIMIT 1)`,
    [fields.bonus, fields.courierCost, String(shipmentId)]
  );
}

// Provincia, localidad y CP del comprador de cualquier envío (Correo o Flex) — así toda venta dice de dónde es.
export async function saveShipmentGeo(shipment) {
  const a = shipment?.receiver_address || {};
  await pool.query(
    `UPDATE web_orders
     SET ml_receiver_zip = COALESCE(ml_receiver_zip, $1), ml_receiver_province = COALESCE(ml_receiver_province, $2),
         ml_receiver_city = COALESCE(ml_receiver_city, $3)
     WHERE ml_shipment_id = $4 AND channel = 'mercadolibre'`,
    [a.zip_code ? String(a.zip_code) : null, a.state?.name || null, a.city?.name || null, String(shipment.id)]
  );
}

// Clasifica las líneas de cargo (charges_details) de un pago de Mercado Pago. Lo que es del vendedor se
// reconoce por quién paga (accounts.from === "collector"), no solo por el nombre:
//   - tax: retención de Ingresos Brutos.
//   - fee "financing*" pagado por el vendedor: costo de las cuotas. (El "financing_fee" va de payer a mp: lo
//     paga el comprador.)
//   - coupon pagado por el vendedor ("coupon_fee"): costo del cupón. (El "coupon_code" va de ml al payer:
//     lo pone Mercado Libre, no cuesta nada.)
// Las comisiones (meli_percentage_fee, flat_fee) y el envío (shipping) ya se registran por otro lado.
export function classifyPaymentCharges(chargesDetails) {
  const out = { iibb: 0, financing: 0, coupon: 0 };
  for (const c of chargesDetails || []) {
    const amount = Number(c.amounts?.original || 0);
    const sellerPays = c.accounts?.from === "collector";
    if (c.type === "tax") out.iibb += amount;
    else if (c.type === "fee" && String(c.name || "").startsWith("financing") && sellerPays) out.financing += amount;
    else if (c.type === "coupon" && sellerPays) out.coupon += amount;
  }
  return out;
}

// Costos de pago de una venta (IIBB, cuotas, cupones a cargo del vendedor), sumando sus pagos aprobados en
// Mercado Pago. Se pide con el mismo token de ML de la cuenta. null si no se pudo leer algún pago (no
// confirmar un 0 a ciegas); 0 en un concepto si el pago existe y no tuvo ese cargo.
export async function getOrderPaymentCosts(token, mlOrder) {
  const payments = (mlOrder?.payments || []).filter(p => p?.id && p.status === "approved");
  if (payments.length === 0) return null;
  const total = { iibb: 0, financing: 0, coupon: 0 };
  for (const p of payments) {
    const mp = await authGet(`${MP_API}/v1/payments/${p.id}`, token).catch(() => null);
    if (!mp) return null;
    const c = classifyPaymentCharges(mp.charges_details);
    total.iibb += c.iibb; total.financing += c.financing; total.coupon += c.coupon;
  }
  return { paymentId: String(payments[0].id), iibb: round2(total.iibb), financing: round2(total.financing), coupon: round2(total.coupon) };
}

export async function saveOrderPaymentCosts(orderId, result) {
  if (!result) return;
  await pool.query(
    `UPDATE web_orders
     SET ml_payment_id = COALESCE(ml_payment_id, $1), ml_iibb_amount = $2, ml_financing_cost = $3, ml_coupon_cost = $4
     WHERE id = $5`,
    [result.paymentId, result.iibb, result.financing, result.coupon, orderId]
  );
}

// Venta nueva (processOrder): registra los costos de pago (IIBB, cuotas, cupones) y, si el envío es Flex,
// zona, costo del courier y bonificación. Cualquier falla se loguea y se sigue: nunca debe impedir
// registrar la venta.
export async function recordSaleEconomics({ orderId, token, mlOrder, shipment }) {
  try { await saveOrderPaymentCosts(orderId, await getOrderPaymentCosts(token, mlOrder)); }
  catch (err) { console.error(`[ml-flex] no se pudo registrar los costos de pago del pedido ${mlOrder?.id}:`, err.message); }

  try {
    if (shipment?.logistic_type !== "self_service") { if (shipment?.id) await saveShipmentGeo(shipment); return; }
    const costs = await getShipmentCosts(token, shipment.id).catch(() => null);
    await saveFlexFields(shipment.id, await deriveFlexFields({ shipment, costs }));
  } catch (err) {
    console.error(`[ml-flex] no se pudo registrar el envío ${shipment?.id}:`, err.message);
  }
}

// Webhook de envíos: completa lo que la venta no pudo registrar (por ejemplo ventas anteriores a esta
// función, o costos que ML todavía no tenía calculados al venderse) y, con el envío ya entregado,
// vuelve a leer los costos de pago (IIBB, cuotas, cupones) de cada venta del envío por si Mercado Pago
// los fijó después de la venta.
export async function recordShipmentUpdate(token, shipment) {
  if (shipment?.logistic_type === "self_service") {
    const costs = await getShipmentCosts(token, shipment.id).catch(() => null);
    await saveFlexFields(shipment.id, await deriveFlexFields({ shipment, costs }));
  } else if (shipment?.id) {
    await saveShipmentGeo(shipment);
  }
  if (shipment?.status !== "delivered") return;
  const { rows } = await pool.query(
    `SELECT id, ml_order_id FROM web_orders WHERE ml_shipment_id = $1 AND channel = 'mercadolibre'`, [String(shipment.id)]
  );
  for (const o of rows) {
    const mlOrder = await authGet(`${ML_API}/orders/${o.ml_order_id}`, token).catch(() => null);
    await saveOrderPaymentCosts(o.id, await getOrderPaymentCosts(token, mlOrder).catch(() => null));
  }
}
