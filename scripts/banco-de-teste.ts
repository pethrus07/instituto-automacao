/**
 * Um D1 de verdade, em memória, para teste e medição.
 *
 * É o mesmo motor que o `wrangler dev` usa (miniflare), aberto pela API do
 * próprio wrangler, sem tocar no banco local de `.wrangler/` nem em produção.
 * Ele devolve `meta.rows_read` igual ao D1 publicado, e é isso que deixa medir
 * o custo de uma consulta antes de ela ir ao ar.
 *
 * O banco nasce do mesmo jeito que o `npm run db:zero`: schema, sementes e as
 * migrações que o schema não traz. Migração nova (011 em diante) entra
 * sozinha, então toda migração futura já roda em teste.
 *
 * `semear()` enche o banco com volume parecido com o da produção em 26/11/2026
 * (cerca de 10 mil itens e 8 mil assuntos), porque consulta ruim só aparece
 * com volume: em banco de 20 linhas toda varredura parece barata.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { tokensDe } from '../src/coletor/assunto.ts';

const RAIZ = join(dirname(fileURLToPath(import.meta.url)), '..');

/** O que o `db:zero` aplica antes das migrações numeradas de 011 em diante. */
const BASE = [
  'schema.sql',
  'fontes.sql',
  'vozes.sql',
  'seed.sql',
  'migracoes/007-agrupamento-por-token.sql',
  'migracoes/008-papel-da-fonte.sql',
  'migracoes/010-fontes-do-setor.sql',
];

/**
 * Separa um arquivo .sql em comandos.
 *
 * O `exec` do D1 trata cada LINHA como um comando, e os nossos arquivos têm
 * comando de várias linhas. Então o corte é feito aqui, no ponto e vírgula que
 * está fora de texto entre aspas e fora de comentário.
 */
export function separarSql(sql: string): string[] {
  const comandos: string[] = [];
  let atual = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j++;
      }
      atual += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ';') {
      if (atual.trim()) comandos.push(atual.trim());
      atual = '';
      i++;
      continue;
    }
    atual += c;
    i++;
  }
  if (atual.trim()) comandos.push(atual.trim());
  return comandos;
}

async function aplicar(db: D1Database, arquivo: string): Promise<void> {
  const comandos = separarSql(readFileSync(join(RAIZ, arquivo), 'utf8'));
  for (let i = 0; i < comandos.length; i += 40) {
    await db.batch(comandos.slice(i, i + 40).map((c) => db.prepare(c)));
  }
}

export type BancoDeTeste = { db: D1Database; fechar: () => Promise<void> };

/**
 * Abre um banco vazio e monta o esquema.
 *
 * `semMigracoesNovas: true` para na 010, que é o banco como estava em
 * produção em 26/11/2026: serve para medir o "antes" de uma migração.
 */
export async function abrirBanco(opcoes: { semMigracoesNovas?: boolean } = {}): Promise<BancoDeTeste> {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: join(RAIZ, 'wrangler.toml'), persist: false });
  const db = proxy.env.DB;
  for (const arquivo of BASE) await aplicar(db, arquivo);
  if (!opcoes.semMigracoesNovas) {
    const novas = readdirSync(join(RAIZ, 'migracoes'))
      .filter((f) => /^\d{3}-.+\.sql$/.test(f) && Number(f.slice(0, 3)) >= 11)
      .sort();
    for (const f of novas) await aplicar(db, `migracoes/${f}`);
  }
  return { db, fechar: () => proxy.dispose() };
}

/* ------------------------------------------------------------ o volume */

/** Gerador com semente: o mesmo banco em toda execução, senão a medida não se compara. */
function sorteio(semente: number): () => number {
  let a = semente >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Palavras do ramo, das mais comuns para as menos: a distribuição é torta de
   propósito, como em título de verdade, para o índice de tokens ter palavra
   que aparece em milhares de assuntos e nome que aparece em três. */
const COMUNS = ['automation', 'robot', 'robots', 'industrial', 'launches', 'announces', 'system', 'control', 'platform', 'manufacturing', 'software', 'factory', 'machine', 'sensor', 'drive', 'motion', 'safety', 'network', 'digital', 'energy', 'process', 'controller', 'solution', 'partner', 'market', 'production', 'vision', 'cobot', 'gripper', 'servo'];
const MARCAS = ['Siemens', 'Rockwell', 'Fanuc', 'Kuka', 'Yaskawa', 'Omron', 'Beckhoff', 'Festo', 'Schneider', 'Mitsubishi', 'Emerson', 'Honeywell', 'Bosch', 'Keyence', 'Cognex', 'Teradyne', 'Nvidia', 'Phoenix', 'Pilz', 'Turck', 'Balluff', 'Wago', 'Lenze', 'Danfoss', 'Endress', 'Yokogawa', 'Advantech', 'Moxa', 'Igus', 'Schunk', 'Stäubli', 'Comau', 'Doosan', 'Hyundai', 'Kawasaki', 'Denso', 'Epson', 'Nachi', 'Techman', 'Franka'];

function titulo(r: () => number, n: number): string {
  const palavras: string[] = [];
  const quantas = 5 + Math.floor(r() * 4);
  for (let i = 0; i < quantas; i++) {
    // quadrado do sorteio: as primeiras da lista saem muito mais
    palavras.push(COMUNS[Math.floor(r() * r() * COMUNS.length)]!);
  }
  const marca = MARCAS[Math.floor(r() * MARCAS.length)]!;
  // um nome raro e um código raro por título: é o que o agrupamento usa de âncora
  const raro = `Modelo${Math.floor(r() * 4000)}`;
  const codigo = `x${1000 + (n % 9000)}`;
  palavras.splice(1, 0, marca, raro);
  palavras.push(codigo);
  return palavras.join(' ');
}

export type Volume = { itens: number; assuntos: number; tokens: number; fontes: number };

/**
 * Enche o banco: `itens` itens espalhados em `dias` dias, nas fontes que as
 * sementes já criaram. Cerca de 15% dos itens entram num assunto que já
 * existe (repercussão), o resto abre assunto novo: a proporção de produção
 * (9.912 itens para 8.421 assuntos).
 */
export async function semear(db: D1Database, opcoes: { itens?: number; dias?: number; semente?: number; agora?: number } = {}): Promise<Volume> {
  const total = opcoes.itens ?? 10_000;
  const dias = opcoes.dias ?? 90;
  const agora = opcoes.agora ?? Date.now();
  const r = sorteio(opcoes.semente ?? 2611);

  const { results: fontes } = await db
    .prepare(`SELECT id, idioma, pais, tipo FROM fonte WHERE ativo = 1 AND url_feed IS NOT NULL`)
    .all<{ id: string; idioma: string; pais: string; tipo: string }>();
  if (!fontes?.length) throw new Error('banco sem fonte ativa: as sementes não rodaram');
  const estrangeiras = fontes.filter((f) => f.pais !== 'BR' && f.tipo !== 'forum' && f.tipo !== 'social');

  type Linha = unknown[];
  const itens: Linha[] = [];
  const assuntos: Linha[] = [];
  const tokens: Linha[] = [];
  const abertos: { id: string; publicado: string }[] = [];

  for (let n = 0; n < total; n++) {
    // mais itens perto de hoje não: espalhado por igual, como um coletor que nunca parou
    const quando = new Date(agora - r() * dias * 86_400_000).toISOString();
    const colhido = quando.slice(0, 19).replace('T', ' ');
    const f = fontes[Math.floor(r() * fontes.length)]!;
    const t = titulo(r, n);
    const id = `i-${n.toString(16).padStart(8, '0')}`;
    let assuntoId: string;

    if (abertos.length > 0 && r() < 0.15) {
      assuntoId = abertos[Math.floor(r() * Math.min(abertos.length, 200))]!.id;
    } else {
      assuntoId = `a-${n.toString(16).padStart(8, '0')}`;
      const fora = estrangeiras[Math.floor(r() * estrangeiras.length)] ?? f;
      const comMencao = r() < 0.05;
      assuntos.push([assuntoId, t, `chave-${n}`, 'industria', quando, fora.id, comMencao ? quando : null, comMencao ? f.id : null, comMencao ? Math.floor(r() * 20) : null, colhido]);
      abertos.unshift({ id: assuntoId, publicado: quando });
      for (const tok of tokensDe(t)) tokens.push([tok.token, assuntoId, tok.forte ? 1 : 0]);
    }
    itens.push([id, f.id, assuntoId, t, `https://exemplo.invalid/${n}`, `https://exemplo.invalid/${n}`, f.idioma, quando, colhido]);
  }

  /* Um `exec` com o SQL inteiro, valores escritos no texto: cada chamada pelo
     proxy do wrangler é uma ida e volta ao motor, e comando a comando os 90
     mil registros levavam minutos. O `exec` do D1 separa comandos por linha,
     então cada INSERT vai numa linha só e bem abaixo do limite de 100 KB. */
  const literal = (v: unknown): string => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''").replace(/\s+/g, ' ')}'`);
  const inserir = async (tabela: string, colunas: string, linhas: Linha[]) => {
    const POR_COMANDO = 150;
    const POR_CHAMADA = 20;
    const comandos: string[] = [];
    for (let i = 0; i < linhas.length; i += POR_COMANDO) {
      const valores = linhas.slice(i, i + POR_COMANDO).map((l) => `(${l.map(literal).join(',')})`).join(',');
      comandos.push(`INSERT OR IGNORE INTO ${tabela} (${colunas}) VALUES ${valores};`);
    }
    for (let i = 0; i < comandos.length; i += POR_CHAMADA) await db.exec(comandos.slice(i, i + POR_CHAMADA).join(String.fromCharCode(10)));
  };

  await inserir('assunto', 'id, rotulo, chave, nucleo, publicado_original, fonte_original, primeira_mencao_br, fonte_br, atraso_br_dias, criado_em', assuntos);
  await inserir('assunto_token', 'token, assunto_id, forte', tokens);
  await inserir('item', 'id, fonte_id, assunto_id, titulo, url, url_canonica, idioma, publicado_fonte, coletado_em', itens);

  return { itens: itens.length, assuntos: assuntos.length, tokens: tokens.length, fontes: fontes.length };
}

/* ------------------------------------------------------------ a rede de mentira */

function numeroDe(texto: string): number {
  let h = 5381;
  for (let i = 0; i < texto.length; i++) h = ((h << 5) + h + texto.charCodeAt(i)) >>> 0;
  return h;
}

/**
 * Troca o `fetch` por um que responde sem rede: `robots.txt` liberado e um
 * feed RSS de 25 entradas por fonte. As primeiras `novosPorFonte` entradas
 * mudam a cada `rodada` (são as novidades); as outras são sempre as mesmas,
 * como num feed de verdade, em que quase tudo já foi colhido.
 *
 * Devolve os endereços pedidos e o `desfazer`, que devolve o `fetch` real.
 */
export function fingirRede(opcoes: {
  novosPorFonte: number;
  rodada: number;
  agora?: number;
  falhar?: (url: string) => boolean;
  /** resposta própria para um endereço (um feed escrito à mão); null = segue o padrão */
  responder?: (url: string) => string | null;
}): { pedidos: string[]; desfazer: () => void } {
  const real = globalThis.fetch;
  const pedidos: string[] = [];
  const agora = opcoes.agora ?? Date.now();

  globalThis.fetch = (async (entrada: RequestInfo | URL) => {
    const url = typeof entrada === 'string' ? entrada : entrada instanceof URL ? entrada.toString() : entrada.url;
    pedidos.push(url);
    if (opcoes.falhar?.(url)) return new Response('fora do ar', { status: 503 });
    const u = new URL(url);
    if (u.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { status: 200, headers: { 'content-type': 'text/plain' } });
    const proprio = opcoes.responder?.(url);
    if (proprio) return new Response(proprio, { status: 200, headers: { 'content-type': 'application/rss+xml' } });

    const itens: string[] = [];
    for (let k = 0; k < 25; k++) {
      const marca = k < opcoes.novosPorFonte ? `r${opcoes.rodada}-k${k}` : `fixo-k${k}`;
      const link = `https://${u.hostname}/noticia-${marca}`;
      const n = numeroDe(link);
      const t = titulo(sorteio(n), n);
      itens.push(`<item><title>${t}</title><link>${link}</link><pubDate>${new Date(agora - k * 60_000).toUTCString()}</pubDate><description>Resumo de teste.</description></item>`);
    }
    return new Response(`<?xml version="1.0"?><rss version="2.0"><channel><title>teste</title>${itens.join('')}</channel></rss>`, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
  }) as typeof fetch;

  return { pedidos, desfazer: () => void (globalThis.fetch = real) };
}
