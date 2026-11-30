import { transporter } from "../config/mailer.js";
import pool from "../database/db.js";

const FROM             = process.env.SMTP_FROM_AWS || "noreply@ventaz.com.ar";
const VENTAZ_INTERNAL  = "ventaz.oficial@gmail.com";
const BRAND   = "#4db81a";
const BRAND_D = "#3a9a15";

function fmt(n) {
  return `$${Number(n || 0).toLocaleString("es-AR", { maximumFractionDigits: 0 })}`;
}

export function baseLayout(content) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Ventaz</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f8;font-family:'Segoe UI',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f8;padding:32px 16px">
    <tr><td align="center">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">

        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,${BRAND} 0%,${BRAND_D} 100%);border-radius:16px 16px 0 0;padding:32px 36px;text-align:center">
            <p style="margin:0;font-size:26px;font-weight:800;color:#fff;letter-spacing:-0.5px">Ventaz</p>
            <p style="margin:6px 0 0;font-size:13px;color:rgba(255,255,255,.75)">ventaz.com.ar</p>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="background:#fff;padding:36px 36px 28px;border-left:1px solid #e5e7eb;border-right:1px solid #e5e7eb">
            ${content}
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#f9fafb;border:1px solid #e5e7eb;border-top:none;border-radius:0 0 16px 16px;padding:20px 36px;text-align:center">
            <p style="margin:0;font-size:12px;color:#9ca3af">
              Si tenés alguna consulta sobre tu pedido, contactanos en
              <a href="mailto:somosventaz@gmail.com" style="color:${BRAND};text-decoration:none">somosventaz@gmail.com</a>
            </p>
            <p style="margin:8px 0 0;font-size:11px;color:#d1d5db">© 2025 Ventaz — Todos los derechos reservados</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function itemsTable(items) {
  const rows = items.map(i => `
    <tr>
      <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6">${i.name}</td>
      <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6;text-align:center;white-space:nowrap">× ${i.quantity}</td>
      <td style="padding:10px 12px;font-size:14px;color:#111827;font-weight:600;border-bottom:1px solid #f3f4f6;text-align:right;white-space:nowrap">${fmt(i.unit_price ?? i.unit_price_final)}</td>
    </tr>`).join("");

  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:20px 0">
      <thead>
        <tr style="background:#f9fafb">
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:left;text-transform:uppercase;letter-spacing:.5px">Producto</th>
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:center;text-transform:uppercase;letter-spacing:.5px">Cant.</th>
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:.5px">Precio</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

function totalBlock(total, shippingAmount = 0) {
  const subtotal    = total - shippingAmount;
  const hasShipping = shippingAmount > 0;
  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:4px">
      ${hasShipping ? `
      <tr>
        <td style="padding:4px 0;font-size:13px;color:#6b7280">Subtotal</td>
        <td style="padding:4px 0;font-size:13px;color:#6b7280;text-align:right">${fmt(subtotal)}</td>
      </tr>
      <tr>
        <td style="padding:4px 0;font-size:13px;color:#6b7280">Envío</td>
        <td style="padding:4px 0;font-size:13px;color:#6b7280;text-align:right">${fmt(shippingAmount)}</td>
      </tr>
      <tr><td colspan="2" style="padding:4px 0"><hr style="border:none;border-top:1px solid #e5e7eb;margin:6px 0"/></td></tr>
      ` : ""}
      <tr>
        <td style="padding:6px 0;font-size:16px;font-weight:700;color:#111827">Total</td>
        <td style="padding:6px 0;font-size:18px;font-weight:800;color:${BRAND};text-align:right">${fmt(total)}</td>
      </tr>
    </table>`;
}

// ── Email 1: pedido recibido → comprador (al crear el checkout MP) ─────────

export async function sendOrderReceived({ customer, order, items, shippingAmount = 0 }) {
  if (!customer?.email) return;
  try {
    const name = customer.name?.split(" ")[0] || "ahí";
    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">✅</span>
        <span style="font-size:14px;font-weight:600;color:#15803d">¡Pedido recibido!</span>
      </div>

      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola, ${name} 👋</h2>
      <p style="margin:0 0 6px;font-size:15px;color:#374151">
        Recibimos tu pedido <strong style="color:${BRAND}">#${order.numero}</strong>.
        Ahora completá el pago para confirmarlo.
      </p>

      ${itemsTable(items)}
      ${totalBlock(order.total ?? (items.reduce((s,i) => s + (i.unit_price ?? i.unit_price_final) * i.quantity, 0) + shippingAmount), shippingAmount)}

      <div style="margin-top:24px;background:#f5f3ff;border:1px solid #ddd6fe;border-radius:10px;padding:16px 18px">
        <p style="margin:0;font-size:13px;color:#5b21b6;font-weight:600">¿Qué sigue?</p>
        <p style="margin:6px 0 0;font-size:13px;color:#6b7280;line-height:1.5">
          Una vez confirmado tu pago, te enviaremos otro mail con la confirmación y el vendedor coordinará la entrega.
        </p>
      </div>
    `);

    await transporter.sendMail({
      from: FROM,
      to:      customer.email,
      subject: `✅ Pedido #${order.numero} recibido — Ventaz`,
      html,
    });
  } catch (err) {
    console.error("[email] sendOrderReceived error:", err.message);
  }
}

// ── Email 2: pago confirmado → comprador (cuando MP confirma) ─────────────

export async function sendPaymentConfirmed(orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT wo.id, wo.numero, wo.customer_name, wo.customer_email, wo.total, wo.seller_id,
              COALESCE(wo.shipping_amount, 0) AS shipping_amount,
              COALESCE(
                (SELECT json_agg(json_build_object(
                  'name',       woi.name,
                  'quantity',   woi.quantity,
                  'unit_price', woi.unit_price
                )) FROM web_order_items woi WHERE woi.web_order_id = wo.id),
                '[]'
              ) AS items
       FROM web_orders wo WHERE wo.id = $1`,
      [orderId]
    );

    const order = rows[0];
    if (!order) return;

    // Email al comprador
    if (order.customer_email) {
      const name = order.customer_name?.split(" ")[0] || "ahí";
      const html = baseLayout(`
        <div style="display:inline-flex;align-items:center;gap:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 16px;margin-bottom:24px">
          <span style="font-size:20px">💳</span>
          <span style="font-size:14px;font-weight:600;color:#1d4ed8">¡Pago confirmado!</span>
        </div>

        <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">¡Gracias, ${name}!</h2>
        <p style="margin:0 0 6px;font-size:15px;color:#374151">
          Recibimos tu pago para el pedido <strong style="color:${BRAND}">#${order.numero}</strong>. 🎉
          El vendedor ya fue notificado y está preparando tu pedido.
        </p>

        ${itemsTable(order.items)}
        ${totalBlock(Number(order.total), Number(order.shipping_amount))}

        <div style="margin-top:24px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:16px 18px">
          <p style="margin:0;font-size:13px;color:#15803d;font-weight:600">¿Qué sigue?</p>
          <p style="margin:6px 0 0;font-size:13px;color:#6b7280;line-height:1.5">
            El vendedor se comunicará con vos para coordinar la entrega o el retiro.
          </p>
        </div>
      `);

      await transporter.sendMail({
        from: FROM,
        to:      order.customer_email,
        subject: `💳 Pago confirmado — Pedido #${order.numero}`,
        html,
      });
    }

    // Email al vendedor (revendedor)
    if (order.seller_id) {
      const { rows: sellerRows } = await pool.query(
        `SELECT email, name FROM sellers WHERE id = $1`,
        [order.seller_id]
      );
      const seller = sellerRows[0];
      if (seller?.email) {
        const html = baseLayout(`
          <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
            <span style="font-size:20px">🎉</span>
            <span style="font-size:14px;font-weight:600;color:#15803d">¡Pago confirmado!</span>
          </div>

          <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola${seller.name ? `, ${seller.name.split(" ")[0]}` : ""}! Tenés una nueva venta.</h2>
          <p style="margin:0 0 6px;font-size:15px;color:#374151">
            El pago del pedido <strong style="color:${BRAND}">#${order.numero}</strong> fue confirmado por MercadoPago.
            El comprador es <strong>${order.customer_name}</strong>.
          </p>

          ${itemsTable(order.items)}
          ${totalBlock(Number(order.total), Number(order.shipping_amount))}

          <div style="margin-top:24px;background:#f5f3ff;border:1px solid #ddd6fe;border-radius:10px;padding:16px 18px">
            <p style="margin:0;font-size:13px;color:#5b21b6;font-weight:600">Próximos pasos</p>
            <p style="margin:6px 0 0;font-size:13px;color:#6b7280;line-height:1.5">
              Coordiná la entrega con el comprador. Revisá tu panel en ventaz.com.ar para ver el detalle completo.
            </p>
          </div>
        `);

        await transporter.sendMail({
          from: FROM,
          to:      seller.email,
          subject: `🎉 Nueva venta confirmada — Pedido #${order.numero}`,
          html,
        });
      }
    }

  } catch (err) {
    console.error("[email] sendPaymentConfirmed error:", err.message);
  }
}

// ── Email: nuevo mensaje de cliente → vendedor ────────────────────────────────

export async function sendChatNotificationToSeller(sellerId, { storeName, customerName, messageBody }) {
  if (!sellerId) return;
  try {
    const { rows } = await pool.query(`SELECT email, name FROM sellers WHERE id = $1`, [sellerId]);
    const seller = rows[0];
    if (!seller?.email) return;

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">💬</span>
        <span style="font-size:14px;font-weight:600;color:#1d4ed8">Nuevo mensaje en tu tienda</span>
      </div>
      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola${seller.name ? `, ${seller.name.split(" ")[0]}` : ""}!</h2>
      <p style="margin:0 0 16px;font-size:15px;color:#374151">
        <strong>${customerName}</strong> te escribió en <strong>${storeName || "tu tienda"}</strong>:
      </p>
      <div style="background:#f9fafb;border-left:4px solid ${BRAND};border-radius:0 8px 8px 0;padding:14px 18px;margin-bottom:20px">
        <p style="margin:0;font-size:14px;color:#374151;line-height:1.6">${messageBody}</p>
      </div>
      <p style="margin:0;font-size:13px;color:#6b7280">
        Respondé desde tu panel en <a href="https://sistema.ventaz.com.ar" style="color:${BRAND};text-decoration:none">sistema.ventaz.com.ar</a>
      </p>
    `);

    await transporter.sendMail({
      from: FROM,
      to:      seller.email,
      subject: `💬 Nuevo mensaje de ${customerName} — ${storeName || "tu tienda"}`,
      html,
    });
  } catch (err) {
    console.error("[email] sendChatNotificationToSeller error:", err.message);
  }
}

// ── Email: respuesta del vendedor → cliente ───────────────────────────────────

export async function sendChatReplyToCustomer({ customerEmail, customerName, storeName, storeSlug, replyBody }) {
  if (!customerEmail) return;
  try {
    const storeUrl = storeSlug && process.env.STORE_DOMAIN
      ? `https://${storeSlug}.${process.env.STORE_DOMAIN}`
      : null;

    const firstName = customerName?.split(" ")[0] || "ahí";
    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">💬</span>
        <span style="font-size:14px;font-weight:600;color:#15803d">Te respondieron</span>
      </div>
      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola, ${firstName}!</h2>
      <p style="margin:0 0 16px;font-size:15px;color:#374151">
        <strong>${storeName || "El vendedor"}</strong> respondió tu mensaje:
      </p>
      <div style="background:#f9fafb;border-left:4px solid ${BRAND};border-radius:0 8px 8px 0;padding:14px 18px;margin-bottom:20px">
        <p style="margin:0;font-size:14px;color:#374151;line-height:1.6">${replyBody}</p>
      </div>
      ${storeUrl ? `
      <div style="text-align:center;margin-top:24px">
        <a href="${storeUrl}" style="display:inline-block;background:${BRAND};color:#fff;font-weight:700;font-size:14px;padding:13px 28px;border-radius:10px;text-decoration:none">
          Volver a la tienda →
        </a>
      </div>` : ""}
    `);

    await transporter.sendMail({
      from: FROM,
      to:      customerEmail,
      subject: `💬 ${storeName || "El vendedor"} te respondió`,
      html,
    });
  } catch (err) {
    console.error("[email] sendChatReplyToCustomer error:", err.message);
  }
}

// ── Notificación interna: nuevo vendedor registrado → ventaz.oficial@gmail.com ──

export async function notifyVentazNewSeller({ name, email, method = "email" }) {
  try {
    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">🆕</span>
        <span style="font-size:14px;font-weight:600;color:#1d4ed8">Nuevo vendedor registrado</span>
      </div>
      <h2 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#111827">Se registró un nuevo vendedor</h2>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden">
        <tr style="background:#f9fafb">
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;width:130px">Campo</td>
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px">Valor</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Nombre</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${name}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Email</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${email}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Método</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${method}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Fecha</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}</td>
        </tr>
      </table>
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      VENTAZ_INTERNAL,
      subject: `🆕 Nuevo vendedor: ${name} — ${email}`,
      html,
    });
  } catch (err) {
    console.error("[email] notifyVentazNewSeller error:", err.message);
  }
}

// ── Notificación interna: nuevo pedido creado → ventaz.oficial@gmail.com ─────

export async function notifyVentazNewSale({ order, sellerId, customer, items, shippingAmount = 0 }) {
  try {
    let sellerInfo = sellerId ? `ID ${sellerId}` : "desconocido";
    if (sellerId) {
      const { rows } = await pool.query(`SELECT email, name FROM sellers WHERE id = $1`, [sellerId]);
      const seller = rows[0];
      if (seller) sellerInfo = `${seller.name} (${seller.email})`;
    }

    const buyerName  = customer?.name  || order?.customer_name  || "sin nombre";
    const buyerEmail = customer?.email || order?.customer_email || "sin email";
    const total      = order.total ?? (items || []).reduce((s, i) => s + (i.unit_price_final ?? i.unit_price ?? 0) * i.quantity, 0) + shippingAmount;

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#fefce8;border:1px solid #fde68a;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">🛒</span>
        <span style="font-size:14px;font-weight:600;color:#92400e">Nuevo pedido creado</span>
      </div>
      <h2 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#111827">Pedido <span style="color:${BRAND}">#${order.numero}</span></h2>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <tr style="background:#f9fafb">
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;width:130px">Campo</td>
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px">Valor</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Vendedor</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${sellerInfo}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Comprador</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${buyerName} — ${buyerEmail}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Fecha</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}</td>
        </tr>
      </table>
      ${itemsTable(items || [])}
      ${totalBlock(Number(total), Number(shippingAmount))}
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      VENTAZ_INTERNAL,
      subject: `🛒 Pedido #${order.numero} — ${fmt(total)} — ${buyerName}`,
      html,
    });
  } catch (err) {
    console.error("[email] notifyVentazNewSale error:", err.message);
  }
}

// ── Email 3: nueva venta → vendedor (al crear el checkout, antes del pago) ──

export async function sendSellerOrderPending({ sellerId, order, items, shippingAmount = 0 }) {
  if (!sellerId) return;
  try {
    const { rows } = await pool.query(
      `SELECT email, name FROM sellers WHERE id = $1`,
      [sellerId]
    );
    const seller = rows[0];
    if (!seller?.email) return;

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#fefce8;border:1px solid #fde68a;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">🛒</span>
        <span style="font-size:14px;font-weight:600;color:#92400e">Nuevo pedido iniciado</span>
      </div>

      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola${seller.name ? `, ${seller.name.split(" ")[0]}` : ""}!</h2>
      <p style="margin:0 0 6px;font-size:15px;color:#374151">
        Se inició el pedido <strong style="color:${BRAND}">#${order.numero}</strong>.
        El comprador está completando el pago. Te avisamos cuando se confirme.
      </p>

      ${itemsTable(items)}
      ${totalBlock(order.total ?? (items.reduce((s,i) => s + (i.unit_price ?? i.unit_price_final) * i.quantity, 0) + shippingAmount), shippingAmount)}
    `);

    await transporter.sendMail({
      from: FROM,
      to:      seller.email,
      subject: `🛒 Pedido #${order.numero} iniciado — esperando pago`,
      html,
    });
  } catch (err) {
    console.error("[email] sendSellerOrderPending error:", err.message);
  }
}

// ── Notificación al vendedor: mensaje del equipo Ventaz ──────────────────────

export async function notifySellerAdminMessage({ sellerEmail, sellerName, messageBody }) {
  if (!sellerEmail) return;
  const firstName = sellerName ? sellerName.split(" ")[0] : "";
  const preview   = messageBody.length > 120 ? messageBody.slice(0, 120) + "…" : messageBody;

  const html = baseLayout(`
    <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
      <span style="font-size:20px">💬</span>
      <span style="font-size:14px;font-weight:600;color:#166534">Nuevo mensaje del equipo Ventaz</span>
    </div>

    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola${firstName ? `, ${firstName}` : ""}!</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#374151;line-height:1.6">
      El equipo de Ventaz te envió un mensaje. Ingresá a tu panel para leerlo y responder.
    </p>

    <div style="background:#f9fafb;border:1px solid #e5e7eb;border-left:4px solid ${BRAND};border-radius:8px;padding:16px 18px;margin-bottom:28px">
      <p style="margin:0;font-size:14px;color:#374151;line-height:1.65;font-style:italic">"${preview}"</p>
    </div>

    <div style="text-align:center;margin-bottom:8px">
      <a href="https://ventaz.com.ar/contact"
         style="display:inline-block;padding:14px 32px;background:${BRAND};color:#fff;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;letter-spacing:.01em">
        Ver mensaje
      </a>
    </div>
    <p style="text-align:center;margin:12px 0 0;font-size:12px;color:#9ca3af">
      También podés ingresar desde <a href="https://ventaz.com.ar" style="color:${BRAND};text-decoration:none">ventaz.com.ar</a>
    </p>
  `);

  try {
    await transporter.sendMail({
      from:    FROM,
      to:      sellerEmail,
      subject: "💬 Tenés un mensaje del equipo Ventaz",
      html,
    });
  } catch (err) {
    console.error("[email] notifySellerAdminMessage error:", err.message);
  }
}

// ── Notificación al vendedor: CVU verificado por el equipo Ventaz ─────────────

export async function notifySellerCvuVerified({ sellerEmail, sellerName, cvu, alias, holderName }) {
  if (!sellerEmail) return;
  const firstName = sellerName ? sellerName.split(" ")[0] : "";

  const html = baseLayout(`
    <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
      <span style="font-size:20px">✅</span>
      <span style="font-size:14px;font-weight:600;color:#166534">Tu cuenta bancaria fue verificada</span>
    </div>

    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">¡Hola${firstName ? `, ${firstName}` : ""}! Tu CVU está listo.</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#374151;line-height:1.6">
      El equipo de Ventaz verificó tu cuenta bancaria correctamente. A partir de ahora podés solicitar el cobro de tus ganancias cuando quieras.
    </p>

    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:28px">
      <tr style="background:#f9fafb">
        <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;width:120px">Dato</td>
        <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px">Valor</td>
      </tr>
      ${cvu ? `<tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">CVU</td>
        <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6;font-family:monospace">${cvu}</td>
      </tr>` : ""}
      ${alias ? `<tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Alias</td>
        <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${alias}</td>
      </tr>` : ""}
      ${holderName ? `<tr>
        <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Titular</td>
        <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${holderName}</td>
      </tr>` : ""}
    </table>

    <div style="text-align:center;margin-bottom:8px">
      <a href="https://ventaz.com.ar/cobros"
         style="display:inline-block;padding:14px 32px;background:${BRAND};color:#fff;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;letter-spacing:.01em">
        Ver mis ganancias →
      </a>
    </div>
    <p style="text-align:center;margin:12px 0 0;font-size:12px;color:#9ca3af">
      Podés solicitar un cobro desde <a href="https://ventaz.com.ar" style="color:${BRAND};text-decoration:none">ventaz.com.ar</a>
    </p>
  `);

  try {
    await transporter.sendMail({
      from:    FROM,
      to:      sellerEmail,
      subject: "✅ Tu cuenta bancaria fue verificada — ya podés cobrar",
      html,
    });
  } catch (err) {
    console.error("[email] notifySellerCvuVerified error:", err.message);
  }
}

// ── Email: pedido empaquetado → comprador ─────────────────────────────────────

export async function sendOrderPackaged(order) {
  if (!order?.customer_email) return;
  try {
    const name  = order.customer_name?.split(" ")[0] || "ahí";
    const items = typeof order.items === "string" ? JSON.parse(order.items) : (order.items || []);

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#fef3c7;border:1px solid #fde68a;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">📦</span>
        <span style="font-size:14px;font-weight:600;color:#92400e">¡Tu pedido está siendo preparado!</span>
      </div>

      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola, ${name} 👋</h2>
      <p style="margin:0 0 6px;font-size:15px;color:#374151">
        Estamos empaquetando tu pedido <strong style="color:${BRAND}">#${order.numero}</strong>.
        En las próximas horas estará listo para ser despachado.
      </p>

      ${items.length > 0 ? itemsTable(items) : ""}
      ${totalBlock(Number(order.total), Number(order.shipping_amount || 0))}

      <div style="margin-top:24px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:16px 18px">
        <p style="margin:0;font-size:13px;color:#15803d;font-weight:600">¿Qué sigue?</p>
        <p style="margin:6px 0 0;font-size:13px;color:#6b7280;line-height:1.5">
          Una vez despachado, te enviaremos otro email con el <strong>código de seguimiento</strong>
          para que puedas rastrear tu pedido en tiempo real.
        </p>
      </div>
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      order.customer_email,
      subject: `📦 Tu pedido #${order.numero} está siendo preparado — Ventaz`,
      html,
    });
  } catch (err) {
    console.error("[email] sendOrderPackaged error:", err.message);
  }
}

// ── Email: pedido empaquetado → vendedor ─────────────────────────────────────

export async function sendOrderPackagedToSeller(orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT wo.numero, wo.customer_name, wo.seller_id, wo.order_type
       FROM web_orders wo WHERE wo.id = $1`,
      [orderId]
    );
    const order = rows[0];
    if (!order?.seller_id) return;
    // No notificar al vendedor cuando él mismo es el comprador (solicitud de producto)
    if (order.order_type === "seller_request") return;

    const { rows: sellerRows } = await pool.query(
      `SELECT email, name FROM sellers WHERE id = $1`,
      [order.seller_id]
    );
    const seller = sellerRows[0];
    if (!seller?.email) return;

    const first = seller.name?.split(" ")[0] || "";
    const html  = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#fef3c7;border:1px solid #fde68a;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">📦</span>
        <span style="font-size:14px;font-weight:600;color:#92400e">Pedido empaquetado</span>
      </div>

      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola${first ? `, ${first}` : ""}!</h2>
      <p style="margin:0 0 6px;font-size:15px;color:#374151">
        El pedido <strong style="color:${BRAND}">#${order.numero}</strong> de <strong>${order.customer_name}</strong>
        fue marcado como empaquetado y está siendo preparado para el despacho.
      </p>
      <p style="margin:16px 0 0;font-size:13px;color:#6b7280">
        En cuanto sea despachado por Correo Argentino, te avisamos con el código de seguimiento.
        Podés ver el detalle en <a href="https://ventaz.com.ar/orders" style="color:${BRAND};text-decoration:none">tu panel de pedidos</a>.
      </p>
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      seller.email,
      subject: `📦 Pedido #${order.numero} empaquetado — en preparación para envío`,
      html,
    });
  } catch (err) {
    console.error("[email] sendOrderPackagedToSeller error:", err.message);
  }
}

// ── Email: pedido enviado con tracking → vendedor ─────────────────────────────

export async function sendOrderShippedToSeller(orderId, trackingNumber) {
  try {
    const { rows } = await pool.query(
      `SELECT wo.numero, wo.customer_name, wo.seller_id, wo.order_type
       FROM web_orders wo WHERE wo.id = $1`,
      [orderId]
    );
    const order = rows[0];
    if (!order?.seller_id) return;
    if (order.order_type === "seller_request") return;

    const { rows: sellerRows } = await pool.query(
      `SELECT email, name FROM sellers WHERE id = $1`,
      [order.seller_id]
    );
    const seller = sellerRows[0];
    if (!seller?.email) return;

    const first       = seller.name?.split(" ")[0] || "";
    const trackingUrl = trackingNumber
      ? `https://www.correoargentino.com.ar/formularios/e-commerce?id=${encodeURIComponent(trackingNumber)}`
      : null;

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">🚚</span>
        <span style="font-size:14px;font-weight:600;color:#15803d">Pedido despachado</span>
      </div>

      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">Hola${first ? `, ${first}` : ""}!</h2>
      <p style="margin:0 0 24px;font-size:15px;color:#374151">
        El pedido <strong style="color:${BRAND}">#${order.numero}</strong> de <strong>${order.customer_name}</strong>
        fue despachado por Correo Argentino. Tu cliente ya recibió el mail con el código de seguimiento.
      </p>

      ${trackingNumber ? `
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px">
        <tr>
          <td style="background:linear-gradient(135deg,${BRAND} 0%,${BRAND_D} 100%);border-radius:14px;padding:20px 28px;text-align:center">
            <p style="margin:0 0 4px;font-size:12px;font-weight:700;color:rgba(255,255,255,.8);text-transform:uppercase;letter-spacing:.1em">Código de seguimiento</p>
            <p style="margin:0;font-size:20px;font-weight:900;color:#fff;letter-spacing:2px;font-family:monospace">${trackingNumber}</p>
          </td>
        </tr>
      </table>
      ${trackingUrl ? `
      <div style="text-align:center;margin-bottom:16px">
        <a href="${trackingUrl}" style="display:inline-block;background:${BRAND};color:#fff;font-weight:700;font-size:14px;padding:12px 28px;border-radius:10px;text-decoration:none">
          Rastrear envío →
        </a>
      </div>` : ""}` : ""}

      <p style="margin:0;font-size:13px;color:#6b7280;text-align:center">
        Podés ver todos tus pedidos en <a href="https://ventaz.com.ar/orders" style="color:${BRAND};text-decoration:none">tu panel de Ventaz</a>.
      </p>
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      seller.email,
      subject: `🚚 Pedido #${order.numero} despachado${trackingNumber ? ` — Tracking: ${trackingNumber}` : ""}`,
      html,
    });
  } catch (err) {
    console.error("[email] sendOrderShippedToSeller error:", err.message);
  }
}

// ── Email: pedido enviado con tracking → comprador ────────────────────────────

export async function sendOrderShipped({ customerEmail, customerName, orderNumero, trackingNumber }) {
  if (!customerEmail) return;
  try {
    const name        = customerName?.split(" ")[0] || "ahí";
    const trackingUrl = `https://www.correoargentino.com.ar/formularios/e-commerce?id=${encodeURIComponent(trackingNumber)}`;

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">🚚</span>
        <span style="font-size:14px;font-weight:600;color:#15803d">¡Tu pedido fue enviado!</span>
      </div>

      <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827">¡Está en camino, ${name}!</h2>
      <p style="margin:0 0 24px;font-size:15px;color:#374151;line-height:1.6">
        Tu pedido <strong style="color:${BRAND}">#${orderNumero}</strong> fue despachado por Correo Argentino
        y ya está en camino hacia vos.
      </p>

      ${trackingNumber ? `
      <!-- Tracking number destacado -->
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px">
        <tr>
          <td style="background:linear-gradient(135deg,${BRAND} 0%,${BRAND_D} 100%);border-radius:14px;padding:24px 28px;text-align:center">
            <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:rgba(255,255,255,.8);text-transform:uppercase;letter-spacing:.12em">Código de seguimiento</p>
            <p style="margin:0;font-size:22px;font-weight:900;color:#fff;letter-spacing:2px;font-family:monospace">${trackingNumber}</p>
          </td>
        </tr>
      </table>

      <!-- CTA rastrear -->
      <div style="text-align:center;margin-bottom:24px">
        <a href="${trackingUrl}"
           style="display:inline-block;background:${BRAND};color:#fff;font-weight:700;font-size:15px;padding:14px 32px;border-radius:10px;text-decoration:none;letter-spacing:.01em">
          🔍 Rastrear mi envío →
        </a>
        <p style="margin:10px 0 0;font-size:11px;color:#9ca3af">
          correoargentino.com.ar · Podés rastrear en cualquier momento
        </p>
      </div>

      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:16px 18px">
        <p style="margin:0;font-size:13px;color:#374151;font-weight:600">📍 ¿Cómo rastrear?</p>
        <p style="margin:8px 0 0;font-size:13px;color:#6b7280;line-height:1.6">
          1. Hacé clic en "Rastrear mi envío" o visitá el sitio de Correo Argentino<br/>
          2. Ingresá el código de seguimiento si se lo pide<br/>
          3. Seguí el recorrido de tu pedido en tiempo real
        </p>
      </div>
      ` : `
      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:16px 18px;margin-bottom:8px">
        <p style="margin:0;font-size:13px;color:#374151;font-weight:600">📦 Tu pedido está en camino</p>
        <p style="margin:8px 0 0;font-size:13px;color:#6b7280;line-height:1.6">
          Próximamente recibirás el código de seguimiento para rastrear tu envío.
        </p>
      </div>
      `}
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      customerEmail,
      subject: `🚚 ¡Tu pedido #${orderNumero} fue enviado! Código: ${trackingNumber}`,
      html,
    });
  } catch (err) {
    console.error("[email] sendOrderShipped error:", err.message);
  }
}

// ──────────────────────────────────────────────────────────────────────────────

// ── Email: recuperación de carrito abandonado → comprador ─────────────────────

export async function sendAbandonedCartRecovery({ customerEmail, customerName, items, total, storeUrl, storeName }) {
  if (!customerEmail) return;
  try {
    const firstName = customerName?.split(" ")[0] || "ahí";
    const storeLink = storeUrl || "#";
    const itemRows  = (items || []).map(i => `
      <tr>
        <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6">${i.name}</td>
        <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6;text-align:center;white-space:nowrap">× ${i.quantity}</td>
        <td style="padding:10px 12px;font-size:14px;color:#111827;font-weight:600;border-bottom:1px solid #f3f4f6;text-align:right;white-space:nowrap">${fmt(i.unit_price ?? i.price ?? 0)}</td>
      </tr>`).join("");

    const html = baseLayout(`
      <!-- Ícono llamada a la atención -->
      <div style="text-align:center;margin-bottom:28px">
        <div style="display:inline-flex;align-items:center;justify-content:center;width:72px;height:72px;background:#fef3c7;border-radius:50%;border:2px solid #fde68a">
          <span style="font-size:36px;line-height:1">🛒</span>
        </div>
      </div>

      <h2 style="margin:0 0 10px;font-size:22px;font-weight:800;color:#111827;text-align:center">
        ¡Hola, ${firstName}! Dejaste algo en tu carrito
      </h2>
      <p style="margin:0 0 28px;font-size:15px;color:#6b7280;text-align:center;line-height:1.6">
        Notamos que estuviste eligiendo en <strong style="color:#111827">${storeName || "la tienda"}</strong> pero no completaste tu compra.<br/>
        ¡Todavía están disponibles para vos!
      </p>

      <!-- Tabla de productos -->
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <thead>
          <tr style="background:#f9fafb">
            <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:left;text-transform:uppercase;letter-spacing:.5px">Producto</th>
            <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:center;text-transform:uppercase;letter-spacing:.5px">Cant.</th>
            <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:.5px">Precio</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <!-- Total -->
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:28px">
        <tr>
          <td style="padding:6px 0;font-size:16px;font-weight:700;color:#111827">Total</td>
          <td style="padding:6px 0;font-size:18px;font-weight:800;color:${BRAND};text-align:right">${fmt(total)}</td>
        </tr>
      </table>

      <!-- CTA principal -->
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px">
        <tr>
          <td align="center">
            <a href="${storeLink}"
               style="display:inline-block;background:linear-gradient(135deg,${BRAND} 0%,${BRAND_D} 100%);color:#fff;font-weight:800;font-size:16px;padding:16px 40px;border-radius:12px;text-decoration:none;letter-spacing:.01em;box-shadow:0 4px 14px rgba(77,184,26,.35)">
              Retomar mi compra →
            </a>
          </td>
        </tr>
      </table>

      <!-- Mensaje de urgencia suave -->
      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:16px 18px;text-align:center">
        <p style="margin:0;font-size:13px;color:#6b7280;line-height:1.6">
          Los productos están disponibles pero pueden agotarse.<br/>
          ¿Tenés alguna duda? Contactá al vendedor directamente desde la tienda.
        </p>
      </div>
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      customerEmail,
      subject: `🛒 ${firstName}, todavía tenés productos en tu carrito — ${storeName || "tu tienda"}`,
      html,
    });
  } catch (err) {
    console.error("[email] sendAbandonedCartRecovery error:", err.message);
  }
}

// ── Email: reserva de stock confirmada → vendedor ─────────────────────────────

export async function sendStockReserveConfirmed(orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT wo.numero, wo.total, wo.seller_id,
              (SELECT json_agg(json_build_object('name', woi.name, 'quantity', woi.quantity))
               FROM web_order_items woi WHERE woi.web_order_id = wo.id) AS items
       FROM web_orders wo WHERE wo.id = $1`,
      [orderId]
    );
    const order = rows[0];
    if (!order?.seller_id) return;

    const { rows: sellerRows } = await pool.query(
      `SELECT email, name FROM sellers WHERE id = $1`,
      [order.seller_id]
    );
    const seller = sellerRows[0];
    if (!seller?.email) return;

    const first    = seller.name?.split(" ")[0] || "ahí";
    const itemRows = (order.items || []).map(i =>
      `<tr>
        <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6">${i.name}</td>
        <td style="padding:10px 12px;font-size:14px;color:#111827;font-weight:600;border-bottom:1px solid #f3f4f6;text-align:center">× ${i.quantity}</td>
      </tr>`
    ).join("");

    const html = baseLayout(`
      <div style="text-align:center;margin-bottom:28px">
        <div style="display:inline-flex;align-items:center;justify-content:center;width:72px;height:72px;background:#f0fdf4;border-radius:50%;border:2px solid #bbf7d0">
          <span style="font-size:36px;line-height:1">📦</span>
        </div>
      </div>
      <h2 style="margin:0 0 10px;font-size:22px;font-weight:800;color:#111827;text-align:center">
        ¡Reserva confirmada, ${first}!
      </h2>
      <p style="margin:0 0 28px;font-size:15px;color:#6b7280;text-align:center;line-height:1.6">
        Tu pago fue acreditado. El stock reservado ya está disponible en tu panel.
      </p>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <thead>
          <tr style="background:#f9fafb">
            <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:left;text-transform:uppercase;letter-spacing:.5px">Producto</th>
            <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:center;text-transform:uppercase;letter-spacing:.5px">Cantidad</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>
      <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:14px 18px;text-align:center;margin-bottom:8px">
        <p style="margin:0;font-size:14px;color:#166534;font-weight:600">
          Monto pagado: ${fmt(order.total)}
        </p>
      </div>
      <p style="margin:16px 0 0;font-size:13px;color:#6b7280;text-align:center;line-height:1.6">
        Cuando un cliente te compre estos productos, el stock se descuenta de tu reserva y vos te quedás con la ganancia completa.
      </p>
    `);

    await transporter.sendMail({
      from:    `"Ventaz" <${process.env.SMTP_FROM_AWS || process.env.SMTP_USER}>`,
      to:      seller.email,
      subject: `📦 Reserva de stock confirmada — Pedido #${order.numero}`,
      html,
    });
  } catch (err) {
    console.error("[email] sendStockReserveConfirmed error:", err.message);
  }
}

// ── Notificación interna: solicitud de muestra → ventaz.oficial@gmail.com ────

export async function notifyVentazSellerRequest(orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT wo.id, wo.numero, wo.total, wo.shipping_amount, wo.seller_id,
              wo.customer_name, wo.customer_email,
              (SELECT json_agg(json_build_object('name', woi.name, 'quantity', woi.quantity, 'unit_price_final', woi.unit_price_final))
               FROM web_order_items woi WHERE woi.web_order_id = wo.id) AS items
       FROM web_orders wo WHERE wo.id = $1`,
      [orderId]
    );
    const order = rows[0];
    if (!order) return;

    const { rows: sellerRows } = await pool.query(
      `SELECT name, email FROM sellers WHERE id = $1`,
      [order.seller_id]
    );
    const seller = sellerRows[0];

    const items  = order.items || [];
    const shipping = Number(order.shipping_amount || 0);

    const itemRows = items.map(i =>
      `<tr>
        <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6">${i.name}</td>
        <td style="padding:10px 12px;font-size:14px;font-weight:600;color:#111827;border-bottom:1px solid #f3f4f6;text-align:right">${fmt(i.unit_price_final)}</td>
      </tr>`
    ).join("");

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#fdf4ff;border:1px solid #e9d5ff;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">🎁</span>
        <span style="font-size:14px;font-weight:600;color:#7e22ce">Solicitud de muestra</span>
      </div>
      <h2 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#111827">Pedido <span style="color:${BRAND}">#${order.numero}</span></h2>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <tr style="background:#f9fafb">
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;width:130px">Campo</td>
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px">Valor</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Vendedor</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${seller?.name || "—"} — ${seller?.email || "—"}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Tipo</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#7e22ce;border-top:1px solid #f3f4f6">Solicitud de muestra (1 unidad)</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Fecha</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}</td>
        </tr>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:left;text-transform:uppercase;letter-spacing:.5px">Producto</th>
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:.5px">Precio</th>
        </tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      ${totalBlock(Number(order.total), shipping)}
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      VENTAZ_INTERNAL,
      subject: `🎁 Solicitud de muestra #${order.numero} — ${seller?.name || order.customer_name || "Vendedor"}`,
      html,
    });
  } catch (err) {
    console.error("[email] notifyVentazSellerRequest error:", err.message);
  }
}

// ── Notificación interna: reserva de stock pagada → ventaz.oficial@gmail.com ──

export async function notifyVentazStockReserve(orderId) {
  try {
    const { rows } = await pool.query(
      `SELECT wo.id, wo.numero, wo.total, wo.seller_id,
              (SELECT json_agg(json_build_object('name', woi.name, 'quantity', woi.quantity, 'unit_price_final', woi.unit_price_final))
               FROM web_order_items woi WHERE woi.web_order_id = wo.id) AS items
       FROM web_orders wo WHERE wo.id = $1`,
      [orderId]
    );
    const order = rows[0];
    if (!order) return;

    const { rows: sellerRows } = await pool.query(
      `SELECT name, email FROM sellers WHERE id = $1`,
      [order.seller_id]
    );
    const seller = sellerRows[0];

    const items = order.items || [];
    const totalQty = items.reduce((s, i) => s + (i.quantity || 0), 0);

    const itemRows = items.map(i =>
      `<tr>
        <td style="padding:10px 12px;font-size:14px;color:#374151;border-bottom:1px solid #f3f4f6">${i.name}</td>
        <td style="padding:10px 12px;font-size:14px;font-weight:600;color:#111827;border-bottom:1px solid #f3f4f6;text-align:center">× ${i.quantity}</td>
        <td style="padding:10px 12px;font-size:14px;font-weight:600;color:#111827;border-bottom:1px solid #f3f4f6;text-align:right">${fmt(i.unit_price_final * i.quantity)}</td>
      </tr>`
    ).join("");

    const html = baseLayout(`
      <div style="display:inline-flex;align-items:center;gap:10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;padding:12px 16px;margin-bottom:24px">
        <span style="font-size:20px">📦</span>
        <span style="font-size:14px;font-weight:600;color:#1d4ed8">Reserva de stock pagada</span>
      </div>
      <h2 style="margin:0 0 20px;font-size:22px;font-weight:700;color:#111827">Pedido <span style="color:${BRAND}">#${order.numero}</span></h2>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <tr style="background:#f9fafb">
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px;width:130px">Campo</td>
          <td style="padding:12px 16px;font-size:12px;font-weight:600;color:#6b7280;text-transform:uppercase;letter-spacing:.5px">Valor</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Vendedor</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${seller?.name || "—"} — ${seller?.email || "—"}</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Tipo</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#1d4ed8;border-top:1px solid #f3f4f6">Reserva de stock (${totalQty} unidad${totalQty !== 1 ? "es" : ""})</td>
        </tr>
        <tr>
          <td style="padding:12px 16px;font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6">Fecha</td>
          <td style="padding:12px 16px;font-size:14px;font-weight:600;color:#111827;border-top:1px solid #f3f4f6">${new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}</td>
        </tr>
      </table>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:20px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:left;text-transform:uppercase;letter-spacing:.5px">Producto</th>
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:center;text-transform:uppercase;letter-spacing:.5px">Cantidad</th>
          <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:.5px">Subtotal</th>
        </tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:14px 18px;text-align:center">
        <p style="margin:0;font-size:14px;color:#166534;font-weight:600">Total pagado: ${fmt(order.total)}</p>
      </div>
    `);

    await transporter.sendMail({
      from:    FROM,
      to:      VENTAZ_INTERNAL,
      subject: `📦 Reserva de stock #${order.numero} — ${seller?.name || "Vendedor"} — ${fmt(order.total)}`,
      html,
    });
  } catch (err) {
    console.error("[email] notifyVentazStockReserve error:", err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────

export async function notifySellerPayoutTransferred(sellerEmail, sellerName, amount, cvu) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const first     = sellerName?.split(" ")[0] || "ahí";
  const fmtAmount = `$${Number(amount || 0).toLocaleString("es-AR", { maximumFractionDigits: 0 })}`;
  const cvuDisplay = cvu ? `${cvu.slice(0, 4)} •••• •••• •••• ${cvu.slice(-4)}` : "—";

  const html = baseLayout(`
    <!-- Ícono de éxito -->
    <div style="text-align:center;margin-bottom:24px">
      <div style="display:inline-flex;align-items:center;justify-content:center;width:64px;height:64px;background:#f0fdf4;border-radius:50%;border:2px solid #bbf7d0">
        <span style="font-size:32px;line-height:1">💸</span>
      </div>
    </div>

    <h2 style="margin:0 0 8px;font-size:22px;font-weight:800;color:#111827;text-align:center">
      ¡Tu transferencia está en camino, ${first}!
    </h2>
    <p style="margin:0 0 28px;font-size:14px;color:#6b7280;text-align:center;line-height:1.6">
      Procesamos tu pago exitosamente. El dinero estará en tu cuenta en las próximas horas.
    </p>

    <!-- Monto destacado -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px">
      <tr>
        <td style="background:linear-gradient(135deg,${BRAND} 0%,${BRAND_D} 100%);border-radius:14px;padding:24px 28px;text-align:center">
          <p style="margin:0 0 4px;font-size:12px;font-weight:700;color:rgba(255,255,255,.75);text-transform:uppercase;letter-spacing:.1em">Monto transferido</p>
          <p style="margin:0;font-size:40px;font-weight:900;color:#fff;letter-spacing:-1px">${fmtAmount}</p>
        </td>
      </tr>
    </table>

    <!-- Detalle -->
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:12px;padding:0;margin-bottom:24px;overflow:hidden">
      <tr>
        <td style="padding:14px 20px;border-bottom:1px solid #e5e7eb">
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:13px;color:#6b7280">Destino (CVU/CBU)</td>
              <td style="font-size:13px;font-weight:700;color:#111827;text-align:right;font-family:monospace">${cvuDisplay}</td>
            </tr>
          </table>
        </td>
      </tr>
      <tr>
        <td style="padding:14px 20px">
          <table width="100%" cellpadding="0" cellspacing="0">
            <tr>
              <td style="font-size:13px;color:#6b7280">Estado</td>
              <td style="text-align:right">
                <span style="display:inline-block;background:#f0fdf4;color:#166534;font-size:12px;font-weight:700;padding:3px 10px;border-radius:99px;border:1px solid #bbf7d0">Transferido ✓</span>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <p style="margin:0 0 24px;font-size:13px;color:#6b7280;line-height:1.65;text-align:center">
      Los tiempos de acreditación dependen de tu banco o billetera virtual.<br/>
      Si tenés alguna consulta, escribinos desde el panel.
    </p>

    <!-- CTA -->
    <table width="100%" cellpadding="0" cellspacing="0">
      <tr>
        <td align="center">
          <a href="${PANEL_URL}/payouts"
             style="display:inline-block;background:${BRAND};color:#fff;font-size:15px;font-weight:700;text-decoration:none;padding:15px 36px;border-radius:10px;letter-spacing:.01em">
            Ver mis cobros →
          </a>
        </td>
      </tr>
    </table>
  `);

  try {
    await transporter.sendMail({
      from:    FROM,
      to:      sellerEmail,
      subject: `💸 Transferencia realizada — ${fmtAmount} en camino a tu cuenta`,
      html,
    });
  } catch (err) {
    console.error("[email] notifySellerPayoutTransferred error:", err.message);
  }
}

// ── Mercado Libre ─────────────────────────────────────────────

export async function sendMlSaleNotification(sellerEmail, { numero, total }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:${BRAND_D}">Nueva venta en Mercado Libre</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      Pedido #${numero} — ${fmt(total)}. El costo se cobra en el corte diario, no hace falta que hagas nada ahora.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/orders" style="display:inline-block;background:${BRAND};color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        Ver mis pedidos →
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: `🛒 Nueva venta en Mercado Libre — Pedido #${numero}`, html });
  } catch (err) {
    console.error("[email] sendMlSaleNotification error:", err.message);
  }
}

// blocking=true cuando esta falla es de la deuda obligatoria (ya venció la ventana de gracia
// del plan) — ahí sí se pausan publicaciones y se bloquea el envío de esos pedidos. Si es la
// deuda no obligatoria (todavía dentro de la gracia), no se bloquea nada, solo se avisa.
export async function sendMlChargeFailedEmail(sellerEmail, { amount, reason, blocking = true }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const consequence = blocking
    ? "Pausamos tus publicaciones en Mercado Libre y no vamos a poder despachar esos pedidos hasta que lo resuelvas."
    : "Todavía estás dentro de tu ventana de gracia, así que por ahora no pasa nada — vamos a reintentar el cobro mañana.";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#dc2626">No pudimos cobrar tus ventas de Mercado Libre</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      Intentamos cobrar ${fmt(amount)} y no pudimos completar el cobro (${reason || "tarjeta rechazada"}).
      ${consequence}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/mercado-libre" style="display:inline-block;background:#dc2626;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        ${blocking ? "Actualizar medio de pago →" : "Ver mi cuenta →"}
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "⚠️ No pudimos cobrar tus ventas de Mercado Libre", html });
  } catch (err) {
    console.error("[email] sendMlChargeFailedEmail error:", err.message);
  }
}

// Se manda cuando el débito automático mensual de la suscripción (Mercado Pago Preapproval)
// se intenta y se rechaza — antes esto no le llegaba a nadie salvo un estado ambiguo
// ("scheduled") en el panel; ahora se avisa apenas se confirma el rechazo real.
export async function sendSubscriptionPaymentFailedEmail(sellerEmail, { planName, amount, reason }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#dc2626">No pudimos cobrar tu suscripción</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      Intentamos debitar ${fmt(amount)} correspondiente a tu <strong>${planName}</strong> y no pudimos completar el cobro${reason ? ` (${reason})` : ""}.
      Entrá a la sección Planes para pagarlo de nuevo o cambiar tu medio de pago — mientras tanto conservás el acceso hasta el final de tu período ya pago.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/subscription" style="display:inline-block;background:#dc2626;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        Ver mi plan →
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "⚠️ No pudimos cobrar tu suscripción de Ventaz", html });
  } catch (err) {
    console.error("[email] sendSubscriptionPaymentFailedEmail error:", err.message);
  }
}

export async function sendMlChargeSuccessEmail(sellerEmail, { amount }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:${BRAND_D}">Cobramos tus ventas de Mercado Libre</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      Te cobramos ${fmt(amount)} correspondiente a tus ventas de Mercado Libre. Tus publicaciones siguen activas
      y tus pedidos van a despacharse con normalidad.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/mercado-libre" style="display:inline-block;background:${BRAND};color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        Ver mi cuenta →
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "✅ Te cobramos tus ventas de Mercado Libre", html });
  } catch (err) {
    console.error("[email] sendMlChargeSuccessEmail error:", err.message);
  }
}

export async function sendMlQuestionNotification(sellerEmail, { itemTitle, questionText }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:${BRAND_D}">Nueva pregunta en Mercado Libre</h2>
    <p style="margin:0 0 6px;font-size:14px;color:#374151"><strong>${itemTitle || "Tu publicación"}</strong></p>
    <p style="margin:0 0 16px;font-size:14px;color:#6b7280;font-style:italic">"${questionText}"</p>
    <p style="margin:0 0 16px;font-size:13px;color:#6b7280">Respondé desde tu cuenta de Mercado Libre.</p>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "❓ Nueva pregunta en Mercado Libre", html });
  } catch (err) {
    console.error("[email] sendMlQuestionNotification error:", err.message);
  }
}

// Se manda cada vez que el bot de IA NO pudo responder una pregunta sola y la dejó esperando
// una respuesta humana (ver mlWebhookController.tryAutoAnswer) — distinto de
// sendMlQuestionNotification (que avisa de CUALQUIER pregunta nueva, la pueda contestar el bot
// o no): este mail es específicamente "hay algo que requiere que vos actúes", así que lleva
// directo al tab de Chats en vez de a Mercado Libre.
export async function sendMlQuestionNeedsHumanNotification(sellerEmail, { itemTitle, questionText }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#d97706">Tenés un mensaje pendiente de contestar</h2>
    <p style="margin:0 0 6px;font-size:14px;color:#374151"><strong>${itemTitle || "Tu publicación"}</strong></p>
    <p style="margin:0 0 16px;font-size:14px;color:#6b7280;font-style:italic">"${questionText}"</p>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      La IA no tenía información suficiente para responder esta pregunta sola, así que le avisamos al comprador que le contestás pronto — pero todavía necesita tu respuesta real.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/mercado-libre?tab=chats" style="display:inline-block;background:#d97706;color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        Responder ahora →
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "⏳ Tenés un mensaje pendiente de contestar", html });
  } catch (err) {
    console.error("[email] sendMlQuestionNeedsHumanNotification error:", err.message);
  }
}

export async function sendMlClaimNotification(sellerEmail, { itemTitle, claimReason }) {
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#dc2626">Reclamo en Mercado Libre</h2>
    <p style="margin:0 0 6px;font-size:14px;color:#374151"><strong>${itemTitle || "Una de tus publicaciones"}</strong></p>
    <p style="margin:0 0 16px;font-size:14px;color:#6b7280">${claimReason || "Revisá el detalle desde tu cuenta de Mercado Libre."}</p>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "⚠️ Reclamo en Mercado Libre", html });
  } catch (err) {
    console.error("[email] sendMlClaimNotification error:", err.message);
  }
}

export async function sendMlReturnNotification(sellerEmail, { amount, mlOrderId, credited }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:${BRAND_D}">Devolución en Mercado Libre</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      Se registró una devolución del pedido #${mlOrderId}.
      ${credited
        ? `Te acreditamos ${fmt(amount)} como saldo disponible en Ventaz — Mercado Libre, para tu próximo cobro.`
        : `Esa venta todavía no se te había cobrado, así que directamente no se te va a cobrar.`}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/mercado-libre" style="display:inline-block;background:${BRAND};color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        Ver mi saldo →
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "↩️ Devolución en Mercado Libre", html });
  } catch (err) {
    console.error("[email] sendMlReturnNotification error:", err.message);
  }
}

// A diferencia de sendMlReturnNotification (el comprador recibió el producto y lo devolvió),
// acá el pedido se canceló antes de concretarse — nunca hubo una entrega que "devolver". Mismo
// mecanismo de reversión de deuda que una devolución, pero el texto tiene que decir lo que
// realmente pasó para no confundir al vendedor.
export async function sendMlCancelledOrderNotification(sellerEmail, { amount, mlOrderId, credited }) {
  const PANEL_URL = process.env.SELLER_APP_URL || "https://ventaz.com.ar";
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:${BRAND_D}">Se canceló una venta de Mercado Libre</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      El pedido #${mlOrderId} se canceló y no se concretó la venta.
      ${credited
        ? `Ya te habíamos cobrado el costo de ese producto — te acreditamos ${fmt(amount)} como saldo disponible en Ventaz — Mercado Libre, para tu próximo cobro.`
        : `Esa venta todavía no se te había cobrado, así que directamente no se te va a cobrar.`}
    </p>
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${PANEL_URL}/mercado-libre" style="display:inline-block;background:${BRAND};color:#fff;font-size:14px;font-weight:700;text-decoration:none;padding:12px 28px;border-radius:9px">
        Ver mi saldo →
      </a>
    </td></tr></table>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "✖️ Se canceló una venta de Mercado Libre", html });
  } catch (err) {
    console.error("[email] sendMlCancelledOrderNotification error:", err.message);
  }
}

// Reembolso PARCIAL de una venta de ML — a diferencia de una devolución total, acá todavía no
// podemos saber ni revertir automáticamente el monto exacto (ver mlReturnsService.handleClaimEvent),
// así que esto es un aviso para que el vendedor lo revise a mano, no una confirmación de saldo.
export async function sendMlPartialRefundNotification(sellerEmail, { mlOrderId, claimId }) {
  const html = baseLayout(`
    <h2 style="margin:0 0 12px;font-size:20px;color:#dc2626">Reembolso parcial en Mercado Libre</h2>
    <p style="margin:0 0 16px;font-size:14px;color:#374151">
      El pedido #${mlOrderId} tuvo un reembolso parcial al comprador (reclamo ${claimId}).
      Todavía no podemos calcular automáticamente cuánto se reembolsó, así que no ajustamos tu saldo solos —
      revisá el reclamo desde tu cuenta de Mercado Libre para confirmar el monto.
    </p>
  `);
  try {
    await transporter.sendMail({ from: FROM, to: sellerEmail, subject: "⚠️ Reembolso parcial en Mercado Libre — revisar a mano", html });
  } catch (err) {
    console.error("[email] sendMlPartialRefundNotification error:", err.message);
  }
}
