# Instituto Automação · roadmap

Fila curta, em ordem. Atualizado em 03/12/2026.
O diário de decisões até esta data (o que era este arquivo, citado como HISTORICO) é interno e fica fora do repositório.
Cada item diz quem destrava: Pedro, sócio ou código.

## Estado em 01/11/2026

- No ar em https://institutoautomacao.com.br desde 28/09/2026, na conta Cloudflare do Pedro.
  O domínio é do sócio.
- Anda sozinho: coleta a cada 15 min (cron do Worker), redação de notícia 1 vez ao dia (15:30)
  (notebook do Pedro, `scripts/redacao-local.ps1`), Giro toda segunda, pauta todo sábado,
  cópia do banco todo domingo e vigia de hora em hora (GitHub Actions).
- Compromisso contratado: máquina rodando até 31/12/2026 (acordo interno).

## Agora

1. **Índice em `item(fonte_id)` e a redação religada** (Pedro/código). **A redação automática
   está PARADA desde 26/11/2026.** Naquele dia o instituto leu 6,9 milhões de linhas no D1 e
   estourou o teto diário do plano grátis, que é por CONTA — derrubando junto o Retífica OS, que
   é sistema de cliente em uso numa oficina. Medido: uma consulta só (`src/db.ts:210`) lê
   **406.433 linhas**, porque conta itens por fonte sem índice em `item(fonte_id)`. O conserto é
   uma linha de migração. Passo a passo, com os números e o que NÃO é o problema, em
   [OTIMIZAR-D1.md](OTIMIZAR-D1.md). Religar só depois de medir a queda.
   **03/12/2026:** o conserto está no ramo `melhorias/2026-12` (migração 011, instantâneo, teto
   de leitura, coletor em lote, chave `COLETOR`), medido local. Falta o deploy na ordem de
   OTIMIZAR-D1.md (Pedro), com o coletor subindo desligado.
   **18/12/2026: passos 1 a 5 de OTIMIZAR-D1.md feitos e medidos.** Cópia de 13/12 baixada
   (`~/Arquivo-projetos/instituto-copias/2026-12-13`); `--base` (001 a 010 conferidas no banco
   antes de marcar; `giro` some de propósito na 005); 011 aplicada; `EXPLAIN` usa
   `idx_item_fonte` e a contagem leu 12.169 linhas (eram ~406 mil); PR #11 no `main`, Publicar
   verde; `/saude` com `coletor: desligado`; QA contra produção só com a meta local de 300 ms.
   ⚠️ Armadilha: rodando `npm run … -- --simular` pelo `cf.ps1` no PowerShell, o `--` some e o
   npm come a flag: o script rodou SEM simular e só não aplicou nada porque a 001 falhou na
   primeira linha. Chamar `node --experimental-strip-types scripts/migrar.ts --env producao
   --simular` direto. **Falta: passo 6 (19/12, consumo do dia abaixo de 300 mil), 7 (religar o
   coletor) e 8 (religar a redação).**
2. **Redação que não depende do notebook ligado** (Pedro). Em 31/10 não houve edição nenhuma
   e em 01/11 só a das 15:30: as tarefas das 07:30 e 15:30 só rodam com o notebook ligado.
   O vigia avisa depois de 2 dias sem notícia. Decidir se basta assim ou se a redação vai para
   outra máquina.
3. **Indexação no Google** (Pedro). Search Console verificado em 16/10; falta conferir se as
   notícias aparecem na busca e enviar o sitemap se ainda não foi.
4. **Panorama nº 1 e dataset com DOI** (código + Pedro), 1ª quinzena de dezembro: ~3 meses de
   base, CSV no Zenodo (CC-BY).
5. **Renegociação com o sócio** até 31/12/2026, chegando com a base, o Panorama e o que a
   redação publicou.

### Revisão geral de 18/12/2026 (Pedro: "top do top", tráfego de verdade, aceita gastar um pouco)

Medido em 18/12 (Lighthouse 13, rastreio das 147 URLs, curl). Técnica forte: celular 96/100/92/100,
computador 100/100/92/100, nenhum link interno quebrado, título e dados estruturados por página.
O que falta é medir, ter o que as pessoas procuram e manter a capa viva. Ordem combinada:

- [x] Migração 011 e o ramo `melhorias/2026-12` no ar (HTTPS forçado, HSTS, `/busca`, 404 que ajuda, itálico).
- [x] Medição: a CSP bloqueava o Web Analytics da Cloudflare; liberado só ele (`f226d33`). Beacon
      conferido num navegador real, sem erro no console. Ler os números a partir de 19/12.
- [ ] Passos 6 a 8 do OTIMIZAR-D1 (acima): consumo, coletor, redação.
- [ ] Capa: o destaque ainda é a XPeng "vai mostrar em 25/11" (envelheceu); volta a andar com a redação.
- [ ] Espaço do parceiro vazio no alto da capa e "Lá fora, hoje" em inglês: **decisão de design do
      Pedro** (o QA exige o espaço com ou sem parceiro), não mexer sem ele.
- [ ] Imagens em WebP/AVIF com largura e altura, cache de 1 ano nas imagens (nomes já têm data),
      `og:image` 1200×630, Newsreader mais leve (132 KB, o maior arquivo da página).
- [ ] Search Console: páginas indexadas e motivos de exclusão, pedir indexação das 10 principais,
      reenviar sitemaps. Painel semanal: cliques, impressões, visitas, inscritos (hoje 1 na lista).
- [ ] Conteúdo que as pessoas procuram: artigos-pilar ("o que é CLP", "ladder", inversor) ligados ao
      glossário, conferindo volume no Planejador do Google Ads antes. **Os textos do Pedro** (método,
      avanços, análises, internet morta) vão para o Instituto (Pedro, 18/12).
- [ ] Página de trilha/curso (modelo Cursa/Edutin: módulos, exercícios, FAQ, `Course`), começando por IoT com o Ware IoT.
- [ ] Isca para a lista (PDF) e o Giro saindo por e-mail de verdade (Brevo/MailerLite grátis até ~1.000);
      trocar o "ainda não enviamos nada" do formulário.
- [ ] Prova social quando houver número medido.
- [ ] Tráfego pago só depois de medição + página de destino + inscrição contando. Faixas por mês:
      R$ 300 (Google Ads cauda longa), R$ 800 (+ Meta), R$ 1.500 (+ YouTube e LinkedIn). CPC é
      suposição; conferir no Planejador. Avaliar em 30 dias; meta inicial de custo por inscrito abaixo de R$ 5.
- Do sócio, **só quando o Pedro levar** (decisão de 18/12: andar bastante antes): material da ProAuto,
  simuladores, lista de cursos, grupo de ~1.000 pessoas, redes, parceiro, ACORDO.md, quem paga a mídia.

## Depois

- **Mais fontes brasileiras que marcam o relógio** (código). Hoje são poucas e elas escrevem
  sobre o Brasil; é o que separa um Panorama com distribuição de um com uma dezena de pares.
- **Ideias do sócio de 05/10** (sócio responde primeiro): artigos de empresas convidadas,
  vídeo de terceiro virando artigo com a assinatura de quem fez, quantos textos por semana,
  preço do artigo feito de vídeo (HISTORICO §2j).
- **Giro contando só o setor**, como a capa (Pedro decide; muda a série a partir da semana
  seguinte; HISTORICO §2k).
- **Primeiro artigo assinado, primeiro parceiro e logo definitiva** (sócio).
- **E-mail `contato@`** com Email Routing e o binding `AVISO` para o aviso de artigo recebido
  (código, quando a zona tiver Email Routing).
- **Homologação**: o `wrangler.toml` já tira o gatilho; falta um `deploy:homolog` para o cron sair da conta ryzecode08 e apagar o D1 `instituto` vazio criado
  por engano em WEUR (Pedro, exige login nessa conta).
- **Lint e formatação** (código).

## Talvez

- Coletor por API com credencial (GitHub, Reddit, YouTube) para as fontes que o robots.txt
  recusa. O Reddit de CLP é a perda mais sentida.
- Pedido de acesso a Control Engineering, Automation World e WEG (é mensagem, não código).
- Newsletter, quando a lista justificar, com a finalidade declarada.
- Busca com FTS5, se a busca simples sobre o conteúdo compilado (`/busca`, 03/12/2026) ficar lenta.
- Diretório de quem opera, integra e ensina, só com base legal e rótulo comercial.
- Espanhol nas fontes, depois de inglês e alemão estáveis.

## Decisões abertas do Pedro

- Peça paga pode ser `destaque: true`? Hoje o compilador permite.
- IEEE Spectrum (IA) é setor ou contexto? Home Assistant entra como setor?
- Cortar e completar o plano editorial (`src/pautas.ts`, 95 pautas) com o sócio.
- Quem toca redes e comunidade.

## Não volta sem fato novo

IA no Worker (a notícia é escrita fora dele) · quatro núcleos · teto de custo e chave de API no
Worker · tradução integral de terceiro · backoffice fora do git.
