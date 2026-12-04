const crypto = require('node:crypto');
const { pool, ensureSchema } = require('../_lib/db');
const { isAdminRequest, noStore } = require('../_lib/auth');
const { savingThrowSummary } = require('../_lib/savingthrow');

/*
 * Máquinas compartilhadas entre Vila3D e Saving Throw.
 *
 * Cada máquina tem um valor e um rateio (% da dívida que cabe à Vila3D; o resto é da Saving Throw).
 * Os pagamentos abatem a dívida e sempre dizem de qual loja saiu o dinheiro. Pagamento da Vila3D
 * também entra no livro de contas como custo. A tela mostra ainda a renda de cada loja lado a lado.
 *
 * GET    ?mes=YYYY-MM|all
 * POST   { action: 'maquina', nome, valor, data_compra, rateio_v3d, origem, obs }
 * POST   { action: 'editar_maquina', id, ...mesmos campos }
 * POST   { action: 'pagamento', machine_id, loja: 'vila3d'|'savingthrow'|'rateio', valor, data, obs }
 * DELETE ?tipo=maquina|pagamento&id=...
 */

const LOJAS = { vila3d: 'Vila3D', savingthrow: 'Saving Throw' };
const CATEGORIA_MAQUINA = 'Impressora e peças';

const newId = (p) => `${p}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const money = (v) => Math.round(v * 100) / 100;
const toNum = (v) => {
  const x = parseFloat(v);
  return Number.isFinite(x) ? money(x) : NaN;
};
function today() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}
function validDate(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(Date.parse(v)) ? v : null;
}
function periodWhere(mes, col, params) {
  if (typeof mes !== 'string' || !/^\d{4}-\d{2}$/.test(mes)) return '';
  params.push(`${mes}-01`);
  const i = params.length;
  return ` AND ${col} >= $${i}::date AND ${col} < ($${i}::date + INTERVAL '1 month')`;
}

/** Situação de uma máquina: quanto cada loja deve, pagou e ainda falta. */
function machineStatus(m, pays) {
  const valor = parseFloat(m.valor) || 0;
  const pct = parseFloat(m.rateio_v3d);
  const pagoV3d = money(pays.filter((p) => p.loja === 'vila3d').reduce((s, p) => s + parseFloat(p.valor), 0));
  const pagoSt = money(pays.filter((p) => p.loja === 'savingthrow').reduce((s, p) => s + parseFloat(p.valor), 0));
  const cotaV3d = money(valor * (pct / 100));
  const cotaSt = money(valor - cotaV3d);
  const pagoTotal = money(pagoV3d + pagoSt);
  const restante = money(Math.max(0, valor - pagoTotal));
  return {
    id: m.id,
    nome: m.nome,
    valor,
    data_compra: m.data_compra,
    rateio_v3d: pct,
    origem: m.origem,
    obs: m.obs,
    cotas: { vila3d: cotaV3d, savingthrow: cotaSt },
    pago: { vila3d: pagoV3d, savingthrow: pagoSt, total: pagoTotal },
    // Quanto falta cada loja pagar da própria parte (negativo = pagou a mais que a parte dela).
    falta: { vila3d: money(cotaV3d - pagoV3d), savingthrow: money(cotaSt - pagoSt) },
    restante,
    quitada: restante <= 0.004,
    pagamentos: pays.map((p) => ({ id: p.id, loja: p.loja, valor: parseFloat(p.valor), data: p.data, obs: p.obs })),
  };
}

async function list(req, res) {
  const mes = (req.query || {}).mes;
  const pFin = [];
  const finWhere = periodWhere(mes, 'data', pFin);
  const pPay = [];
  const payWhere = periodWhere(mes, 'data', pPay);

  const [machinesRes, paysRes, v3dRes, v3dMonthly, payPeriod, st] = await Promise.all([
    pool.query(`SELECT id, nome, valor, to_char(data_compra, 'YYYY-MM-DD') AS data_compra, rateio_v3d, origem, obs
                  FROM v3d_machines ORDER BY data_compra, created_at`),
    pool.query(`SELECT id, machine_id, loja, valor, to_char(data, 'YYYY-MM-DD') AS data, obs
                  FROM v3d_machine_payments ORDER BY data, created_at`),
    pool.query(
      `SELECT COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE 0 END), 0) AS receita,
              COALESCE(SUM(CASE WHEN tipo = 'Custo' THEN valor ELSE 0 END), 0) AS custos,
              COUNT(CASE WHEN tipo = 'Venda' THEN 1 END) AS vendas
         FROM v3d_finance WHERE TRUE${finWhere}`,
      pFin,
    ),
    pool.query(
      `SELECT to_char(date_trunc('month', data), 'YYYY-MM') AS mes, COALESCE(SUM(valor), 0) AS receita
         FROM v3d_finance
        WHERE tipo = 'Venda' AND data >= date_trunc('month', CURRENT_DATE) - INTERVAL '11 months'
        GROUP BY 1 ORDER BY 1`,
    ),
    pool.query(`SELECT loja, COALESCE(SUM(valor), 0) AS total FROM v3d_machine_payments WHERE TRUE${payWhere} GROUP BY loja`, pPay),
    savingThrowSummary(mes),
  ]);

  const byMachine = {};
  for (const p of paysRes.rows) (byMachine[p.machine_id] = byMachine[p.machine_id] || []).push(p);
  const machines = machinesRes.rows.map((m) => machineStatus(m, byMachine[m.id] || []));

  const sum = (f) => money(machines.reduce((s, m) => s + f(m), 0));
  const totals = {
    valor: sum((m) => m.valor),
    pago: { vila3d: sum((m) => m.pago.vila3d), savingthrow: sum((m) => m.pago.savingthrow), total: sum((m) => m.pago.total) },
    cotas: { vila3d: sum((m) => m.cotas.vila3d), savingthrow: sum((m) => m.cotas.savingthrow) },
    restante: sum((m) => m.restante),
    faltaVila3d: sum((m) => Math.max(0, m.falta.vila3d)),
    faltaSavingThrow: sum((m) => Math.max(0, m.falta.savingthrow)),
  };

  const pagoPeriodo = { vila3d: 0, savingthrow: 0 };
  for (const r of payPeriod.rows) pagoPeriodo[r.loja] = parseFloat(r.total) || 0;
  const v = v3dRes.rows[0] || {};

  return res.status(200).json({
    machines,
    totals,
    lojas: {
      vila3d: {
        connected: true,
        receita: parseFloat(v.receita) || 0,
        custos: parseFloat(v.custos) || 0,
        vendas: parseInt(v.vendas, 10) || 0,
        monthly: v3dMonthly.rows.map((m) => ({ mes: m.mes, receita: parseFloat(m.receita) || 0 })),
        maquinasNoPeriodo: pagoPeriodo.vila3d,
      },
      savingthrow: { ...st, maquinasNoPeriodo: pagoPeriodo.savingthrow },
    },
  });
}

function readMachine(b) {
  const nome = text(b.nome, 160);
  const valor = toNum(b.valor);
  let rateio = toNum(b.rateio_v3d);
  if (!Number.isFinite(rateio)) rateio = 50;
  rateio = Math.min(100, Math.max(0, rateio));
  if (!nome || !(valor >= 0)) return null;
  return { nome, valor, rateio, data: validDate(b.data_compra) || today(), origem: text(b.origem, 160) || null, obs: text(b.obs, 500) || null };
}

async function create(req, res) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};

  if (b.action === 'maquina' || b.action === 'editar_maquina') {
    const m = readMachine(b);
    if (!m) return res.status(400).json({ error: 'Nome e valor da máquina são obrigatórios.' });
    if (b.action === 'maquina') {
      const { rows } = await pool.query(
        `INSERT INTO v3d_machines (id, nome, valor, data_compra, rateio_v3d, origem, obs)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [newId('maq'), m.nome, m.valor, m.data, m.rateio, m.origem, m.obs],
      );
      return res.status(201).json({ success: true, id: rows[0].id });
    }
    const { rowCount } = await pool.query(
      `UPDATE v3d_machines SET nome = $1, valor = $2, data_compra = $3, rateio_v3d = $4, origem = $5, obs = $6 WHERE id = $7`,
      [m.nome, m.valor, m.data, m.rateio, m.origem, m.obs, String(b.id || '')],
    );
    if (!rowCount) return res.status(404).json({ error: 'Máquina não encontrada.' });
    return res.status(200).json({ success: true });
  }

  if (b.action === 'pagamento') {
    const valor = toNum(b.valor);
    const loja = b.loja;
    if (!(valor > 0) || !['vila3d', 'savingthrow', 'rateio'].includes(loja)) {
      return res.status(400).json({ error: 'Informe o valor e de qual loja saiu o pagamento.' });
    }
    const data = validDate(b.data) || today();
    const obs = text(b.obs, 300) || null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: ms } = await client.query('SELECT * FROM v3d_machines WHERE id = $1 FOR UPDATE', [String(b.machine_id || '')]);
      if (!ms.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Máquina não encontrada.' });
      }
      const m = ms[0];
      const { rows: paid } = await client.query('SELECT COALESCE(SUM(valor), 0) AS t FROM v3d_machine_payments WHERE machine_id = $1', [m.id]);
      const restante = money(parseFloat(m.valor) - parseFloat(paid[0].t));
      if (valor > restante + 0.004) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Falta pagar só R$ ${restante.toFixed(2).replace('.', ',')} desta máquina.` });
      }

      // "Dividir pelo rateio": um pagamento para cada loja, na proporção combinada.
      let parts;
      if (loja === 'rateio') {
        const v3d = money(valor * (parseFloat(m.rateio_v3d) / 100));
        parts = [['vila3d', v3d], ['savingthrow', money(valor - v3d)]].filter((p) => p[1] > 0);
      } else {
        parts = [[loja, valor]];
      }

      for (const [lj, val] of parts) {
        let financeId = null;
        if (lj === 'vila3d') {
          financeId = newId('custo');
          await client.query(
            `INSERT INTO v3d_finance (id, data, tipo, descricao, valor, categoria, detalhes)
             VALUES ($1, $2, 'Custo', $3, $4, $5, $6)`,
            [financeId, data, `Parcela da máquina: ${m.nome}`.slice(0, 300), val, CATEGORIA_MAQUINA, JSON.stringify({ maquina: m.id })],
          );
        }
        await client.query(
          `INSERT INTO v3d_machine_payments (id, machine_id, loja, valor, data, obs, finance_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [newId('pag'), m.id, lj, val, data, obs, financeId],
        );
      }
      await client.query('COMMIT');
      return res.status(201).json({ success: true, partes: parts.map(([lj, val]) => ({ loja: LOJAS[lj], valor: val })) });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  return res.status(400).json({ error: 'Ação inválida' });
}

async function remove(req, res) {
  const q = req.query || {};
  const id = String(q.id || '');
  if (!id) return res.status(400).json({ error: 'ID obrigatório' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Os custos da Vila3D gerados pelos pagamentos saem do livro junto.
    const where = q.tipo === 'maquina' ? 'machine_id = $1' : 'id = $1';
    await client.query(
      `DELETE FROM v3d_finance WHERE id IN (SELECT finance_id FROM v3d_machine_payments WHERE ${where} AND finance_id IS NOT NULL)`,
      [id],
    );
    if (q.tipo === 'maquina') await client.query('DELETE FROM v3d_machines WHERE id = $1', [id]);
    else await client.query('DELETE FROM v3d_machine_payments WHERE id = $1', [id]);
    await client.query('COMMIT');
    return res.status(200).json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = async function handler(req, res) {
  noStore(res);
  if (!isAdminRequest(req)) return res.status(401).json({ error: 'Não autorizado' });
  if (!pool) return res.status(500).json({ error: 'Banco de dados não conectado (falta DATABASE_URL na Vercel).' });
  try {
    await ensureSchema();
    if (req.method === 'GET') return await list(req, res);
    if (req.method === 'POST') return await create(req, res);
    if (req.method === 'DELETE') return await remove(req, res);
    return res.status(405).json({ error: 'Método não permitido' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Erro no servidor. Tente de novo em instantes.' });
  }
};
