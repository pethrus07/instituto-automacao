/**
 * Teste do banco: quanto cada consulta quente LÊ, e se ela devolve o mesmo
 * que devolvia.
 *
 *   npm test          (junto das outras suítes)
 *   npm run test:banco
 *
 * Existe por causa de 26/11/2026: o D1 deste site leu 13 milhões de linhas num
 * dia e derrubou a conta Cloudflare, que é dividida com sistema de cliente.
 * Nenhum teste media leitura, então nada acusou a consulta de 406 mil linhas
 * nem o `COUNT(*)` por item do coletor. Este mede, num D1 de verdade em
 * memória (scripts/banco-de-teste.ts), com o volume daquele dia: 10 mil
 * itens, 8,4 mil assuntos.
 *
 * Três coisas são conferidas:
 *
 *   1. TETO de linhas lidas por consulta. O teto é folgado sobre o medido, de
 *      propósito: ele não pega variação, pega varredura de tabela voltando.
 *   2. MESMO RESULTADO. Cada consulta reescrita é comparada com a consulta
 *      antiga (guardada aqui embaixo como referência) no mesmo banco.
 *   3. AS TRAVAS: instantâneo, teto da execução, teto do dia, chave do coletor
 *      e coletor sem a migração.
 *
 * Não toca em produção, em `.wrangler/` nem na rede (o `fetch` é trocado).
 */
import { abrirBanco, semear, fingirRede } from './banco-de-teste.ts';
import { comHodometro, consumoDoDia, diaDeHoje, registrarConsumo, TetoDeLeitura, type Leitura } from '../src/hodometro.ts';
import { comInstantaneo } from '../src/instantaneo.ts';
import * as banco from '../src/db.ts';
import { coletar, coletorLigado, TETO_LEITURA_EXECUCAO } from '../src/coletor/index.ts';
import type { Env } from '../src/config.ts';

let ok = 0;
let falhou = 0;

function conferir(nome: string, passou: boolean, detalhe = '') {
  if (passou) {
    ok++;
    console.log(`  ok   ${nome}`);
  } else {
    falhou++;
    console.log(`  FALHA ${nome}${detalhe ? `\n        ${detalhe}` : ''}`);
  }
}

/** Roda `f` com o hodômetro e confere o teto de linhas lidas. Devolve o que `f` devolveu. */
async function medir<T>(nome: string, db: D1Database, teto: number, f: (db: D1Database) => Promise<T>): Promise<{ valor: T; leitura: Leitura }> {
  const h = comHodometro(db);
  const valor = await f(h.db);
  conferir(`${nome}: ${h.leitura.lidas} linhas lidas (teto ${teto})`, h.leitura.lidas <= teto);
  return { valor, leitura: h.leitura };
}

const igual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const env = (db: D1Database, extra: Partial<Env> = {}): Env => ({ DB: db, SITE_NOME: 'teste', SITE_URL: 'http://localhost', ...extra });

/* ------------------------------------------------------------ o banco com volume */
const agora = Date.now();
const b = await abrirBanco();
const db = b.db;
const volume = await semear(db, { agora });
console.log(`\nbanco de teste: ${volume.itens} itens, ${volume.assuntos} assuntos, ${volume.tokens} tokens, ${volume.fontes} fontes ativas\n`);

/* ------------------------------------------------------------ 1 e 2 · as consultas das páginas
 * As consultas ANTIGAS ficam aqui como referência: é contra elas que o
 * resultado novo é comparado. Elas não rodam em produção. */
console.log('— consultas das páginas: teto de leitura e mesmo resultado');

{
  const { valor: novo } = await medir('inventário de fontes (/blueprints)', db, 11_000, (d) => banco.calcularInventario(d));
  const { results: antigo } = await db
    .prepare(`SELECT f.nome, (SELECT COUNT(*) FROM item i WHERE i.fonte_id = f.id) AS itens FROM fonte f ORDER BY f.ativo DESC, (f.pessoa IS NULL), f.pais = 'BR' DESC, f.nome`)
    .all<{ nome: string; itens: number }>();
  conferir('  devolve as mesmas fontes, na mesma ordem, com a mesma contagem', igual(novo.map((f) => [f.nome, f.itens]), (antigo ?? []).map((f) => [f.nome, f.itens])));
  conferir('  a soma das contagens é o total de itens', novo.reduce((s, f) => s + f.itens, 0) === volume.itens);
}

{
  const { valor: novo } = await medir('relógio (/blueprints)', db, 21_000, (d) => banco.calcularRelogio(d, agora));
  const antigo = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM assunto) AS acompanhados,
              (SELECT COUNT(*) FROM assunto WHERE atraso_br_dias IS NOT NULL) AS medidos,
              (SELECT COUNT(*) FROM assunto WHERE primeira_mencao_br IS NULL AND publicado_original < datetime('now','-90 days')) AS sem_mencao,
              (SELECT COUNT(*) FROM item) AS itens, (SELECT COUNT(*) FROM fonte WHERE ativo = 1) AS fontes`,
    )
    .first<Record<string, number>>();
  conferir(
    '  devolve os mesmos totais',
    novo.acompanhados === antigo?.acompanhados && novo.medidos === antigo?.medidos && novo.itens === antigo?.itens && novo.fontes === antigo?.fontes && novo.sem_mencao === antigo?.sem_mencao,
    `${JSON.stringify(novo)} x ${JSON.stringify(antigo)}`,
  );
}

const LA_FORA_ANTIGA = `SELECT i.titulo, i.url, f.nome AS fonte, i.idioma, i.publicado_fonte AS publicado
   FROM item i JOIN fonte f ON f.id = i.fonte_id
  WHERE f.ativo = 1 AND f.papel = 'setor' AND f.tipo NOT IN ('forum', 'social') AND f.pais <> 'BR'
    AND datetime(i.publicado_fonte) >= datetime('now', ?1)
    AND i.publicado_fonte = (SELECT MIN(x.publicado_fonte) FROM item x WHERE x.assunto_id = i.assunto_id)
  ORDER BY i.publicado_fonte DESC LIMIT ?2`;
{
  const { valor: novo } = await medir('"Lá fora, hoje" (capa)', db, 400, (d) => banco.calcularLaFora(d, 10, agora));
  const { results: antigo } = await db.prepare(LA_FORA_ANTIGA).bind('-24 hours', 10).all<banco.ManchetaLaFora>();
  conferir('  devolve as mesmas manchetes, na mesma ordem', novo.horas === 24 && igual(novo.itens, antigo), `${novo.itens.length} x ${antigo?.length}`);

  // o coletor parado há 4 dias: a janela de 72 h está vazia. Era o caso que varria a tabela duas vezes.
  const parado = await medir('"Lá fora" com o coletor parado há 4 dias', db, 50, (d) => banco.calcularLaFora(d, 10, agora + 4 * 86_400_000));
  conferir('  e devolve lista vazia, na janela de 72 h', parado.valor.itens.length === 0 && parado.valor.horas === 72);
}

{
  const { valor: novo } = await medir('assuntos da semana sem menção (capa)', db, 1_500, (d) => banco.calcularNaoChegaram(d, agora));
  const antigo = await db
    .prepare(
      `SELECT COUNT(*) AS assuntos, SUM(CASE WHEN a.primeira_mencao_br IS NULL THEN 1 ELSE 0 END) AS semMencao
         FROM assunto a JOIN fonte f ON f.id = a.fonte_original
        WHERE datetime(a.publicado_original) >= datetime('now', '-7 days')
          AND f.papel = 'setor' AND f.tipo NOT IN ('forum', 'social') AND f.pais <> 'BR'`,
    )
    .first<{ assuntos: number; semMencao: number }>();
  conferir('  devolve os mesmos dois números', novo.assuntos === antigo?.assuntos && novo.semMencao === antigo?.semMencao && novo.assuntos > 0, `${JSON.stringify(novo)} x ${JSON.stringify(antigo)}`);
}

{
  const { valor: novo } = await medir('pauta do dia, 7 dias (/pauta.json)', db, 4_000, (d) => banco.calcularPauta(d, 7, agora));
  const { results: antigo } = await db
    .prepare(
      `WITH janela AS (
         SELECT i.*, f.nome AS fonte, f.pais AS pais FROM item i JOIN fonte f ON f.id = i.fonte_id
          WHERE f.ativo = 1 AND f.tipo NOT IN ('forum','social') AND f.papel = 'setor' AND datetime(i.publicado_fonte) >= datetime('now', '-7 days')
       ),
       por_assunto AS (
         SELECT i.assunto_id, COUNT(DISTINCT i.fonte_id) AS fontes, SUM(CASE WHEN f.pais = 'BR' THEN 1 ELSE 0 END) AS br
           FROM item i JOIN fonte f ON f.id = i.fonte_id WHERE i.assunto_id IN (SELECT assunto_id FROM janela) GROUP BY i.assunto_id
       )
       SELECT j.assunto_id, j.url, j.fonte, COALESCE(p.fontes, 1) AS fontes, COALESCE(p.br, 0) AS br, a.atraso_br_dias AS atraso
         FROM janela j LEFT JOIN por_assunto p ON p.assunto_id = j.assunto_id LEFT JOIN assunto a ON a.id = j.assunto_id
        WHERE j.publicado_fonte = (SELECT MIN(x.publicado_fonte) FROM janela x WHERE x.assunto_id = j.assunto_id)
        ORDER BY j.publicado_fonte DESC LIMIT 200`,
    )
    .all<{ assunto_id: string; url: string; fonte: string; fontes: number; br: number; atraso: number | null }>();
  const resumo = (l: { assunto_id: string | null; url: string; fonte: string; fontes: number; br: number; atraso: number | null }) => [l.assunto_id, l.url, l.fonte, l.fontes, l.br, l.atraso];
  conferir('  devolve os mesmos candidatos, com as mesmas contagens', novo.length > 0 && igual(novo.map(resumo), (antigo ?? []).map(resumo)), `${novo.length} x ${antigo?.length}`);
  conferir('  "urls" traz todos os endereços do assunto', novo.every((c) => c.urls.split(' ').includes(c.url)));
  conferir('  a janela pedida sobe para a que existe: 5 vira 7, 30 vira 14', banco.janelaDaPauta(5) === 7 && banco.janelaDaPauta(30) === 14 && banco.janelaDaPauta(Number('x')) === 7);
}

await medir('agenda inteira (capa, /agenda, sitemap)', db, 100, (d) => banco.calcularAgenda(d));
await medir('glossário', db, 150, (d) => banco.calcularGlossario(d));
await medir('última coleta (/saude)', db, 5, (d) => banco.saudeColeta(d));

/* ------------------------------------------------------------ 3 · o instantâneo */
console.log('\n— instantâneo: a página lê uma linha');
{
  const e = env(db);
  const primeira = await medir('capa, primeira visita (calcula e guarda)', db, 2_000, async (d) => ({ v: await banco.vitrine(env(d)), a: await banco.listarAgenda(env(d), {}, 3) }));
  const segunda = await medir('capa, visita seguinte (só o instantâneo)', db, 2, async (d) => ({ v: await banco.vitrine(env(d)), a: await banco.listarAgenda(env(d), {}, 3) }));
  conferir('  e devolve a mesma coisa', igual(primeira.valor, segunda.valor));
  await banco.transparencia(e);
  await banco.listarCorrecoes(e);
  await medir('/blueprints, visita seguinte', db, 2, async (d) => ({ t: await banco.transparencia(env(d)), c: await banco.listarCorrecoes(env(d)) }));
  await banco.pautaDoDia(e, 7);
  await medir('/pauta.json, pedido seguinte', db, 1, (d) => banco.pautaDoDia(env(d), 7));
  await medir('/agenda com filtro, depois da capa', db, 2, async (d) => ({ l: await banco.listarAgenda(env(d), { onde: 'br' }), n: await banco.contarAgenda(env(d)) }));

  const filtrada = await banco.listarAgenda(e, { onde: 'br' });
  conferir('  o filtro da agenda vale sobre a lista guardada', filtrada.length > 0 && filtrada.every((x) => x.pais === 'BR'));

  let chamadas = 0;
  const conta = async () => ++chamadas;
  await comInstantaneo(e, 'teste', 60, conta, { agora });
  await comInstantaneo(e, 'teste', 60, conta, { agora: agora + 30_000 });
  conferir('dentro do prazo não recalcula', chamadas === 1);
  const vencido = await comInstantaneo(e, 'teste', 60, conta, { agora: agora + 61_000 });
  conferir('vencido recalcula, uma vez', chamadas === 2 && vencido.valor === 2 && vencido.fresco);

  // alguém começou a recalcular agora mesmo: o segundo pedido leva o valor anterior
  await db.prepare(`UPDATE instantaneo SET tentativa_em = ?1 WHERE chave = 'teste'`).bind(agora + 200_000).run();
  const concorrente = await comInstantaneo(e, 'teste', 60, conta, { agora: agora + 200_001 });
  conferir('dois pedidos ao mesmo tempo: o segundo serve o anterior e não recalcula', chamadas === 2 && concorrente.valor === 2 && !concorrente.fresco);

  const comFalha = await comInstantaneo<number>(e, 'teste', 60, async () => { throw new Error('banco fora do ar'); }, { agora: agora + 400_000 });
  conferir('recálculo que falha serve o valor anterior', comFalha.valor === 2 && !comFalha.fresco);

  let lancou = false;
  await comInstantaneo<number>(e, 'nunca-calculado', 60, async () => { throw new Error('banco fora do ar'); }).catch(() => (lancou = true));
  conferir('sem valor anterior, a falha sobe para a página tratar', lancou);
}

/* ------------------------------------------------------------ 3 · o coletor */
console.log('\n— coletor: teto, lote e travas');
{
  conferir('a chave COLETOR = "desligado" desliga; qualquer outro valor não', !coletorLigado({ COLETOR: 'desligado' }) && !coletorLigado({ COLETOR: ' Desligado ' }) && coletorLigado({ COLETOR: 'ligado' }) && coletorLigado({}));

  const antes = await consumoDoDia(db);
  const escolhidas = (await db.prepare(`SELECT id FROM fonte WHERE ativo = 1 AND licenca <> 'bloqueada' AND url_feed IS NOT NULL ORDER BY peso DESC, id LIMIT 8`).all<{ id: string }>()).results!.map((f) => f.id);
  const soEstas = async () => {
    await db.prepare(`UPDATE fonte SET ultima_coleta = datetime('now')`).run();
    await db.prepare(`UPDATE fonte SET ultima_coleta = NULL WHERE id IN (${escolhidas.map((_, i) => `?${i + 1}`).join(',')})`).bind(...escolhidas).run();
  };

  await soEstas();
  let rede = fingirRede({ novosPorFonte: 25, rodada: 1, agora });
  const cheia = await coletar(env(db));
  rede.desfazer();
  conferir(`execução cheia: ${cheia.novos} itens novos de ${cheia.fontes} fontes, ${cheia.leitura.lidas} linhas lidas (teto ${TETO_LEITURA_EXECUCAO})`, cheia.novos >= 150 && cheia.parou === null && cheia.leitura.lidas <= TETO_LEITURA_EXECUCAO, JSON.stringify(cheia));
  const porItem = cheia.novos ? Math.round(cheia.leitura.lidas / cheia.novos) : 0;
  conferir(`  ${porItem} linhas lidas por item novo (teto 150; eram mais de 8 mil)`, porItem > 0 && porItem <= 150);
  conferir('  sem erro de fonte', cheia.erros.length === 0, JSON.stringify(cheia.erros));
  const semAssunto = await db.prepare(`SELECT COUNT(*) n FROM item WHERE assunto_id IS NULL`).first<{ n: number }>();
  conferir('  todo item novo ficou ligado a um assunto', semAssunto?.n === 0);

  await soEstas();
  rede = fingirRede({ novosPorFonte: 25, rodada: 1, agora });
  const repetida = await coletar(env(db));
  rede.desfazer();
  conferir(`execução sem novidade: ${repetida.repetidos} repetidos, ${repetida.leitura.lidas} linhas lidas (teto 600)`, repetida.novos === 0 && repetida.repetidos >= 150 && repetida.leitura.lidas <= 600, JSON.stringify(repetida));
  conferir(`  e ${repetida.leitura.consultas} consultas (teto 40; eram mais de 200)`, repetida.leitura.consultas <= 40);

  const depois = await consumoDoDia(db);
  conferir('a conta do dia somou o que o coletor leu', (depois.porQuem.coletor ?? 0) - (antes.porQuem.coletor ?? 0) === cheia.leitura.lidas + repetida.leitura.lidas, JSON.stringify(depois));
  conferir('  e o que as páginas recalcularam entra à parte', (depois.porQuem.paginas ?? 0) > 0);

  /* O par que o relógio mede: a mesma notícia lá fora e, dias depois, aqui. */
  const fora = await db.prepare(`SELECT id, url_feed FROM fonte WHERE ativo = 1 AND idioma <> 'pt' AND tipo NOT IN ('forum','social') AND url_feed IS NOT NULL AND licenca <> 'bloqueada' LIMIT 1`).first<{ id: string; url_feed: string }>();
  const daqui = await db.prepare(`SELECT id, url_feed FROM fonte WHERE ativo = 1 AND idioma = 'pt' AND url_feed IS NOT NULL AND licenca <> 'bloqueada' LIMIT 1`).first<{ id: string; url_feed: string }>();
  if (!fora || !daqui) {
    conferir('há fonte estrangeira e brasileira nas sementes para testar o par', false);
  } else {
    const item = (titulo: string, link: string, quando: number) => `<?xml version="1.0"?><rss version="2.0"><channel><item><title>${titulo}</title><link>${link}</link><pubDate>${new Date(quando).toUTCString()}</pubDate></item></channel></rss>`;
    const soUma = async (id: string) => {
      await db.prepare(`UPDATE fonte SET ultima_coleta = datetime('now')`).run();
      await db.prepare(`UPDATE fonte SET ultima_coleta = NULL WHERE id = ?1`).bind(id).run();
    };
    await soUma(fora.id);
    rede = fingirRede({ novosPorFonte: 0, rodada: 9, responder: (u) => (u === fora.url_feed ? item('Zyxwell unveils the Quorvex QX9000 servo controller', 'https://exemplo.invalid/par-fora', agora - 6 * 86_400_000) : null) });
    const r1 = await coletar(env(db));
    rede.desfazer();
    await soUma(daqui.id);
    rede = fingirRede({ novosPorFonte: 0, rodada: 9, responder: (u) => (u === daqui.url_feed ? item('A Zyxwell lança no Brasil o servo Quorvex QX9000', 'https://exemplo.invalid/par-daqui', agora) : null) });
    const r2 = await coletar(env(db));
    rede.desfazer();
    const par = await db
      .prepare(`SELECT a.qtd_itens, a.atraso_br_dias, a.fonte_original, a.fonte_br FROM item i JOIN assunto a ON a.id = i.assunto_id WHERE i.url = 'https://exemplo.invalid/par-daqui'`)
      .first<{ qtd_itens: number; atraso_br_dias: number | null; fonte_original: string; fonte_br: string }>();
    conferir('o par lá fora e aqui cai no mesmo assunto, com o atraso medido em dias', r1.novos === 1 && r2.novos === 1 && par?.qtd_itens === 2 && par.atraso_br_dias === 6 && par.fonte_original === fora.id && par.fonte_br === daqui.id, JSON.stringify({ r1, r2, par }));
  }

  /* As travas. */
  await soEstas();
  rede = fingirRede({ novosPorFonte: 25, rodada: 2, agora });
  const lidasHoje = (await consumoDoDia(db)).lidas;
  const apertada = await coletar(env(db, { TETO_LEITURA_DIA: String(lidasHoje + 300) }));
  rede.desfazer();
  conferir(`teto da execução: para no meio (${apertada.leitura.lidas} lidas, sobravam 300) e diz por quê`, apertada.parou !== null && /teto da execucao/.test(apertada.parou) && apertada.leitura.lidas < 300 + 200, JSON.stringify(apertada));
  conferir('  e mesmo assim a conta do dia fecha', (await consumoDoDia(db)).lidas === lidasHoje + apertada.leitura.lidas);

  rede = fingirRede({ novosPorFonte: 25, rodada: 3, agora });
  const noTeto = await coletar(env(db, { TETO_LEITURA_DIA: '1000' }));
  conferir('teto do dia estourado: o coletor não roda e não vai à rede', noTeto.parou !== null && /teto do dia/.test(noTeto.parou) && rede.pedidos.length === 0 && noTeto.leitura.consultas === 0, JSON.stringify(noTeto));
  rede.desfazer();

  let recalculou = false;
  await comInstantaneo(env(db), 'teste-teto', 60, async () => 1, { agora });
  const noTetoPagina = await comInstantaneo(env(db, { TETO_LEITURA_DIA: '1000' }), 'teste-teto', 60, async () => { recalculou = true; return 2; }, { agora: agora + 120_000 });
  conferir('teto do dia estourado: a página serve o valor anterior e não recalcula', !recalculou && noTetoPagina.valor === 1 && !noTetoPagina.fresco);

  const h = comHodometro(db, { teto: 10 });
  await h.db.prepare(`SELECT COUNT(*) FROM fonte`).first();
  let barrou = false;
  await h.db.prepare(`SELECT 1`).first().catch((e) => (barrou = e instanceof TetoDeLeitura));
  conferir('o hodômetro barra a consulta seguinte ao teto', barrou && h.leitura.consultas === 1);
}

await b.fechar();

/* ------------------------------------------------------------ banco sem a migração 011 */
console.log('\n— banco que ainda não recebeu a migração 011 (código publicado antes dela)');
{
  const velho = await abrirBanco({ semMigracoesNovas: true });
  const rede = fingirRede({ novosPorFonte: 25, rodada: 1 });
  const r = await coletar(env(velho.db));
  conferir('o coletor não roda, não vai à rede e diz o que falta', r.parou !== null && /migracao 011/.test(r.parou) && rede.pedidos.length === 0 && r.novos === 0, JSON.stringify(r));
  rede.desfazer();
  const v = await banco.vitrine(env(velho.db)).catch(() => null);
  const a = await banco.listarAgenda(env(velho.db), {}, 3).catch(() => null);
  conferir('as páginas calculam direto e seguem no ar', v !== null && a !== null && a.length > 0);
  let semTabela = false;
  await registrarConsumo(velho.db, 'paginas', { lidas: 1, escritas: 0, consultas: 1 }).catch(() => (semTabela = true));
  conferir('e a conta do dia acusa a falta da tabela em vez de fingir', semTabela && diaDeHoje(0) === '1970-01-01');
  await velho.fechar();
}

/* --------------------------------------------------------------- resultado */
console.log(`
${ok} ok · ${falhou} falha(s)`);
if (falhou > 0) process.exit(1);
