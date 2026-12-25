# Mapa da documentação — Nexos

> **Última atualização:** 2026-12-25 · **Versão:** 3.121.0 (no ar) · **Dono:** Mauricio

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

## Índice do estado atual (medido 2026-12-25)

| Arquivo | Assunto | Linhas |
|---|---|---|
| `proximos-passos.md` | **só o aberto** (3 tarefas: T075 — voz pelo fone, publicada na 3.104.0 em 20/12 e ajustada na 3.105.0, falta a prova no celular; T076 — segredo detectado no repo, aguardando a decisão D1; T088 — falar com o subagente no meio do trabalho, aguardando OK e a decisão D1) + **as 10 releases no ar** (3.121.0 → 3.118.1). Tarefa concluída e release mais antiga saem daqui e vivem no `git log` (limpeza de 10/12) |  99 |
| `testes.md` | contrato da suíte do nexos (ponteiro para `suite-de-testes`) — **78 blocos / 81 testes / 1407 checagens / `fail 0`** (rodada completa da 3.121.0 em três pedaços, volume limpo em cada: h1 39 blocos/749 OK, h2 37 blocos/598 OK, voz 2 blocos/60 OK; blocos `v3.120.5` 15 OK, `v3.121.0` 17 OK, `v3.110` 33 OK, `v3.103` 51 OK e o `v3.8` com o check de teto corrigido 12 OK), cada corrida precedida de `up-test.sh` e com o env carregado DEPOIS da subida (acima de ~500 s, dividir por `SO_BLOCOS` é o seguro) | 420 |
| `mcp.md` | os três papéis do nexos (agente, central de memória, servidor MCP) e o protocolo de `POST /mcp` (o contrato do auto-update do cliente fica no `README.md` da raiz, §`GET /maquina/atualizacao`) | 216 |
| `analises/2026-11-04-referencia-deepseek-harness.md` | referência da casa para medidor de contexto, velocidade de escrita e compactação, lida no código do DeepSeek Harness | 112 |

Nada neste mapa autoriza execução: tarefas viram código com OK explícito do dono (25/10, regra gravada no roadmap).
