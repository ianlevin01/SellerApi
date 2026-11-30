// Corrige el costo de producto de las ventas ya hechas de publicaciones PACK (ver src/ml/mlPacks.js: ej. la
// lámpara x2, donde cada venta lleva 2 unidades pero se costeaba 1) y asigna el producto a las ventas de esas
// publicaciones (y de las otras publicaciones del mismo producto) que quedaron sin producto confirmado.
//
//   A) Ventas sin producto confirmado (sin producto o con una sugerencia por título): se asigna el producto de la
//      publicación con el costo del PACK ENTERO y se suma ese costo al pedido — mismo criterio que el botón
//      "Asignar producto" del AdminPanel para una venta no confirmada.
//   B) Ventas que ya tenían el producto (resuelto solo al venderse) pero con el costo de UNA unidad: el costo
//      del pedido se multiplica por las unidades del pack y queda guardado por pack en web_order_items.unit_cost.
//      Eso además hace el script repetible: solo toca ítems con unit_cost vacío.
//
//   node scripts/fixPackCosts.mjs            → simulacro: cuenta y suma, no escribe nada
//   node scripts/fixPackCosts.mjs --apply    → aplica (antes guarda una foto de lo que va a tocar para poder deshacerlo)
//
// Efecto en la plata: lo que se suma a pedidos todavía "pendientes" de cobro se descuenta en el próximo corte
// diario; lo que se suma a pedidos ya "cobrados" cuenta como costo en Rentabilidad pero no se vuelve a cobrar.
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pool from "../src/database/db.js";
import { getCotizacion } from "../src/payouts/payoutsRepository.js";
import { getSellerPlatformPct, shownCostWithOverride } from "../src/utils/pricing.js";
import { PACK_UNITS, packUnits } from "../src/ml/mlPacks.js";

const APPLY = process.argv.includes("--apply");
const fmt = (n) => Math.round(n).toLocaleString("es-AR");
const round2 = (n) => Math.round(n * 100) / 100;

try {
  const cotizacion = await getCotizacion();
  const platformPct = getSellerPlatformPct(0);

  // Publicaciones pack → su vendedor y su producto; y todas las publicaciones del mismo vendedor y producto.
  const { rows: packListings } = await pool.query(
    `SELECT l.ml_item_id, l.seller_id, l.product_id FROM ml_listings l WHERE l.ml_item_id = ANY($1) AND l.product_id IS NOT NULL`,
    [Object.keys(PACK_UNITS)]
  );
  if (packListings.length === 0) { console.log("No hay publicaciones pack vinculadas a un producto: nada que hacer."); process.exit(0); }

  const plan = [];   // { kind, item, order, newUnitCost, delta, ... }
  for (const { seller_id: sellerId, product_id: productId } of packListings) {
    const { rows: [seller] } = await pool.query(`SELECT email, plan_id, ml_cost_markup_pct FROM sellers WHERE id = $1`, [sellerId]);
    const { rows: [product] } = await pool.query(`SELECT id, code, name, costo_usd FROM products WHERE id = $1`, [productId]);
    const lampUnit = shownCostWithOverride(product.costo_usd, cotizacion, platformPct, seller.plan_id,
      seller.ml_cost_markup_pct != null ? Number(seller.ml_cost_markup_pct) : null);
    const { rows: sameProduct } = await pool.query(`SELECT ml_item_id FROM ml_listings WHERE seller_id = $1 AND product_id = $2`, [sellerId, productId]);
    const itemIds = sameProduct.map(r => r.ml_item_id);

    const { rows: items } = await pool.query(
      `SELECT woi.id AS item_id, woi.web_order_id, woi.ml_item_id, woi.quantity, woi.product_id, woi.name, woi.unit_cost::float AS unit_cost,
              woi.ml_match_method, wo.numero, wo.ml_charge_status, wo.ml_cost_amount::float AS order_cost,
              (SELECT COUNT(*) FROM web_order_items x WHERE x.web_order_id = wo.id)::int AS items_in_order
       FROM web_order_items woi JOIN web_orders wo ON wo.id = woi.web_order_id
       WHERE wo.seller_id = $1 AND wo.channel = 'mercadolibre' AND woi.ml_item_id = ANY($2) ORDER BY wo.created_at`,
      [sellerId, itemIds]
    );
    for (const it of items) {
      const units = packUnits(it.ml_item_id);
      const unconfirmed = it.product_id == null || it.ml_match_method === "family_name";
      if (unconfirmed && it.unit_cost == null) {
        const newUnit = round2(lampUnit * units);
        plan.push({ kind: "A", sellerEmail: seller.email, productId, productName: product.name, newUnit, delta: newUnit * it.quantity, ...it });
      } else if (!unconfirmed && it.unit_cost == null && units > 1 && PACK_UNITS[it.ml_item_id]) {
        if (it.items_in_order !== 1 || !(it.order_cost > 0)) { plan.push({ kind: "skip", reason: it.items_in_order !== 1 ? "pedido con más de un ítem" : "pedido sin costo cargado", ...it }); continue; }
        const newUnit = round2((it.order_cost / it.quantity) * units);
        plan.push({ kind: "B", sellerEmail: seller.email, productId, newUnit, delta: newUnit * it.quantity - it.order_cost, ...it });
      }
    }
    console.log(`${seller.email}: producto ${product.code} — ${product.name} | costo de 1 unidad hoy $${fmt(lampUnit)} | publicaciones del producto: ${itemIds.join(", ")}`);
  }

  const A = plan.filter(p => p.kind === "A"), B = plan.filter(p => p.kind === "B"), S = plan.filter(p => p.kind === "skip");
  const sum = (arr, st) => arr.filter(p => !st || p.ml_charge_status === st).reduce((a, p) => a + p.delta, 0);
  console.log(`\n${APPLY ? "APLICANDO" : "SIMULACRO"}`);
  console.log(`A) ventas sin producto confirmado a asignar: ${A.length} (suma $${fmt(sum(A))}: pendientes de cobro $${fmt(sum(A, "pending"))}, ya cobradas $${fmt(sum(A, "charged"))})`);
  console.log(`B) ventas con producto pero costo de 1 sola unidad a corregir: ${B.length} (suma $${fmt(sum(B))}: pendientes $${fmt(sum(B, "pending"))}, ya cobradas $${fmt(sum(B, "charged"))})`);
  if (S.length) console.log(`   omitidas: ${S.length}`, S.slice(0, 5).map(p => `#${p.numero} (${p.reason})`));

  if (APPLY && plan.some(p => p.kind !== "skip")) {
    const snapPath = path.join(os.tmpdir(), `fixPackCosts_before_${Date.now()}.json`);
    fs.writeFileSync(snapPath, JSON.stringify(plan.filter(p => p.kind !== "skip").map(p => ({ item_id: p.item_id, web_order_id: p.web_order_id, product_id: p.product_id, name: p.name, unit_cost: p.unit_cost, ml_match_method: p.ml_match_method, order_cost: p.order_cost })), null, 1));
    console.log(`foto de lo que se va a tocar guardada en: ${snapPath}`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const p of plan.filter(x => x.kind !== "skip")) {
        if (p.kind === "A") {
          await client.query(`UPDATE web_order_items SET product_id = $1, name = $2, unit_cost = $3, ml_match_method = 'manual' WHERE id = $4`, [p.productId, p.productName, p.newUnit, p.item_id]);
        } else {
          await client.query(`UPDATE web_order_items SET unit_cost = $1 WHERE id = $2`, [p.newUnit, p.item_id]);
        }
        await client.query(`UPDATE web_orders SET ml_cost_amount = ml_cost_amount + $1 WHERE id = $2`, [p.delta, p.web_order_id]);
      }
      await client.query("COMMIT");
      console.log("listo: todo aplicado en una sola transacción.");
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  } else if (!APPLY) {
    console.log("\nSimulacro: no se escribió nada. Agregá --apply para aplicar.");
  }
} catch (err) {
  console.error("ERROR:", err.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
