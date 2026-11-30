import pool from "../database/db.js";
import { stockCounts } from "../config/stockConfig.js";
import * as repo from "./mlRepository.js";
import { getValidToken } from "./mlTokenService.js";
import * as svc from "./mlService.js";
import { signKey, getBuffer, uploadBuffer } from "../utils/s3Client.js";
import { getCotizacion } from "../payouts/payoutsRepository.js";
import { getSellerPlatformPct, shownCostWithOverride } from "../utils/pricing.js";
import { getSellerPlan, getPlanMlListingLimit } from "../utils/sellerPlan.js";
import * as imagesService from "../images/imagesService.js";
import { estimateAndSaveDimensions } from "../products/productDimensionsService.js";

// Precio mínimo al que se puede publicar en ML — mismo costo que Ventaz necesita recuperar
// (ver mlWebhookController.js, misma fórmula). TODO: usar ventas reales del seller para el
// tier de platformPct en vez de asumir siempre el tier base.
// Pasa el plan del seller a calcShownCost — antes esto siempre usaba el factor de "inicial"
// (sin descuento) sin importar si el seller pagaba Pro/Max, que sí aplica ese descuento del
// lado de la tienda propia.
export async function getPriceFloor(sellerId, productId) {
  const { rows } = await pool.query(`SELECT costo_usd FROM products WHERE id = $1 AND active = true`, [productId]);
  if (!rows[0]) { const e = new Error("Producto no encontrado"); e.status = 404; throw e; }
  const [cotizacion, { plan_id, ml_cost_markup_pct }] = await Promise.all([getCotizacion(), getSellerPlan(sellerId)]);
  const platformPct = getSellerPlatformPct(0);
  return shownCostWithOverride(rows[0].costo_usd, cotizacion, platformPct, plan_id, ml_cost_markup_pct);
}

// Peso/volumen para pedir el costo de envío en el wizard de publicar (el listado de productos
// de ecommerce que alimenta el catálogo de ML no trae estos dos campos).
// Mismo fallback que getProductForListing/publishCombo: si todavía no están cargados, se
// estiman acá — sin esto, la vista previa de precio mostraba "No calculado" en productos sin
// dimensiones aunque la publicación real sí los iba a estimar un paso después.
export async function getProductShippingInfo(productId) {
  const { rows } = await pool.query(`SELECT weight_grams, volume_cm3 FROM products WHERE id = $1`, [productId]);
  let weightGrams = Number(rows[0]?.weight_grams || 0);
  let volumeCm3   = Number(rows[0]?.volume_cm3 || 0);
  if (!weightGrams || !volumeCm3) {
    const estimated = await estimateAndSaveDimensions(productId).catch(err => {
      console.error("[ml] no se pudo estimar dimensiones para", productId, err.message);
      return null;
    });
    if (estimated) {
      weightGrams = estimated.weightGrams;
      volumeCm3   = estimated.volumeCm3;
    }
  }
  return { weightGrams, volumeCm3 };
}

// Para la calculadora: buscar productos reales del catálogo por nombre y devolver ya
// resuelto el peso/volumen y el costo total (mismo cálculo que getPriceFloor), para que el
// vendedor solo tenga que cargar precio/envío/cuotas.
export async function searchProductsForCalculator(sellerId, search) {
  if (!search || search.trim().length < 2) return [];
  const [rows, cotizacion, { plan_id, ml_cost_markup_pct }] = await Promise.all([
    repo.searchProductsForListing(search.trim()),
    getCotizacion(),
    getSellerPlan(sellerId),
  ]);
  const platformPct = getSellerPlatformPct(0);
  return rows.map(p => ({
    id: p.id,
    name: p.name,
    weightGrams: Number(p.weight_grams || 0),
    volumeCm3:   Number(p.volume_cm3 || 0),
    priceFloor:  shownCostWithOverride(p.costo_usd, cotizacion, platformPct, plan_id, ml_cost_markup_pct),
  }));
}

async function getProductForListing(productId) {
  const { rows } = await pool.query(
    `SELECT p.id, p.code, p.name, p.description, p.costo_usd, p.weight_grams, p.volume_cm3,
            GREATEST(0, COALESCE((SELECT SUM(s.quantity) FROM stock s WHERE s.product_id = p.id AND ${stockCounts("s")}), 0)
              - COALESCE(p.stock_reserva, 0)) AS available_stock
     FROM products p WHERE p.id = $1 AND p.active = true`,
    [productId]
  );
  const product = rows[0];
  if (!product) return null;
  // Sin peso/volumen, ML rechaza la publicación pidiendo SELLER_PACKAGE_HEIGHT/WIDTH/LENGTH/
  // WEIGHT (ver fillMissingPackageDimensions) — en vez de mostrarle ese error al vendedor, se
  // estima acá mismo (misma IA que el backfill masivo, scripts/inferDimensions.js) y se sigue.
  if (!product.weight_grams || !product.volume_cm3) {
    const estimated = await estimateAndSaveDimensions(productId).catch(err => {
      console.error("[ml] no se pudo estimar dimensiones para", productId, err.message);
      return null;
    });
    if (estimated) {
      product.weight_grams = estimated.weightGrams;
      product.volume_cm3   = estimated.volumeCm3;
    }
  }
  return product;
}

// ML pide "LxWxHcm,pesoGramos" — solo tenemos el volumen total, no los 3 lados por separado,
// así que aproximamos con un cubo (raíz cúbica del volumen). Es una aproximación, no exacta:
// si en algún momento se cargan largo/ancho/alto reales por producto, reemplazar esto por eso.
export function estimateShippingDimensions(weightGrams, volumeCm3) {
  if (!weightGrams || !volumeCm3) return null;
  const side = Math.max(1, Math.round(Math.cbrt(volumeCm3)));
  return `${side}x${side}x${side},${Math.round(weightGrams)}`;
}

// Sube una imagen nueva (elegida por el vendedor al momento de publicar, todavía no existe
// en S3) — primero intenta subirla directo a la API de Pictures de ML (rápido, sincrónico) y
// si falla (el endpoint /pictures/items/upload está bloqueado por PolicyAgent para algunas
// cuentas) cae a subirla a nuestro S3 y mandarla como URL firmada, mismo patrón híbrido que
// ya usa buildPictureRef() para las imágenes que el producto ya tenía guardadas.
// Devuelve una referencia lista para el array `pictures` de createItem: { id } o { source }.
export async function uploadPictureForSeller(sellerId, file) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  try {
    const pictureId = await svc.uploadPicture(token, file.buffer, file.originalname, file.mimetype);
    return { ref: { id: pictureId } };
  } catch (err) {
    console.warn(`[ml] no se pudo subir imagen nueva directo a ML, cae a S3 + source URL:`, err.message);
    const key = `ml-uploads/${sellerId}/${Date.now()}-${file.originalname}`;
    const url = await uploadBuffer(key, file.buffer, file.mimetype);
    if (!url) { const e = new Error("No se pudo subir la imagen"); e.status = 502; throw e; }
    return { ref: { source: url } };
  }
}

function mimeFromKey(key) {
  const ext = key.split(".").pop()?.toLowerCase();
  return { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" }[ext] || "image/jpeg";
}

// Para cada imagen ya existente en S3, intenta subirla DIRECTO a ML (rápido, sincrónico,
// confirmado al toque) y solo si eso falla cae a mandarla como URL firmada (`source`) —
// ese segundo camino funciona, pero ML la descarga de forma asincrónica y puede quedar la
// publicación un rato en "picture_download_pending" hasta que la procesan del todo.
async function buildPictureRef(token, key) {
  try {
    const buffer = await getBuffer(key);
    const pictureId = await svc.uploadPicture(token, buffer, key.split("/").pop(), mimeFromKey(key));
    return { id: pictureId };
  } catch (err) {
    console.warn(`[ml] no se pudo subir "${key}" directo a ML, cae a source URL:`, err.message);
    const url = await signKey(key);
    return url ? { source: url } : null;
  }
}

// Depósito real de Ventaz — de donde salen físicamente los pedidos, sin importar qué vendedor
// aparece como dueño de la publicación en ML. Reusa el mismo CP que ya se usaba para cotizar
// Correo Argentino (MICORREO_ORIGIN_CP) en vez de duplicar el dato en otro lado. Si el depósito
// cambia de dirección en el futuro, estas dos variables (o el .env) son lo único que hay que tocar.
const WAREHOUSE_ZIP     = String(process.env.MICORREO_ORIGIN_CP || "1028").match(/\d{4}/)?.[0] || "1028";
const WAREHOUSE_ADDRESS = process.env.ML_WAREHOUSE_ADDRESS || "Teniente Juan Domingo Perón 2263";
// Comparamos por CIUDAD, no por código postal, cuando el dato sale de un envío real (ver
// getSenderAddressFromLastCorreoSale): confirmado contra un shipment real (26/8) que ML
// devuelve el zip_code y la calle/altura de sender_address enmascarados como "XXXXXXX" para
// nuestra app — mismo bloqueo de fondo que /users/{id}/addresses, solo que acá en vez de un 403
// llega la respuesta con esos campos tapados. city.name y state.name SÍ vienen reales (son
// clasificación geográfica, no ubicación exacta), así que la comparación se hace con eso.
const WAREHOUSE_CITY_NAME = process.env.ML_WAREHOUSE_CITY || "Balvanera";
// Pantalla real de Mercado Libre para editar los domicilios de despacho del vendedor (no un
// artículo de ayuda).
const ML_ADDRESS_HELP_URL = "https://vendedores.mercadolibre.com.ar/addresses/seller/hub/actionable";
// Pantalla de Mercado Libre para completar los datos de cuenta (identidad/KYC) pendientes que
// bloquean la publicación — "seller.unable_to_list" persistente (tras el reintento de abajo)
// resultó ser, en la práctica, justamente esto: datos de la cuenta sin completar del lado de ML.
const ML_KYC_URL = "https://www.mercadolibre.com.ar/kyc?initiative=supply-communications&congrats=true&landing=true";

// Mercado Libre manda "XXXXXXX" (o similar) en vez del valor real para los campos de ubicación
// exacta que le enmascara a nuestra app — los tratamos como ausentes en vez de mostrarlos tal
// cual en el mensaje de la alerta.
function isMaskedMlValue(v) {
  return typeof v === "string" && /^x+$/i.test(v.trim());
}

function normalizeCityName(name) {
  return String(name || "").trim().toLowerCase();
}

export function formatMlAddress(addr) {
  if (!addr) return null;
  const street = [addr.street_name, addr.street_number]
    .filter(v => v && !isMaskedMlValue(v)).join(" ");
  const parts = [
    street,
    addr.city?.name || (typeof addr.city === "string" && !isMaskedMlValue(addr.city) ? addr.city : null),
    addr.state?.name || (typeof addr.state === "string" && !isMaskedMlValue(addr.state) ? addr.state : null),
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : (addr.address || null);
}

// Trae el shipment_id de la venta por Correo más reciente del vendedor (Flex queda afuera:
// ahí el remitente es un centro logístico de ML, no el domicilio configurado por el vendedor),
// junto con qué shipment_id tiene reconocido como "ya lo arreglé" (ver acknowledgeAddressFixed).
async function getLastCorreoShipment(sellerId) {
  const { rows } = await pool.query(
    `SELECT wo.ml_shipment_id,
            (SELECT ml_address_ack_shipment_id FROM sellers WHERE id = $1) AS acked_shipment_id
     FROM web_orders wo
     WHERE wo.seller_id = $1 AND wo.channel = 'mercadolibre'
       AND wo.ml_logistic_type IS NOT NULL AND wo.ml_logistic_type != 'self_service'
       AND wo.ml_shipment_id IS NOT NULL
     ORDER BY wo.created_at DESC
     LIMIT 1`,
    [sellerId]
  );
  return rows[0] || null;
}

// Respaldo cuando /users/{id}/addresses viene bloqueado (ver getShippingAddressInfo): se busca
// el shipment de la venta por Correo más reciente y se le pide a Mercado Libre EN VIVO su
// sender_address — ES el domicilio de despacho real cargado en la cuenta.
// No se guarda nada de la dirección en sí — es un solo request puntual contra un shipment ya
// identificado por ml_shipment_id, se vuelve a pedir cada vez que se abre el panel. Lo único que
// SÍ se guarda es el "reconocido" de acknowledgeAddressFixed, que no es un dato de Mercado
// Libre — es la palabra del vendedor, y no hay forma de sacarlo de la API.
async function getSenderAddressFromLastCorreoSale(sellerId) {
  const last = await getLastCorreoShipment(sellerId);
  if (!last?.ml_shipment_id) return null;

  // El vendedor ya avisó que lo arregló y todavía no hubo una venta nueva desde entonces (sigue
  // siendo el mismo shipment de la vez pasada) — se le cree hasta la próxima venta real. En
  // cuanto entre una venta nueva (shipment_id distinto), esto deja de aplicar solo y se vuelve
  // a chequear en serio contra ese envío nuevo.
  if (last.acked_shipment_id && last.acked_shipment_id === last.ml_shipment_id) {
    return { valid: true, address: null, acknowledged: true };
  }

  const token = await getValidToken(sellerId);
  if (!token) return null;
  const shipment = await svc.getShipment(token, last.ml_shipment_id).catch(() => null);
  const cityName = shipment?.sender_address?.city?.name;
  if (!cityName || isMaskedMlValue(cityName)) return null;
  return {
    valid: normalizeCityName(cityName) === normalizeCityName(WAREHOUSE_CITY_NAME),
    address: formatMlAddress(shipment.sender_address),
  };
}

// El vendedor apretó "ya lo cambié" — no hay forma de confirmarlo contra Mercado Libre hasta que
// exista una venta nueva (el sender_address de un envío ya despachado es un dato histórico fijo,
// no se actualiza solo). Mientras tanto se acepta su palabra: se guarda cuál era el último
// shipment ya visto, y se deja de mostrar la alerta PARA ESE MISMO envío. La próxima venta por
// Correo (shipment_id distinto) vuelve a chequearse en serio — si en realidad no lo arregló, la
// alerta reaparece sola.
export async function acknowledgeAddressFixed(sellerId) {
  const last = await getLastCorreoShipment(sellerId);
  await pool.query(`UPDATE sellers SET ml_address_ack_shipment_id = $1 WHERE id = $2`, [last?.ml_shipment_id || null, sellerId]);
  return getShippingAddressInfo(sellerId);
}

// Compara el domicilio de despacho cargado en Mercado Libre contra el depósito real de Ventaz.
// Si ML no devuelve nada interpretable (cuenta nueva, cambio de formato de la API, etc.) queda
// "unknown" — preferimos no bloquear publicaciones por una duda nuestra, solo bloqueamos cuando
// estamos seguros de que el domicilio cargado NO es el correcto.
export async function getShippingAddressInfo(sellerId) {
  const token = await getValidToken(sellerId);
  if (!token) return { connected: false };
  const conn = await repo.getConnection(sellerId);
  if (!conn?.ml_user_id) return { connected: false };

  const base = { connected: true, warehouseAddress: WAREHOUSE_ADDRESS, changeAddressUrl: ML_ADDRESS_HELP_URL };

  let addresses = null;
  try { addresses = await svc.getUserAddresses(token, conn.ml_user_id); } catch { addresses = null; }

  if (Array.isArray(addresses) && addresses.length > 0) {
    const shippingAddr = addresses.find(a => a.types?.includes("shipping"))
      || addresses.find(a => a.types?.includes("default_selling_address"))
      || addresses[0];
    const currentZip = String(shippingAddr?.zip_code || "").match(/\d{4}/)?.[0] || null;
    if (currentZip) {
      return { ...base, unknown: false, valid: currentZip === WAREHOUSE_ZIP, currentZip, currentAddress: formatMlAddress(shippingAddr) };
    }
  }

  // /users/{id}/addresses hoy devuelve 403 PA_UNAUTHORIZED_RESULT_FROM_POLICIES para todas las
  // cuentas conectadas (confirmado contra las 5 cuentas reales que había el 26/8) — en vez de
  // quedarnos en "unknown" para siempre, probamos en vivo con la última venta real por Correo.
  const fromLastSale = await getSenderAddressFromLastCorreoSale(sellerId);
  if (fromLastSale) {
    return { ...base, unknown: false, valid: fromLastSale.valid, currentAddress: fromLastSale.address };
  }

  return { ...base, unknown: true };
}

// Usado antes de publicar — solo bloquea cuando getShippingAddressInfo está seguro de que el
// domicilio no coincide (valid === false); si quedó "unknown", deja publicar igual.
async function assertShippingAddressOk(sellerId) {
  const info = await getShippingAddressInfo(sellerId);
  if (info.connected && info.valid === false) {
    const e = new Error(`El domicilio de despacho de tu cuenta de Mercado Libre (${info.currentAddress || "sin datos"}) no coincide con el depósito de Ventaz (${info.warehouseAddress}). Actualizalo en Mercado Libre para poder publicar.`);
    e.status = 403;
    e.addressMismatch = true;
    e.currentAddress = info.currentAddress;
    e.warehouseAddress = info.warehouseAddress;
    e.changeAddressUrl = info.changeAddressUrl;
    throw e;
  }
}

// Límite de publicaciones activas según el plan — mismo patrón que el límite de tiendas en
// storeService.createPage. Compartido por publishProduct y publishCombo.
async function checkMlListingLimit(sellerId, count = 1) {
  const { plan_id } = await getSellerPlan(sellerId);
  const listingLimit = getPlanMlListingLimit(plan_id);
  const activeCount = await repo.countActiveListings(sellerId);
  if (activeCount + count > listingLimit) {
    const names = { inicial: "Plan Inicial", pro: "Plan Pro", max: "Plan Max" };
    const e = new Error(`Tu ${names[plan_id] || "plan actual"} permite hasta ${listingLimit} publicación${listingLimit === 1 ? "" : "es"} activa${listingLimit === 1 ? "" : "s"} en Mercado Libre. Actualizá tu plan para publicar más.`);
    e.status = 403;
    e.plan_limit = true;
    throw e;
  }
}

// Un valor de atributo puede llegar corrompido desde el wizard por motivos ajenos a esta función
// (una sugerencia de IA que no siguió la instrucción de omitir lo que no sabe, o un
// <input type="number"> que muestra vacío en pantalla pero sigue guardando en memoria un valor
// no numérico cargado antes — confirmado, el vendedor "borra" el campo y el navegador lo pinta
// vacío sin disparar onChange porque para un input numérico no había nada que borrar) — se valida
// acá, justo antes de hablar con Mercado Libre, en vez de confiar en que el wizard nunca mande
// algo inválido. Mismo criterio que el validador de sugerencias de IA (mlAiService.js): un
// atributo de lista tiene que matchear EXACTO una opción real de la categoría, uno numérico
// tiene que empezar con un número. Compartida por publishProduct y publishCombo.
async function stripInvalidAttributeValues(categoryId, attributes) {
  if (!attributes.length) return attributes;
  let categoryAttrs;
  try {
    categoryAttrs = await svc.getRawCategoryAttributes(categoryId);
  } catch {
    return attributes; // si no se puede consultar, seguimos sin tocar nada — que ML valide como siempre
  }
  const byId = new Map(categoryAttrs.map(a => [a.id, a]));
  return attributes.filter(a => {
    const def = byId.get(a.id);
    if (!def) return true; // no tenemos su definición — no tocar, que ML valide como siempre
    const value = String(a.value_name ?? "").trim();
    if (!value) return false;
    // OJO: "values" viene poblado en MUCHOS atributos que igual aceptan texto libre (ej. BRAND
    // es value_type "string" con values=[marcas comunes] pero ML acepta cualquier texto — su
    // propio hint dice "Escribí la marca real... o 'Genérica' si no tiene", y "Genérica" nunca
    // está en esa lista). Confirmado contra la API real (categoría MLA1645): el único value_type
    // donde el valor tiene que matchear EXACTO una opción de la lista es "list" — eso es lo que
    // realmente es un enum cerrado, no "values" no vacío.
    if (def.value_type === "list") return def.values?.some(v => v.name === value) ?? false;
    if (def.value_type === "number_unit") return /^\d/.test(value);
    return true;
  });
}

// Crea el ítem en ML traduciendo el error de "Mercado Envíos no activado" a algo accionable.
// Compartido por publishProduct y publishCombo.
// GTIN (código de barras) no viene marcado como "required" en la categoría — ML lo maneja
// como "conditional_required": si no se manda un GTIN real, hay que mandar en su lugar un
// atributo EMPTY_GTIN_REASON explicando por qué no hay ("Genérico"/"No registrado"/etc.).
// Como la gran mayoría de los productos del catálogo no tienen un código de barras real
// cargado, si el vendedor no completó GTIN a mano se lo suplimos automáticamente con el
// motivo — evita el rechazo "attributes [GTIN] are required" al publicar.
async function fillMissingGtinExemption(categoryId, attributes) {
  const hasAttr = id => attributes.some(a => a.id === id);
  if (hasAttr("GTIN") || hasAttr("EMPTY_GTIN_REASON")) return attributes;

  let categoryAttrs;
  try {
    // Sin filtrar a propósito — getCategoryAttributes (la que usa el wizard) excluye
    // EMPTY_GTIN_REASON explícitamente, así que nunca lo íbamos a encontrar ahí.
    categoryAttrs = await svc.getRawCategoryAttributes(categoryId);
  } catch {
    return attributes; // si no se puede consultar, seguimos sin tocar nada — que ML valide como siempre
  }
  const exemptionAttr = categoryAttrs.find(a => a.id === "EMPTY_GTIN_REASON");
  if (!exemptionAttr?.values?.length) return attributes; // esta categoría no pide GTIN, o no tiene motivos configurados

  // El texto real que usa ML hoy es "El producto no tiene código registrado" — "no tiene
  // c[oó]digo" cubre eso. Si ninguna variante matchea, mejor "Otra razón" (si existe) que caer
  // en el primer valor de la lista, que en varias categorías es algo específico como "es una
  // pieza artesanal" — un motivo incorrecto para casi cualquier producto del catálogo.
  const preferred = exemptionAttr.values.find(v => /gen[eé]ric|no tiene c[oó]digo|no registrad|sin c[oó]digo|not registered/i.test(v.name))
    || exemptionAttr.values.find(v => /otra raz[oó]n|other reason/i.test(v.name))
    || exemptionAttr.values[0];
  return [...attributes, { id: "EMPTY_GTIN_REASON", value_name: preferred.name }];
}

// Algunas categorías exigen que el propio vendedor declare las dimensiones del paquete
// (SELLER_PACKAGE_HEIGHT/WIDTH/LENGTH/WEIGHT) como atributos — separado del campo `dimensions`
// que ya mandamos para el cálculo de envío. Ya tenemos ese mismo dato (peso real + volumen
// aproximado a un cubo, igual que estimateShippingDimensions), así que se completa solo en vez
// de pedírselo al vendedor de nuevo.
function fillMissingPackageDimensions(attributes, weightGrams, volumeCm3) {
  const hasAttr = id => attributes.some(a => a.id === id);
  const needed = ["SELLER_PACKAGE_HEIGHT", "SELLER_PACKAGE_WIDTH", "SELLER_PACKAGE_LENGTH", "SELLER_PACKAGE_WEIGHT"]
    .filter(id => !hasAttr(id));
  if (needed.length === 0 || !weightGrams || !volumeCm3) return attributes;

  const side = Math.max(1, Math.round(Math.cbrt(volumeCm3)));
  const values = {
    SELLER_PACKAGE_HEIGHT: `${side} cm`,
    SELLER_PACKAGE_WIDTH:  `${side} cm`,
    SELLER_PACKAGE_LENGTH: `${side} cm`,
    SELLER_PACKAGE_WEIGHT: `${Math.round(weightGrams)} g`,
  };
  return [...attributes, ...needed.map(id => ({ id, value_name: values[id] }))];
}

// SALE_FORMAT = "Unidad" activa un requisito condicional de UNITS_PER_PACK que la categoría
// no marca como "required" de entrada (por eso queda en "características secundarias", no en
// las obligatorias) — si no se completa, ML rechaza la publicación con "Completá este campo
// porque completaste 'Unidad' en el campo 'Formato de venta'". Si vende por unidad, el
// paquete trae 1 unidad — se completa solo, mismo criterio que fillMissingGtinExemption.
function fillMissingUnitsPerPack(attributes) {
  const hasAttr = id => attributes.some(a => a.id === id);
  if (hasAttr("UNITS_PER_PACK")) return attributes;
  const saleFormat = attributes.find(a => a.id === "SALE_FORMAT");
  if (!saleFormat || !/^unidad$/i.test(String(saleFormat.value_name || "").trim())) return attributes;
  return [...attributes, { id: "UNITS_PER_PACK", value_name: "1" }];
}

// Confirma (y refuerza con un PUT si hace falta) que la campaña de cuotas pedida haya quedado
// realmente activa en el ítem creado. El caso que motivó esto (item MLA3911865380, cuota-simple-3
// nunca aplicaba) resultó ser un tag discontinuado por Mercado Libre — no un problema de timing
// POST vs PUT — confirmado directo con su equipo de desarrolladores: "Cuota Simple" ya no existe,
// las campañas vigentes son 3x_campaign/9x_campaign/12x_campaign (ver INSTALLMENT_CAMPAIGNS en
// mlService.js). Con los tags correctos esto debería ser casi siempre un no-op (el POST de
// creación ya lo deja bien) — se mantiene el refuerzo por PUT + relectura como red de seguridad
// ante cualquier otro caso puntual de cuenta/categoría que rechace la campaña, en vez de asumir
// en silencio que si no hubo excepción quedó aplicada.
async function ensureInstallmentTags(token, mlItemId, requestedTags) {
  const requestedTag = requestedTags?.[0];
  if (!requestedTag) return true; // "6 cuotas"/no-campaign no manda tag — nada que verificar

  let fresh = await svc.getItem(token, mlItemId).catch(() => null);
  if (fresh?.tags?.includes(requestedTag)) return true; // ya quedó aplicado en la creación

  await svc.updateItem(token, mlItemId, { tags: [...(fresh?.tags || []), requestedTag] })
    .catch(err => console.warn("[ml] no se pudo reforzar la campaña de cuotas con un PUT:", err.message));

  fresh = await svc.getItem(token, mlItemId).catch(() => fresh);
  return !!fresh?.tags?.includes(requestedTag);
}

// Deja el código del producto de Ventaz como SKU (atributo SELLER_SKU) de la publicación recién
// creada — así el vendedor la identifica por el mismo código en Mercado Libre y en Ventaz. Se
// hace con un PUT aparte, DESPUÉS de crear el ítem, y sin lanzar: un SKU que no se pudo cargar
// nunca tiene que tirar abajo una publicación que ya existe (se puede cargar a mano después).
// PUT con solo ese atributo no toca el resto (probado en vivo contra publicaciones reales). Si el
// vendedor ya mandó su propio SELLER_SKU entre los atributos de la publicación, se respeta.
export async function ensureSellerSku(token, mlItemId, code, attributes = []) {
  const sku = String(code ?? "").trim();
  if (!sku) return false;
  if (attributes.some(a => a.id === "SELLER_SKU" && String(a.value_name ?? "").trim())) return false;
  try {
    await svc.updateItem(token, mlItemId, { attributes: [{ id: "SELLER_SKU", value_name: sku }] });
    return true;
  } catch (err) {
    console.warn(`[ml] no se pudo cargar el SKU "${sku}" en ${mlItemId}:`, err.message);
    return false;
  }
}

// shippingFreeUsed viaja en el resultado porque el reintento de más abajo puede terminar
// publicando con un envío gratis distinto al que pidió el vendedor — sin esto, lo que
// guardamos en nuestra base quedaría desincronizado de lo que realmente tiene la publicación
// en Mercado Libre. installmentTagsApplied es la misma idea aplicada a la campaña de cuotas.
// create es inyectable (default svc.createItem, publishProduct/publishCombo no lo tocan y
// siguen exactamente igual que antes) para que publishCatalogProduct pueda reusar toda esta
// lógica de reintentos con svc.createCatalogItem en vez de duplicarla.
async function createMlItem(token, payload, { create = svc.createItem } = {}) {
  try {
    const item = await create(token, payload);
    const tagsApplied = await ensureInstallmentTags(token, item.mlItemId, payload.tags);
    return { ...item, shippingFreeUsed: !!payload.shippingFree, ...(tagsApplied ? {} : { installmentTagsApplied: false }) };
  } catch (err) {
    // "seller.unable_to_list" es el error genérico que manda ML cuando algún chequeo de la
    // cuenta (teléfono/dirección/identidad pendiente de validar, etc.) bloqueó la publicación —
    // el detalle real viaja en un campo "cause" que ML pide cruzar contra el status de la cuenta,
    // no hay forma de traducirlo de antemano para todos los casos posibles. En la práctica, este
    // chequeo quedó viejo/cacheado unos segundos: un vendedor real reintentó sin cambiar nada y
    // publicó bien al toque. Reintentamos una vez solos, con una pequeña espera, antes de
    // mostrarle cualquier error al vendedor.
    // OJO: confirmado en vivo que ML no es consistente en dónde manda este código — a veces
    // llega en data.error (→ err.mlError), a veces en data.message (que solo queda en
    // err.message, ya formateado como "ML API: seller.unable_to_list — ..."). Por eso se chequean
    // las dos formas acá en vez de confiar solo en err.mlError.
    if (err.mlError === "seller.unable_to_list" || err.message?.includes("seller.unable_to_list")) {
      await new Promise(r => setTimeout(r, 2500));
      try {
        const item = await create(token, payload);
        const tagsApplied = await ensureInstallmentTags(token, item.mlItemId, payload.tags);
        return { ...item, shippingFreeUsed: !!payload.shippingFree, ...(tagsApplied ? {} : { installmentTagsApplied: false }) };
      } catch {
        // El motivo real varía por cuenta y cambia con el tiempo (confirmado en vivo: la MISMA
        // cuenta pasó de "rejected_by_regulations" a "address_pending" en días distintos) — antes
        // de asumir que es un tema de identidad/KYC, se chequea el motivo actual contra
        // status.list/sell.codes para poder mandar al vendedor a la pantalla que de verdad
        // corresponde. "kycUrl" queda con ese nombre por compatibilidad con el frontend ya
        // desplegado, aunque acá pueda terminar siendo la de direcciones, no la de identidad.
        const codes = await svc.getListBlockCodes(token).catch(() => []);
        const isAddressIssue = codes.some(c => c.includes("address"));
        const e = new Error(isAddressIssue
          ? `Tu cuenta de Mercado Libre tiene pendiente configurar la dirección de despacho y de devoluciones — hasta que las completes, Mercado Libre no permite publicar. Usá esta dirección en los dos campos: ${WAREHOUSE_ADDRESS}. Completalas desde el botón de abajo y volvé a intentar.`
          : "Tu cuenta de Mercado Libre tiene datos pendientes de completar (identidad, teléfono o dirección) — hasta que los completes, Mercado Libre no permite publicar. Completalos desde el botón de abajo y volvé a intentar.");
        e.status = 422;
        e.accountDataIncomplete = true;
        e.kycUrl = isAddressIssue ? ML_ADDRESS_HELP_URL : ML_KYC_URL;
        throw e;
      }
    }

    // ML manda un texto en inglés poco claro cuando la cuenta no tiene Mercado Envíos
    // activo (necesario porque siempre publicamos con shipping.mode = "me2") — lo
    // traducimos a algo que el vendedor pueda accionar directamente en su cuenta de ML.
    if (/mode me1|mercado.?envios/i.test(err.message)) {
      const e = new Error("Tu cuenta de Mercado Libre no tiene Mercado Envíos activado. Entrá a mercadolibre.com.ar → Configuración → Envíos y activalo antes de publicar.");
      e.status = 400;
      throw e;
    }
    // Para algunas categorías/precios, Mercado Libre exige envío gratis obligatorio (según
    // categoría y monto) — si el vendedor no lo tildó y ML lo rechaza por eso, reintentamos
    // una vez solos con envío gratis en vez de hacerle adivinar el motivo del error.
    if (!payload.shippingFree && /free.?shipping|envío gratis|shipping.*mandatory/i.test(err.message)) {
      const item = await create(token, { ...payload, shippingFree: true });
      const tagsApplied = await ensureInstallmentTags(token, item.mlItemId, payload.tags);
      return { ...item, shippingFreeUsed: true, ...(tagsApplied ? {} : { installmentTagsApplied: false }) };
    }

    // La campaña de cuotas elegida (tags) puede no estar habilitada para esta cuenta/categoría
    // puntual (ej. "Cuota Simple" exige producto de fabricación nacional) aunque el simulador
    // de precios la haya mostrado como disponible — mejor publicar sin la campaña que bloquear
    // la publicación entera por una preferencia de financiación.
    if (payload.tags?.length) {
      console.warn("[ml] no se pudo aplicar la campaña de cuotas, reintentando sin tags:", err.message);
      const item = await create(token, { ...payload, tags: [] });
      return { ...item, shippingFreeUsed: !!payload.shippingFree, installmentTagsApplied: false };
    }

    // Cualquier atributo "conditional_required" que no supimos completar solos (GTIN vía
    // fillMissingGtinExemption, UNITS_PER_PACK vía fillMissingUnitsPerPack, etc. ya se resuelven
    // ANTES de llegar acá) — en vez de fallar en seco con un error sin salida, se le devuelve al
    // controller el atributo puntual que falta (con su definición real de ML: nombre, tipo,
    // opciones si es una lista) para que el wizard se lo pida al vendedor ahí mismo y reintente.
    // Sirve para cualquier categoría y cualquier atributo, no solo los que ya conocemos hoy.
    const missingMatch = err.message.match(/attributes?\s*\[([A-Z0-9_,\s]+)\]\s*(?:is|are)\s*required/i);
    if (missingMatch) {
      const attrId = missingMatch[1].split(",")[0].trim(); // si ML pide varios, resolvemos de a uno por reintento
      const categoryAttrs = await svc.getRawCategoryAttributes(payload.categoryId).catch(() => null);
      const attrDef = categoryAttrs?.find(a => a.id === attrId);
      if (attrDef) {
        const e = new Error(`Falta completar "${attrDef.name}" para esta categoría`);
        e.status = 422;
        e.missingAttribute = { id: attrDef.id, name: attrDef.name, valueType: attrDef.value_type, values: attrDef.values || null };
        throw e;
      }
    }

    throw err;
  }
}

// Publica un producto de Ventaz como un ítem nuevo en la cuenta de ML del seller.
// config: { mlCategoryId, attributes, price, shippingFree, title, description,
//           orderedImages: [{ type: "existing", key } | { type: "new", ref }] — en el orden
//           elegido por el vendedor (la primera es la portada en ML). Se resuelve cada ítem
//           en esa misma secuencia en vez de mandar siempre "primero catálogo, después nuevas". }
export async function publishProduct(sellerId, productId, config) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const conn = await repo.getConnection(sellerId);

  const product = await getProductForListing(productId);
  if (!product) { const e = new Error("Producto no encontrado"); e.status = 404; throw e; }
  if (!config.mlCategoryId) { const e = new Error("Falta la categoría de Mercado Libre"); e.status = 400; throw e; }
  if (!config.price || config.price <= 0) { const e = new Error("Falta el precio para Mercado Libre"); e.status = 400; throw e; }
  if (!product.available_stock || product.available_stock <= 0) {
    const e = new Error("No se puede publicar en Mercado Libre un producto sin stock disponible");
    e.status = 400;
    throw e;
  }

  await checkMlListingLimit(sellerId);
  await assertShippingAddressOk(sellerId);

  const floor = await getPriceFloor(sellerId, productId);
  if (config.price < floor) {
    const e = new Error(`El precio no puede ser menor a $${Math.round(floor).toLocaleString("es-AR")} (costo total del producto)`);
    e.status = 400;
    throw e;
  }

  const resolvedPictures = await Promise.all((config.orderedImages || []).map(item =>
    item.type === "existing" ? buildPictureRef(token, item.key) : item.ref
  ));
  const pictures = resolvedPictures.filter(Boolean);
  if (pictures.length === 0) {
    const e = new Error("Seleccioná o subí al menos una imagen — Mercado Libre no permite publicar sin fotos");
    e.status = 400;
    throw e;
  }

  let attributes = await stripInvalidAttributeValues(config.mlCategoryId, config.attributes || []);
  attributes = await fillMissingGtinExemption(config.mlCategoryId, attributes);
  attributes = fillMissingPackageDimensions(attributes, product.weight_grams, product.volume_cm3);
  attributes = fillMissingUnitsPerPack(attributes);

  const item = await createMlItem(token, {
    title:       config.title?.trim() || product.name,
    categoryId:  config.mlCategoryId,
    price:       config.price,
    stock:       product.available_stock,
    description: config.description?.trim() || product.description,
    pictures,
    dimensions:  estimateShippingDimensions(product.weight_grams, product.volume_cm3),
    attributes,
    shippingFree: config.shippingFree,
    listingTypeId: config.listingTypeId || "gold_special",
    tags: config.installmentTags || [],
  });
  await ensureSellerSku(token, item.mlItemId, product.code, attributes);

  const listing = await repo.createListing(sellerId, {
    productId, mlItemId: item.mlItemId, permalink: item.permalink,
    status: "active", price: config.price, mlCategoryId: config.mlCategoryId,
    attributes, shippingFree: item.shippingFreeUsed,
    mlAccountId: conn?.ml_user_id, mlAccountNickname: conn?.ml_nickname,
    mlFamilyId: item.familyId, publishedAsFamily: !item.usedClassicFallback,
  });
  // No es columna de ml_listings (createListing hace RETURNING *, así que se pierde si no se
  // reagrega acá) — false solo cuando createMlItem tuvo que reintentar sin la campaña de cuotas
  // elegida (ver ese catch). El wizard estimó "Recibís" con esa campaña activa; si ML la rechazó
  // en el momento de publicar, el cargo real termina siendo más alto que el que vio el vendedor.
  return { ...listing, installmentTagsApplied: item.installmentTagsApplied };
}

// Publica un producto de Ventaz linkeado al catálogo compartido de Mercado Libre ("publicación
// de catálogo") — la publicación compite por el buy box contra otros vendedores del mismo
// catalog_product_id. A diferencia de publishProduct, NO se resuelven fotos/atributos/GTIN acá:
// ML los completa solo a partir del catalog_product_id (confirmado empíricamente, ver
// createCatalogItem en mlService.js) — mandarlos igual no está confirmado que sirva de nada, y
// arriesga pisar los datos verificados del catálogo con algo peor.
// config: { catalogProductId, categoryId (resuelto por el frontend vía resolveCategoryForCatalogProduct),
//           price, shippingFree, listingTypeId, installmentTags }
export async function publishCatalogProduct(sellerId, productId, config) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const conn = await repo.getConnection(sellerId);

  const product = await getProductForListing(productId);
  if (!product) { const e = new Error("Producto no encontrado"); e.status = 404; throw e; }
  if (!config.catalogProductId) { const e = new Error("Falta el producto del catálogo de Mercado Libre"); e.status = 400; throw e; }
  if (!config.categoryId) { const e = new Error("Falta la categoría de Mercado Libre"); e.status = 400; throw e; }
  if (!config.price || config.price <= 0) { const e = new Error("Falta el precio para Mercado Libre"); e.status = 400; throw e; }
  if (!product.available_stock || product.available_stock <= 0) {
    const e = new Error("No se puede publicar en Mercado Libre un producto sin stock disponible");
    e.status = 400;
    throw e;
  }

  await checkMlListingLimit(sellerId);
  await assertShippingAddressOk(sellerId);

  const floor = await getPriceFloor(sellerId, productId);
  if (config.price < floor) {
    const e = new Error(`El precio no puede ser menor a $${Math.round(floor).toLocaleString("es-AR")} (costo total del producto)`);
    e.status = 400;
    throw e;
  }

  const item = await createMlItem(token, {
    catalogProductId: config.catalogProductId,
    categoryId:  config.categoryId,
    price:       config.price,
    stock:       product.available_stock,
    dimensions:  estimateShippingDimensions(product.weight_grams, product.volume_cm3),
    shippingFree: config.shippingFree,
    listingTypeId: config.listingTypeId || "gold_special",
    tags: config.installmentTags || [],
    attributes: config.attributes || [],
  }, { create: svc.createCatalogItem });
  await ensureSellerSku(token, item.mlItemId, product.code, config.attributes || []);

  const listing = await repo.createListing(sellerId, {
    productId, mlItemId: item.mlItemId, permalink: item.permalink,
    status: "active", price: config.price, mlCategoryId: config.categoryId,
    attributes: [], shippingFree: item.shippingFreeUsed,
    mlAccountId: conn?.ml_user_id, mlAccountNickname: conn?.ml_nickname,
    catalogProductId: config.catalogProductId,
  });
  return { ...listing, installmentTagsApplied: item.installmentTagsApplied };
}

// ── Variantes (modelo "User Products" de ML) ────────────────────

// Elegibilidad para precio distinto por variante — depende de un tag en la cuenta de ML
// conectada (user_product_seller), no de algo que Ventaz controle. Sin ese tag, ML solo ofrece
// el modelo clásico de variaciones, que NUNCA permite precio distinto por variante (limitación
// dura de ML, confirmada en su propia documentación — no es un bug ni algo que dependa de la
// categoría). Se cachea con TTL largo porque es un dato de programa de cuenta, no algo que
// cambie de un momento a otro.
const VARIANT_ELIGIBILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 días

export async function getVariantEligibility(sellerId, { forceRefresh = false } = {}) {
  const cached = await repo.getConnectionVariantEligibility(sellerId);
  if (!cached) return { connected: false, eligible: false };

  const isStale = !cached.user_product_checked_at
    || Date.now() - new Date(cached.user_product_checked_at).getTime() > VARIANT_ELIGIBILITY_TTL_MS;
  if (cached.user_product_seller != null && !isStale && !forceRefresh) {
    return { connected: true, eligible: cached.user_product_seller, checkedAt: cached.user_product_checked_at };
  }

  const token = await getValidToken(sellerId);
  if (!token) return { connected: false, eligible: false };
  const user = await svc.getUser(token).catch(() => null);
  if (!user) return { connected: true, eligible: cached.user_product_seller ?? false, checkedAt: cached.user_product_checked_at };

  const eligible = user.tags.includes("user_product_seller");
  const checkedAt = new Date();
  await repo.updateVariantEligibility(sellerId, { eligible, checkedAt });
  return { connected: true, eligible, checkedAt };
}

// Fotos que la publicación tiene HOY en Mercado Libre — no necesariamente las mismas que las
// del catálogo de Ventaz: la publicación pudo haberse editado directo en ML después de
// publicada (o traer fotos subidas manualmente antes de existir Ventaz). Se usa para que la
// vista de "agregar variantes" ofrezca por default lo que realmente está publicado en vez del
// pool genérico del catálogo, que puede ser distinto (de menos o más fotos, y en otro orden).
export async function getListingPictures(sellerId, mlItemId) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const root = await repo.getListingForVariants(mlItemId, sellerId);
  if (!root) { const e = new Error("Publicación no encontrada"); e.status = 404; throw e; }
  const item = await svc.getItem(token, mlItemId);
  return (item.pictures || []).map(p => ({ id: p.id, url: p.secure_url || p.url }));
}

// Vista previa EN VIVO de una publicación — a diferencia de getListingsBySeller (que trae la
// foto del PRODUCTO DE VENTAZ actualmente vinculado), esto trae la foto/título reales que la
// publicación tiene HOY en Mercado Libre. Se usa en el modal de "cambiar producto asignado"
// para que el vendedor confirme que está tocando la publicación correcta antes de re-mapearla.
export async function getLiveListingPreview(sellerId, mlItemId) {
  const owned = await repo.getListingForVariants(mlItemId, sellerId);
  if (!owned) { const e = new Error("Publicación no encontrada"); e.status = 404; throw e; }
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const item = await svc.getItem(token, mlItemId).catch(() => null);
  if (!item) { const e = new Error("No se pudo encontrar esa publicación en Mercado Libre"); e.status = 404; throw e; }
  return {
    title: item.title || null,
    thumbnail: item.thumbnail || item.pictures?.[0]?.secure_url || item.pictures?.[0]?.url || null,
    status: item.status || null,
  };
}

// Agrega variantes (ej. colores) a una publicación existente, formando (o sumándose a) una
// familia de Mercado Libre. Cada variante es un ítem propio e independiente (modelo "User
// Products" — el mismo que publishProduct ya usa por defecto vía family_name), nunca el array
// variations[] clásico. Arranca de los atributos YA resueltos de la publicación raíz (GTIN,
// dimensiones de paquete, etc. quedaron completos desde que se publicó originalmente) y solo
// reemplaza el atributo que efectivamente varía entre variantes — no hace falta correr de nuevo
// fillMissingGtinExemption/fillMissingPackageDimensions/fillMissingUnitsPerPack.
//
// config: {
//   variantAttributeId, variantAttributeName,     // ej. "COLOR", "Color"
//   rootValue, rootOrderedImages,                  // solo si la raíz todavía no era parte de una familia
//   sharedPrice,                                   // usado solo si la cuenta no es elegible para precio por variante
//   variants: [{ value, price, orderedImages }],   // una por variante nueva
// }
export async function addVariantsToListing(sellerId, mlItemId, config) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const conn = await repo.getConnection(sellerId);

  const root = await repo.getListingForVariants(mlItemId, sellerId);
  if (!root) { const e = new Error("Publicación no encontrada"); e.status = 404; throw e; }
  if (root.ml_combo_id) { const e = new Error("Los combos todavía no admiten variantes"); e.status = 400; throw e; }
  if (root.published_as_family === false) {
    const e = new Error("Esta categoría de Mercado Libre no admite variantes");
    e.status = 400;
    throw e;
  }
  if (!config.variants?.length) { const e = new Error("Agregá al menos una variante"); e.status = 400; throw e; }

  const needsRootValue = !root.variant_value;
  if (needsRootValue && !config.rootValue) {
    const e = new Error("Falta el valor de la publicación existente (ej. su color actual)");
    e.status = 400;
    throw e;
  }

  const product = await getProductForListing(root.product_id);
  if (!product) { const e = new Error("Producto no encontrado"); e.status = 404; throw e; }
  if (!product.available_stock || product.available_stock <= 0) {
    const e = new Error("No se puede agregar variantes a un producto sin stock disponible");
    e.status = 400;
    throw e;
  }

  await checkMlListingLimit(sellerId, config.variants.length);
  await assertShippingAddressOk(sellerId);

  const { eligible: perVariantPrice } = await getVariantEligibility(sellerId);
  const floor = await getPriceFloor(sellerId, root.product_id);
  const sharedPrice = perVariantPrice ? null : (config.sharedPrice ?? root.price);
  if (!perVariantPrice && (!sharedPrice || sharedPrice < floor)) {
    const e = new Error(`El precio no puede ser menor a $${Math.round(floor).toLocaleString("es-AR")} (costo total del producto)`);
    e.status = 400;
    throw e;
  }
  for (const v of config.variants) {
    const price = perVariantPrice ? v.price : sharedPrice;
    if (!price || price < floor) {
      const e = new Error(`El precio de "${v.value}" no puede ser menor a $${Math.round(floor).toLocaleString("es-AR")}`);
      e.status = 400;
      throw e;
    }
  }
  if (perVariantPrice && config.rootPrice && Number(config.rootPrice) < floor) {
    const e = new Error(`El precio no puede ser menor a $${Math.round(floor).toLocaleString("es-AR")} (costo total del producto)`);
    e.status = 400;
    throw e;
  }

  // Varias variantes suelen compartir las mismas fotos del catálogo — sin este caché se
  // re-subirían a la API de Pictures de ML una vez por cada variante que las use.
  const pictureCache = new Map();
  async function resolveImages(orderedImages) {
    const resolved = await Promise.all((orderedImages || []).map(async item => {
      if (item.type !== "existing") return item.ref;
      if (!pictureCache.has(item.key)) pictureCache.set(item.key, await buildPictureRef(token, item.key));
      return pictureCache.get(item.key);
    }));
    return resolved.filter(Boolean);
  }

  const dimensions = estimateShippingDimensions(product.weight_grams, product.volume_cm3);
  const baseAttributes = (root.attributes || []).filter(a => a.id !== config.variantAttributeId);

  let rootPrice = Number(root.price);
  if (needsRootValue) {
    const rootPictures = await resolveImages(config.rootOrderedImages);
    // Precio nuevo de la raíz: solo si la cuenta es elegible para precio por variante y el
    // vendedor lo cambió — si no, se deja el que ya tenía (sharedPrice es un dato de Ventaz,
    // ML nunca se entera de que existe).
    if (perVariantPrice && config.rootPrice) rootPrice = Number(config.rootPrice);

    if (rootPictures.length > 0) {
      // Deja la publicación raíz con el mismo valor de variación que el resto de la familia —
      // antes de esto seguía teniendo lo que tenía al publicarse originalmente (sin ese atributo).
      await svc.updateItem(token, mlItemId, {
        attributes: [...baseAttributes, { id: config.variantAttributeId, value_name: config.rootValue }],
        pictures: rootPictures,
        ...(rootPrice !== Number(root.price) ? { price: rootPrice } : {}),
      }).catch(err => console.warn(`[ml] no se pudo actualizar la raíz ${mlItemId} con su valor de variante:`, err.message));
    }
    await pool.query(`UPDATE ml_listings SET price = $1 WHERE ml_item_id = $2`, [rootPrice, mlItemId]);
  }

  const created = [];
  let familyId = root.ml_family_id || null;
  let failedAt = null;

  for (const v of config.variants) {
    try {
      const pictures = await resolveImages(v.orderedImages);
      if (pictures.length === 0) { failedAt = { value: v.value, message: "Seleccioná o subí al menos una imagen" }; break; }

      const attributes = [...baseAttributes, { id: config.variantAttributeId, value_name: v.value }];
      const price = perVariantPrice ? v.price : sharedPrice;

      const item = await createMlItem(token, {
        title: product.name, categoryId: root.ml_category_id, price, stock: product.available_stock,
        description: product.description, pictures, dimensions, attributes,
        shippingFree: !!root.shipping_free, listingTypeId: "gold_special",
      });
      await ensureSellerSku(token, item.mlItemId, product.code, attributes);

      if (!familyId) familyId = item.familyId;

      const row = await repo.createListing(sellerId, {
        productId: root.product_id, mlItemId: item.mlItemId, permalink: item.permalink,
        status: "active", price, mlCategoryId: root.ml_category_id,
        attributes, shippingFree: item.shippingFreeUsed,
        mlAccountId: conn?.ml_user_id, mlAccountNickname: conn?.ml_nickname,
        mlFamilyId: item.familyId || familyId, variantAttributeId: config.variantAttributeId,
        variantAttributeName: config.variantAttributeName, variantValue: v.value,
        isVariantRoot: false, publishedAsFamily: !item.usedClassicFallback,
      });
      created.push(row);
    } catch (err) {
      failedAt = { value: v.value, message: err.message, missingAttribute: err.missingAttribute || null, addressMismatch: err.addressMismatch || false };
      break;
    }
  }

  if (needsRootValue) {
    await repo.setListingVariantInfo(mlItemId, {
      mlFamilyId: familyId, variantAttributeId: config.variantAttributeId,
      variantAttributeName: config.variantAttributeName, variantValue: config.rootValue,
    });
  }

  return { familyId, root: await repo.getListingForVariants(mlItemId, sellerId), created, failed: failedAt };
}

// ── Combos de ML ───────────────────────────────────────────────

// Crea el combo (agrupación de productos, todavía sin publicar) — el primer paso del flujo
// "Crear combo" en el Catálogo. products: [{ productId, quantity }].
export async function createCombo(sellerId, products) {
  if (!products?.length) { const e = new Error("El combo necesita al menos un producto"); e.status = 400; throw e; }
  const { rows } = await pool.query(
    `SELECT id, name FROM products WHERE id = ANY($1::uuid[]) AND active = true`,
    [products.map(p => p.productId)]
  );
  const byId = new Map(rows.map(r => [r.id, r.name]));
  const withNames = products.map(p => ({ ...p, name: byId.get(p.productId) || "Producto" }));
  const comboId = await repo.createCombo(sellerId, withNames);
  return { id: comboId };
}

// Detalle del combo para el modal de publicar — productos con nombre/cantidad/stock, y el
// piso de precio ya calculado con las cantidades actuales.
export async function getComboDetail(sellerId, comboId) {
  const owned = await repo.isComboOwned(comboId, sellerId);
  if (!owned) { const e = new Error("Combo no encontrado"); e.status = 404; throw e; }
  const [products, floor] = await Promise.all([
    repo.getComboProducts(comboId),
    getComboPriceFloor(sellerId, comboId),
  ]);
  return {
    id: comboId,
    products: products.map(p => ({
      productId: p.product_id, name: p.name, quantity: p.quantity, availableStock: Number(p.available_stock),
    })),
    priceFloor: floor,
  };
}

// Ajusta las cantidades de cada producto en el combo — se llama desde el modal cuando el
// vendedor cambia cuántas unidades de cada uno quiere incluir, antes de publicar.
export async function updateComboQuantities(sellerId, comboId, products) {
  const owned = await repo.isComboOwned(comboId, sellerId);
  if (!owned) { const e = new Error("Combo no encontrado"); e.status = 404; throw e; }
  if (!products?.length) { const e = new Error("El combo necesita al menos un producto"); e.status = 400; throw e; }

  const { rows } = await pool.query(
    `SELECT id, name FROM products WHERE id = ANY($1::uuid[]) AND active = true`,
    [products.map(p => p.productId)]
  );
  const byId = new Map(rows.map(r => [r.id, r.name]));
  const withNames = products.map(p => ({ ...p, name: byId.get(p.productId) || "Producto" }));

  await repo.updateComboProducts(comboId, withNames);
  return getComboDetail(sellerId, comboId);
}

export async function getComboPriceFloor(sellerId, comboId) {
  const products = await repo.getComboProducts(comboId);
  if (!products.length) { const e = new Error("Combo no encontrado"); e.status = 404; throw e; }
  const [cotizacion, { plan_id, ml_cost_markup_pct }] = await Promise.all([getCotizacion(), getSellerPlan(sellerId)]);
  const platformPct = getSellerPlatformPct(0);
  return products.reduce((sum, p) => sum + shownCostWithOverride(p.costo_usd, cotizacion, platformPct, plan_id, ml_cost_markup_pct) * p.quantity, 0);
}

// Junta (sin repetir) todas las fotos de S3 que ya existen para cada producto del combo —
// el vendedor no elige fotos para un combo de ML, se arman solas con las de sus productos.
async function getImageKeysForCombo(sellerId, products) {
  const perProduct = await Promise.all(
    products.map(p => imagesService.getAllImagesForProduct(sellerId, p.product_id).catch(() => []))
  );
  const seen = new Set();
  const keys = [];
  for (const imgs of perProduct) {
    for (const img of imgs) {
      if (!seen.has(img.key)) { seen.add(img.key); keys.push(img.key); }
    }
  }
  return keys;
}

// Publica un combo como un solo ítem nuevo en ML — mismo flujo que publishProduct, pero
// agregando costos/peso/volumen/stock de todos los productos del combo, y con las fotos
// completadas automáticamente en vez de elegidas a mano.
export async function publishCombo(sellerId, comboId, config) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const conn = await repo.getConnection(sellerId);

  const owned = await repo.isComboOwned(comboId, sellerId);
  if (!owned) { const e = new Error("Combo no encontrado"); e.status = 404; throw e; }

  const products = await repo.getComboProducts(comboId);
  if (!products.length) { const e = new Error("El combo no tiene productos"); e.status = 400; throw e; }
  if (!config.mlCategoryId) { const e = new Error("Falta la categoría de Mercado Libre"); e.status = 400; throw e; }
  if (!config.price || config.price <= 0) { const e = new Error("Falta el precio para Mercado Libre"); e.status = 400; throw e; }

  // Mismo fallback que getProductForListing — si algún miembro del combo todavía no tiene
  // peso/volumen cargado, se estima acá antes de sumar los totales del combo.
  await Promise.all(products.map(async p => {
    if (p.weight_grams && p.volume_cm3) return;
    const estimated = await estimateAndSaveDimensions(p.product_id).catch(err => {
      console.error("[ml] no se pudo estimar dimensiones para", p.product_id, err.message);
      return null;
    });
    if (estimated) {
      p.weight_grams = estimated.weightGrams;
      p.volume_cm3   = estimated.volumeCm3;
    }
  }));

  await checkMlListingLimit(sellerId);
  await assertShippingAddressOk(sellerId);

  const floor = await getComboPriceFloor(sellerId, comboId);
  if (config.price < floor) {
    const e = new Error(`El precio no puede ser menor a $${Math.round(floor).toLocaleString("es-AR")} (costo total del combo)`);
    e.status = 400;
    throw e;
  }

  const imageKeys = await getImageKeysForCombo(sellerId, products);
  const existingPictureRefs = await Promise.all(imageKeys.map(key => buildPictureRef(token, key)));
  const pictures = existingPictureRefs.filter(Boolean);
  if (pictures.length === 0) {
    const e = new Error("Ninguno de los productos del combo tiene fotos disponibles — agregá fotos a los productos antes de publicar el combo");
    e.status = 400;
    throw e;
  }

  const totalWeight = products.reduce((sum, p) => sum + Number(p.weight_grams || 0) * p.quantity, 0);
  const totalVolume = products.reduce((sum, p) => sum + Number(p.volume_cm3 || 0) * p.quantity, 0);
  const availableStock = Math.min(...products.map(p => Math.floor(Number(p.available_stock) / p.quantity)));
  if (availableStock <= 0) {
    const e = new Error("No se puede publicar en Mercado Libre un combo sin stock disponible de alguno de sus productos");
    e.status = 400;
    throw e;
  }
  const comboName = await repo.getComboName(comboId);
  let attributes = await stripInvalidAttributeValues(config.mlCategoryId, config.attributes || []);
  attributes = await fillMissingGtinExemption(config.mlCategoryId, attributes);
  attributes = fillMissingPackageDimensions(attributes, totalWeight, totalVolume);
  attributes = fillMissingUnitsPerPack(attributes);

  const item = await createMlItem(token, {
    title:       config.title?.trim() || comboName,
    categoryId:  config.mlCategoryId,
    price:       config.price,
    stock:       Math.max(0, availableStock),
    description: config.description?.trim() || `Combo: ${comboName}`,
    pictures,
    dimensions:  estimateShippingDimensions(totalWeight, totalVolume),
    attributes,
    shippingFree: config.shippingFree,
    listingTypeId: config.listingTypeId || "gold_special",
    tags: config.installmentTags || [],
  });

  const listing = await repo.createListing(sellerId, {
    comboId, mlItemId: item.mlItemId, permalink: item.permalink,
    status: "active", price: config.price, mlCategoryId: config.mlCategoryId,
    attributes, shippingFree: item.shippingFreeUsed,
    mlAccountId: conn?.ml_user_id, mlAccountNickname: conn?.ml_nickname,
    mlFamilyId: item.familyId, publishedAsFamily: !item.usedClassicFallback,
  });
  // Ver el mismo comentario en publishProduct — se pierde en el RETURNING * de createListing
  // si no se reagrega acá.
  return { ...listing, installmentTagsApplied: item.installmentTagsApplied };
}

// Vuelve a publicar, en la cuenta de ML conectada ahora mismo, una publicación que pertenece a
// OTRA cuenta (el vendedor desconectó esa cuenta y conectó una distinta). Mercado Libre no
// permite transferir una publicación existente entre cuentas por API — el ítem le pertenece a
// la cuenta que lo creó — así que esto crea una publicación NUEVA (mismo producto/combo,
// categoría, atributos, precio y envío gratis que tenía la vieja, fotos actuales del producto)
// con un ml_item_id nuevo, no un "mover". La publicación vieja queda intacta en la cuenta
// anterior — Ventaz ya no tiene token de esa cuenta para tocarla, el vendedor tiene que
// pausarla/cerrarla ahí a mano si no la quiere más activa en simultáneo.
export async function republishOnCurrentAccount(sellerId, oldMlItemId) {
  const conn = await repo.getConnection(sellerId);
  if (!conn) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }

  const old = await repo.getListingForVariants(oldMlItemId, sellerId);
  if (!old) { const e = new Error("Publicación no encontrada"); e.status = 404; throw e; }
  if (old.ml_account_id === conn.ml_user_id) {
    const e = new Error("Esta publicación ya pertenece a la cuenta de Mercado Libre conectada actualmente");
    e.status = 400;
    throw e;
  }

  // IMPORTANTE — probado en vivo: /items/:id devuelve 403 "access_denied" cuando se pide con el
  // token de una cuenta distinta a la dueña del ítem. Una vez que el vendedor desconectó la
  // cuenta vieja, Ventaz YA NO PUEDE leer esa publicación desde la API de Mercado Libre por
  // ningún medio — ni para copiar su título/descripción/cuotas actuales ni para nada más. Todo
  // lo que se puede reusar acá sale de lo que Ventaz ya tenía guardado de su propia publicación
  // original (precio, categoría, características, envío gratis) más las fotos ACTUALES del
  // producto en Ventaz. El título/descripción no están guardados en ml_listings — si el
  // vendedor los había personalizado distinto del nombre/descripción del producto al publicar,
  // esa personalización se perdió y no hay forma de recuperarla; acá se usa el nombre/
  // descripción actual del producto (mismo default que usa cualquier publish nuevo). Las cuotas
  // tampoco quedan guardadas — la publicación nueva sale sin campaña de cuotas, el vendedor
  // puede reactivarlas a mano desde Ventaz como en cualquier publicación nueva.
  const shared = { price: Number(old.price), shippingFree: !!old.shipping_free, listingTypeId: "gold_special" };

  if (old.catalog_product_id) {
    return await publishCatalogProduct(sellerId, old.product_id, {
      ...shared, catalogProductId: old.catalog_product_id, categoryId: old.ml_category_id,
    });
  }

  if (old.ml_combo_id) {
    // Las fotos de un combo siempre salen de los productos que lo componen (nunca se eligen a
    // mano, ver publishCombo) — al ser los mismos productos, van a coincidir solas.
    return await publishCombo(sellerId, old.ml_combo_id, {
      ...shared, mlCategoryId: old.ml_category_id, attributes: old.attributes || [],
    });
  }

  if (!old.product_id) {
    const e = new Error("Esta publicación no tiene un producto de Ventaz asociado — no se puede republicar automáticamente");
    e.status = 400;
    throw e;
  }

  const images = await imagesService.getAllImagesForProduct(sellerId, old.product_id).catch(() => []);
  return await publishProduct(sellerId, old.product_id, {
    ...shared,
    mlCategoryId: old.ml_category_id,
    attributes: old.attributes || [],
    orderedImages: images.map(img => ({ type: "existing", key: img.key })),
  });
}

// Empuja la cantidad disponible actual a ML — se usa desde el job de sync de stock para que
// la publicación no muestre más unidades de las que realmente quedan del pool compartido.
//
// Si ML devuelve 403 "access_denied", el ítem ya no es una publicación activa del lado de ML
// (cerrada por el vendedor directo en Mercado Libre, fuera de Ventaz — no hay forma de que
// Ventaz se entere en el momento, no hay webhook para esto). Confirmado empíricamente contra
// cuentas reales: en TODOS los casos observados, el mismo ml_item_id no aparecía en
// GET /users/{id}/items/search?status=active de ML. Sin este chequeo, el job reintentaba (y
// fallaba) cada 15 minutos para siempre. Se marca 'closed' (ya contemplado en el schema —
// setAllListingsStatus ya excluye 'closed' de sus bulk updates) para que
// getActiveListingsWithStock dejar de traerla y el job la ignore de acá en adelante.
export async function syncStockToMl(sellerId, mlItemId, availableQuantity) {
  const token = await getValidToken(sellerId);
  if (!token) return;
  try {
    await svc.updateItem(token, mlItemId, { available_quantity: Math.max(0, Math.round(availableQuantity)) });
  } catch (err) {
    if (err.status === 403 && err.mlError === "access_denied") {
      console.warn(`[ml] ${mlItemId} ya no está activa en Mercado Libre (cerrada fuera de Ventaz) — marcando 'closed'`);
      await repo.updateListingStatus(mlItemId, "closed", null);
      return;
    }
    throw err;
  }
}

export async function pauseListing(sellerId, mlItemId, reason = "manual") {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  try {
    await svc.setItemStatus(token, mlItemId, "paused");
  } catch (err) {
    console.error(`[ml] no se pudo pausar ${mlItemId}:`, err.message);
    const e = new Error(`No se pudo pausar en Mercado Libre: ${err.message}`);
    e.status = 502;
    throw e;
  }
  await repo.updateListingStatus(mlItemId, "paused", reason);
}

export async function reactivateListing(sellerId, mlItemId) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  try {
    await svc.setItemStatus(token, mlItemId, "active");
  } catch (err) {
    console.error(`[ml] no se pudo reactivar ${mlItemId}:`, err.message);
    const e = new Error(`No se pudo reactivar en Mercado Libre: ${err.message}`);
    e.status = 502;
    throw e;
  }
  await repo.updateListingStatus(mlItemId, "active", null);
}

// Pausa TODAS las publicaciones activas del seller — se usa cuando falla el cobro diario
// o cuando se queda sin stock físico.
export async function pauseAllSellerListings(sellerId, reason = "charge_failed") {
  const token = await getValidToken(sellerId);
  if (!token) return [];
  const itemIds = await repo.setAllListingsStatus(sellerId, "paused", reason);
  for (const mlItemId of itemIds) {
    await svc.setItemStatus(token, mlItemId, "paused").catch(err =>
      console.error(`[ml] no se pudo pausar ${mlItemId}:`, err.message));
  }
  return itemIds;
}

// Al vencer la prueba gratis o el plan pago — pausa solo las publicaciones que estén activas
// en este momento (deja intactas las ya pausadas por stock/cobro/manual, con su verdadero
// pause_reason, para no perder esa información al reactivar más adelante).
export async function pauseListingsForPlanExpiration(sellerId) {
  const token = await getValidToken(sellerId);
  if (!token) return [];
  const itemIds = await repo.pauseListingsForPlanExpiration(sellerId);
  for (const mlItemId of itemIds) {
    await svc.setItemStatus(token, mlItemId, "paused").catch(err =>
      console.error(`[ml] no se pudo pausar ${mlItemId} por vencimiento de plan:`, err.message));
  }
  return itemIds;
}

// Al pagar/renovar — reactiva únicamente las publicaciones que se habían pausado
// automáticamente por vencimiento de plan (pause_reason = 'plan_expired'). Es seguro llamarla
// siempre que el plan pasa a "active": si no hay nada pausado por esa razón, no hace nada.
export async function reactivateListingsAfterPlanRenewal(sellerId) {
  const token = await getValidToken(sellerId);
  if (!token) return [];
  const itemIds = await repo.reactivateListingsAfterPlanRenewal(sellerId);
  for (const mlItemId of itemIds) {
    await svc.setItemStatus(token, mlItemId, "active").catch(err =>
      console.error(`[ml] no se pudo reactivar ${mlItemId} tras renovar el plan:`, err.message));
  }
  return itemIds;
}

// Al cobrar bien la deuda obligatoria — reactiva únicamente las publicaciones que se habían
// pausado por cobro fallido (pause_reason = 'charge_failed'). Seguro de llamar siempre que se
// cobra bien: si no hay nada pausado por esa razón, no hace nada.
export async function reactivateListingsAfterChargeSuccess(sellerId) {
  const token = await getValidToken(sellerId);
  if (!token) return [];
  const itemIds = await repo.reactivateListingsAfterChargeSuccess(sellerId);
  for (const mlItemId of itemIds) {
    await svc.setItemStatus(token, mlItemId, "active").catch(err =>
      console.error(`[ml] no se pudo reactivar ${mlItemId} tras cobrar la deuda:`, err.message));
  }
  return itemIds;
}

export async function getListings(sellerId) {
  const listings = await repo.getListingsBySeller(sellerId);
  const withProductImages = await Promise.all(listings.map(async l => ({
    ...l,
    image_url: l.image_key ? await signKey(l.image_key) : null,
  })));

  // Costo y ganancia — misma fórmula que getPriceFloor (calcShownCost/shownCostWithOverride),
  // pidiendo cotización/plan/override UNA sola vez para todo el vendedor (no cambian entre
  // publicaciones) en vez de una vez por fila. costo_usd viene null para combos sin miembros
  // con costo cargado y para publicaciones huérfanas (product_id borrado) — en esos casos no
  // se puede calcular nada y quedan en null, no en 0 (0 sería un costo real, no "no disponible").
  const [cotizacion, { plan_id, ml_cost_markup_pct }] = await Promise.all([
    getCotizacion(), getSellerPlan(sellerId),
  ]);
  const platformPct = getSellerPlatformPct(0);
  const withCostAndProfit = withProductImages.map(l => {
    const unitCost = l.costo_usd != null
      ? shownCostWithOverride(l.costo_usd, cotizacion, platformPct, plan_id, ml_cost_markup_pct)
      : null;
    return {
      ...l,
      unit_cost: unitCost,
      profit_total: unitCost != null ? Number(l.net_revenue_total) - unitCost * Number(l.units_sold) : null,
    };
  });

  // Foto real de la publicación en Mercado Libre (no la del producto de Ventaz vinculado) — se
  // pide en vivo, sin cachear, a pedido explícito: más lento que cachear pero sin agregar
  // columnas ni un mecanismo de refresco. Un batch fallido no tira abajo el resto de la lista.
  const token = await getValidToken(sellerId);
  if (!token) return withCostAndProfit;

  const itemIds = withCostAndProfit.map(l => l.ml_item_id);
  const batches = [];
  for (let i = 0; i < itemIds.length; i += svc.ML_MULTIGET_BATCH_SIZE) {
    batches.push(itemIds.slice(i, i + svc.ML_MULTIGET_BATCH_SIZE));
  }
  const rawItems = (await Promise.all(
    batches.map(batch => svc.getItemsMultiget(token, batch).catch(() => []))
  )).flat();
  const thumbByItemId = new Map(rawItems.map(i =>
    [i.id, i.thumbnail || i.pictures?.[0]?.secure_url || i.pictures?.[0]?.url || null]));

  return withCostAndProfit.map(l => ({ ...l, ml_thumbnail_url: thumbByItemId.get(l.ml_item_id) || null }));
}

// Publicaciones reales del vendedor en Mercado Libre (en vivo, no lo que ya tenemos en
// ml_listings) — para el modal de "vincular publicación": alguien que publicó todo directo en
// ML, sin pasar por Ventaz, no tiene ninguna fila acá y por eso necesita ver sus publicaciones
// reales para poder elegir una. Se descartan las "closed" (no puede haber más ventas ahí, no
// tiene sentido ofrecerlas como destino de vinculación) — confirmado en vivo que sin filtro de
// status ML devuelve una mezcla real de active/paused/closed/under_review.
// Trae TODAS las publicaciones del vendedor (no paginadas por el orden propio de ML) para poder
// ordenar "sin vincular" primero — el motivo de ser de este modal es encontrar justamente esas,
// y si se paginara por el orden de ML podían quedar enterradas varias páginas más allá. Se busca
// todo de una sola vez (loop de searchSellerItemIds + multiget en lotes de
// ML_MULTIGET_BATCH_SIZE) y se ordena/filtra acá — la búsqueda por texto la hace el frontend
// sobre esta misma lista ya cargada, sin pedir de nuevo a ML por cada letra tipeada.
export async function getBrowsableListings(sellerId) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const conn = await repo.getConnection(sellerId);

  const allIds = [];
  let total = Infinity;
  while (allIds.length < total) {
    const { ids, total: reportedTotal } = await svc.searchSellerItemIds(token, conn.ml_user_id, { offset: allIds.length });
    total = reportedTotal;
    if (!ids.length) break;
    allIds.push(...ids);
  }

  const batches = [];
  for (let i = 0; i < allIds.length; i += svc.ML_MULTIGET_BATCH_SIZE) {
    batches.push(allIds.slice(i, i + svc.ML_MULTIGET_BATCH_SIZE));
  }
  const rawItems = (await Promise.all(batches.map(batch => svc.getItemsMultiget(token, batch)))).flat();
  const items = rawItems.filter(i => i.status !== "closed");

  const linkedRows = await repo.getListingsByItemIds(sellerId, items.map(i => i.id));
  const linkedByItemId = new Map(linkedRows.map(r => [r.ml_item_id, r]));

  const mapped = items.map(i => {
    const linked = linkedByItemId.get(i.id);
    return {
      mlItemId: i.id,
      title: i.title,
      price: i.price,
      thumbnail: i.thumbnail,
      permalink: i.permalink,
      status: i.status,
      linkedProductId: linked?.product_id || null,
      linkedProductName: linked?.product_name || null,
      isCombo: !!linked?.ml_combo_id,
    };
  });
  // Sin vincular primero (ni siquiera los combos, que van al final del todo — no se pueden
  // vincular desde acá igual) — dentro de cada grupo se respeta el orden que ya traía ML.
  mapped.sort((a, b) => {
    const rank = item => item.isCombo ? 2 : item.linkedProductId ? 1 : 0;
    return rank(a) - rank(b);
  });

  return { items: mapped, total: mapped.length };
}

// Vincula (o revincula) una publicación real de ML a un producto de Ventaz. El mlItemId llega
// del cliente como texto plano — a diferencia del flujo de admin (mlItemId siempre viene de un
// web_order_items ya cruzado con el seller), acá nada garantiza que pertenezca a esta cuenta,
// así que se confirma contra ML antes de escribir nada.
export async function linkListingToProduct(sellerId, mlItemId, productId) {
  // Mismo único chequeo que usa el resto del módulo de ML para validar un producto — no hay
  // ownership por vendedor en la tabla products en ningún lado de este módulo (es catálogo
  // compartido), así que no se inventa uno acá.
  const { rows: productRows } = await pool.query(`SELECT id, name FROM products WHERE id = $1 AND active = true`, [productId]);
  const product = productRows[0];
  if (!product) { const e = new Error("Producto no encontrado"); e.status = 404; throw e; }

  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const conn = await repo.getConnection(sellerId);

  const item = await svc.getItem(token, mlItemId).catch(() => null);
  if (!item) { const e = new Error("No se pudo encontrar esa publicación en Mercado Libre"); e.status = 404; throw e; }
  if (String(item.seller_id) !== String(conn.ml_user_id)) {
    const e = new Error("Esa publicación no pertenece a tu cuenta de Mercado Libre"); e.status = 403; throw e;
  }

  const existing = await repo.getListingByMlItemId(mlItemId);
  if (existing?.ml_combo_id) {
    const e = new Error("Esta publicación pertenece a un combo — no se puede vincular a un producto individual");
    e.status = 400; throw e;
  }

  if (existing) {
    return repo.updateListingProduct(sellerId, mlItemId, productId);
  }
  return repo.createListing(sellerId, {
    productId, mlItemId,
    permalink:    item.permalink,
    status:       item.status === "active" ? "active" : "paused",
    price:        item.price,
    mlCategoryId: item.category_id,
    mlAccountId:  conn.ml_user_id,
    mlAccountNickname: conn.ml_nickname,
  });
}

// Buscador de productos para el modal de vincular — a diferencia de searchProductsForCalculator
// (pensado para cargar peso/costo en la calculadora), acá el vendedor necesita ver una
// miniatura para confirmar que eligió el producto correcto.
export async function searchProductsForLinkModal(search) {
  if (!search || search.trim().length < 2) return [];
  const rows = await repo.searchProductsForLinking(search.trim());
  return Promise.all(rows.map(async p => ({
    id: p.id, name: p.name, sku: p.sku,
    imageUrl: p.image_key ? await signKey(p.image_key) : null,
  })));
}

export async function getSummary(sellerId) {
  return repo.getSummary(sellerId);
}

// Chequea si las fotos de una publicación ya terminaron de procesarse del lado de ML —
// cuando se suben como `source: url` (fallback del hybrid upload), ML las descarga de forma
// asíncrona y el ítem queda con sub_status "picture_download_pending" hasta que termina.
export async function getPictureStatus(sellerId, mlItemId) {
  const token = await getValidToken(sellerId);
  if (!token) { const e = new Error("Mercado Libre no está conectado"); e.status = 400; throw e; }
  const item = await svc.getItem(token, mlItemId);
  const subStatus = Array.isArray(item.sub_status) ? item.sub_status : [];
  return {
    pending: subStatus.includes("picture_download_pending"),
    thumbnail: item.thumbnail || item.pictures?.[0]?.secure_url || item.pictures?.[0]?.url || null,
  };
}
