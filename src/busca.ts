/**
 * A busca do site: sobre o conteúdo compilado, sem banco e sem JavaScript.
 *
 * O site não tinha busca (medido em 03/12/2026: `/busca` dava 404), e com mais
 * de cem textos a única forma de achar um era rolar `/noticias` inteira. Tudo
 * o que se publica já está na memória do Worker (src/conteudo.gerado.ts),
 * então procurar é varrer uma lista: nenhuma linha lida do D1.
 *
 * As regras, que o teste (scripts/testar-busca.ts) trava:
 *   - acento e maiúscula não contam: "robo" acha "Robô";
 *   - todas as palavras da consulta precisam aparecer (no título, na linha de
 *     apoio, na fonte, no autor ou no corpo);
 *   - título pesa mais que linha de apoio, que pesa mais que corpo; no empate,
 *     o mais novo primeiro;
 *   - palavra de uma letra e consulta sem letra nem número não buscam nada.
 */
import type { Peca } from './conteudo/tipos.ts';

/** Minúsculo e sem acento: a forma em que consulta e texto se comparam. */
export function semAcento(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** No máximo oito palavras de duas letras ou mais, sem repetir. */
export function palavrasDe(consulta: string): string[] {
  const vistas = new Set<string>();
  for (const p of semAcento(consulta.slice(0, 200)).split(/[^a-z0-9]+/)) {
    if (p.length >= 2) vistas.add(p);
    if (vistas.size === 8) break;
  }
  return [...vistas];
}

type Campos = { titulo: string; apoio: string; credito: string; corpo: string };

/** O texto de cada peça já sem acento, montado uma vez por instância do Worker. */
const preparadas = new WeakMap<Peca, Campos>();

function camposDe(p: Peca): Campos {
  let c = preparadas.get(p);
  if (!c) {
    c = {
      titulo: semAcento(p.titulo),
      apoio: semAcento(p.lead),
      credito: semAcento(`${p.fonte?.nome ?? ''} ${p.autor ?? ''}`),
      corpo: semAcento(p.corpo),
    };
    preparadas.set(p, c);
  }
  return c;
}

export type Achado = { peca: Peca; pontos: number };

export function buscar(pecas: readonly Peca[], consulta: string, limite = 30): Achado[] {
  const palavras = palavrasDe(consulta);
  if (!palavras.length) return [];
  const achados: Achado[] = [];
  for (const peca of pecas) {
    const c = camposDe(peca);
    let pontos = 0;
    for (const palavra of palavras) {
      const daPalavra = (c.titulo.includes(palavra) ? 5 : 0) + (c.apoio.includes(palavra) ? 3 : 0) + (c.credito.includes(palavra) ? 2 : 0) + (c.corpo.includes(palavra) ? 1 : 0);
      if (!daPalavra) {
        pontos = 0;
        break;
      }
      pontos += daPalavra;
    }
    if (pontos) achados.push({ peca, pontos });
  }
  achados.sort((a, b) => b.pontos - a.pontos || b.peca.data.localeCompare(a.peca.data));
  return achados.slice(0, limite);
}
