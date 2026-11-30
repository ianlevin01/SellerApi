import pool from "../database/db.js";
import { stockCounts } from "../config/stockConfig.js";

const ART = "America/Argentina/Buenos_Aires";

export async function createOAuthState(sellerId) {
  const { rows } = await pool.query(
    `INSERT INTO ml_oauth_states (seller_id) VALUES ($1) RETURNING state`,
    [sellerId]
  );
  return rows[0].state;
}

// Consume el state (lo marca como usado) y retorna el seller_id.
// Falla si ya fue usado o tiene más de 10 minutos.
export async function consumeOAuthState(state) {
  const { rows } = await pool.query(
    `UPDATE ml_oauth_states
     SET used = true
     WHERE state = $1 AND used = false AND created_at > now() - interval '10 minutes'
     RETURNING seller_id`,
    [state]
  );
  return rows[0]?.seller_id || null;
}

export async function upsertConnection(sellerId, { accessToken, refreshToken, expiresAt, mlUserId, mlNickname, siteId }) {
  await pool.query(
    `INSERT INTO ml_connections (seller_id, access_token, refresh_token, token_expires_at, ml_user_id, ml_nickname, site_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (seller_id) DO UPDATE SET
       access_token     = EXCLUDED.access_token,
       refresh_token    = EXCLUDED.refresh_token,
       token_expires_at = EXCLUDED.token_expires_at,
       ml_user_id       = EXCLUDED.ml_user_id,
       ml_nickname      = EXCLUDED.ml_nickname,
       site_id          = EXCLUDED.site_id,
       updated_at       = now()`,
    [sellerId, accessToken, refreshToken, expiresAt, mlUserId, mlNickname, siteId || "MLA"]
  );
}

// ml_user_id IS NOT NULL es la señal real de "conectado" — la fila puede seguir existiendo
// después de un disconnect (ver deleteConnection) solo para no perder la tarjeta guardada.
export async function getConnection(sellerId) {
  const { rows } = await pool.query(
    `SELECT id, seller_id, token_expires_at, ml_user_id, ml_nickname, site_id, updated_at
     FROM ml_connections WHERE seller_id = $1 AND ml_user_id IS NOT NULL`,
    [sellerId]
  );
  return rows[0] || null;
}

// Elegibilidad cacheada para el modelo "User Products" (precio por variante) — se guarda en la
// misma fila de ml_connections porque es un dato de LA CUENTA de ML conectada, no del seller
// en sí (ver deleteConnection: se resetea al desconectar, no debe sobrevivir a un cambio de
// cuenta).
export async function getConnectionVariantEligibility(sellerId) {
  const { rows } = await pool.query(
    `SELECT user_product_seller, user_product_checked_at
     FROM ml_connections WHERE seller_id = $1 AND ml_user_id IS NOT NULL`,
    [sellerId]
  );
  return rows[0] || null;
}

export async function updateVariantEligibility(sellerId, { eligible, checkedAt }) {
  await pool.query(
    `UPDATE ml_connections SET user_product_seller = $1, user_product_checked_at = $2 WHERE seller_id = $3`,
    [eligible, checkedAt, sellerId]
  );
}

export async function getConnectionByMlUserId(mlUserId) {
  const { rows } = await pool.query(
    `SELECT * FROM ml_connections WHERE ml_user_id = $1`,
    [String(mlUserId)]
  );
  return rows[0] || null;
}

export async function getConnectionWithToken(sellerId) {
  const { rows } = await pool.query(
    `SELECT * FROM ml_connections WHERE seller_id = $1 AND ml_user_id IS NOT NULL`,
    [sellerId]
  );
  return rows[0] || null;
}

export async function updateTokens(sellerId, { accessToken, refreshToken, expiresAt }) {
  await pool.query(
    `UPDATE ml_connections
     SET access_token = $1, refresh_token = $2, token_expires_at = $3, updated_at = now()
     WHERE seller_id = $4`,
    [accessToken, refreshToken, expiresAt, sellerId]
  );
}

// Solo limpia los datos de la conexión OAuth con Mercado Libre — NUNCA borra la fila entera,
// porque ahí también viven mp_customer_id/mp_card_id/etc. (la tarjeta guardada del seller,
// que es independiente de qué cuenta de ML esté conectada en un momento dado). Un DELETE acá
// hacía que reconectar con otra cuenta de ML obligara a volver a cargar la tarjeta de cero.
export async function deleteConnection(sellerId) {
  await pool.query(
    `UPDATE ml_connections
     SET access_token = NULL, refresh_token = NULL, token_expires_at = NULL,
         ml_user_id = NULL, ml_nickname = NULL, site_id = NULL, updated_at = now(),
         user_product_seller = NULL, user_product_checked_at = NULL
     WHERE seller_id = $1`,
    [sellerId]
  );
}

// ── Combos de ML ───────────────────────────────────────────────

// A diferencia de los combos de tienda (page_combos), no llevan nombre elegido por el
// vendedor ni fotos propias — se arma un nombre a partir de los productos y las fotos se
// completan automáticamente al publicar (ver mlListingService.publishCombo).
export async function createCombo(sellerId, products) {
  const displayName = products.map(p => `${p.quantity > 1 ? `${p.quantity}× ` : ""}${p.name}`).join(" + ");
  const { rows } = await pool.query(
    `INSERT INTO ml_combos (seller_id, name) VALUES ($1, $2) RETURNING id`,
    [sellerId, displayName]
  );
  const comboId = rows[0].id;
  for (const p of products) {
    await pool.query(
      `INSERT INTO ml_combo_products (ml_combo_id, product_id, quantity) VALUES ($1, $2, $3)`,
      [comboId, p.productId, Math.max(1, p.quantity || 1)]
    );
  }
  return comboId;
}

export async function isComboOwned(comboId, sellerId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM ml_combos WHERE id = $1 AND seller_id = $2`,
    [comboId, sellerId]
  );
  return rows.length > 0;
}

// Productos del combo con su costo/peso/volumen/stock disponible — todo lo necesario para
// armar la publicación (precio piso, dimensiones de envío, stock, fotos).
// Búsqueda liviana de productos del catálogo para autocompletar la calculadora de ML (peso y
// costo real en vez de cargarlos a mano) — mismo criterio de mlListingService.publishProduct,
// que tampoco filtra por vendedor (cualquier producto activo del catálogo se puede publicar).
export async function searchProductsForListing(search) {
  const { rows } = await pool.query(
    `SELECT id, name, costo_usd, weight_grams, volume_cm3
     FROM products WHERE active = true AND name ILIKE $1
     ORDER BY name LIMIT 10`,
    [`%${search}%`]
  );
  return rows;
}

// Búsqueda de productos para el modal de "vincular publicación" — a diferencia de
// searchProductsForListing (pensada para la calculadora, sin foto), acá el vendedor necesita
// ver una miniatura para confirmar que está eligiendo el producto correcto.
export async function searchProductsForLinking(search) {
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.code AS sku,
            (SELECT key FROM product_images WHERE product_id = p.id ORDER BY created_at LIMIT 1) AS image_key
     FROM products p WHERE p.active = true AND p.name ILIKE $1
     ORDER BY p.name LIMIT 10`,
    [`%${search}%`]
  );
  return rows;
}

export async function getComboProducts(comboId) {
  const { rows } = await pool.query(
    `SELECT cp.product_id, cp.quantity, p.name, p.description, p.costo_usd, p.weight_grams, p.volume_cm3,
            GREATEST(0, COALESCE((SELECT SUM(s.quantity) FROM stock s WHERE s.product_id = p.id AND ${stockCounts("s")}), 0)
              - COALESCE(p.stock_reserva, 0)) AS available_stock
     FROM ml_combo_products cp
     JOIN products p ON p.id = cp.product_id
     WHERE cp.ml_combo_id = $1
     ORDER BY cp.id`,
    [comboId]
  );
  return rows;
}

export async function getComboName(comboId) {
  const { rows } = await pool.query(`SELECT name FROM ml_combos WHERE id = $1`, [comboId]);
  return rows[0]?.name || null;
}

// Reemplaza las cantidades del combo — se usa desde el modal de publicar cuando el vendedor
// ajusta cuántas unidades de cada producto van en el combo antes de publicarlo.
export async function updateComboProducts(comboId, products) {
  await pool.query(`DELETE FROM ml_combo_products WHERE ml_combo_id = $1`, [comboId]);
  for (const p of products) {
    await pool.query(
      `INSERT INTO ml_combo_products (ml_combo_id, product_id, quantity) VALUES ($1, $2, $3)`,
      [comboId, p.productId, Math.max(1, p.quantity || 1)]
    );
  }
  const displayName = products.map(p => `${p.quantity > 1 ? `${p.quantity}× ` : ""}${p.name || ""}`).join(" + ");
  if (displayName.trim()) {
    await pool.query(`UPDATE ml_combos SET name = $1 WHERE id = $2`, [displayName, comboId]);
  }
}

// ── Listings ─────────────────────────────────────────────────

// Cada publish() crea un ítem nuevo en ML (mlItemId nuevo siempre) — nunca es un "update" de
// una fila existente. Un mismo producto puede tener varias filas: de distintos vendedores
// (catálogo compartido) o del mismo vendedor publicando el mismo producto más de una vez con
// distinto precio/cuotas. ml_item_id (no product_id) es lo único que identifica una publicación.
// Una publicación representa un producto (productId) O un combo (comboId), nunca los dos.
// ml_account_id/ml_account_nickname son una FOTO de qué cuenta de ML estaba conectada al
// momento de publicar — necesario porque ml_connections guarda una sola cuenta por vendedor
// (se pisa si reconecta otra distinta), así que sin esta foto no habría forma de saber
// después con qué cuenta se publicó cada cosa si el vendedor alternó entre varias.
export async function createListing(sellerId, {
  productId, comboId, mlItemId, categoryId, status, permalink, price, mlCategoryId, attributes, shippingFree, mlAccountId, mlAccountNickname,
  mlFamilyId, variantAttributeId, variantAttributeName, variantValue, isVariantRoot, publishedAsFamily, catalogProductId,
}) {
  const { rows } = await pool.query(
    `INSERT INTO ml_listings (
       seller_id, product_id, ml_combo_id, ml_item_id, category_id, status, permalink, price, ml_category_id, attributes, shipping_free, ml_account_id, ml_account_nickname,
       ml_family_id, variant_attribute_id, variant_attribute_name, variant_value, is_variant_root, published_as_family, catalog_product_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
     RETURNING *`,
    [sellerId, productId || null, comboId || null, mlItemId, categoryId || null, status || "active", permalink || null,
     price ?? null, mlCategoryId || null, JSON.stringify(attributes || []), !!shippingFree, mlAccountId || null, mlAccountNickname || null,
     mlFamilyId || null, variantAttributeId || null, variantAttributeName || null, variantValue || null,
     !!isVariantRoot, publishedAsFamily ?? null, catalogProductId || null]
  );
  return rows[0];
}

// Como getListingByMlItemId, pero con dueño verificado — a diferencia de pause/reactivate (que
// ya vienen de mucho antes y confían en que ML rechace un ml_item_id ajeno), esta es una
// mutación nueva y no hay razón para heredar ese mismo criterio menos estricto.
export async function getListingForVariants(mlItemId, sellerId) {
  const { rows } = await pool.query(
    `SELECT * FROM ml_listings WHERE ml_item_id = $1 AND seller_id = $2`,
    [mlItemId, sellerId]
  );
  return rows[0] || null;
}

// Taguea la fila raíz cuando se une a una familia por primera vez (antes no tenía
// variant_value/ml_family_id porque era una publicación suelta) — no toca nada más de la fila.
export async function setListingVariantInfo(mlItemId, { mlFamilyId, variantAttributeId, variantAttributeName, variantValue }) {
  await pool.query(
    `UPDATE ml_listings
     SET ml_family_id = $1, variant_attribute_id = $2, variant_attribute_name = $3, variant_value = $4,
         is_variant_root = true, updated_at = now()
     WHERE ml_item_id = $5`,
    [mlFamilyId || null, variantAttributeId, variantAttributeName, variantValue, mlItemId]
  );
}

export async function updateListingStatus(mlItemId, status, pauseReason = null) {
  await pool.query(
    `UPDATE ml_listings SET status = $1, pause_reason = $2, updated_at = now() WHERE ml_item_id = $3`,
    [status, status === "active" ? null : pauseReason, mlItemId]
  );
}

export async function setAllListingsStatus(sellerId, status, pauseReason = null) {
  const { rows } = await pool.query(
    `UPDATE ml_listings SET status = $1, pause_reason = $2, updated_at = now()
     WHERE seller_id = $3 AND status != 'closed' RETURNING ml_item_id`,
    [status, pauseReason, sellerId]
  );
  return rows.map(r => r.ml_item_id);
}

export async function countActiveListings(sellerId) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM ml_listings WHERE seller_id = $1 AND status = 'active'`,
    [sellerId]
  );
  return rows[0].count;
}

// Al vencer la prueba gratis o el plan pago, se pausan las publicaciones que estén activas EN
// ESE MOMENTO — a propósito no toca las que ya estaban pausadas por otra razón (stock, cobro
// fallido, manual), así al reactivar no se les pisa su verdadero motivo de pausa.
export async function pauseListingsForPlanExpiration(sellerId) {
  const { rows } = await pool.query(
    `UPDATE ml_listings SET status = 'paused', pause_reason = 'plan_expired', updated_at = now()
     WHERE seller_id = $1 AND status = 'active' RETURNING ml_item_id`,
    [sellerId]
  );
  return rows.map(r => r.ml_item_id);
}

// Al pagar/renovar, solo reactiva las que se pausaron automáticamente por vencimiento de plan
// — las pausadas por stock/cobro/manual quedan como están.
export async function reactivateListingsAfterPlanRenewal(sellerId) {
  const { rows } = await pool.query(
    `UPDATE ml_listings SET status = 'active', pause_reason = NULL, updated_at = now()
     WHERE seller_id = $1 AND status = 'paused' AND pause_reason = 'plan_expired' RETURNING ml_item_id`,
    [sellerId]
  );
  return rows.map(r => r.ml_item_id);
}

// Al cobrar bien la deuda obligatoria (en el corte diario o con el botón de pago manual), solo
// reactiva las que se habían pausado por esa razón puntual — las pausadas por stock/plan/manual
// quedan como están.
export async function reactivateListingsAfterChargeSuccess(sellerId) {
  const { rows } = await pool.query(
    `UPDATE ml_listings SET status = 'active', pause_reason = NULL, updated_at = now()
     WHERE seller_id = $1 AND status = 'paused' AND pause_reason = 'charge_failed' RETURNING ml_item_id`,
    [sellerId]
  );
  return rows.map(r => r.ml_item_id);
}

// Listings activos con su stock físico disponible — para el job de auto-pause por stock.
// Trae todo lo necesario para decidir si hay que pausar/reactivar cada publicación de ML
// por stock, y para el mail correspondiente. El stock "efectivo" de un seller es su propia
// reserva (garantizada solo para él) más lo que quede del pool compartido sin reservar por
// nadie — así un seller con reserva propia no se ve afectado por el consumo de otros.
// sellers.ml_stock_sync_disabled excluye por completo al seller de acá — mlStockSync.js nunca
// llega a ver (ni pisar) el stock de sus publicaciones.
export async function getActiveListingsWithStock() {
  const { rows } = await pool.query(
    `SELECT l.seller_id, l.ml_item_id, l.product_id, l.status, l.pause_reason, l.permalink,
            p.name AS product_name, p.code AS product_code, p.costo_usd, p.active AS product_active,
            s.email AS seller_email, s.name AS seller_name,
            COALESCE((SELECT ssr.quantity FROM seller_stock_reserves ssr
                      WHERE ssr.seller_id = l.seller_id AND ssr.product_id = l.product_id), 0) AS seller_own_reserve,
            GREATEST(0,
              GREATEST(0, COALESCE((SELECT SUM(s2.quantity) FROM stock s2 WHERE s2.product_id = l.product_id AND ${stockCounts("s2")}), 0)
                - COALESCE(p.stock_reserva, 0))
              - COALESCE((SELECT SUM(ssr2.quantity) FROM seller_stock_reserves ssr2 WHERE ssr2.product_id = l.product_id), 0)
            ) AS shared_available,
            COALESCE((SELECT cfg.cotizacion_dolar FROM price_config cfg WHERE cfg.negocio_id = '00000000-0000-0000-0000-000000000001' LIMIT 1), 0) AS cotizacion
     FROM ml_listings l
     JOIN products p ON p.id = l.product_id
     JOIN sellers s  ON s.id = l.seller_id
     WHERE l.status IN ('active', 'paused') AND s.ml_stock_sync_disabled = false`
  );
  return rows.map(r => ({
    ...r,
    available_stock: Number(r.seller_own_reserve) + Number(r.shared_available),
  }));
}

// Publicaciones de COMBOS de ML activas/pausadas — separado de getActiveListingsWithStock()
// porque un combo no tiene product_id propio (JOIN directo con products lo descartaría). El
// stock disponible de cada producto se calcula acá con la misma fórmula simple que ya usa
// mlRepository.getComboProducts()/mlListingService.publishCombo (no la versión "aware" de
// reservas de otros sellers que usa getActiveListingsWithStock — se mantiene consistente con
// lo que el vendedor vio al publicar el combo).
export async function getActiveComboListings() {
  const { rows } = await pool.query(
    `SELECT l.seller_id, l.ml_item_id, l.ml_combo_id, l.status, l.pause_reason, l.permalink,
            c.name AS combo_name,
            s.email AS seller_email, s.name AS seller_name,
            NOT EXISTS (
              SELECT 1 FROM ml_combo_products mcp
              JOIN products p2 ON p2.id = mcp.product_id
              WHERE mcp.ml_combo_id = c.id AND p2.active = false
            ) AS product_active,
            COALESCE((SELECT cfg.cotizacion_dolar FROM price_config cfg WHERE cfg.negocio_id = '00000000-0000-0000-0000-000000000001' LIMIT 1), 0) AS cotizacion
     FROM ml_listings l
     JOIN ml_combos c ON c.id = l.ml_combo_id
     JOIN sellers s  ON s.id = l.seller_id
     WHERE l.status IN ('active', 'paused') AND s.ml_stock_sync_disabled = false`
  );
  return rows;
}

// Por ml_item_id, no por product_id — un mismo producto puede tener varias publicaciones
// (de distintos vendedores, o del mismo vendedor con distinto precio/cuotas) y cada una
// puede tener su propio precio/categoría, así que hay que identificar la publicación exacta.
export async function getListingByMlItemId(mlItemId) {
  const { rows } = await pool.query(
    `SELECT * FROM ml_listings WHERE ml_item_id = $1`,
    [mlItemId]
  );
  return rows[0] || null;
}

// Para el modal de "vincular publicación" — de una tanda de ml_item_id traídos en vivo desde
// ML, marca cuáles ya están registrados acá y con qué producto, en una sola consulta en vez de
// una por ítem.
export async function getListingsByItemIds(sellerId, mlItemIds) {
  if (!mlItemIds.length) return [];
  const { rows } = await pool.query(
    `SELECT l.ml_item_id, l.product_id, l.ml_combo_id, p.name AS product_name
     FROM ml_listings l
     LEFT JOIN products p ON p.id = l.product_id
     WHERE l.seller_id = $1 AND l.ml_item_id = ANY($2::text[])`,
    [sellerId, mlItemIds]
  );
  return rows;
}

// Reasigna el producto vinculado a una publicación ya registrada — scoped por seller_id (a
// diferencia de assignMlOrderItemProduct en adminRepository.js, esto lo dispara el propio
// vendedor, así que el WHERE tiene que confirmar que la publicación es suya).
export async function updateListingProduct(sellerId, mlItemId, productId) {
  const { rows } = await pool.query(
    `UPDATE ml_listings SET product_id = $1, updated_at = now() WHERE ml_item_id = $2 AND seller_id = $3 RETURNING *`,
    [productId, mlItemId, sellerId]
  );
  return rows[0] || null;
}

// Estados que representan una venta real y confirmada — mismo criterio que CONFIRMED en
// mlStatsRepository.js (KPIs de Estadísticas). Sin este filtro, net_revenue_total contaría
// pedidos pendientes/cancelados/rechazados como si ya hubieran generado ganancia real.
const CONFIRMED_ORDER_COLORS = ["paid", "packaged", "shipped"];

export async function getListingsBySeller(sellerId) {
  const { rows } = await pool.query(
    `SELECT l.*, p.name AS product_name, p.code AS sku, p.costo_usd,
            (SELECT key FROM product_images WHERE product_id = p.id ORDER BY created_at LIMIT 1) AS image_key,
            GREATEST(0, COALESCE((SELECT SUM(s.quantity) FROM stock s WHERE s.product_id = p.id AND ${stockCounts("s")}), 0)
              - COALESCE(p.stock_reserva, 0)) AS available_stock,
            -- Por ml_item_id, NO por product_id: si el mismo producto tiene más de una
            -- publicación, filtrar por product_id sumaba las ventas de TODAS esas publicaciones
            -- en cada una de ellas (confirmado con datos reales: un producto con 6 publicaciones
            -- mostraba el total de las 6 en cada una, en vez del número real de cada una).
            -- Mismo filtro de color que net_revenue_total de abajo — antes no lo tenía, así que
            -- un pedido cancelado/rechazado sumaba acá como "vendida" sin aportar nada a la
            -- ganancia, desalineando los dos números (confirmado: la causa de que "Ganancia
            -- total" pareciera no coincidir con Costo/Recibís × vendidas en publicaciones con
            -- ventas canceladas).
            COALESCE((
              SELECT SUM(woi.quantity) FROM web_order_items woi
              JOIN web_orders wo ON wo.id = woi.web_order_id
              WHERE woi.ml_item_id = l.ml_item_id AND wo.seller_id = l.seller_id AND wo.channel = 'mercadolibre'
                AND wo.color = ANY($2::text[])
            ), 0) AS units_sold,
            -- Plata real recibida (precio de venta menos la comisión real que cobró ML), suma
            -- de TODAS las ventas confirmadas de esta publicación puntual — no es una estimación
            -- a partir del precio actual como el "Recibís" del box de fees (ver mlController.
            -- getListingStats), es lo que efectivamente entró por esta publicación hasta ahora.
            COALESCE((
              SELECT SUM(woi.unit_price * woi.quantity) - SUM(COALESCE(woi.ml_sale_fee, 0) * woi.quantity)
              FROM web_order_items woi
              JOIN web_orders wo ON wo.id = woi.web_order_id
              WHERE woi.ml_item_id = l.ml_item_id AND wo.seller_id = l.seller_id AND wo.channel = 'mercadolibre'
                AND wo.color = ANY($2::text[])
            ), 0) AS net_revenue_total,
            mc.name AS combo_name
     FROM ml_listings l
     LEFT JOIN products p ON p.id = l.product_id
     LEFT JOIN ml_combos mc ON mc.id = l.ml_combo_id
     WHERE l.seller_id = $1
     ORDER BY l.updated_at DESC`,
    [sellerId, CONFIRMED_ORDER_COLORS]
  );

  const comboIds = rows.filter(r => r.ml_combo_id).map(r => r.ml_combo_id);
  if (comboIds.length === 0) return rows;

  const comboDetails = await getComboDisplayDetails(comboIds);
  return rows.map(r => {
    if (!r.ml_combo_id) return r;
    const d = comboDetails.get(r.ml_combo_id);
    return {
      ...r,
      product_name: r.combo_name,
      sku: `Combo (${d?.count || 0} productos)`,
      image_key: d?.imageKey || null,
      available_stock: d?.availableStock ?? 0,
      units_sold: d?.unitsSold ?? 0,
      costo_usd: d?.unitCostUsd ?? null,
    };
  });
}

// Datos "de vidriera" de un combo para la lista de publicaciones — imagen representativa,
// stock disponible (limitado por el producto que primero se agota, según cuántos hacen falta
// de cada uno) y una estimación de unidades vendidas (aproximada, usando el primer producto
// del combo como referencia — mismo nivel de precisión que ya se acepta para productos sueltos
// cuando un mismo producto tiene más de una publicación).
async function getComboDisplayDetails(comboIds) {
  const { rows } = await pool.query(
    `SELECT cp.ml_combo_id, cp.product_id, cp.quantity, p.name, p.costo_usd,
            (SELECT key FROM product_images WHERE product_id = p.id ORDER BY created_at LIMIT 1) AS image_key,
            GREATEST(0, COALESCE((SELECT SUM(s.quantity) FROM stock s WHERE s.product_id = p.id AND ${stockCounts("s")}), 0)
              - COALESCE(p.stock_reserva, 0)) AS product_available_stock,
            -- Mismo filtro de color que units_sold/net_revenue_total de getListingsBySeller —
            -- sin esto un pedido cancelado/rechazado sumaba igual acá.
            COALESCE((
              SELECT SUM(woi.quantity) FROM web_order_items woi
              JOIN web_orders wo ON wo.id = woi.web_order_id
              WHERE woi.product_id = cp.product_id AND wo.seller_id = mc.seller_id AND wo.channel = 'mercadolibre'
                AND wo.color = ANY($2::text[])
            ), 0) AS product_units_sold
     FROM ml_combo_products cp
     JOIN ml_combos mc ON mc.id = cp.ml_combo_id
     JOIN products p ON p.id = cp.product_id
     WHERE cp.ml_combo_id = ANY($1::uuid[])
     ORDER BY cp.id`,
    [comboIds, CONFIRMED_ORDER_COLORS]
  );

  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.ml_combo_id)) map.set(row.ml_combo_id, []);
    map.get(row.ml_combo_id).push(row);
  }

  const result = new Map();
  for (const [comboId, products] of map) {
    result.set(comboId, {
      count: products.length,
      imageKey: products.find(p => p.image_key)?.image_key || null,
      availableStock: Math.min(...products.map(p => Math.floor(Number(p.product_available_stock) / (p.quantity || 1)))),
      unitsSold: Math.floor(Number(products[0].product_units_sold) / (products[0].quantity || 1)),
      // Costo crudo en USD del combo entero (suma de cada miembro × su cantidad, sin margen
      // todavía) — el margen/plan/override se aplica una sola vez, después, en
      // mlListingService.getListings, con la misma fórmula que un producto suelto.
      unitCostUsd: products.reduce((sum, p) => sum + Number(p.costo_usd || 0) * (p.quantity || 1), 0),
    });
  }
  return result;
}

// Resumen agregado para la pestaña "Resumen" — evita que el vendedor tenga que abrir
// cada publicación para saber si algo necesita atención.
export async function getSummary(sellerId) {
  const { rows } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'active')::int  AS active_count,
       COUNT(*) FILTER (WHERE status = 'paused')::int  AS paused_count,
       COUNT(*) FILTER (WHERE status = 'paused' AND pause_reason = 'charge_failed')::int AS error_count,
       COUNT(*) FILTER (WHERE status = 'paused' AND pause_reason = 'stock')::int AS stock_paused_count,
       COUNT(*)::int AS total_count
     FROM ml_listings WHERE seller_id = $1`,
    [sellerId]
  );

  const { rows: salesRows } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE (created_at AT TIME ZONE '${ART}')::date = (now() AT TIME ZONE '${ART}')::date)::int AS sales_today,
       MAX(created_at) AS last_sale_at
     FROM web_orders WHERE seller_id = $1 AND channel = 'mercadolibre'`,
    [sellerId]
  );

  return { ...rows[0], ...salesRows[0] };
}

export async function deleteListing(mlItemId) {
  await pool.query(`DELETE FROM ml_listings WHERE ml_item_id = $1`, [mlItemId]);
}
