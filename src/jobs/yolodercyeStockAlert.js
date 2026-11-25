// Aviso diario de productos sin stock — HARDCODEADO a propósito para UNA sola cuenta (yolodercye@gmail.com).
//
// Todos los días a las 08:00 hora de Argentina le manda por mail a ese vendedor los productos que
// tienen publicaciones ACTIVAS en Mercado Libre pero ya no tienen stock disponible. Esta cuenta
// tiene el sync de stock apagado (sellers.ml_stock_sync_disabled), así que mlStockSync.js nunca
// las pausa ni les baja la cantidad: sin este aviso nadie se entera de que se siguen ofreciendo.
//
// "Sin stock" es el mismo stock efectivo que usa mlStockSync (ver mlRepository.getActiveListingsWithStock):
// la reserva propia del vendedor + lo que queda del pool compartido sin reservar — en 0 o menos.
// No se aplica el mínimo de 10 de mlStockSync: acá solo interesa lo que ya se agotó.
//
// Productos que se sabe que están sin stock a propósito (activos pero agotados, sin que importe):
// se agregan a mano en EXCLUDED_PRODUCT_CODES y dejan de aparecer en el mail. Si no queda ningún
// producto para avisar, ese día no se manda nada.
import pool from "../database/db.js";
import { transporter } from "../config/mailer.js";
import { stockCounts } from "../config/stockConfig.js";
import { baseLayout } from "../email/buyerEmails.js";
import * as mlSvc from "../ml/mlService.js";
import { getValidToken } from "../ml/mlTokenService.js";

const SELLER_EMAIL = "yolodercye@gmail.com";
const TZ           = "America/Argentina/Buenos_Aires";

// Cuándo sale, en UTC (ART = UTC-3 y Argentina no tiene horario de verano): 08:00 ART = 11:00 UTC.
const SCHEDULE = { hourUtc: 11, minuteUtc: 0, label: "08:00" };

// Códigos de producto de Ventaz (el mismo que se ve en el mail) que NO hay que avisar aunque estén
// activos y sin stock. Se agregan de a uno, con el nombre y el motivo al lado:
//   "SD-01", // LAMPARA DE PARED DOBLE CON SENSOR RGB — agotado a propósito
const EXCLUDED_PRODUCT_CODES = [];

const normCode = (c) => String(c ?? "").trim().toUpperCase();

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Publicaciones activas (según Ventaz) de esta cuenta con su stock efectivo. El filtro por "sin
// stock" se hace después, en JS, para no duplicar la fórmula en un WHERE.
async function getActiveListingsStock(sellerId) {
  const { rows } = await pool.query(
    `SELECT l.ml_item_id, l.permalink, p.id AS product_id, p.code, p.name, p.active AS product_active,
            COALESCE((SELECT ssr.quantity FROM seller_stock_reserves ssr
                      WHERE ssr.seller_id = l.seller_id AND ssr.product_id = l.product_id), 0) AS seller_own_reserve,
            GREATEST(0,
              GREATEST(0, COALESCE((SELECT SUM(s2.quantity) FROM stock s2 WHERE s2.product_id = l.product_id AND ${stockCounts("s2")}), 0)
                - COALESCE(p.stock_reserva, 0))
              - COALESCE((SELECT SUM(ssr2.quantity) FROM seller_stock_reserves ssr2 WHERE ssr2.product_id = l.product_id), 0)
            ) AS shared_available
     FROM ml_listings l
     JOIN products p ON p.id = l.product_id
     WHERE l.seller_id = $1 AND l.status = 'active'`,
    [sellerId]
  );
  return rows.map(r => ({ ...r, available_stock: Number(r.seller_own_reserve) + Number(r.shared_available) }));
}

// ml_listings.status puede seguir en 'active' para publicaciones que ya no lo están de verdad
// (cerradas directo en Mercado Libre, o de una cuenta vieja ya desconectada) — no hay webhook que
// avise. Se confirma contra ML solo las que irían al mail. Si ML no deja leerla (403/404) no es
// una publicación viva de esta cuenta; ante cualquier otro error no se puede saber y se avisa igual.
async function isLiveOnMl(token, mlItemId) {
  try {
    const item = await mlSvc.getItem(token, mlItemId);
    return item.status === "active";
  } catch (err) {
    return !(err.status === 403 || err.status === 404);
  }
}

// Una fila por producto, con todas sus publicaciones activas sin stock.
function groupByProduct(listings) {
  const byProduct = new Map();
  for (const l of listings) {
    if (!byProduct.has(l.product_id)) {
      byProduct.set(l.product_id, { code: l.code || "—", name: l.name, productActive: l.product_active, listings: [] });
    }
    byProduct.get(l.product_id).listings.push({ mlItemId: l.ml_item_id, permalink: l.permalink });
  }
  return [...byProduct.values()].sort((a, b) => a.name.localeCompare(b.name, "es"));
}

const itemUrl = (l) => l.permalink || `https://articulo.mercadolibre.com.ar/${String(l.mlItemId).replace("-", "")}`;

function buildEmail({ today, products, excluded }) {
  const [y, m, d] = today.split("-");
  const subject = `Sin stock: ${plural(products.length, "producto activo", "productos activos")} en Mercado Libre`;

  const th = "padding:8px 10px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:.04em;border-bottom:2px solid #e5e7eb";
  const td = "padding:9px 10px;font-size:14px;color:#111827;border-bottom:1px solid #f1f5f9;vertical-align:top";
  const rows = products.map(p => `
    <tr>
      <td style="${td}">${esc(p.name)}${p.productActive === false ? `<br><span style="font-size:12px;color:#b45309">Producto desactivado en Ventaz</span>` : ""}</td>
      <td style="${td};white-space:nowrap;color:#4b5563">${esc(p.code)}</td>
      <td style="${td};white-space:nowrap">${p.listings.map(l => `<a href="${esc(itemUrl(l))}" style="color:#2563eb">${esc(l.mlItemId)}</a>`).join("<br>")}</td>
    </tr>`).join("");

  let body = `
    <p style="margin:0 0 4px;font-size:13px;font-weight:600;color:#3a9a15;letter-spacing:.03em;text-transform:uppercase">Stock</p>
    <h2 style="margin:0 0 18px;font-size:22px;font-weight:700;color:#111827">${d}/${m}/${y}</h2>
    <p style="margin:0 0 14px;font-size:15px;color:#4b5563;line-height:1.6">
      <strong>${plural(products.length, "producto tiene", "productos tienen")}</strong> publicaciones activas en Mercado Libre
      y no ${products.length === 1 ? "tiene" : "tienen"} stock disponible. Mientras sigan activas pueden seguir recibiendo ventas.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 8px">
      <tr><th style="${th}">Producto</th><th style="${th}">Código</th><th style="${th}">Publicaciones</th></tr>
      ${rows}
    </table>`;

  if (excluded > 0) {
    body += `<p style="margin:18px 0 0;font-size:12px;color:#9ca3af">Hay ${plural(excluded, "producto más sin stock que no se lista", "productos más sin stock que no se listan")} porque ${excluded === 1 ? "está" : "están"} en la lista de excluidos.</p>`;
  }

  const text = [
    `Productos activos en Mercado Libre sin stock — ${d}/${m}/${y}`,
    ...products.map(p => `  ${p.name} (${p.code})${p.productActive === false ? " [producto desactivado en Ventaz]" : ""}: ${p.listings.map(itemUrl).join(" , ")}`),
    excluded > 0 ? `\n${excluded} producto(s) más sin stock no se listan: están en la lista de excluidos.` : "",
  ].filter(Boolean).join("\n");

  return { subject, html: baseLayout(body), text };
}

// Arma (y, si send=true, manda) el aviso de hoy. No manda nada si no hay productos para avisar.
// Devuelve lo armado, por si se quiere ver sin mandar. excludedCodes se puede pasar para probar.
export async function runYolodercyeStockAlert({ send = true, excludedCodes = EXCLUDED_PRODUCT_CODES } = {}) {
  const { rows: [seller] } = await pool.query(`SELECT id, email FROM sellers WHERE email = $1`, [SELLER_EMAIL]);
  if (!seller) throw new Error(`[stock-alert] no existe el vendedor ${SELLER_EMAIL}`);

  const outOfStock = (await getActiveListingsStock(seller.id)).filter(l => l.available_stock <= 0);

  const excludedSet = new Set(excludedCodes.map(normCode));
  const isExcluded  = (l) => excludedSet.has(normCode(l.code));
  const candidates  = outOfStock.filter(l => !isExcluded(l));

  // Solo las que irían al mail se confirman contra ML (son pocas, una llamada por publicación).
  const token = candidates.length ? await getValidToken(seller.id).catch(() => null) : null;
  if (candidates.length && !token) console.warn("[stock-alert] sin token de ML: se avisa con lo que figura activo en Ventaz");
  const live = [];
  for (const l of candidates) {
    if (!token || await isLiveOnMl(token, l.ml_item_id)) live.push(l);
  }

  const products = groupByProduct(live);
  // Productos sin stock que no se listan por estar en la lista de excluidos (solo para el pie del mail).
  const excluded = new Set(outOfStock.filter(isExcluded).map(l => l.product_id)).size;

  const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
  const mail  = buildEmail({ today, products, excluded });

  if (send && products.length > 0) {
    await transporter.sendMail({
      from:    `"Ventaz" <${process.env.SMTP_FROM_AWS || "noreply@ventaz.com.ar"}>`,
      to:      seller.email,
      subject: mail.subject,
      html:    mail.html,
      text:    mail.text,
    });
    console.log(`[stock-alert] enviado a ${seller.email}: ${mail.subject}`);
  } else if (send) {
    console.log("[stock-alert] no hay productos activos sin stock: no se manda nada");
  }
  return { ...mail, today, products, excluded };
}

// Próxima hora de envío (08:00 ART) estrictamente posterior a `from`.
export function nextRunAfter(from) {
  const { hourUtc, minuteUtc } = SCHEDULE;
  const next = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), hourUtc, minuteUtc, 0));
  if (next <= from) next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

// Un timer hasta la próxima hora de envío (en vez de un intervalo que chequea la hora): un reinicio
// del servidor no puede mandar el aviso dos veces, y si el servidor estaba caído a esa hora ese día
// simplemente no se manda. Mismo esquema que yolodercyeDispatchSummary.
export function startYolodercyeStockAlert() {
  // marginMs: después de un envío se reprograma a partir de "ahora + 1 minuto", así si el timer
  // hubiera disparado apenas antes de la hora no se vuelve a programar para ese mismo instante.
  // Al arrancar el servidor no hace falta: si arranca a las 07:59 todavía tiene que salir el de ese día.
  const schedule = (marginMs) => {
    const wait = nextRunAfter(new Date(Date.now() + marginMs)).getTime() - Date.now();
    setTimeout(async () => {
      try { await runYolodercyeStockAlert(); }
      catch (err) { console.error("[stock-alert] error:", err.message); }
      finally { schedule(60_000); }
    }, wait);
    console.log(`[stock-alert] próximo aviso en ${Math.round(wait / 60000)} min (${SCHEDULE.label} ART)`);
  };
  schedule(0);
}
