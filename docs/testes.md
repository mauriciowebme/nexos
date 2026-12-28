# Testes do nexos — lacunas preenchidas pela skill canônica `suite-de-testes`

> **Última atualização:** 2026-12-28 · **Dono:** Mauricio

Este arquivo é o que a canônica exige em cada repo (`docs/testes.md`): **qual modo, qual alvo,
onde entra o escopo de isolamento, papéis reais, onde a versão aparece na prova de release e qual
bloco é destrutivo**. O método (regras, esqueleto, buracos clássicos) não se repete aqui — está em
`skill_view("suite-de-testes")` e nos anexos `references/contrato.md` / `references/visual.md`.

## 1. Modo e alvo

| Item | Resposta |
|---|---|
| Modo (canônica §"Portas de alvo") | **Instância descartável** — sempre. `docker-compose.test.yml` com projeto, rede e volume próprios; banco zerado a cada rodada. |
| Subida limpa | `scripts/up-test.sh` (derruba → apaga volume → **reconstrói a imagem** → sobe → gera chaves → espera `/health` → escreve o env da rodada). |
| Arquivo de chaves/ambiente da rodada | `/opt/data/cache/scratch/nexos_test_keys.env` (o script regrava; o scratch expira em 24 h, por isso o script é o caminho, não o arquivo). |
| Porta local | `${MINIRAG_TEST_PORT:-8001}`; aqui usamos **8002** com bind **restrito** (`127.0.0.1` + gateway `172.28.0.1`) porque a suíte roda dentro de outro container e fala com a API pelo **gateway da rede do compose**. Desde 19/11 a sub-rede é **fixa no compose** (`networks.default.ipam`: `172.28.0.0/24`, gw `172.28.0.1`) — o bind precisa existir antes da subida, e o script continua lendo a gateway do docker (defensivo). **Nunca `0.0.0.0`**: assim publicado, um navegador em nuvem leu o `/health` dos testes pela internet (T059). O comando `ip` **não existe** no container do Hermes: nada no script pode depender dele (com `pipefail`, uma atribuição que falha derruba tudo em silêncio). |
| Banco espelho de produção | **Nunca** alvo da suíte (regra 1). Serve só para conferência manual pontual. |
| Produção | Jamais alvo. A suíte cria usuário, apaga documento e provoca o freio de força bruta de propósito. |

**Banco sujo derruba bloco bom** (medido 19/11): o bloco `v1.8` compara listas por `doc_id` e cai em
duas checagens (`operador lista docs de 'teste'`, `docX INTEIRO continua ativo`) quando o volume já
tem resíduo de rodada anterior — inclusive de uma suíte **cortada no meio** (a chamada de shell corta
em 420 s e `npm test` inteiro custa ~5 min). No mesmo código, com volume limpo, `v1.8` fica verde
(38 asserts em 48 s). Regra prática: **recriar com volume novo antes da bateria**, e depois de um run
cortado não confiar no seguinte sem recriar. Como a bateria não cabe numa chamada, ela roda em **três
etapas sobre o MESMO banco limpo** (`SO_BLOCOS` em lotas de 14 blocos; `v1.8` sempre no primeiro lote),
e cada etapa nomeia nominalmente os blocos pulados — verde parcial disfarçado é o pior defeito (regra 8).

## 2. Porta do juiz

HTTP real pela porta pública do serviço (Fastify) — nenhum módulo interno importado. Duas exceções
declaradas, as duas contra o ambiente de teste:

- `exec` no container do banco (`DBCONTAINER`) para conferir **estado de coluna/índice** que a rota não devolve (ex.: `silencio_s` depois do `ALTER`, hash de chave, linha de usuário renomeada).
- provedores **falsos** rodando dentro do container da API (`127.0.0.1:991x`), um por comportamento: não-stream, stream, eco, gotejamento, travamento. Mock só do **externo** — banco e filesystem do projeto nunca são mockados.

## 3. Escopo de isolamento (o que a suíte cria pela porta pública)

- **Usuário/tenant novo**: `POST /usuarios` feito pelo operador no primeiro bloco; os asserts falam só do que essa unidade criou.
- **Gavetas por bloco**: nome com prefixo da mudança (`suite-v32`, `diag-*`), nunca as gavetas de outra pessoa; nada de assert em agregado global (contagem muda).
- **Configuração do provider**: cada bloco que mexe em `/config/provider` salva o estado anterior e devolve na limpeza — inclusive o `v3.2`, que volta `silencio_s` para 0 e desliga o falso.

## 4. Papéis reais e o que cada um pode

| Papel | Nome na semente | Pode | Não pode |
|---|---|---|---|
| operador | `op` (nome da semente `MINIRAG_ADMIN`; o bloco v3.1 exercita a renomeação no SQL) | `POST /usuarios`, `PUT /config/provider` global, ver o escopo dos outros, painel | — |
| usuário | **`teste`** (semente `MINIRAG_USERS`) | `POST /chat`, `/gavetas`, documentos do **próprio** escopo, `PUT /config/provider` na própria linha | gerir usuário, mexer na linha global |
| sem chave | — | `/health` (desde a 3.76 devolve só `{"status":"ok"}`), `/painel/` (HTML) | tudo o resto → **401** (`/sistema` entrou aqui na 3.76); papel errado → **403** |

**O nome da semente não é intercambiável**: os blocos v1.8, MCP e v2.7 comparam `tenant === "teste"`
(uns 10 asserts). Medido 21/10: subir o ambiente com `usuario:<chave>` no lugar de `teste:<chave>`
faz três blocos inteiros caírem com cara de defeito de produto. O `up-test.sh` já semeia `teste:`.

Chave entra **só no header `Authorization`**. `?chave=` na query é ignorado pelo servidor — sonda
avulsa com query devolve 401 e não é regressão.

## 5. Prova de release (onde a versão aparece)

Primeiro bloco (`v1.8: documents, escopos e decay por documento`): `GET /sistema` (com chave) tem que
responder `versao == $VERSAO`, e a suíte **recusa** rodar sem `TESTKEY`/`OPKEY`. `$VERSAO` é lido de
`src/config.ts` pelo `up-test.sh` (ou passado por `PROVA_VS=`). É isso que impede verde contra
container velho. Na tela, a mesma versão aparece no rodapé do painel e no campo `versao` de `/sistema`.

**3.76 (T059 b):** a prova de versão saiu do `/health` porque o `/health` público deixou de anunciar
qualquer detalhe do servidor — a vitrine entrega só `{"status":"ok"}`; versão, contagem de contas e
estado dos motores passaram a `GET /sistema`, que exige chave. O bloco v1.8 prova os dois lados (o
`/health` **não** pode ter `versao`/`usuarios`/`operador`/`embedder`; `/sistema` sem chave cai em 401).
A ferramenta `health` (MCP, chat e `nexos.health()` do sandbox) continua com o payload cheio — é por
ela que se lê a versão no ar em produção, não mais pelo `/health`.

## 6. Bloco destrutivo (a ordem é essa)

| Bloco | Por que é destrutivo | Quando roda |
|---|---|---|
| `freio de força bruta (último: bloqueia o IP)` | 10 chaves erradas bloqueiam o IP por 300 s em memória; depois dele **nenhuma** rota autenticada responde para este IP | último, **só na rodada completa local**. Fora do portão de CI/push. Reset: `docker restart <api>` (o contador é memória; `sleep` não resolve) |

Ordem fixa: primeiro a prova de versão, por último o freio (regra 4).

## 7. Rodar

```bash
scripts/up-test.sh                       # sobe limpo e imprime a linha de export
set -a; . /opt/data/cache/scratch/nexos_test_keys.env; set +a

SO_BLOCOS="v3.2" npm test                # blocos afetados — antes de pedir OK do deploy (~1min)
npm test                                 # SUÍTE COMPLETA — uma vez antes do push (~6min)

# CI/portão de push: conjunto rápido e NÃO destrutivo
SO_BLOCOS="v3.0,v3.1,v3.2" npm test
```

**`CONTAINER` é obrigatória no ambiente.** Sem ela os blocos que sobem provedor falso dentro do
container entram no atalho "precisa do container", marcam 1 check e **passam em milissegundos**:
verde sem nada rodado. Julgue a corrida pela duração de cada bloco (segundos) e pela tabela de
cobertura impressa no fim — não pelo ✓.

## 8. Coberto × não coberto

A suíte **imprime isso sozinha no fim de cada rodada** (nomes dos blocos pulados pelo filtro inclusos).

| # | Não coberto | Por quê | Como fechar quando importar |
|---|---|---|---|
| 1 | **Tela real** (clique, render, ordem dos botões, fila do chat) | camada de contrato não abre navegador | camada visual (`references/visual.md` + canônica `e2e-cdp-browser-harness`), **rodada quando o dono pedir** — foi assim na v3.1 (rolagem medida no browser) |
| 2 | **Provedor de IA real** (LiteLLM/llama.cpp, visão de verdade) e **SSE atrás do Caddy** | credencial/custo/ambiente | checagem opcional marcada `lento` + smoke no domínio depois do deploy |
| 3 | **Pertinência do resultado** (o trecho certo no topo, resposta certa) | contrato prova presença, não correção | conjunto pequeno de avaliação com esperado na 1ª posição |
| 4 | ~~Matriz rota × papel completa~~ → **coberto na v3.96 pelo `v0.1`** | — | 40 rotas × 3 papéis (sem chave / comum / só-admin), lidas do próprio Fastify: rota nova entra sozinha |
| 5 | **Degradação** (disco cheio, banco cai no meio do job) | exige ambiente que quebra de propósito | 2–3 testes de queda dos críticos (embedder fora e payload acima do teto já têm: `v0.2`) |
| 6 | ~~Carga / concorrência~~ → **coberto na v3.96 pelo `v0.2`** (carga, ingestão em paralelo, payload gigante) | falta só latência por etapa | seguir com cliente HTTP medindo etapa a etapa |
| 7 | **Infra** (build em host limpo sem cache, backup/restore, migração entre versões) | fora do processo da app | checklist de publicação + teste pontual de restore |
| 8 | **Segurança de cadeia** (dependências, CSP/CORS, rotação de credencial) | não é teste funcional | scan agendado separado |

**Também não coberto por decisão**: o *resultado* de uma ferramenta de escrita repetida na mesma
rodada (o modelo chamar `criar_usuario` duas vezes) — hoje a suíte prova que a chamada acontece e
que o segredo some da tela, não que a escrita é idempotente.

## 9. Estado da suíte hoje

**v3.119.0 (24/12/2026, publicada 24/12 (push `0b19f88`); modo conversa dividido em `Ouvir` e `Falar`): sem bloco novo (mudança só no hook do front e no Chat)** — `useModoConversa` trocou o `ligado` único por `escutando`/`vozAtiva`; o anúncio do fecho passou a exigir só o `Falar` (não mais captura em curso); `registrarFinal` prendeu o envio digitado no `aoTerminar` do transporte (mesmo callback da voz; delegação entra na fila do fecho; resposta digitada sem `resumo_voz` não é falada). Persistência por conta em `localStorage` (`nexos.voz.ouvir.<conta>` / `nexos.voz.falar.<conta>`), religada depois que `/voz/estado` confirma stt/tts. Com a ordem de 24/12, o Ouvir deixou de bloquear o campo de texto (`digitar()` e o botão `Digitar` saíram do Chat; só o ditado T022 continua bloqueado com a escuta ligada). Bateria: `npx tsc` ok nas 3 configs; `npm run test:unit` 25/25; `npm run test:conversa` 13/13; `npm run build:frontend` ok (bundle `index-ICmwtebQ.js` 398,89 kB, com `chatVozOuvir`/`chatVozFalar`). Prova no browser em produção (24/12, depois do deploy `done`): painel real com login — `#chatVozOuvir` e `#chatVozFalar` presentes, `#chatModoConversa` ausente; ligar o Falar → `aria-pressed=true`, título "Desligar a voz dele", `nexos.voz.falar.admin=1`; reload → religa sozinho (restauração depois de `/voz/estado`); Ouvir ligado junto com o Falar (independentes) com o campo de texto **livre** (`disabled=false`) — decisão de 24/12 viva; os dois desligados → `=0` no storage e seguem desligados no reload (estado do dono devolvido desligado). Sem prova do fluxo de ponta a ponta (tarefa digitada falando o resumo) — fica para o uso real.

**v3.119.1 (24/12/2026, no ar, push `b58aaa3`; rótulos `Ouvir sempre`/`Falar sempre`/`Ditar por voz` e verde de ativo nos três): sem contrato novo em `test:conversa`** — rótulo de botão é tela, a suíte de contrato não casava `Ouvir`/`Falar`/`chatMic` (verificado por grep antes de mexer). Bateria: `tsc` nas 4 configs ok; `test:unit` 25/25; `test:conversa` 13/13; `npm run build:frontend` ok (bundle `index-CYZYL4Ke.js`). Prova no browser em produção (24/12, depois do deploy): rótulos na tela — `Ouvir sempre`, `Falar sempre`, `Ditar por voz`; ligar Falar e Ouvir → `getComputedStyle` dos dois com letra `rgb(63, 185, 80)` e fundo `rgba(63, 185, 80, 0.12)` (verdinho de ativo, como pedido); estado devolvido desligado (`=0` no storage). O pulso verde do ditado não pôde ser ligado no browser de prova (sem microfone real aqui — o botão não entra em ditado); a regra é a mesma classe `chat-mic-vivo`, agora verde no CSS servido.

**v3.119.2 (24/12/2026, publicada 24/12 (pushes `734bdc5`, `7b19cca`, `e30b414`); Falar-puro volta a falar): sem contrato novo em `test:conversa`** — verificado por grep antes (nenhum teste casava `bloqueou`/`anunciar`). Bateria: `tsc` nas 4 configs ok; `test:unit` 25/25; `test:conversa` 13/13; `npm run build:frontend` ok (bundle `index-9HWYcWgw.js`). Prova no browser em produção (24/12, ponta a ponta, no fluxo que quebrou): Falar ligado, `Ouvir` desligado, mensagem DIGITADA → `Preparando áudio…` (pipeline andou de verdade — antes morria sem contexto); sem gesto na página de prova, a mensagem honesta apareceu e o botão `Ouvir resposta novamente` existiu no fluxo digitado (antes não existia); clique real (CDP Input) no botão → `Falando…`, `POST /voz/falar` executado, zero erro. No bundle da parte 2, a mesma mensagem digitada já falou sozinha (1 chamada a `/voz/falar`, sem erro — o Chrome já conhecia o site). Falar devolvido como estava no profile do dono.
**v3.120.1 (24/12/2026, publicada 24/12, push `b73ee81`; autofalante por resposta + rastro no reload + status da voz numa linha): `test:conversa` 14/14 com 1 teste novo** — `v3.119.3 — religar no meio do turno devolve o rastro já feito (snapshot rastro)`: `reativar` com o transporte emitindo `parcial` e `rastro` (3 segmentos: pensamento, narração, ferramenta) e a bolha fica com os 3 no `rastro`. Bateria: `tsc` nas 4 configs ok; `test:unit` 25/25; `test:conversa` 14/14; `npm run build:frontend` ok (bundle `index-BSPIIC9o.js`, o mesmo servido em produção). Prova no browser (ambiente `nexostest`, Chrome real por CDP, clique real em 2 casos): (a) **reload no meio do turno** (provedor falso lento, 8 s depois de enviar) → a tarefa continuou no servidor e a tela religou nela; o rastro voltou com "Pensou por 4s", a fala e "Consultando a saúde do servidor · 1s", e o texto continuou de "pedaco7" sem repetir; ao fim, o rastro final veio do servidor (3 etapas, 20s) sem duplicar; (b) **autofalante**: `aria-label` "ouvir esta resposta" logo depois de "regenerar"; clique → `POST /voz/falar` 200 → "Falando…" + botão em "parar de falar" (`aria-pressed=true`) → ao terminar voltou sozinho; 2º clique no meio → parou, sem erro. No ambiente de teste o TTS é `NEXOS_TTS_MOTOR=fake` (áudio curto), então a fala acaba em ~0,3 s — em produção o áudio sai com o tamanho do texto; o clique sintético por JS não libera o AudioContext (apareceu "O navegador não deixou tocar a fala"), o clique real por `Input.dispatchMouseEvent` libera — é o mesmo comportamento do navegador real. (c) **barra de baixo**: "Ouvir resultado" e "Tarefa · Concluída" ausentes do DOM depois da mudança; (d) **linha única**: durante a fala, o span "Falando…" (top 736) e o botão "Parar fala" (top 730, left 895 após o texto em 887) no MESMO `<p class="flex flex-wrap items-center gap-2">`. Em produção só se mediu a presença do código: `/sistema` 3.120.1, coluna `chat_tarefas.rastro` criada no boot, bundle servido com "ouvir esta resposta" (2×) e "parar de falar" (3×); o fluxo ao vivo em produção não foi executado.
**v3.120.2 (24/12/2026, publicada 24/12, push `2be5c96`; remoção do "Ouvir resposta novamente"):** mudança só de remoção de botão — bateria `typecheck` ok, `test:unit` 25/25, `test:conversa` 14/14, `build:frontend` ok. Prova em produção pelo bundle servido (regra do rótulo removido): `index-DztxI1hv.js` baixado com 401.250 bytes, `grep -o 'Ouvir resposta novamente'` = 0 e `grep -o 'ouvir esta resposta'` = 2 (o autofalante da resposta segue); `/sistema` 3.120.2. Não houve clique ao vivo neste lote — o que sai é a linha `<p>` do rodapé que só era desenhada com `podeRepetir`, e o estado `podeRepetir` deixou de existir no código (não há mais ramo a exercitar).
**v3.120.3 (24/12/2026, publicada 24/12, push `2399c33`; voz masculina):** mudança de um padrão em `embedder/audio.py` (`NEXOS_TTS_VOZ`) — `py_compile` ok. Prova em produção: dentro do container novo, `audio.TTS_VOZ` = `pt-BR-AntonioNeural` com `TTS_MOTOR = edge` (o env não define `NEXOS_TTS_VOZ`, então vale o padrão novo); `POST /voz/falar` com chave derivada de `NEXOS_ADMIN` devolveu `audio/mpeg` de 43.920 bytes, salvo como amostra. Gênero da voz não se mede por bytes — a prova de que é a Antonio é a variável lida no processo (a lista pt-BR do Edge foi consultada: só `pt-BR-FranciscaNeural` (Female) e `pt-BR-AntonioNeural` (Male)).
**v3.120.4 (24/12/2026, publicada 24/12, push `4465193`; áudio espera a fala do dono terminar):** mudança só no `useModoConversa` (front, sem React testável na camada de unidade) — `typecheck` ok, `test:conversa` 14/14, `build:frontend` ok. Prova em produção: `/sistema` 3.120.4, deploy `done` 20:14:23Z, container `StartedAt` 20:14:22Z, bundle `index-CBEYLxam.js` servido igual ao build. **Lacuna declarada:** o comportamento ao vivo (falar com `Ouvir` ligado enquanto um fecho chega) depende de microfone real e não foi exercitado em browser; a verificação foi leitura do fluxo (`tocarSeLivre`/`falaEmCurso`/`agendarToque`) e a checagem do bundle.
**v3.120.5 (24/12/2026, publicada 24/12, push `15ba779`; o principal junta fechos do mesmo trabalho num anúncio só):** bloco `v3.120.5` da suíte e2e com **15 checks** (provedor falso, banco de teste): dois pedidos encadeados (pesquisa + gráfico) — com a segunda ainda rodando o fecho devolve `aguardando` + `juntando: true` e sem texto; quando ela termina sai UM anúncio (`juntou: true`, `ids` com as duas), e o cursor seguinte passa pelas duas sem sobrar fecho; dois pedidos independentes saem um a um, na hora, cada um com o próprio texto; o provedor falso confirma que o principal foi consultado nos dois casos e que recebeu o pedido ainda pendente. Bateria: `typecheck` ok, `test:conversa` 14/14, `build:frontend` ok (bundle `index-CvF40ckl.js`). Prova em produção: `/maquina/atualizacao` 3.120.5, deploy `done` 21:15:14Z, container `StartedAt` 21:15:13Z, bundle servido com o mesmo sha256 do build (401.518 bytes, 1× `juntou`). **Lacuna declarada:** a decisão de juntar com modelo REAL não foi exercitada em produção — a suíte usa provedor falso e o fluxo ao vivo depende o dono pedir duas tarefas encadeadas por voz.
**v3.122.0 (26/12/2026, publicada 26/12 (deploy 02:35Z de 27/12), push `a631d60`; voz pelo serviço central — embedder chama o gateway primeiro, cadeia local de reserva):** bloco novo `v3.122: voz pelo gateway central — prioridade, reserva e liga/desliga` com **12 checagens** (gateway falso DENTRO do container na porta 9912, como o provider falso): rota exige chave (401), comum não mexe (403), http fora da rede privada recusado (422), operador liga (200, eco da URL), ouvir devolve o marcador do gateway, falar devolve MP3 (`ID3`), WAV inválido continua 422 com gateway ligado, gateway morto → ouvir cai na reserva (texto do motor fake) e falar cai no WAV local, desligar volta à cadeia antiga. **Prova ao vivo contra o gateway REAL** (ambiente de teste, `POST /voz/gateway` com `https://voice.techupsistemas.com`): áudio real de 3,4 s (fala do próprio Edge, remasterizada em 16 kHz mono) → `NEXOS` leu pelo gateway em **1,0 s** (frase inteira, Google); texto → fala pelo gateway em **2,2 s** (MP3, 30.096 bytes, `magic=\xff\xf3` — Microsoft); o `/health` do gateway registrou `ultimo_stt: google` e `ultimo_tts: edge`, provando quem atendeu; desligado em seguida (ambiente limpo). Bateria completa em 3 partes, volume limpo antes de cada (`up-test.sh`): h1 38 blocos/744 OK, h2 39/615 (inclui o bloco novo e o freio por último), voz 2/60 = **79 blocos, 82 testes, 1.419 checagens, `fail 0`**; `tsc` ok nas 3 configs, `test:unit` 25/25, `test:conversa` 14/14. O rodapé do chat (chip de tarefas + estado da voz + % do contexto numa linha; `Chat.tsx`/`index.css`) entrou depois da bateria: `tsc` do front e `vite build` ok e `test:conversa` 14/14 de novo; o repo não tem suíte de DOM, a conferência foi visual com o CSS compilado (390 e 1280). Ambiente de teste derrubado no fim. **Prova em produção:** `/maquina/atualizacao` 3.122.0, deploy `done` 02:35:46Z, container `StartedAt` 02:35:44Z healthy, bundle `index-Bg9wXMsD.js` servido igual ao build (sha256 `d1807e74…`, 403.237 bytes, contém `Na fila`/`Ouvindo`), `/health` do embedder `voz.gateway: false` (gateway desligado em produção — opt-in por env).
**v3.122.1 (27/12/2026, na árvore; chip "1 tarefa · Aguardando resultado…" preso sem tarefa viva):** causa: a lista local de tarefas da voz (`sessionStorage` `nexos.voz.tarefas.*`) guardava o id de tarefa já terminada cujo anúncio não foi falado (Falar desligado ou fala interrompida) e, a cada carga da aba, o id voltava como `pendente`; se a linha já tinha sido limpa no servidor (`limparTarefas` do boot apaga `chat_tarefas` terminada há mais de 10 min), `/chat/voz/fecho` não devolvia nada para ela e o chip ficava preso para sempre. Correção: o fecho devolve `pendentes` (ids das tarefas de voz rodando/na fila na conversa — `src/tarefa.ts`); no front (`useModoConversa.ts`, puro em `frontend/src/lib/conversa.ts` → `tarefasQueSumiram`), fecho com `estado: aguardando` e sem `tarefa_id` solta o id local aberto que não está em `pendentes` (fantasma) e reescreve o `sessionStorage`; tarefa que termina com Falar desligado não guarda mais o id na aba. Prova: bloco `v3.120.5` da suíte e2e de 13 para **16 checagens** (o `pendentes` traz o id ainda rodando, sai quando a tarefa é entregue e volta vazio depois do cursor) — 16 OK; rerodados os blocos de fecho/voz: `v3.103` 51 OK, `v3.113` 42 OK, `v3.121.0` 17 OK; `test:conversa` **15/15** (teste novo de `tarefasQueSumiram`), `test:unit` 25/25, `typecheck` ok, `build:frontend` ok (`index-CVJ_UWuc.js`). **Lacuna declarada:** o chip sumindo ao vivo no navegador não foi exercitado (sem suíte de DOM no repo) — a prova é o teste do módulo puro + o contrato da rota; ambiente de teste derrubado no fim.
**v3.122.2 (27/12/2026, publicada 27/12, push `cf77a97`; cartões da tela inicial com altura própria e rótulos de voz em uma linha):** mudança só de CSS/markup (nenhuma linha de servidor) — a classe do chip do rodapé virou `.chat-pilula` (o `h-8` de `.chat-chip` espremia os quatro cartões da tela inicial em 32 px, com título de 42 px e legenda de 18 px vazando por cima), os três botões de voz ficaram "Ditar / Ouvir / Falar" com `whitespace-nowrap` a 11,5 px (antes "Ditar por voz / Ouvir sempre / Falar sempre" quebravam em duas linhas nos 396 px da linha de apoio) e as aspas da maquete saíram do título e da linha de baixo. Prova no browser real (412×915, site publicado, cache desligado, bundle `index-DA3w7jnN.js`): cartões passam de 32 px para 63 px (título de 1 linha) e 84 px (título de 2 linhas); linha de apoio 396×44 sem estouro, botões de 57/60/58 px e 162 px de folga; título sem aspas; `hPilulaSimulada` 32 px com `.chat-pilula` presente e 0 cartão usando a pilula. Bateria em duas rodadas (a suíte passou de 900 s e foi cortada no meio; o resto rodou filtrado): **79 blocos, 1.422 checagens, `fail 0`** — 73 blocos + os 6 finais (`v3.113` 42 OK, `v3.114` 17 OK, `v3.116` 17 OK, `v3.120.5` 16 OK, `v3.121.0` 17 OK, freio 2 OK); `test:unit` 25/25; `test:conversa` 15/15; `typecheck` e `build:frontend` ok.
**v3.122.3 (27/12/2026, publicada 27/12, push `76f04b3`; o F5 abre a MESMA conversa):** causa provada no site — abri a 2ª conversa (id 47), F5, abriu a 1ª (id 48): o endereço guardava só a tela (`#/chat`) e o boot chamava `listarConversas(limit 1)` (ordem `atualizado_em DESC`), então qualquer conversa lida fora da mais recente, ou uma conversa nova (rascunho, sem id), virava outra no refresh. Correção: `frontend/src/lib/rota.ts` (puro) lê o endereço com a conversa — `#/chat` · `#/chat/123` · `#/chat/novo` — e `App.tsx` nasce com a conversa do endereço, escreve o hash a cada troca (selecionar, nova conversa, rascunho gravado, voltar/avançar) e confere o id antes de valer (existe, mesma conta, mesma gaveta; senão cai na mais recente sem erro na tela). `#/chat/novo` fica em conversa nova, salvo turno vivo na última da gaveta (F5 no meio da primeira pergunta). Trocar de gaveta não zera a escolha na primeira leitura do escopo (era isso que apagava o id restaurado no boot); o drawer do celular passa a zerar o rascunho ao escolher conversa. **Prova no browser real (site publicado, cache desligado, bundle `index-_SkdN20k.js`):** 2ª conversa → hash `#/chat/47` → F5 → `#/chat/47` e a 2ª selecionada; nova conversa → `#/chat/novo` → F5 → tela vazia e nenhuma selecionada; `#/chat/999999` → cai na mais recente (`#/chat/48`), 0 erro na tela; link direto `#/chat/47` em aba nova abre a 47; Arquivos → Chat mantém a conversa; celular 412 px: 3º item da gaveta → `#/chat/46` → F5 → 46. **Testes:** `test:conversa` **16/16** (teste novo do endereço, ida e volta); blocos de conversa rerodados em volume limpo — `v3.81` 12 OK, `v3.83` 9 OK, `v3.97` 8 OK, `v3.106` 10 OK; `test:unit` 25/25; `typecheck` ok; `build:frontend` ok.
**v3.126.0 (28/12/2026, publicada 28/12, push `338bb6b`; subagente carrega ferramentas sob demanda — mesa):** pedido do dono depois do balanço da 3.125.0 ("Blz pode fazer! Isso vai diminuir drasticamente o tamanho do contexto inicial do subagente né?"): o pacote do subagente tinha 66 ferramentas / 51.638 chars ≈ 12,9 mil tokens por chamada. **Código:** `mesaInicialDoSubagente(pacote, lembradas)` e `nomesParaCarregar(saida)` exportados em `src/provider.ts` — a mesa nasce com `descobrir_ferramentas` + até 5 nomes lembrados (`MAX_LEMBRADAS`, válidos, distintos, sem `chat` nem a própria descoberta; sem a descoberta no pacote devolve o pacote inteiro, é o fallback quando `mcp_interno` está desligado ou a conta desligou a tool); `ferramentasLembradas(tenant, conversaId, pacote)` lê as últimas 10 tarefas de subagente terminadas/falhas da conversa em `chat_tarefas.ferramentas` e religa MCP externo pelo `servidor` + nome original via `pacote.rotas`; a rodada que chama a descoberta (`modo: busca`/`detalhe`, não `indice`) e qualquer ferramenta executada com sucesso acrescentam as specs à mesa (`MAX_MESA_SUBAGENTE` = 12, sem duplicar); `toolsTokens` e o medidor acompanham (a compactação recalcula quando a mesa muda no meio do turno); `SUFIXO_SUBAGENTE` virou função com a frase da descoberta; `DESCRICAO_DESCOBERTA_PRINCIPAL` (o principal usa a descrição que manda usar a ferramenta encontrada; no MCP e no subagente segue "delegue"); `registrarFechoSubagente` em `src/tarefa.ts` grava `chat_tarefas.ferramentas` (coluna já existente). **Testes:** `test:unit` **34/34** (5 novos em `tests/guarda.test.ts`: mesa começa só com a descoberta; mantém até cinco lembradas válidas e distintas na ordem; sem a descoberta oferece o pacote inteiro; `nomesParaCarregar` busca/detalhe; índice, JSON inválido, vazio e `null` não carregam nada); `test:conversa` 19/19; `typecheck` e `build:tests` ok; bloco e2e `v3.126` **12 OK** (provedor falso: 1º pedido do subagente traz só a descoberta; busca traz `buscar_conversas` + as encontradas; índice não despeja e mantém a mesa; execução bem-sucedida de `health` acrescenta spec; detalhes até 12 specs; custo do fecho usa as specs do último pedido; 2ª tarefa na mesma conversa já abre com cinco lembradas + descoberta) e 7 blocos adaptados (11 pass, 0 fail). **Suíte em 3 partes** (cada uma com `up-test.sh`): h1 **39/39** (745 OK), voz **3/3** (60 OK), h2 40/42 (636 OK) — o único vermelho é a checagem "v3.92 web_search acha resultado para assunto que não é notícia (fallback geral)" (`fonte=(nenhuma) n=0`), reproduzida fora do teste com a tool respondendo `brave: http 429 | duckduckgo: http 202` — fonte externa limitando, não o lote. **Prova no container:** literais no compilado — `mesaInicialDoSubagente` 3× e `nomesParaCarregar` 3× em `dist/provider.js`, frase "Você começa com a ferramenta de descoberta" 1×, `ferramentas = $8::jsonb` 1× em `dist/tarefa.js`; `/sistema` 3.126.0 (embedder ok, ocr ok, dim 768); `tools/list` em produção 67 (operador); deployment `done` 10:46:14Z com `StartedAt` 10:46:10Z. **Lacuna:** o provedor falso prova o contrato, não a economia com o modelo real — falta medir numa conversa de verdade os tokens gastos em definições (conversa nova: só a descoberta, ≈203 tokens; ~160 por ferramenta carregada versus 12,9 mil do pacote inteiro).
**v3.125.0 (28/12/2026, publicada 28/12, push `510e0da`; `descobrir_ferramentas` para o principal e o subagente + guarda de recusa):** pedido do dono — perguntado "consegue ver que conversamos sobre a Himalayan 450?", o principal respondeu "não consigo — cada conversa começa do zero pra mim" (conversa 51, mensagem 1471); o rastro mostra que ele concluiu "ver histórico de conversas não é algo que o subagente faz". Desenho aprovado: ferramenta nativa e somente leitura que consulta o catálogo real da conta, igual para os dois papéis. **Código:** `DESCOBRIR_FERRAMENTAS` + `catalogoDeFerramentas(pacote, args)` em `src/ferramentas.ts` (fonte: `pacoteDeFerramentas(...)` — internas filtradas por `toolsParaChat(user)` + MCP externos ativos; exclui a si mesma; `origem` = `pacote.rotas`; índice = nome + 1ª frase; busca por radical (minúsculas sem acento, prefixo de 6 letras, mínimo 4; nome 6 / descrição 3; piso 6 senão volta ao índice com `busca_fraca`/`sem_resultado`; `PERGUNTA_CATALOGO` devolve índice com motivo `catalogo`); detalhe por nome (descrição inteira + parâmetros, erro 404 com candidatas). Entra no `TOOLS`/switch do `src/mcp.ts` (subagente e `POST /mcp`; no `/mcp` o `mcp_interno` vem de `lerComportamentoConta` + `resolverProvider papel subagente`) e no `PACOTE_DELEGAR` + `executarDelegacao` do `src/provider.ts` (principal). `PROMPT_AGENTE` ganhou uma frase: consultar `descobrir_ferramentas` antes de dizer que não consegue. `RECUSA_VOZ` (regex "não consigo / não tenho acesso/como/ferramenta/memória / não guardo / não lembro / não vejo conversas / começa do zero") no laço do principal quando não houve chamada: repete uma vez com aviso "respondeu que não consegue sem consultar o catálogo — repeti uma vez"; na segunda devolve "Não consegui consultar isso agora. Pode repetir o pedido?". `chamarToolInterna` aceita o pacote do catálogo; `configDoSubagente` extraído do caminho de delegar (mesma regra). **Testes:** `test:unit` **29/29** (4 novos do catálogo: agendadas→agenda e nome > descrição; índice sem si mesma e pergunta de capacidades; busca fraca/vazia; detalhe por nome e erro com candidatas); `test:conversa` 19/19; `typecheck` e `build:tests` ok; bloco e2e `v3.125` **13 OK** (índice MCP de admin lista `buscar_conversas` e omite a própria e `chat`; busca devolve `buscar_conversas` primeiro; detalhe igual ao `tools/list`; fallback `sem_resultado`; nome desconhecido é erro de tool; 1ª recusa repetida cria tarefa e grava aviso; subagente recebe a descoberta e o resultado; 2ª recusa encerra sem tarefa; principal recebe o catálogo; `mcp_interno` desligado só externos ativos nos dois caminhos). **Bateria (80 blocos, 1.442 checagens, `fail 0`):** em partes (inteira até o bloco 49 + resto em 2 pedaços + `v3.36` e `v3.125` isolados); `v3.36` precisou de 2 contagens corrigidas (67/61 no lugar de 66/60 que o Codex deixou) e a primeira rodada completa deu 4 vermelhos de ambiente sujo após corte no teto — refeitos num ambiente limpo (`up-test.sh`), verdes. **Prova no container:** literais no compilado — `respondeu que não consegue sem consultar o catálogo` 1× em `dist/provider.js`, `consulte descobrir_ferramentas` 2×, `descobrir_ferramentas` 1× em `dist/ferramentas.js`; `/sistema` 3.125.0, `/maquina/atualizacao` 3.125.0 e `versao_cliente` 1.0.4 (binários recompilados com o mesmo tamanho, sha novo; o cliente só baixa com `versao_cliente` maior). **Lacuna:** o provedor falso não prova decisão de modelo REAL — falta perguntar no app com o Clauricio-V2 e ver se ele chama a descoberta/delegar em vez de recusar; a guarda é a rede para quando ele não chamar.
**v3.124.0 (27/12/2026, publicada 27/12, push `ad4e7e0`; a palavra "Nexos" vale em qualquer ponto da frase e, sozinha, abre 10 s):** pedido do dono — ele disse "Nexos" com o Ouvir ligado e nada entrou; analisado, o teste era só no começo do texto e "Nexos" sozinho era ignorado calado. Front (`lib/conversa` + `useModoConversa`): `localizarAtivacao` acha a palavra em qualquer posição (regex com borda `(?<![\p{L}\p{N}])`, não casa "anexos"/"conexo"), descarta o que vem antes e devolve o resto como pedido; pedido vazio (palavra sozinha) no modo `palavra` abre `JANELA_ATIVACAO_MS` (10 s) contada do fim da fala, que a próxima fala consome (`fecharJanela`); `decidirFala` aceita `naJanela` no modo palavra; `aplicarTexto` reavalia `capturaNaJanela(fala.inicio, janelas)` (a janela pode abrir depois da captura, quando a transcrição volta); descarte por falta de palavra avisa em toast (`#toast`, 6 s) além da nota do painel; no modo palavra nenhum outro ponto abre janela de 45 s; a pausa do microfone durante a fala não mudou. **Testes:** `test:conversa` **19/19** (o teste do modo palavra passou a aceitar `naJanela` + teste novo de `localizarAtivacao` com 9 casos: começo, meio, "ei Nexos", "Nexos.", "nexus" e "anexos"/"conexo" fora); `test:unit` 25/25; `typecheck` e `build:frontend` ok; bloco e2e `v3.114` (contrato de voz; servidor intocado) **24 OK**, `pass 2 / fail 0`. **Prova no navegador do ambiente de teste** (clique real no `#chatVozOuvir`, microfone simulado — o container não tem dispositivo de áudio, então o nó de captura foi trocado por um gerador de blocos de 20 ms no mesmo formato de mensagem do worklet; `separarFalas`, fila, transcrição e decisão rodaram de verdade, com `/voz/transcrever` por roteiro e `/chat/stream` stub): 10 falas → 4 comandos; "aí Nexos, me mostra as vendas de ontem" virou `pergunta: "me mostra as vendas de ontem"`; "Nexos" sozinho acendeu `Ouvindo…`; "qual a versão do painel" (sem a palavra) entrou e fechou a janela; 3 falas sem palavra fora da janela foram descartadas com o toast "Diga 'Nexos' na frase do pedido." na tela; a janela do 2º "Nexos" expirou em 10,9 s (tela de volta em `Diga 'Nexos'`) e a fala seguinte foi descartada. **No ar (3.124.0, push `ad4e7e0`, deploy `done` 22:52:25Z, `StartedAt` 22:52:23Z):** `/sistema` 3.124.0, `/maquina/atualizacao` 3.124.0 com `versao_cliente` 1.0.4 inalterada, bundle servido `index-DfsS6ypJ.js` 407.046 bytes com `Diga 'Nexos' na frase do pedido.` 1×. **Não provado com microfone real** (falta ouvir no celular).
**v3.123.0 (27/12/2026, publicada 27/12, push `18c115a`; ativação da conversa por voz: padrão só pela palavra "Nexos", janela de 45 s vira opção):** pedido do dono — a janela podia ficar, mas como OPÇÃO; o padrão passa a ser dizer a palavra em cada frase. Causa provável (o que muda): `useModoConversa.aplicarTexto` abria janela a cada aceite e, com `Ouvir` ligado, qualquer fala sem a palavra entrava durante 45 s. Backend: `provider_config.voz_palavra_sempre BOOLEAN NOT NULL DEFAULT true` (da CONTA, como `resumo_voz`); `GET /config/provider` lê; `PUT /config/instrucoes` salva (ausente preserva); `GET /voz/estado` devolve o modo em valor (`?tenant=` do operador). Front: `lib/conversa.decidirFala` (puro) decide `aceita | sem-palavra | janela-fechada`; modo `palavra` = só frase que começa com "Nexos"/"Nexus" (ou a continuação retida), sem janela e o clique no Ouvir não abre janela, aviso `Diga 'Nexos' no começo da frase.`; modo `janela` = o de hoje (45 s). Config.tsx: caixa `#provVozPalavraSempre` "ativar a conversa por voz só pela palavra \"Nexos\"" (marcada por padrão) + dica. **Testes:** `test:conversa` **18/18** (2 testes novos de `decidirFala`); bloco e2e `v3.114` com **24 OK** (7 checagens novas de v3.123: padrão true, `/voz/estado` junto, PUT false devolve e preserva os outros campos, PUT sem o campo preserva, religa, conta comum 403); `test:unit` 25/25; `typecheck`/build ok. **Prova no site publicado (3.123.0, bundle `index-GuPTLTKG.js` sha `7ee9b0c6…`, deploy `done` 17:49:51Z):** Configurações → Comportamento do agente mostra a caixa marcada; desmarcar + salvar → `/voz/estado` e `/config/provider` devolvem `false`; marcar + salvar → `true`; F5 mantém marcada. **Não provado com microfone real** (o navegador de prova não tem microfone): a regra está provada no puro e o contrato do servidor no e2e; falta ouvir no celular.
**v3.121.0 (25/12/2026, publicada 25/12, push `14c2ea4`; o principal decide na ENTRADA se o pedido novo sai no mesmo anúncio):** bloco `v3.121.0` da suíte e2e com **17 checks** (provedor falso, banco de teste): na delegação o principal é consultado (chamada sem ferramentas) sobre o pedido novo × tarefas abertas da conversa e o grupo fica gravado em `chat_tarefas.grupo_fecho`; no fecho, com a irmã ainda rodando, o anúncio espera (`aguardando`) e sem texto; quando todas terminam sai UM anúncio (`juntou: true`, `ids` com as duas) e o cursor seguinte passa pelas duas; resultado que mostra trabalhos independentes desfaz o grupo e solta um a um; sem tarefas abertas não há chamada extra. Blocos ajustados no mesmo lote: `v3.110` (2ª rodada do principal com o pacote, v3.117) e `v3.103` (a chamada nova de decisão de grupo não é o pedido de resumo); `v3.8` corrigido: o check `max_rodadas aceita 500` chamava `PUT /config/provider` só com `{max_rodadas, global}` e a rota legada recusa provedor ativo sem `base_url`+`modelo` (422 desde sempre) — o pedido passa a levar o essencial e o teto segue provado. Junto no código: conta com `max_rodadas=0` volta a ganhar uma rodada de ferramenta (guarda da v3.108 que estava muda desde a v3.109). Bateria completa em 3 pedaços, volume limpo em cada (`up-test.sh`): h1 39 blocos/749 OK, h2 37/598, voz 2/60 = **78 blocos, 81 testes, 1407 checagens, `fail 0`**; `typecheck` ok, `test:unit` 25/25, `test:conversa` 14/14, `build:frontend` ok (bundle `index-CvF40ckl.js`, front sem mudança). Prova em produção: `/sistema` 3.121.0, deploy `done` 17:47:58Z, container `StartedAt` 17:47:55Z, coluna `chat_tarefas.grupo_fecho` (uuid) criada no boot, `decidirGrupoEntrada` no `dist/provider.js`, MCP `tools/list` 66 na conta do operador. **Lacuna declarada:** a decisão de grupo com modelo REAL não foi exercitada em produção — a suíte usa provedor falso; em produção mediu-se a presença do código compilado, não um turno de chat real.

**v3.118.1 (23/12/2026, publicada 24/12; guarda de laço vira aviso, achado legível, identidade, teto do fecho e "Ouvindo."): 3 casos novos em `tests/guarda.test.ts`** — chamada repetida vira `[não executada]` sem matar o turno, bolha nunca mostra JSON cru, e o lembrete diz o que repetiu, quantas vezes e o que fazer. Blocos do e2e ajustados: `v3.74` (4 idas, 2 execuções, resposta final sem JSON) e `v3.0` — a frase nova de identidade entrou DENTRO do bloco fixo do prompt (o 1º parágrafo depois dele tem de ser as instruções da conta; o teste pegou vermelho de verdade). Bateria no `nexostest` (`scripts/up-test.sh`, volume limpo): `tsc` ok nas 3 configs; `npm run test:unit` 25/25; `npm run test:conversa` 13/13; e2e `v3.74` 31 OK, `v3.0` 38 OK, `v3.113` 42 OK, `v1.8` 42 OK; `npm run build:frontend` ok (bundle inalterado — front não mudou). Ambiente de teste derrubado.

**v3.118.0 (23/12/2026, no ar; modo conversa endurecido — ideias do Codex, sem bloqueio de ação): bloco novo em `tests/conversa.test.ts` (13 testes; eram 7)** — cobre janela contada pelo início da captura, retenção/junta de fala, descarte avisado, fecho por estado e preparação independente da escuta. Prova no browser em produção (build novo servido por HTTPS, microfone falso por `addScriptToEvaluateOnNewDocument`, `/chat/stream` e `/voz/falar` simulados): (1) fala do usuário → 1 transcrição, 1 comando, 1 fala (`chats=1 abort=0 starts=1`), eco forte (ganho 0,4) durante toda a fala não transcreve nem corta (`transc=1 chats=1`), microfone volta depois (`chats=2`); (2) falei 4 s por cima durante o pensamento com a resposta já pronta (`Preparando áudio… · Ouvindo…`): a fala não tocou enquanto eu falava (`starts=0` até parar), meu trecho foi transcrito e virou o 2º comando (`chats=2 transc=2`), então a resposta tocou (`Falando… · Escuta pausada`) e o mic voltou (`Ouvindo…`); (3) `Parar fala` no meio corta (`abort=1`), devolve o microfone (`Ouvindo…`) e nova fala entra (`chats=3`). Nenhum `confirm` novo no front. `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 13/13; `npm run build:frontend` ok (bundle `index-D6C8O2oi.js` 388,9 kB).

**v3.117.2 (22/12/2026, no ar; microfone calado enquanto ele fala — o eco da própria voz não vira comando): sem bloco novo (mudança só no hook do front)** — prova no browser em produção (build novo, microfone falso, `/voz/falar` simulado com WAV de 2,5 s, `/chat/stream` respondido na hora): (1) eco forte (ganho 0,4) durante toda a fala → nenhuma transcrição nem comando novos (`transc=1 chats=1 abort=0 ok=1`); (2) depois da fala o microfone volta (`transc=2 chats=2`); (3) `Parar fala` no meio corta (`abort=1`, `ok=2`) e devolve o microfone (`transc=3 chats=3`). Antes (v3.117.1), em produção, `chat_mensagens` 1292 (usuário, 22:17:43) = texto do 1291 (assistente, 22:17:28) sem pontuação. `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle `index-Cv-pdC3P.js` 381,47 kB).

**v3.117.1 (22/12/2026, no ar; voz cortada antes de tocar — o falar por cima só corta com comando transcrito): sem bloco novo (mudança só no hook do front)** — prova no browser em produção (build novo servido por HTTPS, microfone falso por `addScriptToEvaluateOnNewDocument`, `/voz/falar` simulado com WAV de 3 s e `/chat/stream` respondido na hora): (1) controle, sem ruído — `falou=1 ok=1 abort=0 starts=1`; (2) ruído durante a espera da fala (transcrição vazia) — `falou=1 ok=1 abort=0 starts=1`; (3) comando real ("Nexos para tudo") por cima — `abort=1 chats=2`, ou seja, o corte legítimo segue funcionando. Antes do conserto a reprodução no mesmo stub dava `falou=1 ok=0 abort=1 starts=0` (a fala era abortada antes de tocar). `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle `index-4rTtCheM.js` 382.732 bytes).

**v3.117.0 (22/12/2026, no ar; "quem atende o quê" — provedor e modelo do principal e do subagente em Configurações › Providers; o seletor de modelo saiu do chat): sem bloco novo** — prova no ambiente de teste (`scripts/up-test.sh`, provedor falso): principal respondeu com o modelo A e o subagente com o modelo B (instrução de 4.683 caracteres), papéis gravados por `PUT /config/papeis` e relidos pelo `GET /config/provider`; `tsc` 3 configs ok, `test:unit` 22/22, `test:conversa` 7/7, build do front ok; e2e filtrado `SO_BLOCOS="v3.19,v3.60,v3.69"` = `pass 4 / fail 0` (três verificações antigas ajustadas: teto de rodadas 60 → 500 e o seletor do chat fora do pacote servido); tela em 390 px sem rolagem lateral. Ambiente de teste derrubado.

**v3.116.7 (22/12/2026, no ar; principal sem a trava de 2 rodadas e instrução delegada até 100 mil caracteres): sem bloco novo** — prova no ambiente de teste (`scripts/up-test.sh`, provedor falso dentro de `nexostest-nexos-1` na porta 9920): provedor global `principal-falso` (`max_rodadas` 5), `POST /chat` com "consegue me dar um grafico disso?" → rastro com `subagente_status` (rodada 1) e `delegar` (rodada 2) com instrução de **4.683** caracteres; `tarefa_id` devolvido; `chat_tarefas.pergunta` = 4.683 chars, status `terminou`; `chat_mensagens` com "Comecei a tarefa e te aviso quando tiver o resultado." (principal) e "Feito: gráfico salvo e anexado." (fecho). `PUT /config/instrucoes` `max_rodadas` 500 → 200; 501 → 422 "max_rodadas deve ser um número entre 0 e 500". `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (`index-DNsCaslo.js`).

**v3.116.6 (22/12/2026, na árvore; sessão de 7 dias guardada no navegador — fechar a aba não desloga): sem bloco novo (mudança só no hook de sessão e no texto do login)** — prova no browser (Playwright no ambiente de teste, `scripts/up-test.sh`): (1) sessão injetada na aba com `mr_ts` de 2 dias → entra e é promovida para `localStorage` (aba limpa); (2) aba fechada e aberta de novo no mesmo navegador → continua logado; (3) `mr_ts` de 6 dias → entra; (4) `mr_ts` de 8 dias → tela de login com "sessão passou de 7 dias — entre de novo" e chaves apagadas; (5) login pela tela → chaves no `localStorage`, nova aba segue logada; (6) clique em `#btnSair` → volta ao login com armazenamento limpo. `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle `index-BnJlRjex.js`).

**v3.116.5 (22/12/2026, na árvore; a escuta não para mais quando ele responde — falar por cima corta a fala e vira o próximo comando, e a fila de áudio não se perde): sem bloco novo (mudança só no hook do front e no separador de falas)** — prova no browser (Playwright no ambiente de teste, `scripts/up-test.sh`, microfone falso em laço com `--use-file-for-fake-audio-capture` = 2 s de tom + 1 s de silêncio, `/voz/falar` da prova servido com 4 s de WAV e `/chat/stream` respondido por rota simulada com `conversa_id` e `resposta`): clique em `#chatModoConversa` → 8 transcrições (`/voz/transcrever`), 8 comandos (`/chat/stream`) e 8 falas (`/voz/falar`) em 26 s; cada `Falando…` durou ~2,7–2,9 s (dos 4 s do áudio) e foi cortado pela transcrição seguinte, que virou o comando seguinte — antes o microfone era desligado ao falar e nenhuma transcrição chegava durante a fala. `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle `index-BqZrC-Rd.js` 380.034 bytes).

**v3.116.4 (22/12/2026, na árvore; ligar o modo conversa abre a janela — a primeira fala entra sem "Nexos"): sem bloco novo (mudança só no hook do front)** — prova no browser (Playwright no ambiente de teste, `scripts/up-test.sh`, microfone falso, página por `http://localhost:8002` com proxy TCP para 172.28.0.1:8002 porque `AudioWorkletNode`/`getUserMedia` exigem contexto seguro): clique em `#chatModoConversa` → "Ouvindo… · Pode falar sem dizer 'Nexos'"; 47 s depois → "Ouvindo… · Comece com 'Nexos'" (a janela fechou e a palavra voltou). `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle `index-Bnc__e7Y.js` 379.889 bytes).

**Rodada filtrada da v3.116.3 (22/12/2026, na árvore; resumo com o rótulo "Resumo:" e respiro acima, texto no corpo normal): 1 bloco, 1 teste, 17 checagens, `fail 0`** — `scripts/up-test.sh` e `SO_BLOCOS="v3.116:"` (o bloco `v3.116` foi de 16 para 17 OK: checagens de tela viradas para o rótulo "Resumo:" presente, o CSS da classe sem barra/letra apagada e com `margin-top` ≥ 1 rem). `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle novo `index-DkczWLnx.js` 378.588 bytes, "Resumo:" 1×; CSS `index-C0m99pqH.css` com `.chat-resumo{margin-top:1rem;white-space:normal}`). Rodada completa não repetida: mudança só de apresentação (markup + CSS), coberta pelo bloco e pelo pacote.

**Rodada filtrada da v3.116.2 (22/12/2026, na árvore; resumo como parágrafo final, sem rótulo nem barra de rastro): 1 bloco, 1 teste, 16 checagens, `fail 0`** — `scripts/up-test.sh` e `SO_BLOCOS="v3.116:"` (13,9 s; o bloco `v3.116` foi de 13 para 16 OK com 3 checagens novas sobre o pacote servido: traz `chat-resumo`, não tem "Resumo:" e o CSS da classe não tem barra lateral nem cor de letra apagada). `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build` e `npm run build:frontend` ok (bundle novo `index-D2jQnUbF.js` 378.549 bytes, "Resumo:" 0×; CSS `index-BBb56Ipq.css`). Rodada completa não repetida: mudança só de apresentação (markup + CSS), coberta pelo bloco e pelo pacote.

**Rodada filtrada da v3.116.1 (22/12/2026, na árvore; resumo em primeira pessoa, como resposta do próprio modelo): 4 blocos, 5 testes, 121 checagens, `fail 0`** — `scripts/up-test.sh` e `SO_BLOCOS="v3.103: voz,v3.109: texto e voz,v3.114: resumo falado,v3.116: resumo em toda resposta final"` (55 s; v3.103 51 OK, v3.109 40 OK, v3.114 17 OK, v3.116 13 OK — +1 checagem nova: o pedido do resumo exige primeira pessoa e proíbe 'foi respondido'/'o assistente'). `npx tsc -p tsconfig.tests.json` ok; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build` (raiz e frontend) ok. Rodada completa não repetida: mudança só de texto de instrução, e os blocos que reconhecem o pedido do resumo rodaram verdes.

**Rodada completa da v3.116.0 (21/12/2026, na árvore; resumo em toda resposta final — texto e voz —, gravado e devolvido na conversa + sugestão de ~30 s no pedido do resumo): 76 blocos, 79 testes, 1369 checagens, `fail 0`** — em três pedaços, cada um em volume limpo depois de `scripts/up-test.sh`: h1 38 blocos (39 testes, 743 checagens, 393 s), h2 36 blocos (37 testes, 566 checagens, 237 s) e voz 2 blocos (3 testes, 60 checagens, 14 s). Bloco novo `v3.116: resumo em toda resposta final (texto), sugestão de tamanho e gravado na conversa` (12 OK) e o `v3.114` ajustado para o contrato novo (17 OK). A primeira rodada do h2 reprovou o `v3.109` (2 checagens: a chamada do resumo entrava na contagem de pedidos do provedor falso) e a do voz reprovou o `v3.103` (o provedor falso não reconhecia o pedido do resumo e quebrava); os dois falsos passaram a ignorar a chamada do resumo, e h2 e voz repetidos em volume novo fecharam verdes. `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build` do frontend ok (bundle `index-BWjUqtBM.js`, 378.589 bytes).

**Rodada completa da v3.115.0 (21/12/2026, na árvore; resumo falado da resposta direta no modo conversa por voz (v3.114) + subagente que não desiste na resposta vazia (v3.115)): 75 blocos, 78 testes, 1357 checagens, `fail 0`** — em três pedaços, cada um em volume limpo depois de `scripts/up-test.sh`: h1 38 blocos (39 testes, 743 checagens, 426 s), h2 35 blocos (36 testes, 541 checagens OK nos 34 blocos verdes, 264 s) e voz 2 blocos (3 testes, 60 checagens, 14 s). Bloco novo `v3.114: resumo falado na resposta direta do modo conversa por voz` (17 OK, ~5 s), que também cobre as correções do 3.115 (repetição da resposta vazia no subagente, chamada sem ferramentas da 2ª vez, fecho com o achado parcial). **`ferramentas 3.92` reprovou só na checagem de `web_search` real** ("fallback geral" :: `fonte=(nenhuma) n=0`): brave respondia 429 e duckduckgo 202, medido também pela API de produção (`busca indisponivel agora (brave: http 429 | bing-news: sem itens | google-news: sem itens | duckduckgo: http 202)`) — busca externa fora do ar no momento, não é do lote (as outras 12 checagens do bloco passaram); cerca de uma hora depois, com a busca de volta, o bloco repetido isolado (`SO_BLOCOS="ferramentas 3.92"`) fechou **13 OK / 2 testes / `fail 0`**, somando as 1357 checagens com nenhuma falha. Uma primeira rodada do h2 reprovou o `v3.102` (leitura) em uma checagem (`#16 corpo MCP e limites decodificados :: fetch failed`); repetido o h2 em volume novo, passou. `npx tsc` ok nas 3 configs; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build` do frontend ok (bundle `index-D7P3-1pm.js`, 379.439 bytes, com "Modo conversa por voz" 1× e `resumo_voz` 2×).

**Rodada completa da v3.113.0 (21/12/2026, na árvore; T077–T087: mover na fila, resposta completa com id, `ler_anexo`, regras do prompt e correções do incidente 94df0419): 74 blocos, 77 testes, 1336 checagens, `fail 0`** — em três pedaços, cada um em volume limpo depois de `scripts/up-test.sh` (os filtros saíram do `scripts/dividir_suite.py` da skill, 38 + 34 + 2): h1 38 blocos (39 testes, 743 checagens, 426 s), h2 34 blocos (35 testes, 533 checagens, 264 s) e voz 2 blocos (3 testes, 60 checagens, 21 s); soma 74 blocos / 77 testes / 1336 checagens. Bloco novo: `v3.113: resposta completa e entrega com id · mover fila · ler_anexo · falha honesta` (38 OK, ~17 s). Uma primeira rodada completa (volume único, 680 s) reprovou **11 blocos** (`v2.8`, `v2.9`, `v3.0`, `v3.23`, `v3.24`, `v3.67`, `v3.69`, `v3.70`, `v3.74`, `v3.103`…): eram checagens que fixavam o contrato anterior do fecho (1–2 frases, aviso de MCP, `terminou` sem resposta, fila por `criado_em`) e o `v3.0`, cuja janela do estouro não servia de turno normal — foram corrigidas nas checagens (a janela do estouro virou 1250 e o turno `sexta` passou a rodar na janela da compactação, 1800). `npx tsc -p tsconfig.tests.json` ok na mesma árvore.

**Rodada completa da v3.112.0 (21/12/2026, na árvore; coluna "último acesso" em Usuários + confirmação de arquivar lendo `dias_arquivar` real): 73 blocos, 74 testes, 1298 checagens — 1297 passando, 1 faltando** — em duas metades no mesmo ambiente (volume limpo depois de `scripts/up-test.sh`): h1 38 blocos (39 testes, 743 checagens, 473 s), h2 35 blocos (36 testes, 542 checagens OK, 287 s; a união dos `✔` dá os 73 títulos). **`ferramentas 3.92` reprovou só na checagem de `web_search` real** ("fallback geral" :: `fonte=(nenhuma) n=0`): brave respondia 429 e duckduckgo 202 tanto do host quanto de dentro do container, e a própria API de produção devolvia `busca indisponivel agora (brave: http 429 | bing-news: sem itens | google-news: sem itens | duckduckgo: http 202)` — busca externa fora do ar no momento, não é do lote (os outros 12 OK do bloco passaram). `v2.7` passou de 57 para 59 OK (as 2 checagens novas: conta autenticada com carimbo ISO recente; campo presente em toda linha, ISO ou null). Prova ao vivo (Playwright, container de teste, operador `op`): tabela de 6 colunas com cabeçalho "último acesso" e linha `teste` = "hoje 11:04", celular 390×844 em cartão (`data-rot="último acesso"`), `scrollWidth == clientWidth` nos dois; confirmar de "arquivar esquecidos" leu "180 dias" e, depois de `PUT /config/esquecimento {dias_arquivar:90}`, "90 dias"; `GET /usuarios` devolveu `op` e `teste` com carimbo ISO recente e `suite-op2` (nunca acessou) com `null`. `tsc` nas 3 configs ok; `npm run build` do frontend ok (bundle `index-ZG5pNw2Y.js`, 377,34 kB).

**Rodada completa da v3.111.0 (21/12/2026, na árvore; tela de Usuários em tabela — só `frontend/src/components/Gavetas.tsx` mudou, nenhum bloco de teste novo): 73 blocos, 74 testes, 1296 checagens, `fail 0`** — em duas metades no mesmo ambiente (volume limpo depois de `scripts/up-test.sh`; os tokens de `h1.txt`/`h2.txt` foram regenerados resolvendo também os `const blocoXxx = "…"` — a divisão antiga cobria 71 de 73): h1 36 blocos (37 testes, 721 checagens, 424 s), h2 37 blocos (38 testes, 575 checagens, 246 s); a união dos `✔` dá os 73 títulos, nenhum sobrando. `tsc` nas 3 configs ok; `npm run build` do frontend ok (bundle `index-D7Twf5VQ.js`, 376,81 kB). Prova ao vivo (Playwright, container de teste, operador `op`): tabela de 5 colunas e 1 linha (`teste`), resumo no cabeçalho, filtro/limpar/abrir/voltar por clique real, `apagar` nascendo vermelho (`rgb(248, 81, 73)`) com 2ª fase "apagar de verdade?", `gerar chave nova` com 2ª fase "trocar a chave?", celular 390×844 em cartão (`data-rot`), `scrollWidth == clientWidth` nos dois.

**Rodada completa da v3.110.0 (21/12/2026, na árvore; prompt do principal com a capacidade do subagente + remoção do código morto): 73 blocos, 74 testes, 1296 checagens, `fail 0`** — em três pedaços, cada um em volume limpo depois de `scripts/up-test.sh` (e `SO_BLOCOS` tirado do ambiente antes): h1 38 blocos (39 testes, 741 checagens), h2 33 blocos (34 testes, 495 checagens) e voz 2 blocos (3 testes, 60 checagens); soma 73 blocos / 74 testes / 1296 checagens. `npx tsc` nas 3 configs ok; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build` do frontend ok (mesmo bundle `index-CgA1B1uI.js`, 376,96 kB — o front só perdeu exports sem uso). Dois ajustes de teste causados pelo lote: `v3.0` — o prompt fixo maior (476 tokens) fez o turno normal somar 930 contra 900 disponíveis na janela 960; a janela do estouro virou 1010 (950 disponíveis: o turno normal 930 cabe; a pergunta de 1998 chars = 504 + prompt 476 = 980 estoura) e a pergunta foi a 111 repetições (teto de 2000 chars); `v3.74` — o "dos N" comparado entre a rota JSON e a SSE é o tamanho do JSON do `rodar_python`, que carrega `ms` e varia 1 dígito entre execuções (26719 × 26720): a comparação virou normalizada `(dos N)`. `scripts/dividir_suite.py` não via os blocos de título em variável novos (`blocoUnificado`, `blocoGestao`) e a divisão saiu 71/73; o regex da skill passou a aceitar qualquer `const blocoXxx = "..."`.

**Rodada completa da v3.109.0 (20/12/2026, na árvore; texto e voz com o mesmo agente + subagente + fila e gestão do subagente pelo principal): 73 blocos, 74 testes, 1296 checagens, `fail 0`** — uma chamada só (646 s), volume limpo depois de `scripts/up-test.sh` (`SO_BLOCOS` tirado do ambiente do shell antes: ele estava exportado de uma rodada filtrada e a primeira tentativa rodou só 3 blocos). Blocos novos: `v3.109: texto e voz — mesmo agente, subagente e fila dos dois lados` (40 OK) e `v3.110: principal enxerga e gerencia o subagente (status, cancelar, remover da fila)` (33 OK). Adjacentes: `v3.103` 51 OK. `npx tsc -p tsconfig.json --noEmit`, `-p tsconfig.tests.json`, `-p frontend/tsconfig.json` ok; `npm run test:unit` 22/22; `npm run test:conversa` 7/7; `npm run build:frontend` ok (bundle novo `index-CgA1B1uI.js`, 376,96 kB). Depois do bump para 3.109.0, `tsc` (3 configs) ok de novo. **Não medido:** o clique real no painel (a fila de fecho do chat de texto no `Chat.tsx` — poll em `/chat/voz/fecho` + recarga ao fechar — não tem teste de navegador; o contrato do servidor está coberto pelos dois blocos).

**Rodada completa da v3.108.0 (20/12/2026, na árvore; os três defeitos da revisão da 3.107 corrigidos + guarda de "prometeu checar" sem delegar): 71 blocos, 1218 checagens, `fail 0`** — em quatro pedaços, cada um em volume limpo depois de `scripts/up-test.sh`: h1 38 blocos (39 testes, 736 checagens), h2 29 blocos (30 testes, 410 checagens), h3 2 blocos (3 testes, 12 checagens: `v3.106` + freio de força bruta) e h4 2 blocos (3 testes, 60 checagens: `v3.103` 51 OK + `v3.104` 9 OK). Blocos afetados antes: `SO_BLOCOS="v2.8:,v2.9:,v3.0:"` = 43 + 41 + 38 OK. `npm run test:unit` 22/22, `npm run test:conversa` 7/7 (novo: repetir preserva o `voz: true` do turno original e volta a texto com aviso quando o modo está desligado), `tsc -p tsconfig.json --noEmit`, `-p tsconfig.tests.json`, `-p frontend/tsconfig.json` ok e `npm run build:frontend` ok (bundle novo `index-BBPzSPOq.js`). **Vermelho provado** no `dist/provider.js` do container de teste (sem a guarda de orçamento, sem a de ferramentas e sem a de promessa): v3.0 1 falha e v3.103 9 falhas; restaurado, verde de novo. O teste de conversa reprova no store antigo (falta `repetirUltima`). Pitfall medido: a primeira guarda comparava a estimativa TOTAL (com ferramentas) com o teto e derrubava 15 blocos com 422 (58 ferramentas = 11.189 tokens contra 7.168 disponíveis no provedor de teste, janela 8k); a versão final barra só quando instruções + pergunta — o que a compactação não corta — passam do teto.

**Rodada completa da v3.107.0 (20/12/2026, na árvore; modo conversa com o prompt fixo do sistema + prompt da conta, e as correções da revisão do Codex): 72 blocos, 1218 checagens, `fail 0`** — em três pedaços, cada um em volume limpo depois de `scripts/up-test.sh`: h1 com 38 blocos (39 testes, 737 checagens, 420 s), h2 com 31 blocos (32 testes, 422 checagens, 203 s) e os blocos de voz `v3.103,v3.104,v3.106` em volume novo (3 blocos, 4 testes, 59 checagens: 40 + 9 + 10). `npm run test:unit` 22/22, `npm run test:conversa` 6/6, `tsc -p tsconfig.json --noEmit` ok e `npm run build:frontend` ok na mesma árvore.

**Rodada filtrada da v3.107.0 (20/12/2026, na árvore; prompt fixo de voz + prompt da conta): bloco de voz verde e vermelho provado** — `scripts/up-test.sh`; `SO_BLOCOS="v3.103,v3.104,v3.106"` = 3 blocos, 4 testes, 59 checagens, `fail 0`; `SO_BLOCOS="v3.103"` = 1 bloco, 40 OK (3 checagens novas: prompt fixo antes do da conta em TODA chamada do principal, chat de texto só com o prompt da conta; repetição da resposta vazia no modo conversa delega e cria a tarefa). **Vermelho provado**: no `dist/provider.js` do container de teste, tirado o `rodadas--;` das duas repetições de resposta vazia, a checagem nova "voz repete a resposta vazia e ainda delega na repetição" reprovou e o bloco voltou a 1 falha (a resposta do turno veio vazia, sem tarefa); restaurado o arquivo, 40 OK de novo.

**Rodada completa da v3.106.0 (20/12/2026, na árvore; `conversa_id: 0` abre conversa nova e botão "Parar fala" no modo conversa): 71 blocos, 72 testes, 1203 checagens, `fail 0`** — em duas metades, cada uma em volume limpo depois de `scripts/up-test.sh`: h1 com 38 blocos (39 testes, 737 checagens, 397 s) e h2 com 31 blocos (32 testes, 422 checagens, 192 s); os dois blocos de voz registrados por variável (`v3.103:`, `v3.104:`) rodaram depois em volume novo: 2 blocos, 3 testes, 44 checagens. `npm run test:unit` 22/22, `npm run test:conversa` 6/6, `tsc -p tsconfig.json --noEmit` ok, `npx tsc -p tsconfig.tests.json --noEmit` ok e `npm run build` ok (raiz e `frontend/`) na mesma árvore.

**Rodada filtrada da v3.106.0 (20/12/2026, na árvore; `conversa_id: 0` abre conversa nova + botão "Parar fala" no modo conversa): bloco novo + vizinhos verdes** — `scripts/up-test.sh`; `SO_BLOCOS="v3.106"` = 1 bloco, 10 checagens, `fail 0`; `SO_BLOCOS="v3.97,v3.81,v3.103"` = 3 blocos (8 + 12 + 35 = 55 checagens), `pass 4 / fail 0`; `npm run test:conversa` 6/6 (teste novo: rascunho manda `conversa_id: 0` e adota o id que volta), `tsc -p tsconfig.json --noEmit` ok, `npx tsc -p tsconfig.tests.json` ok e `npm run build` ok na mesma árvore. A rodada completa vem antes do push.

**Rodada completa da v3.105.0 (20/12/2026, na árvore; voz com transcrição online, janela de conversa de 45 s, frase incompleta juntada, chamado curto e aviso da janela): 70 blocos, 71 testes, 1193 checagens, `fail 0`** — em metades, cada uma em volume limpo depois de `scripts/up-test.sh`: h1 com 34 blocos (35 testes, 698 checagens) e h2 com 34 blocos (438 checagens; o `ferramentas 3.92` reprovou só na checagem de `web_search` real — a busca externa não trouxe resultado naquele instante — e passou isolado em volume novo: 1 bloco, 13 OK). Os dois blocos de voz registrados por variável (`v3.103:`, `v3.104:`) ficaram fora dos tokens derivados dos títulos e rodaram depois em volume novo: 2 blocos, 3 testes, 44 checagens. `npm run test:unit` 22/22, `npm run test:conversa` 5/5, `tsc -p tsconfig.json --noEmit` ok e `npm run build` ok na mesma árvore.

**Rodada filtrada da v3.105.0 (20/12/2026, na árvore; voz com transcrição online + janela de conversa + retenção de frase incompleta + aviso da janela): 2 blocos, 3 testes, `pass 3 / fail 0`** — `scripts/up-test.sh` e `SO_BLOCOS="v3.104,v3.103"` (9,4 s; primeira passada 7,8 s antes dos ajustes); `tsc -p tsconfig.json --noEmit` ok e `npm run build` ok na mesma árvore. A rodada completa vem antes do push.

**Rodada mais recente (20/12/2026, v3.104.0 com modo conversa, voz do servidor e fila do subagente): 70 blocos, 71 testes, 1193 checagens, `fail 0`** — em **duas metades** (35 + 35 blocos: 381 s + 199 s = 580 s de runner, logs `suite_h1.log`/`suite_h2.log`), cada metade em volume novo depois de `scripts/up-test.sh`; `npm run build` ok, `npx tsc -p tsconfig.tests.json --noEmit` ok, `npm run test:unit` 22/22 e `npm run test:conversa` 5/5 na mesma árvore. Dois blocos novos: `v3.103` (voz: principal só delega, subagente executa e o fecho volta em ordem de fila; 35 checagens) e `v3.104` (voz pelo servidor, motores falsos; 9 checagens). Antes dela, **rodada (18/12/2026, v3.102.0 com a revisão das ferramentas de máquina): 68 blocos, 69 testes, 1149 checagens, `fail 0`** — em **uma chamada só** (514 s de runner, log `suite_completa.log` no cache de scratch), volume novo depois de `scripts/up-test.sh`; `npm run test:unit` 22/22 e `npm run test:conversa` 5/5 na mesma árvore. Três blocos novos: `v3.102: correções da revisão de 18/12 (graves)` (39 checagens, 20 s), `v3.102: revisao 18/12 — leitura, execucao e limites` (30 checagens, 6 s) e `v3.102: revisao 18/12 — uso e ajustes` (25 checagens, 5 s). Antes dela, na mesma data (v3.101.0, 390 s + 132 s = 522 s): 65 blocos / 66 testes / 1055 checagens; o bloco novo era `v3.101: fila do download do cliente — no máximo 2 por vez` (7 checagens, ~1 s). Da rodada anterior (11/12) vem
`v3.100: auto-update pela versão do cliente e pelo hash do binário` (7 checagens, ~18 s) e o `v3.99:
cliente copiado` caiu de 124 s para ~11 s (a recolagem da chave deixou de baixar 119 MB). Rodada
anterior (08/12/2026, v3.99.0): 63 blocos, 65 testes, 1040 checagens, `fail 0`, em
**duas metades** por `SO_BLOCOS` (31 + 32 blocos; 414,6 s + 181,4 s = 596 s de runner), cada metade em
volume novo depois de `scripts/up-test.sh`. Antes dela, no mesmo dia: 62 blocos / 1030 checagens (439 s + 166 s); 07/12: 61
blocos / 62 testes / `fail 0` em 623,7 s (v3.98.0 — a rodada não contou as checagens no log); 04/12: 61
blocos / 1019 checagens / 786 s em uma chamada só (v3.97.0, log `/tmp/suite397.log`) e 60 blocos / 1011
checagens / 683 s (v3.96.0). Os dois blocos novos da 3.99 somam **18 checagens**: `v3.99: lixo de disco`
(8, ~3 s) e `v3.99: cliente copiado` (10, ~15 s).

> **Como dividir sem errar (pegadinha medida em 07/12, re-medida em 08/12 com 63 blocos):** dezenas de nomes
> de bloco **têm vírgula**, e
> `SO_BLOCOS` é separado por vírgula — colar a lista de nomes completos parte o filtro. Receita: extrair os
> nomes (`grep -o 'bloco(t, "[^"]*"' tests/e2e.test.ts`), cortar na primeira vírgula e, de cada um, pegar o
> **menor prefixo único** no conjunto; o `freio de força bruta` fica
> sempre na segunda metade, porque ele bloqueia o IP e tem de ser o último. Guardar os dois filtros em
> arquivo (`h1.txt` / `h2.txt`) e conferir: nenhum filtro pode conter vírgula. Em 08/12 a conta saiu
> 31 + 32 blocos com a primeira metade mais lenta (414 s contra 181 s) — metade não é metade de tempo.

**Camada nova fora da suíte de contrato: o estado do chat.** `npm run test:conversa` (compile próprio
em `tsconfig.conversa.json`, sem React e sem rede) roda `tests/conversa.test.ts` — **5 testes** que
provam o que nenhuma rota alcança: a chave passada ao transporte é a da CONVERSA (não a da gaveta),
`pedirParada` acha o id nessa chave, `semear` preserva a pergunta do turno em curso, `reativar` ignora
tarefa de outra conversa e o segundo leitor do mesmo stream não abre. Antes da 3.97 não havia teste
nenhum tocando `frontend/src/lib/conversa.ts`.

### 9.0 O que mudou na v3.96 (medido 04/12)

- **Guarda de ambiente sujo**: a suíte abre conferindo contas e nenhum documento arquivado de rodada
  anterior; se o banco não está limpo, falha em **1 s** dizendo `rode scripts/up-test.sh` em vez de dar
  vermelho em bloco que nada tem a ver (era o que mais custava rodada de 11 min jogada fora).
- **Um reinício de container em vez de dois**: `v3.19` não reinicia mais; `v3.1` reinicia uma vez e
  prova as duas coisas (chave repetida sob outro nome + boot preservando instruções e provedor).
- **Esperas fixas viraram espera de condição** (`esperarJob`, `falsoNoAr`): o job é consultado com
  recuo 300 ms → 3 s até concluir, e o provedor falso é esperado pela porta em vez de `dormir(1200)`.
- **Relatório de tempo no fim**: cada bloco com seu tempo e os 10 mais lentos (foi assim que se viu a
  suíte chegar a 11 min sem ninguém notar).
- **`subirFalso(porta)` mata a porta antes de subir o falso**: o `docker exec -d` não acusa
  `EADDRINUSE`, então falso de bloco antigo ainda vivo (o `v3.2` deixa o dele 200 s na 9917) atendia no
  lugar do novo e o `v3.42` reprovava por resposta de outro roteiro. Medido nesta rodada.

### 9.1 Tempo: o que foi tentado e o que deu (medido 04/12)

Três rodadas completas no mesmo dia, mesma máquina: **605 s** (58 blocos, antes), **627 s** e
**683 s** (60 blocos, depois). O ganho esperado — até 46 s das 61 esperas fixas e ~22 s de um reinício
a menos — **não apareceu**: os blocos de ingestão/boot dominam (top 10 = 327 s) e o tempo do runner varia
50–80 s entre rodadas na mesma máquina. O que ficou de fato: um reinício a menos, zero espera fixa no
caminho do job, e um número por bloco para cobrar regressão. **Não prometer ganho de tempo de espera
sem medir a rodada inteira duas vezes** — foi o erro desta versão.

### 9.2 O que a v3.97 acrescentou (medido 04/12)

- **`v3.97 T072` (8 checagens, ~1,4 s)**: `/chat/tarefas` devolve `conversa_id` e, com o filtro, a
  conversa B **não** recebe a tarefa de A (mesma gaveta); `conversa_id` não numérico = **422** (filtro
  ignorado em silêncio mentiria a lista); cancelada some da lista. Usa provedor falso que segura o
  turno ~6 s e exige `CONTAINER` + chave de operador — sem isso o bloco se declara **não executável**
  (nunca verde falso).
- **`tests/conversa.test.ts`**: a unidade do estado, fora da suíte de contrato (ver começo do §9).
  Rodar antes de mexer em `frontend/src/lib/conversa.ts` — é o teste que pega "a tarefa foi para a
  chave errada" sem abrir navegador.
- **Prova de tela (camada visual, 04/12)**: clique real no ambiente de teste com o falso de 30 s —
  A rodando → B sem a pergunta de A → volta em A com a pergunta na tela → "parar" em 1 s com o aviso
  `parada pelo usuário — o que chegou ficou gravado` → fala no meio (`você, no meio: …` no rastro) →
  "+ nova conversa" sem criar linha "0 mensagens". O print não foi salvo nesta rodada (a captura do
  Chrome travou por timeout com a janela cheia de abas); a evidência registrada é o texto do DOM lido
  depois de cada clique, na nota de 04/12 de `testes/skill_e2e/tarefas_teste.md`.

Os tempos de 03/12 e o recorte em quatro partes continuam válidos como histórico de quando uma chamada
de terminal cortava em 600 s; hoje a rodada inteira cabe em uma chamada só.

### 9.3 O que a v3.98 acrescentou (medido 07/12)

- **3 checagens novas no bloco de abertura**: o pacote do front que o servidor entrega é baixado e
  lido — tem de conter a seção `Administração` e **não** pode conter o rótulo `"Painel"` (a tela
  saiu). Prova no arquivo servido, não na árvore: um front que não foi para a imagem reprova aqui.
- **Prova de tela (camada visual, 07/12)**: clique real no ambiente de teste — Configurações › Sistema
  com o menu já separado (`Chat, Máquinas, MCP, Habilidades, Arquivos` · filete · `ADMINISTRAÇÃO` ·
  `Usuários, Configurações`) e a linha `acervo: 2 contas · 0 documentos · 0 trechos`. Também medido:
  `#/painel` cai no Chat. A captura direta do daemon travou por timeout (duas tentativas); a imagem
  entregue é o DOM real serializado renderizado com o CSS do build (`left` idêntico, zero injeção na
  tela viva).

### 9.4 O que a v3.99 acrescentou (medido 07/12)

- **`v3.99: lixo de disco — pasta de anexo sem ficha morre na faxina` (8 checagens, ~3 s)**: é o primeiro
  teste que olha o **volume**, não a resposta HTTP. Monta três pastas em `dados/anexos/teste` dentro do
  container (uma órfã com `mtime` de janeiro, uma órfã recém-criada, e uma pasta de anexo subido pela API
  com o byte envelhecido à mão), chama `POST /decay` e cobra: a órfã parada **sumiu do disco**, a recém-criada
  **sobreviveu** (upload em andamento), a que tem ficha **sobreviveu** e o `GET /anexos/:id` continua 200, e
  `expurgo.lixo_pastas ≥ 1` com `lixo_bytes` condizente. No fim apaga o próprio anexo pelo fluxo da tela
  (`/arquivos/excluir` + esvaziar lixeira) e exige **zero rastro** no volume — se a limpeza do disco falhar,
  o rastro reprova.
- **Exige `CONTAINER`** (mesma regra dos blocos que mexem no container): sem ela o `docker exec` virou
  ruído e o bloco tem de se declarar não executável, nunca verde falso.
- **Por que este bloco era necessário:** até aqui nenhuma checagem provava o que acontecia com o **byte**
  depois que a ficha morria — a retenção da v3.45 apagava a linha e o arquivo ficava, e a suíte continuava
  verde porque o arquivo sem ficha é invisível para todas as rotas. Teste de disco é a única forma de pegar
  o lixo que não tem porta de entrada.
- **O corte de idade (8 dias = `arquivosDias + 1`) é o que o bloco exercita**, não um valor fixo: a órfã
  nova de janeiro morre, a de hoje não.

### 9.5 O que a v3.99 acrescentou no cliente de máquina (medido 08/12)

- **`v3.99: cliente copiado — mesmo arquivo serve em várias máquinas` (10 checagens, ~15 s)**: o único
  bloco da suíte que roda o **binário de verdade** do cliente (Linux, baixado do painel pelo caminho da
  tela: `POST /maquinas/cliente/linux/bilhete` → `GET` do bilhete). Ele prova, em sequência: o arquivo
  baixado tem o rodapé `MRQK` com a chave; a máquina A ativa com ele; uma **cópia** do mesmo arquivo (outro
  `HOME`, outro `--host`) ativa sozinha e as duas ficam na mesma conta; o conf guarda a chave do cliente;
  partindo de um arquivo **sem** chave (o estado em que a produção ficou) com a chave só no conf, a máquina C
  ativa; o auto-update — forçado com `NEXOS_CLIENTE_VERSAO=0.0.1` **e** `NEXOS_CLIENTE_VERSAO_BUILD=0.0.1`
  (a partir da 3.100 as duas versões descem juntas; fingir só a do produto não basta), que finge cliente
  velho — **recola a chave** no arquivo; e esse arquivo pós-update ainda ativa uma quarta máquina. Desde a
  3.100 a recolagem acontece **sem download**: os bytes são os mesmos, então o cliente copia o exe, assa a
  chave na cópia e troca o arquivo (no Linux o exe em execução recusa escrita, `ETXTBSY`) — o bloco caiu de
  124 s para ~11 s. No fim apaga as
  máquinas criadas e confere que não sobrou nenhuma.
- **Por que ele precisou existir:** nenhum bloco tocava o cliente real — os blocos de máquina usam um
  cliente **falso** (script) que nunca passou pelo auto-update. O defeito de 08/12 ("copiar o cliente para
  outra máquina não funciona") vivia justamente no arquivo em disco, e a suíte ficava verde.
- **Cuidados que o bloco toma:** cada execução usa `HOME` próprio (o cliente guarda o token e a chave em
  `~/.nexos-maquina.json`, nunca ao lado do exe), hostnames próprios (`--host e2e-…`) e `--sem-janela` (sem
  abrir navegador no host de teste). Como o update **relança** o cliente num processo separado, o bloco
  mata por `pkill -9 -f <pasta do teste>` — `child.kill()` sozinho deixa o sucessor vivo.
- **O que ficou medido no caminho:** o cliente atualiza **antes** de conectar (o boot faz
  `await verificarAtualizacao(); conectar();`), e o processo filho herdava `NEXOS_CLIENTE_VERSAO` — com a
  versão forçada, o sucessor se via velho de novo e rebaixava 120 MB em loop. `relancar` agora descarta
  essas duas variáveis.

### 9.6 O que a v3.100 acrescentou no auto-update (medido 11/12)

- **`v3.100: auto-update pela versão do cliente e pelo hash do binário` (7 checagens, ~18 s)**: roda o
  binário real três vezes, com `NEXOS_CLIENTE_VERSAO`/`NEXOS_CLIENTE_VERSAO_BUILD` fingindo cliente velho.
  Prova: (1) o contrato de `/maquina/atualizacao` traz `versao_cliente`, `binario.linux.{bytes,sha256}` e
  `cliente.linux`; (2) o `sha256` publicado é o do **arquivo em disco** servido pela rota, e o tamanho bate;
  (3) cliente com a mesma versão do cliente **não baixa** e não encosta no arquivo; (4) versão do cliente
  maior com **bytes diferentes** → baixa, troca e **recoloca a chave** no exe novo; (5) cliente **sem** build
  embutido (o exe em campo hoje) cai na versão do produto e, com bytes iguais, também não baixa.
- **Como a prova é lida:** pelo painel local do cliente (`/api/estado`), que é o mesmo estado que a tela do
  dono mostra — `conferido_em`, `conferido_para` e `conferencia.resultado` (`em-dia`, `mesmos-bytes`,
  `adiado`…). O `stdout` do processo não serve: com `--sem-janela` o cliente o encerra.
- **Duas armadilhas que o bloco documento:** os três clientes do bloco compartilham o **mesmo arquivo de log**
  (o log nasce ao lado do exe, não no `HOME`), e a porta do painel é fixa com salto para a próxima livre —
  por isso o teste procura a porta que responde **com o host dele**, em vez de confiar na primeira linha do log.
- **O que o bloco pegou no produto:** (a) a leitura do exe de 119 MB acontecia com o laço de conexão preso e a
  máquina ficava ~27 s offline (agora cede o tick antes de ler); (b) três saídas mudas do update deixavam a
  tela em "conferindo" para sempre (agora todo caminho grava um resultado); (c) recolocar a chave direto no
  exe em execução falha no Linux (`ETXTBSY`) — passou a ser numa cópia, com troca por `rename`.

Histórico 03/12/2026 (v3.92.1) — 57 blocos nomeados (o runner reporta `tests N+1` porque conta o teste-raiz da suíte junto), **911 checagens**
**medidas em 03/12/2026 (v3.92.1), nas quatro partes abaixo: 377 + 228 + 213 + 93, `fail 0` em todas** (logs
`run392A1.log` / `run392A2b.log` / `run392A3.log` / `run392B2b.log`, no cache de scratch da sessão). A conta
anterior — 898 checagens em 56 blocos (v3.91.9) — ficou superada pelo bloco `ferramentas 3.92` (11 checks + 2 da
descrição do `analisar_imagem` na 3.92.1, medidos no bloco filtrado: 1 teste, `fail 0`).
A corrida inteira custa ~12 min de runner (287 + 260 + 68 + 83 s) e **estoura o
teto de 600 s de uma chamada de terminal**: o que fecha o portão são as **quatro partes** por `SO_BLOCOS`, **cada
uma precedida de `scripts/up-test.sh`** (volume novo, banco zerado; com a imagem no cache a subida custa ~50 s):

| Parte | `SO_BLOCOS` (trechos exatos) | Rodada medida (03/12, v3.92.1) |
|---|---|---|
| A1 | `v1.8:,MCP: JSON-RPC,v3.36:,v3.37:,v1.10:,arquivos: upload,imagem: OCR,v2.7:,v2.8:,v2.9:,v3.0:,v3.1:,v3.2:,v3.3:,v3.4:,v3.5:` | 16 blocos = 17 testes / **377** checagens em **287 s** |
| A2 | `v3.6:,v3.7:,v3.9:,v3.13.1:,v3.15:,v3.8:,v3.18:,v3.19:,v3.60:,v3.23:,v3.24:,v3.42 fala,v3.43:,v3.45:,v3.46:,v3.50:` | 16 blocos = 17 testes / **228** checagens em **260 s** |
| A3+B1 | `v3.51:,v3.52:,v3.53:,v3.58:,v3.67:,v3.69:,v3.70 resgate,v3.71 settings,v3.74 guarda,v3.81,v3.83,v3.84,explorador,v3.87` | 14 blocos = 15 testes / **213** checagens em **68 s** |
| B2 | `ferramentas 3.88,ferramentas 3.89,ferramentas 3.90,ferramentas 3.91,ferramentas 3.92,freio` | 11 blocos = 12 testes / **93** checagens em **83 s** (`ferramentas 3.91` pega 3.91, 3.91.4, 3.91.5, 3.91.7, 3.91.8 e 3.91.9; `ferramentas 3.92` é o bloco do envelope/ledger/fallback; o `freio` é o ÚLTIMO) |

**Contagem de ledger se mede ANTES da chamada que provoca o efeito (medido 03/12, v3.92.0).** O bloco
`ferramentas 3.92` tirava o `count(*)` das linhas de recusa DEPOIS de disparar a recusa: a própria linha já
estava contada, o incremento dava `1 -> 1` e a checagem ficou vermelha com o produto certo (o motivo da
recusa estava na linha, literal). Regra: em teste de "apareceu uma linha nova", o antes é antes do estímulo.

**Cada parte precisa do `up-test.sh` ANTES — repetir o filtro no mesmo container dá vermelho falso.** Medido em
03/12: a parte A1 re-rodada sem subir de novo caiu em **194 ms** com `429 muitas tentativas de chave; tente de
novo em 44s` (o `freio` da rodada anterior tinha limitado o IP do cliente de teste) e o bloco MCP morreu em
`erro 422` — cara de defeito de produto, era sujeira de rodada. O `up-test.sh` faz `down -v`: volume novo, IP novo.

**A ordem dentro da parte é `up-test.sh` → carregar o env → `npm test` (medido 03/12).** O `up-test.sh` GERA
chaves novas a cada subida e reescreve o env da sessão: carregar o env ANTES dele deixa o `TESTKEY` da rodada
anterior, o banco novo não conhece a chave e a parte inteira cai em `chave nao habilitada` → o freio conta as
tentativas e devolve `429 muitas tentativas de chave` em cascata. Vermelho medido duas vezes assim: a parte A2 com
**6 blocos vermelhos e 0 checagens** (`v3.6`, `v3.7`, `v3.9`, `v3.13.1`, `v3.15`, `v3.8`) — cara de defeito de
produto, era chave velha. Com o env carregado DEPOIS da subida, a mesma parte passou **16 blocos / 228 checagens,
fail 0**. O `CONTAINER`/`DBCONTAINER` do env também são obrigatórios: sem eles os blocos que sobem provedor falso
dentro do container marcam 1 check em 2 ms e ficam verdes sem rodar nada.

**Duas metades não cabem** (medido em 03/12): a metade dos blocos antigos (32 blocos, até `v3.50:`) foi **cortada
aos 591 s** com os 32 verdes e sem o resumo do runner — `Promise resolution is still pending but the event loop
has already resolved`. Verde cortado não é verde: refazer em partes que caibam. O filtro aceita **qualquer trecho
do título**, e é por isso que os tokens da tabela levam **dois-pontos** (`v3.6:` não pega `v3.60:`; `v3.8:` não
pega `v3.81`): sem o dois-pontos, `v3.1` arrasta `v3.13.1`, `v3.15`, `v3.18` e `v3.19` para a parte errada.

**Duas metades não cabem mais** (a divisão de 06/11 estava nos 298 s): medido em 18/11, uma metade de 21 blocos
foi cortada aos **410 s com 19 blocos concluídos** — os blocos de ingestão/OCR são caros (`v1.8` 56 s,
`arquivos` 54 s, `v3.37` 33 s, `v3.1` 36 s) e não há como partir um bloco ao meio. Assinatura de corrida cortada:
`tests N / pass N-1 / cancelled 1` + "Promise resolution is still pending" — verde falso, refazer.

**As chaves são lidas DEPOIS da subida.** `up-test.sh` regrava `nexos_test_keys.env`; rodar
`set -a; . …/nexos_test_keys.env` antes do script deixa a rodada com a chave da rodada anterior e os blocos
caem em cascata (medido: 7 blocos vermelhos com `fail 7`, o primeiro em 292 ms — cara de defeito de produto).
Ordem fixa: `up-test.sh` → `set -a; . env; set +a` → `npm test`.

**`npm` do PATH é um wrapper com `--prefix` global** (`/opt/data/.local/bin/npm`): `npm test` dentro do repo
morre em `Missing script: "build:tests"`. No nexos, rode com `PATH=/usr/local/bin:$PATH`.

**Rodada de 19/11/2026 (v3.76.0, T059 b) — verde nas três partes**, com lotas de 14 blocos em vez das de cima
(o corte é escolha, desde que cada parte nomeie os pulados e o primeiro lote leve o `v1.8` com banco limpo):
A `v1.8:,MCP:,v3.36,v3.37,v1.10,arquivos:,imagem:,v2.7:,v2.8:,v2.9:,v3.0:,v3.1:,v3.2:,v3.3:` → 15 testes /
261 s; B `v3.4:,v3.5:,v3.6:,v3.7:,v3.9,v3.13.1,v3.15,v3.8:,v3.18:,v3.19:,v3.60:,v3.23:,v3.24:,v3.42` →
15 testes / 191 s; C `v3.43:,v3.45:,v3.46:,v3.50:,v3.51:,v3.52:,v3.53:,v3.58:,v3.67:,v3.69:,v3.70 resgate,`
`v3.71 settings,v3.74 guarda,freio de força bruta` → 15 testes / 90 s. `pass 15 / fail 0` em cada parte,
nessa ordem sobre o mesmo volume limpo. Primeira tentativa sem recriar o volume: `v1.8` vermelho por resíduo
(ver §1) — refazer com banco limpo resolveu, nenhum código mudou entre as duas.

Checagens por bloco (somam as 693): v1.8 38 (era 33; +5 na 3.76) · MCP 27 · v3.36 MCP por conta 15 · v3.37 SO do Windows 4 · v1.10 24 · arquivos 20 ·
imagem/OCR 10 · v2.7 painel/usuarios/chat 42 · v2.8 prompt/MCP interno/externo/rodadas/segredo 39 ·
v2.9 markdown/streaming/fila 41 · v3.0 memória/orçamento/escopo 39 · v3.1 boot/chave repetida 3 ·
v3.2 silêncio 9 · v3.3 tarefa 17 · v3.4 perfis 11 · v3.5 esquecimento-faxina 19 · **v3.6 maquinas 35** (v3.75: +5) ·
v3.7 chave-cliente 14 · v3.9 painel 7 · v3.13.1 cliente atravessa o deploy 9 ·
v3.15 rastro do turno 16 · v3.8 vocab e falas 11 · v3.18 básico de chat 36 · v3.19 provedores 27 ·
v3.60 padrão e memória 6 · v3.23 telas 12 · v3.24 código ao vivo 5 · v3.42 steering 11 ·
v3.43 túnel grande 5 · v3.45 arquivo grande 11 · v3.46 navegador -> máquina 11 · v3.50 8 · v3.51 10 ·
v3.52 7 · v3.53 13 · v3.58 8 · v3.67 8 · v3.69 comportamento da conta 5 · v3.70 resgate 11 ·
v3.71 settings nos lugares certos 20 · **v3.74 guarda do laço 27** · rate-limit 2.


## 10. O que a suíte NÃO prova do rastro (T041/v3.34)

A trilha do turno tem contrato no bloco `v3.15` (linhas, ordem, tipos), mas três coisas só se
provam olhando a tela com o navegador de verdade:

| O que | Como foi medido |
|---|---|
| **Ordem cronológica por `em`** | turno real com 2 ferramentas: `em` de cada linha não-decrescente, e a tela desenha nessa ordem mesmo se os eventos chegarem trocados |
| **Linha viva da ferramenta** | `ferramenta_inicio` abre "Consultando X… Ns" e o evento de fim fecha a MESMA linha (não cria outra) |
| **40px de toque no celular** | `getBoundingClientRect()` do cabeçalho a 390px de largura |
| **"Preparando…" antes do 1º sinal** | nenhum texto solto enquanto o provedor não manda nada; some quando o rastro existe |

Se um dia isso puder rodar sem navegador, vira bloco da suíte.
