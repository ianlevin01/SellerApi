// Costo del envío Flex por zona de entrega — tarifario del courier (Urbanix) que hace las entregas
// Flex. Se usa para calcular el costo real de cada venta Flex en Rentabilidad (ver mlFlexService).
//
// Mercado Libre NO manda la zona: solo la localidad (city.name, por ej. "El Talar" o "Palermo"), la
// provincia y el código postal del comprador. El tarifario, en cambio, es por partido/zona
// ("TIGRE", "CABA", "MATANZA NORTE"), así que hay que pasar de una cosa a la otra:
//   1) Capital Federal → siempre "CABA" (ML manda el barrio como localidad).
//   2) Localidades que tienen tarifa propia dentro de su partido (Nordelta, Villa Rosa, etc.).
//   3) El resto: localidad → partido (LOCALITY_PARTIDO, armada con la API pública Georef de
//      datos.gob.ar y revisada a mano; para una localidad nueva se consulta Georef en vivo y solo
//      se acepta una coincidencia exacta y única) → zona del tarifario.
//   4) La Matanza se parte en NORTE/SUR según el código postal.
// Si no se puede ubicar la localidad en una zona, la entrega se cuenta igual a una tarifa estándar
// (DEFAULT_FLEX_PRICE): las diferencias entre zonas son chicas y es mejor que toda venta Flex lleve su
// costo de entrega a que alguna quede en cero. En ese caso zone = null y estimated = true, para que se
// vea que la zona no se pudo determinar.

// Precio por zona (ARS por envío entregado). Actualizar acá cuando cambie el tarifario.
export const FLEX_TARIFF = {
  "ALMIRANTE BROWN": 4800, "AVELLANEDA": 3960, "BERAZATEGUI": 4800, "BERISSO": 7200, "CABA": 3000,
  "CAMPANA": 7200, "CAÑUELAS": 7200, "DEL VISO": 7200, "DERQUI": 7200, "ENSENADA": 7200, "ESCOBAR": 7200,
  "ESTEBAN ECHEVERRIA": 4800, "EZEIZA": 4800, "FLORENCIO VARELA": 4800, "GARIN": 7200, "GENERAL RODRIGUEZ": 7200,
  "GUERNICA": 7200, "HURLINGHAM": 3960, "INGENIERO MASCHWITZ": 7200, "ITUZAINGO": 3960, "JOSE C PAZ": 4800,
  "LA PLATA": 7200, "LANUS": 3960, "LOMAS DE ZAMORA": 3960, "LUJAN": 7200, "MALVINAS ARGENTINAS": 4800,
  "MARCOS PAZ": 7200, "MATANZA NORTE": 3960, "MATANZA SUR": 4800, "MERLO": 4800, "MORENO": 4800, "MORON": 3960,
  "NORDELTA": 7200, "PILAR": 7200, "QUILMES": 4800, "SAN FERNANDO": 3960, "SAN ISIDRO": 3960, "SAN MARTIN": 3960,
  "SAN MIGUEL": 4800, "SAN VICENTE": 7200, "TIGRE": 4800, "TRES DE FEBRERO": 3960, "VICENTE LOPEZ": 3960,
  "VILLA ROSA": 7200, "ZARATE": 7200,
  "CORONEL BRANDSEN": 6207.13, // en el tarifario figura con decimales (no es un precio "redondo") — confirmar
};

// Tarifa que se usa cuando la zona no se puede determinar (la del escalón más común del conurbano).
export const DEFAULT_FLEX_PRICE = 4800;

export const normalizeGeoName = (s) => String(s ?? "")
  .normalize("NFD").replace(/\p{Diacritic}/gu, "").toUpperCase()
  .replace(/[^A-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

const TARIFF_BY_NORM = new Map(Object.entries(FLEX_TARIFF).map(([zone, price]) => [normalizeGeoName(zone), { zone: normalizeGeoName(zone), price }]));

// Partidos cuyo nombre en el tarifario es otro.
const PARTIDO_TO_ZONE = {
  "GENERAL SAN MARTIN": "SAN MARTIN",
  "PRESIDENTE PERON":   "GUERNICA",
};

// Localidades con tarifa propia, distinta a la de su partido (o que el tarifario lista aparte).
const LOCALITY_ZONE_OVERRIDES = {
  "NORDELTA": "NORDELTA", "VILLA ROSA": "VILLA ROSA", "DEL VISO": "DEL VISO", "DERQUI": "DERQUI",
  "GARIN": "GARIN", "INGENIERO MASCHWITZ": "INGENIERO MASCHWITZ", "GUERNICA": "GUERNICA",
};

// La Matanza figura partida en dos zonas en el tarifario; ML solo manda "La Matanza", así que se
// resuelve por código postal. CP 1753 (Villa Luzuriaga) confirmado como NORTE con la etiqueta real
// de Flex de un envío ("LA MATANZA NORTE"); el resto sigue la geografía del partido — confirmar con el
// courier. La diferencia de tarifa entre las dos zonas es chica, así que un CP que no esté en ninguna
// lista (ej. 1785) se cuenta como SUR.
const MATANZA_NORTE_ZIPS = new Set(["1704", "1752", "1753", "1754", "1766", "1768", "1770", "1772", "1778"]);
const MATANZA_SUR_ZIPS   = new Set(["1755", "1757", "1759", "1763", "1765"]);

// Localidad (como la manda ML, normalizada) → partido de la provincia de Buenos Aires.
const LOCALITY_PARTIDO = {
  "ALEJANDRO KORN": "San Vicente",
  "ALMIRANTE BROWN": "Almirante Brown",
  "ARTURO SEGUI": "La Plata",
  "AVELLANEDA": "Avellaneda",
  "BANFIELD": "Lomas de Zamora",
  "BECCAR": "San Isidro",
  "BELLA VISTA": "San Miguel",
  "BENAVIDEZ": "Tigre",
  "BERAZATEGUI": "Berazategui",
  "BERNAL OESTE": "Quilmes",
  "BILLINGHURST": "General San Martín",
  "BOULOGNE": "San Isidro",
  "CAMPANA": "Campana",
  "CANNING": "Esteban Echeverría",
  "CANUELAS": "Cañuelas",
  "CARLOS SPEGAZZINI": "Ezeiza",
  "CASEROS": "Tres de Febrero",
  "CASTELAR": "Morón",
  "DOCK SUD": "Avellaneda",
  "DON BOSCO": "Quilmes",
  "DON TORCUATO": "Tigre",
  "EL TALAR": "Tigre",
  "ENSENADA": "Ensenada",
  "ESCOBAR": "Escobar",
  "ESTEBAN ECHEVERRIA": "Esteban Echeverría",
  "EZEIZA": "Ezeiza",
  "EZPELETA ESTE": "Quilmes",
  "EZPELETA OESTE": "Quilmes",
  "FLORENCIO VARELA": "Florencio Varela",
  "FLORIDA OESTE": "Vicente López",
  "FRANCISCO ALVAREZ": "Moreno",
  "GENERAL PACHECO": "Tigre",
  "GENERAL RODRIGUEZ": "General Rodríguez",
  "GENERAL SAN MARTIN": "General San Martín",
  "GOBERNADOR COSTA": "Florencio Varela",
  "GRAND BOURG": "Malvinas Argentinas",
  "HAEDO": "Morón",
  "HUDSON": "Berazategui",
  "HURLINGHAM": "Hurlingham",
  "ITUZAINGO": "Ituzaingó",
  "JAUREGUI": "Luján",
  "JAUREGUI JOSE MARIA": "Luján",
  "JOSE C PAZ": "José C. Paz",
  "JOSE CLEMENTE PAZ": "José C. Paz",
  "LA LUCILA": "Vicente López",
  "LA MATANZA": "La Matanza",
  "LA PLATA": "La Plata",
  "LA UNION": "Ezeiza",
  "LANUS": "Lanús",
  "LIBERTAD": "Merlo",
  "LLAVALLOL": "Lomas de Zamora",
  "LOMAS DE ZAMORA": "Lomas de Zamora",
  "LOS CARDALES": "Campana",
  "LOS POLVORINES": "Malvinas Argentinas",
  "LUJAN": "Luján",
  "MANUEL B GONNET": "La Plata",
  "MARIANO ACOSTA": "Merlo",
  "MARTINEZ": "San Isidro",
  "MELCHOR ROMERO": "La Plata",
  "MERLO": "Merlo",
  "MORENO": "Moreno",
  "MORON": "Morón",
  "MUNIZ": "San Miguel",
  "MUNRO": "Vicente López",
  "NORDELTA": "Tigre",
  "OLIVOS": "Vicente López",
  "PABLO NOGUES": "Malvinas Argentinas",
  "PARQUE SAN MARTIN": "Merlo",
  "PASO DEL REY": "Moreno",
  "PEREYRA": "Berazategui",
  "PILAR": "Pilar",
  "PINEYRO": "Avellaneda",
  "PLATANOS": "Berazategui",
  "PRESIDENTE PERON": "Presidente Perón",
  "QUILMES": "Quilmes",
  "QUILMES OESTE": "Quilmes",
  "RICARDO ROJAS": "Tigre",
  "RINCON DE MILBERG": "Tigre",
  "SAN ANDRES": "General San Martín",
  "SAN FERNANDO": "San Fernando",
  "SAN FRANCISCO SOLANO": "Quilmes",
  "SAN ISIDRO": "San Isidro",
  "SAN MIGUEL": "San Miguel",
  "SAN VICENTE": "San Vicente",
  "TEMPERLEY": "Lomas de Zamora",
  "TIGRE": "Tigre",
  "TRES DE FEBRERO": "Tres de Febrero",
  "TRISTAN SUAREZ": "Ezeiza",
  "TRONCOS DEL TALAR": "Tigre",
  "VICENTE CASARES": "Cañuelas",
  "VICENTE LOPEZ": "Vicente López",
  "VICTORIA": "San Fernando",
  "VILLA BALLESTER": "General San Martín",
  "VILLA CENTENARIO": "Lomas de Zamora",
  "VILLA DE MAYO": "Malvinas Argentinas",
  "VILLA DOMINICO": "Avellaneda",
  "VILLA ELVIRA": "La Plata",
  "VILLA LA FLORIDA": "Quilmes",
  "VILLA LYNCH": "General San Martín",
  "VILLA MADERO LA MATANZA": "La Matanza",
  "VILLA MARTELLI": "Vicente López",
  "VILLA ROSA": "Pilar",
  "VILLA TESEI": "Hurlingham",
  "VILLA UDAONDO": "Ituzaingó",
  "WILDE": "Avellaneda",
  "WILLIAM C MORRIS": "Hurlingham",
  "ZARATE": "Zárate",

};

const georefCache = new Map();

// Partido de una localidad de Buenos Aires que no está en LOCALITY_PARTIDO, vía Georef. Solo acepta
// una coincidencia EXACTA de nombre con un único partido — nunca adivina (una localidad homónima en
// otro partido daría una tarifa equivocada). Devuelve null ante cualquier duda o error.
async function georefPartido(city) {
  const key = normalizeGeoName(city);
  if (georefCache.has(key)) return georefCache.get(key);
  let partido = null;
  try {
    const url = "https://apis.datos.gob.ar/georef/api/localidades?" + new URLSearchParams({
      nombre: String(city).split(",")[0].trim(), provincia: "Buenos Aires", campos: "nombre,departamento.nombre", max: "10",
    });
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const exact = ((await res.json()).localidades || []).filter(l => normalizeGeoName(l.nombre) === key);
      const partidos = [...new Set(exact.map(l => l.departamento?.nombre).filter(Boolean))];
      if (partidos.length === 1) partido = partidos[0];
    }
  } catch { /* sin red / timeout: se deja sin resolver */ }
  georefCache.set(key, partido);
  return partido;
}

function zoneFromPartido(partidoNorm, zip) {
  if (partidoNorm === "LA MATANZA") {
    const z = String(zip ?? "").trim();
    if (MATANZA_NORTE_ZIPS.has(z)) return "MATANZA NORTE";
    return "MATANZA SUR"; // MATANZA_SUR_ZIPS, y cualquier CP que no figure en ninguna lista
  }
  const zone = PARTIDO_TO_ZONE[partidoNorm] || partidoNorm;
  return TARIFF_BY_NORM.has(zone) ? zone : null;
}

// { zone, price, partido, estimated }. Si no hay forma segura de saber la zona: zone null, price =
// DEFAULT_FLEX_PRICE y estimated true. `lookup` en false evita la consulta a Georef (pruebas/masivos).
export async function resolveFlexZone(address, options = {}) {
  const found = await findFlexZone(address, options);
  return found.zone
    ? { ...found, estimated: false }
    : { zone: null, price: DEFAULT_FLEX_PRICE, partido: found.partido, estimated: true };
}

async function findFlexZone({ state, city, zip }, { lookup = true } = {}) {
  const stateNorm = normalizeGeoName(state);
  if (stateNorm === "CAPITAL FEDERAL" || stateNorm === "CABA" || stateNorm.startsWith("CIUDAD AUTONOMA")) {
    return { zone: "CABA", price: FLEX_TARIFF.CABA, partido: "CABA" };
  }
  const cityNorm = normalizeGeoName(String(city ?? "").split(",")[0]);
  const cityFull = normalizeGeoName(city);
  if (!cityNorm) return { zone: null, price: null, partido: null };

  const override = LOCALITY_ZONE_OVERRIDES[cityNorm];
  if (override) return { zone: override, price: TARIFF_BY_NORM.get(override).price, partido: null };

  let partido = LOCALITY_PARTIDO[cityFull] || LOCALITY_PARTIDO[cityNorm] || null;
  if (!partido && TARIFF_BY_NORM.has(cityNorm)) partido = cityNorm; // la "localidad" ya es un partido/zona del tarifario
  if (!partido && lookup && stateNorm === "BUENOS AIRES") partido = await georefPartido(city);
  if (!partido) return { zone: null, price: null, partido: null };

  const zone = zoneFromPartido(normalizeGeoName(partido), zip);
  return { zone, price: zone ? TARIFF_BY_NORM.get(zone).price : null, partido };
}
