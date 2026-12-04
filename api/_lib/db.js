const { Pool } = require('pg');

/*
 * Conexão com o Postgres (mesmo esquema da Saving Throw: uma URL em DATABASE_URL).
 * As tabelas da Vila3D têm o prefixo v3d_ e são criadas sozinhas no primeiro acesso.
 */

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;

function createPool() {
  if (!connectionString) {
    console.warn('DATABASE_URL não configurada: o painel /admin não consegue salvar nada.');
    return null;
  }
  const isLocal = /@(localhost|127\.0\.0\.1)(:|\/)/.test(connectionString);
  return new Pool({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 5000,
  });
}

// Reaproveita o pool entre invocações na mesma instância serverless.
const g = globalThis;
if (g.v3dPool === undefined) g.v3dPool = createPool();
const pool = g.v3dPool;

let schemaReady = false;

async function ensureSchema() {
  if (!pool || schemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS v3d_finance (
      id VARCHAR(64) PRIMARY KEY,
      data DATE NOT NULL DEFAULT CURRENT_DATE,
      tipo VARCHAR(10) NOT NULL CHECK (tipo IN ('Venda', 'Custo')),
      descricao TEXT NOT NULL,
      valor NUMERIC(12,2) NOT NULL DEFAULT 0,
      categoria VARCHAR(60) NOT NULL,
      cliente VARCHAR(160),
      produto TEXT,
      custo_total NUMERIC(12,2),
      lucro NUMERIC(12,2),
      detalhes JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS v3d_finance_data ON v3d_finance (data DESC, created_at DESC);
    CREATE TABLE IF NOT EXISTS v3d_login_attempts (
      id BIGSERIAL PRIMARY KEY,
      key VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS v3d_login_attempts_lookup ON v3d_login_attempts (key, created_at);

    -- Máquinas compartilhadas entre Vila3D e Saving Throw: a dívida é dividida até quitar.
    CREATE TABLE IF NOT EXISTS v3d_machines (
      id VARCHAR(64) PRIMARY KEY,
      nome VARCHAR(160) NOT NULL,
      valor NUMERIC(12,2) NOT NULL CHECK (valor >= 0),
      data_compra DATE NOT NULL DEFAULT CURRENT_DATE,
      -- Parte da dívida que cabe à Vila3D (%). O resto é da Saving Throw.
      rateio_v3d NUMERIC(5,2) NOT NULL DEFAULT 50 CHECK (rateio_v3d BETWEEN 0 AND 100),
      origem VARCHAR(160),
      obs TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS v3d_machine_payments (
      id VARCHAR(64) PRIMARY KEY,
      machine_id VARCHAR(64) NOT NULL REFERENCES v3d_machines(id) ON DELETE CASCADE,
      loja VARCHAR(20) NOT NULL CHECK (loja IN ('vila3d', 'savingthrow')),
      valor NUMERIC(12,2) NOT NULL CHECK (valor > 0),
      data DATE NOT NULL DEFAULT CURRENT_DATE,
      obs TEXT,
      -- Pagamento feito pela Vila3D também vira um custo no livro de contas (este é o id dele).
      finance_id VARCHAR(64),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS v3d_machine_payments_machine ON v3d_machine_payments (machine_id, data);
  `);
  // Só o servidor usa estas tabelas. Num banco Supabase, isso impede que a API pública
  // (chave anon) leia ou escreva qualquer coisa nelas. Em outros Postgres não faz mal.
  await pool.query(`
    ALTER TABLE v3d_finance ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v3d_login_attempts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v3d_machines ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v3d_machine_payments ENABLE ROW LEVEL SECURITY;
  `);
  schemaReady = true;
}

module.exports = { pool, ensureSchema };
