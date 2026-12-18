/**
 * Teste da busca do site (src/busca.ts) — sem Worker, sem banco.
 *
 *   npm test
 */
import { buscar, palavrasDe, semAcento } from '../src/busca.ts';
import type { Peca } from '../src/conteudo/tipos.ts';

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

const peca = (slug: string, titulo: string, lead: string, corpo: string, data: string, fonte?: string) =>
  ({ slug, titulo, lead, corpo, data, secao: 'noticias', fonte: fonte ? { nome: fonte, url: 'https://exemplo.com' } : undefined }) as unknown as Peca;

const PECAS = [
  peca('robo-solda', 'Robô de solda chega à linha de montagem', 'A célula troca de ferramenta sozinha.', 'O inversor de frequência foi mantido.', '2026-10-01', 'Automation World'),
  peca('inversor', 'Inversor novo corta o consumo do motor', 'Economia medida em bancada.', 'Sem relação com o resto.', '2026-11-01'),
  peca('clp', 'CLP ganha OPC UA de fábrica', 'O controlador fala com o chão de fábrica.', 'Um robô aparece só aqui no corpo, ao lado do inversor.', '2026-11-20'),
  peca('feira', 'Feira de Hannover abre inscrições', 'A agenda de 2027.', 'Nada de máquina.', '2026-09-01'),
];
const slugs = (consulta: string, limite?: number) => buscar(PECAS, consulta, limite).map((a) => a.peca.slug);

conferir('acento e maiúscula não contam', semAcento('Automação É AÇÃO'), 'automacao e acao');
conferir('a consulta vira palavras de duas letras ou mais, sem repetir', palavrasDe('  Robô, o robô e a SOLDA!  '), ['robo', 'solda']);
conferir('consulta só de pontuação não tem palavra', palavrasDe('?? — !'), []);
conferir('no máximo oito palavras', palavrasDe('aa bb cc dd ee ff gg hh ii jj').length, 8);

conferir('"robo" acha "Robô": título antes de corpo', slugs('robo'), ['robo-solda', 'clp']);
conferir('"ROBÔ" acha a mesma coisa', slugs('ROBÔ'), ['robo-solda', 'clp']);
conferir('todas as palavras precisam aparecer', slugs('robo inversor'), ['robo-solda', 'clp']);
conferir('  e a que não tem uma delas fica de fora', slugs('robo feira'), []);
conferir('no empate de pontos, o mais novo primeiro', slugs('fabrica'), ['clp']);
conferir('título pesa mais que corpo', slugs('inversor'), ['inversor', 'clp', 'robo-solda']);
conferir('o nome da fonte também é procurado', slugs('automation world'), ['robo-solda']);
conferir('começo de palavra basta: "robot" acha "robótica"', buscar([peca('x', 'A robótica do ano', '', '', '2026-01-01')], 'robot').length, 1);
conferir('consulta vazia não devolve nada', slugs(''), []);
conferir('palavra de uma letra não busca', slugs('a'), []);
conferir('o limite corta a lista', slugs('inversor', 2), ['inversor', 'clp']);

console.log(`
${ok} ok · ${falhou} falha(s)`);
if (falhou > 0) process.exit(1);
