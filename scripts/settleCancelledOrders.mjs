// Regulariza las ventas de Mercado Libre de un mes que Mercado Libre canceló o reembolsó y que en Ventaz siguen como
// "pagadas" (el webhook de cancelaciones/devoluciones, ver mlWebhookController.handleExistingOrderUpdate, solo actúa
// sobre cancelaciones nuevas). Aplica EXACTAMENTE las mismas reglas que el webhook, sin mandar mails al vendedor:
//   - cancelada y el paquete nunca salió del depósito → se marca 'cancelled' y se le devuelve el costo como saldo
//     (o se anula el cobro si todavía no se había cobrado);
//   - el paquete ya había salido (entregado y reembolsado, o no llegó) → queda en revisión física en AdminPanel
//     (Mercado Libre → Devoluciones); el pedido sigue contando hasta que se apruebe o rechace;
//   - sin costo cargado → solo se marca 'cancelled'.
// "Cancelada" es lo que dice Mercado Libre hoy: el pedido en estado cancelled, o todos sus pagos reembolsados.
// Los reembolsos parciales y los pedidos en mediación no se tocan.
//
//   node scripts/settleCancelledOrders.mjs --month=2026-11 [--seller=a@b.com]           → simulacro
//   node scripts/settleCancelledOrders.mjs --month=2026-11 [--seller=a@b.com] --apply   → aplica
//
// Todo corre dentro de UNA transacción: el simulacro la revierte al final (muestra el resultado exacto sin guardar
// nada) y con --apply la confirma, guardando antes una foto del estado previo de cada pedido.
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pool from "../src/database/db.js";
import { getValidToken } from "../src/ml/mlTokenService.js";
import { getOrder } from "../src/ml/mlService.js";
import { handleOrderCancelled, queueShippedCancellationForReview } from "../src/ml/mlReturnsService.js";

const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
const APPLY = !!args.apply;
const MONTH = args.month;
if (!/^\d{4}-\d{2}$/.test(MONTH || "")) { console.error("Falta --month=AAAA-MM"); process.exit(1); }
const ART = "America/Argentina/Buenos_Aires";
const fmt = (n) => Math.round(n).toLocaleString("es-AR");

const { rows: orders } = await pool.query(
  `SELECT wo.id, wo.numero, wo.ml_order_id, wo.seller_id, s.email, wo.color, wo.ml_charge_status, wo.return_review_status,
          wo.ml_dispatched_at, wo.total::float AS total, COALESCE(wo.ml_cost_amount, 0)::float AS cost
   FROM web_orders wo JOIN sellers s ON s.id = wo.seller_id
   WHERE wo.channel = 'mercadolibre' AND wo.color = 'paid' AND wo.ml_order_id IS NOT NULL
     AND to_char(wo.created_at AT TIME ZONE '${ART}', 'YYYY-MM') = $1 ${args.seller ? "AND s.email = $2" : ""}
   ORDER BY wo.created_at`,
  args.seller ? [MONTH, args.seller] : [MONTH]
);
console.log(`${APPLY ? "APLICANDO" : "SIMULACRO"} — ventas de Mercado Libre de ${MONTH} que figuran como pagadas: ${orders.length}`);

// 1) Qué dice Mercado Libre de cada una (solo lectura, antes de abrir la transacción).
const tokens = new Map();
const tokenFor = (sellerId) => { if (!tokens.has(sellerId)) tokens.set(sellerId, getValidToken(sellerId).catch(() => null)); return tokens.get(sellerId); };
const cancelled = [], unreadable = [];
for (let i = 0; i < orders.length; i += 6) {
  await Promise.all(orders.slice(i, i + 6).map(async o => {
    const token = await tokenFor(o.seller_id);
    const ml = token ? await getOrder(token, o.ml_order_id).catch(() => null) : null;
    if (!ml || String(ml.id) !== String(o.ml_order_id)) { unreadable.push(o); return; }
    const pay = ml.payments || [];
    if (ml.status === "cancelled" || (pay.length > 0 && pay.every(p => p.status === "refunded"))) cancelled.push(o);
  }));
}
cancelled.sort((a, b) => a.numero - b.numero);
console.log(`Canceladas o reembolsadas según Mercado Libre: ${cancelled.length} | pedidos que no se pudieron leer: ${unreadable.length}`);

// 2) Se aplican las reglas del webhook, todo dentro de una transacción.
const client = await pool.connect();
const realQuery = pool.query.bind(pool);
const acts = { credit: [], voided: [], zero: [], review: [], skipped: [] };
let committed = false;
try {
  await client.query("BEGIN");
  pool.query = (...a) => client.query(...a); // los repositorios usan pool.query: así van todos por la misma transacción
  for (const o of cancelled) {
    if (o.return_review_status) { acts.skipped.push({ o, why: `ya tiene una revisión (${o.return_review_status})` }); continue; }
    if (!o.cost) {
      await client.query(`UPDATE web_orders SET color = 'cancelled' WHERE id = $1`, [o.id]);
      acts.zero.push(o); continue;
    }
    if (o.ml_dispatched_at) {
      await queueShippedCancellationForReview({ sellerId: o.seller_id, webOrderId: o.id, mlOrderId: String(o.ml_order_id), amount: o.cost });
      acts.review.push(o); continue;
    }
    const wasCharged = o.ml_charge_status !== "pending";
    await handleOrderCancelled({ sellerId: o.seller_id, webOrderId: o.id, mlOrderId: String(o.ml_order_id), amount: o.cost, wasCharged, notify: false });
    (wasCharged ? acts.credit : acts.voided).push(o);
  }

  const sum = (arr, k) => arr.reduce((a, o) => a + o[k], 0);
  console.log("\nResultado:");
  console.log(`  Devuelve el costo como saldo y marca cancelada:  ${acts.credit.length} ventas | saldo +$${fmt(sum(acts.credit, "cost"))} | venta $${fmt(sum(acts.credit, "total"))}`);
  console.log(`  Anula el cobro (todavía no cobradas) y cancela:  ${acts.voided.length} ventas | $${fmt(sum(acts.voided, "cost"))}`);
  console.log(`  Sin costo cargado, solo se marca cancelada:      ${acts.zero.length} ventas | venta $${fmt(sum(acts.zero, "total"))}`);
  console.log(`  A revisión física en AdminPanel (ya habían salido): ${acts.review.length} ventas | costo $${fmt(sum(acts.review, "cost"))} | venta $${fmt(sum(acts.review, "total"))}`);
  console.log(`  Se dejan como están:                              ${acts.skipped.length}`, acts.skipped.map(s => `#${s.o.numero}: ${s.why}`));
  const bySeller = new Map();
  for (const [k, arr] of Object.entries(acts)) if (k !== "skipped") for (const o of arr) { const x = bySeller.get(o.email) || { credit: 0, ventas: 0 }; x.ventas++; if (k === "credit") x.credit += o.cost; bySeller.set(o.email, x); }
  for (const [email, x] of bySeller) console.log(`  ${email}: ${x.ventas} ventas | saldo a favor +$${fmt(x.credit)}`);
  for (const k of ["credit", "voided", "zero", "review"]) console.log(`  ${k}: ${acts[k].map(o => "#" + o.numero).join(" ")}`);

  if (APPLY) {
    const snap = path.join(os.tmpdir(), `settleCancelledOrders_${MONTH}_before_${Date.now()}.json`);
    fs.writeFileSync(snap, JSON.stringify(Object.fromEntries(Object.entries(acts).map(([k, arr]) => [k, arr.map(x => x.o || x).map(o => ({ id: o.id, numero: o.numero, ml_order_id: o.ml_order_id, color: o.color, ml_charge_status: o.ml_charge_status, return_review_status: o.return_review_status, cost: o.cost }))])), null, 1));
    console.log(`\nfoto del estado previo (para deshacer): ${snap}`);
    await client.query("COMMIT"); committed = true;
    console.log("listo: aplicado en una sola transacción.");
  } else {
    await client.query("ROLLBACK");
    console.log("\nSimulacro: se revirtió todo, no se guardó nada. Agregá --apply para aplicar.");
  }
} catch (err) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("ERROR (se revirtió todo):", err.message);
  process.exitCode = 1;
} finally {
  pool.query = realQuery;
  client.release();
  await pool.end();
}
