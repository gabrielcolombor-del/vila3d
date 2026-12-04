const { pool } = require('./db');

/*
 * Dívida da Vila3D com a Saving Throw (impressoras e filamento que a Saving Throw pagou).
 *
 * Regra combinada com o Gabriel:
 *  - O que sobra das vendas da Vila3D, depois dos custos próprios dela, vai abatendo a dívida.
 *  - Cada real abatido é um real que volta para a Saving Throw (o negativo das duas diminui).
 *  - As vendas da Saving Throw só abatem o negativo dela mesma.
 *  - O abatido nunca volta atrás: se a Vila3D tiver um mês ruim depois, isso é custo dela,
 *    não dívida nova com a Saving Throw.
 */

const money = (v) => Math.round(v * 100) / 100;

async function debtStatus(db = pool) {
  const [itemsRes, monthsRes] = await Promise.all([
    db.query(`SELECT id, descricao, categoria, valor, to_char(data, 'YYYY-MM-DD') AS data, st_ref
                FROM v3d_debt_items ORDER BY data, created_at`),
    db.query(`SELECT to_char(date_trunc('month', data), 'YYYY-MM') AS mes,
                     COALESCE(SUM(CASE WHEN tipo = 'Venda' THEN valor ELSE -valor END), 0) AS sobra
                FROM v3d_finance GROUP BY 1 ORDER BY 1`),
  ]);
  const items = itemsRes.rows.map((r) => ({ ...r, valor: parseFloat(r.valor) || 0 }));
  const total = money(items.reduce((s, i) => s + i.valor, 0));

  // Abatimento acumulado mês a mês (o que entra na Saving Throw em cada mês).
  let acumulado = 0;
  let pico = 0;
  let abatidoAntes = 0;
  const porMes = [];
  for (const r of monthsRes.rows) {
    acumulado += parseFloat(r.sobra) || 0;
    pico = Math.max(pico, acumulado);
    const abatido = money(Math.min(total, pico));
    const noMes = money(abatido - abatidoAntes);
    if (noMes > 0) porMes.push({ mes: r.mes, valor: noMes });
    abatidoAntes = abatido;
  }
  const pago = abatidoAntes;
  return {
    items,
    total,
    pago,
    restante: money(total - pago),
    quitada: total > 0 && pago >= total - 0.004,
    // Saldo geral da Vila3D: tudo que vendeu, menos os custos dela, menos a dívida.
    saldo: money(acumulado - total),
    porMes,
  };
}

module.exports = { debtStatus };
