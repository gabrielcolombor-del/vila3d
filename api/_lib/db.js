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

    -- Dívida da Vila3D com a Saving Throw: o que a Saving Throw pagou e é da Vila3D
    -- (impressoras e filamento). As vendas da Vila3D vão abatendo até quitar.
    CREATE TABLE IF NOT EXISTS v3d_debt_items (
      id VARCHAR(64) PRIMARY KEY,
      descricao VARCHAR(200) NOT NULL,
      categoria VARCHAR(40) NOT NULL DEFAULT 'Impressora',
      valor NUMERIC(12,2) NOT NULL CHECK (valor >= 0),
      data DATE NOT NULL DEFAULT CURRENT_DATE,
      st_ref VARCHAR(100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS v3d_meta (key VARCHAR(60) PRIMARY KEY, value TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  `);
  // Só o servidor usa estas tabelas. Num banco Supabase, isso impede que a API pública
  // (chave anon) leia ou escreva qualquer coisa nelas. Em outros Postgres não faz mal.
  await pool.query(`
    ALTER TABLE v3d_finance ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v3d_login_attempts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v3d_debt_items ENABLE ROW LEVEL SECURITY;
    ALTER TABLE v3d_meta ENABLE ROW LEVEL SECURITY;
  `);
  await seedDebt();
  schemaReady = true;
}

/*
 * Dívida inicial, combinada com o Gabriel em 04/12/2026: as duas impressoras FDM e o filamento
 * comprados pela Saving Throw (ids de st_finance em st_ref). O resto fica só na Saving Throw.
 * Entra uma vez só: se um item for apagado depois, não volta.
 */
const DEBT_SEED = [
  ['Impressora Creality K1 SE', 'Impressora', 1150.0, '2026-11-11', null],
  ['Impressora Bambu Lab A1 Combo', 'Impressora', 4089.0, '2026-11-16', null],
  ['Filamento PLA', 'Filamento', 73.41, '2026-11-11', 'gasto_1794422676371_ygst2'],
  ['Filamento PLA Gpr3d', 'Filamento', 99.65, '2026-11-11', 'gasto_1794422869077_l0r15'],
  ['Filamento PLA FlashForge', 'Filamento', 96.64, '2026-11-11', 'gasto_1794422891716_vxo8w'],
  ['Filamentos PETG - 8 rolos', 'Filamento', 500.0, '2026-11-16', 'gasto_1794855293556_wc6th'],
];

async function seedDebt() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `INSERT INTO v3d_meta (key, value) VALUES ('debt_seeded', '2026-12-04') ON CONFLICT (key) DO NOTHING`,
    );
    if (rowCount === 1) {
      for (let i = 0; i < DEBT_SEED.length; i++) {
        const [descricao, categoria, valor, data, ref] = DEBT_SEED[i];
        await client.query(
          `INSERT INTO v3d_debt_items (id, descricao, categoria, valor, data, st_ref) VALUES ($1, $2, $3, $4, $5, $6)`,
          [`divida_inicial_${i + 1}`, descricao, categoria, valor, data, ref],
        );
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, ensureSchema };
