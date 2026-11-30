import pool from "../database/db.js";
import * as repo from "./mlRepository.js";
import * as svc from "./mlService.js";
import { getValidToken } from "./mlTokenService.js";
import * as listingSvc from "./mlListingService.js";
import { recordSaleEconomics, recordShipmentUpdate } from "./mlFlexService.js";
import { packUnits } from "./mlPacks.js";
import { getCotizacion } from "../payouts/payoutsRepository.js";
import { getSellerPlatformPct, shownCostWithOverride } from "../utils/pricing.js";
import { getSellerPlan } from "../utils/sellerPlan.js";
import { sendMlSaleNotification, sendMlQuestionNotification, sendMlQuestionNeedsHumanNotification, sendMlClaimNotification } from "../email/buyerEmails.js";
import { tryUseSellerStock, markItemSellerStock } from "../purchase/purchaseRepository.js";
import { handleOrderCancelled, handleClaimEvent, queueShippedCancellationForReview } from "./mlReturnsService.js";
import * as questionsRepo from "./mlQuestionsRepository.js";
import { answerBuyerQuestion } from "../products/productAiService.js";

const APP_ID = process.env.ML_CLIENT_ID;

// "Color: Rosa" a partir de variation_attributes — ML lo manda tanto para variantes clásicas
// (variation_id real) como para publicaciones "familia" (una por color, ver resolveUnmatchedItem
// más abajo), así que sirve para marcar la venta como variante en los dos casos.
function formatVariantLabel(variationAttributes) {
  if (!variationAttributes?.length) return null;
  return variationAttributes.map(a => `${a.name}: ${a.value_name}`).join(", ");
}

// Cuando ml_item_id no está en ml_listings, la publicación NUNCA se hizo desde Ventaz (puede
// ser una publicación hecha directo en ML por el vendedor, para un producto que también
// tengamos en catálogo — confirmado con el pedido #237, "Monopatín", nunca publicado por
// Ventaz). Acá solo se intenta SUGERIR de qué producto podría tratarse, comparando el título
// real que tenía alguna publicación registrada del vendedor contra el family_name/título de la
// nueva — nunca adivina por el nombre interno del producto en Ventaz (puede no tener nada que
// ver con el título de ML). Es solo una sugerencia para que un admin la revise y confirme a
// mano — nunca asigna ni genera deuda sola (ver processOrder más abajo).
async function resolveUnmatchedItem(token, sellerId, mlItemId) {
  const mlItem = await svc.getItem(token, mlItemId).catch(() => null);
  if (!mlItem) return { mlItem: null, productId: null, matchMethod: null };

  const { rows: candidates } = await pool.query(
    `SELECT ml_item_id, product_id FROM ml_listings
     WHERE seller_id = $1 AND ml_combo_id IS NULL AND ml_item_id != $2
     ORDER BY updated_at DESC LIMIT 150`,
    [sellerId, mlItemId]
  );

  const matches = new Set();
  for (const c of candidates) {
    const candItem = await svc.getItem(token, c.ml_item_id).catch(() => null);
    if (!candItem) continue;
    const sameFamily = mlItem.family_id && candItem.family_id === mlItem.family_id;
    const titleMatchesFamilyName = mlItem.family_name && candItem.title === mlItem.family_name;
    if (sameFamily || titleMatchesFamilyName) matches.add(c.product_id);
  }

  if (matches.size === 1) {
    return { mlItem, productId: [...matches][0], matchMethod: "family_name" };
  }
  return { mlItem, productId: null, matchMethod: null };
}

// POST /seller/ml/webhook — ML no firma las notificaciones (a diferencia de MP), son un
// ping liviano; la seguridad real está en que hay que ir a buscar el recurso con un
// access_token válido, así que alcanza con validar que sea nuestra aplicación.
export async function handleWebhook(req, res) {
  res.status(200).json({ ok: true }); // responder rápido, ML reintenta si tarda

  const { topic, resource, user_id, application_id } = req.body || {};
  if (String(application_id) !== String(APP_ID)) {
    console.warn("[ml-webhook] application_id no coincide, ignorado");
    return;
  }

  const conn = await repo.getConnectionByMlUserId(user_id).catch(() => null);
  if (!conn) {
    console.warn(`[ml-webhook] no se encontró seller para ml_user_id=${user_id}`);
    return;
  }

  try {
    switch (topic) {
      case "orders_v2":  await handleOrder(conn, resource);   break;
      case "items":      await handleItem(conn, resource);    break;
      case "questions":  await handleQuestion(conn, resource); break;
      case "claims":        await handleClaim(conn, resource); break;
      case "post_purchase": await handleClaim(conn, resource); break;
      case "shipments":  await handleShipmentUpdate(conn, resource); break;
      case "public_offers": /* ofertas relámpago — TODO fase 2 */ break;
      default: break;
    }
  } catch (err) {
    console.error(`[ml-webhook] error procesando topic=${topic}:`, err.message);
  }
}

async function handleOrder(conn, resourcePath) {
  const orderId = resourcePath.split("/").pop();
  const token = await getValidToken(conn.seller_id);
  if (!token) return;

  const order = await svc.getOrder(token, orderId);
  if (!order?.id) return;
  await processOrder(conn, order);
}

// ML manda notificaciones del topic "orders_v2" ante CUALQUIER cambio del pedido (creado,
// pagado, enviado, entregado, cancelado...), no solo cuando se genera la venta — así que la
// primera vez que Ventaz ve un ml_order_id puede no ser porque se acaba de vender, sino porque
// el pedido tuvo cualquier otro evento (típicamente un cambio de estado de envío) y ML volvió a
// notificar. Si eso pasa con un pedido que Ventaz nunca había visto Y que además es viejo (se
// vendió mucho antes de esta notificación — caso real: cuenta recién conectada con historial
// previo de ventas en Mercado Libre, ver seller jmgrgurevic@gmail.com), no es "la venta en sí" y
// no debe generar ningún registro — solo se registra acá una venta que Ventaz ve nacer de verdad.
// 24hs es un margen amplio para cualquier demora real de entrega del webhook (que en la práctica
// es de segundos) sin dejar pasar pedidos que en realidad son viejos.
const ORDER_FRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

// Todo lo que pasa una vez que ya tenemos el `order` de ML (venga de svc.getOrder en el webhook
// real, o de un pedido sintético armado a mano para probar el flujo sin una venta real — ver
// scripts/simulateMlSale.mjs). Separado de handleOrder() para que el script de prueba pueda
// ejercitar exactamente esta misma lógica sin necesitar golpear la API de ML.
export async function processOrder(conn, order) {
  const { rows: existing } = await pool.query(
    `SELECT 1 FROM web_orders WHERE ml_order_id = $1`,
    [String(order.id)]
  );
  if (!existing[0]) {
    const ageMs = Date.now() - new Date(order.date_created).getTime();
    if (!Number.isFinite(ageMs) || ageMs > ORDER_FRESH_WINDOW_MS) {
      console.warn(`[ml-webhook] pedido ${order.id} no registrado y no es reciente (date_created=${order.date_created}) — se ignora, no es la notificación de la venta`);
      return;
    }
  }

  // "Reclamamos" el pedido con un INSERT atómico ANTES de tocar nada más (reservas de stock,
  // cálculo de costo, mail) — ML puede mandar la notificación de una misma venta más de una vez
  // casi al mismo tiempo (reintento, o dos eventos del mismo pedido), y un SELECT-y-después-
  // INSERT no es atómico: dos notificaciones casi simultáneas pueden pasar el SELECT antes de
  // que ninguna haya insertado todavía, duplicando la deuda (y, peor, descontando la reserva de
  // stock del vendedor dos veces). El UNIQUE en ml_order_id + ON CONFLICT hace que solo una de
  // las dos gane la carrera; la otra corta acá mismo sin efectos secundarios.
  const { rows: claimed } = await pool.query(
    `INSERT INTO web_orders
       (numero, seller_id, channel, order_type, ml_order_id, ml_charge_status, color, total)
     VALUES (
       (SELECT COALESCE(MAX(numero), 0) + 1 FROM web_orders WHERE seller_id = $1),
       $1, 'mercadolibre', 'stock_reserve', $2, 'pending', 'paid', 0)
     ON CONFLICT (ml_order_id) DO NOTHING
     RETURNING id`,
    [conn.seller_id, String(order.id)]
  );
  if (!claimed[0]) {
    // Pedido ya procesado antes — ACÁ es donde llegan todas las notificaciones posteriores de
    // orders_v2 del mismo pedido (cambios de envío, entregas, y también cancelaciones). A
    // propósito se ignora todo excepto una transición real a cancelado: aceptar cualquier otra
    // notificación acá arriesgaba exactamente los problemas que esta guarda evitaba antes
    // (notificaciones de más, re-procesar una venta, etc.) — ver handleExistingOrderUpdate.
    await handleExistingOrderUpdate(order);
    return;
  }
  const webOrderId = claimed[0].id;

  // Necesario acá (no solo en handleOrder) para resolver ítems sin match y para consultar el
  // shipment más abajo — se re-pide en vez de recibirlo como parámetro porque processOrder()
  // también se llama directo desde scripts/simulateMlSale.mjs con un pedido armado a mano.
  const token = await getValidToken(conn.seller_id);

  const cotizacion = await getCotizacion();
  // Mercado Libre siempre cobra al tier base (30%), sin importar cuánto vendió el vendedor —
  // el tramo por ventas acumuladas es un descuento exclusivo de ecommerce (tienda propia), ver
  // mismo criterio en storeService.getGananciaContext. Lo único que puede variar por vendedor
  // acá es el factor de plan y el override puntual de costo (ml_cost_markup_pct).
  const platformPct = getSellerPlatformPct(0);
  const { plan_id: planId, ml_cost_markup_pct: markupPct } = await getSellerPlan(conn.seller_id);

  let costTotal = 0;
  const items = [];
  for (const item of order.order_items || []) {
    const variantLabel = formatVariantLabel(item.item.variation_attributes);
    const { rows: listingRows } = await pool.query(
      `SELECT product_id, ml_combo_id, permalink FROM ml_listings WHERE ml_item_id = $1`,
      [item.item.id]
    );
    let listing = listingRows[0];
    let permalink = listing?.permalink || null;
    let matchMethod = null;

    if (!listing) {
      // No está en ml_listings — esta publicación NUNCA se hizo desde Ventaz (el vendedor la
      // creó directo en Mercado Libre, para un producto que puede que también tengamos en
      // catálogo). A propósito NUNCA genera deuda ni se guarda como propia acá, aunque se
      // pueda sugerir un producto comparando el título — solo sirve para que un admin la
      // identifique, la mire (link a la publicación) y, si corresponde, la confirme a mano
      // desde AdminPanel. Recién ahí (ver adminService.assignMlOrderItemProduct) se genera la
      // deuda y se recuerda la publicación para el futuro — nunca de forma automática.
      const resolved = await resolveUnmatchedItem(token, conn.seller_id, item.item.id).catch(() => ({ mlItem: null, productId: null, matchMethod: null }));
      let suggestedName = resolved.mlItem?.title || item.item.title;
      if (resolved.productId) {
        const { rows: pRows } = await pool.query(`SELECT name FROM products WHERE id = $1`, [resolved.productId]);
        if (pRows[0]) suggestedName = pRows[0].name;
      }
      items.push({
        productId: resolved.productId, name: suggestedName,
        quantity: item.quantity, unitPrice: item.unit_price, sellerStockUsed: 0,
        mlItemId: item.item.id, variantLabel, permalink: resolved.mlItem?.permalink || null,
        matchMethod: resolved.productId ? "family_name" : null,
        mlSaleFee: item.sale_fee,
      });
      continue;
    }

    if (listing.ml_combo_id) {
      // Un combo vendido se reparte en varias filas de web_order_items (una por producto que
      // lo compone) — necesario para que el stock/costo se compute por producto, igual que
      // si se hubieran vendido sueltos. El precio unitario del combo se reparte proporcional
      // al costo de cada producto, solo para que el detalle del pedido tenga sentido.
      const { rows: comboProducts } = await pool.query(
        `SELECT cp.product_id, cp.quantity, p.name, p.costo_usd
         FROM ml_combo_products cp JOIN products p ON p.id = cp.product_id
         WHERE cp.ml_combo_id = $1`,
        [listing.ml_combo_id]
      );
      const comboUnitCost = comboProducts.reduce((sum, cp) => sum + shownCostWithOverride(cp.costo_usd, cotizacion, platformPct, planId, markupPct) * cp.quantity, 0);
      for (const cp of comboProducts) {
        const qty = cp.quantity * item.quantity;
        const productUnitCost = shownCostWithOverride(cp.costo_usd, cotizacion, platformPct, planId, markupPct);
        // Las unidades que salen de stock reservado por el vendedor (ya pagado antes, ver
        // sellerCheckoutService.reserveStockCheckout) no generan deuda de nuevo — mismo
        // criterio que ya usa purchaseService para ventas de la tienda propia.
        const reserveUsed = await tryUseSellerStock(conn.seller_id, cp.product_id, qty);
        const chargeableQty = qty - reserveUsed;
        costTotal += productUnitCost * chargeableQty;
        const share = comboUnitCost > 0 ? (productUnitCost * cp.quantity) / comboUnitCost : 0;
        const unitPrice = qty > 0 ? (item.unit_price * item.quantity * share) / qty : 0;
        // Mismo reparto proporcional que unitPrice — item.sale_fee es la comisión real del
        // combo entero (por unidad de combo vendida), se reparte por producto según su peso.
        const saleFee = qty > 0 ? (Number(item.sale_fee || 0) * item.quantity * share) / qty : 0;
        items.push({
          productId: cp.product_id, name: cp.name, quantity: qty, unitPrice, sellerStockUsed: reserveUsed,
          mlItemId: item.item.id, variantLabel, permalink, matchMethod,
          mlSaleFee: saleFee,
          unitCost: productUnitCost,
        });
      }
    } else {
      const { rows } = await pool.query(
        `SELECT id AS product_id, name, costo_usd FROM products WHERE id = $1`,
        [listing.product_id]
      );
      const product = rows[0];
      if (!product) continue;
      const unitCost = shownCostWithOverride(product.costo_usd, cotizacion, platformPct, planId, markupPct);
      // Publicación pack (ej. x2, ver mlPacks.js): cada venta lleva N unidades del producto — se reserva
      // stock y se cuenta el costo de todas, no de una sola.
      const unitsSold = item.quantity * packUnits(item.item.id);
      const reserveUsed = await tryUseSellerStock(conn.seller_id, product.product_id, unitsSold);
      const chargeableQty = unitsSold - reserveUsed;
      costTotal += unitCost * chargeableQty;
      items.push({
        productId: product.product_id, name: product.name, quantity: item.quantity, unitPrice: item.unit_price, sellerStockUsed: reserveUsed,
        mlItemId: item.item.id, variantLabel, permalink, matchMethod,
        mlSaleFee: item.sale_fee,
        // Costo congelado de esta venta (por unidad vendida: en un pack, el del pack entero) — con la cotización de HOY,
        // para que el detalle del pedido no cambie nunca más aunque después cambie el costo del producto o el dólar.
        unitCost: unitCost * packUnits(item.item.id),
      });
    }
  }

  // logistic_type real del envío (self_service = Flex, drop_off/xd_drop_off/cross_docking =
  // Correo) — se guarda acá en vez de pedirlo recién al imprimir etiquetas, para que AdminPanel
  // pueda separar Correo/Flex sin pegarle a la API de ML en cada carga del panel. Junto con el
  // logistic_type, se guarda también el SLA (expected_date/status) — la fecha límite real para
  // despachar, que define Mercado Libre por zona y cambia día a día (ver mlService.getShipmentSla).
  let logisticType = null;
  let dispatchExpectedDate = null;
  let dispatchSlaStatus = null;
  let shipmentStatus = null;
  let shipmentSubstatus = null;
  let dateShipped = null;
  let dispatched = false;
  // Costo real de envío gratis que absorbe el vendedor en ESTE pedido — shipping_option.cost es
  // lo que pagó el comprador (0 si es 100% gratis, pero puede ser parcial), list_cost es la
  // tarifa de envío real que Mercado Libre le ofrece/cobra al vendedor (documentado así en la
  // propia guía de ML: "shipping fee offered to the seller") — la diferencia es lo que el
  // vendedor termina poniendo de su bolsillo. Se calcula UNA sola vez acá, al procesar el
  // pedido — no es una estimación de cuando se publicó, es del envío real de esta venta.
  let mlShippingCost = null;
  let mlShipment = null; // el envío completo, para registrar la economía Flex (ver recordSaleEconomics)
  if (order.shipping?.id) {
    const shipment = await svc.getShipment(token, order.shipping.id).catch(() => null);
    mlShipment = shipment;
    logisticType = shipment?.logistic_type || null;
    shipmentStatus = shipment?.status || null;
    shipmentSubstatus = shipment?.substatus || null;
    dateShipped = shipment?.status_history?.date_shipped || null;
    dispatched = svc.isShipmentDispatched(shipment);
    const sla = await svc.getShipmentSla(token, order.shipping.id).catch(() => null);
    dispatchExpectedDate = sla?.expected_date || null;
    dispatchSlaStatus = sla?.status || null;
    // Flex (self_service) lo entrega el propio vendedor — Mercado Libre no le cobra ese envío
    // (confirmado contra la facturación real de un vendedor: una venta con envío gratis por
    // Flex no tuvo ningún cargo de envío, aunque shipping_option.list_cost venga con un valor
    // igual que en Correo). El cobro real de list_cost solo aplica cuando el envío lo hace la
    // red logística de Mercado Libre (drop_off/xd_drop_off/cross_docking, o fulfillment).
    if (shipment?.shipping_option && shipment.logistic_type !== "self_service") {
      const listCost   = Number(shipment.shipping_option.list_cost || 0);
      const paidByBuyer = Number(shipment.shipping_option.cost || 0);
      mlShippingCost = Math.max(0, listCost - paidByBuyer);
    }
  }

  const buyer = order.buyer || {};
  const { rows: updated } = await pool.query(
    `UPDATE web_orders
     SET customer_name = $2, customer_email = $3, customer_phone = $4, total = $5,
         ml_shipment_id = $6, ml_cost_amount = $7, ml_logistic_type = $8,
         ml_dispatch_expected_date = $9, ml_dispatch_sla_status = $10,
         ml_shipment_status = $11, ml_shipment_substatus = $12, ml_date_shipped = $13,
         ml_dispatched_at = CASE WHEN $14 THEN now() ELSE NULL END,
         ml_shipping_cost = $15
     WHERE id = $1
     RETURNING numero`,
    [webOrderId, buyer.nickname || buyer.first_name || "Comprador ML", buyer.email || null,
     buyer.phone?.number || null, order.total_amount,
     order.shipping?.id ? String(order.shipping.id) : null, costTotal, logisticType,
     dispatchExpectedDate, dispatchSlaStatus,
     shipmentStatus, shipmentSubstatus, dateShipped, dispatched, mlShippingCost]
  );

  for (const item of items) {
    await pool.query(
      `INSERT INTO web_order_items
         (web_order_id, product_id, name, quantity, unit_price, ml_item_id, ml_variant_label, ml_permalink, ml_match_method, ml_sale_fee, unit_cost)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [webOrderId, item.productId, item.name, item.quantity, item.unitPrice,
       item.mlItemId || null, item.variantLabel || null, item.permalink || null, item.matchMethod || null,
       item.mlSaleFee != null ? Number(item.mlSaleFee) : null,
       item.unitCost != null ? Math.round(item.unitCost * 100) / 100 : null]
    );
    if (item.sellerStockUsed > 0) {
      await markItemSellerStock(webOrderId, item.productId, item.sellerStockUsed);
    }
  }

  const sellerEmail = await pool.query(`SELECT email FROM sellers WHERE id = $1`, [conn.seller_id])
    .then(r => r.rows[0]?.email);
  if (sellerEmail) {
    sendMlSaleNotification(sellerEmail, { numero: updated[0].numero, total: order.total_amount }).catch(() => {});
  }

  // Ingresos Brutos retenidos por Mercado Pago y, en envíos Flex, zona/costo del courier/bonificación
  // de ML — se registran con la venta, junto con el resto de sus costos (ver mlFlexService). Va al
  // final, con la venta ya completa guardada: nunca puede dejar un pedido a medio registrar.
  await recordSaleEconomics({ orderId: webOrderId, token, mlOrder: order, shipment: mlShipment });
}

// Notificación de orders_v2 de un pedido que Ventaz YA había procesado antes. La inmensa
// mayoría de estas no requieren ninguna acción (cambios de envío que ya cubre el topic
// "shipments" aparte, entregas, etc.) — a propósito solo se actúa sobre una transición real a
// cancelado, y se ignora cualquier otra cosa, tal cual se decidió: mejor dejar pasar algo que no
// se pudo reaccionar a tiempo que arriesgar volver a abrir la puerta a los problemas que esta
// guarda ya evitaba (notificaciones de más, reprocesar una venta).
//
// Reembolsos PARCIALES (order.status === "partially_refunded") quedan afuera a propósito: no es
// "todo o nada" como una cancelación — hay que saber cuánto se devolvió realmente para revertir
// la porción correcta de deuda, y eso requiere diseñar esa lógica aparte. Por ahora solo se
// loguea para poder revisarlos a mano.
async function handleExistingOrderUpdate(order) {
  if (order.status === "partially_refunded") {
    console.warn(`[ml-webhook] pedido ${order.id} tiene un reembolso parcial — no se revierte automático todavía, revisar a mano.`);
    return;
  }
  if (order.status !== "cancelled") return;

  const { rows } = await pool.query(
    `SELECT id, seller_id, color, ml_cost_amount, ml_charge_status, return_review_status, ml_dispatched_at
     FROM web_orders WHERE ml_order_id = $1 AND channel = 'mercadolibre'`,
    [String(order.id)]
  );
  const row = rows[0];
  if (!row) return;
  if (row.color === "cancelled" || row.color === "refunded") return; // ya se había procesado esta cancelación
  // Ya tiene una devolución en revisión (o resuelta) por el reclamo: esa revisión es la que decide la plata,
  // acreditar también la cancelación sería acreditar el mismo costo dos veces.
  if (row.return_review_status) return;

  if (!Number(row.ml_cost_amount)) {
    // No se había generado deuda (ítem sin producto asignado, costo $0) — alcanza con sacarlo
    // de "venta confirmada" para que deje de contar en facturación/ganancia, no hay plata que
    // revertir en la billetera.
    await pool.query(`UPDATE web_orders SET color = 'cancelled' WHERE id = $1`, [row.id]);
    return;
  }

  if (row.ml_dispatched_at) {
    // El paquete ya había salido de nuestro depósito (se entregó y Mercado Libre reembolsó al comprador, o el
    // envío no llegó): el producto puede no haber vuelto, así que se revisa antes de devolver el costo.
    await queueShippedCancellationForReview({
      sellerId:   row.seller_id,
      webOrderId: row.id,
      mlOrderId:  String(order.id),
      amount:     Number(row.ml_cost_amount),
    });
    return;
  }

  await handleOrderCancelled({
    sellerId:   row.seller_id,
    webOrderId: row.id,
    mlOrderId:  String(order.id),
    amount:     Number(row.ml_cost_amount),
    wasCharged: row.ml_charge_status !== "pending",
  });
}

async function handleItem(conn, resourcePath) {
  const itemId = resourcePath.split("/").pop();
  const token = await getValidToken(conn.seller_id);
  if (!token) return;
  const item = await svc.getItem(token, itemId).catch(() => null);
  if (!item) return;
  await repo.updateListingStatus(itemId, item.status).catch(() => {});
}

// ML avisa acá cada vez que cambia el estado de un envío — es la señal en tiempo real de que
// un paquete salió físicamente del depósito (ver svc.isShipmentDispatched). Antes este tópico
// no hacía nada; sin esto, el panel de admin solo se enteraba del despacho real recién cuando
// alguien volvía a abrir la pestaña (el backfill de adminService sigue estando, como red por
// si se pierde alguna notificación).
async function handleShipmentUpdate(conn, resourcePath) {
  const shipmentId = resourcePath.split("/").pop();
  const token = await getValidToken(conn.seller_id);
  if (!token) return;
  const shipment = await svc.getShipment(token, shipmentId).catch(() => null);
  if (!shipment) return;

  const dispatched = svc.isShipmentDispatched(shipment);
  await pool.query(
    `UPDATE web_orders
     SET ml_shipment_status = $1, ml_shipment_substatus = $2, ml_date_shipped = $3,
         ml_dispatched_at = CASE WHEN $4 AND ml_dispatched_at IS NULL THEN now() ELSE ml_dispatched_at END
     WHERE ml_shipment_id = $5 AND channel = 'mercadolibre'`,
    [shipment.status || null, shipment.substatus || null, shipment.status_history?.date_shipped || null,
     dispatched, String(shipmentId)]
  );

  // Completa lo que la venta no pudo registrar (zona/costo/bonificación Flex) y, con el envío ya
  // entregado, relee la retención de IIBB de cada venta (ver mlFlexService). Nunca rompe el webhook.
  await recordShipmentUpdate(token, shipment).catch(err =>
    console.error(`[ml-webhook] no se pudo completar la economía del envío ${shipmentId}:`, err.message));
}

// ML dispara el topic "questions" ante CUALQUIER cambio del JSON de la pregunta (confirmado con
// su equipo de developers, 13/10) — no solo al crearse. Contestarla (desde la app de ML o desde
// acá mismo) también cuenta como un cambio y vuelve a notificar. Antes este handler mandaba el
// mail de "nueva pregunta" en CUALQUIERA de esos casos sin distinguir — por eso el mail llegaba
// recién al contestarla (esa segunda notificación), no cuando el comprador preguntó de verdad.
// Ahora se persiste la pregunta (INSERT idempotente por ml_question_id) y el mail de "nueva
// pregunta" se manda SOLO la primera vez que Ventaz la ve.
async function handleQuestion(conn, resourcePath) {
  const questionId = resourcePath.split("/").pop();
  const token = await getValidToken(conn.seller_id);
  if (!token) return;
  const q = await svc.getQuestion(token, questionId).catch(() => null);
  if (!q) return;
  await processQuestion(conn.seller_id, q);
}

// Todo lo que pasa una vez que ya tenemos el `q` real de ML — separado de handleQuestion() para
// que scripts/simulateMlQuestion.mjs pueda ejercitar exactamente esta misma lógica con una
// pregunta armada a mano, sin necesitar pegarle a la API de ML (mismo criterio que processOrder
// más arriba).
//
// Filtro a propósito: si la publicación no tiene un producto de Ventaz vinculado (ml_listings sin
// fila, o con product_id null — el caso típico de un vendedor que ya tenía publicaciones propias
// en Mercado Libre antes de sumarse a Ventaz), la pregunta se ignora POR COMPLETO acá mismo: no
// se guarda en ml_questions, no se manda mail, no aparece en "Chats" ni pasa por el bot. Ventaz
// no tiene ninguna información real sobre ese producto como para hacer nada con esa pregunta.
export async function processQuestion(sellerId, q) {
  const mlItemId = String(q.item_id);
  const { rows: listingRows } = await pool.query(`SELECT product_id FROM ml_listings WHERE ml_item_id = $1`, [mlItemId]);
  const productId = listingRows[0]?.product_id || null;
  if (!productId) return;

  // Ya tiene respuesta (nuestro bot, un humano desde "Chats", o el vendedor directo desde la
  // app de ML) — esta notificación es por ese cambio, no por una pregunta nueva. Si todavía no
  // la teníamos guardada (la contestaron directo en ML, nunca pasó por acá), se guarda igual
  // como ya resuelta, sin mandar ningún mail ni gastar una llamada a la IA.
  if (q.answer?.text) {
    const existing = await questionsRepo.getQuestionByMlId(String(q.id));
    if (!existing) {
      const inserted = await questionsRepo.insertQuestion(sellerId, {
        mlQuestionId: String(q.id), mlItemId, productId,
        buyerMlUserId: String(q.from?.id || ""), questionText: q.text || "",
      });
      if (inserted) await questionsRepo.markAnswered(inserted.id, { answerText: q.answer.text, answeredBy: "human", needsHuman: false });
    }
    return;
  }

  // Pregunta sin responder todavía — si ya la teníamos guardada, es una renotificación de otro
  // cambio (ej. texto editado) y no una pregunta nueva: no se vuelve a mandar mail ni a procesar.
  const existing = await questionsRepo.getQuestionByMlId(String(q.id));
  if (existing) return;

  const buyerMlUserId = String(q.from?.id || "");
  const inserted = await questionsRepo.insertQuestion(sellerId, {
    mlQuestionId: String(q.id), mlItemId, productId, buyerMlUserId, questionText: q.text || "",
  });
  if (!inserted) return; // otra notificación casi simultánea ya la insertó primero

  const sellerEmail = await pool.query(`SELECT email FROM sellers WHERE id = $1`, [sellerId])
    .then(r => r.rows[0]?.email);
  if (sellerEmail) {
    sendMlQuestionNotification(sellerEmail, { itemTitle: mlItemId, questionText: q.text || "(no se pudo obtener el detalle)" }).catch(() => {});
  }

  const token = await getValidToken(sellerId);
  if (!token) return; // se guardó igual — se puede responder a mano desde "Chats"
  await tryAutoAnswer({ sellerId, token, questionRowId: inserted.id, mlQuestionId: String(q.id), mlItemId, productId, questionText: q.text || "" });
}

// "Nombre: Valor" por línea, una por atributo con valor real cargado — mismo formato simple que
// ya usa el resto del código para mandarle texto a la IA. Ignora los que no tienen value_name
// (atributo declarado pero sin cargar) para no meterle ruido vacío al prompt.
function formatMlAttributes(attributes) {
  if (!attributes?.length) return null;
  const lines = attributes
    .filter(a => a.value_name)
    .map(a => `${a.name}: ${a.value_name}`);
  return lines.length ? lines.join("\n") : null;
}

// Separado de handleQuestion para que se pueda ejercitar solo (o reintentar a mano desde un
// script) sin depender de un webhook real de ML.
//
// A propósito NO mira si este mismo comprador tiene otra pregunta pendiente de humano en esta
// publicación: en la API real de Mercado Libre cada pregunta es una unidad de pregunta/respuesta
// independiente, no una conversación — no existe tal cosa como "un chat a medias". Que Ventaz
// agrupe varias preguntas del mismo comprador+publicación en un mismo "chat" es solo una forma
// de mostrarlo más cómodo en la pantalla de Chats; el bot tiene que procesar cada pregunta nueva
// por su cuenta, sin que una pregunta anterior sin resolver la bloquee.
async function tryAutoAnswer({ sellerId, token, questionRowId, mlQuestionId, mlItemId, productId, questionText }) {
  const settings = await questionsRepo.getSettings(sellerId);
  if (!settings.enabled) return;

  const { rows } = await pool.query(
    `SELECT p.name, p.description, p.admin_info, c.name AS category
     FROM products p LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.id = $1`,
    [productId]
  );
  const product = rows[0];
  if (!product) return;

  // Datos reales de la publicación EN Mercado Libre (título, descripción completa, ficha
  // técnica) — a propósito ADEMÁS del producto interno de Ventaz, no en su reemplazo: el
  // vendedor puede haber cargado más detalle en uno que en el otro. Si falla (p. ej. la
  // publicación se borró), seguimos solo con los datos internos en vez de abortar la respuesta.
  const [mlItem, mlDescription] = await Promise.all([
    svc.getItem(token, mlItemId).catch(() => null),
    svc.getItemDescription(token, mlItemId).catch(() => null),
  ]);
  const mlListing = {
    title: mlItem?.title || null,
    description: mlDescription?.plain_text || null,
    attributes: formatMlAttributes(mlItem?.attributes),
  };

  const { canAnswer, answer } = await answerBuyerQuestion({
    questionText,
    product: { name: product.name, description: product.description, adminInfo: product.admin_info, category: product.category },
    mlListing,
    businessRules: settings.business_rules,
    productInfoInstructions: settings.product_info_instructions,
  }).catch(err => {
    console.error("[ml-questions] no se pudo generar respuesta con IA:", err.message);
    return { canAnswer: false, answer: null };
  });

  // Si la IA no puede responder, a propósito NO se postea nada en Mercado Libre — una pregunta
  // de ML solo admite UNA respuesta para siempre, así que publicar un texto de relleno acá
  // quemaría la única oportunidad real de contestarla (el vendedor ya no podría responder nada
  // distinto después, ni a mano ni desde "Chats"). La pregunta queda abierta de verdad en ML,
  // solo se avisa al vendedor para que la responda él.
  if (!canAnswer) {
    await escalateToHuman({ sellerId, questionRowId, mlItemId, questionText });
    return;
  }

  // Si falló el POST a ML (timeout, 5xx, lo que sea — confirmado en vivo que puede pasar aunque
  // la IA sí haya podido responder), antes esto dejaba la pregunta en un limbo invisible: nunca
  // se marcaba como "necesita humano" ni se avisaba nada, así que ni el vendedor ni Ventaz se
  // enteraban de que había algo pendiente — solo se podía notar mirando Mercado Libre directo.
  // Ahora un posteo fallido escala igual que "la IA no pudo responder": se avisa al vendedor
  // para que la responda él, en vez de perderse en silencio.
  const result = await svc.answerQuestion(token, mlQuestionId, answer).catch(err => {
    console.error("[ml-questions] no se pudo postear la respuesta en ML:", err.message);
    return null;
  });
  if (result === null) {
    await escalateToHuman({ sellerId, questionRowId, mlItemId, questionText });
    return;
  }
  await questionsRepo.markAnswered(questionRowId, { answerText: answer, answeredBy: "ai", needsHuman: false });
}

async function escalateToHuman({ sellerId, questionRowId, mlItemId, questionText }) {
  await questionsRepo.markAnswered(questionRowId, { answerText: null, answeredBy: "pending", needsHuman: true });
  const sellerEmail = await pool.query(`SELECT email FROM sellers WHERE id = $1`, [sellerId]).then(r => r.rows[0]?.email);
  if (sellerEmail) {
    sendMlQuestionNeedsHumanNotification(sellerEmail, { itemTitle: mlItemId, questionText }).catch(() => {});
  }
}

// Confirmado con developers de ML (18/10): el topic real es "post_purchase" (acciones
// claims/claims_actions) — "claims" a secas queda como alias por si alguna cuenta vieja todavía
// lo manda así. El resource llega como ".../post-purchase/v1/claims/$CLAIM_ID" (o variantes),
// el claim id es siempre el último segmento del path.
async function handleClaim(conn, resourcePath) {
  const sellerEmail = await pool.query(`SELECT email FROM sellers WHERE id = $1`, [conn.seller_id])
    .then(r => r.rows[0]?.email);
  if (sellerEmail) {
    sendMlClaimNotification(sellerEmail, {}).catch(() => {});
  }

  const claimId = String(resourcePath || "").split("/").filter(Boolean).pop();
  if (!claimId) return;
  await handleClaimEvent(conn, claimId);
}
