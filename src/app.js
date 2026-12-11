const express = require('express');
const cors = require('cors');
const { pool } = require('./db/pool');
const { errorHandler } = require('./utils/errors');

const catalogosRoutes = require('./routes/catalogosRoutes');
const corridasRoutes = require('./routes/corridasRoutes');
const boletosRoutes = require('./routes/boletosRoutes');
const equipajeRoutes = require('./routes/equipajeRoutes');

const app = express();

app.use(cors({ origin: process.env.CORS_ORIGIN || '*' }));
app.use(express.json());

app.get('/api/health', async (req, res, next) => {
  try {
    const dbCheck = await pool.query('SELECT NOW() AS db_time');
    res.json({
      ok: true,
      service: 'rutamaya-api',
      db_time: dbCheck.rows[0].db_time
    });
  } catch (err) {
    next(err);
  }
});

app.use('/api/catalogos', catalogosRoutes);
app.use('/api/corridas', corridasRoutes);
app.use('/api/boletos', boletosRoutes);
app.use('/api/equipaje', equipajeRoutes);

app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: {
      code: 'ROUTE_NOT_FOUND',
      source: 'API',
      message: `Ruta no encontrada: ${req.method} ${req.originalUrl}`
    }
  });
});

app.use(errorHandler);

module.exports = app;
