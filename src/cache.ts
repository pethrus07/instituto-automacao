/**
 * O cache da borda: a página pronta fica guardada pelo prazo que ela mesma
 * declara, e continua servindo quando o prazo vence ou quando o banco cai.
 *
 * Resposta de Worker não é guardada pela Cloudflare sozinha; é este arquivo
 * que guarda, pela Cache API. Morava dentro de src/index.tsx e fazia uma coisa
 * só (HIT ou refaz). Em 03/12/2026 ganhou arquivo próprio e três coisas que
 * faltavam, as três apontadas na revisão do incidente de 26/11:
 *
 *   1. PARÂMETRO INVENTADO NÃO FURA O CACHE. Antes, qualquer `?x=1` pulava o
 *      cache e ia ao banco. Agora a chave leva só os parâmetros que a página
 *      de fato lê, já validados (`chaveDoCache`); o resto é ignorado.
 *   2. NÃO É SÓ HTML. `/pauta.json`, os feeds, os sitemaps e o robots também
 *      declaram prazo e também são guardados.
 *   3. VENCIDO AINDA SERVE. Por uma hora depois do prazo
 *      (`stale-while-revalidate`) o leitor recebe a página guardada na hora e
 *      ela é refeita por trás. Se refazer falha (erro 5xx, ou a página saiu
 *      sem os blocos do banco), a guardada segue servindo por até sete dias
 *      (`stale-if-error`). A capa não cai porque o D1 caiu.
 *
 * As duas janelas de vencido valem só AQUI, na borda, e por isso saem no
 * cabeçalho `CDN-Cache-Control` (RFC 9213), não no `Cache-Control`: este
 * também é lido pelo navegador, que passaria a mostrar capa velha do cache
 * dele. O `Cache-Control` das páginas continua `max-age=0, s-maxage=N`.
 *
 * A lógica (`responderComCache`) não conhece Worker nem Hono: recebe a guarda
 * e duas funções. É assim que scripts/testar-cache.ts a exercita sem borda,
 * porque no servidor local o cache fica desligado (ver `cacheDaBorda`).
 */
import type { MiddlewareHandler } from 'hono';
import { ehTema, type Env } from './config.ts';
import { janelaDaPauta } from './db.ts';

/** O mínimo da Cache API que a lógica usa. */
export type Guarda = {
  match(pedido: Request): Promise<Response | undefined>;
  put(pedido: Request, resposta: Response): Promise<void>;
};

/** Depois do prazo, por quanto tempo a guardada ainda vai ao leitor enquanto é refeita por trás (segundos). */
export const REVALIDA_POR = 3600;
/** Por quanto tempo a guardada cobre uma falha de quem monta a página (segundos). */
export const SERVE_COM_ERRO_POR = 7 * 86_400;

/** A página marca com este cabeçalho quando saiu sem o que viria do banco. */
export const CABECALHO_DEGRADADA = 'X-Degradada';

const TIPOS_GUARDADOS = ['text/html', 'application/json', 'application/xml', 'application/rss+xml', 'text/plain'];

/** Resultado de envio de formulário, e de busca (`q`): a página muda com ele e não se guarda. */
const PARAMETROS_DE_ESTADO = ['assinado', 'enviado', 'erro', 'q'];

/**
 * Os parâmetros que cada página LÊ, com o mesmo critério de validação dela.
 * Valor inválido some da chave do mesmo jeito que a página o ignora, então a
 * chave e a página nunca discordam sobre o que foi pedido.
 */
const PARAMETROS_LIDOS: Record<string, (q: URLSearchParams) => [string, string][]> = {
  '/agenda': (q) => {
    const pares: [string, string][] = [];
    const t = q.get('t');
    const f = q.get('f');
    const o = q.get('o');
    if (t && ehTema(t)) pares.push(['t', t]);
    if (f === 'presencial' || f === 'online' || f === 'hibrido') pares.push(['f', f]);
    if (o === 'br' || o === 'fora') pares.push(['o', o]);
    return pares;
  },
  '/pauta.json': (q) => [['dias', String(janelaDaPauta(Number(q.get('dias') ?? 7)))]],
  '/escrever/editor': (q) => {
    const pauta = q.get('pauta') ?? '';
    return /^[a-z0-9-]{1,100}$/.test(pauta) ? [['pauta', pauta]] : [];
  },
};

/**
 * A chave do cache de um endereço, ou null se ele não se guarda.
 *
 * Leva a VERSAO do build: cada publicação começa com cache limpo. Barra final
 * e parâmetro desconhecido não mudam a chave.
 */
export function chaveDoCache(url: URL, versao: string): string | null {
  for (const p of PARAMETROS_DE_ESTADO) if (url.searchParams.has(p)) return null;
  const caminho = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : '/';
  const pares = PARAMETROS_LIDOS[caminho]?.(url.searchParams) ?? [];
  const consulta = new URLSearchParams([...pares, ['__v', versao]]);
  return `${url.origin}${caminho}?${consulta.toString()}`;
}

const numeroEm = (cabecalho: string, diretiva: string): number => {
  const m = new RegExp(`${diretiva}=(\\d+)`).exec(cabecalho);
  return m ? Number(m[1]) : 0;
};

/** Dá para guardar? Só 200, com prazo declarado, de tipo conhecido e inteira. */
function guardavel(r: Response): boolean {
  if (r.status !== 200 || r.headers.has(CABECALHO_DEGRADADA)) return false;
  if (numeroEm(r.headers.get('Cache-Control') ?? '', 's-maxage') <= 0) return false;
  const tipo = r.headers.get('Content-Type') ?? '';
  return TIPOS_GUARDADOS.some((t) => tipo.includes(t));
}

/** Saiu ruim: erro do servidor, ou página sem os blocos do banco. */
const ruim = (r: Response): boolean => r.status >= 500 || r.headers.has(CABECALHO_DEGRADADA);

/** O que a borda faz com a página, dito no cabeçalho próprio para cache de borda. */
const politicaDaBorda = (fresca: number): string => `max-age=${fresca}, stale-while-revalidate=${REVALIDA_POR}, stale-if-error=${SERVE_COM_ERRO_POR}`;

/**
 * A cópia que vai para a guarda: fica lá por todo o tempo em que ainda pode
 * servir (prazo + sete dias), e leva anotado até quando é fresca, até quando
 * pode ser servida enquanto é refeita, e qual `Cache-Control` a página
 * declarou.
 */
function paraGuardar(r: Response, agora: number): Response {
  const declarado = r.headers.get('Cache-Control') ?? '';
  const fresca = numeroEm(declarado, 's-maxage');
  const copia = new Response(r.clone().body, r);
  copia.headers.set('X-Cache-Declarado', declarado);
  copia.headers.set('X-Fresca-Ate', String(agora + fresca * 1000));
  copia.headers.set('X-Revalida-Ate', String(agora + (fresca + REVALIDA_POR) * 1000));
  copia.headers.set('CDN-Cache-Control', politicaDaBorda(fresca));
  copia.headers.set('Cache-Control', `public, s-maxage=${fresca + SERVE_COM_ERRO_POR}`);
  return copia;
}

/**
 * A guardada, pronta para o leitor.
 *
 * A borda devolveria a resposta guardada com o "Browser Cache TTL" da zona
 * (4 h por padrão) no lugar do nosso max-age=0, e o navegador guardaria a capa
 * por 4 horas (pego pelo QA em 11/10/2026). Volta o cabeçalho que a página
 * declarou.
 */
function paraServir(guardada: Response, estado: 'HIT' | 'STALE' | 'STALE-ERRO'): Response {
  const r = new Response(guardada.body, guardada); // cópia: os cabeçalhos da guardada são imutáveis
  const declarado = r.headers.get('X-Cache-Declarado');
  if (declarado) r.headers.set('Cache-Control', declarado);
  r.headers.delete('X-Cache-Declarado');
  r.headers.delete('X-Fresca-Ate');
  r.headers.delete('X-Revalida-Ate');
  r.headers.set('X-Cache', estado);
  return r;
}

/** Chaves sendo refeitas neste isolado: dois leitores da mesma página vencida não refazem duas vezes. */
const refazendo = new Set<string>();

export async function responderComCache(o: {
  chave: string;
  guarda: Guarda;
  /** monta a página para ESTE pedido */
  renderizar: () => Promise<Response>;
  /** monta a página de novo, por trás, sem passar pelo cache */
  refazer: () => Promise<Response>;
  /** `ctx.waitUntil`: o trabalho que continua depois da resposta */
  depois: (trabalho: Promise<unknown>) => void;
  agora?: number;
}): Promise<Response> {
  const agora = o.agora ?? Date.now();
  const pedido = new Request(o.chave);
  const guardada = await o.guarda.match(pedido);

  if (guardada) {
    const frescaAte = Number(guardada.headers.get('X-Fresca-Ate') ?? 0);
    const revalidaAte = Number(guardada.headers.get('X-Revalida-Ate') ?? 0);
    if (agora < frescaAte) return paraServir(guardada, 'HIT');

    if (agora < revalidaAte) {
      if (!refazendo.has(o.chave)) {
        refazendo.add(o.chave);
        o.depois(
          (async () => {
            try {
              const nova = await o.refazer();
              if (guardavel(nova)) await o.guarda.put(pedido, paraGuardar(nova, agora));
            } catch (e) {
              console.error(`[cache] nao refez ${o.chave}:`, e);
            } finally {
              refazendo.delete(o.chave);
            }
          })(),
        );
      }
      return paraServir(guardada, 'STALE');
    }
  }

  /* Sem guardada, ou guardada velha demais para servir sem conferir: monta
     agora. Se sair ruim e houver guardada, é ela que vai. */
  let nova: Response;
  try {
    nova = await o.renderizar();
  } catch (e) {
    if (!guardada) throw e;
    console.error(`[cache] ${o.chave} falhou; servindo a guardada:`, e);
    return paraServir(guardada, 'STALE-ERRO');
  }
  if (ruim(nova) && guardada) return paraServir(guardada, 'STALE-ERRO');
  if (guardavel(nova)) {
    o.depois(o.guarda.put(pedido, paraGuardar(nova, agora)));
    nova.headers.set('CDN-Cache-Control', politicaDaBorda(numeroEm(nova.headers.get('Cache-Control') ?? '', 's-maxage')));
    nova.headers.set('X-Cache', 'MISS');
  }
  return nova;
}

/** Os pedidos que o próprio cache faz para refazer uma página: passam direto. */
const internos = new WeakSet<Request>();

/**
 * O middleware. `refazer` é o `app.fetch`: é por ele que a página vencida é
 * montada de novo por trás.
 *
 * Só GET, e só na borda de verdade (https): no servidor local o simulador
 * derrubava o processo no Linux do GitHub com as gravações de cache
 * (11/10/2026).
 */
export function cacheDaBorda(
  versao: string,
  refazer: (pedido: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>,
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    if (c.req.method !== 'GET' || typeof caches === 'undefined' || !c.env.SITE_URL.startsWith('https://') || internos.has(c.req.raw)) return next();
    const chave = chaveDoCache(new URL(c.req.url), versao);
    if (!chave) return next();

    const ctx = c.executionCtx as unknown as ExecutionContext;
    const resposta = await responderComCache({
      chave,
      guarda: caches.default as unknown as Guarda,
      renderizar: async () => {
        await next();
        return c.res;
      },
      refazer: async () => {
        const interno = new Request(c.req.url, { headers: c.req.raw.headers });
        internos.add(interno);
        return refazer(interno, c.env, ctx);
      },
      depois: (trabalho) => ctx.waitUntil(trabalho),
    });
    if (resposta !== c.res) {
      // o Hono funde os cabeçalhos da resposta anterior na nova; a guardada tem de ir como foi guardada
      c.res = undefined;
      c.res = resposta;
    }
    return c.res;
  };
}
