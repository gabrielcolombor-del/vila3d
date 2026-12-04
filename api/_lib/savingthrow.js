const { Pool } = require('pg');

/*
 * Leitura (só leitura) do banco da Saving Throw, para mostrar a renda das duas lojas lado a lado.
 *
 * Configure ST_DATABASE_URL na Vercel com um usuário que só pode dar SELECT em st_finance
 * (o README explica como criar). Sem essa variável, o painel mostra só a Vila3D.
 */

const url = process.env.ST_DATABASE_URL;
const g = globalThis;
if (g.v3dStPool === undefined) {
  g.v3dStPool = url
    ? new Pool({ connectionString: url, ssl: /@(localhost|127\.0\.0\.1)(:|\/)/.test(url) ? false : { rejectUnauthorized: false }, max: 1, idleTimeoutMillis: 5000, connectionTimeoutMillis: 5000 })
    : null;
}
const stPool = g.v3dStPool;

/**
 * Vendas e custos da Saving Throw: no período (mes = YYYY-MM ou tudo) e nos últimos 12 meses.
 * Na Saving Throw a coluna data é texto "YYYY-MM-DD HH:mm:ss".
 */
async function savingThrowSummary(mes) {
  if (!stPool) return { connected: false };
  try {
    const params = [];
    let where = '';
    if (typeof mes === 'string' && /^\d{4}-\d{2}$/.test(mes)) {
      params.push(mes);
      where = ' AND left(data, 7) = $1';
    }
    const [period, monthly] = await Promise.all([
      stPool.query(
        `SELECT COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS receita,
                COALESCE(SUM(CASE WHEN tipo = 'Custo' THEN valor ELSE 0 END), 0) AS custos,
                COUNT(CASE WHEN tipo = 'Venda' THEN 1 END) AS vendas
           FROM st_finance WHERE TRUE${where}`,
        params,
      ),
      stPool.query(
        `SELECT left(data, 7) AS mes,
                COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS receita
           FROM st_finance
          WHERE left(data, 7) >= to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '11 months', 'YYYY-MM')
          GROUP BY 1 ORDER BY 1`,
      ),
    ]);
    const r = period.rows[0] || {};
    return {
      connected: true,
      receita: parseFloat(r.receita) || 0,
      custos: parseFloat(r.custos) || 0,
      vendas: parseInt(r.vendas, 10) || 0,
      monthly: monthly.rows.map((m) => ({ mes: m.mes, receita: parseFloat(m.receita) || 0 })),
    };
  } catch (e) {
    console.error('Banco da Saving Throw:', e.message);
    return { connected: false, error: 'Não foi possível ler o banco da Saving Throw.' };
  }
}

module.exports = { savingThrowSummary };
