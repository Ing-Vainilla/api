const express = require('express');
const { pool } = require('../db/pool');
const { asyncHandler } = require('../utils/errors');
const { SERVICE_MULTIPLIERS, DISCOUNT_RATES, LICENSE_COMPATIBILITY } = require('../services/tarifaService');

const router = express.Router();

router.get('/', asyncHandler(async (req, res) => {
  const [terminalesRes, rutasRes, escalasRes, andenesRes, autobusesRes, conductoresRes] = await Promise.all([
    pool.query('SELECT * FROM terminal ORDER BY id_terminal'),
    pool.query(`
      SELECT r.*,
             to_orig.codigo_terminal AS codigo_origen,
             to_orig.nombre AS nombre_origen,
             to_dest.codigo_terminal AS codigo_destino,
             to_dest.nombre AS nombre_destino
      FROM ruta r
      JOIN terminal to_orig ON to_orig.id_terminal = r.id_terminal_origen
      JOIN terminal to_dest ON to_dest.id_terminal = r.id_terminal_destino
      ORDER BY r.id_ruta
    `),
    pool.query(`
      SELECT re.*, t.codigo_terminal, t.nombre AS nombre_terminal, t.ciudad
      FROM ruta_escala re
      JOIN terminal t ON t.id_terminal = re.id_terminal
      ORDER BY re.id_ruta, re.orden_escala
    `),
    pool.query(`
      SELECT a.*, t.codigo_terminal, t.nombre AS nombre_terminal, t.ciudad
      FROM anden a
      JOIN terminal t ON t.id_terminal = a.id_terminal
      ORDER BY a.id_terminal, a.numero_anden
    `),
    pool.query('SELECT * FROM autobus ORDER BY id_autobus'),
    pool.query('SELECT * FROM conductor ORDER BY id_conductor')
  ]);

  const escalasPorRuta = {};
  for (const escala of escalasRes.rows) {
    if (!escalasPorRuta[escala.id_ruta]) escalasPorRuta[escala.id_ruta] = [];
    escalasPorRuta[escala.id_ruta].push(escala);
  }

  const rutas = rutasRes.rows.map((r) => ({
    ...r,
    escalas: escalasPorRuta[r.id_ruta] || []
  }));

  res.json({
    ok: true,
    data: {
      terminales: terminalesRes.rows,
      rutas,
      andenes: andenesRes.rows,
      autobuses: autobusesRes.rows,
      conductores: conductoresRes.rows,
      reglas: {
        multiplicadores_servicio: SERVICE_MULTIPLIERS,
        descuentos_porcentaje: Object.fromEntries(
          Object.entries(DISCOUNT_RATES).map(([k, v]) => [k, v * 100])
        ),
        compatibilidad_licencias: LICENSE_COMPATIBILITY
      }
    }
  });
}));

module.exports = router;
