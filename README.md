# Vila3D

Site institucional da Vila3D: brindes corporativos impressos em 3D em Vila Velha (ES).

Página estática (`index.html`), publicada na Vercel a cada push na branch `main`.

## Painel de custos (`/admin`)

Área interna para lançar vendas, compras e despesas da loja, adaptada do painel
"Livro de Contabilidade" da Saving Throw.

- **Painel**: vendas, custos, resultado do caixa, lucro dos pedidos, ticket médio, gráfico dos
  últimos 12 meses, para onde vai o dinheiro e clientes que mais compraram. Filtro por mês.
- **Livro de contas**: lançar compra/despesa (filamento, peças, insumos, embalagem…), editar,
  excluir e baixar CSV.
- **Nova venda**: itens do pedido com quantidade, preço, filamento (g) e horas de impressora por
  peça; calcula filamento, energia, desgaste, trabalho, modelagem, embalagem, frete e taxa, e
  mostra o lucro antes de salvar. O servidor recalcula tudo ao gravar (`admin/calc.js` roda nos dois
  lados).
- **Dívida e lojas**: a dívida da Vila3D com a Saving Throw (as duas impressoras FDM e o filamento
  que a Saving Throw pagou, R$ 6.008,70 no início). O que sobra das vendas da Vila3D, depois dos
  custos dela, abate a dívida e volta para a Saving Throw; as vendas da Saving Throw só abatem o
  negativo dela. Mostra o saldo e a renda de cada loja lado a lado.

### Como funciona

- `admin/index.html`: a tela (pública, mas sem dados; tudo vem da API).
- `api/admin/*.js`: funções da Vercel. Todas exigem o login, menos o próprio login.
- Login com usuário e senha das variáveis de ambiente, token assinado (7 dias) e limite de
  5 tentativas erradas a cada 15 minutos por IP. Não existe senha no código.
- Dados no Postgres (Supabase). As tabelas `v3d_*` são criadas sozinhas no primeiro acesso, com
  RLS ligado (a API pública do Supabase não enxerga nada).

### Variáveis na Vercel

| Variável | Para quê |
| --- | --- |
| `DATABASE_URL` | String de conexão do Postgres da Vila3D. No Supabase: **Connect → Transaction pooler** (porta 6543), com a senha do banco. |
| `ADMIN_USER`, `ADMIN_PASS` | Login do `/admin`. |
| `JWT_SECRET` | Texto aleatório com 16+ caracteres para assinar o login. |
| `ST_DATABASE_URL` | Conexão ao banco da Saving Throw com o usuário `vila3d_leitura`: lê `st_finance` e grava só a linha `vila3d_reembolso` (o total já devolvido pela Vila3D). |

Usuário da Vila3D no banco da Saving Throw (rodar no SQL Editor de lá, trocando a senha). Ele lê
`st_finance` e só pode criar/alterar a linha do reembolso:

```sql
CREATE ROLE vila3d_leitura LOGIN PASSWORD 'troque-esta-senha';
GRANT USAGE ON SCHEMA public TO vila3d_leitura;
GRANT SELECT ON st_finance TO vila3d_leitura;
-- st_finance tem RLS ligado: sem esta política o usuário enxerga zero linhas.
CREATE POLICY vila3d_leitura_select ON st_finance FOR SELECT TO vila3d_leitura USING (true);
GRANT INSERT, UPDATE ON st_finance TO vila3d_leitura;
CREATE POLICY vila3d_reembolso_insert ON st_finance FOR INSERT TO vila3d_leitura WITH CHECK (id = 'vila3d_reembolso');
CREATE POLICY vila3d_reembolso_update ON st_finance FOR UPDATE TO vila3d_leitura
  USING (id = 'vila3d_reembolso') WITH CHECK (id = 'vila3d_reembolso');
```

No painel da Saving Throw, essa linha aparece como venda "Reembolso Vila3D" e sobe sozinha a cada
venda da Vila3D até quitar a dívida.

`ST_DATABASE_URL` fica `postgresql://vila3d_leitura.<ref-do-projeto>:<senha>@<host-do-pooler>:6543/postgres`.

### Testar localmente

Com um Postgres rodando, `npm install` e as variáveis acima, rode `vercel dev` e abra
`http://localhost:3000/admin`.
