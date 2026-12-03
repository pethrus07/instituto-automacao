/**
 * A página de quando algo quebra: diz o que houve, o que continua funcionando
 * e quando tentar de novo. Entra no lugar do "Internal Server Error" em texto
 * puro que a capa devolvia quando o banco falhava (medido em 29/11/2026).
 *
 * É 503 com Retry-After, não 500: quase sempre é o banco fora do ar ou no
 * teto, e passa. Buscador que recebe 503 volta depois; com 200 ele guardaria
 * a página de erro no lugar da verdadeira.
 *
 * Nada aqui consulta banco: notícia, artigo, relatório e Giro vêm do conteúdo
 * compilado e seguem abertos, e é para eles que a página aponta.
 *
 * `semCair` é o outro lado: para a página cujo conteúdo principal NÃO depende
 * do banco (a capa). Ela segue no ar sem o bloco que falhou, marcada para o
 * cache não guardar a versão incompleta por cima da boa.
 */
import type { Context } from 'hono';
import { Documento } from '../ui/Documento';
import { CABECALHO_DEGRADADA } from '../cache';
import { PecaLinha, Secao } from '../ui/pecas';
import { recentes } from '../conteudo';
import { pagina, type Ambiente } from './app';

export function foraDoAr(erro: Error, c: Context<Ambiente>) {
  console.error(`[erro] ${c.req.method} ${new URL(c.req.url).pathname}:`, erro);
  const ultimas = recentes(3);
  c.header('Retry-After', '300');
  c.header('Cache-Control', 'no-store');
  // quem pede dado (a pauta, lida por script) recebe dado, não página
  if (new URL(c.req.url).pathname.endsWith('.json')) {
    return c.json({ erro: 'fora do ar por um instante; o banco de dados nao respondeu', tentar_em_segundos: 300 }, 503);
  }
  return c.html(
    pagina(
      <Documento titulo="Página fora do ar por um instante" naoIndexar>
        <header class="cabeca-secao">
          <span class="kicker">Erro 503</span>
          <h1>Esta página está fora do ar por um instante</h1>
          <p class="cabeca-secao__lead">
            O que ela mostra vem do nosso banco de dados, que não respondeu agora. Costuma voltar em poucos
            minutos. As notícias, os artigos e os relatórios continuam abertos.
          </p>
          <p style="display: flex; flex-wrap: wrap; gap: var(--space-s)">
            <a class="botao-acao" href={new URL(c.req.url).pathname}>
              Tentar de novo
            </a>
            <a class="botao-secundario" href="/">
              Ir para a capa
            </a>
          </p>
        </header>
        {ultimas.length > 0 && (
          <section class="bloco">
            <Secao titulo="Enquanto isso" acao={{ texto: 'todas as notícias', href: '/noticias' }} />
            {ultimas.map((p) => (
              <PecaLinha peca={p} />
            ))}
          </section>
        )}
      </Documento>,
    ),
    503,
  );
}

/**
 * Lê do banco sem deixar a página cair. Se a leitura falha, devolve a
 * `reserva` e marca a resposta como degradada: não entra no cache, e o cache
 * serve a última boa no lugar quando tem uma (src/cache.ts).
 */
export async function semCair<T>(c: Context<Ambiente>, oQue: string, ler: () => Promise<T>, reserva: T): Promise<T> {
  try {
    return await ler();
  } catch (e) {
    console.error(`[banco] ${oQue} falhou em ${new URL(c.req.url).pathname}; a pagina segue sem esse bloco:`, e);
    c.header(CABECALHO_DEGRADADA, '1');
    return reserva;
  }
}
