/**
 * Acesso ao D1. Consulta fica aqui; rota não escreve SQL.
 *
 * v2: o banco guarda o que a máquina colhe (a base do relógio) e o que vem
 * de fora (evento, e-mail). Conteúdo não passa por aqui — mora em
 * src/conteudo, compilado de arquivo.
 *
 * 03/12/2026 — DUAS CAMADAS, por causa do incidente de 26/11 (o banco leu 13
 * milhões de linhas num dia; ver docs/OTIMIZAR-D1.md):
 *
 *   · `calcularAlgo(db, ...)` é a consulta crua. Toda consulta que filtra por
 *     data recebe o limite pronto, em ISO, calculado aqui no código: embrulhar
 *     a COLUNA em `datetime()` tira o índice do caminho e vira varredura.
 *   · `algo(env, ...)` é o que a página chama: lê o instantâneo (uma linha) e
 *     só recalcula quando o prazo de `VALIDADE` vence (src/instantaneo.ts).
 *
 * Página nenhuma chama `calcular*` direto. O custo de cada consulta, em linhas
 * lidas com 10 mil itens na base, é conferido em scripts/testar-banco.ts.
 */
import { VALIDADE, type Tema } from './config.ts';
import { comInstantaneo, type Banco } from './instantaneo.ts';

export type { Banco };

/** O limite de data como o coletor grava: ISO em UTC, com "T" e "Z". */
const isoHa = (agora: number, ms: number): string => new Date(agora - ms).toISOString();
const HORA = 3_600_000;
const DIA = 86_400_000;

/* ========================================================================= */
/* O relógio — a pergunta-assinatura, medida                                  */
/* ========================================================================= */

export type Relogio = {
  /** assuntos acompanhados no total */
  acompanhados: number;
  /** assuntos com atraso apurado */
  medidos: number;
  mediana_dias: number | null;
  /** publicados lá fora há mais de 90 dias e nunca mencionados aqui */
  sem_mencao: number;
  /** itens colhidos no total */
  itens: number;
  /** fontes ativas */
  fontes: number;
};

/**
 * Lê tabela inteira por definição (são totais), então fica guardado por meio
 * dia: /blueprints mostra "medido em" ao lado. O que NÃO varre mais: os
 * assuntos sem menção, que agora andam só pelo índice de `publicado_original`.
 */
export async function calcularRelogio(db: D1Database, agora = Date.now()): Promise<Relogio> {
  const l = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM assunto)                                        AS acompanhados,
         (SELECT COUNT(*) FROM assunto WHERE atraso_br_dias IS NOT NULL)      AS medidos,
         (SELECT atraso_br_dias FROM assunto WHERE atraso_br_dias IS NOT NULL
             ORDER BY atraso_br_dias
             LIMIT 1 OFFSET (SELECT COUNT(*)/2 FROM assunto WHERE atraso_br_dias IS NOT NULL)) AS mediana_dias,
         (SELECT COUNT(*) FROM assunto WHERE publicado_original < ?1
             AND primeira_mencao_br IS NULL)                                   AS sem_mencao,
         (SELECT COUNT(*) FROM item)                                           AS itens,
         (SELECT COUNT(*) FROM fonte WHERE ativo = 1)                          AS fontes`,
    )
    .bind(isoHa(agora, 90 * DIA))
    .first<Relogio>();

  return {
    acompanhados: l?.acompanhados ?? 0,
    medidos: l?.medidos ?? 0,
    mediana_dias: l?.mediana_dias ?? null,
    sem_mencao: l?.sem_mencao ?? 0,
    itens: l?.itens ?? 0,
    fontes: l?.fontes ?? 0,
  };
}

/** Para o /saude e para o critério P13: o coletor não pode perder dia. */
export async function saudeColeta(db: D1Database): Promise<{ ultima: string | null; horas: number | null }> {
  const l = await db
    .prepare(`SELECT MAX(coletado_em) ultima FROM item`)
    .first<{ ultima: string | null }>();
  const ultima = l?.ultima ?? null;
  const horas = ultima ? Math.round((Date.now() - Date.parse(ultima.replace(' ', 'T') + 'Z')) / 3600000) : null;
  return { ultima, horas };
}

/* ========================================================================= */
/* Agenda                                                                     */
/* ========================================================================= */

export type Evento = {
  id: string;
  slug: string | null;
  /** o tema; chama-se `nucleo` no banco por herança da v1 */
  nucleo: Tema;
  nome: string;
  descricao: string | null;
  inicio: string;
  fim: string | null;
  cidade: string | null;
  uf: string | null;
  pais: string;
  formato: 'presencial' | 'online' | 'hibrido';
  organizador: string | null;
  url: string | null;
  preco: string | null;
  destaque: number;
};

export type FiltroAgenda = {
  tema?: Tema;
  formato?: 'presencial' | 'online' | 'hibrido';
  onde?: 'br' | 'fora';
};

/** Quantos eventos à frente o instantâneo guarda. A agenda tem dezenas. */
const TETO_AGENDA = 500;

/** Todos os eventos publicados que ainda não terminaram, em ordem de data. */
export async function calcularAgenda(db: D1Database): Promise<Evento[]> {
  const { results } = await db
    .prepare(
      `SELECT id, slug, nucleo, nome, descricao, inicio, fim, cidade, uf, pais,
              formato, organizador, url, preco, destaque
         FROM evento
        WHERE status = 'publicado' AND COALESCE(fim, inicio) >= date('now')
        ORDER BY inicio ASC
        LIMIT ?1`,
    )
    .bind(TETO_AGENDA)
    .all<Evento>();
  return results ?? [];
}

/** A agenda inteira, do instantâneo, sem o que terminou desde que ele foi tirado. */
async function agendaInteira(env: Banco, agora = Date.now()): Promise<Evento[]> {
  const { valor } = await comInstantaneo(env, 'agenda', VALIDADE.agenda, calcularAgenda, { agora });
  const hoje = new Date(agora).toISOString().slice(0, 10);
  return valor.filter((e) => (e.fim ?? e.inicio).slice(0, 10) >= hoje);
}

/**
 * Eventos que ainda não terminaram.
 *
 * Compara com `fim` quando existe: feira de quatro dias no terceiro dia
 * ainda é evento que acontece. O filtro é aplicado aqui, sobre a agenda
 * guardada: a capa, a agenda, cada combinação de filtro e o sitemap leem a
 * mesma linha do banco, e o valor da querystring nunca chega perto de SQL.
 */
export async function listarAgenda(env: Banco, f: FiltroAgenda = {}, limite = 60): Promise<Evento[]> {
  const eventos = await agendaInteira(env);
  return eventos
    .filter((e) => !f.tema || e.nucleo === f.tema)
    .filter((e) => !f.formato || e.formato === f.formato)
    .filter((e) => !f.onde || (f.onde === 'br' ? e.pais === 'BR' : e.pais !== 'BR'))
    .slice(0, limite);
}

export async function obterEvento(db: D1Database, slug: string): Promise<Evento | null> {
  return await db
    .prepare(
      `SELECT id, slug, nucleo, nome, descricao, inicio, fim, cidade, uf, pais,
              formato, organizador, url, preco, destaque
         FROM evento WHERE slug = ?1 AND status = 'publicado'`,
    )
    .bind(slug)
    .first<Evento>();
}

export async function contarAgenda(env: Banco): Promise<{ total: number; brasil: number }> {
  const eventos = await agendaInteira(env);
  return { total: eventos.length, brasil: eventos.filter((e) => e.pais === 'BR').length };
}

/* ========================================================================= */
/* Glossário, inventário de fontes, correções e lista                         */
/* ========================================================================= */

export type TermoPublico = {
  termo_origem: string;
  idioma: string;
  termo_pt: string;
  nota: string | null;
  manter_original: number;
  nucleo: string | null;
};

export async function calcularGlossario(db: D1Database): Promise<TermoPublico[]> {
  const { results } = await db
    .prepare(
      `SELECT termo_origem, idioma, termo_pt, nota, manter_original, nucleo
         FROM glossario WHERE travado = 1
        ORDER BY manter_original, LOWER(termo_origem)`,
    )
    .all<TermoPublico>();
  return results ?? [];
}

export async function listarGlossario(env: Banco): Promise<TermoPublico[]> {
  return (await comInstantaneo(env, 'glossario', VALIDADE.glossario, calcularGlossario)).valor;
}

export type FonteInventario = {
  nome: string;
  veiculo: string | null;
  url_site: string;
  tipo: string;
  idioma: string;
  pais: string;
  nucleo: string | null;
  licenca: 'liberada' | 'resumo' | 'bloqueada';
  licenca_evidencia: string | null;
  marca_relogio: number;
  ativo: number;
  robots_permite: number | null;
  robots_atraso: number | null;
  robots_motivo: string | null;
  robots_conferido: string | null;
  pessoa: string | null;
  pessoa_papel: string | null;
  itens: number;
};

/**
 * O inventário público de fontes — com quantos itens cada uma trouxe.
 *
 * É o card mais valioso do Blueprints: de onde vem o que lemos, o que cada
 * fonte autoriza, e se o robots.txt dela permite. É a diferença entre
 * "lemos com autorização" e "confie em nós".
 *
 * ⚠️ Esta era a consulta de 406 mil linhas: uma subconsulta por fonte, cada
 * uma varrendo `item` inteira (41 fontes × 9.912 itens). Agora é UMA passada
 * pelo índice `idx_item_fonte`, agrupada, e o resultado fica guardado.
 */
export async function calcularInventario(db: D1Database): Promise<FonteInventario[]> {
  const { results } = await db
    .prepare(
      `SELECT f.nome, f.veiculo, f.url_site, f.tipo, f.idioma, f.pais, f.nucleo, f.licenca,
              f.licenca_evidencia, f.marca_relogio, f.ativo,
              f.robots_permite, f.robots_atraso, f.robots_motivo, f.robots_conferido,
              f.pessoa, f.pessoa_papel,
              COALESCE(c.itens, 0) AS itens
         FROM fonte f
         LEFT JOIN (SELECT fonte_id, COUNT(*) AS itens FROM item GROUP BY fonte_id) c ON c.fonte_id = f.id
        ORDER BY f.ativo DESC, (f.pessoa IS NULL), f.pais = 'BR' DESC, f.nome`,
    )
    .all<FonteInventario>();
  return results ?? [];
}

export type Transparencia = { fontes: FonteInventario[]; relogio: Relogio; medidoEm: number };

/**
 * O inventário e o relógio de /blueprints, juntos e guardados por meio dia:
 * são as duas leituras de tabela inteira que sobraram, e número de
 * transparência não precisa ser do minuto. `medidoEm` vai para a página.
 */
export async function transparencia(env: Banco): Promise<Transparencia> {
  const g = await comInstantaneo(env, 'transparencia', VALIDADE.transparencia, async (db) => ({
    fontes: await calcularInventario(db),
    relogio: await calcularRelogio(db),
  }));
  return { ...g.valor, medidoEm: g.geradoEm };
}

export type Correcao = { texto: string; data: string; peca: string | null };

export async function calcularCorrecoes(db: D1Database): Promise<Correcao[]> {
  const { results } = await db
    .prepare(`SELECT texto, data, peca FROM correcao ORDER BY data DESC LIMIT 100`)
    .all<Correcao>();
  return results ?? [];
}

export async function listarCorrecoes(env: Banco): Promise<Correcao[]> {
  return (await comInstantaneo(env, 'correcoes', VALIDADE.correcoes, calcularCorrecoes)).valor;
}

export type NovaAssinatura = {
  email: string;
  /** de onde veio: 'capa', 'peca' */
  origem: string;
  /** o que a pessoa faz (config.ts → ATUACOES), quando disse */
  atuacao?: string | null;
  empresa?: string | null;
};

/** Guarda o e-mail. Devolve false se já estava lá — sem dizer isso a quem enviou. */
export async function assinar(db: D1Database, a: NovaAssinatura): Promise<boolean> {
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO assinante (email, origem, atuacao, empresa, criado_em)
       VALUES (?1, ?2, ?3, ?4, datetime('now'))`,
    )
    .bind(a.email.toLowerCase(), a.origem, a.atuacao ?? null, a.empresa ?? null)
    .run();
  return (r.meta?.changes ?? 0) > 0;
}

/* ========================================================================= */
/* Contato — quem quer escrever, quem quer apoiar                             */
/* ========================================================================= */

export type NovoContato = {
  tipo: 'autor' | 'parceiro';
  nome: string;
  email: string;
  empresa?: string | null;
  mensagem?: string | null;
};

/** Caixa de entrada. Nunca responde sozinha: alguém lê e escreve de volta. */
export async function registrarContato(db: D1Database, c: NovoContato): Promise<void> {
  await db
    .prepare(
      `INSERT INTO contato (id, tipo, nome, email, empresa, mensagem, criado_em)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, datetime('now'))`,
    )
    .bind(crypto.randomUUID(), c.tipo, c.nome, c.email.toLowerCase(), c.empresa ?? null, c.mensagem ?? null)
    .run();
}

/* ------------------------------------------------------------ submissão de artigo */

export type NovaSubmissao = {
  protocolo: string;
  pauta: string | null;
  titulo: string;
  autorNome: string;
  autorEmail: string;
  autor: Record<string, unknown>;
  meta: Record<string, unknown>;
  markdown: string;
  arquivos: { nome: string; tipo: 'image/jpeg' | 'image/png'; dados: ArrayBuffer }[];
};

/**
 * O envio do editor de /escrever. Texto e imagens entram num lote só: ou
 * chega tudo, ou não chega nada — artigo sem as imagens que ele cita é pior
 * que envio recusado, porque parece completo.
 *
 * É caixa de entrada: nada daqui vai para o ar. `npm run submissoes` baixa,
 * escreve o arquivo no git, e alguém lê antes de publicar.
 */
export async function registrarSubmissao(db: D1Database, s: NovaSubmissao): Promise<void> {
  const id = crypto.randomUUID();
  const lote = [
    db
      .prepare(
        `INSERT INTO submissao (id, protocolo, pauta, titulo, autor_nome, autor_email, autor_json, meta_json, markdown, criado_em)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, datetime('now'))`,
      )
      .bind(id, s.protocolo, s.pauta, s.titulo, s.autorNome, s.autorEmail.toLowerCase(), JSON.stringify(s.autor), JSON.stringify(s.meta), s.markdown),
    ...s.arquivos.map((a) =>
      db
        .prepare(`INSERT INTO submissao_arquivo (submissao_id, nome, tipo, bytes, dados) VALUES (?1, ?2, ?3, ?4, ?5)`)
        .bind(id, a.nome, a.tipo, a.dados.byteLength, a.dados),
    ),
  ];
  await db.batch(lote);
}

/* ------------------------------------------------------------ a capa que muda sozinha */


export type ManchetaLaFora = { titulo: string; url: string; fonte: string; idioma: string; publicado: string };

/** O que entra em "Lá fora" e na pauta: fonte ativa, do SETOR, imprensa (fórum e rede social não são manchete). */
const FONTE_DO_SETOR = `ativo = 1 AND papel = 'setor' AND tipo NOT IN ('forum', 'social')`;

/**
 * "Lá fora, hoje" — as manchetes do setor que o coletor trouxe nas últimas
 * horas, como estão na fonte. Pedido do sócio (05/10: "a cara do site
 * mudando todo dia") e decisão do Pedro (11/10).
 *
 * É DADO, não texto nosso: título original, fonte e link para ela, com o
 * rótulo de que ninguém leu ainda. Não fere o "sem IA": nada aqui é
 * redigido — é listado.
 *
 * Só fonte estrangeira (é "lá fora"), só do SETOR (a coluna `papel`), só
 * imprensa, um por assunto. Se as últimas 24 h trouxeram pouco (fim de
 * semana), a janela abre para 72 h — e a capa diz qual janela está mostrando.
 *
 * ⚠️ Uma consulta só, de 72 h, que anda pelo índice de `publicado_fonte` do
 * mais novo para o mais velho e para no limite. Antes eram duas, com a coluna
 * embrulhada em `datetime()`: sem item recente (coletor parado) cada uma
 * varria a tabela inteira, e foi assim que a pausa de 26/11 ENCARECEU a capa.
 * Agora janela vazia custa zero linha.
 */
export async function calcularLaFora(db: D1Database, n = 10, agora = Date.now()): Promise<{ horas: number; itens: ManchetaLaFora[] }> {
  const { results } = await db
    .prepare(
      `SELECT i.titulo, i.url, (SELECT nome FROM fonte WHERE id = i.fonte_id) AS fonte, i.idioma, i.publicado_fonte AS publicado
         FROM item i
        WHERE i.publicado_fonte >= ?1
          -- o "+" na frente é de propósito: sem ele o SQLite prefere entrar pelo índice
          -- de fonte e ler TODOS os itens de cada fonte do setor (6 mil linhas, medido);
          -- com ele, entra pelo índice de data e para no limite
          AND +i.fonte_id IN (SELECT id FROM fonte WHERE ${FONTE_DO_SETOR} AND pais <> 'BR')
          AND i.publicado_fonte = (SELECT MIN(x.publicado_fonte) FROM item x WHERE x.assunto_id = i.assunto_id)
        ORDER BY i.publicado_fonte DESC
        LIMIT ?2`,
    )
    .bind(isoHa(agora, 72 * HORA), n)
    .all<ManchetaLaFora>();
  const itens = results ?? [];
  const limite24 = isoHa(agora, 24 * HORA);
  const doDia = itens.filter((i) => i.publicado >= limite24);
  return doDia.length >= 3 ? { horas: 24, itens: doDia } : { horas: 72, itens };
}

/**
 * O relógio vivo da capa: quantos assuntos do SETOR saíram lá fora nos
 * últimos 7 dias e ainda não tiveram nenhuma menção em fonte brasileira.
 *
 * ⚠️ Só o setor, de propósito — o mesmo critério do balanço da semana desde
 * 24/09 (migração 008). Contar a tecnologia geral faria o número dizer que o
 * Brasil "não repercutiu" lançamento de celular, que obviamente não chega à
 * imprensa industrial daqui.
 *
 * Anda só pelo índice `idx_assunto_publicado` (migração 011), que traz as
 * três colunas que a conta usa: lê os assuntos da semana e mais nada.
 */
export async function calcularNaoChegaram(db: D1Database, agora = Date.now()): Promise<{ assuntos: number; semMencao: number }> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS assuntos, SUM(CASE WHEN a.primeira_mencao_br IS NULL THEN 1 ELSE 0 END) AS semMencao
         FROM assunto a
        WHERE a.publicado_original >= ?1
          AND a.fonte_original IN (SELECT id FROM fonte WHERE papel = 'setor' AND tipo NOT IN ('forum', 'social') AND pais <> 'BR')`,
    )
    .bind(isoHa(agora, 7 * DIA))
    .first<{ assuntos: number; semMencao: number | null }>();
  return { assuntos: r?.assuntos ?? 0, semMencao: r?.semMencao ?? 0 };
}

export type Vitrine = { fora: { horas: number; itens: ManchetaLaFora[] }; relogio: { assuntos: number; semMencao: number } };

/**
 * O que a capa mostra do banco além da agenda: as manchetes de fora e o
 * número da semana. Um instantâneo só, renovado no ritmo do coletor.
 */
export async function vitrine(env: Banco): Promise<Vitrine> {
  const g = await comInstantaneo(env, 'vitrine', VALIDADE.vitrine, async (db) => ({
    fora: await calcularLaFora(db, 10),
    relogio: await calcularNaoChegaram(db),
  }));
  return g.valor;
}

/**
 * A pauta do dia, pública em /pauta.json (14/10/2026).
 *
 * É a mesma lista da pauta de sábado (`scripts/pauta.ts`), servida pelo
 * próprio site para que a rotina que escreve as notícias não precise de
 * credencial nenhuma da Cloudflare: o que ela lê aqui é o que a capa já mostra
 * em "Lá fora". Um item por assunto — o mais antigo da janela, que é quem
 * publicou primeiro — e, em `urls`, todos os endereços daquele assunto, para
 * quem consome descartar o que já virou notícia por qualquer uma das fontes.
 */
export type CandidatoPauta = {
  assunto_id: string | null;
  titulo: string;
  url: string;
  fonte: string;
  pais: string;
  idioma: string;
  publicado: string;
  fontes: number;
  br: number;
  atraso: number | null;
  urls: string;
};

/** As janelas que /pauta.json aceita. Cada uma é um instantâneo: lista fechada, custo fechado. */
export const JANELAS_PAUTA = [1, 3, 7, 14] as const;

/** A menor janela aceita que cobre o pedido: `?dias=5` vira 7. */
export function janelaDaPauta(pedido: number): number {
  const dias = Number.isFinite(pedido) && pedido >= 1 ? pedido : 7;
  return JANELAS_PAUTA.find((j) => j >= dias) ?? 14;
}

const TETO_PAUTA = 200;
/** O D1 aceita 100 parâmetros por comando. */
const IDS_POR_COMANDO = 90;

/**
 * ⚠️ Era uma consulta com três subconsultas encadeadas que lia a janela várias
 * vezes (24.547 linhas em produção). Agora são três leituras curtas, e a
 * conta (primeiro de cada assunto, fontes distintas, menções brasileiras) é
 * feita aqui: a janela pelo índice de data, depois só os itens e os assuntos
 * dos 200 que saem.
 */
export async function calcularPauta(db: D1Database, dias = 7, agora = Date.now()): Promise<CandidatoPauta[]> {
  const { results: linhasFonte } = await db
    .prepare(`SELECT id, nome, pais, (${FONTE_DO_SETOR}) AS serve FROM fonte`)
    .all<{ id: string; nome: string; pais: string; serve: number }>();
  const fontes = new Map((linhasFonte ?? []).map((f) => [f.id, f]));

  const { results: janela } = await db
    .prepare(
      `SELECT assunto_id, titulo, url, idioma, publicado_fonte AS publicado, fonte_id
         FROM item
        WHERE publicado_fonte >= ?1 AND assunto_id IS NOT NULL
        ORDER BY publicado_fonte ASC`,
    )
    .bind(isoHa(agora, dias * DIA))
    .all<{ assunto_id: string; titulo: string; url: string; idioma: string; publicado: string; fonte_id: string }>();

  /* O primeiro de cada assunto DENTRO da janela (a lista vem do mais antigo
     para o mais novo, então o primeiro que aparece é ele). */
  const primeiros = new Map<string, { assunto_id: string; titulo: string; url: string; idioma: string; publicado: string; fonte_id: string }>();
  for (const i of janela ?? []) {
    if (fontes.get(i.fonte_id)?.serve !== 1) continue;
    if (!primeiros.has(i.assunto_id)) primeiros.set(i.assunto_id, i);
  }
  const escolhidos = [...primeiros.values()].sort((a, b) => (a.publicado < b.publicado ? 1 : a.publicado > b.publicado ? -1 : 0)).slice(0, TETO_PAUTA);
  if (escolhidos.length === 0) return [];

  /* Tudo o que a base tem de cada assunto escolhido, de qualquer fonte e de
     qualquer data: é o que diz quantas fontes deram e se o Brasil já deu. */
  const ids = escolhidos.map((e) => e.assunto_id);
  const doAssunto = new Map<string, { fontes: Set<string>; br: number; urls: string[] }>();
  const atrasos = new Map<string, number | null>();
  for (let i = 0; i < ids.length; i += IDS_POR_COMANDO) {
    const pedaco = ids.slice(i, i + IDS_POR_COMANDO);
    const lugares = pedaco.map((_, k) => `?${k + 1}`).join(',');
    const [itens, assuntos] = await db.batch<{ assunto_id?: string; fonte_id?: string; url?: string; id?: string; atraso_br_dias?: number | null }>([
      db.prepare(`SELECT assunto_id, fonte_id, url FROM item WHERE assunto_id IN (${lugares}) ORDER BY publicado_fonte ASC`).bind(...pedaco),
      db.prepare(`SELECT id, atraso_br_dias FROM assunto WHERE id IN (${lugares})`).bind(...pedaco),
    ]);
    for (const l of itens?.results ?? []) {
      const a = doAssunto.get(l.assunto_id!) ?? { fontes: new Set<string>(), br: 0, urls: [] };
      a.fontes.add(l.fonte_id!);
      if (fontes.get(l.fonte_id!)?.pais === 'BR') a.br++;
      a.urls.push(l.url!);
      doAssunto.set(l.assunto_id!, a);
    }
    for (const l of assuntos?.results ?? []) atrasos.set(l.id!, l.atraso_br_dias ?? null);
  }

  return escolhidos.map((e) => {
    const f = fontes.get(e.fonte_id)!;
    const a = doAssunto.get(e.assunto_id);
    return {
      assunto_id: e.assunto_id,
      titulo: e.titulo,
      url: e.url,
      fonte: f.nome,
      pais: f.pais,
      idioma: e.idioma,
      publicado: e.publicado,
      fontes: a?.fontes.size ?? 1,
      br: a?.br ?? 0,
      atraso: atrasos.get(e.assunto_id) ?? null,
      urls: a?.urls.join(' ') ?? e.url,
    };
  });
}

/** A pauta guardada: `gerado` é quando a lista foi tirada do banco, não quando foi pedida. */
export async function pautaDoDia(env: Banco, pedido = 7): Promise<{ gerado: string; dias: number; itens: CandidatoPauta[] }> {
  const dias = janelaDaPauta(pedido);
  const g = await comInstantaneo(env, `pauta:${dias}`, VALIDADE.pauta, (db) => calcularPauta(db, dias));
  return { gerado: new Date(g.geradoEm).toISOString(), dias, itens: g.valor };
}
