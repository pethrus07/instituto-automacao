/**
 * Instituto Automação — um Worker só.
 *
 * Serve as páginas a partir do conteúdo compilado (conteudo/**.md →
 * src/conteudo.gerado.ts) e roda o coletor no cron. É tudo. Não há IA em
 * produção, não há pipeline, não há banco de conteúdo — o git é o CMS.
 *
 * Cada página mora em src/paginas/; aqui só se monta a ordem e o que vale
 * para todas: os cabeçalhos de segurança, a 404 e o cron.
 *
 * ⚠️ Rota de caminho fixo antes de qualquer curinga. O roteador casa na
 * ordem, e um `/:x` cedo demais engole tudo o que vem depois.
 */
import type { Env } from './config';
import { TEMA_SCRIPT_HASH, VERSAO } from './conteudo.gerado';
import { coletar, coletorLigado } from './coletor';
import { cacheDaBorda, CABECALHO_DEGRADADA } from './cache';
import { novaApp } from './paginas/app';
import { estatico } from './paginas/estatico';
import { capa } from './paginas/capa';
import { secoes } from './paginas/secoes';
import { agenda } from './paginas/agenda';
import { glossario } from './paginas/glossario';
import { blueprints } from './paginas/blueprints';
import { marca } from './paginas/marca';
import { paginasDeAutor } from './paginas/autores';
import { escrever } from './paginas/escrever';
import { apoie } from './paginas/apoie';
import { privacidade } from './paginas/privacidade';
import { formularios } from './paginas/formularios';
import { redirects } from './paginas/redirects';
import { busca } from './paginas/busca';
import { naoEncontrado } from './paginas/naoEncontrado';
import { foraDoAr } from './paginas/erro';

const app = novaApp();

/* ------------------------------------------------------------ segurança
 * Os cabeçalhos que todo site deveria mandar e quase nenhum manda. A CSP é
 * estrita: o script inline do tema vai pelo hash (ui/tema.ts → compilador →
 * aqui), e fora ele só arquivo do próprio site; estilo inline é permitido porque o HTML usa
 * `style=""` em alguns lugares; nada de terceiro em lugar nenhum.
 */
const CSP = [
  "default-src 'self'",
  // 'self': os dois scripts servidos do próprio site — o botão Copiar do código
  // no artigo (publico/js/artigo.js) e o editor em /escrever.
  // Única exceção (Pedro, 18/12/2026): o Web Analytics da própria Cloudflare, que a
  // borda injeta sozinha. Sem cookie e sem dado pessoal; sem esta linha o site não
  // tinha medição nenhuma (a CSP bloqueava o beacon). Nenhum outro terceiro.
  `script-src 'self' 'sha256-${TEMA_SCRIPT_HASH}' https://static.cloudflareinsights.com`,
  "style-src 'self' 'unsafe-inline'",
  // blob: é a imagem que o autor escolheu no editor de /escrever, guardada no
  // navegador dele — a miniatura e a prévia. Não é terceiro: nunca saiu da máquina.
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "form-action 'self'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

app.use('*', async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  h.set('X-Frame-Options', 'DENY');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  // só onde o site é https de verdade; sem includeSubDomains, porque o domínio tem outros donos de subdomínio possíveis
  if (c.env.SITE_URL.startsWith('https://')) h.set('Strict-Transport-Security', 'max-age=15552000');
  if ((h.get('Content-Type') ?? '').includes('text/html')) h.set('Content-Security-Policy', CSP);
  // página que saiu sem um bloco do banco não fica guardada em lugar nenhum
  if (h.has(CABECALHO_DEGRADADA)) h.set('Cache-Control', 'no-store');
  // homologação: nada indexa, em nenhuma resposta
  if (c.env.HOMOLOG === '1') h.set('X-Robots-Tag', 'noindex, nofollow');
});

/* ------------------------------------------------------------ um endereço só
 * www.institutoautomacao.com.br responde (está nas rotas), mas o endereço do
 * site é um: sem www e com https. 301 para lá, com o caminho — link que alguém
 * guardou com www continua valendo, e a busca não vê duas cópias do site.
 * O http respondia 200 sem ir para https (medido em 29/11/2026); só vale onde
 * o site é https, para o servidor local continuar em http. */
app.use('*', async (c, next) => {
  const u = new URL(c.req.url);
  const paraHttps = u.protocol === 'http:' && c.env.SITE_URL.startsWith('https://');
  if (u.hostname.startsWith('www.') || paraHttps) {
    if (u.hostname.startsWith('www.')) u.hostname = u.hostname.slice(4);
    if (paraHttps) u.protocol = 'https:';
    return c.redirect(u.toString(), 301);
  }
  await next();
});

/* ------------------------------------------------------------ o cache da borda
 * A página pronta fica guardada pelo prazo que ela declara (5 min a listagem,
 * 1 h a peça), segue servindo enquanto é refeita e cobre falha do banco. A
 * regra inteira está em src/cache.ts. */
app.use('*', cacheDaBorda(VERSAO, (pedido, env, ctx) => app.fetch(pedido, env, ctx)));

/* ------------------------------------------------------------ as páginas */
app.route('/', estatico);
app.route('/', capa);
app.route('/', secoes);
app.route('/', agenda);
app.route('/', glossario);
app.route('/', blueprints);
app.route('/', marca);
app.route('/', paginasDeAutor);
app.route('/', escrever);
app.route('/', apoie);
app.route('/', privacidade);
app.route('/', formularios);
app.route('/', busca);
app.route('/', redirects);
app.notFound(naoEncontrado);
/* Erro que escapa de uma página (o banco fora do ar, quase sempre) vira página
   própria com 503, não "Internal Server Error" em texto puro. O cache da borda
   troca por uma cópia guardada quando tem uma. */
app.onError(foraDoAr);

export default {
  fetch: app.fetch,

  /**
   * O cron: só o coletor.
   *
   * ⚠️ TODO trabalho assíncrono passa por ctx.waitUntil. Promessa não
   * esperada é CANCELADA quando a resposta sai — e o miniflare local deixa
   * terminar, então esse defeito só aparece em produção.
   *
   * A chave `COLETOR = "desligado"` (wrangler.toml) faz o cron voltar daqui,
   * sem banco e sem rede. Existe porque todo deploy regrava o gatilho do
   * cron: sem a chave, publicar uma notícia religava a coleta.
   */
  async scheduled(_evento: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (!coletorLigado(env)) {
      console.log('[coletor] desligado pela chave COLETOR do wrangler.toml; nada foi lido');
      return;
    }
    ctx.waitUntil(
      (async () => {
        try {
          const r = await coletar(env);
          console.log(
            `[coletor] ${r.fontes} fontes · ${r.novos} novos · ${r.repetidos} repetidos · ` +
              `${r.ignorados} ignorados · ${r.adiados} adiados · ` +
              `${r.recusados} recusados pelo robots · ${r.erros.length} erros · ` +
              `${r.leitura.lidas} linhas lidas em ${r.leitura.consultas} consultas · ${r.ms}ms`,
          );
          if (r.parou) console.warn(`[coletor] parou: ${r.parou}`);
          for (const e of r.erros) console.warn(`[coletor] ${e.fonte}: ${e.erro}`);
        } catch (e) {
          console.error('[coletor] falhou inteiro:', e);
        }
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
