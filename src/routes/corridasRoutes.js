const express = require('express');
const { pool, withTransaction } = require('../db/pool');
const { AppError, asyncHandler } = require('../utils/errors');
const { esLicenciaCompatible } = require('../services/tarifaService');

const router = express.Router();

// Listado general de corridas con resumen de recursos asignados
router.get('/', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`
    SELECT
      c.*,
      r.nombre_ruta,
      r.distancia_total_km,
      r.tiempo_estimado_min,
      au.id_autobus,
      ab.numero_economico,
      ab.placa,
      ab.modelo,
      ab.capacidad_asientos,
      (
        SELECT COALESCE(json_agg(json_build_object(
          'id_asignacion_conductor', ac.id_asignacion_conductor,
          'id_conductor', cond.id_conductor,
          'nombre_completo', cond.nombre_completo,
          'rol', ac.rol,
          'estado_asignacion', ac.estado_asignacion,
          'fecha_vencimiento_licencia', cond.fecha_vencimiento_licencia
        ) ORDER BY ac.rol), '[]'::json)
        FROM asignacion_conductor ac
        JOIN conductor cond ON cond.id_conductor = ac.id_conductor
        WHERE ac.id_corrida = c.id_corrida AND ac.estado_asignacion = 'ASIGNADA'
      ) AS conductores_activos,
      (
        SELECT COUNT(*)::int
        FROM boleto b
        WHERE b.id_corrida = c.id_corrida AND b.estado IN ('EMITIDO', 'CONFIRMADO')
      ) AS boletos_activos,
      (
        SELECT COUNT(*)::int
        FROM asignacion_anden aa
        WHERE aa.id_corrida = c.id_corrida AND aa.estado_ocupacion IN ('PROGRAMADA', 'OCUPADA')
      ) AS andenes_reservados
    FROM corrida c
    JOIN ruta r ON r.id_ruta = c.id_ruta
    LEFT JOIN asignacion_unidad au ON au.id_corrida = c.id_corrida AND au.estado_asignacion = 'ASIGNADA'
    LEFT JOIN autobus ab ON ab.id_autobus = au.id_autobus
    ORDER BY c.fecha_hora_salida_prog ASC, c.id_corrida ASC
  `);

  res.json({ ok: true, data: rows });
}));

// Detalle completo de una corrida (escalas, mapa de asientos, asignaciones, boletos)
router.get('/:id', asyncHandler(async (req, res) => {
  const idCorrida = Number(req.params.id);
  if (!Number.isInteger(idCorrida) || idCorrida <= 0) {
    throw new AppError('ID de corrida inválido.', 400, 'INVALID_ID');
  }

  const corridaRes = await pool.query(`
    SELECT c.*, r.nombre_ruta, r.distancia_total_km, r.tiempo_estimado_min
    FROM corrida c
    JOIN ruta r ON r.id_ruta = c.id_ruta
    WHERE c.id_corrida = $1
  `, [idCorrida]);

  if (corridaRes.rowCount === 0) {
    throw new AppError(`No existe la corrida ${idCorrida}.`, 404, 'CORRIDA_NOT_FOUND');
  }

  const [escalasRes, unidadRes, conductoresRes, andenesRes, boletosRes, equipajesRes] = await Promise.all([
    pool.query(`
      SELECT ce.*, re.orden_escala, re.id_terminal, re.tarifa_base_desde_origen,
             t.codigo_terminal, t.nombre AS nombre_terminal
      FROM corrida_escala ce
      JOIN ruta_escala re ON re.id_ruta_escala = ce.id_ruta_escala
      JOIN terminal t ON t.id_terminal = re.id_terminal
      WHERE ce.id_corrida = $1
      ORDER BY re.orden_escala
    `, [idCorrida]),
    pool.query(`
      SELECT au.*, ab.numero_economico, ab.placa, ab.modelo, ab.capacidad_asientos, ab.tipo_servicio AS bus_tipo_servicio, ab.estado_operativo
      FROM asignacion_unidad au
      JOIN autobus ab ON ab.id_autobus = au.id_autobus
      WHERE au.id_corrida = $1
      ORDER BY au.fecha_asignacion DESC
    `, [idCorrida]),
    pool.query(`
      SELECT ac.*, cond.nombre_completo, cond.numero_licencia, cond.tipo_licencia, cond.fecha_vencimiento_licencia
      FROM asignacion_conductor ac
      JOIN conductor cond ON cond.id_conductor = ac.id_conductor
      WHERE ac.id_corrida = $1
      ORDER BY ac.fecha_asignacion DESC
    `, [idCorrida]),
    pool.query(`
      SELECT aa.*, an.numero_anden, an.tipo_operacion, an.cupo_maximo, t.codigo_terminal, t.nombre AS nombre_terminal
      FROM asignacion_anden aa
      JOIN anden an ON an.id_anden = aa.id_anden
      JOIN terminal t ON t.id_terminal = an.id_terminal
      WHERE aa.id_corrida = $1
      ORDER BY aa.hora_inicio_prog
    `, [idCorrida]),
    pool.query(`
      SELECT b.*, a.numero_asiento, a.ubicacion
      FROM boleto b
      JOIN asiento a ON a.id_asiento = b.id_asiento
      WHERE b.id_corrida = $1
      ORDER BY b.id_boleto DESC
    `, [idCorrida]),
    pool.query(`
      SELECT e.*, b.nombre_pasajero, b.id_asiento
      FROM equipaje e
      JOIN boleto b ON b.id_boleto = e.id_boleto
      WHERE e.id_corrida = $1
      ORDER BY e.id_equipaje DESC
    `, [idCorrida])
  ]);

  const unidadActiva = unidadRes.rows.find((u) => u.estado_asignacion === 'ASIGNADA') || null;
  let asientos = [];
  if (unidadActiva) {
    const asientosRes = await pool.query(`
      SELECT a.*
      FROM asiento a
      WHERE a.id_autobus = $1
      ORDER BY a.numero_asiento
    `, [unidadActiva.id_autobus]);

    const boletosActivos = boletosRes.rows.filter((b) => b.estado === 'EMITIDO' || b.estado === 'CONFIRMADO');
    asientos = asientosRes.rows.map((s) => ({
      ...s,
      tramos_ocupados: boletosActivos
        .filter((b) => b.id_asiento === s.id_asiento)
        .map((b) => ({
          id_boleto: b.id_boleto,
          nombre_pasajero: b.nombre_pasajero,
          orden_escala_origen: b.orden_escala_origen,
          orden_escala_destino: b.orden_escala_destino,
          estado: b.estado
        }))
    }));
  }

  res.json({
    ok: true,
    data: {
      corrida: corridaRes.rows[0],
      escalas: escalasRes.rows,
      unidad_activa: unidadActiva,
      historial_unidades: unidadRes.rows,
      asientos,
      conductores: conductoresRes.rows,
      andenes: andenesRes.rows,
      boletos: boletosRes.rows,
      equipajes: equipajesRes.rows
    }
  });
}));

// Endpoint 1: POST /api/corridas
router.post('/', asyncHandler(async (req, res) => {
  const { id_ruta, id_autobus, tipo_servicio, fecha_hora_salida_prog, fecha_hora_llegada_prog } = req.body;

  if (!id_ruta || !id_autobus || !tipo_servicio || !fecha_hora_salida_prog) {
    throw new AppError(
      'Campos obligatorios: id_ruta, id_autobus, tipo_servicio y fecha_hora_salida_prog.',
      400,
      'VALIDATION_ERROR'
    );
  }

  const salidaDate = new Date(fecha_hora_salida_prog);
  if (Number.isNaN(salidaDate.getTime())) {
    throw new AppError('Formato inválido para fecha_hora_salida_prog.', 400, 'INVALID_DATE');
  }

  const data = await withTransaction(async (client) => {
    const rutaRes = await client.query('SELECT * FROM ruta WHERE id_ruta = $1', [id_ruta]);
    if (rutaRes.rowCount === 0) {
      throw new AppError(`La ruta ${id_ruta} no existe.`, 404, 'RUTA_NOT_FOUND');
    }
    const ruta = rutaRes.rows[0];

    const escalasRes = await client.query(
      'SELECT * FROM ruta_escala WHERE id_ruta = $1 ORDER BY orden_escala ASC',
      [id_ruta]
    );
    if (escalasRes.rowCount < 2) {
      throw new AppError('La ruta debe tener al menos 2 escalas configuradas.', 400, 'INVALID_RUTA_ESCALAS');
    }

    const llegadaDate = fecha_hora_llegada_prog
      ? new Date(fecha_hora_llegada_prog)
      : new Date(salidaDate.getTime() + Number(ruta.tiempo_estimado_min) * 60000);

    if (Number.isNaN(llegadaDate.getTime()) || llegadaDate <= salidaDate) {
      throw new AppError('La fecha de llegada programada debe ser posterior a la salida.', 400, 'INVALID_SCHEDULE');
    }

    // Bloquear fila del autobús y validar disponibilidad, estado y tipo de servicio
    const busRes = await client.query('SELECT * FROM autobus WHERE id_autobus = $1 FOR UPDATE', [id_autobus]);
    if (busRes.rowCount === 0) {
      throw new AppError(`El autobús ${id_autobus} no existe.`, 404, 'AUTOBUS_NOT_FOUND');
    }
    const bus = busRes.rows[0];

    if (bus.estado_operativo === 'MANTENIMIENTO') {
      throw new AppError(
        `El autobús ${bus.numero_economico} está en MANTENIMIENTO y no puede programarse.`,
        409,
        'BUS_IN_MAINTENANCE'
      );
    }

    if (bus.tipo_servicio !== tipo_servicio) {
      throw new AppError(
        `Incompatibilidad de servicio: el autobús ${bus.numero_economico} es ${bus.tipo_servicio}, pero la corrida requiere ${tipo_servicio}.`,
        409,
        'BUS_SERVICE_MISMATCH'
      );
    }

    const busOverlapRes = await client.query(`
      SELECT c.id_corrida, c.fecha_hora_salida_prog, c.fecha_hora_llegada_prog
      FROM asignacion_unidad au
      JOIN corrida c ON c.id_corrida = au.id_corrida
      WHERE au.id_autobus = $1
        AND au.estado_asignacion = 'ASIGNADA'
        AND c.estado NOT IN ('CANCELADA', 'FINALIZADA')
        AND $2::timestamp < c.fecha_hora_llegada_prog
        AND $3::timestamp > c.fecha_hora_salida_prog
    `, [id_autobus, salidaDate.toISOString(), llegadaDate.toISOString()]);

    if (busOverlapRes.rowCount > 0) {
      const conflicto = busOverlapRes.rows[0];
      throw new AppError(
        `El autobús ${bus.numero_economico} ya está asignado a la corrida #${conflicto.id_corrida} en un horario traslapado.`,
        409,
        'BUS_SCHEDULE_OVERLAP',
        conflicto
      );
    }

    const corridaInsert = await client.query(`
      INSERT INTO corrida (id_ruta, tipo_servicio, fecha_hora_salida_prog, fecha_hora_llegada_prog, estado)
      VALUES ($1, $2, $3, $4, 'PROGRAMADA')
      RETURNING *
    `, [id_ruta, tipo_servicio, salidaDate.toISOString(), llegadaDate.toISOString()]);
    const corrida = corridaInsert.rows[0];

    const escalas = escalasRes.rows;
    const maxOrden = escalas[escalas.length - 1].orden_escala;
    const corridaEscalas = [];

    for (const esc of escalas) {
      const escalaTime = new Date(salidaDate.getTime() + Number(esc.tiempo_acumulado_min) * 60000);
      const horaLlegada = esc.orden_escala === 1 ? null : escalaTime.toISOString();
      const horaSalida = esc.orden_escala === maxOrden ? null : escalaTime.toISOString();

      const ceRes = await client.query(`
        INSERT INTO corrida_escala (id_corrida, id_ruta_escala, hora_llegada_prog, hora_salida_prog)
        VALUES ($1, $2, $3, $4)
        RETURNING *
      `, [corrida.id_corrida, esc.id_ruta_escala, horaLlegada, horaSalida]);
      corridaEscalas.push(ceRes.rows[0]);
    }

    const asigUnidadRes = await client.query(`
      INSERT INTO asignacion_unidad (id_corrida, id_autobus, estado_asignacion)
      VALUES ($1, $2, 'ASIGNADA')
      RETURNING *
    `, [corrida.id_corrida, id_autobus]);

    return {
      corrida,
      asignacion_unidad: asigUnidadRes.rows[0],
      autobus: bus,
      escalas_programadas: corridaEscalas.length
    };
  });

  res.status(201).json({
    ok: true,
    message: `Corrida #${data.corrida.id_corrida} programada exitosamente con autobús ${data.autobus.numero_economico}.`,
    data
  });
}));

// Endpoint 2: PATCH /api/corridas/:id/cancelar (dispara trg_after_cancelar_corrida)
router.patch('/:id/cancelar', asyncHandler(async (req, res) => {
  const idCorrida = Number(req.params.id);
  if (!Number.isInteger(idCorrida) || idCorrida <= 0) {
    throw new AppError('ID de corrida inválido.', 400, 'INVALID_ID');
  }

  const data = await withTransaction(async (client) => {
    const corridaRes = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [idCorrida]);
    if (corridaRes.rowCount === 0) {
      throw new AppError(`La corrida ${idCorrida} no existe.`, 404, 'CORRIDA_NOT_FOUND');
    }
    const corridaActual = corridaRes.rows[0];
    if (corridaActual.estado === 'CANCELADA') {
      throw new AppError(`La corrida #${idCorrida} ya se encuentra CANCELADA.`, 409, 'ALREADY_CANCELLED');
    }
    if (corridaActual.estado === 'FINALIZADA') {
      throw new AppError(`No se puede cancelar una corrida FINALIZADA.`, 409, 'ALREADY_FINISHED');
    }

    // Contar recursos que estaban activos antes de disparar el trigger
    const [preBoletos, preCond, preUnidad, preAndenes, preEquipaje] = await Promise.all([
      client.query(`SELECT id_boleto, precio_pagado FROM boleto WHERE id_corrida = $1 AND estado IN ('EMITIDO', 'CONFIRMADO')`, [idCorrida]),
      client.query(`SELECT id_asignacion_conductor FROM asignacion_conductor WHERE id_corrida = $1 AND estado_asignacion = 'ASIGNADA'`, [idCorrida]),
      client.query(`SELECT id_asignacion_unidad, id_autobus FROM asignacion_unidad WHERE id_corrida = $1 AND estado_asignacion = 'ASIGNADA'`, [idCorrida]),
      client.query(`SELECT id_asignacion_anden FROM asignacion_anden WHERE id_corrida = $1 AND estado_ocupacion IN ('PROGRAMADA', 'OCUPADA')`, [idCorrida]),
      client.query(`SELECT id_equipaje FROM equipaje WHERE id_corrida = $1 AND estado = 'DOCUMENTADO'`, [idCorrida])
    ]);

    // Ejecutar UPDATE -> dispara trg_after_cancelar_corrida
    const updatedRes = await client.query(`
      UPDATE corrida
      SET estado = 'CANCELADA'
      WHERE id_corrida = $1
      RETURNING *
    `, [idCorrida]);

    // Registrar reembolso del 100% por cancelación operativa en los boletos afectados
    for (const bol of preBoletos.rows) {
      await client.query(`
        UPDATE boleto SET monto_reembolso = precio_pagado WHERE id_boleto = $1
      `, [bol.id_boleto]);
      await client.query(`
        INSERT INTO pago_boleto (id_boleto, tipo_movimiento, monto, metodo_pago, referencia)
        VALUES ($1, 'REEMBOLSO', $2, 'REEMBOLSO_OPERATIVO', $3)
      `, [bol.id_boleto, bol.precio_pagado, `CANC-CORRIDA-${idCorrida}`]);
    }

    // Si la unidad estaba EN_RUTA por esta corrida, devolverla a DISPONIBLE
    if (preUnidad.rowCount > 0) {
      await client.query(`
        UPDATE autobus SET estado_operativo = 'DISPONIBLE'
        WHERE id_autobus = $1 AND estado_operativo = 'EN_RUTA'
      `, [preUnidad.rows[0].id_autobus]);
    }

    return {
      corrida: updatedRes.rows[0],
      trigger_ejecutado: 'trg_after_cancelar_corrida',
      resumen_cascada: {
        boletos_cancelados: preBoletos.rowCount,
        conductores_liberados: preCond.rowCount,
        unidades_liberadas: preUnidad.rowCount,
        andenes_cancelados: preAndenes.rowCount,
        equipaje_devolucion_pendiente: preEquipaje.rowCount
      }
    };
  });

  res.json({
    ok: true,
    message: `Corrida #${idCorrida} cancelada. Trigger trg_after_cancelar_corrida ejecutado en cascada.`,
    data
  });
}));

// Endpoint 3: POST /api/corridas/:id/asignar-conductor (dispara trg_before_asignar_conductor)
router.post('/:id/asignar-conductor', asyncHandler(async (req, res) => {
  const idCorrida = Number(req.params.id);
  const { id_conductor, rol = 'TITULAR' } = req.body;

  if (!Number.isInteger(idCorrida) || idCorrida <= 0 || !id_conductor) {
    throw new AppError('Se requiere id_corrida válido y id_conductor.', 400, 'VALIDATION_ERROR');
  }

  const data = await withTransaction(async (client) => {
    const corridaRes = await client.query('SELECT * FROM corrida WHERE id_corrida = $1 FOR UPDATE', [idCorrida]);
    if (corridaRes.rowCount === 0) {
      throw new AppError(`La corrida ${idCorrida} no existe.`, 404, 'CORRIDA_NOT_FOUND');
    }
    const corrida = corridaRes.rows[0];

    const condRes = await client.query('SELECT * FROM conductor WHERE id_conductor = $1', [id_conductor]);
    if (condRes.rowCount === 0) {
      throw new AppError(`El conductor ${id_conductor} no existe.`, 404, 'CONDUCTOR_NOT_FOUND');
    }
    const conductor = condRes.rows[0];

    // Regla de negocio en backend: compatibilidad entre tipo_licencia y tipo_servicio
    if (!esLicenciaCompatible(conductor.tipo_licencia, corrida.tipo_servicio)) {
      throw new AppError(
        `Licencia incompatible: el conductor ${conductor.nombre_completo} (${conductor.tipo_licencia}) no está habilitado para servicio ${corrida.tipo_servicio}.`,
        409,
        'LICENSE_INCOMPATIBLE'
      );
    }

    // Inserta -> PostgreSQL ejecuta trg_before_asignar_conductor y valida vigencia, traslapes y 8h de descanso
    const asigRes = await client.query(`
      INSERT INTO asignacion_conductor (id_corrida, id_conductor, rol, estado_asignacion)
      VALUES ($1, $2, $3, 'ASIGNADA')
      RETURNING *
    `, [idCorrida, id_conductor, rol]);

    return {
      asignacion: asigRes.rows[0],
      conductor,
      trigger_validado: 'trg_before_asignar_conductor'
    };
  });

  res.status(201).json({
    ok: true,
    message: `Conductor ${data.conductor.nombre_completo} asignado como ${data.asignacion.rol} a la corrida #${idCorrida}.`,
    data
  });
}));

// Endpoint 4: POST /api/corridas/:id/asignar-anden (dispara trg_before_asignar_anden)
router.post('/:id/asignar-anden', asyncHandler(async (req, res) => {
  const idCorrida = Number(req.params.id);
  const { id_anden, hora_inicio_prog, hora_fin_prog, estado_ocupacion = 'PROGRAMADA' } = req.body;

  if (!Number.isInteger(idCorrida) || idCorrida <= 0 || !id_anden || !hora_inicio_prog || !hora_fin_prog) {
    throw new AppError(
      'Campos obligatorios: id_anden, hora_inicio_prog y hora_fin_prog.',
      400,
      'VALIDATION_ERROR'
    );
  }

  const data = await withTransaction(async (client) => {
    const corridaRes = await client.query('SELECT * FROM corrida WHERE id_corrida = $1', [idCorrida]);
    if (corridaRes.rowCount === 0) {
      throw new AppError(`La corrida ${idCorrida} no existe.`, 404, 'CORRIDA_NOT_FOUND');
    }
    const corrida = corridaRes.rows[0];
    if (corrida.estado === 'CANCELADA' || corrida.estado === 'FINALIZADA') {
      throw new AppError(`No se puede asignar andén a una corrida en estado ${corrida.estado}.`, 409, 'INVALID_CORRIDA_STATE');
    }

    // Bloqueo del andén para evitar carreras concurrentes sobre el cupo_maximo
    const andenRes = await client.query('SELECT * FROM anden WHERE id_anden = $1 FOR UPDATE', [id_anden]);
    if (andenRes.rowCount === 0) {
      throw new AppError(`El andén ${id_anden} no existe.`, 404, 'ANDEN_NOT_FOUND');
    }
    const anden = andenRes.rows[0];

    // Regla de negocio en backend: el andén debe estar en una terminal perteneciente a la ruta de la corrida
    const escalaMatch = await client.query(`
      SELECT 1 FROM ruta_escala
      WHERE id_ruta = $1 AND id_terminal = $2
    `, [corrida.id_ruta, anden.id_terminal]);

    if (escalaMatch.rowCount === 0) {
      throw new AppError(
        `El andén ${anden.numero_anden} pertenece a una terminal que no forma parte de la ruta de la corrida #${idCorrida}.`,
        409,
        'PLATFORM_TERMINAL_MISMATCH'
      );
    }

    // Inserta -> PostgreSQL ejecuta trg_before_asignar_anden y verifica cupo_maximo en la ventana horaria
    const insertRes = await client.query(`
      INSERT INTO asignacion_anden (id_corrida, id_anden, hora_inicio_prog, hora_fin_prog, estado_ocupacion)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [idCorrida, id_anden, hora_inicio_prog, hora_fin_prog, estado_ocupacion]);

    return {
      asignacion_anden: insertRes.rows[0],
      anden,
      trigger_validado: 'trg_before_asignar_anden'
    };
  });

  res.status(201).json({
    ok: true,
    message: `Andén ${data.anden.numero_anden} reservado exitosamente para la corrida #${idCorrida}.`,
    data
  });
}));

module.exports = router;
