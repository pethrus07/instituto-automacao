/**
 * Teste do cache da borda (src/cache.ts) — sem Worker, sem rede.
 *
 *   npm test
 *
 * O cache só liga em https, então o servidor local e o QA nunca passam por
 * ele: sem este teste, a regra que protege o banco e segura a capa no ar só
 * seria exercitada em produção. A lógica recebe a guarda de fora, e aqui a
 * guarda é um Map.
 *
 * O que está em jogo (revisão de 29/11/2026): qualquer `?x=1` furava o cache
 * e ia ao banco; só HTML era guardado; e página vencida com o banco fora do ar
 * virava erro 500.
 */
import { CABECALHO_DEGRADADA, chaveDoCache, responderComCache, REVALIDA_POR, type Guarda } from '../src/cache.ts';

let ok = 0;
let falhou = 0;

function conferir(nome: string, real: unknown, esperado: unknown) {
  const a = JSON.stringify(real);
  const b = JSON.stringify(esperado);
  if (a === b) {
    ok++;
    console.log(`  ok   ${nome}`);
  } else {
    falhou++;
    console.log(`  FALHA ${nome}\n        esperado: ${b}\n        veio:     ${a}`);
  }
}

/* ------------------------------------------------------------ a chave */
const chave = (endereco: string) => chaveDoCache(new URL(endereco, 'https://site.exemplo'), 'v1')?.replace('https://site.exemplo', '') ?? null;

conferir('a capa tem chave, com a versão do build', chave('/'), '/?__v=v1');
conferir('parâmetro inventado NÃO muda a chave (era o furo)', chave('/blueprints?x=1&utm_source=robo'), '/blueprints?__v=v1');
conferir('barra final não muda a chave', chave('/noticias/'), '/noticias?__v=v1');
conferir('filtro válido da agenda entra na chave', chave('/agenda?t=industria&o=br'), '/agenda?t=industria&o=br&__v=v1');
conferir('a ordem dos filtros não cria outra chave', chave('/agenda?o=br&t=industria'), '/agenda?t=industria&o=br&__v=v1');
conferir('filtro inválido some, como a página o ignora', chave('/agenda?t=qualquer&f=online'), '/agenda?f=online&__v=v1');
conferir('a pauta sobe para a janela que existe: 5 dias é a de 7', chave('/pauta.json?dias=5'), '/pauta.json?dias=7&__v=v1');
conferir('a pauta sem parâmetro é a de 7', chave('/pauta.json'), '/pauta.json?dias=7&__v=v1');
conferir('a pauta com lixo é a de 7', chave('/pauta.json?dias=abc&x=1'), '/pauta.json?dias=7&__v=v1');
conferir('o editor com pauta tem chave própria', chave('/escrever/editor?pauta=inversor-em-vinte-minutos'), '/escrever/editor?pauta=inversor-em-vinte-minutos&__v=v1');
conferir('resultado de formulário não se guarda', chave('/?assinado=1'), null);
conferir('nem com outro parâmetro junto', chave('/apoie?x=1&enviado=1'), null);
conferir('resultado de busca não se guarda (cada consulta seria uma chave)', chave('/busca?q=robo'), null);
conferir('outro build, outra chave', chaveDoCache(new URL('https://site.exemplo/'), 'v2'), 'https://site.exemplo/?__v=v2');

/* ------------------------------------------------------------ a guarda de mentira */
function novaGuarda(): Guarda & { tamanho: () => number } {
  const mapa = new Map<string, Response>();
  return {
    async match(pedido) {
      return mapa.get(pedido.url)?.clone();
    },
    async put(pedido, resposta) {
      mapa.set(pedido.url, resposta);
    },
    tamanho: () => mapa.size,
  };
}

const pagina = (corpo: string, cabecalhos: Record<string, string> = {}, status = 200) =>
  new Response(corpo, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=300', ...cabecalhos } });

/** Um pedido contra a guarda, no instante `agora`, com o que as duas funções de montar devolvem. */
async function pedir(guarda: Guarda, agora: number, renderizar: () => Promise<Response> | Response, refazer: () => Promise<Response> | Response = renderizar) {
  const porTras: Promise<unknown>[] = [];
  let montou = 0;
  let refez = 0;
  const r = await responderComCache({
    chave: 'https://site.exemplo/?__v=v1',
    guarda,
    agora,
    renderizar: async () => {
      montou++;
      return renderizar();
    },
    refazer: async () => {
      refez++;
      return refazer();
    },
    depois: (t) => void porTras.push(t),
  });
  await Promise.all(porTras);
  return { corpo: await r.text(), estado: r.headers.get('X-Cache'), status: r.status, controle: r.headers.get('Cache-Control'), borda: r.headers.get('CDN-Cache-Control'), montou, refez };
}

const T0 = 1_800_000_000_000;
const MIN = 60_000;

/* ------------------------------------------------------------ o ciclo de uma página */
{
  const g = novaGuarda();
  const a = await pedir(g, T0, () => pagina('capa 1'));
  conferir('primeira visita monta e guarda', [a.corpo, a.estado, a.montou, g.tamanho()], ['capa 1', 'MISS', 1, 1]);
  conferir('  e diz o que a borda faz, no cabeçalho de borda', a.borda, `max-age=300, stale-while-revalidate=${REVALIDA_POR}, stale-if-error=604800`);
  conferir('  sem mexer no que o navegador lê', a.controle, 'public, max-age=0, s-maxage=300');

  const b2 = await pedir(g, T0 + 4 * MIN, () => pagina('capa 2'));
  conferir('dentro do prazo serve a guardada e não monta', [b2.corpo, b2.estado, b2.montou, b2.refez], ['capa 1', 'HIT', 0, 0]);
  conferir('  com o Cache-Control que a página declarou, não o da guarda', b2.controle, 'public, max-age=0, s-maxage=300');

  const c = await pedir(g, T0 + 6 * MIN, () => pagina('nunca'), () => pagina('capa 3'));
  conferir('vencida há pouco: o leitor recebe a guardada na hora e ela é refeita por trás', [c.corpo, c.estado, c.montou, c.refez], ['capa 1', 'STALE', 0, 1]);

  const d = await pedir(g, T0 + 7 * MIN, () => pagina('nunca'));
  conferir('o pedido seguinte já recebe a refeita', [d.corpo, d.estado, d.montou], ['capa 3', 'HIT', 0]);
}

/* ------------------------------------------------------------ o banco fora do ar */
{
  const g = novaGuarda();
  await pedir(g, T0, () => pagina('capa boa'));

  const refazFalhando = await pedir(g, T0 + 6 * MIN, () => pagina('nunca'), () => pagina('erro', {}, 503));
  conferir('refazer deu 503: a guardada segue servindo', [refazFalhando.corpo, refazFalhando.estado], ['capa boa', 'STALE']);
  const aindaBoa = await pedir(g, T0 + 7 * MIN, () => pagina('nunca'), () => pagina('erro', {}, 503));
  conferir('  e o erro não entrou no lugar dela', aindaBoa.corpo, 'capa boa');

  const horas = 3 * 60 * MIN;
  const erro = await pedir(g, T0 + horas, () => pagina('Internal Server Error', {}, 500));
  conferir('três horas depois, montar dá 500: vai a guardada, não o erro', [erro.corpo, erro.estado, erro.status], ['capa boa', 'STALE-ERRO', 200]);

  const degradada = await pedir(g, T0 + horas, () => pagina('capa sem o banco', { [CABECALHO_DEGRADADA]: '1' }));
  conferir('montar sai sem os blocos do banco: vai a guardada inteira', [degradada.corpo, degradada.estado], ['capa boa', 'STALE-ERRO']);

  const excecao = await pedir(g, T0 + horas, () => {
    throw new Error('banco fora do ar');
  });
  conferir('montar lança: vai a guardada', [excecao.corpo, excecao.estado], ['capa boa', 'STALE-ERRO']);

  const voltou = await pedir(g, T0 + horas + MIN, () => pagina('capa nova'));
  conferir('o banco voltou: monta, serve e guarda a nova', [voltou.corpo, voltou.estado], ['capa nova', 'MISS']);
}

/* ------------------------------------------------------------ o que não se guarda */
{
  const g = novaGuarda();
  const degradada = await pedir(g, T0, () => pagina('capa sem o banco', { [CABECALHO_DEGRADADA]: '1' }));
  conferir('sem guardada, a degradada vai ao leitor (é o que há)', degradada.corpo, 'capa sem o banco');
  conferir('  mas não é guardada', g.tamanho(), 0);

  await pedir(g, T0, () => pagina('nao encontrado', {}, 404));
  conferir('404 não é guardado', g.tamanho(), 0);

  await pedir(g, T0, () => new Response('ok', { headers: { 'Content-Type': 'text/html' } }));
  conferir('página sem prazo declarado não é guardada', g.tamanho(), 0);

  await pedir(g, T0, () => new Response('{}', { headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'public, max-age=0, s-maxage=300' } }));
  conferir('JSON com prazo é guardado (a pauta)', g.tamanho(), 1);

  let lancou = false;
  await pedir(novaGuarda(), T0, () => {
    throw new Error('banco fora do ar');
  }).catch(() => (lancou = true));
  conferir('sem guardada, o erro sobe para a página de erro tratar', lancou, true);
}

/* --------------------------------------------------------------- resultado */
console.log(`
${ok} ok · ${falhou} falha(s)`);
if (falhou > 0) process.exit(1);
