const express = require('express');
const { pool, withTransaction } = require('../db/pool');
const { AppError, asyncHandler } = require('../utils/errors');

const router = express.Router();

const ALLOWED_TRANSITIONS = {
  DOCUMENTADO: ['EN_TRANSITO', 'DESCARGADO', 'ENTREGADO', 'DEVOLUCION_PENDIENTE'],
  EN_TRANSITO: ['DESCARGADO', 'DEVOLUCION_PENDIENTE'],
  DESCARGADO: ['ENTREGADO', 'DEVOLUCION_PENDIENTE'],
  DEVOLUCION_PENDIENTE: ['ENTREGADO'],
  ENTREGADO: []
};

// Listado de equipaje con su boleto y corrida
router.get('/', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      e.*,
      b.nombre_pasajero,
      b.estado AS estado_boleto,
      a.numero_asiento,
      r.nombre_ruta
    FROM equipaje e
    JOIN boleto b ON b.id_boleto = e.id_boleto
    JOIN asiento a ON a.id_asiento = b.id_asiento
    JOIN corrida c ON c.id_corrida = e.id_corrida
    JOIN ruta r ON r.id_ruta = c.id_ruta
    ORDER BY e.id_equipaje DESC
  `);

  res.json({ ok: true, data: rows });
}));

// Historial de auditoría del equipaje
router.get('/:id/historial', asyncHandler(async (req, res) => {
  const idEquipaje = Number(req.params.id);
  if (!Number.isInteger(idEquipaje) || idEquipaje <= 0) {
    throw new AppError('ID de equipaje inválido.', 400, 'INVALID_ID');
  }

  const { rows } = await pool.query(`
    SELECT * FROM historial_equipaje
    WHERE id_equipaje = $1
    ORDER BY fecha_cambio ASC, id_historial ASC
  `, [idEquipaje]);

  res.json({ ok: true, data: rows });
}));

// Endpoint 8: PATCH /api/equipaje/:id/estado (dispara trg_after_update_equipaje)
router.patch('/:id/estado', asyncHandler(async (req, res) => {
  const idEquipaje = Number(req.params.id);
  const { estado, validado_por_talon, fecha_entrega, observacion_estado } = req.body;

  if (!Number.isInteger(idEquipaje) || idEquipaje <= 0 || !estado) {
    throw new AppError('Se requiere un ID de equipaje válido y el nuevo estado.', 400, 'VALIDATION_ERROR');
  }

  const data = await withTransaction(async (client) => {
    const eqRes = await client.query('SELECT * FROM equipaje WHERE id_equipaje = $1 FOR UPDATE', [idEquipaje]);
    if (eqRes.rowCount === 0) {
      throw new AppError(`El equipaje ${idEquipaje} no existe.`, 404, 'EQUIPAJE_NOT_FOUND');
    }
    const actual = eqRes.rows[0];

    if (actual.estado !== estado) {
      const permitidos = ALLOWED_TRANSITIONS[actual.estado] || [];
      if (!permitidos.includes(estado)) {
        throw new AppError(
          `Transición de estado no permitida: ${actual.estado} → ${estado}.`,
          409,
          'INVALID_BAGGAGE_TRANSITION'
        );
      }
    }

    const validadoTalonFinal =
      validado_por_talon !== undefined ? Boolean(validado_por_talon) : actual.validado_por_talon;
    const fechaEntregaFinal =
      fecha_entrega !== undefined ? (fecha_entrega || null) : actual.fecha_entrega;
    const observacionFinal =
      observacion_estado !== undefined && String(observacion_estado).trim() !== ''
        ? String(observacion_estado).trim()
        : null;

    // Actualiza equipaje -> PostgreSQL dispara trg_before_equipaje_entrega y trg_after_update_equipaje
    const updateRes = await client.query(`
      UPDATE equipaje
      SET estado = $1,
          validado_por_talon = $2,
          fecha_entrega = $3,
          observacion_estado = $4
      WHERE id_equipaje = $5
      RETURNING *
    `, [estado, validadoTalonFinal, fechaEntregaFinal, observacionFinal, idEquipaje]);

    const historialRes = await client.query(`
      SELECT * FROM historial_equipaje
      WHERE id_equipaje = $1
      ORDER BY fecha_cambio ASC, id_historial ASC
    `, [idEquipaje]);

    return {
      equipaje: updateRes.rows[0],
      historial: historialRes.rows,
      trigger_ejecutado: 'trg_after_update_equipaje'
    };
  });

  res.json({
    ok: true,
    message: `Equipaje #${idEquipaje} actualizado a estado ${data.equipaje.estado}.`,
    data
  });
}));

module.exports = router;
