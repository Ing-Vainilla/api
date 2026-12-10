const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'rutamaya',
  user: process.env.DB_USER || 'rutamaya_user',
  password: process.env.DB_PASSWORD || 'rutamaya_pass',
  max: 15,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

/**
 * Ejecuta una función dentro de una transacción PostgreSQL explícita
 * con manejo automático de BEGIN, COMMIT y ROLLBACK.
 */
async function withTransaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {
      // Ignorar error secundario en rollback
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, withTransaction };
