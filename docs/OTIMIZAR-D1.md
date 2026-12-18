# A otimizar no D1 — medido em 26/11/2026

> **A redação automática está PARADA até isto ser feito.** A tarefa do Windows
> `Instituto Automacao - Redacao do dia` (uma vez por dia, 15:30) foi desligada em
> 26/11/2026. Para religar: `Enable-ScheduledTask -TaskName 'Instituto Automacao - Redacao do dia'`.

## O que aconteceu

Em 26/11/2026 a conta Cloudflare estourou o **teto diário do plano grátis do
D1** — 5 milhões de linhas lidas por dia — com **7.068.763 linhas**. Desse
total, **6.940.001 vieram do banco `instituto`** e 128.762 da Retífica.

O teto do D1 é por **conta**, não por banco. Então quem pagou foi o **Retífica
OS**, que é sistema de cliente em uso diário numa oficina: ele parou por causa
de consumo que não era dele. O Pedro migrou a conta para o Workers Paid no
mesmo dia, o que resolve o sintoma (no plano pago não há teto diário, e o
mensal é de 25 bilhões de linhas), mas não a causa.

No mês inteiro: **55.980.266 linhas lidas pelo instituto** contra 2.509.576 da
Retífica. São 96% do consumo da conta.

## A causa, medida

Rodando cada consulta contra a produção e lendo o `rows_read` que o D1 devolve:

| Consulta | Linhas lidas | Tempo |
|---|---|---|
| `fontesComContagem` — `src/db.ts:210` | **406.433** | 270 ms |
| `relogio()` — `src/db.ts:30` | 26.799 | 2,6 ms |
| `laFora()` — `src/db.ts:347` | 86 | 1,1 ms |
| `ultimaColheita` — `src/db.ts:57` | 1 | 0,4 ms |

Tamanho das tabelas hoje: `item` 9.912 linhas, `assunto` 8.421, `fonte` 41.

### 1. `src/db.ts:210` — 406 mil linhas numa consulta só

```sql
SELECT f.id, f.nome, (SELECT COUNT(*) FROM item i WHERE i.fonte_id = f.id) AS itens
  FROM fonte f
```

É uma subconsulta correlacionada: para **cada** uma das 41 fontes, conta os
itens varrendo a tabela inteira. 41 × 9.912 = 406.392, que é exatamente o
medido. E **não existe índice em `item(fonte_id)`** — o `schema.sql` tem índice
para `url_canonica`, `assunto_id`, `coletado_em` e `publicado_fonte`, mas não
para `fonte_id`.

O conserto é uma linha de migração:

```sql
CREATE INDEX IF NOT EXISTS idx_item_fonte ON item(fonte_id);
```

Com o índice, cada contagem percorre só as linhas daquela fonte. Melhor ainda
seria trocar a subconsulta por `LEFT JOIN ... GROUP BY`, que faz uma passada só.

⚠️ **Meça antes e depois.** O jeito é pedir `rows_read` ao próprio D1, que ele
devolve em `meta` de toda consulta pela API — não confie na impressão.

### 2. `src/db.ts:30` — `relogio()`, 26,8 mil linhas

Cinco `COUNT(*)` em tabelas inteiras. Em SQLite, `COUNT(*)` sem `WHERE` lê a
tabela toda; não tem índice que resolva. Caminhos possíveis, por ordem de
esforço:

- chamar o relógio com menos frequência, ou guardar o resultado em cache curto;
- manter uma tabela de contadores atualizada pelo coletor;
- aceitar: 26,8 mil é 15 vezes menos que a de cima, e sozinha não derrubaria
  nada. **Só mexa nela depois de medir se ainda incomoda.**

## O que NÃO é o problema

`laFora()` (`src/db.ts:347`) parece pesada — tem subconsulta correlacionada e
embrulha a coluna em `datetime()`, o que troca o `SEARCH` por `SCAN` no plano.
Mas lê **86 linhas**, porque o `LIMIT 5` corta cedo. Tirar o `datetime()` da
coluna melhora o plano e o tempo (1,1 ms → 0,4 ms) e **não muda as linhas
lidas**. É arrumação, não economia. Foi a primeira hipótese desta investigação,
e estava errada: por isso o número vem antes da conclusão.

## Quando religar a redação

Depois de aplicar o índice e **medir** que a leitura diária do instituto caiu
para a casa dos milhares. O acompanhamento diário do gasto da conta está em
`~/Projetos/manutencao-xps/cloudflare-gasto.mjs`, e ele imprime quem mais lê no
D1 e qual foi o pior dia do mês.

## O conserto, medido (03/12/2026)

Branch `melhorias/2026-12`: migração `011-leitura-barata.sql` (índices, tabela
`instantaneo` e `consumo_dia`), consultas com limite de data em `src/db.ts`,
resultado guardado em `src/instantaneo.ts`, teto de leitura em
`src/hodometro.ts`, coletor em lote em `src/coletor/index.ts` e cache da borda
que não fura com parâmetro (`src/cache.ts`).

Medido no mesmo banco de teste (10.000 itens, 8.446 assuntos, 71.144 tokens,
29 fontes ativas; `scripts/banco-de-teste.ts`), linhas lidas por execução. O
"depois" é conferido a cada `npm run test:banco`, que falha se passar do teto.

| Consulta | Antes | Depois |
|---|---|---|
| inventário de fontes (`/blueprints`) | 410.082 | 10.180 |
| relógio (`/blueprints`) | 27.994 | 19.549 |
| "Lá fora, hoje" (capa), coletor andando | 105 | 88 |
| "Lá fora, hoje" (capa), coletor parado há 4 dias | 20.000 | 1 |
| assuntos da semana sem menção (capa) | 9.096 | 686 |
| capa inteira, primeira visita | 9.217 a 28.752 | 796 |
| capa, visita seguinte (instantâneo) | recalcula | 2 |
| `/blueprints`, visita seguinte | 438.076 (recalcula) | 2 |
| pauta do dia (`/pauta.json`) | 15.950 | 2.142 (1 no pedido seguinte) |
| coletor, por item novo | 23.145 | 76 |
| coletor, execução sem novidade | 561.402 em 366 consultas | 445 em 17 consultas |

Além disso: teto por dia (`TETO_LEITURA_DIA`, 1 milhão em produção). Passou, o
coletor não roda e as páginas servem o que já têm guardado até virar o dia
(UTC). `GET /saude` mostra `leitura` (linhas do dia contra o teto) e
`coletor` (ligado ou desligado), e o vigia acusa a partir de 80%.

Código novo publicado ANTES da migração não cai: o coletor não roda e diz que
falta a 011, e as páginas calculam direto (conferido em `test:banco`).

## O dia do deploy, na ordem

Tudo em produção é com o OK do Pedro. O cron NÃO volta sozinho: em
`wrangler.toml` a produção sobe com `COLETOR = "desligado"`, e o Giro de
segunda ou qualquer notícia publicada mantém isso.

1. Ter a cópia do banco de domingo em mãos (fluxo `copia-do-banco.yml`).
2. Migração, da pasta do projeto, com o acesso por token
   (`cf.ps1 usar pessoal`), nunca `wrangler login`:
   - `npm run db:migrar:remoto -- --base` (cria `_migracao` e marca da 001 à
     010, que o banco já tem; a 011 fica pendente de propósito);
   - `npm run db:migrar:remoto -- --simular` (tem de listar só a 011);
   - `npm run db:migrar:remoto` (aplica a 011: só cria índice e tabela).
3. Conferir o índice: `EXPLAIN QUERY PLAN` do inventário de fontes tem de
   mostrar `idx_item_fonte`, e uma visita a `/blueprints` tem de ler na casa
   de 10 mil linhas, não 400 mil.
4. Publicar o código (merge no `main` = Publicar). O registro do fluxo diz
   "Produção neste deploy: COLETOR = "desligado"".
5. Conferir `GET /saude`: `ok: true`, `coletor: "desligado"`, `leitura` com
   poucas linhas. Rodar `npm run qa -- https://institutoautomacao.com.br`.
6. Um dia depois, ler o consumo do D1 do dia (painel da Cloudflare ou
   `cloudflare-gasto.mjs`). Meta: abaixo de 300 mil linhas.
7. Religar o coletor: num commit só disso, `COLETOR = "ligado"` em
   `[env.producao.vars]` e publicar. Conferir `/saude` (`coletor: "ligado"`
   e coleta de há menos de 1 h) e o consumo do dia seguinte.
8. Religar a redação (`Enable-ScheduledTask`, acima) só depois do passo 7
   medido.

Homologação: o `wrangler.toml` já declara `crons = []` e
`COLETOR = "desligado"` para ela; o cron velho só sai da Cloudflare no próximo
`npm run deploy:homolog` (conta ryzecode08, com `cf.ps1 usar ryze`).
