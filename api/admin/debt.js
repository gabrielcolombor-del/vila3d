const crypto = require('node:crypto');
const { pool, ensureSchema } = require('../_lib/db');
const { isAdminRequest, noStore } = require('../_lib/auth');
const { debtStatus } = require('../_lib/debt');
const { savingThrowSummary, syncReimbursement } = require('../_lib/savingthrow');

/*
 * Dívida da Vila3D com a Saving Throw e renda das duas lojas.
 *
 * GET    ?mes=YYYY-MM|all      -> dívida (itens, pago, restante) + vendas/saldo de cada loja
 * POST   { descricao, categoria, valor, data }        novo item da dívida
 * PUT    { id, descricao, categoria, valor, data }    corrigir item
 * DELETE ?id=...
 *
 * Toda leitura e alteração também acerta a linha "Reembolso Vila3D" no banco da Saving Throw.
 */

const CATEGORIAS = ['Impressora', 'Filamento', 'Peças', 'Outros'];
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const toNum = (v) => {
  const x = parseFloat(v);
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : NaN;
};
const validDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? v : null);
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());

async function list(req, res) {
  const mes = (req.query || {}).mes;
  const params = [];
  let where = '';
  if (typeof mes === 'string' && /^\d{4}-\d{2}$/.test(mes)) {
    params.push(`${mes}-01`);
    where = ` AND data >= $1::date AND data < ($1::date + INTERVAL '1 month')`;
  }
  const [divida, v3dRes, v3dMonthly, st] = await Promise.all([
    debtStatus(),
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS receita,
              COALESCE(SUM(CASE WHEN tipo = 'Custo' THEN valor ELSE 0 END), 0) AS custos,
              COUNT(CASE WHEN tipo = 'Venda' THEN 1 END) AS vendas
         FROM v3d_finance WHERE TRUE${where}`,
      params,
    ),
    pool.query(
      `SELECT to_char(date_trunc('month', data), 'YYYY-MM') AS mes, COALESCE(SUM(valor), 0) AS receita
         FROM v3d_finance
        WHERE tipo = 'Venda' AND data >= date_trunc('month', CURRENT_DATE) - INTERVAL '11 months'
        GROUP BY 1 ORDER BY 1`,
    ),
    savingThrowSummary(mes),
  ]);
  const sync = await syncReimbursement(divida.pago);

  const v = v3dRes.rows[0] || {};
  const savingthrow = { ...st, sync };
  if (st.connected) {
    // Saldo geral da Saving Throw: o que vendeu, menos o que gastou, mais o que a Vila3D já devolveu.
    savingthrow.saldoProprio = Math.round((st.receitaTotal - st.custosTotal) * 100) / 100;
    savingthrow.saldo = Math.round((st.receitaTotal - st.custosTotal + divida.pago) * 100) / 100;
  }
  return res.status(200).json({
    divida,
    categorias: CATEGORIAS,
    lojas: {
      vila3d: {
        receita: parseFloat(v.receita) || 0,
        custos: parseFloat(v.custos) || 0,
        vendas: parseInt(v.vendas, 10) || 0,
        saldo: divida.saldo,
        monthly: v3dMonthly.rows.map((m) => ({ mes: m.mes, receita: parseFloat(m.receita) || 0 })),
      },
      savingthrow,
    },
  });
}

function readItem(b) {
  const descricao = text(b.descricao, 200);
  const valor = toNum(b.valor);
  if (!descricao || !(valor >= 0)) return null;
  return { descricao, valor, categoria: CATEGORIAS.includes(b.categoria) ? b.categoria : 'Outros', data: validDate(b.data) || today() };
}

async function afterChange() {
  const d = await debtStatus();
  return syncReimbursement(d.pago);
}

module.exports = async function handler(req, res) {
  noStore(res);
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Não autorizado' });
  if (!pool) return res.status(500).json({ error: 'Banco de dados não conectado (falta DATABASE_URL na Vercel).' });
  try {
    await ensureSchema();
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (req.method === 'GET') return await list(req, res);

    if (req.method === 'POST' || req.method === 'PUT') {
      const it = readItem(b);
      if (!it) return res.status(400).json({ error: 'Descrição e valor são obrigatórios.' });
      if (req.method === 'POST') {
        await pool.query(
          `INSERT INTO v3d_debt_items (id, descricao, categoria, valor, data) VALUES ($1, $2, $3, $4, $5)`,
          [`divida_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`, it.descricao, it.categoria, it.valor, it.data],
        );
      } else {
        const { rowCount } = await pool.query(
          `UPDATE v3d_debt_items SET descricao = $1, categoria = $2, valor = $3, data = $4 WHERE id = $5`,
          [it.descricao, it.categoria, it.valor, it.data, String(b.id || '')],
        );
        if (!rowCount) return res.status(404).json({ error: 'Item não encontrado.' });
      }
      return res.status(req.method === 'POST' ? 201 : 200).json({ success: true, sync: await afterChange() });
    }

    if (req.method === 'DELETE') {
      const id = String((req.query || {}).id || '');
      if (!id) return res.status(400).json({ error: 'ID obrigatório' });
      await pool.query('DELETE FROM v3d_debt_items WHERE id = $1', [id]);
      return res.status(200).json({ success: true, sync: await afterChange() });
    }
    return res.status(405).json({ error: 'Método não permitido' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Erro no servidor. Tente de novo em instantes.' });
  }
};
