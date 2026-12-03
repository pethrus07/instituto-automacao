-- 011 · 03/12/2026 — leitura barata: os índices que faltavam, o instantâneo e a conta do dia
--
-- Em 26/11/2026 este banco leu 13 milhões de linhas num dia e derrubou a conta
-- Cloudflare, que é dividida com sistema de cliente (o teto do D1 é por conta).
-- Medido naquela semana, por consulta:
--
--     406.433  inventário de fontes (/blueprints): contagem por fonte sem índice
--      26.799  relógio (/blueprints): cinco COUNT em tabela inteira
--      24.547  pauta do dia (/pauta.json)
--       8.616  capa: assuntos da semana, varrendo `assunto` inteira
--       8.421  coletor, POR ITEM NOVO: COUNT(*) em `assunto`
--
-- Esta migração é metade do conserto. A outra metade é código (src/db.ts,
-- src/instantaneo.ts, src/coletor/): consulta com limite de data que o índice
-- usa, resultado guardado, e teto de leitura. Os números de antes e depois
-- estão em docs/OTIMIZAR-D1.md e são conferidos por `npm test`
-- (scripts/testar-banco.ts).
--
-- Só cria: nenhuma linha de dado muda, nenhuma coluna muda. Pode rodar duas
-- vezes (IF NOT EXISTS). Desfazer é apagar os três índices e as duas tabelas.

-- 1 · O índice apontado no incidente: quantos itens cada fonte trouxe.
CREATE INDEX IF NOT EXISTS idx_item_fonte ON item(fonte_id);

-- 2 · "Quem publicou primeiro neste assunto?" vira uma linha lida, não todas
--     as do assunto. É a subconsulta de "Lá fora, hoje" e da pauta do dia.
CREATE INDEX IF NOT EXISTS idx_item_assunto_publicado ON item(assunto_id, publicado_fonte);

-- 3 · "Que assuntos saíram lá fora nos últimos 7 dias, de que fonte, e já
--     tiveram menção aqui?" (o número da capa) e "quais passaram de 90 dias
--     sem menção?" (o relógio). O índice traz as três colunas que as duas
--     contas usam, então elas andam só por ele, sem abrir a tabela. Sem isto,
--     as duas varrem `assunto` inteira.
CREATE INDEX IF NOT EXISTS idx_assunto_publicado ON assunto(publicado_original, fonte_original, primeira_mencao_br);

-- -------------------------------------------------------------------------
-- instantaneo — o resultado pronto do que é caro de calcular
--
-- Cada página com banco lê UMA linha daqui em vez de refazer a consulta. O
-- valor é recalculado quando vence (src/instantaneo.ts), no máximo uma vez por
-- prazo, não importa quantas visitas cheguem nem por quantos pontos da borda.
-- É o que tira a leitura do banco da mão do tráfego: robô insistente e
-- endereço com parâmetro inventado passam a custar uma linha.
--
-- Não é dado: é cache. Pode ser apagada inteira a qualquer hora, e se refaz.
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS instantaneo (
  chave        TEXT PRIMARY KEY,
  json         TEXT NOT NULL,
  -- milissegundos desde 1970 (Date.now()), para comparar sem converter data
  gerado_em    INTEGER NOT NULL,
  -- quando alguém começou a recalcular: dois pedidos ao mesmo tempo não
  -- refazem a mesma consulta cara, o segundo serve o valor anterior
  tentativa_em INTEGER
);

-- -------------------------------------------------------------------------
-- consumo_dia — quantas linhas o site leu do banco hoje, por quem
--
-- O D1 devolve `rows_read` em toda consulta; aqui fica a soma do dia (UTC, que
-- é como a Cloudflare conta o teto). O coletor e o recálculo das páginas
-- conferem esta soma antes de trabalhar e PARAM quando ela passa do teto
-- (TETO_LEITURA_DIA, no wrangler.toml). /saude publica o número.
--
-- `quem`: 'coletor' ou 'paginas'.
-- -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS consumo_dia (
  dia             TEXT NOT NULL,
  quem            TEXT NOT NULL,
  linhas_lidas    INTEGER NOT NULL DEFAULT 0,
  linhas_escritas INTEGER NOT NULL DEFAULT 0,
  vezes           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (dia, quem)
);
