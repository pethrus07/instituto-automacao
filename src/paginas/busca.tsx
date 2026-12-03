/**
 * /busca — procurar no que o Instituto já publicou.
 *
 * Formulário comum (GET, sem JavaScript) sobre o conteúdo compilado: não lê o
 * banco. A regra da busca está em src/busca.ts. A página não entra no índice
 * dos buscadores nem no cache da borda (cada consulta seria uma chave).
 */
import { Documento } from '../ui/Documento';
import { PecaLinha, Secao, Vazio } from '../ui/pecas';
import { buscar } from '../busca';
import { recentes, todas } from '../conteudo';
import { novaApp, pagina } from './app';

export const busca = novaApp();

/** O campo de busca. Também vai na página 404, onde quem errou o endereço precisa dele. */
export const CampoDeBusca = (p: { valor?: string }) => (
  <form action="/busca" method="get" role="search" class="lista__linha" style="max-width: var(--measure)">
    <label class="u-visually-hidden" for="q">
      Buscar no Instituto
    </label>
    <input class="campo" id="q" type="search" name="q" value={p.valor ?? ''} maxlength={200} placeholder="robô, inversor, OPC UA..." required />
    <button class="botao-acao" type="submit">
      Buscar
    </button>
  </form>
);

busca.get('/busca', (c) => {
  const consulta = (c.req.query('q') ?? '').trim().slice(0, 200);
  const achados = consulta ? buscar(todas(), consulta, 30) : [];
  const n = achados.length;

  c.header('Cache-Control', 'private, max-age=60');
  return c.html(
    pagina(
      <Documento
        titulo={consulta ? `Busca: ${consulta}` : 'Busca'}
        descricao="Procure nas notícias, nos artigos, nos relatórios e no Giro do Instituto Automação."
        url={`${c.env.SITE_URL}/busca`}
        naoIndexar
      >
        <header class="cabeca-secao" style="padding-block-end: 0">
          <h1>Busca</h1>
          <CampoDeBusca valor={consulta} />
          {consulta && n > 0 && (
            <p class="u-muted" role="status">
              {n === 30 ? 'Os 30 textos mais próximos de' : n === 1 ? '1 texto encontrado para' : `${n} textos encontrados para`} “{consulta}”.
            </p>
          )}
        </header>

        {!consulta ? (
          <section class="bloco">
            <Secao titulo="Os mais recentes" acao={{ texto: 'todas as notícias', href: '/noticias' }} />
            {recentes(5).map((p) => (
              <PecaLinha peca={p} />
            ))}
          </section>
        ) : n === 0 ? (
          <div role="status">
            <Vazio titulo={`Nada encontrado para “${consulta}”.`}>
              Tente uma palavra só, ou o nome da empresa ou da tecnologia. Você também pode ver as{' '}
              <a href="/noticias">notícias</a>, os <a href="/artigos">artigos</a> e o <a href="/glossario">glossário</a>.
            </Vazio>
          </div>
        ) : (
          <section class="bloco bloco--curto">
            <h2 class="u-visually-hidden">Resultados</h2>
            {achados.map((a) => (
              <PecaLinha peca={a.peca} />
            ))}
          </section>
        )}
      </Documento>,
    ),
  );
});
