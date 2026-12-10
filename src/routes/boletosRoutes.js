const express = require('express');
const { pool, withTransaction } = require('../db/pool');
const { AppError, asyncHandler } = require('../utils/errors');
const { calcularPrecioBoleto, round2 } = require('../services/tarifaService');

const router = express.Router();

// Listado de boletos
router.get('/', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      b.*,
      a.numero_asiento,
      a.ubicacion,
      c.id_ruta,
      c.tipo_servicio,
      c.fecha_hora_salida_prog,
      c.estado AS estado_corrida,
      r.nombre_ruta,
      t_orig.codigo_terminal AS codigo_origen,
      t_dest.codigo_terminal AS codigo_destino
    FROM boleto b
    JOIN asiento a ON a.id_asiento = b.id_asiento
    JOIN corrida c ON c.id_corrida = b.id_corrida
    JOIN ruta r ON r.id_ruta = c.id_ruta
    LEFT JOIN ruta_escala re_orig ON re_orig.id_ruta = c.id_ruta AND re_orig.orden_escala = b.orden_escala_origen
    LEFT JOIN terminal t_orig ON t_orig.id_terminal = re_orig.id_terminal
    LEFT JOIN ruta_escala re_dest ON re_dest.id_ruta = c.id_ruta AND re_dest.orden_escala = b.orden_escala_destino
    LEFT JOIN terminal t_dest ON t_dest.id_terminal = re_dest.id_terminal
    ORDER BY b.id_boleto DESC
  `);

  res.json({ ok: true, data: rows });
}));

// Historial de cambios y pagos de un boleto
router.get('/:id/historial', asyncHandler(async (req, res) => {
  const idBoleto = Number(req.params.id);
  if (!Number.isInteger(idBoleto) || idBoleto <= 0) {
    throw new AppError('ID de boleto inválido.', 400, 'INVALID_ID');
  }

  const [cambiosRes, pagosRes] = await Promise.all([
    pool.query(`
      SELECT hb.*,
             a_ant.numero_asiento AS asiento_anterior,
             a_nvo.numero_asiento AS asiento_nuevo
      FROM historial_boleto hb
      LEFT JOIN asiento a_ant ON a_ant.id_asiento = hb.id_asiento_anterior
      LEFT JOIN asiento a_nvo ON a_nvo.id_asiento = hb.id_asiento_nuevo
      WHERE hb.id_boleto = $1
      ORDER BY hb.fecha_cambio ASC, hb.id_historial_boleto ASC
    `, [idBoleto]),
    pool.query(`
      SELECT * FROM pago_boleto WHERE id_boleto = $1 ORDER BY fecha_pago ASC, id_pago ASC
    `, [idBoleto])
  ]);

  res.json({
    ok: true,
    data: {
      cambios: cambiosRes.rows,
      pagos: pagosRes.rows
    }
  });
}));

// Endpoint 5: POST /api/boletos (dispara trg_before_boleto_traslape INSERT)
router.post('/', asyncHandler(async (req, res) => {
  const {
    id_corrida,
    id_asiento,
    orden_escala_origen,
    orden_escala_destino,
    nombre_pasajero,
    tipo_descuento = 'NINGUNO',
    estado = 'CONFIRMADO',
    metodo_pago = 'TARJETA'
  } = req.body;

  if (!id_corrida || !id_asiento || !orden_escala_origen || !orden_escala_destino || !nombre_pasajero) {
    throw new AppError(
      'Campos obligatorios: id_corrida, id_asiento, orden_escala_origen, orden_escala_destino, nombre_pasajero.',
      400,
      'VALIDATION_ERROR'
    );
  }

  const data = await withTransaction(async (client) => {
    // Lock sobre corrida para evitar condiciones de carrera entre ventas simultáneas
    const corridaRes = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [id_corrida]);
    if (corridaRes.rowCount === 0) {
      throw new AppError(`La corrida ${id_corrida} no existe.`, 404, 'CORRIDA_NOT_FOUND');
    }
    const corrida = corridaRes.rows[0];

    if (corrida.estado !== 'PROGRAMADA') {
      throw new AppError(
        `No es posible vender boletos para la corrida #${id_corrida} porque su estado es ${corrida.estado}.`,
        409,
        'CORRIDA_NOT_AVAILABLE'
      );
    }

    // Validar que las escalas existan en la ruta de la corrida
    const escalasRes = await client.query(`
      SELECT * FROM ruta_escala
      WHERE id_ruta = $1 AND orden_escala IN ($2, $3)
    `, [corrida.id_ruta, orden_escala_origen, orden_escala_destino]);

    const escalaOrig = escalasRes.rows.find((e) => e.orden_escala === Number(orden_escala_origen));
    const escalaDest = escalasRes.rows.find((e) => e.orden_escala === Number(orden_escala_destino));

    if (!escalaOrig || !escalaDest) {
      throw new AppError(
        `Las escalas (${orden_escala_origen} → ${orden_escala_destino}) no corresponden a la ruta de la corrida #${id_corrida}.`,
        400,
        'INVALID_ROUTE_SEGMENT'
      );
    }

    if (Number(orden_escala_origen) >= Number(orden_escala_destino)) {
      throw new AppError(
        'La escala de origen debe ser menor que la escala de destino.',
        400,
        'INVALID_SEGMENT_ORDER'
      );
    }

    const desglosePrecio = calcularPrecioBoleto({
      tarifaOrigen: escalaOrig.tarifa_base_desde_origen,
      tarifaDestino: escalaDest.tarifa_base_desde_origen,
      tipoServicio: corrida.tipo_servicio,
      tipoDescuento: tipo_descuento
    });

    // Inserta boleto -> PostgreSQL dispara trg_before_boleto_traslape y valida coherencia asiento-bus + traslape por tramo
    const insertRes = await client.query(`
      INSERT INTO boleto (
        id_corrida, id_asiento, orden_escala_origen, orden_escala_destino,
        nombre_pasajero, tipo_descuento, precio_pagado, estado
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `, [
      id_corrida,
      id_asiento,
      orden_escala_origen,
      orden_escala_destino,
      nombre_pasajero.trim(),
      tipo_descuento,
      desglosePrecio.precio_final,
      estado
    ]);
    const boleto = insertRes.rows[0];

    await client.query(`
      INSERT INTO historial_boleto (
        id_boleto, tipo_evento, id_corrida_nueva, id_asiento_nuevo,
        orden_origen_nuevo, orden_destino_nuevo, estado_nuevo, motivo
      )
      VALUES ($1, 'EMISION', $2, $3, $4, $5, $6, 'Emisión inicial de boleto por tramo')
    `, [boleto.id_boleto, boleto.id_corrida, boleto.id_asiento, boleto.orden_escala_origen, boleto.orden_escala_destino, boleto.estado]);

    await client.query(`
      INSERT INTO pago_boleto (id_boleto, tipo_movimiento, monto, metodo_pago, referencia)
      VALUES ($1, 'PAGO', $2, $3, $4)
    `, [boleto.id_boleto, boleto.precio_pagado, metodo_pago, `BOL-${boleto.id_boleto}`]);

    return {
      boleto,
      desglose_precio: desglosePrecio,
      trigger_validado: 'trg_before_boleto_traslape'
    };
  });

  res.status(201).json({
    ok: true,
    message: `Boleto #${data.boleto.id_boleto} emitido por $${data.boleto.precio_pagado} MXN (tramo ${data.boleto.orden_escala_origen} → ${data.boleto.orden_escala_destino}).`,
    data
  });
}));

// Endpoint 6: PATCH /api/boletos/:id/cambiar-asiento (dispara trg_before_boleto_traslape UPDATE)
router.patch('/:id/cambiar-asiento', asyncHandler(async (req, res) => {
  const idBoleto = Number(req.params.id);
  const {
    id_corrida,
    id_asiento,
    orden_escala_origen,
    orden_escala_destino,
    motivo = 'Solicitud de pasajero'
  } = req.body;

  if (!Number.isInteger(idBoleto) || idBoleto <= 0) {
    throw new AppError('ID de boleto inválido.', 400, 'INVALID_ID');
  }

  const data = await withTransaction(async (client) => {
    const boletoRes = await client.query('SELECT * FROM boleto WHERE id_boleto = $1 FOR UPDATE', [idBoleto]);
    if (boletoRes.rowCount === 0) {
      throw new AppError(`El boleto ${idBoleto} no existe.`, 404, 'BOLETO_NOT_FOUND');
    }
    const boletoActual = boletoRes.rows[0];

    if (boletoActual.estado === 'CANCELADO') {
      throw new AppError(`El boleto #${idBoleto} está CANCELADO y no puede modificarse.`, 409, 'BOLETO_CANCELLED');
    }

    const nuevaCorridaId = Number(id_corrida || boletoActual.id_corrida);
    const nuevoAsientoId = Number(id_asiento || boletoActual.id_asiento);
    const nuevoOrigen = Number(orden_escala_origen || boletoActual.orden_escala_origen);
    const nuevoDestino = Number(orden_escala_destino || boletoActual.orden_escala_destino);

    if (
      nuevaCorridaId === boletoActual.id_corrida &&
      nuevoAsientoId === boletoActual.id_asiento &&
      nuevoOrigen === boletoActual.orden_escala_origen &&
      nuevoDestino === boletoActual.orden_escala_destino
    ) {
      throw new AppError('Debe indicar al menos un cambio en asiento, tramo o corrida.', 400, 'NO_CHANGES');
    }

    // Lock sobre la corrida destino
    const corridaRes = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [nuevaCorridaId]);
    if (corridaRes.rowCount === 0) {
      throw new AppError(`La corrida destino ${nuevaCorridaId} no existe.`, 404, 'CORRIDA_NOT_FOUND');
    }
    const corridaDestino = corridaRes.rows[0];

    if (corridaDestino.estado !== 'PROGRAMADA') {
      throw new AppError(`La corrida #${nuevaCorridaId} no está disponible (${corridaDestino.estado}).`, 409, 'CORRIDA_NOT_AVAILABLE');
    }

    // Si cambia de corrida y tiene equipaje documentado, verificar compatibilidad
    if (nuevaCorridaId !== boletoActual.id_corrida) {
      const eqRes = await client.query(`SELECT id_equipaje, estado FROM equipaje WHERE id_boleto = $1`, [idBoleto]);
      if (eqRes.rows.some((e) => e.estado !== 'DOCUMENTADO')) {
        throw new AppError(
          'No se puede cambiar de corrida un boleto con equipaje ya en tránsito o entregado.',
          409,
          'BAGGAGE_PREVENTS_CORRIDA_CHANGE'
        );
      }
    }

    const escalasRes = await client.query(`
      SELECT * FROM ruta_escala
      WHERE id_ruta = $1 AND orden_escala IN ($2, $3)
    `, [corridaDestino.id_ruta, nuevoOrigen, nuevoDestino]);

    const escalaOrig = escalasRes.rows.find((e) => e.orden_escala === nuevoOrigen);
    const escalaDest = escalasRes.rows.find((e) => e.orden_escala === nuevoDestino);

    if (!escalaOrig || !escalaDest || nuevoOrigen >= nuevoDestino) {
      throw new AppError(
        `El tramo solicitado (${nuevoOrigen} → ${nuevoDestino}) no es válido para la corrida #${nuevaCorridaId}.`,
        400,
        'INVALID_ROUTE_SEGMENT'
      );
    }

    const nuevoDesglose = calcularPrecioBoleto({
      tarifaOrigen: escalaOrig.tarifa_base_desde_origen,
      tarifaDestino: escalaDest.tarifa_base_desde_origen,
      tipoServicio: corridaDestino.tipo_servicio,
      tipoDescuento: boletoActual.tipo_descuento
    });
    const diferencia = round2(nuevoDesglose.precio_final - Number(boletoActual.precio_pagado));

    // Actualiza boleto -> PostgreSQL dispara trg_before_boleto_traslape (UPDATE)
    const updateRes = await client.query(`
      UPDATE boleto
      SET id_corrida = $1,
          id_asiento = $2,
          orden_escala_origen = $3,
          orden_escala_destino = $4,
          precio_pagado = $5
      WHERE id_boleto = $6
      RETURNING *
    `, [nuevaCorridaId, nuevoAsientoId, nuevoOrigen, nuevoDestino, nuevoDesglose.precio_final, idBoleto]);
    const boletoActualizado = updateRes.rows[0];

    let tipoEvento = 'CAMBIO_ASIENTO';
    if (nuevaCorridaId !== boletoActual.id_corrida) tipoEvento = 'CAMBIO_CORRIDA';
    else if (nuevoOrigen !== boletoActual.orden_escala_origen || nuevoDestino !== boletoActual.orden_escala_destino) {
      tipoEvento = 'CAMBIO_TRAMO';
    }

    await client.query(`
      INSERT INTO historial_boleto (
        id_boleto, tipo_evento,
        id_corrida_anterior, id_corrida_nueva,
        id_asiento_anterior, id_asiento_nuevo,
        orden_origen_anterior, orden_destino_anterior,
        orden_origen_nuevo, orden_destino_nuevo,
        estado_anterior, estado_nuevo, motivo
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    `, [
      idBoleto,
      tipoEvento,
      boletoActual.id_corrida,
      boletoActualizado.id_corrida,
      boletoActual.id_asiento,
      boletoActualizado.id_asiento,
      boletoActual.orden_escala_origen,
      boletoActual.orden_escala_destino,
      boletoActualizado.orden_escala_origen,
      boletoActualizado.orden_escala_destino,
      boletoActual.estado,
      boletoActualizado.estado,
      motivo
    ]);

    if (diferencia > 0) {
      await client.query(`
        INSERT INTO pago_boleto (id_boleto, tipo_movimiento, monto, metodo_pago, referencia)
        VALUES ($1, 'CARGO_CAMBIO', $2, 'AJUSTE_TARIFA', $3)
      `, [idBoleto, diferencia, `AJUSTE-BOL-${idBoleto}`]);
    } else if (diferencia < 0) {
      await client.query(`
        INSERT INTO pago_boleto (id_boleto, tipo_movimiento, monto, metodo_pago, referencia)
        VALUES ($1, 'REEMBOLSO', $2, 'AJUSTE_TARIFA', $3)
      `, [idBoleto, Math.abs(diferencia), `DEV-BOL-${idBoleto}`]);
    }

    return {
      boleto_anterior: boletoActual,
      boleto_actualizado: boletoActualizado,
      diferencia_tarifa: diferencia,
      trigger_validado: 'trg_before_boleto_traslape'
    };
  });

  res.json({
    ok: true,
    message: `Boleto #${idBoleto} reubicado correctamente (asiento ID ${data.boleto_actualizado.id_asiento}, tramo ${data.boleto_actualizado.orden_escala_origen} → ${data.boleto_actualizado.orden_escala_destino}).`,
    data
  });
}));

// Endpoint 7: POST /api/boletos/:id/equipaje
router.post('/:id/equipaje', asyncHandler(async (req, res) => {
  const idBoleto = Number(req.params.id);
  const { codigo_talon, descripcion, peso_kg, observacion_estado } = req.body;

  if (!Number.isInteger(idBoleto) || idBoleto <= 0 || !descripcion || peso_kg === undefined) {
    throw new AppError('Campos obligatorios: descripcion y peso_kg.', 400, 'VALIDATION_ERROR');
  }

  const data = await withTransaction(async (client) => {
    const boletoRes = await client.query('SELECT * FROM boleto WHERE id_boleto = $1', [idBoleto]);
    if (boletoRes.rowCount === 0) {
      throw new AppError(`El boleto ${idBoleto} no existe.`, 404, 'BOLETO_NOT_FOUND');
    }
    const boleto = boletoRes.rows[0];

    if (boleto.estado === 'CANCELADO') {
      throw new AppError(
        `No se puede documentar equipaje en el boleto #${idBoleto} porque está CANCELADO.`,
        409,
        'BOLETO_CANCELLED'
      );
    }

    const talon = (codigo_talon && String(codigo_talon).trim()) ||
      `RM-TAL-${idBoleto}-${Date.now().toString().slice(-5)}`;

    const insertRes = await client.query(`
      INSERT INTO equipaje (
        id_boleto, id_corrida, codigo_talon, descripcion, peso_kg, estado, observacion_estado
      )
      VALUES ($1, $2, $3, $4, $5, 'DOCUMENTADO', $6)
      RETURNING *
    `, [
      boleto.id_boleto,
      boleto.id_corrida,
      talon,
      String(descripcion).trim(),
      Number(peso_kg),
      observacion_estado ? String(observacion_estado).trim() : 'Documentación inicial en terminal'
    ]);

    const equipaje = insertRes.rows[0];
    const historialRes = await client.query(
      'SELECT * FROM historial_equipaje WHERE id_equipaje = $1 ORDER BY id_historial ASC',
      [equipaje.id_equipaje]
    );

    return {
      equipaje,
      historial: historialRes.rows
    };
  });

  res.status(201).json({
    ok: true,
    message: `Equipaje #${data.equipaje.id_equipaje} documentado con talón ${data.equipaje.codigo_talon}.`,
    data
  });
}));

module.exports = router;
