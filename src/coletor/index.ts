/**
 * O coletor.
 *
 * Roda no cron e faz POUCO por invocação: pega as fontes vencidas, busca,
 * dedupica e grava. Não traduz, não classifica, não publica: quem escreve a
 * notícia é a redação (docs/REDACAO.md), que lê /pauta.json. Separar as duas
 * coisas é o que impede uma fonte lenta de segurar a fila inteira.
 *
 * ⚠️ Quem chama TEM de envolver em ctx.waitUntil. Promessa não esperada é
 * cancelada quando a resposta sai, e o miniflare local deixa terminar — o
 * defeito só aparece em produção.
 *
 * 03/12/2026 — O QUE ELE LÊ DO BANCO TEM TETO. Em 26/11 a conta Cloudflare
 * caiu por leitura do D1 e o coletor era parte disso: a cada item NOVO ele
 * contava a tabela `assunto` inteira e todas as ocorrências de cada palavra do
 * título. Agora:
 *
 *   · a chave `COLETOR` (wrangler.toml) desliga tudo sem deploy de código;
 *   · sem a migração 011 ele não roda (é ela que traz a conta do dia);
 *   · antes de começar confere a conta do dia e não roda se o site já passou
 *     do teto (`TETO_LEITURA_DIA`);
 *   · cada execução tem teto próprio (`TETO_LEITURA_EXECUCAO`): estourou, para
 *     ali e as fontes que faltaram ficam para a próxima;
 *   · o total de assuntos é lido uma vez por dia, não uma vez por item;
 *   · a frequência de cada palavra é contada só até o ponto em que ela deixa
 *     de ser rara;
 *   · o feed inteiro é conferido contra a base numa consulta, e só o que é
 *     novo vira escrita.
 *
 * Quanto cada execução leu sai no registro e entra em `consumo_dia`.
 */
import { VALIDADE, type Env } from '../config.ts';
import { comHodometro, consumoDoDia, registrarConsumo, tetoDoDia, TetoDeLeitura, type Leitura } from '../hodometro.ts';
import { comInstantaneo } from '../instantaneo.ts';
import { lerFeed } from './feed.ts';
import { canonicalizar } from './url.ts';
import { melhorCandidato, nomesDe, podeAncorarOriginal, raros, tetoComum, tokensDe, type Candidato, type Token } from './assunto.ts';
import { lerRobots } from './robots.ts';
import { ehIndice, lerIndiceSitemaps, lerSitemapNoticias } from './sitemap.ts';

/**
 * Identifica o robô com honestidade. Um veículo que se esconde não é veículo.
 *
 * ⚠️ SÓ ASCII. O "ç" de "automação" estava aqui e o workerd avisava a cada
 * requisição: cabeçalho HTTP não é UTF-8, e servidor que rejeita byte alto
 * devolve 403 — um bloqueio que teria parecido decisão da fonte e era nosso.
 * O nome do bot já não tinha cedilha; a descrição atrás dele tinha.
 */
const UA =
  'InstitutoAutomacaoBot/0.1 (+https://institutoautomacao.com.br/transparencia; radar de automacao)';

const TEMPO_LIMITE_MS = 10_000;
/** Teto da espera pedida por Crawl-delay dentro de um tick. */
const ESPERA_MAX_MS = 15_000;
/** De quanto em quanto tempo o veredito do robots.txt é reconferido. */
const ROBOTS_VALIDADE_MS = 7 * 86_400_000;
/** Teto por invocação: o Worker tem orçamento de CPU, e o cron volta em 15 min. */
const FONTES_POR_TICK = 8;
const ENTRADAS_POR_FONTE = 25;
/**
 * Teto de linhas lidas do D1 por execução. A execução normal, com poucas
 * novidades, lê algumas centenas; a cheia (8 fontes, 200 entradas, todas
 * novas) fica bem abaixo daqui com 10 mil itens na base
 * (scripts/testar-banco.ts mede as duas). Passar daqui é sinal de consulta que
 * voltou a varrer tabela, e o certo é parar e avisar, não insistir. O que
 * faltou fica para a execução seguinte: nada se perde.
 */
export const TETO_LEITURA_EXECUCAO = 30_000;
/** Tokens por comando de escrita: 2 parâmetros cada, e o D1 aceita 100 por comando. */
const TOKENS_POR_COMANDO = 45;

/** A chave do wrangler.toml: só "desligado" desliga. */
export function coletorLigado(env: Pick<Env, 'COLETOR'>): boolean {
  return (env.COLETOR ?? '').trim().toLowerCase() !== 'desligado';
}

export type LinhaFonte = {
  id: string;
  nome: string;
  url_feed: string | null;
  url_site: string;
  idioma: string;
  /** o MEIO: imprensa, press, forum, social... — decide se a fonte pode ancorar o relógio */
  tipo: string;
  nucleo: string | null;
  licenca: 'liberada' | 'resumo' | 'bloqueada';
  colheita: 'feed' | 'sitemap';
  intervalo_min: number;
  robots_permite: number | null;
  robots_atraso: number | null;
  robots_conferido: string | null;
};

export type RelatorioColeta = {
  fontes: number;
  novos: number;
  repetidos: number;
  ignorados: number;
  /** fontes que ficaram para o próximo tick por já haver outra do mesmo host */
  adiados: number;
  /** fontes puladas porque o robots.txt delas não autoriza */
  recusados: number;
  erros: { fonte: string; erro: string }[];
  ms: number;
  /** o que esta execução leu e escreveu no D1 */
  leitura: Leitura;
  /** por que a execução não rodou ou parou antes do fim; null = foi até o fim */
  parou: string | null;
};

/** O que vale para a execução inteira e não deve ser relido a cada item. */
type Corpus = {
  /** total de assuntos; null até o primeiro item novo pedir */
  total: number | null;
  /** tokens que já se sabe serem comuns: frequência só cresce, então não se pergunta de novo */
  comuns: Set<string>;
  /** lança `TetoDeLeitura` se a execução passou do teto. Chamado ENTRE itens, nunca no meio de um. */
  conferirTeto: () => void;
};

/** Fontes ativas cujo intervalo venceu. Bloqueada nunca entra. */
async function fontesVencidas(db: D1Database, limite: number): Promise<LinhaFonte[]> {
  const { results } = await db
    .prepare(
      `SELECT id, nome, url_feed, url_site, idioma, tipo, nucleo, licenca, colheita, intervalo_min,
              robots_permite, robots_atraso, robots_conferido
         FROM fonte
        WHERE ativo = 1
          AND licenca <> 'bloqueada'
          AND url_feed IS NOT NULL
          -- fonte recusada pelo robots não ocupa vaga no tick, mas volta a ser
          -- conferida quando o veredito vence: fonte muda de ideia
          AND (robots_permite IS NULL OR robots_permite = 1
               OR robots_conferido <= datetime('now', '-7 days'))
          AND (ultima_coleta IS NULL
               OR datetime(ultima_coleta, '+' || intervalo_min || ' minutes') <= datetime('now'))
        ORDER BY (ultima_coleta IS NULL) DESC, peso DESC, ultima_coleta ASC
        LIMIT ?1`,
    )
    .bind(limite)
    .all<LinhaFonte>();
  return results ?? [];
}

export async function coletar(env: Env, limite = FONTES_POR_TICK): Promise<RelatorioColeta> {
  const t0 = Date.now();
  const rel: RelatorioColeta = {
    fontes: 0, novos: 0, repetidos: 0, ignorados: 0, adiados: 0, recusados: 0, erros: [], ms: 0,
    leitura: { lidas: 0, escritas: 0, consultas: 0 },
    parou: null,
  };

  /* A conta do dia vem antes de tudo. Sem a tabela dela (migração 011
     pendente) o coletor não roda: sem conta não há teto, e foi sem teto que a
     conta caiu. */
  const tetoDia = tetoDoDia(env);
  let jaLidas: number;
  try {
    jaLidas = (await consumoDoDia(env.DB)).lidas;
  } catch (e) {
    if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
    rel.parou = 'a migracao 011 nao rodou neste banco (falta a tabela consumo_dia): npm run db:migrar';
    rel.ms = Date.now() - t0;
    return rel;
  }
  if (jaLidas >= tetoDia) {
    rel.parou = `teto do dia: o site ja leu ${jaLidas} linhas do D1 hoje (teto ${tetoDia}); volta amanha (UTC)`;
    rel.ms = Date.now() - t0;
    return rel;
  }

  /* O teto é conferido ENTRE um item e outro (`conferirTeto`): parar no meio
     de um item o deixaria gravado sem assunto, e na execução seguinte ele já
     seria "repetido" e ficaria órfão para sempre. O hodômetro leva o dobro
     como último recurso, para o caso de um item só sair do controle. */
  const teto = Math.min(TETO_LEITURA_EXECUCAO, tetoDia - jaLidas);
  const medido = comHodometro(env.DB, { teto: teto * 2 });
  const db = medido.db;
  rel.leitura = medido.leitura;
  const corpus: Corpus = {
    total: null,
    comuns: new Set(),
    conferirTeto: () => {
      if (medido.leitura.lidas >= teto) throw new TetoDeLeitura(medido.leitura.lidas, teto);
    },
  };

  try {
    await colherFontes(db, limite, rel, corpus);
  } catch (e) {
    if (!(e instanceof TetoDeLeitura)) throw e;
    rel.parou = `teto da execucao: ${e.lidas} linhas lidas (teto ${e.teto}); o que faltou fica para a proxima`;
  } finally {
    // direto no banco, fora do hodômetro: a conta tem de fechar mesmo quando o teto estourou
    await registrarConsumo(env.DB, 'coletor', medido.leitura).catch((e) => console.error('[coletor] nao gravou a conta do dia:', e));
  }

  rel.ms = Date.now() - t0;
  return rel;
}

async function colherFontes(db: D1Database, limite: number, rel: RelatorioColeta, corpus: Corpus): Promise<void> {
  const fontes = await fontesVencidas(db, limite);

  /**
   * No máximo uma fonte por host a cada tick.
   *
   * Descoberto medindo: três feeds do Reddit em sequência devolveram 429 no
   * segundo e no terceiro. Espaçar por host é mais honesto que aumentar o
   * intervalo de todas as fontes — o cron volta em 15 min e pega as que
   * ficaram, então nada se perde, e paramos de bater na porta de quem já
   * respondeu agora.
   */
  const hostsDoTick = new Set<string>();

  for (const f of fontes) {
    corpus.conferirTeto();
    let host = '';
    try {
      host = new URL(f.url_feed!).hostname;
    } catch {
      /* URL inválida cai no catch de baixo, com erro registrado */
    }
    if (host && hostsDoTick.has(host)) {
      rel.adiados++;
      continue;
    }
    if (host) hostsDoTick.add(host);

    /**
     * O robots.txt decide, e o veredito vale 7 dias.
     *
     * Reconferir é barato perto do custo de coletar quem pediu para não ser
     * coletado. O resultado fica gravado com o motivo e a data, e aparece em
     * /blueprints: dá para conferir por que cada fonte entra ou não entra.
     */
    const conferido = f.robots_conferido
      ? new Date(f.robots_conferido.replace(' ', 'T') + 'Z').getTime()
      : 0;
    const venceu = Date.now() - conferido > ROBOTS_VALIDADE_MS;

    if (venceu) {
      const rb = await lerRobots(f.url_feed!, UA);
      // `null` (robots ilegível) é tratado como não: sem regra legível não há
      // consentimento a inferir.
      f.robots_permite = rb.permite === true ? 1 : 0;
      f.robots_atraso = rb.atraso;
      await db.prepare(
        `UPDATE fonte SET robots_permite = ?2, robots_atraso = ?3, robots_motivo = ?4,
                robots_conferido = datetime('now') WHERE id = ?1`,
      )
        .bind(f.id, f.robots_permite, rb.atraso, rb.motivo.slice(0, 200))
        .run();
    }

    if (f.robots_permite === 0) {
      rel.recusados++;
      continue;
    }

    /**
     * Crawl-delay entre o robots.txt e o feed.
     *
     * Acabamos de bater no mesmo host para ler o robots; buscar o feed no
     * instante seguinte violaria o intervalo que a fonte pediu. Espera de
     * verdade, com teto para não estourar o orçamento do tick.
     */
    if (venceu && f.robots_atraso) {
      await new Promise((r) => setTimeout(r, Math.min(f.robots_atraso! * 1000, ESPERA_MAX_MS)));
    }

    rel.fontes++;
    try {
      const eSitemap = f.colheita === 'sitemap';
      const resp = await fetch(f.url_feed!, {
        headers: {
          'user-agent': UA,
          accept: eSitemap
            ? 'application/xml, text/xml'
            : 'application/rss+xml, application/atom+xml, application/xml, text/xml',
        },
        signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      let xml = await resp.text();

      /**
       * Índice de sitemaps: desce UM nível, e só um.
       *
       * O endereço que o robots.txt anuncia costuma ser o índice, não a
       * lista. Descer é necessário; descer sem limite é como um coletor
       * vira um rastreador do site inteiro — que é exatamente o que não
       * queremos ser. O robots do filho é conferido de novo porque as
       * regras são por caminho, não por domínio.
       */
      if (eSitemap && ehIndice(xml)) {
        const filho = lerIndiceSitemaps(xml)[0];
        if (!filho) throw new Error('índice de sitemaps sem filhos');

        const permissao = await lerRobots(filho, UA);
        if (permissao.permite !== true) throw new Error(`robots.txt barra ${filho}`);
        if (f.robots_atraso) {
          await new Promise((r) => setTimeout(r, Math.min(f.robots_atraso! * 1000, ESPERA_MAX_MS)));
        }

        const resp2 = await fetch(filho, {
          headers: { 'user-agent': UA, accept: 'application/xml, text/xml' },
          signal: AbortSignal.timeout(TEMPO_LIMITE_MS),
        });
        if (!resp2.ok) throw new Error(`HTTP ${resp2.status} no sitemap ${filho}`);
        xml = await resp2.text();
      }

      const entradas = (eSitemap ? lerSitemapNoticias(xml) : lerFeed(xml)).slice(
        0,
        ENTRADAS_POR_FONTE,
      );
      if (entradas.length === 0) {
        throw new Error(eSitemap ? 'sitemap sem notícia legível' : 'feed sem entradas legíveis');
      }

      /* O feed inteiro contra a base, numa consulta: quase tudo o que um
         feed traz já foi colhido na hora anterior. Antes eram 25 tentativas
         de escrita por fonte para descobrir isso uma a uma. */
      const candidatas: { entrada: (typeof entradas)[number]; canonica: string }[] = [];
      const vistas = new Set<string>();
      for (const e of entradas) {
        const canonica = canonicalizar(e.link, f.url_site);
        if (!canonica) {
          rel.ignorados++;
          continue;
        }
        if (vistas.has(canonica)) {
          rel.repetidos++; // o mesmo endereço duas vezes no mesmo feed
          continue;
        }
        vistas.add(canonica);
        candidatas.push({ entrada: e, canonica });
      }
      const jaColhidas = await urlsJaColhidas(db, candidatas.map((c) => c.canonica));
      for (const c of candidatas) {
        if (jaColhidas.has(c.canonica)) {
          rel.repetidos++;
          continue;
        }
        corpus.conferirTeto();
        const gravou = await gravar(db, f, c.entrada, c.canonica, corpus);
        if (gravou) rel.novos++;
        else rel.repetidos++;
      }

      /**
       * Crawl-delay também vira piso do intervalo entre coletas.
       *
       * O padrão fala em segundos entre requisições e o nosso intervalo é em
       * minutos, então converter para cima é conservador: quem pede 10 s já
       * está folgado com os nossos 60 min, e quem pedir 2 h passa a mandar.
       */
      const pedido = f.robots_atraso ? Math.ceil(f.robots_atraso / 60) : 0;
      const intervalo = Math.max(f.intervalo_min, pedido);

      await db.prepare(
        `UPDATE fonte SET ultima_coleta = datetime('now'), ultimo_erro = NULL,
                intervalo_min = ?2 WHERE id = ?1`,
      )
        .bind(f.id, intervalo)
        .run();
    } catch (erro) {
      // o teto não é erro DESTA fonte: para a execução inteira
      if (erro instanceof TetoDeLeitura) throw erro;
      const msg = erro instanceof Error ? erro.message : String(erro);
      rel.erros.push({ fonte: f.nome, erro: msg });
      // marca a coleta mesmo com erro: senão a fonte quebrada é tentada
      // a cada tick e come o orçamento das que funcionam
      await db.prepare(
        `UPDATE fonte SET ultima_coleta = datetime('now'), ultimo_erro = ?2 WHERE id = ?1`,
      )
        .bind(f.id, msg.slice(0, 500))
        .run();
    }
  }
}

/** Das URLs canônicas de um feed, quais a base já tem. Uma consulta, pelo índice único. */
async function urlsJaColhidas(db: D1Database, canonicas: string[]): Promise<Set<string>> {
  if (canonicas.length === 0) return new Set();
  const lugares = canonicas.map((_, i) => `?${i + 1}`).join(',');
  const { results } = await db
    .prepare(`SELECT url_canonica FROM item WHERE url_canonica IN (${lugares})`)
    .bind(...canonicas)
    .all<{ url_canonica: string }>();
  return new Set((results ?? []).map((r) => r.url_canonica));
}

/**
 * Grava um item novo. Devolve false se já existia.
 *
 * Na coleta ainda não se sabe o núcleo real nem o título em português —
 * isso é trabalho do pipeline. O que se grava aqui é o palpite da fonte e o
 * texto original, com status 'coletado' dizendo exatamente isso.
 *
 * v2: grava DEZ colunas. Não há mais `modo`, `status` nem `nucleo` no item —
 * eram estado do pipeline de IA sobre o registro, e o pipeline não existe.
 * Item é o que foi colhido; peça é outra coisa, mora em conteudo/**.
 */
async function gravar(
  db: D1Database,
  f: LinhaFonte,
  e: { titulo: string; link: string; publicado: string | null; resumo: string | null },
  canonica: string,
  corpus: Corpus,
): Promise<boolean> {
  const publicado = e.publicado ?? new Date().toISOString();
  const id = `i-${await digest(canonica)}`;

  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO item
         (id, fonte_id, titulo, url, url_canonica, idioma, resumo, publicado_fonte)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(id, f.id, e.titulo, e.link, canonica, f.idioma, e.resumo, publicado)
    .run();

  const inseriu = (r.meta?.changes ?? 0) > 0;
  if (inseriu) await ligarAssunto(db, id, e.titulo, publicado, f, corpus);
  return inseriu;
}

/**
 * Liga o item a um assunto — e é aqui que o atraso começa a ser medido.
 *
 * Fonte brasileira não vira pauta: ela marca `primeira_mencao_br`. Um
 * assunto que fica com atraso NULL por meses não é falha do coletor, é o
 * achado: é o que nunca chegou ao Brasil.
 */
async function ligarAssunto(
  db: D1Database,
  itemId: string,
  titulo: string,
  publicado: string,
  f: LinhaFonte,
  corpus: Corpus,
): Promise<void> {
  const tokens = tokensDe(titulo);
  if (tokens.length === 0) return;

  /* 1 · quão raro é cada token DESTE título, medido na base inteira.
     A raridade é do corpus, não de uma lista: é ela que faz "siemens" pesar
     e "automation" não, e que se reajusta sozinha conforme a pauta muda.

     O total de assuntos vem do instantâneo (um COUNT por dia) e anda na
     memória durante a execução. Ele só serve para fixar o teto do que é raro
     (0,5% do corpus): errar por algumas dezenas em oito mil não muda o teto.

     A contagem de cada token PARA em teto + 1: passou disso é comum, e o
     quanto passou não importa para ninguém. Os tokens raros, que são os que
     pontuam, continuam com a contagem exata. */
  const nomes = nomesDe(tokens);
  corpus.total ??= (
    await comInstantaneo(
      { DB: db },
      'total-assuntos',
      VALIDADE.totalAssuntos,
      async (d) => (await d.prepare(`SELECT COUNT(*) n FROM assunto`).first<{ n: number }>())?.n ?? 0,
      { semConta: true },
    )
  ).valor;
  const total = corpus.total;
  const corte = tetoComum(total) + 1;
  // um lote, uma ida ao banco (o D1 não aceita UNION de mais de cinco consultas),
  // e só dos tokens que esta execução ainda não viu passar do teto
  const aContar = nomes.filter((nome) => !corpus.comuns.has(nome));
  const contagens = aContar.length
    ? await db.batch<{ n: number }>(
        aContar.map((nome) => db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM assunto_token WHERE token = ?1 LIMIT ?2)`).bind(nome, corte)),
      )
    : [];
  const df = new Map<string, number>();
  for (const nome of nomes) if (corpus.comuns.has(nome)) df.set(nome, corte);
  aContar.forEach((nome, i) => {
    const n = contagens[i]?.results?.[0]?.n ?? 0;
    if (n > 0) df.set(nome, n);
    if (n >= corte) corpus.comuns.add(nome);
  });

  const tokensRaros = raros(tokens, df, total);

  /* 2 · que assuntos RECENTES compartilham algum token raro com este título.
     A janela de 30 dias é a mesma de antes: assunto que volta meio ano depois
     é assunto novo, não repercussão. */
  let escolhido: Candidato | null = null;
  if (tokensRaros.length > 0) {
    const nomesRaros = nomesDe(tokensRaros);
    const lugaresRaros = nomesRaros.map((_, i) => `?${i + 1}`).join(',');
    const { results: linhasCand } = await db
      .prepare(
        `SELECT t.assunto_id, t.token, t.forte
           FROM assunto_token t JOIN assunto a ON a.id = t.assunto_id
          WHERE t.token IN (${lugaresRaros}) AND a.criado_em >= datetime('now','-30 days')`,
      )
      .bind(...nomesRaros)
      .all<{ assunto_id: string; token: string; forte: number }>();

    /* O token é forte se QUALQUER um dos dois lados o viu como nome: o título
       que chega agora, ou o assunto que já existia. Um veículo escreve
       "Siemens" e o outro escreve "siemens" no meio de um título em caixa — a
       identidade é do token, não da grafia de quem digitou. */
    const forteAqui = new Map(tokens.map((t) => [t.token, t.forte]));
    const porAssunto = new Map<string, Token[]>();
    for (const r of linhasCand ?? []) {
      const tok: Token = { token: r.token, forte: r.forte === 1 || forteAqui.get(r.token) === true };
      const lista = porAssunto.get(r.assunto_id);
      if (lista) lista.push(tok);
      else porAssunto.set(r.assunto_id, [tok]);
    }
    escolhido = melhorCandidato(
      [...porAssunto].map(([assuntoId, tokensEmComum]) => ({ assuntoId, tokensEmComum })),
      df,
    );
  }

  const ehBR = f.idioma === 'pt';
  /* Fórum e rede social entram no assunto mas não marcam a fronteira: ver
     podeAncorarOriginal(), em assunto.ts. */
  const ancora = podeAncorarOriginal(f.tipo);

  /* 3a · assunto novo. As três escritas vão num lote só, que o D1 trata como
     transação: item nunca fica apontando para assunto que não foi gravado. */
  if (!escolhido) {
    const id = `a-${await digest(itemId)}`;
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO assunto
             (id, rotulo, chave, nucleo, publicado_original, fonte_original,
              primeira_mencao_br, fonte_br, qtd_itens)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)`,
        )
        .bind(
          id,
          titulo.slice(0, 300),
          nomes.join('-').slice(0, 200),
          f.nucleo ?? 'industria',
          !ehBR && ancora ? publicado : null,
          !ehBR && ancora ? f.id : null,
          ehBR ? publicado : null,
          ehBR ? f.id : null,
        ),
      db.prepare(`UPDATE item SET assunto_id = ?1 WHERE id = ?2`).bind(id, itemId),
      ...comandosDeTokens(db, id, tokens),
    ]);
    corpus.total = total + 1;
    return;
  }

  /* 3b · entra num assunto que já existe */
  const alvo = escolhido.assuntoId;
  const existente = await db
    .prepare(`SELECT publicado_original, primeira_mencao_br FROM assunto WHERE id = ?1`)
    .bind(alvo)
    .first<{ publicado_original: string | null; primeira_mencao_br: string | null }>();
  if (!existente) return;

  const comandos = [
    db.prepare(`UPDATE item SET assunto_id = ?1 WHERE id = ?2`).bind(alvo, itemId),
    db.prepare(`UPDATE assunto SET qtd_itens = qtd_itens + 1 WHERE id = ?1`).bind(alvo),
    /* O assunto herda só os tokens RAROS de quem entra. Herdar todos faria o
       assunto virar ímã: quanto mais itens, mais vocabulário comum, e mais
       coisa não relacionada passaria a casar com ele. */
    ...comandosDeTokens(db, alvo, tokensRaros),
  ];

  // primeira menção lá fora, se esta for anterior à que estava registrada
  if (!ehBR && ancora && (!existente.publicado_original || publicado < existente.publicado_original)) {
    comandos.push(db.prepare(`UPDATE assunto SET publicado_original = ?2, fonte_original = ?3 WHERE id = ?1`).bind(alvo, publicado, f.id));
  }

  // primeira menção brasileira — só a PRIMEIRA conta
  if (ehBR && !existente.primeira_mencao_br) {
    comandos.push(
      db
        .prepare(
          `UPDATE assunto
              SET primeira_mencao_br = ?2,
                  fonte_br = ?3,
                  atraso_br_dias = CAST(julianday(?2) - julianday(publicado_original) AS INTEGER),
                  atraso_apurado_em = datetime('now')
            WHERE id = ?1 AND publicado_original IS NOT NULL`,
        )
        .bind(alvo, publicado, f.id),
    );
  }
  await db.batch(comandos);
}

/**
 * O índice invertido: é ele que faz o próximo item achar este assunto.
 * Devolve os comandos (para entrarem no lote de quem chama), em pedaços que
 * cabem no limite de parâmetros do D1: título comprido passava de 100.
 */
function comandosDeTokens(db: D1Database, assuntoId: string, tokens: readonly Token[]): D1PreparedStatement[] {
  const comandos: D1PreparedStatement[] = [];
  for (let i = 0; i < tokens.length; i += TOKENS_POR_COMANDO) {
    const pedaco = tokens.slice(i, i + TOKENS_POR_COMANDO);
    const valores = pedaco.map((_, k) => `(?${k * 2 + 1}, ?${k * 2 + 2}, ?${pedaco.length * 2 + 1})`).join(',');
    const ligacoes: unknown[] = [];
    for (const t of pedaco) ligacoes.push(t.token, t.forte ? 1 : 0);
    ligacoes.push(assuntoId);
    comandos.push(db.prepare(`INSERT OR IGNORE INTO assunto_token (token, forte, assunto_id) VALUES ${valores}`).bind(...ligacoes));
  }
  return comandos;
}

/** id estável e curto a partir da URL canônica — mesma URL, mesmo id, sempre. */
async function digest(texto: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(texto));
  return [...new Uint8Array(buf)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
