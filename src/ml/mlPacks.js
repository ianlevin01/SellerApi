// Publicaciones que se venden como PACK pero en Ventaz están vinculadas al producto suelto: cada unidad
// vendida de la publicación son N unidades del producto. Es lo que hace que el mail de despacho cuente
// bien las unidades y que el costo de producto (deuda, "Mis pedidos" y Rentabilidad) cuente las N.
// Clave: ml_item_id de la publicación; valor: unidades del producto por cada venta.
export const PACK_UNITS = {
  MLA2230394081: 2, // "Luz led pared recargable rgb sensor ... x2" → LAMPARA DE PARED DOBLE CON SENSOR RGB (SD-01)
};

export const packUnits = (mlItemId) => PACK_UNITS[String(mlItemId ?? "")] || 1;
