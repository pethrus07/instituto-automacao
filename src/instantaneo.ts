/**
 * O instantâneo: o resultado pronto do que é caro de calcular, guardado no
 * próprio D1 (tabela `instantaneo`, migração 011).
 *
 * A página lê UMA linha. A consulta cara roda de novo só quando o prazo
 * vence, e uma vez só, não importa quantas visitas cheguem nem por quantos
 * pontos da borda. É o que faltava em 26/11/2026: o cache da borda é por
 * cidade e por endereço, então robô vindo de vários lugares, ou qualquer
 * endereço com `?x=1`, refazia a consulta de 406 mil linhas a cada pedido.
 *
 * Quatro garantias, cada uma com teste em scripts/testar-banco.ts:
 *
 *   1. Dentro do prazo, custa uma linha lida.
 *   2. Vencido, recalcula UMA vez: quem chega enquanto outro recalcula recebe
 *      o valor anterior (a coluna `tentativa_em` marca quem começou).
 *   3. Se o recálculo falha, ou se o site já passou do teto de leitura do
 *      dia, serve o valor anterior. Dado velho é melhor que página fora do ar
 *      e muito melhor que conta derrubada.
 *   4. Sem a tabela (código publicado antes da migração), calcula direto e
 *      segue: nada quebra por ordem de deploy.
 *
 * O que o recálculo lê entra na conta do dia como 'paginas' (src/hodometro.ts).
 */
import { comHodometro, consumoDoDia, registrarConsumo, tetoDoDia, TetoDeLeitura } from './hodometro.ts';

export type Banco = { DB: D1Database; TETO_LEITURA_DIA?: string };

export type Guardado<T> = {
  valor: T;
  /** quando foi calculado, em milissegundos (Date.now()) */
  geradoEm: number;
  /** false = passou do prazo e está sendo servido assim mesmo */
  fresco: boolean;
};

/** Quanto tempo um recálculo em andamento segura os outros pedidos. */
const ESPERA_ENTRE_TENTATIVAS_MS = 60_000;

type Linha = { json: string; gerado_em: number; tentativa_em: number | null };

export async function comInstantaneo<T>(
  env: Banco,
  chave: string,
  validadeSeg: number,
  calcular: (db: D1Database) => Promise<T>,
  opcoes: {
    agora?: number;
    /** quem chama já confere o teto e já soma o que lê (o coletor): não conferir nem somar de novo */
    semConta?: boolean;
  } = {},
): Promise<Guardado<T>> {
  const db = env.DB;
  const agora = opcoes.agora ?? Date.now();

  let linha: Linha | null = null;
  let temTabela = true;
  try {
    linha = await db.prepare(`SELECT json, gerado_em, tentativa_em FROM instantaneo WHERE chave = ?1`).bind(chave).first<Linha>();
  } catch (e) {
    // "no such table": a migração 011 ainda não rodou neste banco. Qualquer
    // outro erro de leitura é o banco fora do ar, e sobe para quem chamou.
    if (!/no such table/i.test(String((e as Error)?.message ?? e))) throw e;
    temTabela = false;
  }

  const anterior = linha ? ({ valor: JSON.parse(linha.json) as T, geradoEm: linha.gerado_em, fresco: false } satisfies Guardado<T>) : null;
  if (anterior && agora - anterior.geradoEm < validadeSeg * 1000) return { ...anterior, fresco: true };

  if (!temTabela) return { valor: await calcular(db), geradoEm: agora, fresco: true };

  /* Venceu. Um pedido só recalcula; os outros levam o valor anterior. */
  if (anterior) {
    const vez = await db
      .prepare(`UPDATE instantaneo SET tentativa_em = ?2 WHERE chave = ?1 AND (tentativa_em IS NULL OR tentativa_em < ?3)`)
      .bind(chave, agora, agora - ESPERA_ENTRE_TENTATIVAS_MS)
      .run();
    if ((vez.meta?.changes ?? 0) === 0) return anterior;
  }

  try {
    if (!opcoes.semConta) {
      const teto = tetoDoDia(env);
      const consumo = await consumoDoDia(db, agora);
      if (consumo.lidas >= teto) throw new TetoDeLeitura(consumo.lidas, teto);
    }

    const medido = comHodometro(db);
    const valor = await calcular(medido.db);
    await db
      .prepare(
        `INSERT INTO instantaneo (chave, json, gerado_em, tentativa_em) VALUES (?1, ?2, ?3, NULL)
         ON CONFLICT (chave) DO UPDATE SET json = excluded.json, gerado_em = excluded.gerado_em, tentativa_em = NULL`,
      )
      .bind(chave, JSON.stringify(valor), agora)
      .run();
    if (!opcoes.semConta) await registrarConsumo(db, 'paginas', medido.leitura, agora);
    return { valor, geradoEm: agora, fresco: true };
  } catch (e) {
    // o teto da EXECUÇÃO de quem chamou (o coletor) não é falha do cálculo: sobe
    if (!anterior || (opcoes.semConta && e instanceof TetoDeLeitura)) throw e;
    console.warn(`[instantaneo] ${chave}: servindo o valor de ${new Date(anterior.geradoEm).toISOString()} porque o recalculo falhou:`, e);
    return anterior;
  }
}
