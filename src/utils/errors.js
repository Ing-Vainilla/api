class AppError extends Error {
  constructor(message, statusCode = 400, code = 'BUSINESS_RULE_ERROR', details = null) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const UNIQUE_CONSTRAINT_MESSAGES = {
  uq_conductor_rol_activo: 'Ya existe un conductor activo asignado con ese mismo rol en la corrida.',
  uq_conductor_unico_activo_corrida: 'El conductor ya tiene otro rol activo en esta misma corrida.',
  uq_unidad_activa_corrida: 'La corrida ya cuenta con un autobús activo asignado.',
  equipaje_codigo_talon_key: 'El código de talón ya se encuentra registrado en otro equipaje.'
};

const CHECK_CONSTRAINT_MESSAGES = {
  chk_boleto_tramo: 'La escala de origen debe ser menor que la escala de destino.',
  chk_equipaje_peso_positivo: 'El peso del equipaje debe ser mayor a 0 kg.',
  chk_equipaje_entrega: 'Para marcar ENTREGADO debe validarse el talón y registrarse fecha_entrega.',
  chk_corrida_horario_prog: 'La fecha/hora de llegada programada debe ser posterior a la de salida.',
  chk_asig_anden_prog: 'La hora de fin programada del andén debe ser posterior a la de inicio.'
};

/**
 * Traduce errores nativos de PostgreSQL (SQLSTATE) a respuestas HTTP estructuradas
 * para que el frontend muestre claramente bloqueos de triggers y restricciones.
 */
function mapPostgresError(err) {
  if (!err || !err.code) return null;

  switch (err.code) {
    case 'P0001': // RAISE EXCEPTION en triggers PL/pgSQL
      return {
        statusCode: 409,
        code: 'TRIGGER_BLOCKED',
        sqlstate: err.code,
        source: 'POSTGRES_TRIGGER',
        message: err.message,
        detail: err.detail || null,
        hint: err.hint || null,
        constraint: err.constraint || null
      };
    case '23505': // unique_violation
      return {
        statusCode: 409,
        code: 'UNIQUE_VIOLATION',
        sqlstate: err.code,
        source: 'POSTGRES_UNIQUE_INDEX',
        message: UNIQUE_CONSTRAINT_MESSAGES[err.constraint] || 'Conflicto de unicidad en la base de datos.',
        detail: err.detail || null,
        constraint: err.constraint || null
      };
    case '23503': // foreign_key_violation
      return {
        statusCode: 400,
        code: 'FOREIGN_KEY_VIOLATION',
        sqlstate: err.code,
        source: 'POSTGRES_FOREIGN_KEY',
        message: 'Uno de los identificadores referenciados no existe o tiene dependencias activas.',
        detail: err.detail || null,
        constraint: err.constraint || null
      };
    case '23514': // check_violation
      return {
        statusCode: 422,
        code: 'CHECK_VIOLATION',
        sqlstate: err.code,
        source: 'POSTGRES_CHECK_CONSTRAINT',
        message: CHECK_CONSTRAINT_MESSAGES[err.constraint] || 'Los datos incumplen una restricción CHECK de PostgreSQL.',
        detail: err.detail || null,
        constraint: err.constraint || null
      };
    case '22P02': // invalid_text_representation (enum / int / timestamp inválido)
      return {
        statusCode: 400,
        code: 'INVALID_INPUT_FORMAT',
        sqlstate: err.code,
        source: 'POSTGRES_TYPE_CHECK',
        message: `Formato o valor ENUM inválido: ${err.message}`,
        detail: err.detail || null,
        constraint: null
      };
    case '23502': // not_null_violation
      return {
        statusCode: 400,
        code: 'NOT_NULL_VIOLATION',
        sqlstate: err.code,
        source: 'POSTGRES_NOT_NULL',
        message: `Falta un campo obligatorio (${err.column || 'desconocido'}).`,
        detail: err.detail || null,
        constraint: null
      };
    default:
      return null;
  }
}

function errorHandler(err, req, res, next) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      ok: false,
      error: {
        code: err.code,
        sqlstate: null,
        source: 'BACKEND_SERVICE',
        message: err.message,
        detail: err.details
      }
    });
  }

  const pgMapped = mapPostgresError(err);
  if (pgMapped) {
    return res.status(pgMapped.statusCode).json({
      ok: false,
      error: pgMapped
    });
  }

  console.error('[API Error]', err);
  return res.status(500).json({
    ok: false,
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      sqlstate: err.code || null,
      source: 'SERVER',
      message: 'Error interno inesperado en el servidor.',
      detail: process.env.NODE_ENV === 'production' ? null : err.message
    }
  });
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = { AppError, errorHandler, asyncHandler };
