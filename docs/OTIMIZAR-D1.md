# A otimizar no D1 — medido em 26/11/2026

> **A redação automática está PARADA até isto ser feito.** A tarefa do Windows
> `Instituto Automacao - Redacao do dia` (07:30 e 15:30) foi desligada em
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
