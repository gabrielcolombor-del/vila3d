const { pool, ensureSchema } = require('./db');

/*
 * Limite de tentativas de login: 5 erros a cada 15 minutos por IP.
 * Fica no Postgres porque, na Vercel, cada requisição pode cair numa instância diferente.
 * Sem banco, cai num contador em memória (melhor que nada).
 */

const MAX = 5;
const WINDOW_MIN = 15;
const memory = new Map();

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return String((fwd && fwd.split(',')[0]) || req.headers['x-real-ip'] || 'desconhecido').trim().slice(0, 100);
}

async function isBlocked(key) {
  if (pool) {
    try {
      await ensureSchema();
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM v3d_login_attempts
          WHERE key = $1 AND created_at > NOW() - make_interval(mins => $2)`,
        [key, WINDOW_MIN],
      );
      return rows[0].n >= MAX;
    } catch (e) {
      console.error('Limite de tentativas (consulta):', e.message);
    }
  }
  const since = Date.now() - WINDOW_MIN * 60000;
  const hits = (memory.get(key) || []).filter((t) => t > since);
  memory.set(key, hits);
  return hits.length >= MAX;
}

async function recordFailure(key) {
  if (pool) {
    try {
      await ensureSchema();
      await pool.query('INSERT INTO v3d_login_attempts (key) VALUES ($1)', [key]);
      if (Math.random() < 0.05) await pool.query(`DELETE FROM v3d_login_attempts WHERE created_at < NOW() - INTERVAL '1 day'`);
      return;
    } catch (e) {
      console.error('Limite de tentativas (gravação):', e.message);
    }
  }
  memory.set(key, [...(memory.get(key) || []), Date.now()]);
}

async function clearFailures(key) {
  memory.delete(key);
  if (!pool) return;
  try {
    await pool.query('DELETE FROM v3d_login_attempts WHERE key = $1', [key]);
  } catch (e) {
    console.error('Limite de tentativas (limpeza):', e.message);
  }
}

module.exports = { clientIp, isBlocked, recordFailure, clearFailures, WINDOW_MIN };
