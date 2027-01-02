/** MCP sobre POST /mcp — JSON-RPC 2.0 stateless, espelho das rotas REST. */
import { Usuario, tenantFor, TETO_SANDBOX_MEM_MB, TETO_SANDBOX_SEG } from "./config";
import { HttpError, erro403, erro422 } from "./errors";
import {
  criarGaveta,
  deleteDoc,
  deleteGaveta,
  getArquivoOriginal,
  jobParaUsuario,
  listDocs,
  listGavetas,
  listJobs,
  patchArquivado,
  patchDocument,
  putDocument,
  search,
  uploadArquivo,
} from "./service";
import { enqueueIngest } from "./ingest";
import { abrirAnexo, criarAnexo, lerAnexo, listarAnexos } from "./anexos";
import { criarPasta, editarArquivo, listarArquivos, listarPastas, resolverPasta } from "./arquivos";
import { extrairTexto, infoArquivo } from "./conversor";
import fsp from "node:fs/promises";
import { CONFIG } from "./config";
import { ocrDisponivel, ocrImagem } from "./ocr";
import { criarUsuario, listarUsuarios, exigirOperador, removerUsuario } from "./usuarios";
import { escreverEsquecimento, lerEsquecimento } from "./esquecimento";
import { alvoMaquina, criarPareamento, controleDeMaquinaAtivo, listarMaquinas, rodar, registrarTool, resultadoToolFalhou, PRAZO_HERMES, SAIDA_COMANDO_MAX, ERRO_COMANDO_MAX } from "./maquinas";
import { toolMaquina, wrapComando } from "./maquinas_tools";
import { eDeMaquina, ferramentaPermitida, motivoDeBloqueio } from "./mcp_acesso";
import { lerComportamentoConta, resolverProvider, responderChat, salvarProvider, testarProvider, verProvider } from "./provider";
import { montarTela } from "./telas";
import { abrirPagina, baixarImagem, buscarWeb } from "./web";
import {
  atualizarFerramentas,
  atualizarServidor,
  apagarServidor,
  catalogoDeFerramentas,
  conectarServidor,
  DESCOBRIR_FERRAMENTAS,
  healthAtual,
  listarServidores,
  pacoteDeFerramentas,
  type PacoteFerramentas,
} from "./ferramentas";

/** Base64 de 16 MiB ocupa quase 21,34 MiB, mais os metadados JSON-RPC. */
export const LIMITE_CORPO_MCP = Math.max(24 * 1024 * 1024, CONFIG.maxContentChars * 3);
const CORPO_MCP = `Via POST /mcp, o corpo JSON inteiro aceita até ${LIMITE_CORPO_MCP} bytes.`;

/** As ferramentas que o Chat pode chamar: todas do MCP, menos o próprio chat (recursivo).
    v3.36: com o usuário em mãos, o pacote obedece às mesmas regras do tools/list — o chat do
    comum não recebe ferramenta de operador nem o que ele mesmo desligou na tela MCP. */
export function toolsParaChat(user?: { tenant: string; operador?: boolean }): Tool[] {
  return TOOLS.filter(
    (t) =>
      t.name !== "chat" &&
      (controleDeMaquinaAtivo() || !eDeMaquina(t.name)) &&
      /* o interruptor do admin vale para o MCP de fora; o chat da casa continua com as suas
         (senão desligar o servidor MCP calaria o chat de todo mundo) */
      (!user || motivoDeBloqueio(user.tenant, user.operador, t.name) === null ||
        motivoDeBloqueio(user.tenant, user.operador, t.name) === "servidor_desligado"),
  );
}

/** Executa uma ferramenta interna no MESMO processo — é o mesmo caminho do POST /mcp, sem HTTP. */
export async function chamarToolInterna(name: string, args: Record<string, unknown>, user: Usuario, pacoteCatalogo?: PacoteFerramentas) {
  if (!TOOLS.some((t) => t.name === name)) throw new Error(`tool desconhecida: ${name}`);
  const deps: McpDeps = { health: healthAtual, autenticar: () => user };
  return executarComRegistro(name, args ?? {}, user, deps, pacoteCatalogo);
}

/* T071 (3.89.0): registro por chamada das ferramentas que NÃO passam por shell. Antes `search`,
   `ingest`, `chat`, `painel` e `rodar_python` não deixavam linha nenhuma no ledger (0 em 30
   dias) e qualquer revisão de uso era cega para metade das tools. As de máquina já registram no
   despacho de máquina — essas ficam de fora deste registro. */
const CAMPOS_DE_AUDITORIA = new Map<string, readonly string[]>([
  ["criar_usuario", ["nome", "papel"]],
  ["gerar_pareamento", ["tenant", "nome", "expira_em", "segundos"]],
  ["ingest", ["doc_id", "job_id", "status"]],
  ["ingest_status", ["job_id", "status", "chunks_total", "chunks_feitos"]],
  ["upload_file", ["tenant", "doc_id", "job_id", "anexo_id", "tamanho", "substituiu"]],
]);

function resumoDoResultado(nome: string, r: unknown): string {
  const campos = CAMPOS_DE_AUDITORIA.get(nome);
  if (!campos || !r || typeof r !== "object") return "";
  const resultado = r as Record<string, unknown>;
  const metadados = campos.flatMap((campo) => {
    const v = resultado[campo];
    if (typeof v === "string") return [[campo, v.slice(0, 200)]];
    if (typeof v === "number" || typeof v === "boolean") return [[campo, v]];
    return [];
  });
  return JSON.stringify(Object.fromEntries(metadados));
}

/* T071 (3.92.0): o ledger das tools sem shell guardava só o resultado — nos erros de
   parâmetro ("passe url ou base64", 2 de 8 chamadas de analisar_imagem) não dava para
   saber o que o modelo tinha mandado. Aqui vão as CHAVES e o tamanho de cada valor,
   nunca o valor de texto: o ledger não pode virar depósito de segredo (chave de
   provedor, token de pareamento, pergunta do chat). Número e booleano vão inteiros —
   são ajuste (k, timeout, background), não conteúdo. */
function resumoDosArgs(nome: string, args: Record<string, unknown>): string {
  try {
    const propriedades = TOOLS.find((tool) => tool.name === nome)?.inputSchema.properties as Record<string, { type?: string }> | undefined;
    const partes = Object.keys(propriedades ?? {}).filter((k) => Object.hasOwn(args, k)).map((k) => {
      const v = args[k];
      const tipo = propriedades?.[k].type;
      const tam =
        typeof v === "string" ? `${v.length}ch`
        : Array.isArray(v) ? `${v.length}it`
        : v === null || v === undefined ? "vazio"
        : (typeof v === "number" && (tipo === "number" || tipo === "integer")) ||
            (typeof v === "boolean" && tipo === "boolean") ? String(v)
        : typeof v === "object" ? `${Object.keys(v as object).length}chaves`
        : typeof v;
      return `${k}=${tam}`;
    });
    return partes.length ? `args{${partes.join(",")}} ` : "";
  } catch {
    return "";
  }
}

async function executarComRegistro(
  name: string,
  args: Record<string, unknown>,
  user: Usuario,
  deps: McpDeps,
  pacoteCatalogo?: PacoteFerramentas,
): Promise<unknown> {
  const t0 = Date.now();
  const alvo = user?.tenant ?? "";
  const semShell = !eDeMaquina(name);
  const dosArgs = semShell ? resumoDosArgs(name, args) : "";
  try {
    const r = await executarTool(name, args, user, deps, pacoteCatalogo);
    if (semShell) {
      const falhou = resultadoToolFalhou(r);
      void registrarTool(alvo, "servidor", name, Date.now() - t0, !falhou,
        dosArgs + (falhou ? "ok=false" : resumoDoResultado(name, r)));
    }
    return r;
  } catch (e) {
    if (semShell) void registrarTool(alvo, "servidor", name, Date.now() - t0, false, dosArgs + (e instanceof HttpError ? `http=${e.status}` : "erro"));
    throw e;
  }
}

const PROTOCOLOS = ["2025-06-18", "2025-03-10", "2024-11-05"];
const SERVER_INFO = { name: "nexos", version: CONFIG.versao };

type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export const TOOLS: Tool[] = [
  {
    name: "rodar_python",
    description:
      "Roda um script Python na pasta do usuario e devolve o que ele imprimiu. Dentro do script, as ferramentas do nexos aparecem como funcoes do modulo nexos: `import nexos` e depois nexos.web_search(query=\"...\"), nexos.search(query=\"...\"), nexos.web_open(url=\"...\"), nexos.rodar_comando(...), etc (nexos.ferramentas() lista todas). Use quando o pedido exigir repetir, comparar, filtrar, juntar resultados ou salvar arquivo - em vez de chamar ferramenta por ferramenta. Bibliotecas: declare em `dependencias` (ex: [\"openpyxl\", \"pandas==2.2.2\"]); o servidor instala so o que falta no ambiente do usuario e fica guardado para as proximas execucoes. O script roda em pasta propria do usuario, com teto de " + TETO_SANDBOX_SEG + "s por execucao (parametro segundos, ate 600s) e " + TETO_SANDBOX_MEM_MB + " MB de endereco virtual por processo, sem acesso direto a internet (use as ferramentas); arquivos que ele criar ficam em scripts/saida e continuam la na execucao seguinte. Quando o script para por TEMPO ou por MEMORIA, a resposta diz qual dos dois foi (campo causa), o teto que vale e o que fazer para caber - nao repita a mesma chamada com o mesmo script. PLANILHA GRANDE: abra com openpyxl em modo read_only=True (load_workbook(arquivo, read_only=True)), escreva com write_only=True e processe uma aba ou um bloco de linhas por vez; pandas e numpy reservam muito mais endereco virtual do que usam de RAM e estouram o teto cedo. ENTREGAR ARQUIVO A PESSOA: chame nexos.anexar(\"scripts/saida/arquivo.ext\") - o arquivo vira anexo baixavel na conversa (nao use upload_file para isso: upload_file indexa no RAG). Para mandar o arquivo a uma maquina, use nexos.enviar_para_maquina(host=\"NOME\", anexo_id=<id devolvido por anexar>) e depois nexos.rodar_comando(...) se ela pedir para executar la. stdout e stderr voltam inteiros; cada chamada de ferramenta fica registrada na resposta.",
    inputSchema: {
      type: "object",
      properties: {
        codigo: { type: "string", description: "codigo Python a executar (obrigatorio)" },
        segundos: { type: "integer", description: "teto de tempo em segundos (5 a 600; padrao 120)" },
        dependencias: {
          type: "array",
          items: { type: "string" },
          description: "bibliotecas que o script precisa, ex: [\"openpyxl\", \"pandas==2.2.2\"]. Instaladas so quando faltam.",
        },
      },
      required: ["codigo"],
    },
  },
  {
    name: "health",
    description:
      "Status do servidor RAG: dimensao do modelo de embedding e numero de usuarios ativos.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "analisar_imagem",
    description:
      "Le o TEXTO de uma imagem (print, foto, captura de tela) por OCR local. Passe url (http/https), anexo_id (arquivo que ja esta na conversa, ex.: print de capturar_tela, baixar_arquivo ou capturar do navegador) ou base64. Devolve o texto reconhecido, o motor e o tempo. Teto 8MB. Imagem grande: base64 de varios MB chega TRUNCADO e o OCR falha com \"bad header checksum\" — para imagem grande use url ou anexo_id, nunca base64. OLHAR (v3.95): com olhar=true a imagem NAO passa por OCR — ela volta como VISÃO para VOCÊ (o modelo), com o mesmo teto da imagem colada no chat (4MB, png/jpeg/webp). Use para conferir com os proprios olhos um print de capturar_tela ou uma captura do navegador (anexo_id que ele devolveu).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "endereco http(s) da imagem" },
        anexo_id: { type: "string", description: "id de anexo ja existente (print de capturar_tela, arquivo de baixar_arquivo, upload) — evita base64 gigante" },
        base64: { type: "string", description: "imagem em base64, com ou sem o prefixo data: (so para imagem pequena; base64 grande chega truncado — use url ou anexo_id)" },
        olhar: { type: "boolean", description: "true = devolver a imagem como VISAO para o modelo (sem OCR). Use depois de capturar_tela/navegador capturar: informe o anexo_id e olhar=true." },
      },
    },
  },
  {
    name: "search",
    description:
      "Busca semantica nos DOCUMENTOS guardados na memoria do chamador (nao procura nas conversas: para isso use buscar_conversas). Use quando a resposta pode estar num arquivo ja enviado — contrato, planilha, manual, PDF. Retorna chunks com score; min_score default 0.55. Liste o que existe com list_docs antes, se nao souber o que ha guardado.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "texto da busca (max 2000 chars)" },
        k: { type: "integer", description: "maximo de resultados (1-50; default 5)" },
        min_score: { type: "number", description: "piso de similaridade 0-1 (default 0.55)" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
        include_archived: {
          type: "boolean",
          description: "buscar tambem nos arquivados (revive o chunk achado)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "buscar_conversas",
    description:
      "Busca por TEXTO em todas as conversas do chat desta conta (as suas e as da conta em foco), incluindo o TÍTULO de cada conversa e as mensagens que já foram compactadas (o resumo não apaga o original). Dicionário português + literal, ordenado por relevância. Devolve a conversa, onde casou (titulo|mensagem), o trecho e o id da mensagem. Use quando a pessoa citar algo dito antes ('aquilo que a gente falou sobre X') e você precisar achar em qual conversa foi.",
    inputSchema: { type: "object", properties: {
      termo: { type: "string", description: "texto procurado (minimo 2 caracteres)" },
      limite: { type: "integer", description: "quantos trechos devolver (padrao 20, max 100)" },
      desde: { type: "string", description: "opcional: data ISO minima (ex.: 2026-11-01)" },
      }, required: ["termo"] },
  },
  {
    name: "ler_conversa",
    description:
      "Abre uma conversa pelo id: titulo, datas, se foi compactada e as ultimas mensagens na ordem. Use depois de buscar_conversas quando precisar do contexto inteiro, nao so do trecho.",
    inputSchema: { type: "object", properties: {
      conversa_id: { type: "integer", description: "id devolvido por buscar_conversas" },
      limite: { type: "integer", description: "quantas mensagens (padrao 100, max 500)" },
      }, required: ["conversa_id"] },
  },
  {
    name: "gerir_habilidades",
    description:
      "Cuida das HABILIDADES desta conta: atalhos escritos pelo usuario (nome + quando usar + corpo com o pedido/instrucao completo). A habilidade marcada como favorita aparece como cartao na tela inicial do chat. Uma ferramenta, campo `acao`: listar | buscar | ler | criar | editar | remover | favoritar. Use `buscar` (campo `termo`) quando houver muitas habilidades ou quando a pessoa citar um assunto: devolve so as que casam, com o trecho em volta. Use quando a pessoa pedir para criar/ajustar um atalho ('cria uma habilidade que...', 'muda aquela de planilha'), para listar o que existe, ou para marcar/desmarcar os favoritos da home.",
    inputSchema: { type: "object", properties: {
      acao: { type: "string", description: "listar | buscar | ler | criar | editar | remover | favoritar" },
      termo: { type: "string", description: "palavra a procurar em nome, quando usar e corpo (acao buscar)" },
      alvo: { type: "string", description: "nome ou id da habilidade (editar, ler, remover, favoritar)" },
      nome: { type: "string", description: "nome curto da habilidade (criar/editar) — e o titulo do cartao" },
      quando_usar: { type: "string", description: "uma linha: em que situacao usar (aparece no indice do prompt)" },
      corpo: { type: "string", description: "o pedido/instrucao completo, escrito como a pessoa falaria (criar/editar)" },
      favorita: { type: "boolean", description: "true = cartao na tela inicial (criar/favoritar)" },
      }, required: ["acao"] },
  },
  {
    name: "ler_habilidade",
    description:
      "Le o CORPO completo de uma habilidade da conta pelo nome. Use quando o pedido da pessoa bater com uma habilidade listada no indice do prompt, ANTES de responder: o indice traz so o nome e quando usar, o texto com o passo a passo esta aqui.",
    inputSchema: { type: "object", properties: {
      nome: { type: "string", description: "nome da habilidade (como aparece no indice)" },
      }, required: ["nome"] },
  },
  {
    name: "ingest",
    description:
      "Enfileira um documento para ingestao (nao trava: responde job_id na hora). Acompanhe com ingest_status.",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string", description: "id do doc (regravar o mesmo doc_id substitui o antigo)" },
        title: { type: "string" },
        content: { type: "string", description: "texto do doc (max 500000 chars)" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
      },
      required: ["doc_id", "content"],
    },
  },
  {
    name: "ingest_status",
    description:
      "Status de um job de ingestao: na_fila | processando | concluido | erro | cancelado (+ progresso de chunks).",
    inputSchema: {
      type: "object",
      properties: { job_id: { type: "integer" } },
      required: ["job_id"],
    },
  },
  {
    name: "list_docs",
    description:
      "Lista os documentos do chamador em uma memoria (doc_id, titulo, chunks, atualizado_em).",
    inputSchema: {
      type: "object",
      properties: {
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
        include_archived: { type: "boolean" },
      },
    },
  },
  {
    name: "list_anexos",
    description:
      "Lista os arquivos da pasta do chamador (nome, bytes, data, maquina de origem) — os mesmos da aba Meus arquivos. Nao devolve o conteudo.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "filtro por nome" },
        limit: { type: "number", description: "1..200 (default 50)" },
      },
    },
  },
  {
    /* v3.134 — o espaço de pastas do USUÁRIO (tela Arquivos do painel), que antes nenhuma
       ferramenta alcançava: o agente só sabia entregar na raiz e, pedido "salva nas minhas
       pastas", foi parar na pasta do servidor e na máquina (conversa 68, 30/12). */
    name: "listar_pastas",
    description:
      "Lista as pastas da conta na tela Arquivos do Nexos (id, nome, pasta-mãe, quantos arquivos) e quantos arquivos estão na raiz. " +
      "É o espaço de arquivos do chamador (a mesma aba Arquivos do painel) — NÃO é o disco do servidor nem a pasta de uma máquina. " +
      "Chame antes de salvar um arquivo numa pasta, para usar um nome que existe (ou criar com criar_pasta).",
    inputSchema: {
      type: "object",
      properties: {
        lixeira: { type: "boolean", description: "true = listar as pastas na lixeira" },
      },
    },
  },
  {
    name: "criar_pasta",
    description:
      "Cria uma pasta na tela Arquivos do chamador (árvore de pastas da conta). " +
      "Nome repetido na mesma pasta-mãe devolve 409. pasta_pai aceita nome ou id (vazio = raiz).",
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "nome da pasta (ex: Manuais)" },
        pasta_pai: { type: "string", description: "pasta-mãe: nome ou id (vazio = raiz da conta)" },
      },
      required: ["nome"],
    },
  },
  {
    name: "mover_arquivo",
    description:
      "Move um ou mais arquivos do chamador para uma pasta da tela Arquivos (ids vindos de list_anexos, upload_file ou nexos.anexar). " +
      "pasta aceita nome ou id; vazio ou \"raiz\" devolve para a raiz. Muda só o registro (não copia nem apaga bytes).",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "ids dos arquivos (anexos) a mover" },
        pasta: { type: "string", description: "pasta de destino: nome ou id (vazio/\"raiz\" = raiz da conta)" },
      },
      required: ["ids", "pasta"],
    },
  },
  {
    /* v3.113 (T085): anexo do usuario lido no servidor — CSV/PDF/TXT/XLSX sem precisar de
       maquina online (antes so por enviar_para_maquina + ler_arquivo). */
    name: "ler_anexo",
    description:
      "Le o conteudo de um anexo do usuario que ja esta no servidor (id vindo da mensagem da conversa ou do fecho). " +
      "TEXTO (padrao): devolve o texto extraido do arquivo — CSV, TXT, JSON, HTML, MD, DOCX, XLSX e PDF (camada de texto; PDF escaneado e imagem vao pelo OCR) — em fatias: offset = caractere inicial (padrao 0), limite = maximo de caracteres (padrao 60000, teto 200000); siga com proximo_offset enquanto truncado=true. " +
      "BINARIO: binario=true devolve base64 em fatias de ate 800KB (offset/limite em bytes). Nao precisa de maquina online.",
    inputSchema: {
      type: "object",
      properties: {
        anexo_id: { type: "string", description: "id do anexo (ex.: o id que aparece na nota de anexos da mensagem ou na linha [entregou: …] do fecho)" },
        offset: { type: "integer", description: "posicao inicial da fatia (caracteres no modo texto, bytes no binario; padrao 0)" },
        limite: { type: "integer", description: "tamanho da fatia: caracteres no texto (padrao 60000, teto 200000) ou bytes no binario (padrao e teto 800000)" },
        binario: { type: "boolean", description: "true = devolver base64 cru em vez do texto extraido" },
      },
      required: ["anexo_id"],
    },
  },
  {
    name: "anexar_ao_chat",
    description:
      "ENTREGA um arquivo na conversa como anexo baixável (imagem aparece como miniatura; video toca). " +
      "Use quando a pessoa pedir um arquivo ou quando você PRODUZIR um arquivo para ela: e o caminho direto agente -> pessoa. " +
      "Passe caminho de um arquivo que já está na sua pasta de trabalho (ex: 'scripts/saida/relatorio.xlsx', criado por rodar_python) " +
      "ou anexo_id de um anexo que já existe (id vindo de list_anexos, da nota de anexos ou da linha [entregou: …]) para reentregá-lo. " +
      "Teto 64MB. Arquivo que está numa MAQUINA: traga antes com baixar_arquivo. Para mandar o arquivo a uma máquina, use enviar_para_maquina.",
    inputSchema: {
      type: "object",
      properties: {
        caminho: { type: "string", description: "arquivo dentro da sua pasta de trabalho (ex: 'scripts/saida/relatorio.pdf' ou 'relatorio.pdf' em scripts/saida)" },
        anexo_id: { type: "string", description: "id de anexo que já existe na conta/conversa (reentrega o mesmo arquivo)" },
        pasta: { type: "string", description: "opcional: nome de uma pasta da tela Arquivos onde guardar o anexo" },
      },
    },
  },
  {
    name: "delete_doc",
    description:
      "Apaga DEFINITIVAMENTE um doc (chunks + jobs na fila) na memoria do chamador. 409 se estiver processando.",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
      },
      required: ["doc_id"],
    },
  },
  {
    name: "upload_file",
    description:
      "Envia um ARQUIVO (pdf, docx, xlsx, csv, html, txt, md ou imagem png/jpg/webp/tiff) em base64: guarda o original, extrai o texto e enfileira. Imagem e PDF escaneado sao lidos por OCR (aviso: OCR erra numero). Mesmo nome na mesma gaveta substitui o anterior. " +
      CORPO_MCP + " Para enviar o binário para indexação sem base64, use POST /arquivos com multipart no campo arquivo (até 15 MiB). Para apenas guardar ou transferir um binário, use um anexo.",
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "nome do arquivo com extensao (ex: contrato.pdf)" },
        conteudo_base64: { type: "string", description: "arquivo em base64 (até 15 MiB de bytes decodificados)" },
        mime: { type: "string", description: "content-type, opcional (o servidor deduz pela extensao)" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
        doc_id: { type: "string", description: "id do doc; vazio = derivado do nome do arquivo" },
        title: { type: "string" },
        pasta: { type: "string", description: "v3.134: pasta da tela Arquivos (nome ou id) onde o anexo deste arquivo fica guardado; vazio = raiz da conta (use listar_pastas/criar_pasta)" },
        tenant: { type: "string", description: "alvo do administrador; ignorado para login comum" },
      },
      required: ["nome", "conteudo_base64"],
    },
  },
  {
    name: "get_file",
    description:
      "Devolve o ARQUIVO ORIGINAL guardado (nome, mime, tipo, tamanho e conteudo_base64). 404 quando o doc foi criado como texto puro.",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
        tenant: { type: "string", description: "alvo do administrador; ignorado para login comum" },
      },
      required: ["doc_id"],
    },
  },
  {
    name: "edit_doc",
    description:
      "Edita o TEXTO de um documento existente e reindexa (202). Em doc vindo de arquivo de texto, o original guardado acompanha a edicao.",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string" },
        content: { type: "string", description: "texto novo (max 500000 chars)" },
        title: { type: "string" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
        tenant: { type: "string", description: "alvo do administrador; ignorado para login comum" },
      },
      required: ["doc_id", "content"],
    },
  },
  {
    name: "rename_doc",
    description:
      "Renomeia o doc_id e/ou muda o titulo e/ou move para outra gaveta, sem reindexar. 409 se o doc tem job processando.",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string" },
        novo_doc_id: { type: "string" },
        title: { type: "string" },
        destino_memoria: { type: "string", description: "gaveta de destino (default: a mesma)" },
        memoria: { type: "string", description: "gaveta atual (default '')" },
        tenant: { type: "string", description: "alvo do administrador; ignorado para login comum" },
      },
      required: ["doc_id"],
    },
  },
  {
    name: "archive_doc",
    description: "Arquiva ou revive um documento inteiro (sem apagar nada).",
    inputSchema: {
      type: "object",
      properties: {
        doc_id: { type: "string" },
        arquivado: { type: "boolean", description: "true arquiva, false revive" },
        memoria: { type: "string", description: "gaveta dentro do login (default '')" },
        tenant: { type: "string", description: "alvo do administrador; ignorado para login comum" },
      },
      required: ["doc_id", "arquivado"],
    },
  },
  {
    name: "list_gavetas",
    description:
      "Mapa de usuarios e gavetas com contagem de documentos e chunks. Operador ve tudo; login comum ve so o proprio.",
    inputSchema: {
      type: "object",
      properties: {
        tenant: { type: "string", description: "filtra um usuario (so operador)" },
      },
    },
  },
  {
    name: "create_gaveta",
    description: "Cria uma gaveta vazia (para receber documentos depois).",
    inputSchema: {
      type: "object",
      properties: {
        memoria: { type: "string", description: "nome da gaveta" },
        tenant: { type: "string", description: "dono (so administrador; comum cria na propria)" },
      },
      required: ["memoria"],
    },
  },
  {
    name: "delete_gaveta",
    description: "Apaga a gaveta inteira (chunks + fontes + arquivos originais + jobs na fila). 409 se ha job processando.",
    inputSchema: {
      type: "object",
      properties: {
        memoria: { type: "string" },
        tenant: { type: "string", description: "dono (obrigatorio quando o administrador apaga gaveta alheia)" },
      },
      required: ["memoria"],
    },
  },
  {
    name: "mostrar_tela",
    description:
      "Mostra ao usuário uma TELA gerada por você (HTML + CSS + JS numa página só): o chat abre um card com preview FUNCIONAL (botão clica, campo digita, gráfico desenha), além de tela cheia, código e download. USE quando o pedido for visual ou quando o resultado ficar melhor vendo do que lendo: gráfico, painel, comparativo, tabela formatada, formulário, calculadora, simulação, mapa mental, linha do tempo. NÃO use para resposta curta de texto, e NÃO repita o HTML na sua resposta depois de chamar a ferramenta.",
    inputSchema: {
      type: "object",
      properties: {
        titulo: { type: "string", description: "título curto do card (ex.: 'Vendas por mês — 2026')" },
        html: {
          type: "string",
          description:
            "página HTML completa ou fragmento (div/svg/table) com CSS e JS INLINE. Proibido CDN ou arquivo externo: tem de funcionar offline. Use os dados reais que você tem no contexto; o que faltar, diga na própria tela.",
        },
      },
      required: ["titulo", "html"],
    },
  },
  {
    name: "web_search",
    description:
      "Busca na INTERNET (não na memória): devolve títulos, links e trechos dos resultados, e a fonte de onde vieram. Use quando a pergunta for sobre fato atual, notícia, preço, versão de software ou algo que não está na memória — e diga de onde veio. As fontes são tentadas na ordem configurada (padrão: ddgs — bing/yahoo/yandex, sem chave; chromium do container abrindo o html do DuckDuckGo; Brave por HTTP; notícia RSS Bing/Google; html do DuckDuckGo); o campo opcional `fonte` põe a preferida na frente da fila. Se nenhuma fonte devolver item, a tool diz 'busca indisponivel' com o motivo de cada uma: nesse caso use web_open com uma URL conhecida ou o navegador (a máquina do dono), que tem IP residencial. Se quiser ler uma página inteira, chame web_open com a url.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "o que procurar (max 300 chars)" },
        k: { type: "integer", description: "quantos resultados (1-10; default 5)" },
        site: { type: "string", description: "opcional: restringe a um domínio (ex.: gov.br)" },
        fonte: {
          type: "string",
          enum: ["auto", "ddgs", "chromium", "brave", "noticias", "duckduckgo"],
          description:
            "opcional: preferir uma fonte (ex.: chromium = navegador do servidor abrindo o DuckDuckGo; ddgs = busca rápida). Se ela falhar, a fila configurada continua. auto = padrão",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "web_open",
    description:
      "Abre uma URL da internet e devolve o TEXTO da página (sem menu, sem script), até 12000 caracteres. Se o site monta o conteúdo por JavaScript, isso é detectado sozinho e a página é renderizada num navegador (fica 2 a 15s). Use depois do web_search para ler a fonte que interessou, ou quando o usuário mandar um link.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "endereço http(s) da página" },
        js: { type: "boolean", description: "força a renderização por navegador (padrão: só quando o texto vier vazio)" },
      },
      required: ["url"],
    },
  },
  {
    name: "chat",
    description:
      "Pergunta para o chat do nexos. O modelo responde com o provider configurado, as instrucoes do system prompt e as ferramentas ligadas (mcp interno + servidores externos); devolve a resposta e o que foi chamado.",
    inputSchema: {
      type: "object",
      properties: {
        pergunta: { type: "string", description: "a pergunta (max 2000 chars)" },
        memoria: { type: "string", description: "gaveta do historico (default '')" },
        tenant: { type: "string", description: "dono da gaveta (so operador)" },
      },
      required: ["pergunta"],
    },
  },
  {
    name: "listar_usuarios",
    description: "Lista os usuarios do servidor (nome, papel, ativo, documentos). Somente administrador.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "criar_usuario",
    description:
      "Cria um usuario COMUM (papel usuario) e devolve a chave em claro UMA UNICA VEZ (guarde na hora). " +
      "Somente administrador. Conta de ADMINISTRADOR nao nasce por aqui: so pela tela Gavetas > novo usuario, " +
      "onde o papel e escolhido de forma explicita. Crie EXATAMENTE o nome informado pelo dono — nunca corrija, " +
      "encurte ou invente: se a regra recusar o nome, liste opcoes e espere a escolha.",
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "2-32 chars: letras sem acento, numeros, . _ - (o nome DITO pelo dono, sem invencao)" },
      },
      required: ["nome"],
    },
  },
  {
    name: "apagar_usuario",
    description:
      "Agenda a exclusao de um usuario: login desliga na hora, os dados dele somem depois da carencia configuravel (default 30 dias). Recriar o nome dentro da janela desfaz. Somente administrador.",
    inputSchema: {
      type: "object",
      properties: { nome: { type: "string" } },
      required: ["nome"],
    },
  },
  {
    name: "esquecimento",
    description:
      "Numeros do esquecimento (dias_arquivar, dias_excluir_arquivado, dias_carencia). acao=ver | definir. Somente administrador.",
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["ver", "definir"] },
        dias_arquivar: { type: "integer", description: "sem uso ha N dias vira ARQUIVADO (default 180 = 6 meses)" },
        dias_excluir_arquivado: { type: "integer", description: "arquivado ha mais de N dias e apagado de verdade (default 365)" },
        dias_carencia: { type: "integer", description: "janela para desfazer o apagar de um usuario (default 30)" },
      },
      required: ["acao"],
    },
  },
  {
    name: "config_provider",
    description:
      "Provider de linguagem do chat (LiteLLM/OpenAI/Ollama). acao=ver | salvar | testar. A chave nunca volta em claro.",
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["ver", "salvar", "testar"] },
        tipo: { type: "string", enum: ["litellm", "openai", "ollama"] },
        base_url: { type: "string", description: "ex.: https://litellm.exemplo.com/v1" },
        modelo: { type: "string" },
        chave: { type: "string", description: "omita para manter a chave ja salva" },
        temperatura: { type: "number" },
        system_prompt: { type: "string", description: "instrucoes iniciais do modelo; vazio = nenhuma instrucao" },
        mcp_interno: { type: "boolean", description: "ligar as ferramentas do proprio nexos no chat" },
        max_rodadas: { type: "integer", description: "rodadas de ferramenta por pergunta (0-500; default 5)" },
        ativo: { type: "boolean" },
        global: { type: "boolean", description: "gravar como padrao global (so operador)" },
      },
      required: ["acao"],
    },
  },
  {
    name: "listar_mcp",
    description:
      "Servidores MCP externos cadastrados para dar ferramentas ao chat (nome, url, ativo, n de ferramentas). O cabecalho de acesso nunca volta em claro.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "gerir_mcp",
    description:
      "Conecta e administra servidores MCP externos (o cano de ferramentas de fora para o chat). acao=conectar (cadastra um servidor que JA existe: testa a conexao antes de gravar — conexao recusada NAO deixa nada salvo) | atualizar | apagar | testar (re-lista as ferramentas de um servidor ja conectado). Somente administrador.",
    inputSchema: {
      type: "object",
      properties: {
        acao: { type: "string", enum: ["conectar", "atualizar", "apagar", "testar"] },
        nome: { type: "string", description: "2-32 caracteres, sem '__'" },
        url: { type: "string", description: "endereco http(s) do servidor MCP" },
        cabecalho: { type: "string", description: "Authorization: Bearer xxx ou o token cru; omita para manter" },
        ativo: { type: "boolean" },
      },
      required: ["acao", "nome"],
    },
  },
  {
    name: "list_jobs",
    description: "Fila de ingestao com resumo por status (na_fila | processando | concluido | erro | cancelado).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        tenant: { type: "string", description: "filtra um usuario (so operador)" },
        limit: { type: "integer", description: "default 50, max 200" },
      },
    },
  },
  {
    name: "gerar_pareamento",
    description:
      "Cria um token de pareamento de maquina (uso unico, expira em ~15 min). O cliente da maquina usa esse token uma vez e ganha o token definitivo. Maquina nasce presa ao usuario que gerou.",
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "apelido da maquina (letras, numeros, - . _)" },
      },
      required: ["nome"],
    },
  },
  {
    name: "maquinas_online",
    description: "Lista as maquinas do usuario com estado online (host, so, desde, ativo). `visto_em` = ultimo aperto de mao da conexao; `ultimo_comando_em` = ultimo comando despachado (a atividade real de quem fica com o cano aberto por dias).",
    inputSchema: {
      type: "object",
      properties: {
      },
    },
  },
  {
    name: "rodar_comando",
    description:
      `Executa um comando de shell numa maquina DO USUARIO (fora do ar ou de outro dono = erro). Responde {exit, stdout, stderr, ms, truncado}. O servidor limita stdout a ${SAIDA_COMANDO_MAX} e stderr a ${ERRO_COMANDO_MAX} unidades UTF-16. truncado=true indica corte na máquina ou no servidor. Tudo fica auditado. ` +
      "Para comandos longos, use background=true. O início devolve {id, pid, log} e a saída fica gravada na máquina. Leia com processo_bg acao=saida, liste com acao=listar e encerre com acao=matar. " + PRAZO_HERMES,
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        cmd: { type: "string", description: "comando de shell (ate 4000 chars)" },
        timeout: { type: "integer", description: "prazo da máquina em segundos (padrão 30, máximo 900). Com background=true, vale apenas para iniciar o processo e o padrão é 60. " + PRAZO_HERMES },
        background: { type: "boolean", description: "true = inicia em segundo plano e devolve id+pid após confirmar o início. O processo sobrevive ao fim da chamada. Leia o log por offset com processo_bg acao=saida id=<id>." },
        sessao: { type: "string", description: "nome de sessao aberta (tool sessao) — roda dentro daquela pasta e com o env guardado nela" },
        env: { type: "object", description: "variaveis SO nesta execucao ({NOME: valor}); nao persistem (para persistir, passe env na tool sessao)" },
      },
      required: ["host", "cmd"],
    },
  },
  {
    name: "processo_bg",
    description:
      "Processo em segundo plano na maquina DO USUARIO: iniciar (sobe e devolve id+pid+log), listar (o que existe, vivo ou nao, tamanho do log), saida (le o log por offset/limite + os ultimos 4KB do stderr + se o pid continua vivo) e matar (encerra a arvore do processo). O estado vive na MAQUINA (pasta nexos_bg no TEMP), entao continua valido depois de reiniciar o servidor. iniciar equivale a rodar_comando background=true. " + PRAZO_HERMES,
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string" },
        acao: { type: "string", enum: ["iniciar", "listar", "saida", "matar"], description: "padrao listar" },
        cmd: { type: "string", description: "iniciar: comando de shell (ate 4000 chars)" },
        id: { type: "string", description: "saida/matar: o id que iniciar devolveu" },
        offset: { type: "integer", description: "saida: byte inicial do log (padrao 0)" },
        limite: { type: "integer", description: "saida: max bytes do log (padrao 20000, max 400000)" },
        sessao: { type: "string", description: "iniciar: sessao aberta (pasta + env)" },
        env: { type: "object", description: "iniciar: variaveis desta execucao" },
        timeout: { type: "integer", description: "prazo da máquina em segundos (máximo 900 para iniciar, listar e saida). iniciar: só até confirmar o início, padrão 60. listar e saida: padrão 30. matar: prazo fixo de 30. " + PRAZO_HERMES },
      },
      required: ["host"],
    },
  },
  /* --------------------------------------------------- v3.8: vocabulario do tunel (20 tools) */
  {
    name: "listar_arquivos",
    description: "Lista um diretorio da maquina remota (nome, tamanho, modificacao, tipo). parcial=true indica que a listagem ficou incompleta.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 30, max 900)" },
      host: { type: "string" },
      caminho: { type: "string", description: "diretorio, ex.: C:\\\\DAM ou /opt" },
      padrao: { type: "string", description: "filtro de nome (padrao *)" },
      }, required: ["host", "caminho"] },
  },
  {
    name: "ler_arquivo",
    description: "Le um arquivo da maquina remota. PADRAO (bytes): conteudo utf-8 com offset/limite em bytes; binario=true devolve base64 ate 800KB. por_linha=true: offset = linha inicial (1-based) e limite = numero de linhas (padrao 200, max 5000) — para ler codigo fonte. Os dois modos devolvem fim e proximo_offset (null quando acabou): continue a leitura por ele, sem somar na mao.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "prazo da máquina em segundos (padrão 45, máximo 900). " + PRAZO_HERMES },
      host: { type: "string" },
      caminho: { type: "string" },
      offset: { type: "integer", description: "byte inicial (padrao 0); com por_linha=true e a linha inicial (padrao 1)" },
      limite: { type: "integer", description: "max bytes (padrao 200000, max 800000); com por_linha=true e o numero de linhas (padrao 200, max 5000)" },
      binario: { type: "boolean", description: "true = devolver base64 cru" },
      por_linha: { type: "boolean", description: "true = ler por LINHA (offset/limite em linhas) em vez de bytes" },
      }, required: ["host", "caminho"] },
  },
  {
    name: "escrever_arquivo",
    description: "Escreve um arquivo na maquina remota. TEXTO: conteudo (UTF-8 cru). BINARIO: conteudo_base64. append=true acrescenta. Cria pastas-mae. Devolve bytes_no_arquivo e sintaxe {checada, ok, erro} para .json/.js/.mjs/.cjs/.py/.ts/.tsx/.mts/.cts. A escrita já aconteceu quando a checagem avisa. checar_sintaxe=false desliga. Limite de 16 MiB após decodificação. " +
      CORPO_MCP + " Se o texto precisar de muitos escapes JSON, envie como base64. Para transferir um binário maior, envie como anexo e use enviar_para_maquina com anexo_id.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 90, max 900) — arquivo grande pela rede pede mais" },
      host: { type: "string" },
      caminho: { type: "string" },
      conteudo: { type: "string", description: "texto cru utf-8" },
      conteudo_base64: { type: "string", description: "bytes em base64" },
      append: { type: "boolean" },
      checar_sintaxe: { type: "boolean", description: "false = nao checar sintaxe depois de gravar (uma ida a menos na maquina)" },
      }, required: ["host", "caminho"] },
  },
  {
    name: "capturar_tela",
    description: "Tira print da tela da maquina e manda a imagem para a CONVERSA (o dono ve e baixa). Windows: tela 1..4. Linux: precisa de sessao grafica (import/gnome-screenshot/scrot). Com a maquina na tela de login (bloqueada) a captura sai toda preta: nesse caso a resposta vem ok:false com motivo=tela_bloqueada (ou quadro_preto) e NAO manda imagem — diga ao dono que a maquina esta bloqueada em vez de descrever uma tela que nao foi vista.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 60, max 900)" },
      host: { type: "string" },
      tela: { type: "integer", description: "monitor (1 = principal; padrao 1)" },
      }, required: ["host"] },
  },
  {
    name: "gui_uia",
    description: "GUI por ELEMENTO (Windows, UI Automation): lista os controles de uma janela (botao, caixa, combo, item, aba) com indice, nome e padroes, e clica/escreve PELO INDICE ou PELO NOME — sem chutar coordenada. Preferir SEMPRE a gui quando a janela e conhecida: nao depende de foco nem de DPI e funciona com a tela bloqueada (UIA nao precisa de desktop visivel). Fluxo: acao=listar (janela='trecho do titulo'; incluir_texto=true tambem mostra rotulos/listas para leitura) -> acao=clicar ou escrever com indice (ou nome unico). Nome ambiguo volta erro listando os candidatos: use indice. A maquina continua sob uso do dono — avise antes de agir.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 90, max 900)" },
      host: { type: "string" },
      acao: { type: "string", enum: ["listar", "clicar", "escrever"], description: "listar (padrao do fluxo), clicar ou escrever" },
      janela: { type: "string", description: "trecho do titulo da janela (ex.: 'nexos', 'Configuracoes'); janelas com acao=listar mostra os titulos" },
      indice: { type: "integer", description: "indice do elemento vindo de listar" },
      nome: { type: "string", description: "nome do elemento (use quando for unico; ambiguo volta erro com os candidatos)" },
      texto: { type: "string", description: "texto para acao=escrever" },
      incluir_texto: { type: "boolean", description: "listar tambem elementos de texto (rotulos, itens) — para LER a tela, nao clicar" },
      espera: { type: "integer", description: "segundos esperando a janela aparecer (0..30)" },
      pagina: { type: "integer", description: "listar: qual pagina (1 = primeira; padrao 1)" },
      limite: { type: "integer", description: "listar: elementos por pagina (padrao 40, max 120)" },
      }, required: ["host", "acao", "janela"] },
  },
  {
    name: "gui",
    description: "GUI por COORDENADA (Windows, user32): clicar, duplo clique, digitar (colando via Ctrl+V) ou mandar teclas ('ctrl+s', 'alt+f4', 'enter'). Use para o que NAO expoe UI Automation (jogo, tela 3D, app legado) — para janela normal prefira gui_uia, que acerta por elemento. x,y sao coordenadas REAIS da tela; com origem='print' sao as coordenadas da ultima capturar_tela da maquina (ate 15 min) e a malha/DPI e convertida sozinha. Mexe no mouse/teclado do dono: avise antes de agir.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 45, max 900)" },
      host: { type: "string" },
      acao: { type: "string", enum: ["clicar", "duplo", "digitar", "teclas"] },
      x: { type: "integer", description: "para clicar/duplo" },
      y: { type: "integer", description: "para clicar/duplo" },
      origem: { type: "string", enum: ["tela", "print"], description: "tela (padrao) = coordenada real; print = coordenada da ultima captura" },
      botao: { type: "string", enum: ["esquerda", "direito"], description: "botao do clique (padrao esquerda)" },
      texto: { type: "string", description: "para acao=digitar" },
      teclas: { type: "string", description: "para acao=teclas, ex.: 'ctrl+s', 'alt+tab', 'enter', 'fim' ou 'end' (mesma tecla)" },
      }, required: ["host", "acao"] },
  },
  {
    name: "baixar_arquivo",
    description: "Traz um arquivo da maquina para a conversa (qualquer tipo, ate 10GB — v3.45 envia em blocos de 32MB com retomada): o dono ve/baixa no chat, video toca e download retoma. Usa canal binario, nao base64 no prompt.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      caminho: { type: "string" },
      nome: { type: "string", description: "nome mostrado (padrao = nome do arquivo)" },
      mime: { type: "string", description: "opcional; inferido pela extensao" },
      }, required: ["host", "caminho"] },
  },
  {
    name: "copiar_arquivo",
    description: "Copia um arquivo de uma maquina para outra (ate 10GB): a origem envia em blocos e o destino baixa por stream. Repetir a cópia do mesmo arquivo retoma o parcial nos dois trechos. O destino publica o arquivo após conferir o tamanho e, por padrão, o sha256. " + PRAZO_HERMES,
    inputSchema: { type: "object", properties: {
      host: { type: "string", description: "maquina de ORIGEM" },
      origem: { type: "string", description: "caminho na origem" },
      host_destino: { type: "string", description: "maquina de DESTINO" },
      destino: { type: "string", description: "caminho no destino (padrao = mesmo da origem)" },
      conferir: { type: "boolean", description: "confere sha256 no destino (padrao true)" },
      }, required: ["host", "origem", "host_destino"] },
  },
  {
    name: "enviar_para_maquina",
    description: "Manda um arquivo que já está no servidor (anexo da conversa, enviado pelo navegador ou por outra máquina) para uma MAQUINA, até 10GB: o destino baixa por stream, retoma de onde parou e confere o sha256. Sem `destino`, cai em Downloads da máquina.",
    inputSchema: { type: "object", properties: {
      host: { type: "string", description: "maquina de DESTINO" },
      anexo_id: { type: "string", description: "id do anexo (veio de baixar_arquivo ou do upload do navegador)" },
      destino: { type: "string", description: "caminho completo no destino (padrao: Downloads/<nome>)" },
      conferir: { type: "boolean", description: "confere sha256 no destino (padrao true)" },
      }, required: ["host", "anexo_id"] },
  },
  {
    name: "buscar_arquivos",
    description: "Busca arquivos por nome (glob, recursivo) e/ou conteúdo (texto fixo). Use a menor subárvore conhecida e filtre por nome para reduzir a varredura. parcial=true indica resultados incompletos.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos (padrao 120, max 900). Restrinja raiz e nome antes de aumentar o prazo." },
      host: { type: "string" },
      raiz: { type: "string", description: "menor subárvore conhecida onde procurar" },
      nome: { type: "string", description: "glob de nome (ex.: *.log)" },
      conteudo: { type: "string", description: "texto fixo dentro dos arquivos" },
      max_resultados: { type: "integer", description: "limite de resultados devolvidos (padrao 200, max 1000). A busca ainda pode percorrer toda a subárvore." },
      }, required: ["host", "raiz"] },
  },
  {
    name: "grep_remoto",
    description: "Busca conteúdo em arquivos com linhas e contexto: 'caminho:linha: texto'. Use a menor subárvore conhecida e filtre nomes com glob. Passe regex=true para usar expressão regular. parcial=true indica resultados incompletos.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos (padrao 120, max 900). Restrinja raiz e glob antes de aumentar o prazo." },
      host: { type: "string" },
      raiz: { type: "string", description: "pasta estreita (ex.: C:\\\\logs\\\\hoje)" },
      padrao: { type: "string" },
      glob: { type: "string", description: "filtro de nome (padrao *)" },
      contexto: { type: "integer", description: "linhas antes/depois (0-10)" },
      regex: { type: "boolean" },
      ignore_case: { type: "boolean", description: "padrao true" },
      max_resultados: { type: "integer", description: "limite de resultados devolvidos (padrao 100, max 1000). A busca ainda pode percorrer toda a subárvore." },
      }, required: ["host", "raiz", "padrao"] },
  },
  {
    name: "editar_no_local",
    description: "EDICAO de arquivo na maquina: busca EXATA unica (0 ocorrencias = erro, >1 sem replace_all = erro); troca texto utf-8 ate 16MB; recusa binario; casa LF->CRLF e avisa; seca=true previsualiza sem gravar. Depois de gravar devolve sintaxe {checada, ok, erro} para .json/.js/.mjs/.cjs/.py (AVISO, nao bloqueia); checar_sintaxe=false desliga.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 60, max 900)" },
      host: { type: "string" },
      caminho: { type: "string" },
      busca: { type: "string", description: "texto exato unico (ou replace_all)" },
      substituicao: { type: "string", description: "texto novo (vazio = apagar)" },
      replace_all: { type: "boolean" },
      seca: { type: "boolean", description: "so mostra, nao grava" },
      checar_sintaxe: { type: "boolean", description: "false = nao checar sintaxe depois de gravar" },
      }, required: ["host", "caminho", "busca", "substituicao"] },
  },
  {
    name: "estado_maquina",
    description: "Diagnostico num disparo: SO, uptime, RAM, CPU%, disco por unidade (Linux: load). Antes de culpar a ferramenta por escrita falha, veja o disco.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 45, max 900)" },
      host: { type: "string" },
      }, required: ["host"] },
  },
  {
    name: "processos",
    description: "Processos: listar top por memoria (PID MEM CPU APP TITULO); matar encerra por nome exato, por PID ou por PORTA em escuta (Stop-Process/pkill) e diz quantos.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 45, max 900)" },
      host: { type: "string" },
      acao: { type: "string", enum: ["listar", "matar"] },
      nome: { type: "string", description: "para matar: nome sem .exe" },
      pid: { type: "integer", description: "para matar: PID exato (alternativa a nome/porta)" },
      porta: { type: "integer", description: "para matar: quem estiver escutando nesta porta TCP" },
      top: { type: "integer", description: "padrao 15, max 100" },
      }, required: ["host", "acao"] },
  },
  {
    name: "metricas",
    description: "Retrato completo da maquina em UM comando: CPU%, RAM usada/total, uptime, disco por unidade, top 5 processos por memoria e GPU (VRAM, uso e temperatura quando houver nvidia-smi). Use no lugar de estado_maquina + processos + nvidia-smi.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 45, max 900)" },
      host: { type: "string" },
      }, required: ["host"] },
  },
  {
    name: "janelas",
    description: "Janelas visiveis da maquina (Windows): listar devolve 'PID APP TITULO'; focar traz a janela cujo titulo contem 'titulo'. Mire por NOME, nunca por coordenada chutada.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      acao: { type: "string", enum: ["listar", "focar"] },
      titulo: { type: "string", description: "para focar: substring do titulo" },
      }, required: ["host", "acao"] },
  },
  {
    name: "area_transferencia",
    description: "Le (get) ou escreve (set) a area de transferencia da maquina. set pisa o que estava. Linux precisa xclip. Windows: se a sessao remota travar o clipboard, responde 422 dizendo que foi bloqueado.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 45, max 900)" },
      host: { type: "string" },
      acao: { type: "string", enum: ["get", "set"] },
      texto: { type: "string", description: "para set" },
      }, required: ["host", "acao"] },
  },
  {
    name: "falar",
    description: "Sintetizador de voz da maquina fala o texto nos alto-falantes (recado sonoro). Bloqueia a fila do host ate terminar. Max 600 chars.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 90, max 900)" },
      host: { type: "string" },
      texto: { type: "string" },
      }, required: ["host", "texto"] },
  },
  {
    name: "abrir",
    description: "Abre algo NA maquina como duplo clique: URL (navegador padrao), pasta (Explorador) ou caminho de programa. Nao espera terminar.",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 30, max 900)" },
      host: { type: "string" },
      alvo: { type: "string", description: "URL, pasta ou exe" },
      }, required: ["host", "alvo"] },
  },
  {
    name: "servicos",
    description: "Servicos Windows (systemctl no Linux): listar (glob, max N) ou start/stop/restart por nome exato. Costumam exigir admin; sem privilegio o erro vem honesto.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      acao: { type: "string", enum: ["listar", "start", "stop", "restart"] },
      nome: { type: "string" },
      filtro: { type: "string", description: "para listar: glob (padrao *)" },
      max_resultados: { type: "integer", description: "padrao 30, max 200" },
      timeout: { type: "integer", description: "segundos de espera (padrao 60, max 900)" },
      }, required: ["host", "acao"] },
  },
  {
    name: "eventos",
    description: "Event log da maquina (Application+System; journalctl -p err no Linux): erros/crashes/reboots das ultimas N horas, primeira linha de cada mensagem.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      horas: { type: "integer", description: "janela (padrao 24, max 168)" },
      nivel: { type: "string", enum: ["erro", "qualquer"] },
      max_resultados: { type: "integer", description: "padrao 15, max 100" },
      timeout: { type: "integer", description: "segundos de espera (padrao 60, max 900)" },
      }, required: ["host"] },
  },
  {
    name: "rede",
    description: "Rede VISTA DA MAQUINA: ping (4 probes), dns, tracado, portas (TCP em escuta com dono), espera_porta (bloqueia ate a porta abrir) ou info (IPs/gateway/DNS proprios).",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      acao: { type: "string", enum: ["ping", "dns", "tracado", "portas", "espera_porta", "info"] },
      alvo: { type: "string", description: "host/URL; em espera_porta: a porta (ex.: 5173); em portas: numero casa SO com o campo da porta (445 nao traz PID=4452), texto casa por trecho (endereco ou nome do processo); em info: filtra as linhas por IP, interface, gateway ou DNS" },
      timeout: { type: "integer", description: "espera_porta: segundos (padrao 30, max 900)" },
      }, required: ["host", "acao"] },
  },
  {
    name: "esperar_arquivo",
    description: "Bloqueia (poll 700ms) ate existir arquivo novo na pasta da maquina; devolve caminho+bytes+hora. Ideal p/ aguardar XML cair na caixa; depois leia com ler_arquivo. Max 900s.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      pasta: { type: "string" },
      padrao: { type: "string", description: "glob (padrao *)" },
      timeout: { type: "integer", description: "padrao 60, max 900" },
      }, required: ["host", "pasta"] },
  },
  {
    name: "power",
    description: "Energia da maquina — POR PADRAO RECUSA: exige confirmar=true. acoes: lock (seguro), logout (derruba trabalho aberto!), restart, shutdown. SEM autostart: maquina desligada fica offline ate alguem reabrir o cliente.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      acao: { type: "string", enum: ["lock", "logout", "restart", "shutdown"] },
      confirmar: { type: "boolean", description: "true = ciente do efeito" },
      }, required: ["host", "acao"] },
  },
  {
    name: "rodar_lote",
    description: "VARIOS comandos em sequência no host, cada um com seu exit. Max 20 comandos e 4000 chars de texto. O servidor pode fatiar o lote. Se houver interrupção, confira os índices concluidos e incertos antes de repetir. " +
      PRAZO_HERMES + " Para comandos longos, use rodar_comando com background=true e acompanhe com processo_bg acao=saida.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      comandos: { type: "array", items: { type: "string" }, description: "1 a 20 linhas" },
      timeout: { type: "integer", description: "orçamento de execução na máquina em segundos para o lote (padrão 120, máximo 900). " + PRAZO_HERMES },
      sessao: { type: "string", description: "roda tudo na pasta da sessao" },
      env: { type: "object", description: "variaveis para todos do lote" },
      }, required: ["host", "comandos"] },
  },
  {
    name: "sessao",
    description: "Memoria de pasta E de variaveis por maquina (no servidor): abrir fixa nome->diretorio existente e guarda env; rodar_comando/rodar_lote com sessao='nome' rodam la dentro com essas variaveis (o env da chamada vence o da sessao). Reabrir o mesmo nome soma variaveis sem perder a pasta. listar mostra pasta+env; fechar remove. Vive enquanto o servidor estiver de pe.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      acao: { type: "string", enum: ["abrir", "listar", "fechar"] },
      nome: { type: "string", description: "id da sessao (padrao: padrao)" },
      pasta: { type: "string", description: "abrir: diretorio que ja existe (aceita tambem o nome diretorio)" },
      diretorio: { type: "string", description: "apelido de pasta (mesmo efeito)" },
      env: { type: "object", description: "abrir: variaveis que ficam GUARDADAS na sessao ({NOME: valor}) e valem em todo comando com sessao='nome'" },
      }, required: ["host", "acao"] },
  },
  {
    name: "git_remoto",
    description: "Git numa pasta da maquina remota com saida estruturada: init (cria o repositorio e a pasta se faltar), status, diff, log, branches. ESCRITA GATEADA: add aceita path; commit/push/checkout exigem confirmar=true (governanca).",
    inputSchema: { type: "object", properties: {
      timeout: { type: "integer", description: "segundos de espera (padrao 60, max 900)" },
      host: { type: "string" },
      repo: { type: "string", description: "caminho do repositorio na maquina" },
      acao: { type: "string", enum: ["init", "status", "diff", "log", "branches", "add", "commit", "push", "checkout"] },
      path: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "caminho ou lista de caminhos; use a lista para nomes com espaços" },
      mensagem: { type: "string" },
      ref: { type: "string", description: "checkout: branch; log: quantos" },
      confirmar: { type: "boolean", description: "obrigatorio true em commit/push/checkout" },
      }, required: ["host", "repo", "acao"] },
  },
  {
    name: "navegador",
    description:
      "Abre e OPERA o navegador da maquina do dono (Edge/Chrome) por CDP: navega, le o texto/DOM, " +
      "clica de verdade, preenche campo, roda JavaScript na pagina, espera elemento e tira print. " +
      "E o que permite testar site/app web na maquina certa, com o DOM na mao (o `gui` so clica em " +
      "coordenada). O navegador fica vivo entre chamadas; a primeira chamada de cada maquina manda " +
      "a ponte e abre o Edge (10 a 20 s), as seguintes sao rapidas. Fluxo tipico: acao=abrir com url; " +
      "acao=texto/clicar/avaliar para conferir; acao=capturar devolve ANEXO da pagina — para OLHAR a " +
      "imagem, chame analisar_imagem com esse anexo_id e olhar=true; acao=fechar ao terminar. " +
      "Precisa de node >= 21 na maquina (WebSocket global); sem navegador instalado, passe `navegador` com o caminho.",
    inputSchema: { type: "object", properties: {
      host: { type: "string" },
      acao: { type: "string", enum: ["abrir", "ir", "texto", "html", "avaliar", "clicar", "preencher", "esperar", "capturar", "abas", "fechar", "estado"], description: "abrir|ir = navegar; texto|html = ler a pagina ou seletor; avaliar = expressao JS; clicar = seletor OU texto do botao; preencher = seletor+valor; esperar = seletor ou carga; capturar = print (vira anexo); abas|fechar|estado" },
      url: { type: "string", description: "abrir/ir: endereco (sem esquema vira https)" },
      seletor: { type: "string", description: "CSS: texto/html/capturar recortam nele; clicar/preencher/esperar usam nele" },
      texto: { type: "string", description: "clicar: texto visivel do botao/link (quando nao ha seletor)" },
      valor: { type: "string", description: "preencher: o que digitar no campo" },
      expressao: { type: "string", description: "avaliar: JS a rodar na página, incluindo promessas. Retorno grande vem com truncado=true e uma prévia em json." },
      enter: { type: "boolean", description: "preencher: apertar Enter depois" },
      largura: { type: "integer", description: "viewport: largura (padrao da janela)" },
      altura: { type: "integer", description: "viewport: altura" },
      celular: { type: "boolean", description: "viewport de celular (com largura/altura)" },
      visivel: { type: "boolean", description: "abrir: true = janela visivel no desktop (padrao headless)" },
      pagina_toda: { type: "boolean", description: "capturar: pagina inteira, nao so a viewport" },
      porta: { type: "integer", description: "porta de depuracao (padrao 9378)" },
      navegador: { type: "string", description: "caminho do Edge/Chrome, se a maquina tiver fora do padrao" },
      espera_ms: { type: "integer", description: "clicar: espera depois do clique (padrao 350)" },
      timeout_ms: { type: "integer", description: "prazo em ms para a página carregar (padrão 20000) ou para o seletor aparecer (padrão 10000)" },
      timeout: { type: "integer", description: "prazo da máquina em segundos para executar a ponte (padrão 60; abrir/ir 90; máximo 900). " + PRAZO_HERMES },
      }, required: ["host", "acao"] },
  },
  DESCOBRIR_FERRAMENTAS,
];

const ok = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const falha = (id: unknown, code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});
/* v3.58: anexo de IMAGEM volta também como bloco `image` do protocolo MCP, além do
   texto. O base64 vai SÓ no bloco image (no JSON texto inundaria o contexto do modelo).
   Cliente que não usa imagem ignora o bloco; falha ao ler o anexo não derruba a tool. */
const MAX_IMAGEM_MCP = 10 * 1024 * 1024;
async function toolOk(resultado: any, user: Usuario, nome: string) {
  const visao = resultado?.visao;
  const imagem = typeof visao?.base64 === "string" && typeof visao?.mime === "string";
  const texto = imagem ? { ...resultado, visao: { mime: visao.mime } } : resultado;
  const content: any[] = [{ type: "text", text: JSON.stringify(texto) }];
  if (imagem) content.push({ type: "image", data: visao.base64, mimeType: visao.mime });
  const a = resultado?.anexo;
  if (
    a?.id &&
    typeof a.mime === "string" &&
    a.mime.startsWith("image/") &&
    Number(a.bytes) <= MAX_IMAGEM_MCP
  ) {
    try {
      const m = await abrirAnexo(String(a.id), user);
      const buf = await fsp.readFile(m.caminho);
      content.push({ type: "image", data: buf.toString("base64"), mimeType: m.mime || "image/jpeg" });
    } catch {
      /* segue só com o texto */
    }
  }
  return { content, isError: nome === "rodar_lote" && resultadoToolFalhou(resultado) };
}
const toolErro = (text: string) => ({ content: [{ type: "text", text }], isError: true });

function initialize(params: Row) {
  const pedido = params.protocolVersion as string | undefined;
  const versao = pedido && PROTOCOLOS.includes(pedido) ? pedido : PROTOCOLOS[0];
  return {
    protocolVersion: versao,
    capabilities: { tools: { listChanged: false } },
    serverInfo: SERVER_INFO,
    instructions:
      "RAG semantico multi-tenant com processador de documentos. Tools: search (busca), " +
      "ingest (texto na fila), ingest_status (progresso), list_docs, delete_doc, health, " +
      "upload_file (pdf/docx/xlsx/csv/html/txt/md em base64), get_file (original guardado), " +
      "edit_doc (edita texto e reindexa), rename_doc (renomeia/move/titulo), archive_doc, " +
      "list_gavetas, create_gaveta, delete_gaveta, list_jobs, chat (usa as ferramentas ligadas), " +
      "listar_usuarios e criar_usuario (operador), config_provider (provider do chat), " +
      "listar_mcp e gerir_mcp (servidores MCP que dão ferramentas ao chat), " +
      "web_search (busca na internet) e web_open (texto de uma página).",
  };
}

type Row = Record<string, any>;

/** Mimes que o provedor de visão aceita (mesma lista do validarImagens). */
const MIMES_VISAO = new Set(["image/png", "image/jpeg", "image/webp"]);

/** Descobre o tipo pela assinatura do arquivo — base64 cru vem sem content-type. */
function mimePorAssinatura(b: Buffer): string {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP")
    return "image/webp";
  if (b.length > 6 && b.subarray(0, 3).toString("latin1") === "GIF") return "image/gif";
  return "";
}

/** v3.41 — imagem → texto por OCR local. v3.95 — `olhar=true` inverte o serviço: a imagem NÃO
 *  é lida por OCR, ela volta como VISÃO para o modelo (o agente vê o print que ele mesmo tirou).
 *  Tetos: 4MB e png/jpeg/webp, os mesmos da imagem colada no chat. */
async function analisarImagem(args: Row, user: Usuario) {
  const url = String(args.url ?? "").trim();
  const anexoId = String(args.anexo_id ?? "").trim();
  const b64Cru = String(args.base64 ?? "").trim();
  let buf: Buffer;
  let origem: string;
  let mime = "";
  if (url) {
    if (!/^https?:\/\//i.test(url)) throw new Error("url precisa ser http(s)");
    const baixada = await baixarImagem(url);
    buf = baixada.buffer;
    mime = String(baixada.tipo || "").toLowerCase();
    origem = url;
  } else if (anexoId) {
    /* 3.91.5: print que a propria maquina mandou (capturar_tela/baixar_arquivo) nao
       tinha caminho de volta ao OCR — so url ou base64 gigante (que chegava corrompido).
       Agora o anexo da conversa pode ser lido direto do disco do servidor. */
    const a = await lerAnexo(anexoId, user);
    buf = a.dados;
    mime = String(a.mime || "").toLowerCase();
    origem = `anexo ${anexoId} (${a.nome})`;
  } else if (b64Cru) {
    buf = Buffer.from(b64Cru.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, ""), "base64");
    if (!buf.length) throw new Error("base64 invalido");
    origem = "base64";
  } else {
    throw new Error("passe url, anexo_id ou base64");
  }
  if (!mime) mime = mimePorAssinatura(buf);
  if (args.olhar) {
    /* caminho da VISÃO: nada de OCR — a imagem viaja como parte do turno */
    if (!MIMES_VISAO.has(mime))
      throw new Error(`formato ${mime || "?"} nao serve para olhar (use png, jpeg ou webp)`);
    if (buf.length > 4 * 1024 * 1024)
      throw new Error(
        `imagem de ${(buf.length / 1024 / 1024).toFixed(1)}MB passa do teto de 4MB para o modelo olhar — capture menor (largura/altura do navegador) ou use url`,
      );
    return {
      ok: true,
      olhar: true,
      origem,
      bytes: buf.length,
      mime,
      visao: { mime, base64: buf.toString("base64") },
      resumo: `imagem (${mime}, ${Math.round(buf.length / 1024)}KB) entregue ao modelo para olhar`,
    };
  }
  if (!ocrDisponivel()) throw new Error("OCR fora do ar no servidor (o mesmo servico do embedder)");
  if (buf.length > 8 * 1024 * 1024)
    throw new Error(`imagem de ${(buf.length / 1024 / 1024).toFixed(1)}MB passa do teto de 8MB`);
  const r = await ocrImagem(buf);
  return {
    ok: true, origem, bytes: buf.length, motor: r.motor, paginas: r.paginas, ms: r.ms,
    chars: r.texto.length, texto: r.texto.slice(0, 20000),
  };
}

/** v3.113 (T085): lê um anexo do próprio usuário direto no servidor (sem máquina). Texto
 *  extraído por tipo (CSV, TXT, JSON, HTML, MD, DOCX, XLSX, PDF com camada; PDF escaneado e
 *  imagem pelo OCR) em fatias de caracteres; ou base64 cru em fatias de bytes (binario=true). */
async function lerAnexoConteudo(args: Row, user: Usuario) {
  const id = String(args.anexo_id ?? "").trim();
  if (!id) throw erro422("parametros invalidos: campo obrigatorio: anexo_id");
  const a = await lerAnexo(id, user);
  const info = infoArquivo(a.nome, a.mime);
  const total = a.dados.length;
  const base = { anexo_id: id, nome: a.nome, mime: a.mime || info.mime, bytes: total, formato: info.tipo };
  const inteiro = (v: unknown, padrao: number, min: number, max: number) => {
    const n = v === undefined || v === null ? padrao : Number(v);
    if (!Number.isFinite(n)) return padrao;
    return Math.min(Math.max(Math.trunc(n), min), max);
  };
  if (args.binario === true) {
    const TETO_BIN = 800_000;
    const offset = inteiro(args.offset, 0, 0, total);
    const limite = inteiro(args.limite, TETO_BIN, 1, TETO_BIN);
    const fim = Math.min(offset + limite, total);
    return {
      ...base, tipo: "base64" as const, offset,
      proximo_offset: fim < total ? fim : null, truncado: fim < total,
      base64: a.dados.subarray(offset, fim).toString("base64"),
    };
  }
  const extraido = await extrairTexto(a.dados, info);
  const texto = extraido.texto;
  const TETO_TEXTO = 200_000;
  const offset = inteiro(args.offset, 0, 0, texto.length);
  const limite = inteiro(args.limite, 60_000, 1, TETO_TEXTO);
  const pedaco = texto.slice(offset, offset + limite);
  const fim = offset + pedaco.length;
  return {
    ...base, tipo: "texto" as const, total_caracteres: texto.length, offset,
    proximo_offset: fim < texto.length ? fim : null, truncado: fim < texto.length,
    ...(extraido.ocr ? { ocr: true, paginas: extraido.paginas } : {}),
    texto: pedaco,
  };
}

async function executarTool(
  name: string,
  args: Row,
  user: Usuario,
  deps: { health: () => unknown },
  pacoteCatalogo?: PacoteFerramentas,
) {
  switch (name) {
    case DESCOBRIR_FERRAMENTAS.name: {
      if (pacoteCatalogo) return catalogoDeFerramentas(pacoteCatalogo, args);
      // O POST /mcp não tem provedor escolhido no turno. Use o interruptor da conta
      // ou, para contas que ainda o herdam, a configuração padrão do subagente.
      const conta = await lerComportamentoConta(user.tenant);
      const mcpInterno = conta.ferramentas_internas ??
        (await resolverProvider(user.tenant, { operador: user.operador, papel: "subagente" }))?.mcp_interno ?? false;
      return catalogoDeFerramentas(await pacoteDeFerramentas(mcpInterno, user), args);
    }
    case "rodar_python": {
      if (!user.operador) throw erro403("somente o operador pode rodar scripts");
      const codigo = String(args.codigo ?? "");
      if (!codigo.trim()) throw new Error("parametros invalidos: campo obrigatorio: codigo");
      const { rodarPython } = await import("./sandbox");
      return rodarPython(codigo, user, {
        segundos: args.segundos === undefined ? undefined : Number(args.segundos),
        dependencias: args.dependencias,
      });
    }
    case "gerir_habilidades": {
      const h = await import("./habilidades");
      const acao = String(args.acao ?? "").trim().toLowerCase();
      if (acao === "listar") {
        const lista = await h.listarHabilidades(user, args.favorita === true);
        return { total: lista.length, habilidades: lista.map((x) => ({ id: x.id, nome: x.nome, quando_usar: x.quando_usar, favorita: x.favorita, corpo: x.corpo })) };
      }
      if (acao === "buscar") {
        return h.buscarHabilidades(user, args.termo ?? args.alvo ?? args.nome, args.favorita === true);
      }
      if (acao === "ler") return h.obterHabilidade(user, args.alvo ?? args.nome);
      if (acao === "criar") return h.criarHabilidade(user, args as Record<string, unknown>);
      if (acao === "editar") return h.editarHabilidade(user, args.alvo ?? args.nome, args as Record<string, unknown>);
      if (acao === "remover") return h.removerHabilidade(user, args.alvo ?? args.nome);
      if (acao === "favoritar") {
        return h.favoritarHabilidade(user, args.alvo ?? args.nome, args.favorita !== false);
      }
      throw erro422("acao invalida: use listar, buscar, ler, criar, editar, remover ou favoritar");
    }
    case "ler_habilidade": {
      const { obterHabilidade } = await import("./habilidades");
      const x = await obterHabilidade(user, args.nome ?? args.alvo);
      return { nome: x.nome, quando_usar: x.quando_usar, corpo: x.corpo, favorita: x.favorita };
    }
    case "buscar_conversas": {
      const { buscarConversas } = await import("./conversas");
      return buscarConversas(user, {
        termo: String(args.termo ?? ""),
        limite: args.limite === undefined ? undefined : Number(args.limite),
        desde: args.desde ? String(args.desde) : null,
      });
    }
    case "ler_conversa": {
      const { verConversa } = await import("./conversas");
      return verConversa(user, Number(args.conversa_id ?? 0), {
        limite: args.limite === undefined ? undefined : Number(args.limite),
      });
    }
    case "health":
      return deps.health();
    case "analisar_imagem":
      return analisarImagem(args, user);
    case "mostrar_tela":
      /* valida e normaliza; a camada do chat (ferramentas.ts) lê o HTML por fora do texto */
      return montarTela({ titulo: args.titulo, html: args.html });
    case "web_search":
      return buscarWeb({
        query: String(args.query ?? ""),
        k: args.k === undefined ? undefined : Number(args.k),
        site: args.site === undefined ? undefined : String(args.site),
        fonte: args.fonte === undefined ? undefined : String(args.fonte),
      });
    case "web_open":
      return abrirPagina(String(args.url ?? ""), { js: args.js === true });
    case "search":
      if (typeof args.query !== "string" || !args.query.trim()) {
        throw new Error("parametros invalidos: campo obrigatorio: query");
      }
      return search(args as never, user);
    case "ingest":
      if (typeof args.doc_id !== "string" || typeof args.content !== "string") {
        throw new Error("parametros invalidos: doc_id e content sao obrigatorios");
      }
      return enqueueIngest(args as never, user.tenant);
    case "ingest_status": {
      /* v3.54: sem job_id o Number(vazio) virava NaN e o erro saía do Postgres
         ("invalid input syntax for type bigint") — valida antes. */
      const bruto = args.job_id;
      const jobId = Number(bruto);
      if (
        bruto === undefined || bruto === null || String(bruto).trim() === "" ||
        !Number.isInteger(jobId) || jobId <= 0
      ) {
        throw new HttpError(422, "ingest_status: job_id obrigatorio (inteiro positivo) — veja o id em list_jobs");
      }
      return jobParaUsuario(jobId, user, undefined);
    }
    case "list_docs":
      return listDocs(
        { memoria: args.memoria ?? "", include_archived: Boolean(args.include_archived) },
        user,
      );
    case "list_anexos":
      return listarAnexos(user, { q: String(args.q ?? ""), limit: Number(args.limit ?? 50) });
    case "listar_pastas": {
      const pastas = await listarPastas(user, { lixeira: args.lixeira === true });
      const raiz = await listarArquivos(user, { pasta: "", limit: 1 });
      return {
        pastas: pastas.map((p) => ({ id: p.id, nome: p.nome, pasta_pai: p.pai_id, arquivos: p.arquivos })),
        raiz: { arquivos: raiz.total, bytes: raiz.bytes },
      };
    }
    case "criar_pasta": {
      const nome = String(args.nome ?? "").trim();
      if (!nome) throw erro422("criar_pasta: informe nome (ex: Manuais)");
      const pai = await resolverPasta(user, args.pasta_pai);
      const p = await criarPasta(user, { nome, pai_id: pai });
      return { id: p.id, nome: p.nome, pasta_pai: p.pai_id };
    }
    case "mover_arquivo": {
      const ids = (Array.isArray(args.ids) ? args.ids : [args.ids])
        .map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 100);
      if (!ids.length) throw erro422("mover_arquivo: informe ids (lista com os ids dos arquivos, de list_anexos)");
      const pasta = await resolverPasta(user, args.pasta);
      const movidos: Array<{ id: string; nome: string }> = [];
      for (const id of ids) {
        const r = await editarArquivo(user, id, { pasta_id: pasta });
        movidos.push({ id: r.id, nome: r.nome });
      }
      return { movidos, pasta: pasta === null ? "raiz" : pasta };
    }
    case "ler_anexo":
      return lerAnexoConteudo(args, user);
    case "anexar_ao_chat": {
      /* v3.147 — agente -> pessoa: devolve a meta em `anexo`, que a camada do chat desenha na bolha */
      const id = String(args.anexo_id ?? "").trim();
      if (id) {
        const a = await abrirAnexo(id, user);
        const anexo = { id, nome: a.nome, mime: a.mime, bytes: a.bytes };
        return { ok: true, anexo, anexo_id: id, nome: a.nome, bytes: a.bytes, resumo: `ANEXO ENVIADO: ${a.nome} (${Math.round(a.bytes / 1024)} KB)` };
      }
      const caminho = String(args.caminho ?? "").trim();
      if (!caminho) throw erro422("anexar_ao_chat: informe caminho (arquivo da sua pasta) ou anexo_id");
      const { anexarArquivoDaPasta } = await import("./sandbox");
      try {
        const a = await anexarArquivoDaPasta(user, caminho, args.pasta);
        return { ok: true, anexo: a, anexo_id: a.id, nome: a.nome, bytes: a.bytes, resumo: `ANEXO ENVIADO: ${a.nome} (${Math.round(a.bytes / 1024)} KB)` };
      } catch (e) {
        throw erro422((e as Error).message);
      }
    }
    case "delete_doc":
      return deleteDoc(args.doc_id, args.memoria ?? "", args.tenant ?? null, user);
    case "upload_file": {
      if (typeof args.nome !== "string" || typeof args.conteudo_base64 !== "string") {
        throw new Error("parametros invalidos: nome e conteudo_base64 sao obrigatorios");
      }
      const b64 = args.conteudo_base64.replace(/^data:[^;]+;base64,/, "");
      if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) throw new Error("conteudo_base64 invalido");
      const buf = Buffer.from(b64, "base64");
      if (!buf.length) throw new Error("conteudo_base64 vazio");
      /* v3.134: a pasta é conferida ANTES de gravar — pasta inexistente não deixa arquivo órfão na raiz.
         E a pasta é SEMPRE da conta de quem chama: o `tenant` do administrador grava o documento
         na conta alvo, mas não abre as pastas dela (o explorador é privado por conta desde a v3.85). */
      const comPasta = args.pasta !== undefined && args.pasta !== null && args.pasta !== "";
      if (comPasta && tenantFor(user, typeof args.tenant === "string" ? args.tenant : null) !== user.tenant) {
        throw erro422("pasta é das pastas da sua conta de login — o documento de outra conta fica na raiz dela");
      }
      const pastaAlvo = comPasta ? await resolverPasta(user, args.pasta) : null;
      const enviado = await uploadArquivo(
        {
          nome: args.nome,
          mime: args.mime ?? null,
          conteudo: buf,
          memoria: args.memoria ?? "",
          tenant: args.tenant ?? null,
          doc_id: args.doc_id ?? null,
          title: args.title ?? null,
        },
        user,
      );
      /* v3.54: o mesmo arquivo também vira ANEXO (canal navegador→máquina).
         Antes só existia como documento e enviar_para_maquina não tinha id. */
      const anexo = await criarAnexo(user, buf, {
        nome: String(args.nome),
        mime: args.mime ? String(args.mime) : undefined,
        tenant: enviado.tenant,
      });
      /* v3.134: com `pasta`, o anexo já nasce dentro da pasta da tela Arquivos. */
      if (pastaAlvo !== null) await editarArquivo(user, anexo.id, { pasta_id: pastaAlvo });
      return { ...enviado, anexo_id: anexo.id, anexo };
    }
    case "get_file": {
      const a = await getArquivoOriginal(args.doc_id, args.memoria ?? "", args.tenant ?? null, user);
      return {
        doc_id: args.doc_id,
        nome: a.nome,
        mime: a.mime,
        tipo: a.tipo,
        tamanho: a.tamanho,
        conteudo_base64: Buffer.from(a.conteudo).toString("base64"),
      };
    }
    case "edit_doc":
      return putDocument(
        args.doc_id,
        {
          content: args.content,
          title: args.title ?? null,
          memoria: args.memoria ?? "",
          tenant: args.tenant ?? null,
        },
        user,
      );
    case "rename_doc":
      return patchDocument(
        args.doc_id,
        {
          novo_doc_id: args.novo_doc_id ?? null,
          title: args.title,
          destino_memoria: args.destino_memoria ?? null,
          tenant: args.tenant ?? null,
        },
        args.memoria ?? "",
        user,
      );
    case "archive_doc":
      return patchArquivado(
        args.doc_id,
        Boolean(args.arquivado),
        args.memoria ?? "",
        args.tenant ?? null,
        user,
      );
    case "list_gavetas":
      return listGavetas(user, args.tenant ?? undefined);
    case "create_gaveta":
      return criarGaveta(tenantFor(user, args.tenant ?? null), args.memoria);
    case "delete_gaveta":
      return deleteGaveta(args.memoria, args.tenant ?? null, user);
    case "chat":
      if (typeof args.pergunta !== "string" || !args.pergunta.trim()) {
        throw new Error("parametros invalidos: campo obrigatorio: pergunta");
      }
      return responderChat(user, {
        pergunta: args.pergunta,
        memoria: args.memoria ?? "",
        tenant: args.tenant ?? null,
      });
    case "listar_usuarios":
      exigirOperador(user);
      return { usuarios: await listarUsuarios() };
    case "criar_usuario":
      exigirOperador(user);
      if (typeof args.nome !== "string") throw new Error("parametros invalidos: campo obrigatorio: nome");
      return criarUsuario(args.nome, "usuario"); // v3.79: conta admin só pela tela
    case "apagar_usuario":
      exigirOperador(user);
      if (typeof args.nome !== "string") throw new Error("parametros invalidos: campo obrigatorio: nome");
      return removerUsuario(args.nome);
    case "esquecimento": {
      exigirOperador(user);
      const acao = String(args.acao ?? "ver");
      if (acao === "ver") return lerEsquecimento();
      if (acao === "definir") return escreverEsquecimento(args);
      throw new Error("acao invalida: use ver | definir");
    }
    case "config_provider": {
      const acao = String(args.acao ?? "ver");
      if (acao === "ver") return verProvider(user, args.tenant ?? null);
      if (acao === "salvar") return salvarProvider(user, args);
      if (acao === "testar") return testarProvider(user, args);
      throw new Error("acao invalida: use ver | salvar | testar");
    }
    case "listar_mcp":
      return { servidores: await listarServidores() };
    case "gerir_mcp": {
      exigirOperador(user);
      const acao = String(args.acao ?? "");
      if (acao === "conectar" || acao === "criar") return conectarServidor(args);
      if (acao === "atualizar") return atualizarServidor(String(args.nome ?? ""), args);
      if (acao === "apagar") return apagarServidor(String(args.nome ?? ""));
      if (acao === "testar") return atualizarFerramentas(String(args.nome ?? ""), user);
      throw new Error("acao invalida: use conectar | atualizar | apagar | testar");
    }
    case "list_jobs":
      return listJobs(
        {
          status: args.status ?? undefined,
          tenant: args.tenant ?? null,
          limit: args.limit === undefined ? undefined : Number(args.limit),
        },
        user,
      );
    case "gerar_pareamento":
      return criarPareamento(alvoMaquina(user), String(args.nome ?? "")); // v3.79: máquina nasce na própria conta
    case "maquinas_online":
      return listarMaquinas(alvoMaquina(user)); // v3.79: só as máquinas da própria conta
    default:
      if (eDeMaquina(name)) return executarToolMaquina(user, name, args, "mcp");
      throw new Error(`tool desconhecida: ${name}`);
  }
}

async function executarToolMaquina(user: Usuario, nome: string, args: Row, origem: "mcp" | "rest") {
  if (nome !== "rodar_comando") return toolMaquina(user, nome, args, origem);
  if (args.background === true)
    return toolMaquina(user, "processo_bg", { ...args, acao: "iniciar" }, origem);

  const cmd = String(args.cmd ?? "");
  const envolvido = await wrapComando(user, args, cmd);
  return rodar(
    user, alvoMaquina(user), String(args.host ?? ""), envolvido,
    args.timeout === undefined || args.timeout === null ? undefined : Number(args.timeout),
    origem === "rest" && cmd === envolvido ? "rest" : `${origem}:rodar_comando`,
  );
}

// As duas portas externas respeitam a mesma configuração de ferramentas da conta.
function bloqueioExterno(user: Usuario, nome: string): HttpError | undefined {
  const motivo = motivoDeBloqueio(user.tenant, user.operador, nome);
  if (motivo === "desligada") return erro403("esta ferramenta está desligada na sua tela MCP");
  if (motivo === "servidor_desligado")
    return erro403("o uso do MCP está desligado para contas comuns; fale com o administrador");
}

export async function executarMaquinaRest(user: Usuario, nome: string, args: Row) {
  if (!eDeMaquina(nome)) throw new HttpError(404, `tool de maquina desconhecida: ${nome}`);
  const bloqueio = bloqueioExterno(user, nome);
  if (bloqueio) throw bloqueio;
  return executarToolMaquina(user, nome, args, "rest");
}

export type McpDeps = {
  health: () => unknown;
  autenticar: () => Usuario; // lança HttpError 401/429
};

/** Resposta com status HTTP próprio (auth falhou = 401, não 200). */
type RespostaHttp = { httpStatus: number; body: unknown };
const comStatus = (httpStatus: number, body: unknown): RespostaHttp => ({ httpStatus, body });
const ehRespostaHttp = (v: unknown): v is RespostaHttp =>
  typeof v === "object" && v !== null && "httpStatus" in (v as Record<string, unknown>);

/** Despacha uma mensagem JSON-RPC. null = notificação (202 sem corpo). */
export async function despachar(msg: any, deps: McpDeps): Promise<unknown | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return falha(msg && typeof msg === "object" ? msg.id : null, -32600, "requisicao JSON-RPC 2.0 invalida");
  }
  const { method, id } = msg;
  const params: Row = msg.params ?? {};

  if (method.startsWith("notifications/")) return null;
  if (method === "initialize") return ok(id, initialize(params));
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") {
    /* v3.36: a lista agora diz a verdade da CONTA, não só a do servidor — sai o que o papel
       não alcança, o que o controle de máquinas desligou e o que o próprio usuário desligou. */
    let user: Usuario;
    try {
      user = deps.autenticar();
    } catch (e) {
      const err = e as HttpError;
      return comStatus(err.status ?? 401, falha(id, -32001, err.detail ?? String(e)));
    }
    const visiveis = TOOLS.filter((t) => ferramentaPermitida(user.tenant, user.operador, t.name));
    return ok(id, { tools: visiveis });
  }

  if (method === "tools/call") {
    let user: Usuario;
    try {
      user = deps.autenticar();
    } catch (e) {
      const err = e as HttpError;
      return comStatus(err.status ?? 401, falha(id, -32001, err.detail ?? String(e)));
    }
    const bloqueio = bloqueioExterno(user, String(params.name ?? ""));
    if (bloqueio) return comStatus(bloqueio.status, falha(id, -32001, bloqueio.detail));
    try {
      const resultado = await executarComRegistro(params.name, params.arguments ?? {}, user, deps);
      return ok(id, await toolOk(resultado, user, params.name));
    } catch (e) {
      if (e instanceof HttpError) return ok(id, toolErro(`erro ${e.status}: ${e.detail}`));
      return ok(id, toolErro(String((e as Error).message ?? e)));
    }
  }
  return falha(id, -32601, `metodo nao suportado: ${method}`);
}

/** POST /mcp — uma mensagem ou lote; resposta JSON pura. */
export async function mcpHandler(corpo: any, deps: McpDeps) {
  if (Array.isArray(corpo)) {
    const respostas: unknown[] = [];
    let status = 200;
    for (const item of corpo) {
      const r = await despachar(item, deps);
      if (r === null) continue;
      if (ehRespostaHttp(r)) {
        status = r.httpStatus;
        respostas.push(r.body);
      } else {
        respostas.push(r);
      }
    }
    return respostas.length ? { status, body: respostas } : { status: 202, body: null };
  }
  const r = await despachar(corpo, deps);
  if (r === null) return { status: 202, body: null };
  if (ehRespostaHttp(r)) return { status: r.httpStatus, body: r.body };
  return { status: 200, body: r };
}
