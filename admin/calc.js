/*
 * Cálculo de custo e lucro de um pedido da Vila3D (impressão FDM em filamento).
 *
 * O mesmo arquivo roda em dois lugares:
 *  - no navegador (/admin), para mostrar a prévia ao vivo enquanto o pedido é preenchido;
 *  - na API (/api/admin/finance), que recalcula tudo ao salvar, para o lucro gravado
 *    não depender do que o navegador mandou.
 */
(function (root) {
  'use strict';

  /** Valores iniciais dos custos. O painel guarda no navegador os que você mudar. */
  var DEFAULT_COSTS = {
    filamentoKg: 120, // R$ por kg de filamento (PLA/PETG)
    energiaHora: 0.2, // R$ de energia por hora de impressora ligada
    desgasteHora: 1, // R$ por hora: bico, mesa, correias e a própria impressora se pagando
    perdaPct: 5, // % de filamento e tempo perdidos com falhas, testes e amostras
    trabalhoPorPeca: 0.5, // R$ por peça: retirar da mesa, acabamento, montar argola
    modelagem: 0, // R$ por pedido: tempo de modelagem do logo (quando quiser contar)
    embalagem: 0, // R$ por pedido
    frete: 0, // R$ pago por você
    taxaPct: 0, // % de taxa (maquininha, marketplace, nota)
    desconto: 0, // R$ de desconto no pedido
  };

  /** Campos de custo que costumam se repetir de um pedido para o outro. */
  var SAVED_COSTS = ['filamentoKg', 'energiaHora', 'desgasteHora', 'perdaPct', 'trabalhoPorPeca'];

  function num(v, min) {
    var x = Number(v);
    var lo = min === undefined ? 0 : min;
    return isFinite(x) ? Math.max(lo, x) : lo;
  }
  function money(v) {
    return Math.round(v * 100) / 100;
  }

  /** Limpa os números vindos do formulário (negativos e valores inválidos viram 0). */
  function sanitizeOrder(rawItems, rawCosts) {
    var list = Array.isArray(rawItems) ? rawItems.slice(0, 50) : [];
    var items = list.map(function (raw) {
      var i = raw || {};
      return {
        nome: String(i.nome == null ? '' : i.nome).trim().slice(0, 120),
        quantidade: Math.max(1, Math.round(num(i.quantidade, 1))),
        precoUnit: num(i.precoUnit),
        // Filamento por peça, já com suportes e purga (o fatiador mostra esse número).
        filamentoG: num(i.filamentoG),
        // Horas de impressora por peça (tempo do lote dividido pelas peças da mesa).
        horas: num(i.horas),
        // Custo extra por peça: argola, ímã, adesivo, caixinha individual...
        extra: num(i.extra),
      };
    });
    var c = rawCosts || {};
    var costs = {};
    Object.keys(DEFAULT_COSTS).forEach(function (k) {
      costs[k] = num(c[k] === undefined || c[k] === '' ? DEFAULT_COSTS[k] : c[k]);
    });
    costs.perdaPct = Math.min(100, costs.perdaPct);
    costs.taxaPct = Math.min(100, costs.taxaPct);
    return { items: items, costs: costs };
  }

  function computeOrder(items, costs) {
    var pecas = items.reduce(function (s, i) { return s + i.quantidade; }, 0);
    var receitaBruta = items.reduce(function (s, i) { return s + i.quantidade * i.precoUnit; }, 0);
    var receita = Math.max(0, receitaBruta - costs.desconto);

    var perda = 1 + costs.perdaPct / 100;
    var gramas = items.reduce(function (s, i) { return s + i.quantidade * i.filamentoG; }, 0) * perda;
    var horas = items.reduce(function (s, i) { return s + i.quantidade * i.horas; }, 0) * perda;

    var parts = {
      filamento: money(gramas * (costs.filamentoKg / 1000)),
      energia: money(horas * costs.energiaHora),
      desgaste: money(horas * costs.desgasteHora),
      trabalho: money(pecas * costs.trabalhoPorPeca),
      extras: money(items.reduce(function (s, i) { return s + i.quantidade * i.extra; }, 0)),
      modelagem: money(pecas > 0 ? costs.modelagem : 0),
      embalagem: money(pecas > 0 ? costs.embalagem : 0),
      frete: money(costs.frete),
      taxa: money(receita * (costs.taxaPct / 100)),
    };
    var custoTotal = money(Object.keys(parts).reduce(function (s, k) { return s + parts[k]; }, 0));
    var lucro = money(receita - custoTotal);
    return {
      pecas: pecas,
      gramas: Math.round(gramas),
      horas: Math.round(horas * 10) / 10,
      receitaBruta: money(receitaBruta),
      receita: money(receita),
      custos: parts,
      custoTotal: custoTotal,
      custoPorPeca: pecas > 0 ? money(custoTotal / pecas) : 0,
      lucro: lucro,
      margem: receita > 0 ? lucro / receita : 0,
    };
  }

  var api = {
    DEFAULT_COSTS: DEFAULT_COSTS,
    SAVED_COSTS: SAVED_COSTS,
    sanitizeOrder: sanitizeOrder,
    computeOrder: computeOrder,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.V3DCalc = api;
})(this);
