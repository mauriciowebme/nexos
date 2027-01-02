# Lista de Tarefas de Teste E2E — Nexos (camada VISUAL: clique real na tela)

> **Legenda**: `[ ]` pendente | `[x]` concluído | `[!]` falhou | `[-]` em progresso
> **Última atualização**: 02/01/2027 01:15 (BRT)
> **Escopo deste arquivo**: só o que exige **olho na tela** (render, ordem dos botões, clique que salva).
> Rota, papel, isolamento e protocolo do provedor são da suíte de contrato (`tests/e2e.test.ts`,
> alvo/modo em `docs/testes.md`) — não se repetem aqui.
> **Método**: skill canônica `suite-de-testes` → anexo da camada visual (inicialização, ledger,
> credenciais) → mecânica de navegador na canônica `e2e-cdp-browser-harness`.

---

## Pré-condição reutilizável (a semente desta camada — criar UMA vez, não redesenhar o mundo)

| Item | Valor |
|---|---|
| Alvo | instância **descartável** de teste, nunca produção (`scripts/up-test.sh`) |
| Tela | `http://<gateway-da-rede-do-compose>:8002/painel/` — Chromium dirigido por CDP |
| Login | papel `usuario` (semente `teste:`) para a tela comum; operador (`op:`) para ver "Usuários". A chave **não** mora neste repo: fica no arquivo de ambiente da rodada |
| Provedor | falso do tipo **lento** (responde em ~4 s) para ter janela de "pensando" onde a rolagem é testável |
| Histórico | uma gaveta com 24 parágrafos de `conteúdo suficiente para empurrar a barra de rolagem` — garante barra de rolagem de verdade |
| Chaves | `TESTKEY`/`OPKEY` geradas a cada subida (o `up-test.sh` regrava); **nenhuma credencial no chat e nenhuma no repo** |

---

## G1 - Chat > rolagem e botões (v3.1) · Menu lateral (v3.2.1 / v3.2.2)

| Código | Status | Teste | Descrição | Última Execução | Resultado |
|--------|--------|-------|-----------|-----------------|-----------|
| G1T01 | [x] | Rolar livre e digitar durante o "pensando" | subir a conversa enquanto o modelo responde e escrever por cima | 21/10/2026 09:40 | **antes**: `scrollTo(0,0)` voltava a **989** e travava nos 4 s. **depois**: ficou em **60** por **3,7 s** com a resposta crescendo (folga 3104 → 3687) e o texto `escrevendo em cima` + o foco seguraram no campo. Print: `G1T01-rolar-livre-digitando.png` |
| G1T02 | [x] | Botão `↓ fim` | aparece quando o usuário sobe e leva ao fim da conversa | 21/10/2026 09:44 | clique medido: `scrollTop` **120 → 3747**, folga **0**, botão some depois |
| G1T03 | [x] | `nova conversa` no pé | botão mudou para a linha do campo de digitação; nada de ação no topo | 21/10/2026 09:46 | `y=496` do botão == `y=496` do campo; barra do topo em `y=64` sem botão; sem corte horizontal (`scrollWidth <= clientWidth`). Visível no print de G1T01 |
| G1T04 | [ ] | Selo `chegou coisa nova` | etiqueta no `↓ fim` quando chega conteúdo enquanto o usuário está lendo no meio | - | não disparado ao vivo (a suíte prova a chegada do conteúdo, não o selo) |
| G1T05 | [ ] | Rolagem no celular | viewport estreita: rolar, botão de fim e campo sem cortar nada | - | testado só em 1280×720 |
| G1T06 | [ ] | Menu lateral sem títulos de grupo (v3.2.1) | abrir o painel e conferir que a lista vem seguida, sem "visão geral"/"memória", e que o item da tela fica destacado | - | **não provado por clique**: contagem no bundle servido = 0 ocorrências do rótulo, blocos v2.7/v2.9 verdes. O dono mostrou o resultado no print dele (21/10, ~11:16): seis itens sem título de grupo |
| G1T07 | [ ] | Ordem nova do menu (v3.2.2) | Chat como 2º item, logo depois de Painel; Usuários/Gavetas logo acima de Configurações | - | **não provado por clique**: sequência de ids lida no bundle servido do ambiente de teste = `painel > chat > buscar > jobs > gavetas > config` ✓; `/health` 3.2.2; v2.7 28 OK e v2.9 29 OK |

## G2 - Configurações > Modelo (v3.2, o conserto do timeout)

| Código | Status | Teste | Descrição | Última Execução | Resultado |
|--------|--------|-------|-----------|-----------------|-----------|
| G2T01 | [ ] | Campo *espera sem sinal do modelo (segundos)* | renderiza na tela, salva por clique e volta preenchido no `F5` | - | provado **só por contrato** (`PUT`/`GET` na suíte, inclusive round-trip e `0` → volta ao padrão). Clique real ainda não feito |
| G2T02 | [ ] | Etiqueta da queda na bolha | quando o provedor para de responder, a tela mostra frase em português (nunca a frase crua em inglês) | - | provado com falso travado (corta em ~4 s com `ficou sem mandar nada por 4s`); **com o seu gateway nunca foi visto** |
| G2T03 | [ ] | `testar conexão` anuncia a janela real | o teste de conexão mostra a janela de contexto lida do modelo | - | não exercitado na tela contra provedor real |

## G3 - Chat > chamada de ferramenta (o que a suíte NÃO garante)

| Código | Status | Teste | Descrição | Última Execução | Resultado |
|--------|--------|-------|-----------|-----------------|-----------|
| G3T01 | [ ] | Ferramenta de escrita repetida | o modelo chamar `criar_usuario` duas vezes na mesma rodada não deve virar dois usuários | - | **aberto por decisão do dono**, sem bloqueio implementado. O print dele (21/10, 07:52) mostra a linha `ferramentas chamadas · 2 (criar_usuario, criar_usuario)`; quantos usuários aquilo criou **não foi verificado** |

## G4 - Chat > Nova conversa

| Código | Status | Teste | Descrição | Última Execução | Resultado |
|--------|--------|-------|-----------|-----------------|-----------|
| G4T01 | [x] | Carregamento do briefing | Abrir e recarregar a Nova conversa, segurar a resposta e conferir cada estado | 01/01/2027 17:28 (BRT) | Chromium em 1440×900 e 390×844: cliques no servidor de teste 3.146.2, com IA simulada, confirmaram "Gerando briefing…", campo editável e depois saudação e briefing. O histórico salvo chegou ao provedor; sem histórico, a API não chamou o modelo. Com respostas da API controladas no navegador, conferidos também o anel em movimento, recarga, resposta vazia e HTTP 503. Em 1440×900, trocar da conversa vazia para o histórico cancelou a busca pendente. |

---

## G5 - Chat > rastro sem exposição interna (T099)

| Código | Status | Teste | Descrição | Última Execução | Resultado |
|--------|--------|-------|-----------|-----------------|-----------|
| G5T01 | [x] | Rastro neutro e sem dado interno | Abrir o rastro de um pedido delegado, sozinho e depois do F5, em tela larga e estreita: rótulo sem “subagente”, sem detalhe expansível, sem instrução e sem UUID, e sem duplicar. | 02/01/2027 01:15 (BRT) | Chromium 1440×900 e 390×844 no servidor de teste (provedor falso `prova099-falso`): rastro “Encaminhando a tarefa · 1s ✓”, 0 `<details>` nas linhas de agente, 0 “subagente”, 0 instrução, 0 UUID, `RESULTADO-VISIVEL-099` visível no chat, 3 mensagens antes e depois do F5, sem rolagem lateral (1440/1440 e 390/390). |

---

## Resumo de Execução

| Métrica | Valor |
|---------|-------|
| Total de Testes | 13 |
| Concluídos | 5 |
| Pendentes | 7 |
| Falharam | 0 |
| Taxa de Sucesso | 100% dos rodados (5/5); 5 de 13 executados |

---

## Notas e Observações

| Data | Teste | Nota |
|------|-------|------|
| 21/10 | G1T01–T03 | causa do defeito medido no bundle no ar: a caixa de mensagens crescia (`flex-1 overflow-auto` sem `min-h-0`, `scrollHeight == clientHeight`) e o `scrollIntoView` rodava a cada tique de 500 ms do cronômetro do "pensando" |
| 21/10 | G1T06–T07 | **a ordem do menu é decisão do dono, não do código**: v3.2.1 tirou os títulos de grupo; v3.2.2 pôs Chat em 2º e Usuários acima de Configurações. Antes de mexer na lista, ler esta linha — não "restaurar a lógica do caminho" |
| 21/10 | todos | sem `credenciais-teste.json` neste repo de propósito: a camada visual do minirag autentica por **chave gerada na subida** (`scripts/up-test.sh`), não por usuário/senha fixos |
| 21/10 | G2T01–T02 | rodada visual é camada **à parte**: roda quando o dono pedir (canônica, escopo de 21/10) |
| 21/11 | prova visual da **3.77.0** na produção (T057 revogado) | Chrome real no painel de produção, conta `admin`, memória `smoke-377-corte`: `rodar_python` com 500 linhas → saída de **26.678** caracteres. `[data-testid=rastroGuarda]` visível com `saída de rodar_python aparada em 20000 caracteres (dos 26678)` — texto **idêntico** ao do `POST /chat` e ao do histórico gravado; cabeçalho `Rastro do turno · 4 etapas · 44s`; rodapé `versão 3.77.0`; medidor `15.634 / 140.000 tokens · 11% · contagem do provedor`. **Nenhum** card `.txt`, anexo ou palavra "despejo" na conversa, e **nenhum arquivo novo** na pasta da conta (`find /app/dados/usuarios/admin -type f -newermt @1795298400` vazio; relógio do container em UTC). Print: `testes/t057/t057-rastro-aparada-3.77.0.png`. **O hash do bundle não prova esta release**: `index-BwaXRzXn.js` (331.435 bytes) é o mesmo da 3.76.0 porque o front não mudou — a versão do rodapé vem de `/sistema`, não vai embutida no pacote; a prova do código novo é o comportamento do servidor. O evento SSE ao vivo **não** foi medido na produção (smoke sem stream); esse contrato ficou na suíte local |
| 04/12 | prova visual do **T072** no ambiente de teste (v3.97.0, `172.28.0.1:8002`, provedor falso que segura o turno **30 s**) | **Antes** (medido no mesmo dia): abrir a conversa B com A processando puxava a pergunta/resposta de A para dentro de B; voltar para A no meio do turno deixava a tela **sem a pergunta**; "parar" não fazia nada. **Depois**, tudo com clique real e DOM lido na hora: (1) A4 enviada em A → visível, `Preparando…` + `trabalhando em segundo plano`; (2) clique em B → `FANTASMA EM B? False` (0 ocorrências de "prova T072" em B); (3) volta para A com o turno vivo → `A4 ainda na tela? True`; (4) clique em "parar" → **1 s**, bolha `aviso: parada pelo usuário — o que chegou ficou gravado`, e no banco `chat_tarefas.status=terminou` com a pergunta gravada em `chat_mensagens`; (5) fala no meio do turno → rastro `você, no meio: fala T072 no meio` (steering de volta); (6) "+ nova conversa" → abre rascunho de tela vazia e a lista continua com as mesmas 2 conversas (nenhuma linha "0 mensagens" nova); a conversa nasce só na primeira pergunta (`conversas` ganhou a linha com o título da pergunta). **Caso de borda medido:** turno que FALHA não grava a pergunta no servidor — voltar para a conversa depois mostra a tela sem ela (a bolha existe só enquanto o turno roda). **Sem print nesta rodada:** `Page.captureScreenshot` estourou timeout (10 s e 60 s) com a janela cheia de abas; a evidência é o texto do DOM acima, copiado das respostas de `js(...)` |
