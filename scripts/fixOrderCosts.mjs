// Costos de producto de las ventas de Mercado Libre "congelados" al momento de la venta.
//
// El costo que se cobra y cuenta en Rentabilidad (web_orders.ml_cost_amount) siempre se guarda al vender, con la
// cotización y el costo de ESE día. Pero hay dos casos donde el detalle de cada pedido no lo respeta:
//   freeze  — las ventas que se resolvieron solas al venderse no guardan el costo en el ítem (unit_cost vacío), así
//             que "Mis pedidos" lo recalcula con el costo y la cotización de HOY y se va corriendo del real. Acá se
//             guarda en el ítem el costo que ya se cobró (ml_cost_amount / cantidad), solo en pedidos de un ítem.
//   assign  — vincula una publicación a un producto y asigna sus ventas sin producto confirmado, pero costeando
//             cada venta con la cotización del día en que se hizo (la cotización actual no es la de esa fecha).
//   reprice — recalcula con la cotización del día de la venta las ventas ya asignadas a mano de ciertas
//             publicaciones (asignadas antes con la cotización de ese momento).
//
// La cotización de cada día se deduce de las ventas que ya tienen el costo guardado (price_config solo guarda la
// actual): costo guardado / (costo_usd × unidades × factor del vendedor), mediana por día.
//
//   node scripts/fixOrderCosts.mjs freeze                                   → simulacro
//   node scripts/fixOrderCosts.mjs assign MLA123:CODE MLA456:CODE2 [--apply]
//   node scripts/fixOrderCosts.mjs reprice MLA123 MLA456 [--apply]
//   node scripts/fixOrderCosts.mjs freeze --apply
//
// Todo simulacro por defecto; con --apply guarda antes una foto de lo que toca (para deshacerlo) y aplica en una
// transacción. Lo que se suma a pedidos pendientes de cobro se descuenta en el próximo corte diario.
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pool from "../src/database/db.js";
import { linkListingToProduct } from "../src/ml/mlListingService.js";
import { getSellerPlatformPct, getPlanCostFactor, shownCostWithOverride } from "../src/utils/pricing.js";
import { packUnits } from "../src/ml/mlPacks.js";

const [cmd, ...rest] = process.argv.slice(2);
const APPLY = rest.includes("--apply");
const args = rest.filter(a => !a.startsWith("--"));
const ART = "America/Argentina/Buenos_Aires";
const fmt = (n) => Math.round(n).toLocaleString("es-AR");
const round2 = (n) => Math.round(n * 100) / 100;

// Factor del costo del vendedor: (1+override%) si tiene override, si no 1.15 × (1+30%) × factor del plan.
const sellerFactor = (s) => s.ml_cost_markup_pct != null ? 1 + Number(s.ml_cost_markup_pct) / 100 : 1.15 * 1.30 * getPlanCostFactor(s.plan_id);

// { 'YYYY-MM-DD' → cotización } deducida de las ventas del vendedor con un solo ítem y el costo ya guardado
async function impliedRates(seller) {
  const { rows } = await pool.query(
    `SELECT to_char(wo.created_at AT TIME ZONE '${ART}', 'YYYY-MM-DD') AS dia, wo.ml_cost_amount::float AS costo, woi.quantity, p.costo_usd::float AS costo_usd, woi.ml_item_id
     FROM web_orders wo JOIN web_order_items woi ON woi.web_order_id = wo.id JOIN products p ON p.id = woi.product_id
     WHERE wo.seller_id = $1 AND wo.channel = 'mercadolibre' AND wo.ml_cost_amount > 0 AND p.costo_usd > 0
       AND COALESCE(woi.seller_stock_used, 0) = 0 AND woi.ml_match_method IS NULL AND woi.unit_cost IS NULL
       AND (SELECT COUNT(*) FROM web_order_items x WHERE x.web_order_id = wo.id) = 1`,
    [seller.id]
  );
  const f = sellerFactor(seller), byDay = {};
  for (const r of rows) {
    const units = packUnits(r.ml_item_id) * r.quantity;
    (byDay[r.dia] ||= []).push(r.costo / (r.costo_usd * units * f));
  }
  const median = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  return Object.fromEntries(Object.entries(byDay).map(([d, a]) => [d, Math.round(median(a))]));
}
function rateOnDay(rates, day) { // carry-forward; si es anterior a todo, la más cercana posterior
  const days = Object.keys(rates).sort();
  let pick = null;
  for (const d of days) { if (d <= day) pick = d; else break; }
  return rates[pick ?? days[0]];
}
const unitCostOnDay = (product, seller, rates, day, units) =>
  round2(shownCostWithOverride(product.costo_usd, rateOnDay(rates, day), getSellerPlatformPct(0), seller.plan_id,
    seller.ml_cost_markup_pct != null ? Number(seller.ml_cost_markup_pct) : null) * units);

async function applyPlan(plan, label) {
  if (!APPLY) return console.log(`\nSimulacro (${label}): no se escribió nada. Agregá --apply para aplicar.`);
  if (plan.length === 0) return;
  const snap = path.join(os.tmpdir(), `fixOrderCosts_${label}_before_${Date.now()}.json`);
  fs.writeFileSync(snap, JSON.stringify(plan.map(p => ({ item_id: p.item_id, web_order_id: p.web_order_id, product_id: p.product_id, name: p.name, unit_cost: p.unit_cost, ml_match_method: p.ml_match_method, order_cost: p.order_cost })), null, 1));
  console.log(`foto de lo que se va a tocar: ${snap}`);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const p of plan) {
      if (p.setProduct) await client.query(`UPDATE web_order_items SET product_id = $1, name = $2, unit_cost = $3, ml_match_method = 'manual' WHERE id = $4`, [p.setProduct.id, p.setProduct.name, p.newUnit, p.item_id]);
      else await client.query(`UPDATE web_order_items SET unit_cost = $1 WHERE id = $2`, [p.newUnit, p.item_id]);
      if (p.delta) await client.query(`UPDATE web_orders SET ml_cost_amount = ml_cost_amount + $1 WHERE id = $2`, [p.delta, p.web_order_id]);
    }
    await client.query("COMMIT");
    console.log(`listo: ${plan.length} ítems aplicados en una sola transacción.`);
  } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
}

const ITEM_SQL = `SELECT woi.id AS item_id, woi.web_order_id, woi.ml_item_id, woi.quantity, woi.product_id, woi.name, woi.unit_cost::float AS unit_cost,
       woi.ml_match_method, wo.numero, wo.ml_charge_status, wo.ml_cost_amount::float AS order_cost, wo.seller_id, wo.ml_shipment_status AS envio,
       to_char(wo.created_at AT TIME ZONE '${ART}', 'YYYY-MM-DD') AS dia,
       (SELECT COUNT(*) FROM web_order_items x WHERE x.web_order_id = wo.id)::int AS items_in_order
     FROM web_order_items woi JOIN web_orders wo ON wo.id = woi.web_order_id`;

try {
  if (cmd === "freeze") {
    const { rows } = await pool.query(`${ITEM_SQL} WHERE wo.channel = 'mercadolibre' AND woi.product_id IS NOT NULL AND woi.ml_match_method IS NULL AND woi.unit_cost IS NULL ORDER BY wo.created_at`);
    const ok = rows.filter(r => r.items_in_order === 1 && r.order_cost > 0);
    const skipped = rows.length - ok.length;
    const plan = ok.map(r => ({ ...r, newUnit: round2(r.order_cost / r.quantity), delta: 0 }));
    console.log(`${APPLY ? "APLICANDO" : "SIMULACRO"} freeze — ventas de ML resueltas solas sin costo en el ítem: ${rows.length} | se congelan: ${plan.length} | se dejan como están: ${skipped} (pedidos con varios ítems o sin costo cargado)`);
    console.log(`costo congelado: $${fmt(plan.reduce((a, p) => a + p.newUnit * p.quantity, 0))} (el mismo que ya se cobró y cuenta en Rentabilidad; no se suma nada a ningún pedido)`);
    await applyPlan(plan, "freeze");
  } else if (cmd === "assign" || cmd === "reprice") {
    const pairs = cmd === "assign" ? args.map(a => a.split(":")) : args.map(a => [a, null]);
    const plan = [];
    for (const [mlItemId, code] of pairs) {
      const { rows: [anyRow] } = await pool.query(`SELECT wo.seller_id FROM web_order_items woi JOIN web_orders wo ON wo.id = woi.web_order_id WHERE woi.ml_item_id = $1 LIMIT 1`, [mlItemId]);
      if (!anyRow) { console.log(`${mlItemId}: no tiene ventas, se omite`); continue; }
      const { rows: [seller] } = await pool.query(`SELECT id, email, plan_id, ml_cost_markup_pct FROM sellers WHERE id = $1`, [anyRow.seller_id]);
      const rates = await impliedRates(seller);
      let product, productId;
      if (cmd === "assign") {
        ({ rows: [product] } = await pool.query(`SELECT id, code, name, costo_usd::float FROM products WHERE code = $1`, [code]));
        if (!product) { console.log(`${mlItemId}: no existe el producto ${code}, se omite`); continue; }
        productId = product.id;
        if (APPLY) { // la publicación queda vinculada: las ventas nuevas ya entran con el producto (mismo camino que "Vincular" del panel del vendedor)
          try { await linkListingToProduct(seller.id, mlItemId, product.id); console.log(`${mlItemId}: vinculada a ${code}`); }
          catch (e) { console.log(`${mlItemId}: no se pudo vincular la publicación (${e.message}); se asignan igual las ventas`); }
        }
      }
      const { rows: items } = await pool.query(`${ITEM_SQL} WHERE wo.channel = 'mercadolibre' AND woi.ml_item_id = $1 ORDER BY wo.created_at`, [mlItemId]);
      for (const it of items) {
        const units = packUnits(it.ml_item_id);
        if (cmd === "assign") {
          if (!(it.product_id == null || it.ml_match_method === "family_name") || it.unit_cost != null) continue;
          const newUnit = unitCostOnDay(product, seller, rates, it.dia, units);
          plan.push({ ...it, label: `${mlItemId}→${code}`, setProduct: { id: product.id, name: product.name }, newUnit, delta: newUnit * it.quantity - (it.unit_cost || 0) * it.quantity, rate: rateOnDay(rates, it.dia) });
        } else {
          if (it.ml_match_method !== "manual" || it.unit_cost == null || !it.product_id) continue;
          const { rows: [prod] } = await pool.query(`SELECT id, costo_usd::float FROM products WHERE id = $1`, [it.product_id]);
          const newUnit = unitCostOnDay(prod, seller, rates, it.dia, units);
          if (Math.abs(newUnit - it.unit_cost) < 0.5) continue;
          plan.push({ ...it, label: mlItemId, newUnit, delta: (newUnit - it.unit_cost) * it.quantity, rate: rateOnDay(rates, it.dia) });
        }
      }
      console.log(`${mlItemId}: cotizaciones deducidas de ${seller.email}: ${[...new Set(Object.values(rates))].join(", ")} (por día: ${Object.keys(rates).length} días con datos)`);
    }
    const by = {};
    for (const p of plan) { const b = (by[p.label] ||= { n: 0, delta: 0, pend: 0, canc: 0 }); b.n++; b.delta += p.delta; if (p.ml_charge_status === "pending") b.pend += p.delta; if (p.envio === "cancelled") b.canc++; }
    console.log(`\n${APPLY ? "APLICANDO" : "SIMULACRO"} ${cmd} — ${plan.length} ventas`);
    for (const [k, b] of Object.entries(by)) console.log(`  ${k}: ${b.n} ventas | costo a sumar $${fmt(b.delta)} (de eso, en pedidos pendientes de cobro $${fmt(b.pend)})${b.canc ? ` | ${b.canc} con envío cancelado` : ""}`);
    console.log(`  TOTAL: $${fmt(plan.reduce((a, p) => a + p.delta, 0))} | en pendientes de cobro: $${fmt(plan.filter(p => p.ml_charge_status === "pending").reduce((a, p) => a + p.delta, 0))}`);
    await applyPlan(plan, cmd);
  } else {
    console.log("uso: node scripts/fixOrderCosts.mjs freeze|assign|reprice [argumentos] [--apply]");
  }
} catch (err) {
  console.error("ERROR:", err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
