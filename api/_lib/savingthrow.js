const { Pool } = require('pg');

/*
 * Conexão com o banco da Saving Throw (usuário vila3d_leitura).
 *
 * - Lê st_finance para mostrar a renda e o saldo da Saving Throw ao lado da Vila3D.
 * - Grava só a linha "Reembolso Vila3D" (id vila3d_reembolso) com o total que a Vila3D já devolveu.
 *   Assim o painel da Saving Throw também vê o negativo diminuir.
 *   No banco, políticas de RLS limitam a escrita desse usuário a essa linha (ver README).
 *
 * Sem ST_DATABASE_URL, o painel mostra só a Vila3D.
 */

const REEMB_ID = 'vila3d_reembolso';
const url = process.env.ST_DATABASE_URL;
const g = globalThis;
if (g.v3dStPool === undefined) {
  const isLocal = url && /@(localhost|127\.0\.0\.1)(:|\/)/.test(url);
  g.v3dStPool = url
    ? new Pool({ connectionString: url, ssl: isLocal ? false : { rejectUnauthorized: false }, max: 1, idleTimeoutMillis: 5000, connectionTimeoutMillis: 5000 })
    : null;
}
const stPool = g.v3dStPool;
const NOT_REEMB = `id <> '${REEMB_ID}'`;

/** Vendas e custos próprios da Saving Throw (sem o reembolso), no período e no total. Data lá é texto. */
async function savingThrowSummary(mes) {
  if (!stPool) return { connected: false };
  try {
    const params = [];
    let where = '';
    if (typeof mes === 'string' && /^\d{4}-\d{2}$/.test(mes)) {
      params.push(mes);
      where = ' AND left(data, 7) = $1';
    }
    const sums = `COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS receita,
                  COALESCE(SUM(CASE WHEN tipo = 'Custo' THEN valor ELSE 0 END), 0) AS custos,
                  COUNT(CASE WHEN tipo = 'Venda' THEN 1 END) AS vendas`;
    const [period, total, reemb, monthly] = await Promise.all([
      stPool.query(`SELECT ${sums} FROM st_finance WHERE ${NOT_REEMB}${where}`, params),
      stPool.query(`SELECT ${sums} FROM st_finance WHERE ${NOT_REEMB}`),
      stPool.query(`SELECT COALESCE(SUM(valor), 0) AS t FROM st_finance WHERE id = '${REEMB_ID}'`),
      stPool.query(
        `SELECT left(data, 7) AS mes, COALESCE(SUM(valor), 0) AS receita
           FROM st_finance
          WHERE tipo = 'Venda' AND ${NOT_REEMB}
            AND left(data, 7) >= to_char(date_trunc('month', CURRENT_DATE) - INTERVAL '11 months', 'YYYY-MM')
          GROUP BY 1 ORDER BY 1`,
      ),
    ]);
    const p = period.rows[0] || {};
    const t = total.rows[0] || {};
    return {
      connected: true,
      receita: parseFloat(p.receita) || 0,
      custos: parseFloat(p.custos) || 0,
      vendas: parseInt(p.vendas, 10) || 0,
      receitaTotal: parseFloat(t.receita) || 0,
      custosTotal: parseFloat(t.custos) || 0,
      reembolsoGravado: parseFloat(reemb.rows[0].t) || 0,
      monthly: monthly.rows.map((m) => ({ mes: m.mes, receita: parseFloat(m.receita) || 0 })),
    };
  } catch (e) {
    console.error('Banco da Saving Throw (leitura):', e.message);
    return { connected: false, error: 'Não foi possível ler o banco da Saving Throw.' };
  }
}

/**
 * Deixa a linha "Reembolso Vila3D" da Saving Throw igual ao total já abatido pela Vila3D.
 * É uma linha só (combinado com o Gabriel), com a data da última atualização.
 * Falha aqui não impede o lançamento na Vila3D: só fica registrado no log.
 */
async function syncReimbursement(pago) {
  if (!stPool) return { synced: false };
  try {
    const agora = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(new Date()).replace('T', ' ');
    const { rows } = await stPool.query(`SELECT valor FROM st_finance WHERE id = $1`, [REEMB_ID]);
    const atual = rows.length ? parseFloat(rows[0].valor) : 0;
    if (Math.abs(atual - pago) < 0.005) return { synced: true }; // nada mudou (ou ainda não há o que devolver)
    await stPool.query(
      `INSERT INTO st_finance (id, data, tipo, descricao, valor, categoria)
       VALUES ($1, $2, 'Venda', 'Reembolso da Vila3D (impressoras e filamento)', $3, 'Reembolso Vila3D')
       ON CONFLICT (id) DO UPDATE SET valor = EXCLUDED.valor, data = EXCLUDED.data`,
      [REEMB_ID, agora, pago],
    );
    return { synced: true };
  } catch (e) {
    console.error('Banco da Saving Throw (reembolso):', e.message);
    return { synced: false, error: 'Não foi possível atualizar o reembolso na Saving Throw.' };
  }
}

module.exports = { savingThrowSummary, syncReimbursement };
