# Mapa da documentação — Nexos

> **Última atualização:** 2026-12-27 · **Versão:** 3.122.0 (no ar) · **Dono:** Mauricio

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
| `proximos-passos.md` | **só o aberto** (2 tarefas: T075 — voz pelo fone, publicada na 3.104.0 em 20/12 e ajustada na 3.105.0, falta a prova no celular; T088 — falar com o subagente no meio do trabalho, aguardando OK e a decisão D1) + **as 10 releases no ar** (3.122.0 → 3.119.0). Tarefa concluída e release mais antiga saem daqui e vivem no `git log` (limpeza de 10/12; T076 — falso positivo do secret scanning — fechada em 26/12) |  81 |
| `testes.md` | contrato da suíte do nexos (ponteiro para `suite-de-testes`) — **79 blocos / 82 testes / 1.422 checagens / `fail 0`** (1.419 da rodada completa da 3.122.0 + 3 do bloco `v3.120.5` na 3.122.1; blocos de fecho/voz rerodados em 27/12) (rodada completa da 3.122.0 em três partes, volume limpo antes de cada: h1 38 blocos/744 OK, h2 39/615, voz 2/60; bloco novo `v3.122` 12 OK), cada corrida precedida de `up-test.sh` e com o env carregado DEPOIS da subida (acima de ~500 s, dividir por `SO_BLOCOS` é o seguro) | 422 |
| `mcp.md` | os três papéis do nexos (agente, central de memória, servidor MCP) e o protocolo de `POST /mcp` (o contrato do auto-update do cliente fica no `README.md` da raiz, §`GET /maquina/atualizacao`) | 216 |
| `analises/2026-11-04-referencia-deepseek-harness.md` | referência da casa para medidor de contexto, velocidade de escrita e compactação, lida no código do DeepSeek Harness | 112 |

Nada neste mapa autoriza execução: tarefas viram código com OK explícito do dono (25/10, regra gravada no roadmap).
