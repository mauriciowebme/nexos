# Mapa da documentação — Nexos

> **Última atualização:** 2026-12-31 · **Versão:** 3.139.0 (no ar) · **Dono:** Mauricio

O que vai onde (lugares canônicos da casa — padrão `organizacao-documentacao`; a tabela da skill é a dona, este mapa só registra o estado do repo):

| Conteúdo | Lugar | Estado |
|---|---|---|
| Fila do que falta (T###) | `docs/proximos-passos.md` | ✅ existe (só o que está em aberto) |
| Prova de como se testa (contrato por rota) | `docs/testes.md` (dono do método: skill `suite-de-testes`) | ✅ existe |
| Planos de trabalho temporários | `docs/planos/NNN-assunto.md` | pasta só existe enquanto um plano está em execução; ao concluir, o plano sai do repo (histórico no `git log`) |
| Specs por módulo | `docs/specs/NN-modulo.md` | _nasce na primeira regra escrita_ (pasta sem primeiro doc não se cria) |
| Casos reais / análises / auditorias datadas | `docs/casos/`, `docs/analises/`, `docs/auditoria/` | ✅ `analises/` nasceu com a referência do DeepSeek Harness (04/11); casos e auditorias ainda não surgiram |
| Runbook de operação | `docs/runbook.md` | _quando houver operação manual repetida_ |
| Histórico do entregue | `git log` | ✅ desde 30/10 — o histórico de versões saiu do `README.md` (eram 86 seções); desde 10/12 **cartões de tarefa concluída e releases fora das 10 mais novas também saem dos docs**: o repo é a fonte, arquivo-cópia do git é lixo |
| Guia de uso / API | `README.md` da raiz + seção de exemplos | ✅ existe (raiz) |

## Índice do estado atual (medido 2026-12-30)

| Arquivo | Assunto | Linhas |
|---|---|---|
| `proximos-passos.md` | **só o aberto** (1 tarefa: T075 — voz pelo fone, publicada na 3.104.0 em 20/12 e ajustada na 3.105.0, falta a prova no celular; a T093, do "+" de nova conversa no topo em todas as larguras, foi publicada na 3.138.0 e vive no `git log`) + **as 10 releases no ar** (3.139.0 → 3.130.0). Tarefa concluída e release mais antiga saem daqui e vivem no `git log` (limpeza de 10/12; T088–T092 fecharam na 3.127.0) |  65 |
| `testes.md` | contrato da suíte do nexos (ponteiro para `suite-de-testes`) — **91 blocos** (rodada de 29/12 em 4 partes: 84 blocos no log, 88 testes, 1.495 checagens, `fail 0`; 3.127.0: bloco `v3.127` 24 OK e `ferramentas 3.92` 15 OK; 3.127.1: painel com prazo de áudio 20 s → 60 s (`Kx=6e4` no bundle); 3.127.2: coluna de conversas recolhe no computador (`#convRecolher`, `mr_conversas`); 3.128.0: fecho da delegação escrito pelo modelo (rodada extra sem ferramentas; fakes de delegação com o ramo do fecho); 3.129.0: guarda de pedido repetido no `delegar`, nome da tarefa no fecho, grupo do anúncio no texto (uma mensagem só) e "tudo junto" sem delegação nova — bloco `v3.129.0` 24 OK; 3.130.0: anel (respondendo/executando) e selo verde de resposta nova na lista de conversas, `conversas.lida_ate`, `POST /conversas/:id/lida` — bloco `v3.130` 15 OK; 3.131.0: turno direto (voz/imagem) abre e fecha linha em `chat_tarefas` — bloco `v3.131` 8 OK; 3.132.0: anel da lista gira sempre (saiu a regra de reduced-motion), `conversas.voz_ate` + `POST /conversas/:id/falando` seguram o "respondendo" enquanto o áudio sai e a lista reconsulta a cada 2 s — bloco `v3.132` 11 OK; 3.134.0: blocos `v3.134` 11 OK e `v3.133` 16 OK, rodada filtrada 4 blocos/5 testes `fail 0` (suíte completa não repetida: cliente velho na 8002 disparou o freio 429); 3.135.0: blocos `v3.135` 6 OK, `v2.8` 44, `v3.0` 38, `v3.133` 16 e `v3.109` 40 OK (144 OK no filtrado), a linha da data no prompt do sistema; 3.136.0: visual do painel (cor de ação, selos e rótulos) e ambiente de teste em `192.168.80.0/24` — bloco `v1.8` 42 OK, `VERSAO=3.136.0`; 3.137.0: retomada do subagente interrompido pelo restart (`retrato` JSONB por rodada + `retomadas` com teto 2) — prova de campo com provedor falso fora do container e `docker restart` no meio (retoma das 4 mensagens e fecha `terminou`, `retomadas=1`), teto 2 → `falhou`; rodadas filtradas `v3.3:,v3.97:,v3.131:,v2.9:` 4 blocos/5 testes e `v3.103,v3.24:,v2.8:,v3.0:,v3.19:` 5 blocos/6 testes, `fail 0`; `v3.19` consertado (linha da data); 84 blocos no log, 88 testes, 1.495 checagens; `test:unit` 37/37 e `test:conversa` 20/20; 3.139.0: modelo escolhido na conversa (select `chatModelo`; vai no corpo do próximo turno; `test:conversa` 21/21); 3.138.1: só botão (palavra no computador, ícone no celular), sem bloco novo — medido no Chromium 1440/390; 3.138.0: blocos `v3.138` 15 OK (duas tarefas na mesma mensagem, `tarefa_ids`, `POST /chat/tarefa/:id/remover` 200/409/404) e `v3.138b` 7 OK (cliente REAL: botão Sair e fechar a janela encerram; `--sem-janela` não); rodada filtrada 10 blocos/11 testes, 139,4 s, `fail 0`, suíte completa não repetida), cada corrida precedida de `up-test.sh` e com o env carregado DEPOIS da subida (acima de ~500 s, dividir por `SO_BLOCOS` é o seguro; 3.134.0: entrada nova e linhas medidas em 31/12) | 450 |
| `mcp.md` | os três papéis do nexos (agente, central de memória, servidor MCP) e o protocolo de `POST /mcp` (o contrato do auto-update do cliente fica no `README.md` da raiz, §`GET /maquina/atualizacao`) | 234 |
| `analises/2026-11-04-referencia-deepseek-harness.md` | referência da casa para medidor de contexto, velocidade de escrita e compactação, lida no código do DeepSeek Harness | 112 |

Nada neste mapa autoriza execução: tarefas viram código com OK explícito do dono (25/10, regra gravada no roadmap).
