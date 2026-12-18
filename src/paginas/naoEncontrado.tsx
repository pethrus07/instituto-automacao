/**
 * A 404: diz que não existe, não entra no índice, e dá três saídas: buscar,
 * ler o que acabou de sair, ou ir para uma seção.
 */
import type { Context } from 'hono';
import { Documento } from '../ui/Documento';
import { PecaLinha, Secao } from '../ui/pecas';
import { recentes } from '../conteudo';
import { pagina, type Ambiente } from './app';
import { CampoDeBusca } from './busca';

export function naoEncontrado(c: Context<Ambiente>) {
  // Quem pede .json é programa (a redação lê /pauta.json): HTML de 404 só confunde o parser.
  if (new URL(c.req.url).pathname.endsWith('.json')) return c.json({ erro: 'nao encontrado' }, 404);
  const ultimas = recentes(3);
  return c.html(
    pagina(
      <Documento titulo="Não encontrado" naoIndexar>
        <header class="cabeca-secao">
          <span class="kicker">Erro 404</span>
          <h1>Não encontrado</h1>
          <p class="cabeca-secao__lead">
            A página que você procurou não existe, ou ainda não existe. Busque pelo assunto, ou vá para a{' '}
            <a href="/">capa</a>, as <a href="/noticias">notícias</a>, os <a href="/relatorios">relatórios</a> ou a{' '}
            <a href="/agenda">agenda</a>.
          </p>
          <CampoDeBusca />
        </header>
        {ultimas.length > 0 && (
          <section class="bloco">
            <Secao titulo="Acabou de sair" acao={{ texto: 'todas as notícias', href: '/noticias' }} />
            {ultimas.map((p) => (
              <PecaLinha peca={p} />
            ))}
          </section>
        )}
      </Documento>,
    ),
    404,
  );
}
