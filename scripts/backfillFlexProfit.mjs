// Completa, para las ventas de Mercado Libre que ya existen, lo que Rentabilidad y "Mis pedidos"
// necesitan por venta (de aquí en más se registra solo al venderse, ver src/ml/mlFlexService.js):
//   1) Envíos Flex: CP y zona del comprador, costo de la entrega con el courier y bonificación de ML.
//   2) Resto de los envíos (Correo): provincia, localidad y CP del comprador.
//   3) Todas las ventas: lo que Mercado Pago descontó del pago — retención de Ingresos Brutos, cuotas
//      (financiación a cargo del vendedor) y cupones que Mercado Libre le cobra de vuelta al vendedor.
// Lee de la API de ML/Mercado Pago (solo lectura) y recién con --apply escribe en la base.
//
//   node scripts/backfillFlexProfit.mjs                       → simulacro de todos los vendedores
//   node scripts/backfillFlexProfit.mjs --seller=a@b.com      → un solo vendedor
//   node scripts/backfillFlexProfit.mjs --since=2026-10-01    → desde esa fecha (por defecto, 400 días)
//   node scripts/backfillFlexProfit.mjs --apply               → guarda (requiere migration_flex_profit.sql y migration_ml_costs.sql ya corridas)
//
// El simulacro no toca ninguna columna nueva, así que se puede correr antes de las migraciones. Con
// --apply solo se procesa lo que todavía no está completo, así que se puede repetir sin problema.
import "dotenv/config";
import pool from "../src/database/db.js";
import { getValidToken } from "../src/ml/mlTokenService.js";
import { getShipment, getOrder } from "../src/ml/mlService.js";
import { getShipmentCosts, deriveFlexFields, saveFlexFields, saveShipmentGeo, getOrderPaymentCosts, saveOrderPaymentCosts } from "../src/ml/mlFlexService.js";

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
const APPLY = !!args.apply;
const since = args.since || new Date(Date.now() - 400 * 86400000).toISOString().slice(0, 10);
const CONCURRENCY = 6;
const ART = "America/Argentina/Buenos_Aires";

const fmt = (n) => Math.round(n).toLocaleString("es-AR");
const sellerFilter = args.seller ? "AND s.email = $2" : "";
const baseParams = args.seller ? [since, args.seller] : [since];

async function inBatches(rows, fn, label) {
  for (let i = 0; i < rows.length; i += CONCURRENCY) {
    await Promise.all(rows.slice(i, i + CONCURRENCY).map(fn));
    if ((i / CONCURRENCY) % 25 === 0) console.log(`  ${label}: ${Math.min(i + CONCURRENCY, rows.length)}/${rows.length}`);
  }
}

try {
  console.log(`${APPLY ? "APLICANDO" : "SIMULACRO"} — ventas de Mercado Libre desde ${since}`);
  const tokens = new Map();
  const tokenFor = async (sellerId) => {
    if (!tokens.has(sellerId)) tokens.set(sellerId, await getValidToken(sellerId).catch(() => null));
    return tokens.get(sellerId);
  };
  const failed = [];

  // ── 1) Envíos Flex ───────────────────────────────────────────────────────────────────────
  const flexPending = APPLY
    ? `AND (wo.ml_receiver_zip IS NULL OR (wo.ml_flex_courier_cost IS NULL AND wo.ml_flex_bonus IS NULL))`
    : "";
  const { rows: flexRows } = await pool.query(
    `SELECT DISTINCT ON (wo.ml_shipment_id) wo.ml_shipment_id AS shipment_id, wo.seller_id, s.email,
            to_char(wo.created_at AT TIME ZONE '${ART}', 'YYYY-MM') AS month
     FROM web_orders wo JOIN sellers s ON s.id = wo.seller_id
     WHERE wo.channel = 'mercadolibre' AND wo.ml_logistic_type = 'self_service' AND wo.ml_shipment_id IS NOT NULL
       AND wo.created_at >= $1 ${sellerFilter} ${flexPending}
     ORDER BY wo.ml_shipment_id, wo.created_at`,
    baseParams
  );
  console.log(`\nEnvíos Flex a revisar: ${flexRows.length}`);
  const flexStats = new Map(), unresolved = new Map();
  await inBatches(flexRows, async r => {
    const token = await tokenFor(r.seller_id);
    if (!token) { failed.push(`envío ${r.shipment_id}: ${r.email} no tiene conexión activa a ML`); return; }
    try {
      const shipment = await getShipment(token, r.shipment_id);
      const costs = shipment.status === "cancelled" ? null : await getShipmentCosts(token, r.shipment_id).catch(() => null);
      const f = await deriveFlexFields({ shipment, costs });
      if (APPLY) await saveFlexFields(r.shipment_id, f);
      const key = `${r.email} ${r.month}`;
      const st = flexStats.get(key) || { envios: 0, bonus: 0, courier: 0, estimados: 0 };
      st.envios++; st.bonus += f.bonus || 0; st.courier += f.courierCost || 0;
      if (f.estimated) {
        st.estimados++;
        const a = shipment.receiver_address || {};
        const k = `${a.state?.name} | ${a.city?.name} | CP ${a.zip_code}`;
        unresolved.set(k, (unresolved.get(k) || 0) + 1);
      }
      flexStats.set(key, st);
    } catch (err) { failed.push(`envío ${r.shipment_id}: ${err.message}`); }
  }, "envíos Flex");

  // ── 2) Provincia/localidad/CP del resto de los envíos (en el simulacro solo se cuentan) ─────
  const { rows: geoRows } = await pool.query(
    `SELECT DISTINCT ON (wo.ml_shipment_id) wo.ml_shipment_id AS shipment_id, wo.seller_id, s.email
     FROM web_orders wo JOIN sellers s ON s.id = wo.seller_id
     WHERE wo.channel = 'mercadolibre' AND wo.ml_logistic_type IS DISTINCT FROM 'self_service' AND wo.ml_shipment_id IS NOT NULL
       AND wo.created_at >= $1 ${sellerFilter} ${APPLY ? "AND (wo.ml_receiver_zip IS NULL OR wo.ml_receiver_province IS NULL OR wo.ml_receiver_city IS NULL)" : ""}
     ORDER BY wo.ml_shipment_id, wo.created_at`,
    baseParams
  );
  console.log(`
Envíos que no son Flex a completar con provincia/localidad/CP: ${geoRows.length}${APPLY ? "" : " (el simulacro no los consulta)"}`);
  if (APPLY) {
    await inBatches(geoRows, async r => {
      const token = await tokenFor(r.seller_id);
      if (!token) { failed.push(`envío ${r.shipment_id}: ${r.email} no tiene conexión activa a ML`); return; }
      try { await saveShipmentGeo(await getShipment(token, r.shipment_id)); }
      catch (err) { failed.push(`envío ${r.shipment_id}: ${err.message}`); }
    }, "envíos Correo");
  }

  // ── 3) Costos de pago de todas las ventas: IIBB, cuotas y cupones ────────────────────────
  const iibbPending = APPLY ? "AND (wo.ml_iibb_amount IS NULL OR wo.ml_financing_cost IS NULL OR wo.ml_coupon_cost IS NULL)" : "";
  const { rows: orderRows } = await pool.query(
    `SELECT wo.id, wo.ml_order_id, wo.seller_id, s.email, to_char(wo.created_at AT TIME ZONE '${ART}', 'YYYY-MM') AS month
     FROM web_orders wo JOIN sellers s ON s.id = wo.seller_id
     WHERE wo.channel = 'mercadolibre' AND wo.ml_order_id IS NOT NULL AND wo.created_at >= $1 ${sellerFilter} ${iibbPending}
     ORDER BY wo.created_at`,
    baseParams
  );
  console.log(`\nVentas a revisar para costos de pago (IIBB, cuotas, cupones): ${orderRows.length}`);
  const iibbStats = new Map(); // costos de pago por vendedor/mes
  await inBatches(orderRows, async r => {
    const token = await tokenFor(r.seller_id);
    if (!token) { failed.push(`venta ${r.ml_order_id}: ${r.email} no tiene conexión activa a ML`); return; }
    try {
      const mlOrder = await getOrder(token, r.ml_order_id);
      const result = await getOrderPaymentCosts(token, mlOrder);
      if (!result) return; // sin pago aprobado legible: no se registra nada
      if (APPLY) await saveOrderPaymentCosts(r.id, result);
      const key = `${r.email} ${r.month}`;
      const st = iibbStats.get(key) || { ventas: 0, conRetencion: 0, iibb: 0, cuotas: 0, cupones: 0 };
      st.ventas++; if (result.iibb > 0) st.conRetencion++; st.iibb += result.iibb; st.cuotas += result.financing; st.cupones += result.coupon;
      iibbStats.set(key, st);
    } catch (err) { failed.push(`venta ${r.ml_order_id}: ${err.message}`); }
  }, "ventas");

  console.log("\nFlex — vendedor / mes → envíos | bonificación ML | costo courier | zona estimada");
  for (const [key, st] of [...flexStats.entries()].sort()) {
    console.log(`  ${key.padEnd(40)} ${String(st.envios).padStart(4)} | $${fmt(st.bonus).padStart(9)} | $${fmt(st.courier).padStart(9)} | ${st.estimados}`);
  }
  console.log("\nCostos de pago — vendedor / mes → ventas | con retención | IIBB retenido | cuotas | cupones a cargo");
  for (const [key, st] of [...iibbStats.entries()].sort()) {
    console.log(`  ${key.padEnd(40)} ${String(st.ventas).padStart(4)} | ${String(st.conRetencion).padStart(4)} | $${fmt(st.iibb).padStart(9)} | $${fmt(st.cuotas).padStart(9)} | $${fmt(st.cupones).padStart(8)}`);
  }
  if (unresolved.size) console.log("\nZona no resuelta (se usó la tarifa estándar):", [...unresolved.entries()]);
  if (failed.length) console.log(`\nFallaron ${failed.length}:`, failed.slice(0, 10));
  if (!APPLY) console.log("\nSimulacro: no se escribió nada. Agregá --apply para guardar.");
} catch (err) {
  console.error("ERROR:", err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
