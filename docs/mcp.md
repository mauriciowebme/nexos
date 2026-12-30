# nexos como servidor MCP

> **Última atualização:** 28/12/2026 · **Versão:** 3.127.0 · **Medido no ambiente de teste; `tools/list` do operador conferido no ar (67)**

O nexos é **três coisas ao mesmo tempo**, e é bom que isso esteja escrito num lugar só:

| Papel | Quem usa | Como se fala com ele |
|---|---|---|
| **Agente** | a pessoa conversando na tela | chat (stream), com o modelo e as ferramentas ligadas |
| **Central de memória** | quem precisa guardar e buscar | REST (`/documents`, `/search`, `/gavetas`) e as ferramentas do MCP |
| **Provedor de conexões** | outros agentes (Hermes, Claude, Cursor, scripts) | **MCP** em `POST /mcp` — JSON-RPC 2.0 sobre HTTP, sem sessão e sem SSE |

Este documento é sobre o terceiro papel: **usar o nexos como servidor MCP**. O mecanismo de dentro
(camada `src/mcp.ts`, mesmo processo, sem HTTP interno) está descrito no README.

---

## 1. Quem pode se conectar

**Todo usuário ativo.** Não existe cadastro separado de "cliente MCP": o usuário **é** a identidade MCP.
A chave do usuário é a credencial, e o escopo das ferramentas é o tenant dele.

```
POST https://nexos.techupsistemas.com/mcp
Authorization: Bearer <chave do usuário>
Content-Type: application/json
```

Duas regras que confundem e por isso ficam ditas:

- **Chave de cliente não serve.** As chaves da aba *Chaves de cliente* (usadas por sistemas como o
  IA_GO) são credencial de aplicação: abrem REST de documentos, **nunca** painel, chat ou MCP (401).
- **Não há segunda autenticação.** A chave que abre a tela é a mesma que abre o MCP.

Para criar um usuário: painel → Usuários, ou, para o operador, a ferramenta `criar_usuario`
(a chave volta em claro **uma única vez**). A ferramenta cria **sempre conta comum** — conta de
administrador só nasce em *Gavetas › novo usuário*, onde o papel é escolhido de forma explícita.
A chave aparece uma vez na tela; no histórico do chat (`chat_mensagens`) ela fica **mascarada**.

---

## 2. Fluxo de conversa (JSON-RPC 2.0)

```jsonc
// 1. initialize
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
// → { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "nexos", version: "3.35.1" } }

// 2. notifications/initialized  (aceito com 202, sem corpo)
{"jsonrpc":"2.0","method":"notifications/initialized"}

// 3. tools/list
{"jsonrpc":"2.0","id":2,"method":"tools/list"}

// 4. tools/call
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{
  "name":"search","arguments":{"query":"que horas é a reunião","memoria":"empresa42"}}}
// → { content: [{ type: "text", text: "<JSON do retorno>" }] }
```

Erro de ferramenta vem como `result` com `isError: true` (linguagem do MCP). Erro de
autenticação/protocolo vem como JSON-RPC: `-32001` (auth), `-32601` (método), `-32700` (parse).

**Exemplo colável:**

```bash
curl -X POST https://nexos.techupsistemas.com/mcp \
  -H "Authorization: Bearer $MINIRAG_KEY" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"health","arguments":{}}}'
```

---

## 3. As ferramentas — e o que cada conta recebe

Na v3.134.0, com o controle de máquinas ligado e as permissões padrão, o `tools/list`
oferece **70 ferramentas** para a conta de operador e **64** para a conta comum (as duas
contagens medidas no `/mcp` do ambiente de teste em 30/12; três a mais que a 3.132.0 por causa
das ferramentas de pasta da tela Arquivos).

| Grupo | Quantas | Ferramentas |
|---|---|---|
| Operação e assistente | 17 | `rodar_python`, `health`, `analisar_imagem`, `buscar_conversas`, `ler_conversa`, `gerir_habilidades`, `ler_habilidade`, `list_anexos`, `ler_anexo`, `mostrar_tela`, `web_search`, `web_open`, `chat`, `config_provider`, `list_jobs`, `maquinas_online`, `descobrir_ferramentas` |
| Documentos | 10 | `search`, `ingest`, `ingest_status`, `list_docs`, `delete_doc`, `upload_file`, `get_file`, `edit_doc`, `rename_doc`, `archive_doc` |
| Gavetas | 3 | `list_gavetas`, `create_gaveta`, `delete_gaveta` |
| Arquivos (v3.134.0) | 3 | `listar_pastas`, `criar_pasta`, `mover_arquivo` — as pastas da tela Arquivos; `upload_file` aceita `pasta` e o anexo já nasce nela |
| Usuários e MCP | 6 | `listar_usuarios`, `criar_usuario`, `apagar_usuario`, `esquecimento`, `listar_mcp`, `gerir_mcp` |
| Pareamento | 1 | `gerar_pareamento` |
| Máquinas (túnel) | 30 | só existem com o **controle de máquinas** ligado pelo operador |

**`web_search` com fontes em fila configurável (v3.127.0):** `NEXOS_BUSCA_FONTES` (padrão
`ddgs,chromium,brave,noticias,duckduckgo`) define a ordem das fontes; o campo opcional `fonte`
(`auto`, `ddgs`, `chromium`, `brave`, `noticias`, `duckduckgo`) põe a preferida na frente da fila e, se
ela falhar, a fila continua (`auto`/ausente = só a fila; nome desconhecido cai na fila). A resposta diz
de onde veio (`fonte`). `ddgs` roda no embedder (`/busca`, `ddgs==9.16.0`); `chromium` é o Chromium do
container abrindo o html do DuckDuckGo com UA de Chrome comum.

**`descobrir_ferramentas`** consulta, em somente leitura, o catálogo real da conta para o
principal e o subagente, com índice, busca por necessidade ou descrição e parâmetros por nome.

**No chat, as definições do subagente vão sob demanda (v3.126.0):** o subagente começa o turno com
`descobrir_ferramentas` + até 5 ferramentas já usadas com sucesso naquela conversa e carrega a ficha de
outras chamando a descoberta (`modo: busca`/`detalhe`; `listar_tudo` não despeja o catálogo) — teto de 12
specs. Isso vale só para o payload do chat: o `tools/list` do `POST /mcp` continua devolvendo o catálogo
inteiro, e sem `descobrir_ferramentas` no pacote (MCP interno desligado) o subagente recebe o pacote inteiro
como antes.

**`ler_anexo` (T085, v3.113.0)** — lê um anexo do próprio usuário direto no servidor, sem
máquina online: `anexo_id` obrigatório; `offset` (padrão 0) e `limite` (no texto: padrão
60.000, teto 200.000 caracteres; com `binario=true`: fatias de até 800.000 bytes em base64).
Devolve o texto extraído de CSV, TXT, JSON, HTML, MD, DOCX, XLSX e PDF com camada de texto
(imagem e PDF escaneado vão pelo OCR — `ocr: true` e `paginas`); anexo de outro dono responde
404; corte parcial vem com `truncado: true` e `proximo_offset`.

**`rodar_python` (T052)** — o modelo escreve um script e roda no servidor. Dentro dele,
`import nexos` dá as ferramentas como funções (`nexos.web_search(query="...")`,
`nexos.search(...)`, `nexos.rodar_comando(...)`); `nexos.ferramentas()` lista as disponíveis.
Cada chamada passa pela mesma checagem de permissão de quem pediu, e volta na resposta com
nome, ok e tempo. Tetos (os mesmos números que a descrição da tool mostra, lidos de
`src/config.ts`): **120 s** por execução (parâmetro `segundos`, de 5 a 600), **512 MB** de
espaço virtual por processo (`NEXOS_SANDBOX_MEM_MB`), saída cortada em 120.000 caracteres.
Só de operador.

**Quando o script para, a resposta diz por quê (3.87.0, T064).** Antes, estouro de tempo
chegava como `codigo: null` com `erro: ""` (o `SIGKILL` não deixava rastro — a pista só
existia no log do servidor) e estouro de memória chegava como traceback cru do Python. Agora
a resposta traz **`causa: "tempo" | "memoria" | "sinal"`** (ou `null`, quando o script terminou
sozinho) e o `erro` começa nomeando o teto estourado com o remédio junto: tempo → processar
em partes, gravar avanço em `scripts/saida`, chamar de novo com `segundos=` maior; memória →
`load_workbook(arquivo, read_only=True)` / `write_only=True`, uma aba ou bloco de linhas por
vez (pandas e numpy reservam muito mais espaço virtual do que usam de RAM); `sinal` → o
processo morreu sem dizer por quê, que em regra é a RAM do container acabando (o nexos está
`MemLimit=0` na VPS). O traceback, quando existe, continua dentro de `erro`, depois do aviso.
Vem também `tetos: {seg, mem_mb}` — o `seg` é o que valeu naquela chamada. Mecânica por baixo
(lido em `src/sandbox.ts`): o relógio dos segundos é do próprio Node, que marca a causa e manda
o `SIGKILL` (`:728-732`); para a memória, um `sys.excepthook` no script avisa o servidor pelo
fd 3 antes de o traceback subir (`:230-236`), cobrindo `MemoryError` **e** `OSError(ENOMEM)`
(como numpy/mmap estouram) — o Node espera até 250 ms por esse aviso antes de classificar
(`:745-749`), e o regex do traceback ficou como reserva.

**Isolamento (v3.53)** — o script roda como um usuário próprio por conta (uid 20000–29999),
nunca root:

| Camada | Regra |
|---|---|
| Arquivos | a pasta da conta responde "permissão negada" a outra conta; o script não lista nem abre o diretório alheio |
| Rede | internet **só** pelo proxy local (`HTTP_PROXY`/`HTTPS_PROXY`); socket direto é recusado, e o proxy barra qualquer destino que resolva para endereço interno |
| Memória | `ulimit -v` (512 MB por padrão, `NEXOS_SANDBOX_MEM_MB`) |
| Tempo e saída | 120 s e 120 KB, como antes |

O retorno traz `rede`: a lista de destinos que passaram pelo proxy e os que foram negados
(com o motivo).

**Cada conta tem a sua pasta** (v3.51) em `/app/dados/usuarios/<conta>/`:

| Caminho | O que é |
|---|---|
| `venv/` | bibliotecas daquela conta (criado na primeira execução) |
| `scripts/saida/` | arquivos que os scripts geram — ficam entre execuções |
| `scripts/ferramentas/` | scripts salvos como ferramenta (etapa 2b, ainda não entregue) |
| `dependencias.txt` | o que já foi instalado, com data |
| `pip-cache/` | downloads guardados |

Para usar uma biblioteca, o script **declara** o que precisa no parâmetro `dependencias`
(`["openpyxl", "pandas==2.2.2"]`); o servidor instala só o que falta e guarda. Teto de **2 GB**
por conta (`NEXOS_SANDBOX_TETO_MB`). O `pip` é o único processo com rede; o script continua
sem rede direta e alcança a internet só pelas ferramentas. Nome com URL ou opção
(`git+https://…`) é recusado.

**O que o operador controla (e vale para todo mundo):**

1. **Ferramentas internas** (`mcp_interno`) — desligado, o catálogo e o pacote do subagente contêm somente as ferramentas dos MCPs externos ativos.
2. **Controle das máquinas** — desligado, as 30 ferramentas de máquina **desaparecem do `tools/list`**
   e a chamada é recusada (409).
3. **Servidores MCP externos** — cada um vira `<servidor>__<ferramenta>` no chat.

O `tools/list` filtra por papel e pelas permissões da conta. Seis ferramentas são exclusivas de
operador e devolvem **403** quando chamadas por usuário comum. São elas `rodar_python`,
`listar_usuarios`, `criar_usuario`, `apagar_usuario`, `esquecimento` e `gerir_mcp`.

**O que cada conta vê dos próprios dados:** tudo é filtrado pelo tenant do usuário — as gavetas,
documentos e máquinas que ele enxerga são as dele. O operador pode apontar `tenant` em várias
ferramentas de documentos para agir na conta de outro; para usuário comum esse campo é ignorado.
**Máquinas são exceção (v3.79): privadas do dono, admin incluído** — as ferramentas de máquina não
têm `tenant` e o `?tenant=` das rotas é ignorado; dar suporte na máquina de alguém exige a chave
daquela conta.
**Arquivos e pastas seguem a mesma regra (v3.134.0):** `listar_pastas`, `criar_pasta` e
`mover_arquivo` não aceitam `tenant` e só enxergam as pastas da conta que chamou (pasta de outra
conta dá 404); `upload_file` com o `tenant` de outra conta grava o documento na raiz dela e recusa
`pasta` (422) — a pasta da tela Arquivos é sempre da conta do login.

---

## 4. O nexos como cliente MCP (o sentido inverso)

Em **Configurações → Ferramentas (MCP)** o operador cadastra servidores externos por URL. Cada
ferramenta deles entra no chat como `<nome-do-servidor>__<ferramenta>` (o nome do servidor não pode
conter `__`). A chave de acesso fica guardada no servidor e volta mascarada (`••••xy98`).

---

## 5. Limites conhecidos

- **Sem SSE e sem sessão**: cada POST é independente; não há notificação de progresso.
- **`get_file` devolve base64** dentro do JSON-RPC — 15 MB viram ~20 MB de texto. Em massa, use a REST
  (`GET /documents/{id}/arquivo`), que devolve o binário puro.
- **A ferramenta `chat` fica fora da lista injetada no próprio chat** (evita o modelo chamar a si
  mesmo); pelo MCP ela continua disponível.
- **Timeouts** contam no cliente: `upload_file` e `ingest` de arquivo grande podem passar de 30 s.
- **`ingest_status` exige `job_id`**: sem ele (ou com valor não inteiro) responde `422` pedindo o id;
  o id sai de `ingest`/`upload_file`/`edit_doc` ou de `list_jobs`.
- **`upload_file` devolve `anexo_id`** além de `doc_id`/`job_id`: o mesmo arquivo entra no RAG e no canal de
  anexos, então dá para encadear direto com `enviar_para_maquina` (sem passar por `list_anexos`).
- **`edit_doc` sem `title` herda o título atual** — a edição não apaga o título, e documento arquivado
  continua arquivado depois de reindexar.
- **Saída de comando no Windows**: o cliente decodifica cp850 quando os bytes não são UTF-8 válido, então
  acentuação de `cmd.exe` chega legível.

---

## 6. Receita rápida — Hermes Agent

```yaml
# ~/.hermes/config.yaml
mcp_servers:
  nexos:
    url: https://nexos.techupsistemas.com/mcp
    headers:
      Authorization: Bearer ${MINIRAG_KEY}
    timeout: 120
```

Depois de reiniciar o agente, as ferramentas aparecem como `mcp_nexos_search`, `mcp_nexos_ingest`
etc. A chave sai do ambiente (`MINIRAG_KEY`), nunca do arquivo.
