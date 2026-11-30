// Completa la comisión de Mercado Libre (web_order_items.ml_sale_fee) de las ventas que quedaron sin ella.
//
// El webhook guarda la comisión una sola vez, al procesar la venta. Si Mercado Libre todavía no la había calculado
// en ese momento, el ítem queda en NULL para siempre y Rentabilidad cuenta esa venta como si no pagara comisión.
// Acá se vuelve a pedir cada pedido a Mercado Libre y se guarda el sale_fee que devuelve (por unidad, igual que
// el webhook) — nunca se estima nada.
//
// Para no arruinar otras ventas, un ítem se completa SOLO si:
//   - hoy no tiene comisión (nunca se pisa una ya guardada),
//   - Mercado Libre dice que el pedido está pagado (los cancelados/sin pagar no pagan comisión),
//   - es el único ítem del pedido con esa publicación y la publicación no es un combo (el combo reparte la
//     comisión entre sus productos de otra forma),
//   - la cantidad y el precio de Mercado Libre coinciden con los guardados, y
//   - la comisión es razonable (mayor a 0 y menos del 50% del precio).
// Lo que no cumple se deja como está y se lista con el motivo.
//
//   node scripts/fillMissingSaleFees.mjs            → simulacro: muestra qué completaría, no escribe nada
//   node scripts/fillMissingSaleFees.mjs --apply    → guarda una foto de lo que toca y lo aplica en una transacción
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pool from "../src/database/db.js";
import { getOrder } from "../src/ml/mlService.js";
import { getValidToken } from "../src/ml/mlTokenService.js";

const APPLY = process.argv.includes("--apply");
const fmt = (n) => Math.round(n).toLocaleString("es-AR");
const MAX_FEE_PCT = 0.5;

try {
  const { rows: items } = await pool.query(
    `SELECT woi.id AS item_id, woi.ml_item_id, woi.quantity, woi.unit_price::float AS unit_price,
            wo.id AS web_order_id, wo.numero, wo.ml_order_id, wo.seller_id, s.email,
            to_char(wo.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires', 'YYYY-MM') AS month,
            (SELECT COUNT(*) FROM web_order_items x WHERE x.web_order_id = wo.id AND x.ml_item_id = woi.ml_item_id)::int AS same_item_rows,
            COALESCE((SELECT l.ml_combo_id IS NOT NULL FROM ml_listings l WHERE l.ml_item_id = woi.ml_item_id LIMIT 1), false) AS is_combo
     FROM web_order_items woi
     JOIN web_orders wo ON wo.id = woi.web_order_id
     JOIN sellers s ON s.id = wo.seller_id
     WHERE wo.channel = 'mercadolibre' AND wo.ml_order_id IS NOT NULL
       AND woi.ml_item_id IS NOT NULL AND woi.ml_sale_fee IS NULL
     ORDER BY wo.created_at`
  );
  console.log(`Ítems de Mercado Libre sin comisión guardada: ${items.length} (en ${new Set(items.map(i => i.web_order_id)).size} pedidos)`);

  // Un pedido de Mercado Libre por consulta, de a pocos a la vez; el token se pide una vez por vendedor.
  const tokens = new Map();
  const tokenFor = async (sellerId) => {
    if (!tokens.has(sellerId)) tokens.set(sellerId, getValidToken(sellerId).catch(() => null));
    return tokens.get(sellerId);
  };
  const byOrder = new Map();
  for (const it of items) {
    if (!byOrder.has(it.web_order_id)) byOrder.set(it.web_order_id, []);
    byOrder.get(it.web_order_id).push(it);
  }

  const fill = [];   // { ...item, fee }
  const skip = [];   // { ...item, reason }
  const decide = async ([, orderItems]) => {
    const first = orderItems[0];
    const token = await tokenFor(first.seller_id);
    if (!token) { orderItems.forEach(it => skip.push({ ...it, reason: "no hay token de Mercado Libre del vendedor" })); return; }
    const mlOrder = await getOrder(token, first.ml_order_id).catch(() => null);
    if (!mlOrder || String(mlOrder.id) !== String(first.ml_order_id)) { orderItems.forEach(it => skip.push({ ...it, reason: "no se pudo leer el pedido en Mercado Libre" })); return; }
    for (const it of orderItems) {
      if (mlOrder.status !== "paid") { skip.push({ ...it, reason: `pedido en Mercado Libre: ${mlOrder.status}` }); continue; }
      if (it.is_combo) { skip.push({ ...it, reason: "publicación combo" }); continue; }
      if (it.same_item_rows !== 1) { skip.push({ ...it, reason: "varios ítems del pedido con la misma publicación" }); continue; }
      const matches = (mlOrder.order_items || []).filter(oi => String(oi.item?.id) === String(it.ml_item_id));
      if (matches.length !== 1) { skip.push({ ...it, reason: `Mercado Libre trae ${matches.length} ítems de esa publicación` }); continue; }
      const oi = matches[0];
      if (Number(oi.quantity) !== Number(it.quantity) || Math.abs(Number(oi.unit_price) - it.unit_price) >= 1) {
        skip.push({ ...it, reason: "cantidad o precio distinto al guardado" }); continue;
      }
      const fee = Number(oi.sale_fee);
      if (!Number.isFinite(fee) || fee <= 0) { skip.push({ ...it, reason: "Mercado Libre no devuelve comisión" }); continue; }
      if (fee >= it.unit_price * MAX_FEE_PCT) { skip.push({ ...it, reason: `comisión sospechosa (${(100 * fee / it.unit_price).toFixed(1)}%)` }); continue; }
      fill.push({ ...it, fee });
    }
  };
  const entries = [...byOrder.entries()];
  for (let i = 0; i < entries.length; i += 5) await Promise.all(entries.slice(i, i + 5).map(decide));

  const total = (arr) => arr.reduce((a, it) => a + it.fee * it.quantity, 0);
  console.log(`\n${APPLY ? "APLICANDO" : "SIMULACRO"}`);
  console.log(`A completar: ${fill.length} ítems, comisión total $${fmt(total(fill))}`);
  const byGroup = new Map();
  for (const it of fill) {
    const key = `${it.email} ${it.month}`;
    const g = byGroup.get(key) || { n: 0, venta: 0, fee: 0 };
    g.n++; g.venta += it.unit_price * it.quantity; g.fee += it.fee * it.quantity;
    byGroup.set(key, g);
  }
  for (const [key, g] of [...byGroup.entries()].sort()) {
    console.log(`  ${key.padEnd(36)} ${String(g.n).padStart(3)} ítems | venta $${fmt(g.venta).padStart(10)} | comisión $${fmt(g.fee).padStart(9)} (${(100 * g.fee / g.venta).toFixed(1)}%)`);
  }
  console.log(`Se dejan sin tocar: ${skip.length}`);
  const reasons = new Map();
  for (const s of skip) reasons.set(s.reason, (reasons.get(s.reason) || 0) + 1);
  for (const [reason, n] of reasons) console.log(`  ${n} × ${reason}`);
  for (const s of skip.slice(0, 15)) console.log(`    #${s.numero} (${s.email} ${s.month}) ${s.ml_item_id}: ${s.reason}`);

  if (APPLY && fill.length > 0) {
    const snapPath = path.join(os.tmpdir(), `fillMissingSaleFees_before_${Date.now()}.json`);
    fs.writeFileSync(snapPath, JSON.stringify(fill.map(it => ({ item_id: it.item_id, ml_sale_fee_antes: null, ml_sale_fee_nuevo: it.fee })), null, 1));
    console.log(`\nfoto de lo que se va a tocar (para deshacerlo: ml_sale_fee = NULL en esos item_id): ${snapPath}`);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let written = 0, alreadyFilled = 0;
      for (const it of fill) {
        const r = await client.query(`UPDATE web_order_items SET ml_sale_fee = $1 WHERE id = $2 AND ml_sale_fee IS NULL`, [it.fee, it.item_id]);
        if (r.rowCount === 1) written++; else alreadyFilled++;
      }
      await client.query("COMMIT");
      console.log(`listo: ${written} ítems completados${alreadyFilled ? `, ${alreadyFilled} ya estaban completos (no se tocaron)` : ""}.`);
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
