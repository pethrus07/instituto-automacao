/**
 * O hodômetro do D1: conta as linhas que cada consulta leu e escreveu, e
 * barra a próxima consulta quando o teto estoura.
 *
 * Existe por causa de 26/11/2026: o banco deste site leu 13 milhões de linhas
 * num dia e derrubou a conta Cloudflare, que é dividida com sistema de
 * cliente. O teto do D1 é por CONTA, não por banco, e ninguém aqui estava
 * contando. O D1 devolve `meta.rows_read` em toda consulta; este arquivo só
 * soma o que ele já diz.
 *
 * Embrulha o `D1Database` e devolve outro com a mesma interface, então o
 * código que consulta não muda: recebe um banco e usa. Serve a três coisas:
 *
 *   · o coletor roda com teto por execução (src/coletor/index.ts);
 *   · o que as páginas recalculam entra na conta do dia (src/instantaneo.ts);
 *   · os testes medem cada consulta quente e reprovam se ela encarecer
 *     (scripts/testar-banco.ts).
 *
 * ⚠️ O teto é conferido ANTES de cada consulta, não durante: a consulta que
 * passa do teto termina, a seguinte não começa. O estouro máximo é o custo de
 * uma consulta, e é por isso que consulta nenhuma aqui pode varrer tabela.
 */

export type Leitura = {
  /** linhas lidas, somadas de `meta.rows_read` */
  lidas: number;
  /** linhas escritas, somadas de `meta.rows_written` (índice conta) */
  escritas: number;
  /** quantas consultas foram ao banco */
  consultas: number;
};

/** Lançado no lugar da consulta que passaria do teto. Quem chama decide o que fazer. */
export class TetoDeLeitura extends Error {
  readonly lidas: number;
  readonly teto: number;
  constructor(lidas: number, teto: number) {
    super(`teto de leitura do D1: ${lidas} linhas lidas, o teto é ${teto}`);
    this.name = 'TetoDeLeitura';
    this.lidas = lidas;
    this.teto = teto;
  }
}

type Opcoes = {
  /** linhas lidas a partir das quais a próxima consulta é recusada */
  teto?: number;
  /** chamado depois de cada consulta, com o SQL e o que ela custou (os testes usam) */
  aoMedir?: (sql: string, lidas: number, escritas: number) => void;
};

type Meta = { rows_read?: number; rows_written?: number } | undefined;

export function comHodometro(db: D1Database, opcoes: Opcoes = {}): { db: D1Database; leitura: Leitura } {
  const leitura: Leitura = { lidas: 0, escritas: 0, consultas: 0 };
  /** o comando embrulhado → o original, para o `batch` desembrulhar */
  const originais = new WeakMap<object, { comando: D1PreparedStatement; sql: string }>();

  const conferirTeto = () => {
    if (opcoes.teto !== undefined && leitura.lidas >= opcoes.teto) throw new TetoDeLeitura(leitura.lidas, opcoes.teto);
  };

  const somar = (sql: string, meta: Meta) => {
    const lidas = meta?.rows_read ?? 0;
    const escritas = meta?.rows_written ?? 0;
    leitura.lidas += lidas;
    leitura.escritas += escritas;
    leitura.consultas++;
    opcoes.aoMedir?.(sql, lidas, escritas);
  };

  const embrulhar = (comando: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const medido = {
      bind: (...valores: unknown[]) => embrulhar(comando.bind(...valores), sql),
      async all<T = Record<string, unknown>>() {
        conferirTeto();
        const r = await comando.all<T>();
        somar(sql, r.meta as Meta);
        return r;
      },
      async run<T = Record<string, unknown>>() {
        conferirTeto();
        const r = await comando.run<T>();
        somar(sql, r.meta as Meta);
        return r;
      },
      /* `first()` do D1 não devolve `meta`. Passa por `all()`, que devolve, e
         entrega a primeira linha: o banco executa a mesma consulta. */
      async first<T = Record<string, unknown>>(coluna?: string) {
        conferirTeto();
        const r = await comando.all<Record<string, unknown>>();
        somar(sql, r.meta as Meta);
        const linha = r.results?.[0] ?? null;
        if (linha === null) return null;
        return (coluna === undefined ? linha : (linha[coluna] ?? null)) as T | null;
      },
      /* `raw()` também não devolve `meta`: passa direto e conta só a consulta.
         Nada em src/ usa; fica para a interface ficar inteira. */
      async raw(...args: unknown[]) {
        conferirTeto();
        leitura.consultas++;
        return (comando.raw as (...a: unknown[]) => Promise<unknown>)(...args);
      },
    };
    originais.set(medido, { comando, sql });
    return medido as unknown as D1PreparedStatement;
  };

  const medido = {
    prepare: (sql: string) => embrulhar(db.prepare(sql), sql),
    async batch<T = unknown>(comandos: D1PreparedStatement[]) {
      conferirTeto();
      const pares = comandos.map((c) => originais.get(c) ?? { comando: c, sql: '(lote)' });
      const resultados = await db.batch<T>(pares.map((p) => p.comando));
      resultados.forEach((r, i) => somar(pares[i]!.sql, r.meta as Meta));
      return resultados;
    },
    exec: (sql: string) => db.exec(sql),
  };

  return { db: medido as unknown as D1Database, leitura };
}

/* ------------------------------------------------------------ a conta do dia
 * O teto do D1 é diário e por conta. A tabela `consumo_dia` (migração 011)
 * guarda quanto ESTE site já leu hoje, somado execução por execução. Quem
 * gasta de verdade (o coletor e o recálculo das páginas) confere a soma antes
 * de trabalhar e para quando ela passa do teto.
 */

/**
 * O teto diário de leitura deste site, em linhas. Um quinto do teto grátis da
 * conta (5 milhões por dia), para sobrar para os outros sistemas que moram
 * nela. O valor de cada ambiente vem de `TETO_LEITURA_DIA`, no wrangler.toml.
 */
export const TETO_PADRAO_DIA = 1_000_000;

export function tetoDoDia(env: { TETO_LEITURA_DIA?: string }): number {
  const n = Number(env.TETO_LEITURA_DIA);
  return Number.isFinite(n) && n > 0 ? n : TETO_PADRAO_DIA;
}

/** O dia como a Cloudflare conta: UTC. */
export const diaDeHoje = (agora = Date.now()): string => new Date(agora).toISOString().slice(0, 10);

export type Consumo = { dia: string; lidas: number; escritas: number; porQuem: Record<string, number> };

/**
 * Quanto o site já leu hoje. Lê no máximo duas linhas.
 *
 * ⚠️ Lança se a tabela não existe (migração 011 pendente). Quem chama decide:
 * o coletor não roda sem ela; a página segue sem a conta.
 */
export async function consumoDoDia(db: D1Database, agora = Date.now()): Promise<Consumo> {
  const dia = diaDeHoje(agora);
  const { results } = await db
    .prepare(`SELECT quem, linhas_lidas, linhas_escritas FROM consumo_dia WHERE dia = ?1`)
    .bind(dia)
    .all<{ quem: string; linhas_lidas: number; linhas_escritas: number }>();
  const c: Consumo = { dia, lidas: 0, escritas: 0, porQuem: {} };
  for (const l of results ?? []) {
    c.lidas += l.linhas_lidas;
    c.escritas += l.linhas_escritas;
    c.porQuem[l.quem] = l.linhas_lidas;
  }
  return c;
}

/** Soma uma execução na conta do dia. Uma linha escrita. */
export async function registrarConsumo(db: D1Database, quem: 'coletor' | 'paginas', leitura: Leitura, agora = Date.now()): Promise<void> {
  if (leitura.consultas === 0) return;
  await db
    .prepare(
      `INSERT INTO consumo_dia (dia, quem, linhas_lidas, linhas_escritas, vezes) VALUES (?1, ?2, ?3, ?4, 1)
       ON CONFLICT (dia, quem) DO UPDATE SET
         linhas_lidas = linhas_lidas + excluded.linhas_lidas,
         linhas_escritas = linhas_escritas + excluded.linhas_escritas,
         vezes = vezes + 1`,
    )
    .bind(diaDeHoje(agora), quem, leitura.lidas, leitura.escritas)
    .run();
}
