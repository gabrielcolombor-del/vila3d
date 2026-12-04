const crypto = require('node:crypto');
const { pool, ensureSchema } = require('../_lib/db');
const { isAdminRequest, noStore } = require('../_lib/auth');
const { computeOrder, sanitizeOrder } = require('../../admin/calc.js');
const { debtStatus } = require('../_lib/debt');
const { syncReimbursement } = require('../_lib/savingthrow');

/*
 * Livro de contas da Vila3D: vendas (com cálculo de lucro por pedido) e custos
 * (compras de filamento, peças, despesas da loja). Adaptado do /api/admin/finance da Saving Throw.
 *
 * GET    ?tipo=all|Venda|Custo&mes=YYYY-MM|all&page=1&limit=100  -> lançamentos + resumo do período
 * POST   { action: 'gasto', data, descricao, valor, categoria }
 * POST   { action: 'venda', data, cliente, pedido: { canal, itens, custos } }   (lucro calculado aqui)
 * POST   { action: 'venda', data, cliente, produto, valor }                    (venda sem custos)
 * PUT    { id, data, tipo, descricao, valor, categoria, cliente, produto }
 * DELETE ?id=...
 */

const CATEGORIAS_CUSTO = [
  'Filamento',
  'Impressora e peças',
  'Insumos (argolas, ímãs…)',
  'Embalagem',
  'Frete',
  'Energia',
  'Marketing',
  'Ferramentas',
  'Software e assinaturas',
  'Impostos e taxas',
  'Outros',
];
const CATEGORIA_VENDA = 'Venda';

/** Hoje em Vila Velha (horário de Brasília), "YYYY-MM-DD". */
function today() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}
function validDate(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? v : null;
}
function newId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const toNum = (v) => {
  const x = parseFloat(v);
  return Number.isFinite(x) ? Math.round(x * 100) / 100 : NaN;
};

/** Filtro de período: um mês (YYYY-MM) ou tudo. */
function periodFilter(mes, params) {
  if (typeof mes !== 'string' || !/^\d{4}-\d{2}$/.test(mes)) return '';
  params.push(`${mes}-01`);
  const i = params.length;
  return ` AND data >= $${i}::date AND data < ($${i}::date + INTERVAL '1 month')`;
}

async function list(req, res) {
  const q = req.query || {};
  const tipo = q.tipo === 'Venda' || q.tipo === 'Custo' ? q.tipo : null;
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(q.limit, 10) || 100));

  const base = [];
  const period = periodFilter(q.mes, base);

  const itemsParams = [...base];
  let itemsSql = `SELECT id, to_char(data, 'YYYY-MM-DD') AS data, tipo, descricao, valor, categoria, cliente, produto,
                         custo_total, lucro, detalhes, created_at
                    FROM v3d_finance WHERE TRUE${period}`;
  if (tipo) {
    itemsParams.push(tipo);
    itemsSql += ` AND tipo = $${itemsParams.length}`;
  }
  itemsParams.push(limit, (page - 1) * limit);
  itemsSql += ` ORDER BY data DESC, created_at DESC LIMIT $${itemsParams.length - 1} OFFSET $${itemsParams.length}`;

  const [itemsRes, kpiRes, costCatRes, clientsRes, monthlyRes, divida] = await Promise.all([
    pool.query(itemsSql, itemsParams),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS revenue_total,
         COALESCE(SUM(CASE WHEN tipo = 'Custo' THEN valor ELSE 0 END), 0) AS expenses_total,
         COUNT(CASE WHEN tipo = 'Venda' THEN 1 END) AS sales_count,
         COUNT(CASE WHEN tipo = 'Custo' THEN 1 END) AS costs_count,
         COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN lucro END), 0) AS orders_profit,
         COALESCE(SUM(CASE WHEN tipo = 'Venda' AND lucro IS NOT NULL THEN valor END), 0) AS orders_revenue,
         COUNT(CASE WHEN tipo = 'Venda' AND lucro IS NOT NULL THEN 1 END) AS orders_with_profit,
         COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN (detalhes->'resultado'->>'pecas')::int END), 0) AS pieces
       FROM v3d_finance WHERE TRUE${period}`,
      base,
    ),
    pool.query(
      `SELECT categoria AS cat, SUM(valor) AS total FROM v3d_finance
        WHERE tipo = 'Custo'${period} GROUP BY categoria ORDER BY total DESC`,
      base,
    ),
    pool.query(
      `SELECT cliente, SUM(valor) AS total, COUNT(*) AS n FROM v3d_finance
        WHERE tipo = 'Venda' AND cliente IS NOT NULL AND cliente <> ''${period}
        GROUP BY cliente ORDER BY total DESC LIMIT 5`,
      base,
    ),
    // Últimos 12 meses, sempre (o gráfico mostra a evolução, independente do filtro).
    pool.query(
      `SELECT to_char(date_trunc('month', data), 'YYYY-MM') AS mes,
              COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS receita,
              COALESCE(SUM(CASE WHEN tipo = 'Custo' THEN valor ELSE 0 END), 0) AS custos
         FROM v3d_finance
        WHERE data >= date_trunc('month', CURRENT_DATE) - INTERVAL '11 months'
        GROUP BY 1 ORDER BY 1`,
    ),
    debtStatus(),
  ]);

  const k = kpiRes.rows[0] || {};
  const revenueTotal = parseFloat(k.revenue_total) || 0;
  const expensesTotal = parseFloat(k.expenses_total) || 0;
  const salesCount = parseInt(k.sales_count, 10) || 0;

  const costCategories = {};
  for (const r of costCatRes.rows) costCategories[r.cat] = parseFloat(r.total) || 0;

  return res.status(200).json({
    financeiro: itemsRes.rows,
    kpis: {
      revenueTotal,
      expensesTotal,
      netProfit: revenueTotal - expensesTotal,
      salesCount,
      costsCount: parseInt(k.costs_count, 10) || 0,
      avgTicket: salesCount > 0 ? revenueTotal / salesCount : 0,
      pieces: parseInt(k.pieces, 10) || 0,
      // Lucro estimado pedido a pedido (receita menos filamento, máquina, trabalho, embalagem, frete e taxa).
      ordersProfit: parseFloat(k.orders_profit) || 0,
      ordersRevenue: parseFloat(k.orders_revenue) || 0,
      ordersWithProfit: parseInt(k.orders_with_profit, 10) || 0,
    },
    charts: {
      costCategories,
      monthly: monthlyRes.rows.map((r) => ({ mes: r.mes, receita: parseFloat(r.receita) || 0, custos: parseFloat(r.custos) || 0 })),
      topClients: clientsRes.rows.map((r) => ({ cliente: r.cliente, total: parseFloat(r.total) || 0, pedidos: parseInt(r.n, 10) || 0 })),
    },
    divida: { total: divida.total, pago: divida.pago, restante: divida.restante, saldo: divida.saldo, quitada: divida.quitada },
    categorias: CATEGORIAS_CUSTO,
  });
}

async function create(req, res) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const data = validDate(body.data) || today();

  if (body.action === 'gasto') {
    const descricao = text(body.descricao, 300);
    const valor = toNum(body.valor);
    const categoria = CATEGORIAS_CUSTO.includes(body.categoria) ? body.categoria : null;
    if (!descricao || !(valor >= 0) || !categoria) {
      return res.status(400).json({ error: 'Descrição, valor e categoria são obrigatórios.' });
    }
    const fornecedor = text(body.fornecedor, 160) || null;
    const { rows } = await pool.query(
      `INSERT INTO v3d_finance (id, data, tipo, descricao, valor, categoria, cliente)
       VALUES ($1, $2, 'Custo', $3, $4, $5, $6) RETURNING *, to_char(data, 'YYYY-MM-DD') AS data`,
      [newId('custo'), data, descricao, valor, categoria, fornecedor],
    );
    return res.status(201).json(rows[0]);
  }

  if (body.action === 'venda') {
    const cliente = text(body.cliente, 160);
    let produto = text(body.produto, 300);
    let valor = toNum(body.valor);
    let custoTotal = null;
    let lucro = null;
    let detalhes = null;

    // Pedido com itens e custos: o servidor recalcula receita, custo e lucro.
    if (body.pedido && typeof body.pedido === 'object') {
      const { items, costs } = sanitizeOrder(body.pedido.itens, body.pedido.custos);
      if (items.length === 0 || items.some((i) => !i.nome)) {
        return res.status(400).json({ error: 'Cada item do pedido precisa de um nome.' });
      }
      const r = computeOrder(items, costs);
      valor = r.receita;
      custoTotal = r.custoTotal;
      lucro = r.lucro;
      produto = items.map((i) => `${i.quantidade}x ${i.nome}`).join(', ').slice(0, 300);
      const canal = text(body.pedido.canal, 40) || 'WhatsApp';
      detalhes = { canal, itens: items, custos: costs, resultado: r, obs: text(body.obs, 500) || undefined };
    }

    if (!cliente || !produto || !(valor >= 0)) {
      return res.status(400).json({ error: 'Cliente, produto e valor são obrigatórios.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO v3d_finance (id, data, tipo, descricao, valor, categoria, cliente, produto, custo_total, lucro, detalhes)
       VALUES ($1, $2, 'Venda', $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *, to_char(data, 'YYYY-MM-DD') AS data`,
      [newId('venda'), data, `${produto} para ${cliente}`.slice(0, 300), valor, CATEGORIA_VENDA, cliente, produto,
        custoTotal, lucro, detalhes ? JSON.stringify(detalhes) : null],
    );
    return res.status(201).json(rows[0]);
  }

  return res.status(400).json({ error: 'Ação inválida' });
}

async function update(req, res) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!b.id) return res.status(400).json({ error: 'ID é obrigatório para atualizar.' });
  const tipo = b.tipo === 'Venda' || b.tipo === 'Custo' ? b.tipo : null;
  const valor = toNum(b.valor);
  if (!tipo || !(valor >= 0) || !text(b.descricao, 300)) {
    return res.status(400).json({ error: 'Tipo, descrição e valor são obrigatórios.' });
  }
  const categoria = tipo === 'Venda' ? CATEGORIA_VENDA : CATEGORIAS_CUSTO.includes(b.categoria) ? b.categoria : 'Outros';

  const { rows } = await pool.query(
    `UPDATE v3d_finance
        SET data = COALESCE($1::date, data), tipo = $2, descricao = $3, valor = $4, categoria = $5,
            cliente = $6, produto = $7,
            -- Editar o valor de uma venda com custos recalcula o lucro; venda que virou custo perde o lucro.
            lucro = CASE WHEN $2 = 'Venda' AND custo_total IS NOT NULL THEN $4 - custo_total
                         WHEN $2 = 'Venda' THEN lucro ELSE NULL END,
            custo_total = CASE WHEN $2 = 'Venda' THEN custo_total ELSE NULL END
      WHERE id = $8
      RETURNING *, to_char(data, 'YYYY-MM-DD') AS data`,
    [validDate(b.data), tipo, text(b.descricao, 300), valor, categoria, text(b.cliente, 160) || null, text(b.produto, 300) || null, String(b.id)],
  );
  if (rows.length === 0) return res.status(404).json({ error: 'Lançamento não encontrado.' });
  return res.status(200).json({ success: true, updated: rows[0] });
}

async function remove(req, res) {
  const id = (req.query || {}).id;
  if (!id) return res.status(400).json({ error: 'ID obrigatório' });
  await pool.query('DELETE FROM v3d_finance WHERE id = $1', [String(id)]);
  return res.status(200).json({ success: true });
}

module.exports = async function handler(req, res) {
  noStore(res);
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Não autorizado' });
  if (!pool) return res.status(500).json({ error: 'Banco de dados não conectado (falta DATABASE_URL na Vercel).' });

  try {
    await ensureSchema();
    if (req.method === 'GET') return await list(req, res);
    // Toda venda ou custo muda o quanto a Vila3D já devolveu: acerta o reembolso na Saving Throw.
    // A resposta só sai depois do acerto (na Vercel, a função pode parar assim que responde).
    const syncAfter = (fn) => async (q, r) => {
      const send = r.json.bind(r);
      let body;
      r.json = (b) => { body = b; return r; };
      await fn(q, r);
      if (r.statusCode < 300) await syncReimbursement((await debtStatus()).pago);
      return send(body);
    };
    if (req.method === 'POST') return await syncAfter(create)(req, res);
    if (req.method === 'PUT') return await syncAfter(update)(req, res);
    if (req.method === 'DELETE') return await syncAfter(remove)(req, res);
    return res.status(405).json({ error: 'Método não permitido' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Erro no servidor. Tente de novo em instantes.' });
  }
};
