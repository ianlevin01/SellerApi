/**
 * simulateMlReturn.mjs — simula que Mercado Libre resolvió una devolución para una venta que
 * ya existe en Ventaz (real o simulada con simulateMlSale.mjs), sin necesitar pegarle a la API
 * de claims de ML (que requeriría un reclamo real en curso).
 *
 * Llama directamente a mlReturnsService.processReturn() — la misma función que corre en
 * producción una vez que ya se identificó la orden y el monto a devolver. Lo único que NO
 * ejercita es mlReturnsService.handleClaimEvent() (ir a buscar e interpretar el claim real
 * contra la API de ML), que solo se puede probar con un reclamo real.
 *
 * Uso:
 *   node scripts/simulateMlReturn.mjs SIM-1234567890123   (ml_order_id de una venta existente)
 */
import "dotenv/config";
import pool from "../src/database/db.js";
import { processReturn } from "../src/ml/mlReturnsService.js";

async function main() {
  const mlOrderId = process.argv[2];
  if (!mlOrderId) {
    console.error("Uso: node scripts/simulateMlReturn.mjs <ml_order_id>");
    process.exit(1);
  }

  const { rows } = await pool.query(
    `SELECT id, seller_id, ml_cost_amount, ml_charge_status
     FROM web_orders WHERE ml_order_id = $1 AND channel = 'mercadolibre'`,
    [mlOrderId]
  );
  const order = rows[0];
  if (!order) { console.error(`No se encontró ningún pedido de ML con ml_order_id=${mlOrderId}`); process.exit(1); }
  if (!order.ml_cost_amount || Number(order.ml_cost_amount) <= 0) {
    console.error("Ese pedido no generó deuda (ml_cost_amount es 0) — no hay nada para devolver.");
    process.exit(1);
  }

  console.log(`Pedido encontrado: ml_cost_amount=$${order.ml_cost_amount}  |  ml_charge_status=${order.ml_charge_status}`);

  await processReturn({
    idempotencyKey: `SIM-CLAIM-${Date.now()}`,
    reason:     "claim",
    sellerId:   order.seller_id,
    webOrderId: order.id,
    mlOrderId,
    amount:     Number(order.ml_cost_amount),
    wasCharged: order.ml_charge_status !== "pending",
  });

  console.log("\n✅ Devolución simulada procesada.");
  console.log("Revisá el saldo del vendedor en SellerSystem → Mercado Libre → Cobro (debería verse el reembolso en el historial).");

  await pool.end();
}

main().catch(err => { console.error("Error:", err); process.exit(1); });
