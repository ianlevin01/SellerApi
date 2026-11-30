// Economía real de cada venta de Mercado Libre que la API de ventas no trae directamente, para que
// la ganancia (Mis pedidos y Rentabilidad) sea exacta. Se registra AL MOMENTO DE LA VENTA, igual
// que el costo del producto y la comisión (ver mlWebhookController.processOrder):
//   - Ingresos Brutos (ml_iibb_amount): lo que Mercado Pago retuvo del pago de esa venta
//     (charges_details de tipo "tax"). Depende de la provincia del comprador y no es una tasa fija:
//     puede ser 0, 0,025% o varios %, por eso se lee de cada pago.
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

// Retención de Ingresos Brutos de una venta: suma de las líneas de impuesto (charges_details type "tax",
// p. ej. "tax_withholding-santa_fe" o "tax_withholding_collector-iibb_tucuman") de sus pagos
// aprobados en Mercado Pago. Se pide con el mismo token de ML de la cuenta. null si no se pudo leer
// el pago (no confirmar un 0 a ciegas); 0 si el pago existe y no tuvo retención.
export async function getOrderIibb(token, mlOrder) {
  const payments = (mlOrder?.payments || []).filter(p => p?.id && p.status === "approved");
  if (payments.length === 0) return null;
  let total = 0;
  for (const p of payments) {
    const mp = await authGet(`${MP_API}/v1/payments/${p.id}`, token).catch(() => null);
    if (!mp) return null;
    total += (mp.charges_details || [])
      .filter(c => c.type === "tax")
      .reduce((sum, c) => sum + Number(c.amounts?.original || 0), 0);
  }
  return { paymentId: String(payments[0].id), iibb: round2(total) };
}

export async function saveOrderIibb(orderId, result) {
  if (!result) return;
  await pool.query(
    `UPDATE web_orders SET ml_payment_id = COALESCE(ml_payment_id, $1), ml_iibb_amount = $2 WHERE id = $3`,
    [result.paymentId, result.iibb, orderId]
  );
}

// Venta nueva (processOrder): registra la retención de IIBB y, si el envío es Flex, zona, costo del
// courier y bonificación. Cualquier falla se loguea y se sigue: nunca debe impedir registrar la venta.
export async function recordSaleEconomics({ orderId, token, mlOrder, shipment }) {
  try { await saveOrderIibb(orderId, await getOrderIibb(token, mlOrder)); }
  catch (err) { console.error(`[ml-flex] no se pudo registrar el IIBB del pedido ${mlOrder?.id}:`, err.message); }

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
// vuelve a leer la retención de IIBB de cada venta del envío por si Mercado Pago la fijó después.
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
    await saveOrderIibb(o.id, await getOrderIibb(token, mlOrder).catch(() => null));
  }
}
