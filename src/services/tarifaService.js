const SERVICE_MULTIPLIERS = {
  ECONOMICO: 1.0,
  PRIMERA_CLASE: 1.35,
  EJECUTIVO: 1.7
};

const DISCOUNT_RATES = {
  NINGUNO: 0.0,
  ESTUDIANTE: 0.5,
  INAPAM: 0.5,
  MENOR: 0.5,
  VIAJE_REDONDO: 0.15
};

const LICENSE_COMPATIBILITY = {
  FEDERAL_A: ['ECONOMICO', 'PRIMERA_CLASE', 'EJECUTIVO'],
  FEDERAL_B: ['ECONOMICO', 'PRIMERA_CLASE', 'EJECUTIVO'],
  FEDERAL_C: ['ECONOMICO']
};

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function calcularPrecioBoleto({ tarifaOrigen, tarifaDestino, tipoServicio, tipoDescuento }) {
  const baseTramo = Number(tarifaDestino) - Number(tarifaOrigen);
  if (Number.isNaN(baseTramo) || baseTramo <= 0) {
    return 0;
  }
  const multiplicador = SERVICE_MULTIPLIERS[tipoServicio] ?? 1.0;
  const descuento = DISCOUNT_RATES[tipoDescuento] ?? 0.0;
  const subtotal = baseTramo * multiplicador;
  const total = subtotal * (1 - descuento);
  return {
    tarifa_base_tramo: round2(baseTramo),
    multiplicador_servicio: multiplicador,
    porcentaje_descuento: descuento * 100,
    subtotal: round2(subtotal),
    precio_final: round2(total)
  };
}

function esLicenciaCompatible(tipoLicencia, tipoServicio) {
  const permitidos = LICENSE_COMPATIBILITY[tipoLicencia];
  if (!permitidos) return false;
  return permitidos.includes(tipoServicio);
}

module.exports = {
  SERVICE_MULTIPLIERS,
  DISCOUNT_RATES,
  LICENSE_COMPATIBILITY,
  calcularPrecioBoleto,
  esLicenciaCompatible,
  round2
};
