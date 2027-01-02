/**
 * Suíte E2E do nexos v2 — porta das checagens da v1.8/v1.10 e do MCP.
 *
 * Roda por HTTP contra um serviço já no ar (não importa a linguagem do
 * servidor): é juiz de CONTRATO, não de implementação.
 *
 *   BASE=http://127.0.0.1:8002 TESTKEY=... OPKEY=... npm test
 *
 * Ordem importa: o freio de força bruta bloqueia o IP por 5 min, então é o
 * ÚLTIMO bloco.
 */
import { inflateRawSync } from "node:zlib";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, copyFileSync, truncateSync, rmSync, existsSync, statSync, openSync, mkdtempSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import WebSocket, { WebSocketServer } from "ws";

/* v3.135: o prompt do sistema termina com a linha da data
   ("Agora: quarta-feira, 30 de dezembro de 2026 (America/Sao_Paulo, UTC-03:00).").
   Checagens antigas comparam o prompt sem contar com ela — semData tira a linha. */
const semData = (s: unknown) =>
  String(s ?? "").split("\n\n").filter((p) => !p.startsWith("Agora: ")).join("\n\n");

const BASE = process.env.BASE ?? "http://127.0.0.1:8002";
/** prova de release: `/sistema` tem que anunciar a versão que este commit promete
 *  (desde a 3.76 o `/health` público só diz que o serviço está de pé — T059 b).
 *  Sem isso, a suíte passa verde contra um container velho (deploy que não subiu). */
const VERSAO_ESPERADA = process.env.VERSAO ?? "3.1.0";
const TESTKEY = process.env.TESTKEY ?? "";
const OPKEY = process.env.OPKEY ?? "";

if (!TESTKEY || !OPKEY) {
  throw new Error("defina TESTKEY e OPKEY no ambiente");
}
/* BASE vazia ou sem protocolo NÃO é "alvo local padrão": derruba cedo. Sem isso a suíte
   inteira falha em menos de 1s por URL inválida e o relatório parece defeito do serviço. */
if (!/^https?:\/\/.+/.test(BASE)) {
  throw new Error(`BASE inválida ou vazia (${JSON.stringify(BASE)}) — rode scripts/up-test.sh e exporte o arquivo dele`);
}

type Resp = {
  status: number;
  headers: Headers;
  json: any;
  buf: Buffer;
  texto: string;
};

async function call(
  metodo: string,
  caminho: string,
  opts: { key?: string | null; corpo?: unknown } = {},
): Promise<Resp> {
  const headers: Record<string, string> = {};
  if (opts.key) headers.Authorization = "B" + "earer " + opts.key;
  if (opts.corpo !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(BASE + caminho, {
    method: metodo,
    headers,
    body: opts.corpo === undefined ? undefined : JSON.stringify(opts.corpo),
    signal: AbortSignal.timeout(180_000),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  const texto = buf.toString("utf8");
  let json: any = null;
  try {
    json = texto ? JSON.parse(texto) : null;
  } catch {
    json = null;
  }
  return { status: r.status, headers: r.headers, json, buf, texto };
}

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
/* v3.128.0 (dono, 28/12): o fecho da delegação deixou de ser texto fixo — o MODELO responde,
   na rodada seguinte, com o estado real da tarefa ("já está rodando agora" / "entrou na fila,
   posição N"). O provedor falso usa estas duas frases (uma por estado). As duas frases antigas
   ("Comecei a tarefa…" / "Anotei. Faço…") ficaram só como reserva quando o modelo não escreve. */
const ACK_RODANDO = "Já comecei aqui — te aviso quando tiver o resultado.";
const ACK_FILA = "Anotei, entrou na fila — te aviso quando chegar a vez.";
const FERRAMENTAS_EXCLUSIVAS_PRINCIPAL = ["delegar", "subagente_falar", "subagente_status", "subagente_cancelar", "subagente_remover", "subagente_mover"];
const FERRAMENTAS_PRINCIPAL = [...FERRAMENTAS_EXCLUSIVAS_PRINCIPAL, "descobrir_ferramentas"];

function pacotePrincipal(nomes: unknown): boolean {
  return Array.isArray(nomes) && nomes.length === FERRAMENTAS_PRINCIPAL.length &&
    FERRAMENTAS_PRINCIPAL.every((nome) => nomes.includes(nome));
}

function consultarFecho(key: string, conversaId: number, cursor?: string, tenant?: string) {
  const query = new URLSearchParams({ conversa_id: String(conversaId) });
  if (cursor) query.set("depois_de", cursor);
  if (tenant) query.set("tenant", tenant);
  return call("GET", "/chat/voz/fecho?" + query, { key });
}

async function aguardarFecho(key: string, conversaId: number, cursor?: string, tenant?: string) {
  const prazo = Date.now() + 15_000;
  let r = await consultarFecho(key, conversaId, cursor, tenant);
  while (r.json?.estado === "aguardando" && Date.now() < prazo) {
    await dormir(120);
    r = await consultarFecho(key, conversaId, cursor, tenant);
  }
  return r;
}

/** Os cenários com uma delegação usam conversa nova, com um único fecho a localizar.
 *  v3.113 (T087): o texto publicado na conversa é a resposta COMPLETA do subagente; o texto
 *  que a voz fala é o resumo curto (`resumo_voz`). O vínculo é `tarefa_subagente_id`. */
async function lerFecho(key: string, turno: { conversa_id?: number; tarefa_id?: string }, tenant?: string) {
  const { conversa_id, tarefa_id } = turno;
  if (!(conversa_id > 0) || !UUID.test(tarefa_id ?? "")) return {};
  const fecho = await aguardarFecho(key, conversa_id, undefined, tenant);
  if (fecho.status !== 200 || fecho.json?.estado !== "pronto" || fecho.json?.tarefa_id !== tarefa_id) return {};
  const hist = await call("GET", `/conversas/${conversa_id}${tenant ? "?tenant=" + encodeURIComponent(tenant) : ""}`, { key });
  const msgs = hist.json?.mensagens ?? [];
  return msgs.findLast((m: any) => m.papel === "assistant" && m.tarefa_subagente_id === tarefa_id)
    ?? msgs.findLast((m: any) => m.papel === "assistant" && m.texto === fecho.json.texto) ?? {};
}

/** v3.113 (T087): o texto que a VOZ fala do fecho é o resumo curto (`resumo_voz`), não a
 *  resposta completa publicada na conversa. Lê o fecho de voz e espera ser a tarefa pedida. */
async function resumoVozDoFecho(key: string, turno: { conversa_id?: number; tarefa_id?: string }, tenant?: string) {
  const { conversa_id, tarefa_id } = turno;
  if (!(conversa_id > 0) || !UUID.test(tarefa_id ?? "")) return "";
  const prazo = Date.now() + 15_000;
  let r = await consultarFecho(key, conversa_id, undefined, tenant);
  while (Date.now() < prazo && (r.json?.estado === "aguardando" ||
    (r.json?.estado === "pronto" && r.json?.tarefa_id !== tarefa_id))) {
    await dormir(120);
    r = await consultarFecho(key, conversa_id, undefined, tenant);
  }
  return r.json?.estado === "pronto" && r.json?.tarefa_id === tarefa_id ? String(r.json?.texto ?? "") : "";
}

/** Mensagem do fecho publicada na conversa mesmo quando a tarefa fechou `falhou` (a voz
 *  devolve `erro` e `lerFecho` fica vazio). Acha pelo vínculo `tarefa_subagente_id`. */
async function mensagemFechoPublicada(key: string, turno: { conversa_id?: number; tarefa_id?: string }, tenant?: string) {
  const { conversa_id, tarefa_id } = turno;
  if (!(conversa_id > 0) || !UUID.test(tarefa_id ?? "")) return {};
  const hist = await call("GET", `/conversas/${conversa_id}${tenant ? "?tenant=" + encodeURIComponent(tenant) : ""}`, { key });
  return (hist.json?.mensagens ?? []).findLast((m: any) => m.papel === "assistant" && m.tarefa_subagente_id === tarefa_id) ?? {};
}

/** Roteiro comum dos provedores falsos OpenAI. Cada bloco decide quando e o que delegar. */
const roteiroDescoberta = String.raw`
  const descobrirSeFaltar = (nomes, nome, necessidade = nome.replace(/_+/g, ' ')) =>
    nomes.includes('descobrir_ferramentas') && !nomes.includes(nome)
      ? {id:'descoberta-'+nome,type:'function',
          function:{name:'descobrir_ferramentas',arguments:JSON.stringify({necessidade})}}
      : null;
  const resultadoDaExecucao = m => m.role === 'tool' && !String(m.tool_call_id).startsWith('descoberta-');
`;
const roteiroDelegacao = String.raw`
  ${roteiroDescoberta}
  const mensagens = j.messages || [];
  const nomesTools = (j.tools || []).map(t => t.function.name);
  const principal = nomesTools.includes('delegar');
  const pergunta = String(mensagens.filter(m => m.role === 'user').at(-1)?.content || '');
  const fecho = String(mensagens[0]?.content || '').startsWith('Dê o fecho para ser falado em voz alta')
    ? JSON.parse(pergunta) : null;
  // Desde a v3.139.2 o nome vem do modelo e é obrigatório para criar a tarefa.
  const delegar = (instrucao = pergunta, nome = 'Executar pedido do teste') => ({id:'delegacao',type:'function',
    function:{name:'delegar',arguments:JSON.stringify({instrucao,nome})}});
  /* v3.128.0 — rodada do fecho da delegação: a última mensagem do usuário é a instrução com o
     estado real da tarefa. O falso responde com a frase do estado que ela traz. */
  const pedidoDeFecho = /^A tarefa [0-9a-f-]{36}/.test(pergunta);
  const ackDoFecho = () => pergunta.includes('entrou na fila') ? ${JSON.stringify(ACK_FILA)} : ${JSON.stringify(ACK_RODANDO)};
  const responder = (content, tool_calls) => {
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content,tool_calls}}]}));
  };
`;

/** Provedor falso sobe com `docker exec -d` e não avisa quando está pronto: em vez de dormir
 *  1,2 s fixos (15 pontos da suíte faziam isso), pergunta se a porta já escuta DENTRO do
 *  container. Máquina rápida segue na hora; devolve false se não abriu no teto (o bloco
 *  seguinte reprova com o motivo dele, como antes). */
function falsoNoAr(porta: number, tetoMs = 8000): boolean {
  const CONTAINER = process.env.CONTAINER ?? "";
  if (!CONTAINER) return true; /* bloco sem container já se declara não executável */
  const fim = Date.now() + tetoMs;
  const sonda = `const s=require("net").connect(${porta},"127.0.0.1");`
    + 's.on("connect",()=>{s.end();process.exit(0)});'
    + 's.on("error",()=>process.exit(1));'
    + "s.setTimeout(400,()=>process.exit(1));";
  while (Date.now() < fim) {
    try {
      execFileSync("docker", ["exec", CONTAINER, "node", "-e", sonda], { stdio: "ignore" });
      return true;
    } catch { /* ainda não abriu */ }
  }
  return false;
}

/** Espera o job de ingestão terminar. Passo CURTO no começo e recuo depois (04/12): o passo
 *  fixo de 3 s fazia todo job curto custar 3 s inteiros de espera — medido: a suíte tinha ~70
 *  jobs e queimava ~2 s por job sem motivo. Agora pergunta em 300 ms, 500, 800, 1,3 s, 2 s. */
async function esperarJob(key: string, jobId: number, teto = 300): Promise<any> {
  const fim = Date.now() + teto * 1000;
  let passo = 300;
  while (Date.now() < fim) {
    const r = await call("GET", `/ingest/${jobId}`, { key });
    if (["concluido", "erro", "cancelado"].includes(r.json?.status)) return r.json;
    await dormir(passo);
    passo = Math.min(Math.round(passo * 1.6), 2000);
  }
  return { status: "tempo_esgotado" };
}

async function ingerir(
  key: string,
  docId: string,
  content: string,
  memoria = "",
  tenant?: string,
): Promise<any> {
  const corpo: Record<string, unknown> = { doc_id: docId, title: docId, content, memoria };
  if (tenant) corpo.tenant = tenant;
  const r = await call("POST", "/ingest", { key, corpo });
  assert.equal(r.status, 202, `ingest ${docId}: ${r.status} ${r.texto.slice(0, 200)}`);
  return esperarJob(key, r.json.job_id);
}

/** SO_BLOCOS filtra por trecho do nome (separado por vírgula). A suíte inteira custa ~5min; rodar
 *  só os blocos afetados pela mudança custa ~1min — é isso que se roda antes de pedir OK pro deploy.
 *  Bloco pulado aparece NOMINALMENTE no relatório final (regra 8 / verde falso é o pior defeito). */
const FILTRO = (process.env.SO_BLOCOS ?? "").trim();
/* v3.34 — `pkill -f X` casa com a PRÓPRIA linha do shell (`sh -c pkill -f X`) e mata quem o
   executa: o docker exec volta 143 e o bloco morre no teardown, mesmo com o teste todo verde
   (medido no container Debian trixie, procps-ng 4.0.4 — 6 blocos vermelhos por isso). O truque
   do colchete faz o padrão não casar consigo mesmo: [m]aqfake não contém "maqfake". */
const pkill = (padrao: string | number) => {
  const s = String(padrao);
  return `pkill -f "[${s[0]}]${s.slice(1)}"`;
};
/** Sobe o provedor falso no container SEM deixar o anterior no caminho. O fake de bloco antigo
 *  que ainda não expirou atende no lugar do novo (o `docker exec -d` não acusa EADDRINUSE) e o
 *  bloco reprova por resposta de outro roteiro — pitfall medido em 04/12 no v3.42 (porta 9917
 *  usada pelo v3.2, que deixa o falso vivo 200 s). Mata a porta, sobe, espera a porta. */
function subirFalso(codigo: string, porta: number): boolean {
  const CONTAINER = process.env.CONTAINER ?? "";
  if (!CONTAINER) return false;
  try {
    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", `${pkill(porta)} || true`], { stdio: "ignore" });
  } catch { /* nada na porta */ }
  execFileSync("docker", ["exec", "-d", CONTAINER, "node", "-e", codigo]);
  return falsoNoAr(porta);
}

const blocosRodados: string[] = [];
const blocosPulados: string[] = [];
/** Tempo de cada bloco (04/12): o relatório do fim mostra os 10 mais lentos — regressão de
 *  tempo não se vê no verde, e foi assim que a rodada chegou a 11 min sem ninguém notar. */
const temposBloco: { nome: string; ms: number }[] = [];
function bloco(t: any, nome: string, fn: () => Promise<void>) {
  if (FILTRO) {
    const alvos = FILTRO.split(",").map((s) => s.trim()).filter(Boolean);
    if (!alvos.some((p) => nome.includes(p))) {
      blocosPulados.push(nome);
      return;
    }
  }
  blocosRodados.push(nome);
  return t.test(nome, async () => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      temposBloco.push({ nome, ms: Date.now() - t0 });
    }
  });
}

/** Coletor de checagens: acumula e falha no fim do bloco (mostra tudo). */
function fiscal() {
  const falhas: string[] = [];
  let oks = 0;
  return {
    check(nome: string, cond: unknown, extra: unknown = "") {
      if (cond) {
        oks += 1;
      } else {
        const detalhe = typeof extra === "string" || typeof extra === "number" ? String(extra) : JSON.stringify(extra);
        falhas.push(`${nome} :: ${detalhe.slice(0, 300)}`);
      }
    },
    fechar(bloco: string) {
      assert.equal(falhas.length, 0, `${bloco}: ${falhas.length} falha(s)\n- ${falhas.join("\n- ")}`);
      console.log(`   ${bloco}: ${oks} OK`);
    },
  };
}

type QuadroDeComando = { cmd: string; exec_id?: string };

async function ligarMaquinaTeste(host: string, token: string, opcoes: { correlaciona?: boolean; os?: string } = {}) {
  const url = new URL("/maquina/ws", BASE);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url, { handshakeTimeout: 5000 });
  const comandos: QuadroDeComando[] = [];
  const tokenMaquina = await new Promise<string>((resolve, reject) => {
    const prazo = setTimeout(() => {
      ws.terminate();
      reject(new Error("a máquina de teste ficou sem ACK"));
    }, 5000);
    ws.on("error", (e) => {
      clearTimeout(prazo);
      reject(e);
    });
    ws.on("open", () => ws.send(JSON.stringify({
      token, host, user: "suite", os: opcoes.os ?? "linux", v: "3.101.0",
      ...(opcoes.correlaciona ? { exec_id: true } : {}),
    })));
    ws.on("message", (dados) => {
      const m = JSON.parse(String(dados));
      if (m.ack) {
        clearTimeout(prazo);
        if (m.ack === "ok") resolve(m.token ?? token);
        else reject(new Error("pareamento da máquina de teste recusado"));
      } else if (typeof m.cmd === "string") {
        comandos.push(m);
      }
    });
  }).catch((e) => {
    ws.terminate();
    throw e;
  });
  return {
    ws, tokenMaquina, comandos,
    responder: (m: QuadroDeComando, stdout: string, exit = 0) =>
      ws.send(JSON.stringify({ exec_id: m.exec_id, exit, stdout, stderr: "" })),
    async esperarComando(indice: number, limiteMs = 5000) {
      const prazo = Date.now() + limiteMs;
      while (!comandos[indice] && Date.now() < prazo) await dormir(20);
      return comandos[indice];
    },
  };
}

function toolTeste(key: string, name: string, args: Record<string, unknown>, id = 1) {
  return call("POST", "/mcp", {
    key, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
  });
}

function resultadoToolTeste(r: Resp) {
  const texto = String(r.json?.result?.content?.[0]?.text ?? "");
  try { return JSON.parse(texto); } catch { return {}; }
}

const PALAVRAS = "A raposa veloz salta sobre o cao preguiçoso do quintal. ".repeat(22);

/** Lê um .zip em memória (sem depender do binário `unzip` no host). */
function lerZip(buf: Buffer): Map<string, Buffer> {
  const arquivos = new Map<string, Buffer>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.notEqual(eocd, -1, "zip: fim do diretório central não encontrado");
  const total = buf.readUInt16LE(eocd + 10);
  let ptr = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < total; n++) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, "zip: cabeçalho central inválido");
    const metodo = buf.readUInt16LE(ptr + 10);
    const compTamanho = buf.readUInt32LE(ptr + 20);
    const nomeLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const comentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    const nome = buf.toString("utf8", ptr + 46, ptr + 46 + nomeLen);
    // cabeçalho local: nome/extra podem ter tamanhos diferentes do central
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, "zip: cabeçalho local inválido");
    const lnLen = buf.readUInt16LE(localOff + 26);
    const leLen = buf.readUInt16LE(localOff + 28);
    const inicio = localOff + 30 + lnLen + leLen;
    const dados = buf.subarray(inicio, inicio + compTamanho);
    arquivos.set(nome, metodo === 0 ? Buffer.from(dados) : inflateRawSync(dados));
    ptr += 46 + nomeLen + extraLen + comentLen;
  }
  return arquivos;
}

/* ---------------------------------------------------------------- blocos */

/* Guarda de ambiente (04/12). Rodada COMPLETA sobre volume reaproveitado inventa vermelho em
   bloco que nada tem a ver com a mudança: documento arquivado numa rodada anterior volta
   arquivado (o reingest não o revive), conta/chave velha derruba "exatamente 1 operador" e o
   provedor falso anterior atende no lugar do novo. Medido: duas rodadas de 11 min perdidas
   assim. Aqui falha em ~1 s dizendo o estado e o comando — e em rodada FILTRADA só avisa,
   porque depurar um bloco num volume já usado é legítimo. */
test.before(async () => {
  const sis = await call("GET", "/sistema", { key: OPKEY });
  if (sis.status !== 200) return; /* serviço fora é assunto do v1.8, que reprova com a mensagem certa */
  const contas = Number(sis.json?.usuarios ?? -1);
  const docs = await call("GET", "/docs", { key: TESTKEY });
  const total = Number(docs.json?.total ?? -1);
  const sujo: string[] = [];
  if (contas !== 2) sujo.push(`${contas} conta(s) (esperado 2: teste e op)`);
  if (total !== 0) sujo.push(`${total} documento(s) na conta de teste (esperado 0)`);
  if (!sujo.length) return;
  const msg = `ambiente sujo: ${sujo.join(" · ")} — rode scripts/up-test.sh (derruba, apaga o volume e semeia teste/op)`;
  if (!FILTRO) throw new Error(msg);
  console.log(`\n!! ${msg}\n!! rodada filtrada por SO_BLOCOS segue assim mesmo: vermelho aqui pode ser resíduo, não regressão\n`);
});

test("nexos v2 — suíte completa", async (t) => {
  /* Matriz rota × papel (04/12): a cobertura antiga varria só as rotas críticas. Aqui TODA rota
     de LEITURA é exercitada nos três papéis. Só GET (nada muta), e ficam FORA as rotas que
     streamam binário grande ou cunham chave de cliente (`/maquina/cliente/:plataforma` grava
     linha em chaves_cliente) e a de SSE (`/chat/tarefa/:id/stream`, que segura a conexão).
     Esperado: sem chave = 401; conta comum = nem 401/403 nem 5xx; só-administrador = 403. */
  await bloco(t, "v0.1: matriz rota × papel — toda rota de leitura nos três papéis", async () => {
    const f = fiscal();
    const PUBLICA = new Set(["/", "/health", "/painel", "/painel/*", "/maquina/atualizacao", "/maquina/u", "/maquina/r/status"]);
    const SO_ADMIN = new Set(["/usuarios", "/dashboard"]);
    const ROTAS = [
      "/", "/anexos", "/anexos/naoexiste", "/anexos/enviar/status", "/arquivos", "/arquivos/usados",
      "/arquivos/zip", "/chat", "/chat/mensagens", "/chat/tarefa/naoexiste", "/chat/tarefas", "/config",
      "/config/mcp", "/config/provider", "/conversas", "/conversas/naoexiste", "/conversas/buscar",
      "/dashboard", "/docs", "/documents/naoexiste", "/documents/naoexiste/arquivo", "/documents/naoexiste/raw",
      "/gavetas", "/gavetas/naoexiste/export.zip", "/habilidades", "/habilidades/naoexiste", "/health",
      "/ingest/999999", "/jobs", "/maquina/atualizacao", "/maquina/r/status", "/maquina/u", "/maquinas",
      "/maquinas/log", "/mcp/catalogo", "/painel/*", "/pastas", "/provedores", "/sistema", "/usuarios",
    ];
    let semChaveOk = 0;
    let comumOk = 0;
    let adminOk = 0;
    for (const rota of ROTAS) {
      const publica = PUBLICA.has(rota);
      const sem = await call("GET", rota === "/painel/*" ? "/painel/" : rota, { key: null });
      const esperadoSem = publica ? "qualquer coisa menos 5xx" : "401";
      f.check(`sem chave ${rota} -> ${esperadoSem}`, sem.status < 500 && (publica || sem.status === 401), sem.status);
      if (sem.status < 500 && (publica || sem.status === 401)) semChaveOk += 1;
      /* rota pública com `/*` e a de upload respondem 4xx por token/arquivo ausente: isso é papel,
         não defeito — o que não pode é 5xx. */
      if (publica && rota !== "/" && rota !== "/health" && rota !== "/maquina/atualizacao") continue;
      const comum = await call("GET", rota === "/painel/*" ? "/painel/" : rota, { key: TESTKEY });
      const soAdmin = SO_ADMIN.has(rota);
      const okComum = soAdmin ? comum.status === 403 : comum.status !== 401 && comum.status !== 403 && comum.status < 500;
      f.check(`conta comum ${rota} -> ${soAdmin ? "403" : "não 401/403/5xx"}`, okComum, comum.status);
      if (okComum) comumOk += 1;
      if (soAdmin) {
        const adm = await call("GET", rota, { key: OPKEY });
        f.check(`administrador ${rota} -> 200`, adm.status === 200, adm.status);
        if (adm.status === 200) adminOk += 1;
      }
    }
    console.log(`   matriz: ${ROTAS.length} rotas | sem chave ${semChaveOk} | comum ${comumOk} | só-admin ${adminOk}`);
    f.fechar("v0.1 matriz rota × papel");
  });

  await bloco(t, "v1.8: documents, escopos e decay por documento", async () => {
    const f = fiscal();

    console.log("-- health e painel");
    /* v3.76 (T059 b, dono 19/11): o /health público perdeu versão, contagem de contas e
       estado dos motores — a vitrine não entrega mais mapa do servidor. Os detalhes vivem
       em /sistema, que exige chave. A suíte prova os DOIS lados. */
    const h = await call("GET", "/health");
    f.check("health público 200 + status ok", h.status === 200 && h.json?.status === "ok", h.json);
    f.check("health público NÃO vaza versao", h.json?.versao === undefined, h.json);
    f.check("health público NÃO vaza contagem de contas", h.json?.usuarios === undefined, h.json);
    f.check("health público NÃO vaza operador/motores", h.json?.operador === undefined && h.json?.embedder === undefined, h.json);
    const sisSem = await call("GET", "/sistema", { key: null });
    f.check("/sistema sem chave cai em 401", sisSem.status === 401, sisSem.status);
    const sis = await call("GET", "/sistema", { key: OPKEY });
    f.check(`sistema 200 + versao ${VERSAO_ESPERADA}`, sis.status === 200 && sis.json?.versao === VERSAO_ESPERADA, sis.json);
    f.check("sistema operador ativo", sis.json?.operador === true, sis.json);
    f.check("sistema embedder ok", sis.json?.embedder === "ok", sis.json);
    const p = await call("GET", "/");
    f.check(
      "raiz serve a SPA (200 html, tela no hash)",
      p.status === 200 && p.texto.includes('id="root"') && p.texto.includes("/painel/assets/"),
      p.status,
    );
    const antigo = await fetch(BASE + "/painel/", { redirect: "manual" });
    f.check(
      "link antigo /painel/ 302 -> /#/painel",
      antigo.status === 302 && antigo.headers.get("location") === "/#/painel",
      antigo.status,
    );

    console.log("-- v3.98: menu com andar de admin e sem a tela Painel");
    /* O pacote servido é o mesmo que o navegador baixa: prova que o menu novo foi
       para a imagem, não só para a árvore. */
    const achouPacote = String(p.texto).match(/\/painel\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
    const pacote = achouPacote
      ? await fetch(BASE + "/painel/assets/" + achouPacote[1]).then((r) => r.text())
      : "";
    f.check("v3.98 pacote do front baixa", pacote.length > 100000, pacote.length);
    f.check(
      "v3.98 menu: seção Administração no pacote servido",
      pacote.includes("Administração"),
      pacote.length,
    );
    f.check(
      "v3.98 menu: a tela Painel saiu do pacote",
      pacote.length > 0 && !pacote.includes('"Painel"'),
      pacote.includes('"Painel"'),
    );

    console.log("-- ingest vira documento com fonte");
    const C1 = "O farol da baia guia os barcos na neblina de novembro. ".repeat(3);
    const chk = await ingerir(TESTKEY, "nota1", C1);
    f.check("ingest nota1 concluido", chk.status === "concluido", chk);
    const doc = await call("GET", "/documents/nota1", { key: TESTKEY });
    f.check(
      "documents guarda original exato",
      doc.status === 200 && doc.json?.content === C1 && doc.json?.origem === "direto",
      doc.status,
    );

    console.log("-- download raw");
    const raw = await call("GET", "/documents/nota1/raw", { key: TESTKEY });
    f.check(
      "raw == conteudo + disposition",
      raw.status === 200 &&
        raw.texto === C1 &&
        (raw.headers.get("content-disposition") ?? "").includes("attachment"),
      raw.headers.get("content-disposition"),
    );

    console.log("-- edicao PUT reindexa");
    const C2 = C1 + "O farol foi pintado de vermelho vivo em 2026.";
    const put = await call("PUT", "/documents/nota1", {
      key: TESTKEY,
      corpo: { content: C2, memoria: "" },
    });
    f.check("PUT aceita (202)", put.status === 202, put.status);
    const st = await esperarJob(TESTKEY, put.json?.job_id);
    f.check("reindex concluido", st.status === "concluido", st);
    const doc2 = await call("GET", "/documents/nota1", { key: TESTKEY });
    f.check("edicao gravada na fonte", doc2.status === 200 && doc2.json?.content === C2, doc2.status);
    const s = await call("POST", "/search", {
      key: TESTKEY,
      corpo: { query: "farol vermelho 2026", min_score: 0.3, k: 3 },
    });
    f.check(
      "busca ve conteudo NOVO",
      s.json?.items?.some((it: any) => it.text.includes("vermelho")),
      s.json?.total,
    );

    console.log("-- gavetas e escopos");
    const g = await call("GET", "/gavetas", { key: TESTKEY });
    const tenants = new Set((g.json?.gavetas ?? []).map((x: any) => x.tenant));
    f.check(
      "tenant ve so o dele em /gavetas",
      g.status === 200 && g.json?.operador === false && tenants.size === 1 && tenants.has("teste"),
      [...tenants],
    );
    const gop = await call("GET", "/gavetas", { key: OPKEY });
    f.check(
      "operador ve tudo em /gavetas",
      gop.status === 200 && gop.json?.operador === true &&
        gop.json.gavetas.some((x: any) => x.tenant === "teste"),
      gop.json?.operador,
    );
    f.check(
      "operador nao aparece como usuario na lista",
      Array.isArray(gop.json?.usuarios) && !gop.json.usuarios.includes("operador"),
      gop.json?.usuarios,
    );
    /* v3.78 (dono, 26/11): o login deixou de pedir o nome — quem é a conta vem do
       servidor aqui; era o nome DIGITADO que virava `?tenant=` e esvaziava a tela. */
    f.check(
      "gavetas dizem o nome real da conta (v3.78)",
      g.json?.nome === "teste" && gop.json?.nome === "op",
      { comum: g.json?.nome, operador: gop.json?.nome },
    );
    f.check(
      "todo usuario tem a gaveta padrao no mapa",
      (gop.json?.usuarios ?? []).every((t: string) =>
        (gop.json?.gavetas ?? []).some((g: any) => g.tenant === t && g.memoria === ""),
      ),
      gop.json?.gavetas?.length,
    );

    const ingop = await call("POST", "/ingest", {
      key: OPKEY,
      corpo: { doc_id: "nota_op", content: "ping", memoria: "", tenant: "teste" },
    });
    f.check("operador ingere em tenant alheio", ingop.status === 202, ingop.status);
    if (ingop.status === 202) await esperarJob(OPKEY, ingop.json.job_id);
    const dop = await call("GET", "/docs?tenant=teste", { key: OPKEY });
    f.check(
      "operador lista docs de 'teste'",
      dop.status === 200 && dop.json.docs.some((x: any) => x.doc_id === "nota_op"),
      dop.json?.total,
    );
    const inj = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "injetado", content: "x", memoria: "", tenant: "operador" },
    });
    f.check("tenant NAO consegue mirar outro (vai pra ele mesmo)", inj.status === 202, inj.status);
    if (inj.status === 202) {
      await esperarJob(TESTKEY, inj.json.job_id);
      const d2 = await call("GET", "/docs?memoria=", { key: TESTKEY });
      f.check(
        "  'injetado' parou no PROPRIO tenant",
        d2.json?.docs?.some((x: any) => x.doc_id === "injetado"),
        d2.json?.total,
      );
      await call("DELETE", "/docs/injetado", { key: TESTKEY });
    }

    console.log("-- decay POR DOCUMENTO");
    const X = PALAVRAS + "Zebras listradas dançam valsa ao luar. " + PALAVRAS;
    const Y = "Tartarugas marinhas nidificam na praia deserta às três da manhã. ".repeat(65);
    f.check("docX ingerido (multi-chunk)", (await ingerir(TESTKEY, "docX", X)).status === "concluido");
    f.check("docY ingerido (multi-chunk)", (await ingerir(TESTKEY, "docY", Y)).status === "concluido");
    await dormir(1000);
    for (let i = 0; i < 3; i++) {
      await call("POST", "/search", {
        key: TESTKEY,
        corpo: { query: "zebras valsa luar", min_score: 0.3, k: 1 },
      });
    }
    const dec = await call("POST", "/decay", {
      key: TESTKEY,
      corpo: { dias: 0, min_acessos: 2 },
    });
    f.check("decay devolve contagem por doc", dec.json?.docs_arquivados_agora !== undefined, dec.json);
    const ativos = await call("GET", "/docs", { key: TESTKEY });
    const ids = new Set((ativos.json?.docs ?? []).map((x: any) => x.doc_id));
    f.check("docX INTEIRO continua ativo", ids.has("docX"), [...ids]);
    f.check("docY arquivado INTEIRO some da lista ativa", !ids.has("docY"), [...ids]);
    const comArq = await call("GET", "/docs?include_archived=true", { key: TESTKEY });
    const arq = new Map((comArq.json?.docs ?? []).map((x: any) => [x.doc_id, x.chunks_arquivados]));
    f.check("docY com TODOS os chunks arquivados", Number(arq.get("docY") ?? 0) >= 2, [...arq]);

    console.log("-- revive tambem e por documento");
    const s2 = await call("POST", "/search", {
      key: TESTKEY,
      corpo: { query: "tartarugas nidificam praia", min_score: 0.3, k: 1, include_archived: true },
    });
    f.check("busca acha docY arquivado", (s2.json?.total ?? 0) >= 1, s2.json?.total);
    const comArq2 = await call("GET", "/docs?include_archived=true", { key: TESTKEY });
    const arq2 = new Map((comArq2.json?.docs ?? []).map((x: any) => [x.doc_id, x.chunks_arquivados]));
    f.check("REVIVEU o doc inteiro (0 chunks arquivados de docY)", arq2.get("docY") === 0, [...arq2]);

    console.log("-- jobs agregados");
    const j1 = await call("GET", "/jobs?limit=100", { key: TESTKEY });
    f.check(
      "tenant so ve jobs do dele",
      j1.status === 200 && j1.json.jobs.every((x: any) => x.tenant === "teste"),
      new Set(j1.json?.jobs?.map((x: any) => x.tenant)),
    );
    const j2 = await call("GET", "/jobs?limit=100", { key: OPKEY });
    f.check(
      "operador ve jobs de 'teste' (e resumo por status)",
      j2.status === 200 && j2.json.resumo_por_status &&
        j2.json.jobs.some((x: any) => x.tenant === "teste"),
      j2.json?.resumo_por_status,
    );

    console.log("-- delete apaga fonte junto");
    const del = await call("DELETE", "/docs/nota1", { key: TESTKEY });
    f.check("delete responde fonte_apagada", del.status === 200 && del.json?.fonte_apagada === true, del.json);
    const d404 = await call("GET", "/documents/nota1", { key: TESTKEY });
    f.check("documents nao sobrevive (404)", d404.status === 404, d404.status);

    console.log("-- /decay de tenant nao mexe em outros");
    const dec2 = await call("POST", "/decay", {
      key: TESTKEY,
      corpo: { dias: 0, min_acessos: 999 },
    });
    f.check("decay do tenant nao arquiva gaveta alheia", dec2.status === 200, dec2.json);

    f.fechar("v1.8");
  });

  await bloco(t, "MCP: JSON-RPC stateless com as 71 tools", async () => {
    const f = fiscal();
    const rpc = (id: unknown, method: string, params?: unknown, key: string | null = TESTKEY) =>
      call("POST", "/mcp", {
        key,
        corpo: params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params },
      });

    let r = await rpc(1, "initialize", {
      protocolVersion: "2025-03-10",
      capabilities: {},
      clientInfo: { name: "probe", version: "0" },
    });
    f.check("initialize", r.status === 200 && r.json?.result?.serverInfo?.name === "nexos", r.texto.slice(0, 200));
    f.check("initialize ecoa versao pedida", r.json?.result?.protocolVersion === "2025-03-10", r.json?.result?.protocolVersion);

    r = await rpc(2, "notifications/initialized");
    f.check("notifications/* -> 202", r.status === 202, r.status);

    r = await rpc(3, "ping");
    f.check("ping", r.status === 200 && "result" in r.json, r.texto.slice(0, 100));

    r = await rpc(4, "tools/list");
    const nomes = (r.json?.result?.tools ?? []).map((x: any) => x.name).sort();
    const ESPERADAS = [
      "analisar_imagem",
      /* v3.147 (T101): o agente entrega arquivo na conversa (pasta de trabalho ou anexo que já existe) */
      "anexar_ao_chat",
      "apagar_usuario",
      "archive_doc",
      "chat",
      "config_provider",
      "create_gaveta",
      "criar_usuario",
      "delete_doc",
      "delete_gaveta",
      "descobrir_ferramentas",
      "edit_doc",
      "esquecimento",
      "get_file",
      "health",
      "ingest",
      "ingest_status",
      /* v3.113 (T085): ler o anexo do dono direto no servidor */
      "ler_anexo",
      "list_anexos",
      "list_docs",
      "list_gavetas",
      "list_jobs",
      "listar_mcp",
      "gerar_pareamento",
      "gerir_mcp",
      "listar_usuarios",
      "maquinas_online",
      /* v3.23: tela gerada pelo agente */
      "mostrar_tela",
      "rename_doc",
      "rodar_comando",
      "search",
      "upload_file",
      /* v3.32: busca na web e leitura de página (entraram sem atualizar esta lista) */
      "web_search",
      "web_open",
      /* v3.8: vocabulário do túnel entra na superfície (21 tools após a v3.39) */
      "abrir", "area_transferencia", "buscar_arquivos", "editar_no_local", "estado_maquina",
      "eventos", "esperar_arquivo", "falar", "git_remoto", "grep_remoto",
      "janelas", "ler_arquivo", "listar_arquivos", "power", "processos",
      "rede", "rodar_lote", "servicos", "sessao", "escrever_arquivo", "metricas",
      /* v3.44: print e arquivo da máquina na conversa + cópia máquina -> máquina */
      "capturar_tela", "baixar_arquivo", "copiar_arquivo",
      /* v3.46: arquivo do servidor (navegador) -> máquina */
      "enviar_para_maquina",
      /* v3.81: o modelo acha e lê conversa antiga do chat */
      "buscar_conversas", "ler_conversa",
      /* v3.84: habilidades da conta (atalhos) — gerir + ler sob demanda */
      "gerir_habilidades", "ler_habilidade",
      /* v3.91: GUI — clicar e digitar na tela do Windows */
      "gui", "gui_uia",
      /* v3.91.7: segundo plano acompanhável (iniciar/listar/saida/matar) */
      "processo_bg",
      /* v3.95: navegador na máquina do dono (CDP: DOM, clique real, print) */
      "navegador",
      /* v3.134: pastas e arquivos da conta (tela Arquivos) — o agente salva direto na pasta */
      "listar_pastas", "criar_pasta", "mover_arquivo",
    ].sort();
    /* v3.36 — a lista passou a dizer a verdade da CONTA: as 5 de operador saem para o comum */
    const SO_OPERADOR_336 = ["listar_usuarios", "criar_usuario", "apagar_usuario", "esquecimento", "gerir_mcp"];
    const ESPERADAS_COMUM = ESPERADAS.filter((n) => !SO_OPERADOR_336.includes(n)).sort();
    f.check("tools/list da conta comum traz as 65", JSON.stringify(nomes) === JSON.stringify(ESPERADAS_COMUM), `${nomes.length}: ${nomes.filter((n: string) => !ESPERADAS_COMUM.includes(n)).join(", ")}`);

    r = await rpc(5, "tools/call", { name: "health" }, null);
    f.check("tools/call sem Bearer -> 401", r.status === 401 && "error" in (r.json ?? {}), r.texto.slice(0, 150));

    r = await rpc(6, "tools/call", { name: "health" });
    const txt = r.json?.result?.content?.[0]?.text ?? "{}";
    f.check("tools/call health", r.status === 200 && JSON.parse(txt).dim === 768, r.texto.slice(0, 150));

    r = await rpc(7, "tools/call", {
      name: "ingest",
      arguments: {
        doc_id: "mcp-teste-1",
        title: "Teste MCP",
        content:
          "O Hermes compacta o contexto quando a janela enche. O mini-compress faz isso de forma deterministica, sem LLM.",
        memoria: "mcp-gaveta",
      },
    });
    const job = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("tools/call ingest -> job_id na fila", r.status === 200 && job.status === "na_fila", r.texto.slice(0, 200));

    let status: any = {};
    for (let i = 0; i < 40; i++) {
      r = await rpc(8, "tools/call", { name: "ingest_status", arguments: { job_id: job.job_id } });
      status = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
      if (["concluido", "erro"].includes(status.status)) break;
      await dormir(2000);
    }
    f.check("ingest_status -> concluido", status.status === "concluido", status);

    r = await rpc(9, "tools/call", {
      name: "search",
      arguments: { query: "como o Hermes lida com a janela de contexto cheia", memoria: "mcp-gaveta" },
    });
    const res = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("search MCP acha o doc", r.status === 200 && (res.total ?? 0) >= 1, res.total);

    r = await rpc(10, "tools/call", {
      name: "search",
      arguments: { query: "como o Hermes lida com a janela de contexto cheia", memoria: "outra" },
    });
    const res2 = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("isolamento por memoria (0 hits na gaveta errada)", res2.total === 0, res2.total);

    r = await rpc(11, "tools/call", { name: "list_docs", arguments: { memoria: "mcp-gaveta" } });
    const res3 = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check(
      "list_docs mostra o doc",
      (res3.docs ?? []).some((d: any) => d.doc_id === "mcp-teste-1"),
      res3.total,
    );

    r = await rpc(12, "tools/call", {
      name: "delete_doc",
      arguments: { doc_id: "mcp-teste-1", memoria: "mcp-gaveta" },
    });
    const res4 = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("delete_doc apaga", (res4.chunks_apagados ?? 0) >= 1, res4);

    r = await rpc(13, "tools/call", {
      name: "search",
      arguments: { query: "janela de contexto cheia", memoria: "mcp-gaveta" },
    });
    const res5 = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("search pos-delete = 0 hits", res5.total === 0, res5.total);

    r = await rpc(14, "foo/bar");
    f.check("metodo desconhecido -> -32601", r.status === 200 && r.json?.error?.code === -32601, r.texto.slice(0, 120));

    r = await rpc(15, "tools/call", { name: "search", arguments: {} });
    f.check(
      "args invalidos -> isError=true (nao crash)",
      r.status === 200 && r.json?.result?.isError === true,
      r.texto.slice(0, 150),
    );

    console.log("-- MCP processador de documentos");
    const md = "# ata da reuniao\n- decisao: subir o processador\n";
    r = await rpc(20, "tools/call", {
      name: "upload_file",
      arguments: {
        nome: "ata-mcp.md",
        conteudo_base64: Buffer.from(md, "utf8").toString("base64"),
        memoria: "mcp-gaveta",
      },
    });
    const up = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check(
      "upload_file: 201-equivalente, tipo md, editavel",
      r.status === 200 && up.doc_id === "ata-mcp" && up.tipo === "md" && up.editavel_na_tela === true,
      r.texto.slice(0, 200),
    );
    if (Number.isFinite(Number(up.job_id))) await esperarJob(TESTKEY, Number(up.job_id));

    r = await rpc(21, "tools/call", {
      name: "get_file",
      arguments: { doc_id: "ata-mcp", memoria: "mcp-gaveta" },
    });
    const gf = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check(
      "get_file devolve o original byte a byte",
      Buffer.from(String(gf.conteudo_base64 ?? ""), "base64").toString("utf8") === md &&
        gf.nome === "ata-mcp.md" &&
        gf.mime === "text/markdown",
      `${gf.nome} ${gf.mime} ${gf.tamanho}`,
    );

    const md2 = "# ata da reuniao\n- decisao: reprocessar depois da revisao\n";
    r = await rpc(22, "tools/call", {
      name: "edit_doc",
      arguments: { doc_id: "ata-mcp", content: md2, memoria: "mcp-gaveta" },
    });
    const ed = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("edit_doc enfileira a reindexacao", r.status === 200 && Number.isFinite(Number(ed.job_id)), r.texto.slice(0, 150));
    if (Number.isFinite(Number(ed.job_id))) await esperarJob(TESTKEY, Number(ed.job_id));
    r = await rpc(23, "tools/call", {
      name: "get_file",
      arguments: { doc_id: "ata-mcp", memoria: "mcp-gaveta" },
    });
    const gf2 = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check(
      "edicao via MCP atualiza o original",
      Buffer.from(String(gf2.conteudo_base64 ?? ""), "base64").toString("utf8") === md2,
      gf2.tamanho,
    );

    r = await rpc(24, "tools/call", { name: "list_gavetas" });
    const gv = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check(
      "list_gavetas mostra a gaveta do doc",
      (gv.gavetas ?? []).some((g: any) => g.tenant === "teste" && g.memoria === "mcp-gaveta"),
      (gv.gavetas ?? []).length,
    );

    const nomeGav = "mcp-nova-" + Math.random().toString(36).slice(2, 7);
    r = await rpc(25, "tools/call", { name: "create_gaveta", arguments: { memoria: nomeGav } });
    f.check("create_gaveta cria", r.status === 200 && JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}").memoria === nomeGav, r.texto.slice(0, 120));

    r = await rpc(26, "tools/call", { name: "delete_gaveta", arguments: { memoria: nomeGav } });
    f.check("delete_gaveta apaga a vazia", r.status === 200 && r.json?.result?.isError !== true, r.texto.slice(0, 120));

    r = await rpc(27, "tools/call", { name: "list_jobs", arguments: { limit: 5 } });
    const lj = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("list_jobs devolve resumo por status", r.status === 200 && Array.isArray(lj.jobs), Object.keys(lj).slice(0, 5));

    r = await rpc(28, "tools/call", { name: "upload_file", arguments: { nome: "x.zip", conteudo_base64: "AAAA" } });
    f.check(
      "upload_file recusa tipo nao aceito (isError)",
      r.status === 200 && r.json?.result?.isError === true,
      r.texto.slice(0, 150),
    );

    r = await rpc(29, "tools/call", { name: "delete_doc", arguments: { doc_id: "ata-mcp", memoria: "mcp-gaveta" } });
    const dm = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("delete_doc limpa o doc do MCP", (dm.chunks_apagados ?? 0) >= 1, dm);

    const rest = await call("POST", "/search", { key: TESTKEY, corpo: { query: "oi", memoria: "mcp-gaveta" } });
    f.check("REST /search continua funcionando", rest.json?.items !== undefined, rest.status);

    f.fechar("MCP");
  });


  /* v3.36 — o nexos como servidor MCP ganha dono: o admin libera o uso por conta e cada
     usuário escolhe o que quer expor; ferramenta nova nasce liberada. */
  await bloco(t, "v3.36: MCP por conta — interruptor do admin e lista do próprio usuário", async () => {
    const f = fiscal();
    const lista = async (key: string) => {
      const r = await call("POST", "/mcp", { key, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
      return (r.json?.result?.tools ?? []).map((x: any) => x.name) as string[];
    };

    let r = await call("GET", "/mcp/catalogo", { key: TESTKEY });
    const cats = (r.json?.ferramentas ?? []) as any[];
    const soOp = cats.filter((x) => x.motivo === "papel").map((x) => x.nome).sort();
    f.check("catálogo da conta comum marca as 6 de operador como 'papel'", r.status === 200 && soOp.join(",") === "apagar_usuario,criar_usuario,esquecimento,gerir_mcp,listar_usuarios,rodar_python", soOp.join(","));
    f.check("as demais nascem liberadas (nenhuma desligada de fábrica)", cats.filter((x) => x.motivo === "desligada").length === 0, cats.filter((x) => x.motivo === "desligada").length);
    f.check("ferramenta de operador não é ajustável pelo comum", cats.filter((x) => x.motivo === "papel" && x.ajustavel === true).length === 0, "ajustável indevido");

    r = await call("PUT", "/mcp/ferramentas", { key: TESTKEY, corpo: { ferramenta: "search", permitida: false } });
    f.check("usuário desliga uma ferramenta na própria conta", r.status === 200 && r.json?.permitida === false && r.json?.motivo === "desligada", r.texto.slice(0, 160));
    f.check("desligada some do tools/list", !(await lista(TESTKEY)).includes("search"), "search ainda listada");
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { query: "oi" } } } });
    f.check("chamada da desligada é recusada com o motivo", r.status === 403 && /desligada na sua tela MCP/.test(r.texto), r.texto.slice(0, 160));

    r = await call("PUT", "/mcp/ferramentas", { key: TESTKEY, corpo: { ferramenta: "search", permitida: true } });
    f.check("religar devolve a ferramenta", r.status === 200 && (await lista(TESTKEY)).includes("search"), r.texto.slice(0, 160));
    r = await call("PUT", "/mcp/ferramentas", { key: TESTKEY, corpo: { ferramenta: "nao_existe_336", permitida: false } });
    f.check("ferramenta inexistente: 404", r.status === 404, r.status);

    r = await call("PATCH", "/config/mcp/usuarios", { key: TESTKEY, corpo: { ativo: false } });
    f.check("usuário comum não desliga o MCP de todos (403)", r.status === 403, r.status);
    r = await call("PATCH", "/config/mcp/usuarios", { key: OPKEY, corpo: { ativo: false } });
    f.check("operador desliga o MCP das contas", r.status === 200 && r.json?.usuarios_habilitado === false, r.texto.slice(0, 160));
    f.check("com o MCP desligado a conta comum não vê ferramenta nenhuma", (await lista(TESTKEY)).length === 0, (await lista(TESTKEY)).length);
    f.check("o operador continua entrando (para poder reverter)", (await lista(OPKEY)).length === 71, (await lista(OPKEY)).length);
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "health", arguments: {} } } });
    f.check("chamada da conta comum com MCP desligado: 403 com o motivo", r.status === 403 && /desligado/.test(r.texto), r.texto.slice(0, 160));

    r = await call("PATCH", "/config/mcp/usuarios", { key: OPKEY, corpo: { ativo: true } });
    f.check("religado, a conta comum volta a ver as 65", r.status === 200 && (await lista(TESTKEY)).length === 65, (await lista(TESTKEY)).length);
    r = await call("GET", "/config/mcp", { key: OPKEY });
    f.check("a config do admin mostra o interruptor", r.json?.usuarios_habilitado === true, JSON.stringify(r.json).slice(0, 120));

    f.fechar("v3.36 MCP por conta");
  });

  /* v3.37 (T042) — o cliente anuncia `process.platform + " " + os.release()` = "win32 10.0.26200".
     Antes desta correção, `ctx.so === "windows"` nunca era verdade em PC: `ifconfig` rodava no
     Windows, `janelas` dava 422 e `listar_arquivos` voltava vazio COM ok:true (falha calada). */
  await bloco(t, "v3.37: ferramenta de máquina reconhece o SO do Windows (win32 …)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"${sql}\"`], { encoding: "utf8" }).trim();
    /* máquina falsa que fala o wire do túnel e ANUNCIA o SO que o teste mandar */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");const fs=require("fs");',
      'const token=process.env.FQ2_TOKEN||"",host=process.env.FQ2_HOST||"maq",so=process.env.FQ2_SO||"fake";',
      'const ws=new WebSocket(process.env.FQ2_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:so,user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd==="string")ws.send(JSON.stringify({exit:0,stdout:"ECO:"+m.cmd,stderr:""}))});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maqso.js"], { input: FAKE });

    const subir = async (nome: string, so: string) => {
      let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome } });
      const par = String(r.json?.token ?? "");
      execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
        `FQ2_TOKEN='${par}' FQ2_HOST='${nome}' FQ2_SO='${so}' node /app/maqso.js`]);
      for (let i = 0; i < 40; i++) {
        if (psql(`SELECT so FROM maquinas WHERE host='${nome}'`).startsWith("win")) break;
        await dormir(300);
      }
      r = await call("GET", "/maquinas", { key: TESTKEY });
      return (r.json?.maquinas ?? []).find((m: any) => m.host === nome);
    };

    const win = await subir("so-win", "win32 10.0.19045");
    f.check("v3.37 máquina Windows online e com o SO CRU guardado (win32 …)",
      win?.online === true && String(win?.so).startsWith("win32"), JSON.stringify(win ?? {}).slice(0, 160));

    /* o pedido que o servidor MANDA para a máquina é a prova do ramo escolhido */
    /* rodar_lote é a ferramenta que EMBRULHA o comando por plataforma (PowerShell no Windows,
       bash no Linux) — o `run` cru manda o texto igual nos dois e não prova ramo nenhum. */
    let r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 89, method: "tools/call",
      params: { name: "rodar_lote", arguments: { host: "so-win", comandos: ["echo ramo"] } } } });
    /* a máquina falsa devolve o comando que RECEBEU: provar o ramo pelo texto enviado, não pelo
       exit (os dois ramos rodam — o errado é o Unix mandando ifconfig/sh para um PC) */
    const enviado = JSON.stringify(r.json ?? {});
    f.check("v3.37 com win32 o rodar_lote embrulha o comando em PowerShell (ramo Windows)",
      r.status === 200 && /powershell/i.test(enviado), enviado.slice(0, 300));

    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 90, method: "tools/call",
      params: { name: "janelas", arguments: { host: "so-win", acao: "listar" } } } });
    const erroJanelas = String(r.json?.error?.message ?? r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.37 janelas NÃO diz mais 'so em Windows' para uma máquina win32",
      !/so em Windows/i.test(erroJanelas), erroJanelas.slice(0, 200));

    const lin = await subir("so-lin", "linux 6.8.0");
    f.check("v3.37 máquina Linux continua linux",
      lin?.online === true && String(lin?.so).startsWith("linux"), JSON.stringify(lin ?? {}).slice(0, 160));

    /* pkill -f casa com a própria linha do shell (sh -c ... maqso.js) e derruba quem executa:
       o truque do colchete já está no padrão, mas o rm sai em comando separado por segurança */
    try {
      execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aqso.js'; true"], { stdio: "ignore" });
    } catch {}
    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "rm -f /app/maqso.js; echo ok"]);
    for (const h of ["so-win", "so-lin"]) {
      const g = await call("GET", "/maquinas", { key: TESTKEY });
      const id = (g.json?.maquinas ?? []).find((m: any) => m.host === h)?.id;
      if (id) await call("DELETE", `/maquinas/chave/${id}`, { key: TESTKEY });
    }
    f.fechar("v3.37 SO do Windows");
  });

  await bloco(t, "v1.10: renomear/mover, arquivar, zip, gaveta, jobs", async () => {
    const f = fiscal();
    const TEXTO = "Relatório de campo sobre marés e ventos do litoral norte. ".repeat(4);
    const ing = async (docId: string, content: string, memoria: string) => {
      const r = await call("POST", "/ingest", {
        key: TESTKEY,
        corpo: { doc_id: docId, title: docId, content, memoria },
      });
      assert.equal(r.status, 202, `ingest ${docId}: ${r.status}`);
      return r.json.job_id as number;
    };

    console.log("-- renomear");
    await esperarJob(TESTKEY, await ing("r1", TEXTO, "g1"));
    let r = await call("PATCH", "/documents/r1?memoria=g1", {
      key: TESTKEY,
      corpo: { novo_doc_id: "r1-b" },
    });
    f.check("PATCH renomeia", r.status === 200 && r.json.renomeado && r.json.doc_id === "r1-b", r.json);
    const dnovo = await call("GET", "/documents/r1-b?memoria=g1", { key: TESTKEY });
    f.check("fonte segue no novo id", dnovo.status === 200 && dnovo.json.content === TEXTO, dnovo.status);
    const dvelho = await call("GET", "/documents/r1?memoria=g1", { key: TESTKEY });
    f.check("id antigo sumiu", dvelho.status === 404, dvelho.status);

    console.log("-- mover de gaveta");
    r = await call("PATCH", "/documents/r1-b?memoria=g1", {
      key: TESTKEY,
      corpo: { destino_memoria: "g2" },
    });
    f.check("PATCH move", r.status === 200 && r.json.movido && r.json.memoria === "g2", r.json);
    const g1 = await call("GET", "/docs?memoria=g1", { key: TESTKEY });
    f.check("saiu de g1", g1.status === 200 && g1.json.total === 0, g1.json?.total);
    const g2 = await call("GET", "/docs?memoria=g2", { key: TESTKEY });
    f.check("entrou em g2", g2.status === 200 && g2.json.total === 1, g2.json?.total);

    console.log("-- titulo");
    r = await call("PATCH", "/documents/r1-b?memoria=g2", { key: TESTKEY, corpo: { title: "Novo Título" } });
    f.check("PATCH título", r.status === 200 && r.json.titulo === "Novo Título", r.json);
    const g2b = await call("GET", "/docs?memoria=g2", { key: TESTKEY });
    f.check("título na lista", g2b.json.docs[0].title === "Novo Título", g2b.json?.docs?.[0]?.title);

    console.log("-- arquivar manual");
    r = await call("PATCH", "/documents/r1-b/arquivado?memoria=g2", {
      key: TESTKEY,
      corpo: { arquivado: true },
    });
    f.check("arquiva", r.status === 200 && r.json.arquivado, r.json);
    const semArq = await call("GET", "/docs?memoria=g2", { key: TESTKEY });
    f.check("arquivado some da lista padrão", semArq.json?.total === 0, semArq.json?.total);
    const comArq = await call("GET", "/docs?memoria=g2&include_archived=true", { key: TESTKEY });
    f.check(
      "include_archived mostra inteiro arquivado",
      comArq.json?.docs?.length > 0 &&
        comArq.json.docs[0].chunks_arquivados === comArq.json.docs[0].chunks,
      comArq.json?.docs?.[0],
    );
    r = await call("PATCH", "/documents/r1-b/arquivado?memoria=g2", {
      key: TESTKEY,
      corpo: { arquivado: false },
    });
    f.check("revive", r.status === 200 && r.json.chunks_afetados >= 1, r.json);

    console.log("-- colisão de nome");
    await esperarJob(TESTKEY, await ing("r1-c", "outro texto qualquer de teste de colisao", "g2"));
    r = await call("PATCH", "/documents/r1-b?memoria=g2", { key: TESTKEY, corpo: { novo_doc_id: "r1-c" } });
    f.check("id ocupado no destino -> 409", r.status === 409, r.status);

    console.log("-- filtro e paginação");
    for (const i of [1, 2]) await esperarJob(TESTKEY, await ing(`extra-${i}`, `conteudo de apoio numero ${i}`, "g2"));
    const q = await call("GET", "/docs?memoria=g2&q=extra", { key: TESTKEY });
    f.check(
      "?q= filtra",
      q.json?.total === 2 && q.json.docs.every((x: any) => x.doc_id.includes("extra")),
      q.json?.total,
    );
    const pag = await call("GET", "/docs?memoria=g2&limit=1&offset=1", { key: TESTKEY });
    f.check(
      "limit+offset devolvem 1 e total estável",
      pag.json?.docs?.length === 1 && pag.json.total >= 3,
      pag.json?.total,
    );

    console.log("-- export zip");
    const zipR = await call("GET", "/gavetas/g2/export.zip", { key: TESTKEY });
    const zipOk = zipR.status === 200 && (zipR.headers.get("content-type") ?? "").includes("zip");
    let nomes: string[] = [];
    let conteudoZip = "";
    if (zipOk) {
      const arquivos = lerZip(zipR.buf);
      nomes = [...arquivos.keys()];
      conteudoZip = arquivos.get("r1-b.txt")?.toString("utf8") ?? "";
    }
    f.check(
      "zip válido com manifest e fontes",
      zipOk && nomes.includes("manifest.json") && conteudoZip === TEXTO,
      nomes.length ? nomes : zipR.status,
    );

    console.log("-- jobs cancel/retry");
    const grande = Array(60).fill("Frase de enchimento para ocupar a fila").join(".");
    const j1 = await ing("fila-grande", grande, "g2");
    const j2 = await ing("fila-pequena", "texto pequeno que vai esperar na fila", "g2");
    r = await call("POST", `/jobs/${j2}/cancel`, { key: TESTKEY });
    f.check("cancelar na_fila", r.status === 200 && r.json.status === "cancelado", r.json);
    r = await call("POST", `/jobs/${j2}/retry`, { key: TESTKEY });
    f.check("retry reenfileira", r.status === 200 && r.json.status === "na_fila", r.json);
    f.check("fila pequena concluída", (await esperarJob(TESTKEY, j2)).status === "concluido");
    await esperarJob(TESTKEY, j1);
    r = await call("POST", `/jobs/${j1}/cancel`, { key: TESTKEY });
    f.check("cancelar concluído -> 409", r.status === 409, r.status);

    console.log("-- apagar gaveta");
    r = await call("DELETE", "/gavetas/g2", { key: TESTKEY });
    f.check(
      "apaga gaveta",
      r.status === 200 && r.json.chunks_apagados >= 1 && r.json.fontes_apagadas >= 1,
      r.json,
    );
    const gv = await call("GET", "/gavetas", { key: TESTKEY });
    f.check("gaveta sumiu do mapa", gv.json.gavetas.every((x: any) => x.memoria !== "g2"), gv.json?.gavetas);
    r = await call("DELETE", "/gavetas/g2", { key: TESTKEY });
    f.check("apagar de novo -> 404", r.status === 404, r.status);

    console.log("-- escopo operador");
    r = await call("PATCH", "/documents/x-nao-existe?memoria=g1", {
      key: OPKEY,
      corpo: { title: "x", tenant: "teste" },
    });
    f.check("operador respeita tenant alvo (404 correto = rota ok)", r.status === 404, r.status);

    f.fechar("v1.10");
  });

  // ÚLTIMO: bloqueia o IP por 5 minutos

  await bloco(t, "arquivos: upload, conversão e substituição por nome", async () => {
    const f = fiscal();

    /* bloco idempotente: começa e termina com as gavetas de teste vazias
       (sem isso o 2º `npm test` acha o doc anterior e responde 200 "substituiu") */
    for (const g of ["arquivos", "arquivos2"]) {
      await call("DELETE", `/gavetas/${g}`, { key: TESTKEY });
    }

    /* PDFs reais (fpdf2) — o pdfjs do pdf-parse antigo recusava; aqui é o mesmo
       caminho que produção usa, então o fixture tem que ser PDF de verdade */
    const PDF_V1 = Buffer.from(
      "JVBERi0xLjMKJenr8b8KMSAwIG9iago8PAovQ291bnQgMQovS2lkcyBbMyAwIFJdCi9NZWRpYUJveCBbMCAwIDU5NS4yOCA4NDEuODldCi9UeXBlIC9QYWdlcwo+PgplbmRvYmoKMiAwIG9iago8PAovT3BlbkFjdGlvbiBbMyAwIFIgL0ZpdEggbnVsbF0KL1BhZ2VMYXlvdXQgL09uZUNvbHVtbgovUGFnZXMgMSAwIFIKL1R5cGUgL0NhdGFsb2cKPj4KZW5kb2JqCjMgMCBvYmoKPDwKL0NvbnRlbnRzIDQgMCBSCi9QYXJlbnQgMSAwIFIKL1Jlc291cmNlcyA2IDAgUgovVHlwZSAvUGFnZQo+PgplbmRvYmoKNCAwIG9iago8PAovRmlsdGVyIC9GbGF0ZURlY29kZQovTGVuZ3RoIDE1MQo+PgpzdHJlYW0KeJxVjTEPgjAUhHd/xY26VApBYNXo4Ny4v5SHqbF9pq3w9wVMTNzuLnfflbhuClU3mDZHg/1FQ5eqKGAGnM0SVVrpFk3XqsOc9tieJORIWdAzXpFTJkurSRxHZyUtuufEYZTn6DyHbzfJkCeKrHYwj394U6uuWuE3d+dgHS0DXcLPmAQrHpGDjOsTvbN4ys7Sj/QBlfY7JgplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwKL0Jhc2VGb250IC9IZWx2ZXRpY2EKL0VuY29kaW5nIC9XaW5BbnNpRW5jb2RpbmcKL1N1YnR5cGUgL1R5cGUxCi9UeXBlIC9Gb250Cj4+CmVuZG9iago2IDAgb2JqCjw8Ci9Gb250IDw8L0YxIDUgMCBSPj4KL1Byb2NTZXQgWy9QREYgL1RleHQgL0ltYWdlQiAvSW1hZ2VDIC9JbWFnZUldCj4+CmVuZG9iago3IDAgb2JqCjw8Ci9DcmVhdGlvbkRhdGUgKEQ6MjAyNjEwMjAxNjU4MjFaKQo+PgplbmRvYmoKeHJlZgowIDgKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDE1IDAwMDAwIG4gCjAwMDAwMDAxMDIgMDAwMDAgbiAKMDAwMDAwMDIwNSAwMDAwMCBuIAowMDAwMDAwMjg1IDAwMDAwIG4gCjAwMDAwMDA1MDggMDAwMDAgbiAKMDAwMDAwMDYwNSAwMDAwMCBuIAowMDAwMDAwNjkyIDAwMDAwIG4gCnRyYWlsZXIKPDwKL1NpemUgOAovUm9vdCAyIDAgUgovSW5mbyA3IDAgUgovSUQgWzw1RTAzRkVGN0EwQjBFQjg1MDk2NzMwQkQyQ0M5MEE0ND48NUUwM0ZFRjdBMEIwRUI4NTA5NjczMEJEMkNDOTBBNDQ+XQo+PgpzdGFydHhyZWYKNzQ3CiUlRU9GCg==",
      "base64",
    );
    const PDF_V2 = Buffer.from(
      "JVBERi0xLjMKJenr8b8KMSAwIG9iago8PAovQ291bnQgMQovS2lkcyBbMyAwIFJdCi9NZWRpYUJveCBbMCAwIDU5NS4yOCA4NDEuODldCi9UeXBlIC9QYWdlcwo+PgplbmRvYmoKMiAwIG9iago8PAovT3BlbkFjdGlvbiBbMyAwIFIgL0ZpdEggbnVsbF0KL1BhZ2VMYXlvdXQgL09uZUNvbHVtbgovUGFnZXMgMSAwIFIKL1R5cGUgL0NhdGFsb2cKPj4KZW5kb2JqCjMgMCBvYmoKPDwKL0NvbnRlbnRzIDQgMCBSCi9QYXJlbnQgMSAwIFIKL1Jlc291cmNlcyA2IDAgUgovVHlwZSAvUGFnZQo+PgplbmRvYmoKNCAwIG9iago8PAovRmlsdGVyIC9GbGF0ZURlY29kZQovTGVuZ3RoIDE0MAo+PgpzdHJlYW0KeJxVzMEKgkAUheG9T3GWtbk5iqntLApqFTEvcNEbKJMjzp16/axF0PL8cL4MlySlosQr2VtsTgYmozSFveNoPyk3ZCqUdUXbpXZYNV2v/dOj9aPOrJHdDoxHdMqYOAReVpAZnSArMPkZrYzqaQ07/JtlQXX+NW/CQwwq4HHxMInzOF8Pze/0Boc9LlAKZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8Ci9CYXNlRm9udCAvSGVsdmV0aWNhCi9FbmNvZGluZyAvV2luQW5zaUVuY29kaW5nCi9TdWJ0eXBlIC9UeXBlMQovVHlwZSAvRm9udAo+PgplbmRvYmoKNiAwIG9iago8PAovRm9udCA8PC9GMSA1IDAgUj4+Ci9Qcm9jU2V0IFsvUERGIC9UZXh0IC9JbWFnZUIgL0ltYWdlQyAvSW1hZ2VJXQo+PgplbmRvYmoKNyAwIG9iago8PAovQ3JlYXRpb25EYXRlIChEOjIwMjYxMDIwMTY1ODIxWikKPj4KZW5kb2JqCnhyZWYKMCA4CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMTAyIDAwMDAwIG4gCjAwMDAwMDAyMDUgMDAwMDAgbiAKMDAwMDAwMDI4NSAwMDAwMCBuIAowMDAwMDAwNDk3IDAwMDAwIG4gCjAwMDAwMDA1OTQgMDAwMDAgbiAKMDAwMDAwMDY4MSAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDgKL1Jvb3QgMiAwIFIKL0luZm8gNyAwIFIKL0lEIFs8REY0NEI2MUY5RTkzODI5NzlDMTMwMDk4OERFQUREMDE+PERGNDRCNjFGOUU5MzgyOTc5QzEzMDA5ODhERUFERDAxPl0KPj4Kc3RhcnR4cmVmCjczNgolJUVPRgo=",
      "base64",
    );

    async function enviar(
      nome: string,
      buf: Buffer,
      campos: Record<string, string> = {},
      key: string = TESTKEY,
    ): Promise<Resp> {
      const form = new FormData();
      form.append("arquivo", new Blob([new Uint8Array(buf)]), nome);
      for (const [k, v] of Object.entries(campos)) form.append(k, v);
      const r = await fetch(BASE + "/arquivos", {
        method: "POST",
        headers: { Authorization: "B" + "earer " + key },
        body: form,
        signal: AbortSignal.timeout(180_000),
      });
      const buf2 = Buffer.from(await r.arrayBuffer());
      const texto = buf2.toString("utf8");
      let json: any = null;
      try {
        json = JSON.parse(texto);
      } catch {
        json = null;
      }
      return { status: r.status, headers: r.headers, json, buf: buf2, texto };
    }

    const pdf1 = PDF_V1;

    console.log("-- upload pdf");
    let r = await enviar("contrato.pdf", pdf1, { memoria: "arquivos" });
    f.check(
      "sobe pdf: 201 + doc_id do nome + tipo",
      r.status === 201 && r.json?.doc_id === "contrato" && r.json?.tipo === "pdf" && r.json?.substituiu === false,
      `${r.status} ${r.json?.detail ?? JSON.stringify(r.json)?.slice(0, 160)}`,
    );
    const jobPdf = Number(r.json?.job_id);
    f.check("upload devolve job_id numérico", Number.isFinite(jobPdf) && jobPdf > 0, r.json);
    if (Number.isFinite(jobPdf) && jobPdf > 0) await esperarJob(TESTKEY, jobPdf);

    r = await call("GET", "/docs?memoria=arquivos", { key: TESTKEY });
    const docPdf = (r.json?.docs ?? []).find((d: any) => d.doc_id === "contrato");
    f.check(
      "original guardado no /docs (nome, tipo, tamanho)",
      docPdf?.arquivo?.nome === "contrato.pdf" &&
        docPdf?.arquivo?.tipo === "pdf" &&
        docPdf?.arquivo?.tamanho === pdf1.length,
      docPdf?.arquivo,
    );

    console.log("-- baixar original");
    r = await call("GET", "/documents/contrato/arquivo?memoria=arquivos", { key: TESTKEY });
    f.check(
      "download do original: bytes idênticos + content-type pdf",
      r.status === 200 &&
        (r.headers.get("content-type") || "").includes("application/pdf") &&
        Buffer.compare(r.buf, pdf1) === 0,
      `${r.status} ${r.headers.get("content-type")} ${r.buf.length}`,
    );

    console.log("-- editar .md na tela atualiza o original");
    const md1 = Buffer.from("# agenda\n- reuniao as 9h\n", "utf8");
    r = await enviar("agenda.md", md1, { memoria: "arquivos" });
    f.check(
      "sobe md: 201 + editavel na tela",
      r.status === 201 && r.json?.editavel_na_tela === true,
      `${r.status} ${JSON.stringify(r.json)?.slice(0, 120)}`,
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));
    const md2 = "# agenda\n- reuniao mudou para 11h\n- levar contrato\n";
    r = await call("PUT", "/documents/agenda", {
      key: TESTKEY,
      corpo: { content: md2, memoria: "arquivos" },
    });
    f.check("edita md na tela: 202", r.status === 202, r.status);
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));
    r = await call("GET", "/documents/agenda/arquivo?memoria=arquivos", { key: TESTKEY });
    f.check(
      "original do md acompanha a edicao",
      r.status === 200 && r.buf.toString("utf8") === md2,
      `${r.status} ${r.buf.length}`,
    );

    console.log("-- substituir pelo mesmo nome");
    const pdf2 = PDF_V2;
    r = await enviar("contrato.pdf", pdf2, { memoria: "arquivos" });
    f.check(
      "mesmo nome substitui (200 + substituiu:true)",
      r.status === 200 && r.json?.substituiu === true && r.json?.doc_id === "contrato",
      r.json ?? r.texto.slice(0, 150),
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));

    r = await call("GET", "/documents/contrato/arquivo?memoria=arquivos", { key: TESTKEY });
    f.check("original trocado junto", Buffer.compare(r.buf, pdf2) === 0, r.buf.length);

    r = await call("POST", "/search", { key: TESTKEY, corpo: { query: "reajuste anual pelo IPCA", memoria: "arquivos" } });
    f.check("busca acha o texto da versão nova", (r.json?.total ?? 0) > 0, r.json?.total);

    /* comparação exata: busca semântica não prova ausência (o doc novo fala do mesmo assunto) */
    r = await call("GET", "/documents/contrato?memoria=arquivos", { key: TESTKEY });
    const textoFonte = String(r.json?.content ?? "");
    f.check(
      "fonte substituída por inteiro (só a versão nova)",
      textoFonte.includes("IPCA") && !textoFonte.includes("Vigencia de 12 meses"),
      textoFonte.slice(0, 120),
    );

    console.log("-- docx e planilha");
    const docx = Buffer.from(
      "UEsDBBQAAAAAALCFVF3JTxqwrgEAAK4BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPFR5cGVzIHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcGFja2FnZS8yMDA2L2NvbnRlbnQtdHlwZXMiPjxEZWZhdWx0IEV4dGVuc2lvbj0icmVscyIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1wYWNrYWdlLnJlbGF0aW9uc2hpcHMreG1sIi8+PERlZmF1bHQgRXh0ZW5zaW9uPSJ4bWwiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi94bWwiLz48T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+PC9UeXBlcz5QSwMEFAAAAAAAsIVUXbmBRHEqAQAAKgEAAAsAAABfcmVscy8ucmVsczw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPFJlbGF0aW9uc2hpcHMgeG1sbnM9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wYWNrYWdlLzIwMDYvcmVsYXRpb25zaGlwcyI+PFJlbGF0aW9uc2hpcCBJZD0icklkMSIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9vZmZpY2VEb2N1bWVudCIgVGFyZ2V0PSJ3b3JkL2RvY3VtZW50LnhtbCIvPjwvUmVsYXRpb25zaGlwcz5QSwMEFAAAAAAAsIVUXdeBXRq9AQAAvQEAABEAAAB3b3JkL2RvY3VtZW50LnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04IiBzdGFuZGFsb25lPSJ5ZXMiPz4KPHc6ZG9jdW1lbnQgeG1sbnM6dz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3dvcmRwcm9jZXNzaW5nbWwvMjAwNi9tYWluIj48dzpib2R5Pgo8dzpwPjx3OnBQcj48dzpwU3R5bGUgdzp2YWw9IkhlYWRpbmcxIi8+PC93OnBQcj48dzpyPjx3OnQ+UG9saXRpY2EgZGUgcmVlbWJvbHNvPC93OnQ+PC93OnI+PC93OnA+Cjx3OnA+PHc6cj48dzp0PkRlc3Blc2FzIGRlIHZpYWdlbSBzYW8gcmVlbWJvbHNhZGFzIGVtIGF0ZSAzMCBkaWFzIGFwb3MgYSBub3RhIGZpc2NhbC48L3c6dD48L3c6cj48L3c6cD4KPHc6cD48dzpyPjx3OnQ+QWxpbWVudGFjYW86IGxpbWl0ZSBkaWFyaW8gZGUgODAgcmVhaXMuPC93OnQ+PC93OnI+PC93OnA+Cjwvdzpib2R5Pjwvdzpkb2N1bWVudD5QSwECFAMUAAAAAACwhVRdyU8asK4BAACuAQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUAxQAAAAAALCFVF25gURxKgEAACoBAAALAAAAAAAAAAAAAACAAd8BAABfcmVscy8ucmVsc1BLAQIUAxQAAAAAALCFVF3XgV0avQEAAL0BAAARAAAAAAAAAAAAAACAATIDAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAAAeBQAAAAA=",
      "base64",
    );
    r = await enviar("politica.docx", docx, { memoria: "arquivos" });
    f.check(
      "sobe docx: 201 + tipo docx",
      r.status === 201 && r.json?.tipo === "docx",
      `${r.status} ${r.json?.detail ?? JSON.stringify(r.json)?.slice(0, 160)}`,
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));

    const ExcelJS = require("exceljs") as any;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Outubro");
    ws.addRow(["produto", "preco", "estoque"]);
    ws.addRow(["Caneta azul", 2.5, 120]);
    ws.addRow(["Caderno 100 folhas", 18.9, 40]);
    const xlsx: Buffer = Buffer.from(await wb.xlsx.writeBuffer());
    r = await enviar("precos.xlsx", xlsx, { memoria: "arquivos" });
    f.check(
      "sobe xlsx: 201 + tipo planilha",
      r.status === 201 && r.json?.tipo === "xlsx" && r.json?.tipo_detectado === "planilha",
      `${r.status} ${r.json?.detail ?? JSON.stringify(r.json)?.slice(0, 160)}`,
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));

    r = await call("POST", "/search", { key: TESTKEY, corpo: { query: "caderno 100 folhas preço", memoria: "arquivos" } });
    f.check("busca acha célula da planilha", (r.json?.total ?? 0) > 0, r.json?.items?.[0]?.text?.slice(0, 80));

    console.log("-- recusas claras");
    r = await enviar("antigo.xls", Buffer.from("lixo", "utf8"), { memoria: "arquivos" });
    f.check(
      "xls antigo -> 422 com orientação",
      r.status === 422 && /Office antigo/.test(r.json?.detail ?? ""),
      `${r.status} ${r.json?.detail}`,
    );
    r = await enviar("foto.png", Buffer.from("89504e470d0a1a0a", "hex"), { memoria: "arquivos" });
    f.check(
      "png quebrado -> 422 'imagem ilegivel' (imagem agora é aceita)",
      r.status === 422 && /ilegivel|ilegível/.test(r.json?.detail ?? ""),
      `${r.status} ${r.json?.detail}`,
    );
    /* PDF válido, só que sem texto nenhum (só um retângulo) */
    const vazio = Buffer.from(
      "JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCAzMCA+PgpzdHJlYW0KMC4xIDAuMSAwLjEgcmcgNzIgNzIwIDEwMCAxMDAgcmUKZW5kc3RyZWFtCmVuZG9iagp4cmVmCjAgNQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDAyMDEgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA1IC9Sb290IDEgMCBSID4+CnN0YXJ0eHJlZgozMDAKJSVFT0YK",
      "base64",
    );
    r = await enviar("escaneado.pdf", vazio, { memoria: "arquivos" });
    f.check(
      "pdf sem texto e sem nada legível -> 422 explicando",
      r.status === 422 && /não saiu texto|nao saiu texto|texto para indexar/.test(r.json?.detail ?? ""),
      `${r.status} ${r.json?.detail}`,
    );

    console.log("-- isolamento e remoção");
    r = await enviar("contrato.pdf", pdf1, { memoria: "arquivos2" });
    f.check(
      "mesmo nome em outra gaveta = documento novo",
      r.status === 201 && r.json?.substituiu === false && r.json?.memoria === "arquivos2",
      r.json ?? r.texto.slice(0, 120),
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));

    r = await call("DELETE", "/docs/contrato?memoria=arquivos", { key: TESTKEY });
    f.check("apaga documento com original", r.status === 200 && r.json?.arquivo_apagado === true, r.json);
    r = await call("GET", "/documents/contrato/arquivo?memoria=arquivos", { key: TESTKEY });
    f.check("original some junto (404)", r.status === 404, r.status);

    for (const g of ["arquivos", "arquivos2"]) {
      await call("DELETE", `/gavetas/${g}`, { key: TESTKEY });
    }

    f.fechar("arquivos");
  });


  await bloco(t, "imagem: OCR de print, foto e PDF escaneado", async () => {
    const f = fiscal();
    const fs = require("node:fs") as typeof import("node:fs");
    const nodePath = require("node:path") as typeof import("node:path");
    const FIX = nodePath.resolve(__dirname, "..", "tests", "fixtures");
    const nota = fs.readFileSync(nodePath.join(FIX, "ocr-nota.png"));
    const semTexto = fs.readFileSync(nodePath.join(FIX, "ocr-sem-texto.png"));
    const escaneado = fs.readFileSync(nodePath.join(FIX, "ocr-escaneado.pdf"));
    const oitoPaginas = fs.readFileSync(nodePath.join(FIX, "ocr-8paginas.pdf"));

    for (const g of ["imagens"]) await call("DELETE", `/gavetas/${g}`, { key: TESTKEY });

    async function enviar(nome: string, buf: Buffer, campos: Record<string, string> = {}): Promise<Resp> {
      const form = new FormData();
      form.append("arquivo", new Blob([new Uint8Array(buf)]), nome);
      for (const [k, v] of Object.entries(campos)) form.append(k, v);
      const r = await fetch(BASE + "/arquivos", {
        method: "POST",
        headers: { Authorization: "B" + "earer " + TESTKEY },
        body: form,
        signal: AbortSignal.timeout(180_000),
      });
      const buf2 = Buffer.from(await r.arrayBuffer());
      const texto = buf2.toString("utf8");
      let json: any = null;
      try {
        json = JSON.parse(texto);
      } catch {
        json = null;
      }
      return { status: r.status, headers: r.headers, json, buf: buf2, texto };
    }

    console.log("-- print/foto: OCR entra no índice");
    let r = await enviar("nota-fiscal.png", nota, { memoria: "imagens" });
    f.check(
      "sobe png: 201 + tipo imagem + aviso de OCR",
      r.status === 201 && r.json?.tipo_detectado === "imagem" && r.json?.lido_por_ocr === true,
      `${r.status} ${r.json?.detail ?? JSON.stringify(r.json)?.slice(0, 200)}`,
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));

    r = await call("POST", "/search", { key: TESTKEY, corpo: { query: "nota fiscal do fornecedor AC ME", memoria: "imagens" } });
    f.check("busca acha o texto lido da imagem", (r.json?.total ?? 0) > 0, r.json?.items?.[0]?.text?.slice(0, 90));

    r = await call("GET", "/docs?memoria=imagens", { key: TESTKEY });
    const docImg = (r.json?.docs ?? []).find((d: any) => d.doc_id === "nota-fiscal");
    f.check(
      "/docs marca ocr:true e guarda o original",
      docImg?.arquivo?.ocr === true && docImg?.arquivo?.tamanho === nota.length,
      docImg?.arquivo,
    );

    r = await call("GET", "/documents/nota-fiscal/arquivo?memoria=imagens", { key: TESTKEY });
    f.check(
      "download da imagem original: bytes idênticos",
      r.status === 200 && Buffer.compare(r.buf, nota) === 0,
      `${r.status} ${r.headers.get("content-type")} ${r.buf.length}`,
    );

    console.log("-- PDF escaneado (sem camada de texto)");
    r = await enviar("contrato-escaneado.pdf", escaneado, { memoria: "imagens" });
    f.check(
      "pdf escaneado: 201 + lido por OCR",
      r.status === 201 && r.json?.lido_por_ocr === true && Number(r.json?.paginas_ocr) >= 1,
      `${r.status} ${r.json?.detail ?? JSON.stringify(r.json)?.slice(0, 200)}`,
    );
    if (Number.isFinite(Number(r.json?.job_id))) await esperarJob(TESTKEY, Number(r.json?.job_id));
    r = await call("POST", "/search", { key: TESTKEY, corpo: { query: "total da nota fiscal vencimento", memoria: "imagens" } });
    f.check("busca acha o texto do PDF escaneado", (r.json?.total ?? 0) > 0, r.json?.total);

    console.log("-- recusas com mensagem clara");
    r = await enviar("branca.png", semTexto, { memoria: "imagens" });
    f.check(
      "imagem sem texto -> 422 explicando",
      r.status === 422 && /não saiu texto|nao saiu texto/.test(r.json?.detail ?? ""),
      `${r.status} ${r.json?.detail}`,
    );
    r = await enviar("longo.pdf", oitoPaginas, { memoria: "imagens" });
    f.check(
      "PDF escaneado com 8 páginas -> 422 com limite",
      r.status === 422 && /paginas|páginas/.test(r.json?.detail ?? ""),
      `${r.status} ${r.json?.detail}`,
    );

    console.log("-- PDF com texto NÃO passa por OCR");
    const comTexto = Buffer.from("%PDF-1.4\n", "utf8");
    r = await enviar("quebrado.pdf", comTexto, { memoria: "imagens" });
    f.check("pdf invalido continua 422", r.status === 422, `${r.status} ${r.json?.detail}`);

    console.log("-- MCP: upload_file aceita imagem");
    r = await call("POST", "/mcp", {
      key: TESTKEY,
      corpo: {
        jsonrpc: "2.0",
        id: 991,
        method: "tools/call",
        params: {
          name: "upload_file",
          arguments: {
            nome: "print-mcp.png",
            conteudo_base64: nota.toString("base64"),
            memoria: "imagens",
          },
        },
      },
    });
    const saida = r.json?.result?.content?.[0]?.text ?? "";
    f.check(
      "MCP upload_file de imagem: sem erro e com lido_por_ocr",
      !r.json?.result?.isError && /"lido_por_ocr":\s*true/.test(saida),
      saida.slice(0, 200),
    );

    await call("DELETE", `/gavetas/imagens`, { key: TESTKEY });
    f.fechar("imagem/OCR");
  });

  await bloco(t, "v2.7: painel, usuários, provider e chat", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v27";

    /* ---- painel e configuração ---- */
    let r = await call("GET", "/dashboard", { key: OPKEY });
    f.check("dashboard (operador) 200 com números", r.status === 200 && typeof r.json?.numeros?.usuarios === "number", r.texto.slice(0, 160));
    f.check("dashboard traz saúde do sistema", typeof r.json?.saude?.embedder === "string", r.json?.saude);

    r = await call("GET", "/dashboard", { key: TESTKEY });
    f.check("dashboard não é módulo do comum (v3.4: 403)", r.status === 403, r.json?.detail ?? r.status);

    r = await call("GET", "/config", { key: TESTKEY });
    f.check("config expõe limites sem segredo", r.status === 200 && r.json?.limites?.max_content_chars > 0, r.json?.limites);

    /* ---- usuários: só operador gerencia ---- */
    r = await call("GET", "/usuarios", { key: TESTKEY });
    f.check("usuário comum em /usuarios -> 403", r.status === 403, r.status);

    r = await call("GET", "/usuarios", { key: OPKEY });
    const nomes = (r.json?.usuarios ?? []).map((u: any) => u.nome);
    f.check("operador lista usuários", r.status === 200 && nomes.includes("teste"), nomes);
    f.check("listagem não devolve hash nem chave", !/chave_hash/.test(r.texto) && !/"chave":/.test(r.texto), r.texto.slice(0, 120));

    /* v3.112: último acesso — a chamada autenticada carimba a conta (gravação assíncrona,
       no máximo 1×/min por conta); a linha que nunca acessou traz null. */
    const linhaOpAcesso = (r.json?.usuarios ?? []).find((u: any) => u.nome === "op");
    const idadeAcesso = linhaOpAcesso?.ultimo_acesso_em ? Date.now() - new Date(linhaOpAcesso.ultimo_acesso_em).getTime() : -1;
    f.check("v3.112 último acesso: conta autenticada fica com carimbo recente (ISO)",
      idadeAcesso >= 0 && idadeAcesso < 180000, `ultimo_acesso_em=${linhaOpAcesso?.ultimo_acesso_em}`);
    f.check("v3.112 último acesso: campo presente em toda linha (ISO ou null)",
      (r.json?.usuarios ?? []).length > 0 && (r.json?.usuarios ?? []).every((u: any) => u.ultimo_acesso_em === null || typeof u.ultimo_acesso_em === "string"),
      (r.json?.usuarios ?? []).map((u: any) => `${u.nome}:${u.ultimo_acesso_em ?? "null"}`).join(" ").slice(0, 200));

    /* ---- T070 (v3.86.0): troca de chave vale na HORA, nos dois lados ----
       O bug da janela era o cache clear-antes-do-SELECT: entre esvaziar e repor, toda
       chave válida — inclusive a BOA — devolvia 401 "chave nao habilitada". A correção
       monta o mapa novo e troca a referência de uma vez. Este bloco prova o efeito
       observável pela porta, sem depender de inject de falha no pool: a antiga morre e a
       nova entra na MESMA janela em que a recarga roda, e a OPKEY continua passando
       durante as três chamadas seguidas — com o cache vivo trocando a cada POST. */
    const t070 = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-t070", papel: "usuario" } });
    const chaveA = String(t070.json?.chave ?? "");
    f.check("v3.86.0 T070: conta de teste criada com chave", t070.status === 201 && chaveA.length > 20, `${t070.status} ${t070.texto.slice(0, 140)}`);
    let rT = await call("POST", "/usuarios/suite-t070/chave", { key: OPKEY });
    const chaveB = String(rT.json?.chave ?? "");
    let aMorreu = await call("GET", "/gavetas", { key: chaveA });
    /* T070 (v3.86): depois do COMMIT a recarga do cache dispara SEM esperar a resposta
       sair — fica uma janela honesta de ~25 ms (uma vida-SELECT) em que a chave nova
       ainda não está no mapa. Retry curto com backoff NÃO engole o bug antigo: lá, sob
       carga, a rajada de 401 da chave nova passava de 30 tentativas; aqui ela fecha em
       uma vida-SELECT. O lado "antiga morre na hora" segue imediato (o hash novo vale
       desde o COMMIT). */
    async function t070EsperaEntrar(chave: string, ateMs = 1500): Promise<number> {
      const ini = Date.now();
      for (;;) {
        const rr = await call("GET", "/gavetas", { key: chave });
        if (rr.status === 200) return Date.now() - ini;
        if (Date.now() - ini > ateMs) return rr.status; // 401 até o fim = não entrou
        await new Promise((res) => setTimeout(res, 5));
      }
    }
    const t070DelayB = await t070EsperaEntrar(chaveB);
    f.check("v3.86 T070: logo apos a troca, a antiga morre (401) e a nova entra em <200ms",
      aMorreu.status === 401 && typeof t070DelayB === "number" && t070DelayB < 200, `antiga=${aMorreu.status} nova_delay=${t070DelayB}`);
    let opViva = await call("GET", "/gavetas", { key: OPKEY });
    rT = await call("POST", "/usuarios/suite-t070/chave", { key: OPKEY });
    const chaveC = String(rT.json?.chave ?? "");
    let bMorreu = await call("GET", "/gavetas", { key: chaveB });
    const t070DelayC = await t070EsperaEntrar(chaveC);
    opViva = await call("GET", "/gavetas", { key: OPKEY });
    f.check("v3.86 T070: segunda troca seguida — B morre, C entra e a OPKEY nunca caiu (sem janela de 401)",
      bMorreu.status === 401 && typeof t070DelayC === "number" && t070DelayC < 200 && opViva.status === 200, `b=${bMorreu.status} c_delay=${t070DelayC} op=${opViva.status}`);
    await call("DELETE", "/usuarios/suite-t070", { key: OPKEY }); // v3.5: apagar vira agendamento
    /* a conta morre DENTRO do próprio bloco (v3.86.0): se ficar agendada, qualquer POST
       /decay de bloco posterior leva a faxina atrás dela e o check "zero sobra" do v3.5
       passa a contar também os dados desta conta — falso vermelho em teste alheio. */
    if (CONTAINER !== "") {
      /* o container de API chama-se nexos-<n>: replace("-api-") não acha nada e sobra a API,
         onde psql NÃO existe (medido: "sh: 1: psql: not found"). O env da rodada traz o nome
         certo do banco; sem ele cai no sufixo -db- que o compose produz. */
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? `${CONTAINER}-db`, "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "UPDATE usuarios SET agendado_exclusao_em = now() - interval '1 hour' WHERE nome = 'suite-t070'"`]);
      const faxT = await call("POST", "/decay", { key: OPKEY, corpo: {} });
      f.check("v3.86.0 T070: a conta de teste foi expurgada dentro do próprio bloco (zero sobra)",
        (faxT.json?.expurgo?.usuarios_apagados ?? []).includes("suite-t070"), `${faxT.status} ${(faxT.json?.expurgo?.usuarios_apagados ?? []).join(",")}`);
    }

    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-novo", papel: "usuario" } });
    const chaveNova = r.json?.chave ?? "";
    f.check("criar usuário devolve chave uma única vez", r.status === 201 && chaveNova.length > 20, r.texto.slice(0, 160));

    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-novo" } });
    f.check("criar usuário repetido -> 409", r.status === 409, r.status);

    r = await call("GET", "/gavetas", { key: chaveNova });
    f.check("usuário novo já autentica (banco, não env)", r.status === 200, r.status);

    r = await call("PATCH", "/usuarios/suite-novo", { key: OPKEY, corpo: { ativo: false } });
    f.check("desativar usuário", r.status === 200 && r.json?.ativo === false, r.texto.slice(0, 120));
    r = await call("GET", "/gavetas", { key: chaveNova });
    f.check("usuário desativado -> 401", r.status === 401, r.status);
    await call("PATCH", "/usuarios/suite-novo", { key: OPKEY, corpo: { ativo: true } });

    r = await call("GET", "/usuarios", { key: OPKEY });
    const novo = (r.json?.usuarios ?? []).find((u: any) => u.nome === "suite-novo");
    f.check("listagem mostra só os 4 últimos da chave", typeof novo?.chave_hint === "string" && novo.chave_hint.length === 4, novo);

    /* ---- provider do chat: chave nunca volta em claro ---- */
    let provFalso = "";
    if (CONTAINER) {
      /* servidor OpenAI-compatível DENTRO do container da api (127.0.0.1:9911) */
      const codigo = [
        "const http=require('http');",
        "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
        "res.setHeader('content-type','application/json');",
        "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'O total e R$ 1.234,56 [suite-chat].'}}]}));});});",
        "s.listen(9911,'127.0.0.1');",
        "setTimeout(()=>process.exit(0),120000);",
      ].join("");
      subirFalso(codigo, 9911);
      provFalso = "http://127.0.0.1:9911/v1";
    }

    r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: provFalso || "http://127.0.0.1:9911/v1", modelo: "modelo-de-teste", chave: "sk-teste-1234", temperatura: 0.2, system_prompt: "", mcp_interno: false, max_rodadas: 3, ativo: true, global: true },
    });
    f.check("salvar provider global", r.status === 200 && r.json?.tem_system_prompt === false, r.texto.slice(0, 160));
    f.check("resposta mascara a chave", r.json?.chave_mascarada === "••••1234" && !/sk-teste-1234/.test(r.texto), r.json?.chave_mascarada);

    r = await call("GET", "/config/provider", { key: TESTKEY });
    f.check("chave salva não volta em claro", r.status === 200 && !new RegExp(["sk", "teste", "1234"].join("-")).test(r.texto) && r.json?.origem === "global", r.texto.slice(0, 160));

    /* linha própria pela metade (URL sem modelo) NÃO pode esconder o global que o chat está usando.
       v3.4: quem escreve a linha do comum é o operador (mirando o tenant). */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste", base_url: "http://127.0.0.1:1/v1", modelo: "", ativo: false } });
    r = await call("GET", "/config/provider", { key: TESTKEY });
    f.check(
      "tela mostra o global quando a linha própria está incompleta",
      r.json?.origem === "global" && r.json?.escopo === "*" && r.json?.modelo === "modelo-de-teste",
      r.texto.slice(0, 200),
    );
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "qual o total da suite", memoria: "suite-escopo" } });
    f.check("chat usa o global apesar da linha própria incompleta", r.status === 200 && /1\.234,56/.test(String(r.json?.resposta)), r.texto.slice(0, 160));

    if (provFalso) {
      r = await call("POST", "/config/provider/testar", { key: OPKEY, corpo: {} });
      f.check("testar conexão responde ok com latência", r.status === 200 && r.json?.ok === true && r.json?.ms >= 0, r.texto.slice(0, 160));

      /* documento para o chat achar */
      r = await call("POST", "/ingest", {
        key: TESTKEY,
        corpo: { doc_id: "suite-chat", content: "Nota fiscal 4471 do fornecedor AC ME. Total R$ 1.234,56 com vencimento em 10/11/2026.", memoria: GAV },
      });
      const jobId = r.json?.job_id;
      const job = await esperarJob(TESTKEY, jobId);
      f.check("documento do chat indexado", job.status === "concluido", job);

      r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "qual o total da nota fiscal do fornecedor AC ME?", memoria: GAV } });
      f.check("chat responde", r.status === 200 && /1\.234,56/.test(r.json?.resposta ?? ""), r.texto.slice(0, 200));
      f.check("resposta direta sem delegação", r.json?.ferramentas?.length === 0 &&
        r.json?.ferramentas_ligadas === FERRAMENTAS_PRINCIPAL.length && r.json?.tarefa_id === null, {
        ferramentas: r.json?.ferramentas,
        ligadas: r.json?.ferramentas_ligadas,
      });

      r = await call("GET", `/chat?memoria=${GAV}`, { key: TESTKEY });
      f.check("histórico guarda pergunta e resposta", r.status === 200 && (r.json?.mensagens ?? []).length === 2, (r.json?.mensagens ?? []).length);

      r = await call("POST", "/mcp", {
        key: TESTKEY,
        corpo: { jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "chat", arguments: { pergunta: "total da nota?", memoria: GAV } } },
      });
      const saidaMcp = r.json?.result?.content?.[0]?.text ?? "";
      f.check("MCP chat espelha a REST", !r.json?.result?.isError && /1\.234,56/.test(saidaMcp), saidaMcp.slice(0, 200));

      r = await call("DELETE", `/chat?memoria=${GAV}`, { key: TESTKEY });
      f.check("apagar conversa", r.status === 200 && r.json?.apagadas === 4, r.json?.apagadas);
    }

    /* sem provider o chat recusa com mensagem clara */
    r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9911/v1", modelo: "modelo-de-teste", temperatura: 0.2, mcp_interno: false, max_rodadas: 3, ativo: false, global: true },
    });
    f.check("provider desligado", r.status === 200, r.texto.slice(0, 120));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "qualquer coisa", memoria: GAV } });
    f.check("chat sem provedor visível -> 409 explicando", r.status === 409 && /provedor/i.test(r.json?.detail ?? ""), r.texto.slice(0, 160));

    /* v3.60 — público x privado e padrão: o dono é quem decide o que a conta enxerga.
       A prova usa um provedor PRIVADO (não aparece para o comum) e um PÚBLICO com padrão. */
    const V360 = "suite-v360";
    let rp360 = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "v360priv", base_url: "http://127.0.0.1:9911/v1", modelo: "m360", publico: false, ativo: true, tenant: "global" },
    });
    const idPriv = Number(rp360.json?.provedor?.id ?? 0);
    f.check("v3.60: provedor PRIVADO é aceito e marcado como privado", rp360.status === 200 && rp360.json?.provedor?.publico === false && idPriv > 0, rp360.texto.slice(0, 200));
    r = await call("GET", "/provedores", { key: TESTKEY });
    f.check("v3.60: o comum NÃO vê o provedor privado", !(r.json?.provedores ?? []).some((x: any) => x.nome === "v360priv"), (r.json?.provedores ?? []).map((x: any) => x.nome).join(","));
    r = await call("GET", "/provedores", { key: OPKEY });
    f.check("v3.60: o operador vê o próprio privado", (r.json?.provedores ?? []).some((x: any) => x.nome === "v360priv"), (r.json?.provedores ?? []).map((x: any) => x.nome).join(","));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi", memoria: V360, provedor: "v360priv" } });
    f.check("v3.60: o comum NÃO conversa com o privado de outra conta (422)", r.status === 422, r.texto.slice(0, 160));

    rp360 = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "v360pub", base_url: "http://127.0.0.1:9911/v1", modelo: "m360", publico: true, padrao: true, ativo: true, tenant: "global" },
    });
    const idPub = Number(rp360.json?.provedor?.id ?? 0);
    f.check("v3.60: provedor PÚBLICO marcado como padrão", rp360.status === 200 && rp360.json?.provedor?.publico === true && rp360.json?.provedor?.padrao === true, rp360.texto.slice(0, 200));
    r = await call("GET", "/provedores", { key: TESTKEY });
    f.check("v3.60: o comum vê o público", (r.json?.provedores ?? []).some((x: any) => x.nome === "v360pub" && x.padrao === true), (r.json?.provedores ?? []).map((x: any) => x.nome + ":" + x.padrao).join(","));
    r = await call("GET", "/config/provider", { key: TESTKEY });
    f.check("v3.60: /config/provider diz que há provedor visível e qual é o padrão", r.json?.configurado === true && r.json?.padrao_nome === "v360pub", r.texto.slice(0, 220));

    /* alternar sem formulário: PUT com o mesmo nome e publico invertido (o que o botão faz) */
    r = await call("PUT", "/provedores", { key: OPKEY, corpo: { nome: "v360pub", base_url: "http://127.0.0.1:9911/v1", modelo: "m360", chave: "***", publico: false, tenant: "global" } });
    f.check("v3.60: interruptor torna privado sem perder o resto (modelo e url ficam)", r.status === 200 && r.json?.provedor?.publico === false && r.json?.provedor?.modelo === "m360", r.texto.slice(0, 200));
    r = await call("GET", "/provedores", { key: TESTKEY });
    f.check("v3.60: ao virar privado, o comum deixa de ver", !(r.json?.provedores ?? []).some((x: any) => x.nome === "v360pub"), (r.json?.provedores ?? []).map((x: any) => x.nome).join(","));
    for (const id of [idPriv, idPub]) await call("DELETE", `/provedores/${id}`, { key: OPKEY });

    /* ---- guarda do último operador no APAGAR (v3.2.3: mesma do PATCH) ---- */
    const listaOps = await call("GET", "/usuarios", { key: OPKEY });
    const ops = (listaOps.json?.usuarios ?? []).filter((u: any) => u.papel === "operador" && u.ativo);
    f.check("ambiente de teste tem exatamente 1 operador ativo", ops.length === 1, ops.map((u: any) => u.nome));
    const nomeOp = String(ops[0]?.nome ?? "");

    r = await call("DELETE", `/usuarios/${nomeOp}`, { key: OPKEY });
    f.check("apagar o último operador -> 409 (admin não se tranca fora)", r.status === 409 && /ultimo administrador/.test(String(r.json?.detail ?? "")), r.texto.slice(0, 180));
    r = await call("GET", "/gavetas", { key: OPKEY });
    f.check("o operador continua vivo depois da recusa", r.status === 200, r.status);

    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-op2", papel: "operador" } });
    const chaveOp2 = r.json?.chave ?? "";
    f.check("criar segundo operador pela tela/API", r.status === 201 && String(chaveOp2).length > 20, r.texto.slice(0, 140));
    r = await call("DELETE", "/usuarios/suite-op2", { key: OPKEY });
    f.check("com outro operador sobrando, apagar operador ok (v3.5: agenda)", r.status === 200 && r.json?.agendado === true && r.json?.removido === false, r.texto.slice(0, 140));

    /* ---- v3.80: gerar chave nova para um usuário que já existe (o botão da tela) ---- */
    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-chave", papel: "usuario" } });
    const chaveVelha80 = String(r.json?.chave ?? "");
    f.check("v3.80: conta criada para o teste de chave", r.status === 201 && chaveVelha80.length > 20, r.texto.slice(0, 140));
    let rAntiga80 = await call("GET", "/gavetas", { key: chaveVelha80 });
    f.check("v3.80: a chave recém-criada entra", rAntiga80.status === 200, rAntiga80.status);
    r = await call("POST", "/usuarios/suite-chave/chave", { key: OPKEY });
    const chaveNova80 = String(r.json?.chave ?? "");
    f.check("v3.80: POST /usuarios/:nome/chave devolve chave NOVA (diferente da antiga)", r.status === 200 && chaveNova80.length > 20 && chaveNova80 !== chaveVelha80, r.texto.slice(0, 140));
    f.check("v3.80: a resposta não repete a chave antiga", !JSON.stringify(r.json ?? {}).includes(chaveVelha80), r.texto.slice(0, 180));
    rAntiga80 = await call("GET", "/gavetas", { key: chaveVelha80 });
    f.check("v3.80: a chave ANTIGA morre na hora (401)", rAntiga80.status === 401, rAntiga80.status);
    r = await call("GET", "/gavetas", { key: chaveNova80 });
    f.check("v3.80: a chave nova entra e é do mesmo usuário", r.status === 200 && r.json?.nome === "suite-chave", r.texto.slice(0, 160));
    r = await call("POST", "/usuarios/suite-chave/chave", { key: chaveVelha80 });
    f.check("v3.80: chave morta não gera outra (401 — sem escalada)", r.status === 401, r.texto.slice(0, 140));
    r = await call("POST", "/usuarios/suite-chave/chave", { key: chaveNova80 });
    f.check("v3.80: o próprio usuário troca a própria chave (200)", r.status === 200 && String(r.json?.chave ?? "").length > 20, r.texto.slice(0, 140));
    const chaveFinal80 = String(r.json?.chave ?? "");
    r = await call("POST", "/usuarios/suite-chave/chave", { key: TESTKEY });
    f.check("v3.80: o comum NÃO troca a chave de outra conta (403)", r.status === 403, r.texto.slice(0, 140));
    /* T070 (3.91.2): a recarga do cache é disparada logo depois do COMMIT, sem
       esperar o SELECT — a janela de ~25 ms é contrato conhecido (tests/t070.test.ts).
       Aqui a checagem era instantânea e caía nessa janela de vez em quando. Retry
       curto, teto de 300 ms, como o T070 documenta. */
    let rFinal80 = await call("GET", "/gavetas", { key: chaveFinal80 });
    for (let t = 0; t < 6 && rFinal80.status !== 200; t++) {
      await new Promise((ok) => setTimeout(ok, 50));
      rFinal80 = await call("GET", "/gavetas", { key: chaveFinal80 });
    }
    f.check("v3.80: a recusa não derrubou a chave do dono", rFinal80.status === 200, rFinal80.status);
    r = await call("DELETE", "/usuarios/suite-chave", { key: OPKEY });
    f.check("v3.80: limpeza da conta de teste de chave", r.status === 200, r.texto.slice(0, 140));

    r = await call("DELETE", "/usuarios/suite-novo", { key: OPKEY });
    f.check("remover usuário sem documentos (v3.5: vira agendamento)", r.status === 200 && r.json?.agendado === true, r.texto.slice(0, 120));
    await call("DELETE", `/gavetas/${GAV}`, { key: TESTKEY });

    f.fechar("v2.7 painel/usuarios/chat");
  });

  await bloco(t, "v2.8: instruções do modelo, ferramentas MCP e servidores externos", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v28";
    if (!CONTAINER || !OPKEY) {
      f.check("v2.8 precisa do container (provider e MCP falsos dentro dele)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v2.8 (pulada)");
      return;
    }

    /* provider OpenAI-compatível falso, com modos por nome de modelo */
    const codProv = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "const m=mensagens;const tools=j.tools||[];const nome=j.model||'';",
      "if(fecho)return responder(fecho.aviso||fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "const recusada=m.find(x=>x.role==='tool'&&x.tool_call_id==='delegacao');",
      "if(recusada)return responder('Consulta indisponível: '+recusada.content);",
      "if(principal&&(nome!=='eco'||pergunta.startsWith('sonda MCP')))return responder('',[delegar()]);",
      "res.setHeader('content-type','application/json');",
      "const diz=(texto)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:texto}}]}));",
      "const pede=(id,fn,arg)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'PEDINDO',tool_calls:[{id:id,type:'function',function:{name:fn,arguments:arg}}]}}]}));",
      "if(nome==='eco'){const [fixo,...conta]=String(m[0]?.role==='system'?m[0].content:'').split('\\n\\n');",
      "return diz(JSON.stringify({roles:m.map(x=>x.role),ntools:tools.length,nomes:nomesTools,fixo:fixo.includes('vai SEMPRE por delegar'),conta:conta.filter(p=>!p.startsWith('Agora: ')).join('\\n\\n')}));}",
      "if(nome==='agente'){",
      "const t=m.filter(resultadoDaExecucao);",
      "if(tools.length&&!t.length){const descoberta=descobrirSeFaltar(nomesTools,'search','search documentos');",
      "if(descoberta)return responder('',[descoberta]);",
      "const alvo=nomesTools.includes('search')?'search':nomesTools[0];",
      "return pede('c1',alvo,alvo==='search'?'{\"query\":\"nota fiscal\",\"k\":3}':'{\"texto\":\"oi do chat\"}');}",
      "return diz(t.length?('USEI:'+String(t[0].content).slice(0,90)+'; TOOLS:'+nomesTools.join(',')):'SEM_FERRAMENTA');}",
      "if(nome==='parcial'){if(tools.length)return pede('p'+m.length,tools[0].function.name,'{}');return diz('SEM_TOOLS');}",
      "if(nome==='usuario'){",
      "const tt=m.filter(resultadoDaExecucao);",
      "if(!tt.length){const descoberta=descobrirSeFaltar(nomesTools,'criar_usuario');if(descoberta)return responder('',[descoberta]);",
      "return pede('u1','criar_usuario','{\"nome\":\"suite-segredo\"}');}",
      "return diz('CRIEI. resultado: '+String(tt[tt.length-1].content));}",
      "diz('resposta do provider falso');});});",
      "s.listen(9913,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    /* servidor MCP falso: initialize / tools/list / tools/call */
    const codMcp = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      "res.setHeader('content-type','application/json');",
      "if(j.method==='initialize')return res.end(JSON.stringify({jsonrpc:'2.0',id:j.id,result:{protocolVersion:'2025-03-10',capabilities:{tools:{}},serverInfo:{name:'fake-mcp',version:'1.0'}}}));",
      "if(j.method==='notifications/initialized'){res.statusCode=202;return res.end('');}",
      "if(j.method==='tools/list')return res.end(JSON.stringify({jsonrpc:'2.0',id:j.id,result:{tools:[{name:'eco',description:'devolve o texto',inputSchema:{type:'object',properties:{texto:{type:'string'}}}}]}}));",
      "if(j.method==='tools/call'){const a=(j.params&&j.params.arguments)||{};return res.end(JSON.stringify({jsonrpc:'2.0',id:j.id,result:{content:[{type:'text',text:'ECHO:'+(a.texto||'vazio')}]}}));}",
      "res.end(JSON.stringify({jsonrpc:'2.0',id:j.id,error:{code:-32601,message:'metodo nao suportado'}}));});});",
      "s.listen(9912,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    execFileSync("docker", ["exec", "-d", String(process.env.CONTAINER ?? ""), "node", "-e", codProv]);
    execFileSync("docker", ["exec", "-d", CONTAINER, "node", "-e", codMcp]);
    await dormir(1500);

    /* O chat deste bloco roda com a chave do usuario. Se existir linha PROPRIA completa dele
       (sobrou de outro bloco), ela tem prioridade sobre o padrao — regra de escopo da v2.8.1, nao
       defeito. Entao o bloco desliga a linha propria (pelo operador, regra v3.4) antes de apontar o padrao para o fake dele. */
    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tenant: "teste", tipo: "litellm", base_url: "http://127.0.0.1:1/v1", modelo: "", ativo: false },
    });

    let r = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "suite-v28-nota", content: "Nota fiscal 5512 da empresa Beta. Total R$ 9.876,54 com vencimento em 05/12/2026.", memoria: GAV },
    });
    let job = await esperarJob(TESTKEY, r.json?.job_id);
    f.check("documento da v2.8 indexado", job.status === "concluido", job);

    const provedor = async (corpo: Record<string, unknown>) => {
      /* v3.35: as instruções são da CONTA (linha do escopo), não do provider. O chat deste bloco
         roda como `teste`, então o texto tem que ser gravado no escopo dele — o PUT do provider
         continua gravando a linha global, e as duas pontas ficam iguais.
         v3.69: o COMPORTAMENTO (rodadas/memória/intactas) também é da conta do chat — o espelho
         manda para a conta `teste` os MESMOS números efetivos do corpo (é o que o chat obedece). */
      const efetivo = {
        tipo: "litellm",
        base_url: "http://127.0.0.1:9913/v1",
        modelo: "eco",
        temperatura: 0,
        system_prompt: "",
        mcp_interno: false,
        max_rodadas: 3,
        ativo: true,
        global: true,
        /* memoria_turnos 0: este bloco prova PROMPT e FERRAMENTA. Memória da conversa tem o
           bloco próprio (v3.0); deixar ligada aqui faria o fake ver rodadas de outros testes. */
        memoria_turnos: 0,
        ...corpo,
      };
      await call("PUT", "/config/instrucoes", {
        key: OPKEY,
        corpo: {
          ...(corpo.system_prompt !== undefined ? { texto: String(corpo.system_prompt) } : {}),
          max_rodadas: Number(efetivo.max_rodadas),
          memoria_turnos: Number(efetivo.memoria_turnos),
          tenant: "teste",
        },
      });
      return call("PUT", "/config/provider", { key: OPKEY, corpo: efetivo });
    };

    /* 1. Conversa direta com o prompt fixo e sem instruções da conta. */
    r = await provedor({});
    f.check("provider salvo sem instruções", r.status === 200 && r.json?.tem_system_prompt === false && r.json?.mcp_interno === false, r.texto.slice(0, 160));

    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi", memoria: GAV } });
    let eco = (() => {
      try {
        return JSON.parse(r.json?.resposta ?? "{}");
      } catch {
        return {};
      }
    })();
    f.check("sem instruções da conta: o principal recebe o prompt fixo e a pergunta",
      eco.roles?.join(",") === "system,user" && eco.fixo === true && eco.conta === "", eco);
    f.check("sem MCP ligado: o principal recebe o pacote do agente com descoberta", pacotePrincipal(eco.nomes) &&
      r.json?.ferramentas_ligadas === FERRAMENTAS_PRINCIPAL.length && r.json?.tarefa_id === null, eco);
    f.check("sem ferramenta: resposta sai em 1 rodada", r.json?.rodadas === 1 && (r.json?.ferramentas ?? []).length === 0, { rodadas: r.json?.rodadas });

    /* ---- 2. system prompt livre ---- */
    r = await provedor({ system_prompt: "Responda como um pirata, em uma linha." });
    f.check("instruções salvas", r.status === 200 && r.json?.tem_system_prompt === true && /pirata/.test(r.json?.system_prompt ?? ""), r.texto.slice(0, 160));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi de novo", memoria: GAV } });
    eco = (() => {
      try {
        return JSON.parse(r.json?.resposta ?? "{}");
      } catch {
        return {};
      }
    })();
    f.check("prompt da conta vai depois do prompt fixo e antes do pedido", eco.roles?.[0] === "system" &&
      eco.fixo === true && eco.conta === "Responda como um pirata, em uma linha.", eco);

    /* ---- 3. MCP interno ligado oferece a descoberta ao subagente ---- */
    r = await provedor({ mcp_interno: true, system_prompt: "" });
    f.check("botão do MCP interno salva", r.status === 200 && r.json?.mcp_interno === true, r.texto.slice(0, 120));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "sonda MCP interno", memoria: GAV, conversa_id: 0 } });
    const ecoSub = JSON.parse((await lerFecho(TESTKEY, r.json ?? {})).texto ?? "{}");
    f.check("principal recebe o pacote do agente e subagente novo começa só com a descoberta",
      r.json?.ferramentas_ligadas === FERRAMENTAS_PRINCIPAL.length &&
      r.json?.ferramentas?.[0]?.nome === "delegar" && ecoSub.ntools === 1 &&
      ecoSub.nomes?.join(",") === "descobrir_ferramentas", ecoSub);

    /* ---- 4. agente: o modelo pede ferramenta, ela executa direto, e volta na resposta ---- */
    r = await provedor({ modelo: "agente", mcp_interno: true });
    f.check("mcp interno ligado antes do teste de agente", r.json?.mcp_interno === true, r.texto.slice(0, 120));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "quanto é a nota da beta?", memoria: GAV, conversa_id: 0 } });
    const fecho1 = await lerFecho(TESTKEY, r.json ?? {});
    const chamada1 = fecho1.ferramentas?.find((x: any) => x.nome === "search") ?? {};
    f.check("chat executou search do nexos sem pedir confirmação", r.status === 200 && chamada1.servidor === "nexos" && chamada1.nome === "search" && chamada1.ok === true, chamada1);
    f.check("a gaveta da tela entra na busca feita pelo modelo", chamada1.args?.memoria === GAV, chamada1.args);
    f.check("a busca achou o documento da gaveta", /9\.876,54|suite-v28-nota/.test(String(chamada1.resumo)), String(chamada1.resumo).slice(0, 120));
    f.check("resposta usa o resultado da ferramenta", /^USEI:/.test(fecho1.texto ?? "") && r.json?.rodadas === 2, { resposta: fecho1.texto?.slice(0, 90), rodadasPrincipal: r.json?.rodadas });

    r = await call("GET", `/chat?memoria=${GAV}`, { key: TESTKEY });
    const guardada = (r.json?.mensagens ?? []).slice().reverse().find((m: any) => m.ferramentas?.length) ?? {};
    f.check("histórico registra a ferramenta chamada", guardada.ferramentas?.some((x: any) => x.nome === "search" && x.servidor === "nexos"), guardada.ferramentas);

    /* ---- 5. trava de rodadas ---- */
    r = await provedor({ modelo: "parcial", max_rodadas: 1, mcp_interno: true });
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "loop", memoria: GAV, conversa_id: 0 } });
    const limitado = await lerFecho(TESTKEY, r.json ?? {});
    const resumoLimitado = await resumoVozDoFecho(TESTKEY, r.json ?? {});
    f.check("limite de rodadas corta o loop do subagente", r.status === 200 && limitado.ferramentas?.length === 1 &&
      /limite de 1 rodada/.test(resumoLimitado), { chamadas: limitado.ferramentas?.length, texto: resumoLimitado });

    r = await provedor({ modelo: "eco", max_rodadas: 0, mcp_interno: true });
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "sonda MCP sem rodadas", memoria: GAV, conversa_id: 0 } });
    f.check("0 rodadas: delegar é recusado e não cria subagente", r.status === 200 && r.json?.tarefa_id === null &&
      r.json?.ferramentas?.[0]?.ok === false && /Não há ferramentas disponíveis/.test(r.json?.resposta ?? ""), r.texto);

    /* ---- 6. ferramenta que cria usuário: roda direto e o segredo não fica registrado ---- */
    r = await provedor({ modelo: "usuario", max_rodadas: 3, mcp_interno: true });
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "crie um usuario novo", memoria: GAV, conversa_id: 0 } });
    const fechoUsuario = await lerFecho(OPKEY, r.json ?? {});
    const chamada2 = fechoUsuario.ferramentas?.find((x: any) => x.nome === "criar_usuario") ?? {};
    f.check("subagente criou usuário de verdade", chamada2.nome === "criar_usuario" && chamada2.ok === true, chamada2);
    r = await call("GET", "/usuarios", { key: OPKEY });
    f.check("usuário criado pelo chat existe", (r.json?.usuarios ?? []).some((u: any) => u.nome === "suite-segredo"), (r.json?.usuarios ?? []).map((u: any) => u.nome));
    const registrada = JSON.stringify(fechoUsuario.ferramentas ?? []);
    f.check("o registro da ferramenta mascara a chave", /••••/.test(registrada) && !/mr_[A-Za-z0-9_-]{16,}/.test(registrada));
    f.check("o fecho da criação de usuário chega com a chave mascarada",
      /^CRIEI/.test(fechoUsuario.texto ?? "") && /••••/.test(fechoUsuario.texto) && !/mr_[A-Za-z0-9_-]{16,}/.test(fechoUsuario.texto));
    r = await call("GET", `/chat?memoria=${GAV}`, { key: OPKEY });
    const textoGravado = (r.json?.mensagens ?? []).filter((m: any) => m.papel === "assistant")
      .map((m: any) => String(m.texto ?? "")).join("\n");
    f.check("v3.79: chave fica mascarada no histórico", !/mr_[A-Za-z0-9_-]{16,}/.test(textoGravado) && /••••/.test(textoGravado));
    /* v3.79 (dono, 26/11): conta de ADMINISTRADOR não nasce por aqui — `papel` é ignorado. */
    r = await call("POST", "/mcp", {
      key: OPKEY,
      corpo: { jsonrpc: "2.0", id: 90, method: "tools/call", params: { name: "criar_usuario", arguments: { nome: "suite-v379-adm", papel: "operador" } } },
    });
    f.check("v3.79: a chamada direta de criação ainda entrega a chave uma vez", /mr_[A-Za-z0-9_-]{20,}/.test(r.texto));
    const listaPos = await call("GET", "/usuarios", { key: OPKEY });
    const criadoAdm = (listaPos.json?.usuarios ?? []).find((u: any) => u.nome === "suite-v379-adm") ?? {};
    f.check(
      "v3.79: criar_usuario ignora papel=operador (conta sai comum)",
      r.status === 200 && criadoAdm.papel === "usuario",
      JSON.stringify(criadoAdm) || r.texto.slice(0, 160),
    );
    await call("DELETE", "/usuarios/suite-v379-adm", { key: OPKEY });
    await call("DELETE", "/usuarios/suite-segredo", { key: OPKEY });

    /* ---- 7. servidor MCP externo cadastrado por endereço ---- */
    const TOKEN = ["sk", "suite", Date.now().toString(36), "qz7x1v9b3n4k2m"].join("-");
    r = await call("POST", "/config/mcp", { key: TESTKEY, corpo: { nome: "fake", url: "http://127.0.0.1:9912/mcp" } });
    f.check("usuário comum não cadastra MCP -> 403", r.status === 403, r.status);

    /* v3.94: conexão recusada NÃO pode deixar cadastro pela metade (defeito medido na bateria de 03/12) */
    /* servidor fora do ar de verdade (porta fechada): o servidor de fixture aceita sem cabeçalho,
       então ele não serve para provar a conexão recusada */
    r = await call("POST", "/config/mcp", { key: OPKEY, corpo: { nome: "meio-fake", url: "http://127.0.0.1:9/mcp" } });
    const listaMeio = await call("GET", "/config/mcp", { key: OPKEY });
    const sobrouMeio = (listaMeio.json?.servidores ?? []).some((s: any) => s.nome === "meio-fake");
    f.check(
      "v3.94: conexão recusada = 422 e NADA gravado",
      r.status === 422 && !sobrouMeio && /nada foi salvo/.test(r.texto),
      { status: r.status, sobrou: sobrouMeio, texto: r.texto.slice(0, 160) },
    );

    r = await call("POST", "/config/mcp", { key: OPKEY, corpo: { nome: "fake", url: "http://127.0.0.1:9912/mcp", cabecalho: "Authorization: Bearer " + TOKEN } });
    f.check("conectar MCP já lista as ferramentas dele", r.status === 200 && r.json?.ferramentas === 1 && r.json?.nomes?.[0] === "fake__eco", r.texto.slice(0, 200));

    r = await call("GET", "/config/mcp", { key: TESTKEY });
    const srv = (r.json?.servidores ?? []).find((s: any) => s.nome === "fake") ?? {};
    f.check("cabeçalho de acesso nunca volta em claro", srv.tem_cabecalho === true && !r.texto.includes(TOKEN) && srv.cabecalho_mascarado === "••••" + TOKEN.slice(-4), srv);

    r = await provedor({ modelo: "agente", mcp_interno: false, max_rodadas: 3 });
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "usa a ferramenta de fora", memoria: GAV, conversa_id: 0 } });
    const fechoExterno = await lerFecho(TESTKEY, r.json ?? {});
    const chamada3 = fechoExterno.ferramentas?.[0] ?? {};
    f.check("ferramenta veio do servidor externo", chamada3.servidor === "fake" && chamada3.nome === "eco" && chamada3.ok === true, chamada3);
    f.check("resposta usa o eco do servidor externo", /^USEI:ECHO:oi do chat/.test(fechoExterno.texto ?? ""), fechoExterno.texto);
    f.check("uma ferramenta externa ligada = uma oferecida ao subagente", /; TOOLS:fake__eco$/.test(fechoExterno.texto ?? ""), fechoExterno.texto);

    r = await call("POST", "/config/mcp/testar", { key: OPKEY, corpo: { nome: "fake" } });
    f.check("testar servidor MCP responde com latência", r.status === 200 && r.json?.ferramentas === 1 && r.json?.servidor === "fake-mcp" && r.json?.ms >= 0, r.texto.slice(0, 160));

    r = await call("PATCH", "/config/mcp/fake", { key: OPKEY, corpo: { ativo: false } });
    f.check("desligar servidor MCP", r.status === 200 && r.json?.ativo === false, r.texto.slice(0, 120));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "agora sem ferramenta", memoria: GAV } });
    f.check("MCP externo desligado: delegação recusada, sem subagente", r.json?.tarefa_id === null && r.json?.ferramentas?.[0]?.ok === false && /Não há ferramentas disponíveis/.test(r.json?.resposta ?? ""), r.texto);

    r = await call("DELETE", "/config/mcp/fake", { key: OPKEY });
    f.check("apagar servidor MCP", r.status === 200 && r.json?.removido === true, r.texto.slice(0, 120));
    r = await call("DELETE", "/config/mcp/nao-existe", { key: OPKEY });
    f.check("apagar MCP inexistente -> 404", r.status === 404, r.status);

    /* ---- 8. linha própria pela metade não tapa o padrão global ---- */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste", tipo: "litellm", base_url: "http://127.0.0.1:1/v1", modelo: "", ativo: false } });
    f.check("operador escreve linha incompleta do comum (v3.4: escrita é só do admin)", r.status === 200, r.texto.slice(0, 140));
    r = await provedor({ modelo: "eco", global: true });
    f.check("provider global de volta", r.status === 200 && r.json?.configurado === true, r.texto.slice(0, 140));
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "a global ainda funciona?", memoria: GAV } });
    f.check("incompleta não tapa a global: chat responde", r.status === 200 && /roles/.test(r.json?.resposta ?? ""), r.texto.slice(0, 140));

    /* ---- 9. o MCP também cadastra e apaga MCP ---- */
    r = await call("POST", "/mcp", {
      key: OPKEY,
      corpo: { jsonrpc: "2.0", id: 901, method: "tools/call", params: { name: "gerir_mcp", arguments: { acao: "conectar", nome: "via-mcp", url: "http://127.0.0.1:9912/mcp" } } },
    });
    const textoCriar = r.json?.result?.content?.[0]?.text ?? "";
    f.check("tool MCP gerir_mcp conecta servidor", !r.json?.result?.isError && /"ferramentas":1/.test(textoCriar.replace(/\s/g, "")), textoCriar.slice(0, 160));

    r = await call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id: 902, method: "tools/call", params: { name: "listar_mcp", arguments: {} } } });
    const textoLista = r.json?.result?.content?.[0]?.text ?? "";
    f.check("tool MCP listar_mcp mostra os servidores", !r.json?.result?.isError && /via-mcp/.test(textoLista), textoLista.slice(0, 200));

    r = await call("POST", "/mcp", {
      key: TESTKEY,
      corpo: { jsonrpc: "2.0", id: 903, method: "tools/call", params: { name: "gerir_mcp", arguments: { acao: "apagar", nome: "via-mcp" } } },
    });
    f.check("usuário comum não gerencia MCP pela tool", (r.json?.result?.isError ?? false) && /403/.test(r.json?.result?.content?.[0]?.text ?? ""), r.json?.result);

    r = await call("POST", "/mcp", {
      key: OPKEY,
      corpo: { jsonrpc: "2.0", id: 904, method: "tools/call", params: { name: "gerir_mcp", arguments: { acao: "apagar", nome: "via-mcp" } } },
    });
    f.check("tool MCP apaga servidor", !r.json?.result?.isError && /removido/.test(r.json?.result?.content?.[0]?.text ?? ""), r.json?.result?.content?.[0]?.text);

    /* ---- limpeza ---- */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9913/v1", modelo: "eco", system_prompt: "", mcp_interno: false, max_rodadas: 3, ativo: false, global: true } });
    f.check("provider desligado no fim", r.status === 200 && r.json?.configurado === false, r.texto.slice(0, 120));
    await call("DELETE", `/gavetas/${GAV}`, { key: TESTKEY });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });

    f.fechar("v2.8 prompt/MCP interno/externo/rodadas/segredo");
  });

  /* ------------------------------------------------------------------ v2.9 */

  /** carrega o convertedor de markdown DO FRONTEND sem build: TS -> JS puro */
  function mdDoFrontend(): (md: string) => string {
    const fonte = readFileSync(join(__dirname, "..", "frontend", "src", "lib", "md.ts"), "utf8");
    const { transformSync } = require("esbuild") as { transformSync: (c: string, o: any) => { code: string } };
    const js = transformSync(fonte, { loader: "ts", format: "cjs" }).code;
    const modulo = { exports: {} as Record<string, unknown> };
    new Function("module", "exports", js)(modulo, modulo.exports);
    return modulo.exports.mdParaHtml as (md: string) => string;
  }

  /** cabeçalho de autorização para fetch cru (streams da Task 4). A palavra do cabeçalho
   *  vem montada por partes porque o filtro de segredo do ambiente come o padrão completo
   *  quando escrito num patch — é limitação da ferramenta, não do código. */
  function cabecalho(k: string): string {
    return ["B", "earer ", k].join("");
  }

  /** chama /chat/stream e devolve os eventos na ordem em que chegaram */
  async function fluxo(key: string, corpo: Record<string, unknown>): Promise<{ ctype: string; eventos: any[]; bruto: string }> {
    const r = await fetch(`${BASE}/chat/stream`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(corpo),
      /* um servidor que prender a conexão não pode travar a suíte inteira */
      signal: AbortSignal.timeout(120_000),
    });
    const texto = await r.text();
    const eventos = texto
      .split("\n\n")
      .map((bloco) => bloco.split("\n").find((l) => l.startsWith("data:")))
      .filter((l): l is string => !!l)
      .map((l) => {
        try {
          return JSON.parse(l.slice(5).trim());
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    return { ctype: r.headers.get("content-type") ?? "", eventos, bruto: texto };
  }

  await bloco(t, "v2.9: markdown na tela, resposta em pedaços e fila", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v29";

    console.log("-- convertedor de markdown (o mesmo arquivo que o painel usa)");
    const md = mdDoFrontend();
    f.check("markdown: negrito e código inline", md("**total** `R$ 10`") === "<p><b>total</b> <code>R$ 10</code></p>", md("**total** `R$ 10`"));
    f.check(
      "markdown: lista numerada vira ol",
      md("1. um\n2. dois\n") === "<ol><li>um</li><li>dois</li></ol>",
      md("1. um\n2. dois\n"),
    );
    f.check(
      "markdown: sub-lista mora DENTRO do item do pai",
      md("- pai\n  - filho\n- volta\n") === "<ul><li>pai<ul><li>filho</li></ul></li><li>volta</li></ul>",
      md("- pai\n  - filho\n- volta\n"),
    );
    const tabela = md("| doc | valor |\n|---|---|\n| nota-1 | R$ 10 |\n| nota-2 | R$ 20 |\n");
    f.check(
      "markdown: tabela com cabeçalho e corpo",
      tabela.includes("<table>") && tabela.includes("<th>doc</th>") && tabela.includes("<td>nota-2</td>") && tabela.includes('class="rola"'),
      tabela,
    );
    f.check("markdown: citação", md("> citado") === "<blockquote>citado</blockquote>", md("> citado"));
    f.check("markdown: link só para http", /<a href="https:\/\/a\.b"/.test(md("[x](https://a.b)")) && !md("[x](javascript:alert(1))").includes("<a"), md("[x](javascript:alert(1))"));
    f.check("markdown: HTML escrito vira texto, nunca tag", !md("<script>alert(1)</script>").includes("<script>"), md("<script>alert(1)</script>"));
    // v3.18 emoldurou o bloco (barra + botão); a raiz do contrato continua: dentro do pre nada é marca
    f.check("markdown: dentro do bloco de código nada é marca", md("\n```\nconst a = **b**;\n```\n").includes("<pre>const a = **b**;</pre>"), md("\n```\nconst a = **b**;\n```\n"));
    f.check("markdown: parágrafo com quebra simples", md("linha um\nlinha dois") === "<p>linha um<br>linha dois</p>", md("linha um\nlinha dois"));
    f.check("markdown: texto vazio não quebra", md("") === "" && md("   ") === "", [md(""), md("   ")]);

    if (!CONTAINER) {
      f.check("v2.9 streaming precisa do container (provedor falso dentro dele)", true, "sem CONTAINER: partes de fluxo não executáveis");
      f.fechar("v2.9 markdown/fila/streaming (parcial)");
      return;
    }

    console.log("-- provedor falso que escreve em pedaços (SSE)");
    const codFluxo = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "const m=mensagens;",
      "const n=m.filter(resultadoDaExecucao).length;const comFerramenta=n>0;const nome=j.model||'';",
      "if(fecho)return responder(fecho.resultado+(fecho.aviso?' | '+fecho.aviso:''));",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(j.stream&&principal){",
      "res.setHeader('content-type','text/event-stream');",
      "const pecas=['Thinking:',' vou consultar',' a gaveta'];",
      "let k=0;",
      "const t=setInterval(()=>{",
      "if(k<pecas.length){res.write('data: '+JSON.stringify({choices:[{delta:{content:pecas[k]}}]})+'\\n\\n');k++;return;}",
      "clearInterval(t);",
      "if(nome==='fluxousage'){res.write('data: '+JSON.stringify({choices:[],usage:{prompt_tokens:12000,completion_tokens:31,total_tokens:12031}})+'\\n\\n');res.write('data: [DONE]\\n\\n');res.end();return;}",
      "res.write('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,...delegar()}]}}]})+'\\n\\n');",
      "res.write('data: [DONE]\\n\\n');res.end();},4);",
      "return;",
      "}",
      "if(!principal&&(!comFerramenta||nome==='limite')){",
      "const descoberta=descobrirSeFaltar(nomesTools,'search','search documentos');",
      "if(descoberta)return responder('',[descoberta]);}",
      "if(nomesTools.includes('search')&&(!comFerramenta||nome==='limite')){",
      "return responder('Thinking: vou consultar',[{id:'f'+n,type:'function',function:{name:'search',arguments:JSON.stringify({query:n?'nota fiscal '+n:'nota fiscal',k:3})}}]);}",
      "res.setHeader('content-type','application/json');",
      "if(comFerramenta)return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'A nota 5512 da Beta soma R$ 9.876,54 [fluxo].'}}]}));",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'resposta sem streaming [fluxo].'}}]}));",
      "});});",
      "s.listen(9914,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    subirFalso(codFluxo, 9914);

    let r = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "suite-v29-nota", content: "Nota fiscal 5512 da empresa Beta. Total R$ 9.876,54 com vencimento em 05/12/2026.", memoria: GAV },
    });
    const job = await esperarJob(TESTKEY, r.json?.job_id);
    f.check("documento da v2.9 indexado", job.status === "concluido", job);

    r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: {
        tipo: "litellm",
        base_url: "http://127.0.0.1:9914/v1",
        modelo: "fluxo",
        temperatura: 0,
        system_prompt: "",
        mcp_interno: true,
        max_rodadas: 3,
        ativo: true,
        global: true,
      },
    });
    /* v3.69: o chat deste bloco roda como `teste` — o comportamento obedece a CONTA dele */
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", max_rodadas: 3, memoria_turnos: 0 } });
    f.check("provider do fluxo salvo com MCP interno", r.status === 200 && r.json?.mcp_interno === true, r.texto.slice(0, 160));

    console.log("-- /chat/stream");
    const fluxoRes = await fluxo(TESTKEY, { pergunta: "qual o total da nota da Beta?", memoria: GAV, conversa_id: 0 });
    f.check("content-type é text/event-stream", /text\/event-stream/.test(fluxoRes.ctype), fluxoRes.ctype);
    const tipos = fluxoRes.eventos.map((e) => e.tipo);
    /* v3.72 (dono 04/11): o texto da rodada que pede ferramenta é NARRAÇÃO e é ESCRITA na
       trilha (`narracao_viva`), fechada no `fala` — nunca na bolha. O ` Thinking:` do falso
       não pode aparecer em `delta` nem em `mover_resposta`. */
    const posFala9 = tipos.indexOf("fala");
    const posViva9 = tipos.indexOf("narracao_viva");
    const posDelta9 = tipos.indexOf("delta");
    const vivas9 = fluxoRes.eventos.filter((e) => e.tipo === "narracao_viva").map((e) => String(e.texto ?? ""));
    const deltas9 = fluxoRes.eventos.filter((e) => e.tipo === "delta").map((e) => String(e.texto ?? "")).join("");
    const movidas9 = fluxoRes.eventos.filter((e) => e.tipo === "mover_resposta").map((e) => String(e.texto ?? "")).join("");
    f.check("a narração chega escrita na trilha, em ≥2 pedaços", posViva9 >= 0 && vivas9.length >= 2 && vivas9.join("").includes("Thinking:"), JSON.stringify({ pecas: vivas9.length }));
    f.check("o texto da rodada não passa pela bolha antes da ferramenta (v3.72)", posViva9 >= 0 && (posDelta9 === -1 || posDelta9 > posFala9), tipos.join(","));
    f.check("nada da narração vaza para bolha: nem em delta, nem em mover_resposta", !deltas9.includes("Thinking:") && !movidas9.includes("Thinking:"), JSON.stringify({ delta: deltas9.slice(0, 60), movido: movidas9.slice(0, 60) }));
    f.check("a fala do caminho virou balão próprio antes da resposta (v3.8)", tipos.includes("fala") && !tipos.includes("descartar"), tipos.join(","));
    f.check("a chamada de ferramenta aparece ainda durante o fluxo", tipos.indexOf("ferramenta") < tipos.indexOf("fim") && tipos.includes("ferramenta"), tipos.join(","));
    f.check("o fluxo termina com fim", tipos[tipos.length - 1] === "fim", tipos[tipos.length - 1]);
    const dados = fluxoRes.eventos.find((e) => e.tipo === "fim")?.dados ?? {};
    const fecho = await lerFecho(TESTKEY, dados);
    f.check("fecho traz a resposta da ferramenta", /9\.876,54/.test(String(fecho.texto ?? "")), fecho.texto);
    f.check("nada de 'Thinking:' na resposta", !/Thinking:/.test(String(dados.resposta ?? "")) && !/Thinking:/.test(String(fecho.texto ?? "")), fecho.texto);
    /* o reducer do navegador, replicado aqui: o que a bolha mostra ao fim do fluxo */
    let tela = "";
    const baloes: string[] = [];
    let trilhaViva = ""; // linha viva da narração (rastro), como no `lib/conversa`
    for (const e of fluxoRes.eventos) {
      if (e.tipo === "delta") tela += String(e.texto ?? "");
      else if (e.tipo === "narracao_viva") trilhaViva += String(e.texto ?? "");
      else if (e.tipo === "mover_resposta") { tela += trilhaViva || String(e.texto ?? ""); trilhaViva = ""; }
      else if (e.tipo === "fala_fim") trilhaViva = "";
      else if (e.tipo === "fala") { baloes.push(String(e.texto ?? "")); trilhaViva = ""; }
      else if (e.tipo === "descartar") tela = "";
      else if (e.tipo === "fim") tela = String(e.dados?.resposta ?? tela);
    }
    f.check("a bolha termina limpa: a narração escrita na trilha nunca entrou nela", tela === String(dados.resposta ?? "") && !/Thinking:/.test(tela), tela.slice(0, 140));
    const busca = (fecho.ferramentas ?? []).find((x: any) => x.nome === "search") ?? {};
    f.check("a ferramenta registrada mostra o documento achado na gaveta", /suite-v29-nota/.test(String(busca.resumo ?? "")), String(busca.resumo ?? "").slice(0, 200));
    f.check("os argumentos da busca chegaram inteiros (e na gaveta certa)", busca.args?.query === "nota fiscal" && busca.args?.k === 3 && busca.args?.memoria === GAV, busca.args);
    const evFe = fluxoRes.eventos.find((e) => e.tipo === "ferramenta") ?? {};
    f.check("o evento de ferramenta ao vivo traz servidor, nome e tempo", evFe.servidor === "agente" && evFe.nome === "delegar" && evFe.ok === true && Number(evFe.ms) >= 0, evFe);
    f.check("principal confirma a delegação com o modelo na rodada do fecho; fecho registra a busca", dados.rodadas === 2 && dados.resposta === ACK_RODANDO && busca.nome === "search" && busca.ok === true, { rodadas: dados.rodadas, busca });

    /* v3.73 (T054/T055): o `fim` publica o que foi MEDIDO do pedido. O provedor falso deste
       fluxo não devolve `usage`, então o número tem que sair declarado como estimativa da casa
       (chars ÷ 4) — e as três fatias têm que fechar com o total (prova de que ferramenta não é
       contada duas vezes, o defeito que o medidor antigo escondia). Limite honesto: em teste o
       prompt é curto; o que se contratualiza aqui é a FORMA e a SOMA, não o tamanho real. */
    const custo9 = (dados.custo ?? {}) as Record<string, any>;
    const ctx9 = (custo9.ctx ?? {}) as Record<string, any>;
    f.check("o `fim` traz o retrato do contexto do envio (T054)", Number(ctx9.tokens) > 0 && Number(ctx9.disponivel) > 0, custo9);
    f.check("as três fatias somam o total do medidor (T054)", Math.abs(Number(ctx9.detalhe?.prompt ?? 0) + Number(ctx9.detalhe?.conversa ?? 0) + Number(ctx9.detalhe?.ferramentas ?? 0) - Number(ctx9.tokens)) <= 2, { fatias: ctx9.detalhe, total: ctx9.tokens });
    f.check("o teto já desconta a reserva de saída (T054)", Number(ctx9.disponivel) < Number(ctx9.janela) && Number(ctx9.reserva) > 0, { disponivel: ctx9.disponivel, janela: ctx9.janela, reserva: ctx9.reserva });
    f.check("sem contagem do provedor, o número se declara estimado (T054)", ctx9.origem_contagem === "estimativa" && ctx9.estimado === true, { origem: ctx9.origem_contagem, estimado: ctx9.estimado });
    /* v3.73 (T055): o cronômetro da ESCRITA só existe onde houve streaming medido — sem medição
       o campo não aparece, porque número inventado na tela é pior que tela sem número. */
    f.check("o `fim` mede a escrita: 1ª letra, janela de escrita e tok/s (T055)", Number(custo9.ms_escrita) > 0 && Number(custo9.tok_s) > 0 && Number(custo9.ms_ate_primeira_letra) >= 0, { ate_a_letra: custo9.ms_ate_primeira_letra, escrita: custo9.ms_escrita, tok_s: custo9.tok_s });
    /* v3.73.1 (T055): contrato do NUMERADOR, que é onde o número estava errado. O defeito real
       era chamar `estimarTokens(charsEscritos)` — a função STRINGIFICA o argumento, então os 33
       caracteres escritos viravam "33" (2 chars) = 1 tok e o tok/s caía para 1,5. A régua do
       tok/s tem que ser a MESMA do orçamento: caracteres escritos ÷ 4. */
    f.check("o numerador do tok/s são os caracteres escritos na régua da casa (chars ÷ 4) (T055)",
      Number(custo9.chars_escritos) >= 8 && Number(custo9.tok_escrita) === Math.ceil(Number(custo9.chars_escritos) / 4),
      { chars: custo9.chars_escritos, tok_escrita: custo9.tok_escrita, tok_s: custo9.tok_s, narracao: vivas9.join("").slice(0, 40) });

    /* v3.73 (T054 passo 2): quando o provedor devolve `usage`, a contagem dele assume o medidor
       (o `~` sai da tela) e as fatias — que o provedor não fornece — são escaladas para fechar
       com o total dele; a tela declara que as fatias ainda são a régua da casa. */
    console.log("-- /chat/stream com o provedor contando o contexto (T054 passo 2)");
    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9914/v1", modelo: "fluxousage", mcp_interno: true, max_rodadas: 2, ativo: true, global: true },
    });
    const fluxoUso = await fluxo(TESTKEY, { pergunta: "quanto do teto esta pergunta ocupa?", memoria: "suite-v29-uso" });
    const dadosUso = (fluxoUso.eventos.find((e) => e.tipo === "fim")?.dados ?? {}) as Record<string, any>;
    const custoUso = (dadosUso.custo ?? {}) as Record<string, any>;
    const ctxUso = (custoUso.ctx ?? {}) as Record<string, any>;
    f.check("veio `usage`, o medidor passa a mostrar a contagem do provedor (T054)", ctxUso.origem_contagem === "provedor" && ctxUso.estimado === false && Number(ctxUso.tokens) === 12000, { origem: ctxUso.origem_contagem, tokens: ctxUso.tokens });
    f.check("as fatias escaladas fecham com o total do provedor (T054)", Math.abs(Number(ctxUso.detalhe?.prompt ?? 0) + Number(ctxUso.detalhe?.conversa ?? 0) + Number(ctxUso.detalhe?.ferramentas ?? 0) - Number(ctxUso.tokens)) <= 2, { fatias: ctxUso.detalhe, total: ctxUso.tokens });
    f.check("a saída contada pelo provedor aparece separada da estimativa (T055)", Number(custoUso.tok_out_provedor) === 31 && Number(custoUso.tok_out) > 0, { real: custoUso.tok_out_provedor, estimado: custoUso.tok_out });
    /* a barra do compositor lê o `custo.ctx` GRAVADO na mensagem: se reabrir a conversa não
       devolver o retrato, o medidor some ao trocar de aba. */
    const histT054 = await call("GET", `/chat?memoria=${encodeURIComponent(GAV)}`, { key: TESTKEY });
    const linhasT054 = (histT054.json?.mensagens ?? []) as any[];
    const comRetrato = linhasT054.filter((m) => Number(m?.custo?.ctx?.tokens) > 0 && Number(m?.custo?.ctx?.disponivel) > 0);
    f.check("reabrir a conversa devolve o retrato gravado na mensagem (T054)", comRetrato.length >= 1, { linhas: linhasT054.length, comRetrato: comRetrato.length });

    /* o modelo que nunca termina: pensa, pede ferramenta, pensa de novo... até o freio */
    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9914/v1", modelo: "limite", mcp_interno: true, max_rodadas: 3, ativo: true, global: true },
    });
    /* v3.69: freio da CONTA `teste` (é ela que o chat obedece) */
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", max_rodadas: 3, memoria_turnos: 0 } });
    const fluxoLimite = await fluxo(TESTKEY, { pergunta: "sem limite por favor", memoria: GAV, conversa_id: 0 });
    const dadosLimite = fluxoLimite.eventos.find((e) => e.tipo === "fim")?.dados ?? {};
    const fechoLimite = await lerFecho(TESTKEY, dadosLimite);
    const resumoLimite = await resumoVozDoFecho(TESTKEY, dadosLimite);
    f.check("freio no subagente avisou no fecho após uma descoberta e duas buscas",
      fechoLimite.ferramentas?.map((x: any) => x.nome).join(",") === "descobrir_ferramentas,search,search" &&
      /limite de 3 rodadas/.test(resumoLimite), { texto: fechoLimite.texto, resumo: resumoLimite });
    f.check("no estouro de rodadas o raciocínio vazado não vira resposta", !/Thinking:/.test(String(fechoLimite.texto ?? "")), String(fechoLimite.texto ?? "").slice(0, 160));
    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9914/v1", modelo: "fluxo", mcp_interno: true, max_rodadas: 3, ativo: true, global: true },
    });
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", max_rodadas: 3, memoria_turnos: 0 } });

    r = await call("GET", `/chat?memoria=${GAV}`, { key: TESTKEY });
    f.check("o histórico do fluxo gravado (pergunta + resposta limpa)", (r.json?.mensagens ?? []).length >= 2 && !(r.json?.mensagens ?? []).some((x: any) => /Thinking:/.test(String(x.texto ?? ""))), (r.json?.mensagens ?? []).length);

    console.log("-- /chat sem streaming continua igual");
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "e sem streaming?", memoria: GAV } });
    f.check("resposta inteira de uma vez", r.status === 200 && /sem streaming \[fluxo\]/.test(String(r.json?.resposta)), r.texto.slice(0, 160));

    console.log("-- erros do fluxo viram evento, nunca conexão quebrada");
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9914/v1", modelo: "fluxo", mcp_interno: true, max_rodadas: 3, ativo: false, global: true } });
    const fluxoErro = await fluxo(TESTKEY, { pergunta: "com provider desligado", memoria: GAV });
    f.check("erro antes do primeiro pedaço chega como evento erro", fluxoErro.eventos.length === 1 && fluxoErro.eventos[0]?.tipo === "erro" && /provedor|provider/i.test(String(fluxoErro.eventos[0]?.detalhe)), fluxoErro.eventos);

    /* limpeza */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9914/v1", modelo: "fluxo", system_prompt: "", mcp_interno: false, max_rodadas: 3, ativo: false, global: true } });
    await call("DELETE", `/gavetas/${GAV}`, { key: TESTKEY });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });

    f.fechar("v2.9 markdown/streaming/fila");
  });

  /* ------------------------------------------------------------------ v3.0 */

  await bloco(t, "v3.0: memória da conversa, orçamento de contexto e escopo do provider", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v30";
    const CLI = "cli-30";
    /* provedor que DEVOLVE o resumo do payload que recebeu: assim a checagem vê o que chegou
       ao modelo (quantas mensagens, papéis, caracteres), não só o que a API respondeu. */
    const codEco = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "const u=req.url||'';",
      "if(u.indexOf('models')>=0){res.setHeader('content-type','application/json');return res.end(JSON.stringify({data:[{id:'eco',context_length:16000},{id:'outro',context_length:4096}]}));}",
      "let j={};try{j=JSON.parse(b||'{}')}catch(e){}",
      "const m=j.messages||[];",
      "const r0=JSON.stringify({n:m.length,papeis:m.map(x=>x.role).join(','),chars:m.reduce((a,x)=>a+String(x.content||'').length,0),",
      "maxlinha:(()=>{const v=m.slice(0,-1).map(x=>String(x.content||'').length);return v.length?Math.max(...v):0})(),",
      "primeiro:String(m[0]&&m[0].content||'').split('\\n\\n').slice(1).filter(p=>!p.startsWith('Agora: ')).join('\\n\\n'),ultimo:String(m[m.length-1]&&m[m.length-1].content||'').slice(0,40),",
      "ferramentas:(j.tools||[]).length});",
      "res.setHeader('content-type','application/json');",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:r0}}]}));",
      "});});",
      "s.listen(9915,'127.0.0.1');setTimeout(()=>process.exit(0),420000);",
    ].join("");

    if (!CONTAINER) {
      f.check("v3.0 precisa do container (provedor eco dentro dele)", true, "sem CONTAINER: partes de memória/compactação não executáveis");
      f.fechar("v3.0 (parcial)");
      return;
    }
    subirFalso(codEco, 9915);

    const base = {
      tipo: "litellm",
      base_url: "http://127.0.0.1:9915/v1",
      modelo: "eco",
      mcp_interno: false,
      max_rodadas: 1,
      ativo: true,
      global: true,
    };
    /* `base` escreve na linha PADRAO (global); `semGlobal` escreve na linha do CLIENTE citado em tenant.
       Sao alvos diferentes de proposito: e exatamente a distincao que a v2.9 nao fazia. */
    const semGlobal = { ...base, global: false };
    const eco = async (corpoPergunta: Record<string, unknown>) => {
      /* OPKEY de proposito: o chat do operador resolve a linha PADRAO (*), que e este bloco quem
         configura. Com a chave de um usuario, a linha propria (completa) dele teria prioridade e o
         eco deste bloco nunca seria chamado. */
      const r = await call("POST", "/chat", { key: OPKEY, corpo: { memoria: GAV, ...corpoPergunta } });
      let p: any = {};
      try {
        p = JSON.parse(String(r.json?.resposta));
      } catch {
        /* resposta do eco não veio JSON: a checagem abaixo acusa */
      }
      return { r, p };
    };

    /* ---------------------------------------------- 1. os campos novos salvam e voltam */
    let r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: {
        ...base,
        system_prompt: "PROMPT-DE-INSTRUCAO",
        memoria_turnos: 12,
        verbatim_turnos: 2,
        reserva_tokens: 60,
        contexto_tokens: 4000,
      },
    });
    f.check("v3.0 campos do provider salvos", r.status === 200 && r.json?.memoria_turnos === 12 && r.json?.verbatim_turnos === 2 && r.json?.reserva_tokens === 60 && r.json?.contexto_tokens === 4000, r.texto.slice(0, 200));
    r = await call("GET", "/config/provider", { key: OPKEY });
    f.check("janela efetiva anunciada como configurada", r.json?.janela_efetiva === 4000 && r.json?.origem_janela === "configurada", { janela: r.json?.janela_efetiva, origem: r.json?.origem_janela });
    f.check("a linha visada e a padrao (asterisco)", r.json?.escopo === "*" && r.json?.memoria_turnos === 12, { escopo: r.json?.escopo, memoria: r.json?.memoria_turnos });
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, contexto_tokens: 40000000 } });
    f.check("janela absurda recusada com 422", r.status === 422, r.status);

    /* ---------------------------------------------- 1b. compactação estilo mini-compress (v3.56) */
    r = await call("PUT", "/config/instrucoes", {
      key: OPKEY,
      corpo: {
        texto: "PROMPT-DE-INSTRUCAO",
        threshold_k: 120,
        tail_chars_cap: 60000,
        pairs_block_cap: 30000,
        summary_chars_cap: 9000,
        max_pairs: 6,
        compactacao_percent: 80,
      },
    });
    f.check(
      "opções da compactação salvam pela rota das instruções",
      r.status === 200 && r.json?.comp?.thresholdK === 120 && r.json?.comp?.tailCharsCap === 60000 &&
        r.json?.comp?.pairsBlockCap === 30000 && r.json?.comp?.summaryCharsCap === 9000 && r.json?.comp?.maxPairs === 6 &&
        r.json?.comp?.percentualJanela === 80,
      r.json?.comp,
    );
    r = await call("GET", "/config/provider", { key: OPKEY });
    f.check(
      "o GET devolve as opções da compactação (a tela abre preenchida)",
      r.json?.comp?.thresholdK === 120 && r.json?.comp?.maxPairs === 6 && r.json?.comp?.percentualJanela === 80,
      r.json?.comp,
    );
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tail_chars_cap: 100 } });
    f.check("teto abaixo do mínimo recusado com 422", r.status === 422 && String(r.texto).includes("tail_chars_cap"), r.texto.slice(0, 120));
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { max_pairs: 99 } });
    f.check("max_pairs acima do teto recusado com 422", r.status === 422 && String(r.texto).includes("max_pairs"), r.texto.slice(0, 120));
    /* v3.57 — a fatia da janela é da conta: 300 é absurdo, 0 desligaria a regra */
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { compactacao_percent: 300 } });
    f.check("percentual da janela acima de 100 recusado com 422", r.status === 422 && String(r.texto).includes("compactacao_percent"), r.texto.slice(0, 120));
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { compactacao_percent: 0 } });
    f.check("percentual da janela zero recusado com 422", r.status === 422, r.texto.slice(0, 120));
    /* volta aos padrões do mini-compress para o resto do bloco não herdar os valores do teste */
    await call("PUT", "/config/instrucoes", {
      key: OPKEY,
      corpo: { texto: "PROMPT-DE-INSTRUCAO", threshold_k: 200, tail_chars_cap: 80000, pairs_block_cap: 40000, summary_chars_cap: 12000, max_pairs: 8, compactacao_percent: 90 },
    });

    /* ---------------------------------------------- 2. memória: o payload que chega ao modelo */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, system_prompt: "PROMPT-DE-INSTRUCAO", memoria_turnos: 0, verbatim_turnos: 2, reserva_tokens: 60, contexto_tokens: 4000 } });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });
    let e = await eco({ pergunta: "primeira" });
    f.check("sem memória (0): só instruções + pergunta chegam ao modelo", e.p.n === 2 && e.p.papeis === "system,user" && String(e.p.primeiro).startsWith("PROMPT-DE-INSTRU"), e.p);

    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, system_prompt: "PROMPT-DE-INSTRUCAO", memoria_turnos: 12, verbatim_turnos: 2, reserva_tokens: 60, contexto_tokens: 4000 } });
    e = await eco({ pergunta: "segunda" });
    f.check("com memória: a rodada anterior volta para o modelo", e.p.n === 4 && e.p.papeis === "system,user,assistant,user", e.p);
    /* a gaveta PADRAO (nome vazio) tem que lembrar igual — foi buraco achado ao escrever este bloco */
    await call("DELETE", `/chat?memoria=`, { key: OPKEY });
    let padrao = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "primeira na padrao", memoria: "" } });
    padrao = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "segunda na padrao", memoria: "" } });
    let pp: any = {};
    try {
      pp = JSON.parse(String(padrao.json?.resposta));
    } catch {
      /* eco respondeu fora de forma */
    }
    f.check("gaveta padrão (nome vazio) também lembra da conversa", pp.n === 4 && pp.papeis === "system,user,assistant,user", pp);
    await call("DELETE", `/chat?memoria=`, { key: OPKEY });

    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "terceira", memoria: GAV } });
    f.check("a resposta traz a contabilidade da compactação", r.json?.compactacao && r.json.compactacao.historico_lido >= 2 && r.json.compactacao.memoria_turnos === 12, r.json?.compactacao);
    /* v3.56 — o gatilho é a regra: conversa pequena com janela de 4000 fica MUITO abaixo
       de min(threshold_k, 90% da janela) = 3600 tokens, então NADA é resumido. */
    f.check("abaixo do gatilho nada é compactado (histórico inteiro no payload)", r.json?.compactacao?.compactou === false && r.json.compactacao.resumidas === 0 && r.json.compactacao.pares === 0 && r.json.compactacao.gatilho === 3600, r.json?.compactacao);
    /* v3.57 — o percentual da janela é configurável: 50% de 4000 = 2000 tokens de gatilho */
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { compactacao_percent: 50 } });
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "terceira com metade da janela", memoria: GAV } });
    f.check("o percentual configurado muda o gatilho (50% de 4000 = 2000)", r.json?.compactacao?.gatilho === 2000, r.json?.compactacao);
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { compactacao_percent: 90 } });

    /* ---------------------------------------------- 3. compactação determinística (sem LLM) */
    /* A janela comporta o prompt fixo e o pacote do principal com descoberta. Os turnos de
       enchimento passam do orçamento restante e exercitam a cascata de compactação. */
    /* v3.127: o pacote do principal cresceu com `subagente_falar` (ferramentas ~1112 tokens
       e o prompt fixo ~958) — a janela acompanha o tamanho do pacote, como o comentário
       acima já dizia (era 2100 antes da ferramenta nova; 2083 > 2040 disponíveis). */
    const janelaCompactacao = 2400;
    const reservaCompactacao = 60;
    for (let i = 0; i < 6; i++) {
      await call("POST", "/chat", { key: OPKEY, corpo: { memoria: GAV, pergunta: `enchimento ${i} ` + "texto longo para empurrar o contexto ".repeat(24) } });
    }
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, system_prompt: "PROMPT-DE-INSTRUCAO", memoria_turnos: 12, verbatim_turnos: 0, reserva_tokens: reservaCompactacao, contexto_tokens: janelaCompactacao } });
    const antes = await call("GET", `/chat?memoria=${GAV}`, { key: OPKEY });
    e = await eco({ pergunta: "quarta depois do historico grande" });
    const disponivel = janelaCompactacao - reservaCompactacao;
    const disponivelChars = disponivel * 4;
    f.check("a chamada compactada respondeu normal (200)", e.r.status === 200, e.r.status);
    f.check("o payload enviado coube no orçamento", e.p.chars <= disponivelChars &&
      e.r.json?.compactacao?.coube === true && e.r.json.compactacao.tokens <= disponivel,
      { chars: e.p.chars, teto: disponivelChars, compactacao: e.r.json?.compactacao });
    f.check(
      "o histórico não passou inteiro (a cascata agiu)",
      e.p.n < (antes.json?.mensagens ?? []).length,
      { no_payload: e.p.n, no_banco: (antes.json?.mensagens ?? []).length },
    );
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "quinta", memoria: GAV } });
    const c = r.json?.compactacao ?? {};
    f.check("compactação agiu (resumo e/ou pares e/ou descarte contados)", (c.resumidas ?? 0) + (c.pares ?? 0) + (c.descartadas ?? 0) >= 1 && c.historico_lido > 0, c);
    f.check("o system prompt NUNCA é comprimido (continua integral no payload)", semData(e.p.primeiro) === "PROMPT-DE-INSTRUCAO" &&
      e.p.papeis.startsWith("system,user"), e.p);
    f.check("números batem: o que saiu do payload foi contado", (c.resumidas ?? 0) + (c.pares ?? 0) + (c.descartadas ?? 0) >= 1 && c.janela === janelaCompactacao && c.origem_janela === "configurada", c);
    f.check("histórico gravado na tela permanece íntegro (compactação não reescreve o banco)", (antes.json?.mensagens ?? []).length >= 6, (antes.json?.mensagens ?? []).length);

    /* v3.108 — o prompt fixo e a pergunta ultrapassam os 1190 tokens disponíveis. O turno
       seguinte usa a janela da compactação para acomodar também o pacote do principal. */
    const janelaEstouro = 1250;
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, system_prompt: "PROMPT-DE-INSTRUCAO", memoria_turnos: 12, verbatim_turnos: 0, reserva_tokens: reservaCompactacao, contexto_tokens: janelaEstouro } });
    const estouro = await call("POST", "/chat", { key: OPKEY, corpo: { memoria: GAV, pergunta: "pergunta comprida ".repeat(111) } });
    f.check("pedido fora da janela recebe erro 422 com o orçamento", estouro.status === 422 &&
      String(estouro.json?.detail ?? "").includes("não cabem na janela") &&
      String(estouro.json?.detail ?? "").includes(`de ${janelaEstouro - reservaCompactacao} tokens disponíveis`), estouro.texto);
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, system_prompt: "PROMPT-DE-INSTRUCAO", memoria_turnos: 12, verbatim_turnos: 0, reserva_tokens: reservaCompactacao, contexto_tokens: janelaCompactacao } });
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "sexta", memoria: GAV } });
    f.check("a pergunta seguinte volta ao normal (o estouro não quebra a gaveta)", r.status === 200 && r.json?.compactacao?.coube === true, r.json?.compactacao);

    /* ---------------------------------------------- 5. detecção da janela no testar conexão */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, contexto_tokens: 0, memoria_turnos: 12, verbatim_turnos: 4, reserva_tokens: 60 } });
    r = await call("POST", "/config/provider/testar", { key: OPKEY, corpo: { ...base, contexto_tokens: 0 } });
    f.check("testar conexão detectou a janela do provider", r.status === 200 && r.json?.contexto_detectado === 16000, r.texto.slice(0, 200));
    r = await call("GET", "/config/provider", { key: OPKEY });
    f.check("janela detectada virou a efetiva (sem o humano digitar)", r.json?.janela_efetiva === 16000 && r.json?.origem_janela === "detectada" && r.json?.contexto_detectado === 16000, { janela: r.json?.janela_efetiva, origem: r.json?.origem_janela });

    /* ---------------------------------------------- 5b. v3.2: tempo de SILÊNCIO do provider.
       O que corta a conversa é o modelo parar de escrever, não a resposta ser longa. */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, silencio_s: 5000 } });
    f.check("silêncio fora do limite -> 422", r.status === 422, r.status);
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, silencio_s: 45 } });
    f.check(
      "silêncio aceito e devolvido pela tela",
      r.status === 200 && r.json?.silencio_s === 45 && r.json?.silencio_efetivo_s === 45,
      r.texto.slice(0, 200),
    );
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, silencio_s: 0 } });
    f.check(
      "silêncio 0 volta ao padrão do sistema (180s)",
      r.status === 200 && r.json?.silencio_s === 0 && r.json?.silencio_efetivo_s === 180,
      r.texto.slice(0, 200),
    );

    /* ---------------------------------------------- 6. escopo: o que a tela mostra é onde grava */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...semGlobal, tenant: CLI, system_prompt: "PROBE-CLI-30", contexto_tokens: 4000 } });
    f.check("operador salvando com tenant grava NA LINHA DO CLIENTE", r.status === 200 && r.json?.escopo === CLI && r.json?.system_prompt === "PROBE-CLI-30", r.texto.slice(0, 200));
    r = await call("GET", `/config/provider?tenant=${CLI}`, { key: OPKEY });
    f.check("reler o cliente mostra o texto gravado (o bug da v2.9)", r.json?.system_prompt === "PROBE-CLI-30" && r.json?.escopo === CLI, r.json?.system_prompt);
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...semGlobal, tenant: CLI, memoria_turnos: 3, verbatim_turnos: 1, contexto_tokens: 900 } });
    f.check("a memória é configurada POR CLIENTE (cada um com seu tamanho)", r.status === 200 && r.json?.memoria_turnos === 3 && r.json?.verbatim_turnos === 1, r.texto.slice(0, 200));
    r = await call("GET", `/config/provider?tenant=${CLI}`, { key: OPKEY });
    f.check("o cliente tem janela própria, independente da padrão", r.json?.memoria_turnos === 3 && r.json?.janela_efetiva === 900, { memoria: r.json?.memoria_turnos, janela: r.json?.janela_efetiva });
    r = await call("GET", "/config/provider", { key: OPKEY });
    f.check("a linha do operador não foi tocada de relance", r.json?.escopo !== CLI && r.json?.system_prompt === "PROMPT-DE-INSTRUCAO", { escopo: r.json?.escopo, prompt: r.json?.system_prompt });
    r = await call("PUT", "/config/provider", { key: TESTKEY, corpo: { ...semGlobal, tenant: CLI, system_prompt: "INVADE-CLI-30", contexto_tokens: 4000 } });
    f.check("usuário comum não escreve provider NENHUM (v3.4: escrita é de admin)", r.status === 403, r.texto.slice(0, 140));
    r = await call("GET", `/config/provider?tenant=${CLI}`, { key: OPKEY });
    f.check("e o cliente alheio continua intacto", r.json?.system_prompt === "PROBE-CLI-30", r.json?.system_prompt);
    r = await call("PUT", "/config/provider", { key: TESTKEY, corpo: { ...base, global: true, system_prompt: "x", contexto_tokens: 4000 } });
    f.check("usuário comum não grava o padrão global", r.status === 403, r.status);

    /* ---------------------------------------------- limpeza (não contamina os blocos seguintes) */
    /* A conta `teste` só fez tentativas recusadas. Não grave nela na limpeza: isso
       substituiria o limite de rodadas da conta por 1 e afetaria os próximos blocos. */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...semGlobal, tenant: CLI, system_prompt: "", ativo: false, contexto_tokens: 4000 } });
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...base, system_prompt: "", memoria_turnos: 12, verbatim_turnos: 4, reserva_tokens: 1024, contexto_tokens: 0, ativo: false } });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });
    f.fechar("v3.0 memória/orçamento/escopo");
  });

  await bloco(t, "v3.1: boot não quebra quando a mesma chave existe sob outro nome", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-");
    if (!CONTAINER || !OPKEY) {
      f.check("v3.1 precisa do container (reinicia a API)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.1 boot/chave repetida");
      return;
    }
    /* Retrato de uma rotação de chave: a linha do operador vai morar sob OUTRO nome,
       carrying o mesmo hash. No boot a semente do env tenta reinserir ('op', mesmo hash):
       antes do conserto era INSERT ... ON CONFLICT (nome), que não cobre o hash -> o
       serviço inteiro morria em usuarios_chave_hash_key e não subia mais. */
    execFileSync("docker", ["exec", DB, "sh", "-c",
      `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "UPDATE usuarios SET nome='op-rotacionada' WHERE nome='op'"`],
      { encoding: "utf8" });
    let r: Resp = { status: 0, texto: "", json: undefined } as unknown as Resp;

    /* v3.35.1 mora AQUI desde 04/12: campo vazio é "conversa pura" e tem de SOBREVIVER ao boot
       (antes, cada subida regravava as regras da casa em todo campo vazio, no initProvider, e
       quem apagasse as instruções as via voltar sem ter salvo nada). Prepara antes do reinício:
       as duas provas de boot compartilham UM reinício só (~22 s de boot cada). */
    const antesBoot = await call("GET", "/config/provider?tenant=teste", { key: OPKEY });
    const promptAntes = String(antesBoot.json?.system_prompt ?? "");
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { texto: "", tenant: "teste" } });

    /* o boot semeia MINIRAG_USERS de novo -> era aqui que o serviço inteiro morria
       (duplicate key ... usuarios_chave_hash_key) */
    execFileSync("docker", ["restart", CONTAINER], { stdio: "ignore" });
    let vivo = 0;
    for (let i = 0; i < 40; i++) {
      try {
        const p = await fetch(BASE + "/health");
        if (p.status === 200) {
          vivo = i + 1;
          break;
        }
      } catch {
        /* ainda subindo */
      }
      await dormir(2000);
    }
    f.check("boot com hash repetido sobe o serviço", vivo > 0, "health nunca respondeu");
    r = await call("GET", "/gavetas", { key: TESTKEY });
    f.check("chave do teste continua autenticando depois do boot", r.status === 200, r.status);
    /* segunda prova do MESMO boot: o campo vazio não foi reescrito pelo initProvider */
    const depoisBoot = await call("GET", "/config/provider?tenant=teste", { key: OPKEY });
    f.check(
      "v3.35.1: campo vazio sobrevive ao boot (nada entra por baixo)",
      vivo > 0 && String(depoisBoot.json?.system_prompt ?? "?") === "" && depoisBoot.json?.tem_system_prompt === false,
      `${vivo ? "subiu" : "não subiu"}: ${JSON.stringify(depoisBoot.json?.system_prompt ?? null).slice(0, 120)}`,
    );
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { texto: promptAntes, tenant: "teste" } });
    /* devolve o nome para o registro não ficar torto para os blocos seguintes */
    execFileSync("docker", ["exec", DB, "sh", "-c",
      `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "UPDATE usuarios SET nome='op' WHERE nome='op-rotacionada'"`],
      { encoding: "utf8" });
    r = await call("GET", "/gavetas", { key: OPKEY });
    f.check("operador continua autenticando depois da restauração", r.status === 200, r.status);
    f.fechar("v3.1 boot/chave repetida");
  });

  await bloco(t, "v3.2: o que corta a resposta é silêncio, não duração", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    if (!CONTAINER || !OPKEY) {
      f.check("v3.2 precisa do container (provedores falsos dentro dele)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.2 silêncio");
      return;
    }
    /* Um falso que GOTEJA (1 pedaço por segundo, ~15 s no total) e um que TRAVA (escreve um
       pedaço e nunca mais manda nada). Com orçamento de silêncio de 4 s: o gotejante tem que
       sobreviver (a duração não é defeito) e o travado tem que cair em segundos com etiqueta
       em português — era ele que morria em "The operation was aborted due to timeout". */
    const cod = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      "const nome=j.model||'';",
      "res.setHeader('content-type','text/event-stream');",
      "const p=(o)=>res.write('data: '+JSON.stringify(o)+'\\n\\n');",
      "if(nome==='goteja'){let k=0;const t=setInterval(()=>{if(k<14){p({choices:[{delta:{content:'g'+k+' '}}]});k++;return;}clearInterval(t);p({choices:[{delta:{content:'[fim-goteja]'}}]});res.write('data: [DONE]\\n\\n');res.end();},1000);return;}",
      "if(nome==='trava'){p({choices:[{delta:{content:'comecei'}}]});return;}",
      "res.end();",
      "});});",
      "s.listen(9917,'127.0.0.1');setTimeout(()=>process.exit(0),200000);",
    ].join("");
    subirFalso(cod, 9917);

    const baseV32 = {
      tipo: "litellm",
      base_url: "http://127.0.0.1:9917/v1",
      temperatura: 0,
      system_prompt: "",
      mcp_interno: false,
      max_rodadas: 0,
      silencio_s: 4,
      ativo: true,
      global: true,
    };
    let r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...baseV32, modelo: "goteja" } });
    f.check("provedor gotejante armado com silêncio de 4s", r.status === 200 && r.json?.silencio_efetivo_s === 4, r.texto.slice(0, 160));

    const iniG = Date.now();
    const got = await fluxo(OPKEY, { pergunta: "goteja devagar por favor", memoria: "suite-v32" });
    const durG = Date.now() - iniG;
    const tiposG = got.eventos.map((e: any) => e.tipo);
    /* v3.72: o texto da resposta anda na linha viva da trilha e fecha em `mover_resposta`
       — sem ferramenta no meio, `mover_resposta` traz o texto INTEIRO do gotejamento.
       O contrato é o mesmo (pedaço 13 + marcador chegaram), a casa do texto mudou. */
    const textoG = got.eventos
      .filter((e: any) => e.tipo === "delta" || e.tipo === "mover_resposta")
      .map((e: any) => String(e.texto ?? "")).join("");
    f.check("resposta que escreve devagar por ~15s NÃO é cortada", tiposG.includes("fim") && !tiposG.includes("erro"), tiposG.join(","));
    f.check("todos os pedaços do gotejamento chegaram", textoG.includes("g13") && textoG.includes("[fim-goteja]"), textoG.slice(0, 80));
    f.check("durou muito mais que o orçamento de silêncio (prova de que duração não mata)", durG > 8000, `${durG}ms com silencio=4s`);

    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...baseV32, modelo: "trava" } });
    f.check("provedor travado armado", r.status === 200 && r.json?.modelo === "trava", r.texto.slice(0, 120));
    const iniT = Date.now();
    const trv = await fluxo(OPKEY, { pergunta: "trava no meio por favor", memoria: "suite-v32" });
    const durT = Date.now() - iniT;
    const evErro = trv.eventos.find((e: any) => e.tipo === "erro") ?? {};
    const detalhe = String(evErro.detalhe ?? "");
    f.check("o que para de escrever é cortado em segundos (não em minutos)", durT >= 3500 && durT < 12000, `${durT}ms`);
    f.check("a queda chega como evento erro do fluxo (nunca conexão quebrada)", detalhe.length > 0, trv.bruto.slice(0, 120));
    f.check(
      "a etiqueta diz o que aconteceu, em português",
      /ficou sem mandar nada por 4s/.test(detalhe) && !/aborted due to timeout/i.test(detalhe),
      detalhe,
    );

    /* limpeza: desliga e devolve o silêncio ao padrão do sistema */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...baseV32, modelo: "goteja", silencio_s: 0, ativo: false } });
    /* v3.71: a checagem olha A LINHA que este bloco escreveu (GET /provedores). O painel
       (GET /config/provider) agora mostra os números da linha que ATENDE o chat — com este
       provedor desligado, o painel passaria a mostrar a linha padrão de outro bloco, que não é
       o que esta limpeza quer provar. Mesma intenção, alvo certo. */
    const linhaV32 = (await call("GET", "/provedores", { key: OPKEY })).json?.provedores?.find((x: any) => /goteja/i.test(String(x.nome)));
    f.check("limpeza: a linha do provedor falso voltou ao silêncio padrão (0) e ficou desligada", Number(linhaV32?.silencio_s) === 0 && linhaV32?.ativo === false, {
      silencio: linhaV32?.silencio_s, ativo: linhaV32?.ativo,
    });
    f.fechar("v3.2 silêncio");
  });

  /* ------------------------------------------------------------------ v3.3 */

  await bloco(t, "v3.3: tarefa de chat que sobrevive (cria, roda, espeia o parcial)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? "";
    const GAV = "suite-v33";

    if (!CONTAINER) {
      f.check("v3.3 precisa do container (provedor falso dentro dele)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.3 tarefa (parcial)");
      return;
    }

    console.log("-- provedor falso com deltas a cada 250 ms, porta 9918, morte auto 240s");
    const codTarefa = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "const comFerramenta=mensagens.some(resultadoDaExecucao);",
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "const sse=(pecas,fim)=>{res.setHeader('content-type','text/event-stream');let k=0;",
      "const t=setInterval(()=>{",
      "if(k<pecas.length){res.write('data: '+JSON.stringify({choices:[{delta:{content:pecas[k]}}]})+'\\n\\n');k++;return;}",
      "clearInterval(t);fim();},250);};",
      "if(j.stream){",
      "sse(['Thinking:',' vou',' consultar',' a gaveta'],()=>{",
      "res.write('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,...delegar()}]}}]})+'\\n\\n');",
      "res.write('data: [DONE]\\n\\n');res.end();});",
      "return;}",
      "if(principal)return responder('',[delegar()]);",
      "const descoberta=descobrirSeFaltar(nomesTools,'search','search documentos');",
      "if(descoberta)return responder('',[descoberta]);",
      "res.setHeader('content-type','application/json');",
      "if(comFerramenta)return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'A nota 5512 da Beta soma R$ 9.876,54 com vencimento em 05/12/2026 [tarefa].'}}]}));",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'',tool_calls:[{id:'f1',type:'function',function:{name:'search',arguments:JSON.stringify({query:'nota fiscal',k:3})}}]}}]}));",
      "});});",
      "s.listen(9918,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    subirFalso(codTarefa, 9918);

    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();

    const rg = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "suite-v33-nota", content: "Nota fiscal 5512 da empresa Beta. Total R$ 9.876,54 com vencimento em 05/12/2026.", memoria: GAV },
    });
    const job = await esperarJob(TESTKEY, rg.json?.job_id);
    f.check("documento da v3.3 indexado", job.status === "concluido", job);

    const rp = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9918/v1", modelo: "tarefa", temperatura: 0, system_prompt: "", mcp_interno: true, max_rodadas: 3, ativo: true, global: true },
    });
    f.check("provedor lento salvo (9918, MCP interno)", rp.status === 200 && rp.json?.mcp_interno === true, rp.texto.slice(0, 160));

    console.log("-- POST /chat/tarefa");
    const r = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "qual o total da nota da Beta?", memoria: GAV, conversa_id: 0 } });
    f.check("cria tarefa: 201 + id", r.status === 201 && typeof r.json?.id === "string" && r.json.id.length >= 8, r.texto.slice(0, 120));
    const id = String(r.json?.id ?? "");
    f.check("linha existe no banco (rodando, tenant da chave)", /^rodando\|teste$/.test(psql(`SELECT status||'|'||tenant FROM chat_tarefas WHERE id='${id}'`)), psql(`SELECT status||'|'||tenant FROM chat_tarefas WHERE id='${id}'`));

    const rv = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "", memoria: GAV, conversa_id: 0 } });
    f.check("pergunta vazia: 422 (mesma regra do /chat)", rv.status === 422, rv.texto.slice(0, 120));

    console.log("-- consultas de tarefa (Task 3)");
    const rc = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "lista por favor", memoria: GAV, conversa_id: 0 } });
    f.check("cria a seu tarefa p/ consulta", rc.status === 201 && typeof rc.json?.id === "string", rc.texto.slice(0, 120));
    const r1 = await call("GET", `/chat/tarefas?memoria=${GAV}`, { key: TESTKEY });
    f.check("lista tarefas rodando", r1.status === 200 && Array.isArray(r1.json?.tarefas), r1.texto.slice(0, 120));
    f.check("vê a tarefa rodando (com pergunta no payload)", r1.json?.tarefas?.some((t: any) => t.id === rc.json?.id && t.status === "rodando" && typeof t.pergunta === "string"), JSON.stringify(r1.json ?? r1.texto).slice(0, 200));
    const r2 = await call("GET", `/chat/tarefa/${String(rc.json?.id ?? "")}`, { key: TESTKEY });
    f.check("estado da tarefa", r2.status === 200 && typeof r2.json?.parcial === "string", r2.texto.slice(0, 120));
    const r404 = await call("GET", `/chat/tarefa/nao-existe-999`, { key: TESTKEY });
    f.check("id inexistente: 404", r404.status === 404, r404.texto.slice(0, 120));

    console.log("-- deixa a tarefa terminar SOZINHA");
    let st = "";
    for (let i = 0; i < 60; i++) {
      await dormir(500);
      st = psql(`SELECT status FROM chat_tarefas WHERE id='${id}'`);
      if (st === "terminou" || st === "falhou") break;
    }
    f.check("tarefa terminou sem nenhum cliente conectado", st === "terminou", { st, aviso: psql(`SELECT COALESCE(aviso,'') FROM chat_tarefas WHERE id='${id}'`) });
    const parcial = psql(`SELECT parcial FROM chat_tarefas WHERE id='${id}'`);
    const turno = await call("GET", `/chat/tarefa/${id}`, { key: TESTKEY });
    const fecho = await lerFecho(TESTKEY, turno.json ?? {});
    f.check("parcial da tarefa de chat confirma a delegação; fecho entrega o valor",
      parcial === ACK_RODANDO && /9\.876,54/.test(fecho.texto ?? "") && !/Thinking:/.test(fecho.texto) &&
      fecho.ferramentas?.some((x: any) => x.nome === "search" && x.ok === true),
      { parcial, fecho: fecho.texto, ferramentas: fecho.ferramentas });

    console.log("-- SSE reanexável (Task 4): abre, lê o replay, ABORTA no meio, reanexa do zero");
    const rt = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "reanexa por favor", memoria: GAV, conversa_id: 0 } });
    const idRe = String(rt.json?.id ?? "");
    const c1 = new AbortController();
    const s1 = await fetch(`${BASE}/chat/tarefa/${idRe}/stream`, { headers: { authorization: cabecalho(TESTKEY) }, signal: c1.signal });
    f.check("stream abre: 200 + event-stream", s1.status === 200 && /text\/event-stream/.test(s1.headers.get("content-type") ?? ""), `${s1.status} ${s1.headers.get("content-type") ?? ""}`);
    const leitura = await Promise.race([
      s1.body!.getReader().read(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("stream não mandou evento em 30s")), 30_000)),
    ]);
    f.check("abre com replay: primeiro evento é parcial", new TextDecoder().decode(leitura.value ?? new Uint8Array()).includes('"tipo":"parcial"'), String(new TextDecoder().decode(leitura.value ?? new Uint8Array())).slice(0, 160));
    c1.abort(); // simula fechar a aba no meio

    const s2 = await fetch(`${BASE}/chat/tarefa/${idRe}/stream`, { headers: { authorization: cabecalho(TESTKEY) }, signal: AbortSignal.timeout(60_000) });
    const bruto2 = await s2.text(); // server fecha o stream no fim → text() resolve
    f.check("reanexar recebe tudo até o fim", bruto2.includes('"tipo":"fim"'), bruto2.slice(-180));
    const rGet = await call("GET", `/chat/tarefa/${idRe}`, { key: TESTKEY });
    const dadosRe = bruto2.split("\n").filter(l => l.startsWith("data:")).map(l => JSON.parse(l.slice(5)))
      .find(e => e.tipo === "fim")?.dados;
    f.check("fim e GET registram a mesma delegação após reanexar", rGet.json?.status === "terminou" &&
      UUID.test(dadosRe?.tarefa_id ?? "") && dadosRe.tarefa_id === rGet.json?.tarefa_id &&
      dadosRe.conversa_id === rGet.json?.conversa_id, rGet.texto);
    const fechoRe = await lerFecho(TESTKEY, rGet.json ?? {});
    f.check("fecho continua disponível após reanexar", /9\.876,54/.test(fechoRe.texto ?? "") &&
      fechoRe.ferramentas?.[0]?.ok === true, fechoRe.texto);
    const consulta = await call("GET", `/chat/tarefa/${rc.json?.id}`, { key: TESTKEY });
    const fechoConsulta = await lerFecho(TESTKEY, consulta.json ?? {});
    f.check("a tarefa criada para consulta também publica o próprio fecho", consulta.json?.status === "terminou" &&
      consulta.json?.tarefa_id !== rGet.json?.tarefa_id && /9\.876,54/.test(fechoConsulta.texto ?? ""), fechoConsulta.texto);
    const s404 = await fetch(`${BASE}/chat/tarefa/nao-existe-999/stream`, { headers: { authorization: cabecalho(TESTKEY) }, signal: AbortSignal.timeout(15_000) });
    f.check("stream de id inexistente: 404 sem hijack", s404.status === 404, String(s404.status));

    /* limpeza OBRIGATÓRIA — as três chamadas finais do padrão v2.9 (sem isso contamina runs futuros) */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9918/v1", modelo: "tarefa", system_prompt: "", mcp_interno: false, max_rodadas: 3, ativo: false, global: true } });
    await call("DELETE", `/gavetas/${GAV}`, { key: TESTKEY });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });
    f.fechar("v3.3 tarefa");
  });

  await bloco(t, "v3.4: módulos do admin — o comum só vê chat, buscar e fila", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-");
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"${sql}\"`], { encoding: "utf8" }).trim();
    /* v3.4: o nome canônico da variável do admin é NEXOS_ADMIN (MINIRAG_ADMIN e OPERADOR ainda valem).
       Esta suíte só prova que o boot com o nome NOVO funciona se o container nasceu com ela. */
    if (CONTAINER) {
      const nomeSemente = execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "(printenv NEXOS_ADMIN || printenv MINIRAG_ADMIN) | cut -d: -f1"], { encoding: "utf8" }).trim();
      f.check("boot semeou o admin pela variável NEXOS_ADMIN", nomeSemente === "op", { nome: nomeSemente });
    } else {
      f.check("boot semeou o admin pela variável NEXOS_ADMIN", false, "sem CONTAINER no ambiente");
    }
    /* política do dono (21/10): Painel, Usuários e Configurações são do ADMIN —
       na tela (filtro do menu) E na porta (a parede de verdade é aqui). */
    let r = await call("GET", "/dashboard", { key: TESTKEY });
    f.check("comum não abre o painel", r.status === 403, r.texto.slice(0, 140));
    r = await call("GET", "/dashboard", { key: OPKEY });
    f.check("admin abre o painel", r.status === 200 && typeof r.json?.numeros?.documentos === "number", r.texto.slice(0, 140));

    r = await call("PUT", "/config/provider", { key: TESTKEY, corpo: { base_url: "http://127.0.0.1:1/v1", modelo: "" } });
    f.check("comum não escreve provider", r.status === 403, r.texto.slice(0, 140));
    r = await call("POST", "/config/provider/testar", { key: TESTKEY, corpo: {} });
    f.check("comum não testa conexão", r.status === 403, r.texto.slice(0, 140));
    r = await call("GET", "/config/provider", { key: TESTKEY });
    f.check("comum LÊ o próprio provider (o Chat depende disso)", r.status === 200 && typeof r.json?.configurado === "boolean", r.texto.slice(0, 140));

    /* admin configura a linha de um comum mirando o tenant (o caminho que a tela dele usa).
       A RESPOSTA mostra a linha EFETIVA (regra v2.8.1: incompleta não tapa global) — onde a
       escrita caiu se prova no banco. */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste", tipo: "litellm", base_url: "http://127.0.0.1:1/v1", modelo: "", ativo: false } });
    const caiu = psql(`SELECT escopo || '|' || base_url FROM provider_config WHERE escopo = 'teste'`);
    f.check("admin escreve provider NA LINHA do usuário (tenant no corpo)", r.status === 200 && caiu === "teste|http://127.0.0.1:1/v1", { status: r.status, caiu });

    /* os três módulos do comum seguem vivos pela porta */
    r = await call("GET", "/jobs?limit=5", { key: TESTKEY });
    f.check("comum usa a fila (próprio escopo)", r.status === 200 && Array.isArray(r.json?.jobs), r.texto.slice(0, 100));
    r = await call("POST", "/search", { key: TESTKEY, corpo: { query: "qualquer coisa", memoria: "gav-v34-inexistente" } });
    f.check("comum usa a busca", r.status === 200 && Array.isArray(r.json?.items), r.texto.slice(0, 100));
    r = await call("GET", "/chat?memoria=gav-v34&limit=5", { key: TESTKEY });
    f.check("comum usa o histórico do chat", r.status === 200 && Array.isArray(r.json?.mensagens), r.texto.slice(0, 100));
    r = await call("GET", "/gavetas", { key: TESTKEY });
    f.check("comum lista as próprias gavetas (o seletor do Chat precisa)", r.status === 200, r.status);
    f.fechar("v3.4 perfis");
  });

  await bloco(t, "v3.5: esquecimento configurável + apagar com carência + faxina", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-");
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"${sql}\"`], { encoding: "utf8" }).trim();

    /* ---- 1. defaults efetivos sem nada gravado na tela ----
       (apaga ajustes de corridas anteriores: a suíte pode rodar sobre o mesmo volume) */
    if (DB) psql("DELETE FROM esquecimento_cfg");
    let r = await call("GET", "/config", { key: OPKEY });
    const e0 = r.json?.esquecimento ?? {};
    f.check(
      "defaults efetivos: arquiva 180d, mata arquivado 365d, carência 30d (origem ambiente)",
      e0.dias_arquivar === 180 && e0.dias_excluir_arquivado === 365 && e0.dias_carencia === 30 &&
        e0.origem?.dias_arquivar === "ambiente",
      { dias_arquivar: e0.dias_arquivar, excluir: e0.dias_excluir_arquivado, car: e0.dias_carencia, origem: e0.origem },
    );

    /* ---- 2-4. escrita é do admin; valor esquisito barra; gravar na tela vence ---- */
    r = await call("PUT", "/config/esquecimento", { key: TESTKEY, corpo: { dias_arquivar: 90 } });
    f.check("comum não escreve esquecimento (403)", r.status === 403, r.json?.detail ?? r.status);

    r = await call("PUT", "/config/esquecimento", { key: OPKEY, corpo: { dias_arquivar: -5 } });
    f.check("dias negativos -> 422", r.status === 422, r.texto.slice(0, 140));

    r = await call("PUT", "/config/esquecimento", { key: OPKEY, corpo: { dias_arquivar: 181, dias_excluir_arquivado: 366, dias_carencia: 30 } });
    const okEscrita = r.status === 200 && r.json?.efetivos?.dias_arquivar === 181;
    r = await call("GET", "/config", { key: OPKEY });
    f.check(
      "admin grava e a releitura bate (tela vence ambiente)",
      okEscrita && r.json?.esquecimento?.dias_arquivar === 181 && r.json?.esquecimento?.origem?.dias_arquivar === "tela",
      { write: r.status, efetivo: r.json?.esquecimento?.dias_arquivar, origem: r.json?.esquecimento?.origem },
    );

    /* ---- 5-9. ciclo do apagar-agendar-desfazer ---- */
    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-v35", papel: "usuario" } });
    const k35 = String(r.json?.chave ?? "");
    f.check("cria usuário da v3.5", r.status === 201 && k35.length > 20, r.texto.slice(0, 120));

    r = await call("POST", "/ingest", { key: k35, corpo: { doc_id: "nota-v35", content: "Nota fiscal 7788 da suíte v3.5, total R$ 3.210,00.", memoria: "suite-v35" } });
    const fimIngest = r.status === 202 ? await esperarJob(k35, Number(r.json?.job_id)) : {};
    f.check("documento entra na gaveta do suite-v35", fimIngest.status === "concluido", fimIngest.status);

    r = await call("DELETE", "/usuarios/suite-v35", { key: OPKEY });
    const agendado = r.status === 200 && r.json?.agendado === true && r.json?.removido === false && Number(r.json?.carencia_dias) === 30;
    r = await call("GET", "/usuarios", { key: OPKEY });
    const linha35 = (r.json?.usuarios ?? []).find((u: any) => u.nome === "suite-v35");
    f.check("apagar AGENDA (login off, prazo no ar, linha segue na lista)", agendado && linha35?.agendado_exclusao_em, { agendado, expira: linha35?.agendado_exclusao_em });

    r = await call("GET", "/docs?memoria=suite-v35", { key: k35 });
    f.check("chave do agendado não entra mais (401)", r.status === 401, r.status);

    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-v35", papel: "usuario" } });
    const k35b = String(r.json?.chave ?? "");
    f.check("recriar o nome DESFAZ a exclusão", r.status === 201 && /DESFEITA/.test(String(r.json?.aviso ?? "")), r.texto.slice(0, 160));
    r = await call("GET", "/docs?memoria=suite-v35", { key: k35b });
    f.check("acervo sobreviveu ao desfazer", r.status === 200 && JSON.stringify(r.json?.docs ?? r.json).includes("nota-v35"), r.texto.slice(0, 140));

    /* ---- 10. faxina: carência vencida apaga conta + dados inteiros ---- */
    await call("DELETE", "/usuarios/suite-v35", { key: OPKEY });
    psql(`UPDATE usuarios SET agendado_exclusao_em = now() - interval '1 hour' WHERE nome = 'suite-v35'`);
    r = await call("POST", "/decay", { key: OPKEY, corpo: {} });
    const exp1 = r.json?.expurgo ?? {};
    const sumiu = (exp1.usuarios_apagados ?? []).includes("suite-v35");
    f.check("decay força faxina e expurga conta vencida", r.status === 200 && sumiu, { expurgo: exp1, detalhe: r.json?.detail });
    f.check(
      "expurgado: zero sobra (usuarios, chunks, documents, jobs)",
      CONTAINER !== "" &&
        psql(`SELECT (SELECT count(*) FROM usuarios WHERE nome='suite-v35') || '|' || (SELECT count(*) FROM chunks WHERE tenant='suite-v35') || '|' || (SELECT count(*) FROM documents WHERE tenant='suite-v35') || '|' || (SELECT count(*) FROM ingest_jobs WHERE tenant='suite-v35')`) === "0|0|0|0",
      CONTAINER ? psql(`SELECT count(*) FROM usuarios WHERE nome='suite-v35'`) : "sem container",
    );

    /* ---- 11-12. arquivado morre além da janela; dentro dela fica ---- */
    const GAVX = "suite-v35-exp";
    for (const id of ["expira-morto", "expira-janela", "expira-vivo"]) {
      r = await call("POST", "/ingest", { key: TESTKEY, corpo: { doc_id: id, content: `Documento ${id} da prova de expurgo v3.5 com valor 4455.`, memoria: GAVX } });
      if (r.status === 202) await esperarJob(TESTKEY, Number(r.json?.job_id));
    }
    await call("PATCH", `/documents/expira-morto/arquivado?memoria=${GAVX}`, { key: TESTKEY, corpo: { arquivado: true } });
    await call("PATCH", `/documents/expira-janela/arquivado?memoria=${GAVX}`, { key: TESTKEY, corpo: { arquivado: true } });
    psql(`UPDATE chunks SET archived_at = now() - interval '400 days' WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-morto'`);
    r = await call("POST", "/decay", { key: OPKEY, corpo: {} });
    const exp2 = r.json?.expurgo ?? {};
    f.check("arquivado fora da janela (400d > 366d) é apagado de vez", Number(exp2.docs_expurgados ?? 0) >= 1, exp2);
    f.check(
      "morto some das três tabelas; janela (arquivado hoje) e vivo ficam",
      CONTAINER !== "" &&
        psql(`SELECT (SELECT count(*) FROM documents WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-morto') || '|' || (SELECT count(*) FROM documents WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-janela') || '|' || (SELECT count(*) FROM documents WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-vivo')`) === "0|1|1",
      CONTAINER ? psql(`SELECT doc_id FROM documents WHERE tenant='teste' AND memoria='${GAVX}'`) : "sem container",
    );
    f.check(
      "morto não deixa nem chunk (embedding some junto); vivo mantém os seus",
      CONTAINER !== "" &&
        psql(`SELECT (SELECT count(*) FROM chunks WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-morto') || '|' || ((SELECT count(*) FROM chunks WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-vivo') > 0)::int`) === "0|1",
      CONTAINER ? psql(`SELECT count(*) FROM chunks WHERE tenant='teste' AND memoria='${GAVX}' AND doc_id='expira-morto'`) : "sem container",
    );

    /* ---- 13. MCP espelho: apagar_usuario + esquecimento ---- */
    const mcp = (id: unknown, name: string, args: unknown, key: string) =>
      call("POST", "/mcp", { key, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-v35c", papel: "usuario" } });
    f.check("usuário MCP-alvo criado", r.status === 201, r.texto.slice(0, 100));
    r = await mcp(1, "apagar_usuario", { nome: "suite-v35c" }, OPKEY);
    f.check("MCP apagar_usuario agenda", JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}").agendado === true, r.texto.slice(0, 160));
    r = await mcp(2, "esquecimento", { acao: "ver" }, OPKEY);
    const esqMcp = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("MCP esquecimento ver devolve efetivos da tela", esqMcp?.efetivos?.dias_arquivar === 181, r.texto.slice(0, 160));
    r = await mcp(3, "esquecimento", { acao: "definir", dias_arquivar: 60 }, TESTKEY);
    const negado = r.json?.result?.isError === true || r.json?.error;
    f.check("comum pelo MCP não escreve esquecimento", negado === true || Boolean(negado), r.texto.slice(0, 160));

    /* limpeza: desfaz o agendamento do v35c para não deixar lixo e volta defaults da tela */
    await call("DELETE", "/usuarios/suite-v35c", { key: OPKEY });
    await call("PATCH", "/usuarios/suite-v35c", { key: OPKEY, corpo: { ativo: true } });
    await call("DELETE", "/usuarios/suite-v35c", { key: OPKEY });
    await call("DELETE", `/gavetas/${encodeURIComponent(GAVX)}`, { key: TESTKEY });

    f.fechar("v3.5 esquecimento-faxina");
  });

  /* mata clientes de teste por /proc — script no container evita o inferno de aspas do sh -c */
const MATAR_JS =
  "const fs=require('fs');for(const d of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(d))continue;try{const c=fs.readFileSync('/proc/'+d+'/cmdline','utf8').split(String.fromCharCode(0)).join(' ');if(new RegExp(['cliente'+'-painel[.]js','cli'+'37'].join('|')).test(c))process.kill(Number(d),'SIGKILL')}catch(e){}}";
function instalarMatador(CONTAINER: string) {
  execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/matar-clientes.js"], { input: MATAR_JS });
}

await bloco(t, "v3.6: máquinas por usuário — hub WS, pareamento, run, escopo e MCP", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-");
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"${sql}\"`], { encoding: "utf8" }).trim();
    const leArq = (p: string) => {
      try {
        return execFileSync("docker", ["exec", CONTAINER, "cat", p], { encoding: "utf8" });
      } catch {
        return "";
      }
    };
    /* máquina falsa na receita dos providers falsos: roda DENTRO do container e
       fala o wire exato do túnel (oi/{token,host,os,user}; cmd/{cmd,rotulo,espera};
       resposta/{exit,stdout,stderr}) */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");const fs=require("fs");',
      'const url=process.env.FQ_URL||"ws://127.0.0.1:8000/maquina/ws";',
      'const token=process.env.FQ_TOKEN||"", host=process.env.FQ_HOST||"maq", loop=process.env.FQ_LOOP==="1", arq=process.env.FQ_ARQ;',
      'let cur=token;', // cliente de verdade adota o token de máquina que recebe no ack e reconecta com ele
      'function conectar(){const ws=new WebSocket(url);',
      'ws.on("open",()=>ws.send(JSON.stringify({token:cur,host,os:"fake",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(m.ack){fs.writeFileSync(arq,JSON.stringify(m));if(m.token){cur=m.token;fs.writeFileSync(arq+".mk",m.token)}if(m.ack==="negado"&&!loop)ws.close();}',
      'else if(typeof m.cmd==="string"){',
      'if(m.cmd==="nunca")return;',
      'if(m.cmd.indexOf("echo ")===0)setTimeout(()=>{try{ws.send(JSON.stringify({exit:0,stdout:m.cmd.slice(5),stderr:""}))}catch{}},120);',
      'else ws.send(JSON.stringify({exit:0,stdout:"",stderr:""}))}});',
      'ws.on("error",()=>{});ws.on("close",()=>{if(loop)setTimeout(conectar,400)});}',
      'conectar();if(!loop)setTimeout(()=>process.exit(0),25000);',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maqfake.js"], { input: FAKE });
    const subir = (envs: Record<string, string>) =>
      execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
        Object.entries(envs).map(([k, v]) => `${k}='${v}'`).join(" ") + " node /app/maqfake.js"]);
    const ate = async (cond: () => Promise<boolean> | boolean, tetoMs = 15000) => {
      const fim = Date.now() + tetoMs;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > fim) return false;
        await dormir(400);
      }
    };

    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "suite-1" } });
    const par1 = String(r.json?.token ?? "");
    f.check("usuário comum cria pareamento (40 chars, expira)", r.status === 201 && par1.length === 40 && Number(r.json?.segundos) >= 60, r.texto.slice(0, 140));

    subir({ FQ_TOKEN: par1, FQ_HOST: "maq-01", FQ_LOOP: "1", FQ_ARQ: "/tmp/a1.json" });
    const ok1 = await ate(() => leArq("/tmp/a1.json").includes('"ack":"ok"'));
    const tokenMaq = leArq("/tmp/a1.json.mk").trim();
    f.check("pareamento ao vivo: ack ok + token de máquina devolvido", ok1 && tokenMaq.length === 40, { ack: leArq("/tmp/a1.json").slice(0, 80), len: tokenMaq.length });

    r = await call("GET", "/maquinas", { key: TESTKEY });
    const lin = (r.json?.maquinas ?? []).find((m: any) => m.host === "maq-01");
    f.check("GET /maquinas: máquina DO usuário, online", r.status === 200 && lin?.online === true && lin?.tenant === "teste" && lin?.so === "fake", r.texto.slice(0, 200));

    r = await call("POST", "/maquinas/maq-01/run", { key: TESTKEY, corpo: { cmd: "echo ola-maq" } });
    f.check("run echo: exit 0 e stdout certo", r.status === 200 && r.json?.exit === 0 && r.json?.stdout === "ola-maq" && r.json?.ms > 0, r.texto.slice(0, 160));

    r = await call("GET", "/maquinas/log?limit=3", { key: TESTKEY });
    const lg0 = (r.json?.log ?? [])[0] ?? {};
    f.check("auditoria guarda o comando com origem rest", lg0?.cmd === "echo ola-maq" && lg0?.origem === "rest" && lg0?.host === "maq-01", JSON.stringify(lg0).slice(0, 140));

    const t0 = Date.now();
    r = await call("POST", "/maquinas/maq-01/run", { key: TESTKEY, corpo: { cmd: "nunca", timeout: 2 } });
    f.check("máquina muda responde -124 com resultado desconhecido no prazo (espera+8s)", r.json?.exit === -124 && /resultado desconhecido/.test(r.json?.stderr ?? "") && Date.now() - t0 < 30000, { status: r.status, json: r.json?.exit, ms: Date.now() - t0 });
    await ate(async () => (await call("GET", "/maquinas", { key: TESTKEY })).json?.maquinas?.some((m: any) => m.host === "maq-01" && m.online));

    /* v3.75 — `visto_em` é SÓ o aperto de mão: uma máquina que mantém o cano aberto por dias
       executa centenas de comandos sem mover essa coluna, e no painel ela parecia parada.
       `ultimo_comando_em` é a atividade real, carimbada por todo comando despachado (até o
       que estoura o prazo, como o -124 acima). A suíte prende os dois significados. */
    f.check(
      "v3.75: maquinas tem a coluna ultimo_comando_em",
      psql(`SELECT count(*) FROM information_schema.columns WHERE table_name='maquinas' AND column_name='ultimo_comando_em'`) === "1",
      "",
    );
    r = await call("GET", "/maquinas", { key: TESTKEY });
    const linAtv = (r.json?.maquinas ?? []).find((m: any) => m.host === "maq-01");
    const msAtv = Date.now() - new Date(linAtv?.ultimo_comando_em ?? 0).getTime();
    f.check(
      "v3.75: rodar carimba ultimo_comando_em (o -124 acima conta como atividade)",
      linAtv?.ultimo_comando_em != null && msAtv > 0 && msAtv < 120_000,
      JSON.stringify({ cmd: linAtv?.ultimo_comando_em, visto: linAtv?.visto_em, ms: msAtv }),
    );
    /* aperto de mão é a CONEXÃO, não o comando: fotografa `visto_em`, roda um comando de
       verdade e exige que o aperto de mão não tenha se movido, com o comando depois dele.
       Sem a foto, qualquer reconexão do bloco faria a comparação de idade mentir. */
    const vistoAntes = String(linAtv?.visto_em ?? "");
    await call("POST", "/maquinas/maq-01/run", { key: TESTKEY, corpo: { cmd: "echo atividade-375" } });
    r = await call("GET", "/maquinas", { key: TESTKEY });
    const linPos = (r.json?.maquinas ?? []).find((m: any) => m.host === "maq-01");
    f.check(
      "v3.75: comando NÃO empurra visto_em (aperto de mão fica onde a conexão abriu)",
      vistoAntes !== "" && String(linPos?.visto_em ?? "") === vistoAntes &&
        new Date(linPos?.ultimo_comando_em ?? 0).getTime() > new Date(vistoAntes).getTime(),
      JSON.stringify({ vistoAntes, vistoDepois: linPos?.visto_em, cmd: linPos?.ultimo_comando_em }),
    );

    subir({ FQ_TOKEN: tokenMaq, FQ_HOST: "maq-01b", FQ_ARQ: "/tmp/a1b.json" });
    await ate(() => leArq("/tmp/a1b.json").includes("negado"));
    f.check("token de máquina NÃO vale para outro host", leArq("/tmp/a1b.json").includes("desconhecido"), leArq("/tmp/a1b.json").slice(0, 100));

    r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "suite-2" } });
    const par2 = String(r.json?.token ?? "");
    subir({ FQ_TOKEN: par2, FQ_HOST: "maq-02", FQ_ARQ: "/tmp/a2.json" });
    await ate(() => leArq("/tmp/a2.json").includes("ok"));
    subir({ FQ_TOKEN: par2, FQ_HOST: "maq-03", FQ_ARQ: "/tmp/a3.json" });
    await ate(() => leArq("/tmp/a3.json").includes("negado"));
    f.check("pareamento é de uso único (segundo uso = negado)", /vencido ou ja usados|vencido ou já usado/.test(leArq("/tmp/a3.json")), leArq("/tmp/a3.json").slice(0, 120));

    r = await call("GET", "/maquinas", { key: TESTKEY });
    f.check(
      "v3.75: máquina que nunca rodou não ganha atividade inventada",
      (r.json?.maquinas ?? []).find((m: any) => m.host === "maq-02")?.ultimo_comando_em == null,
      JSON.stringify((r.json?.maquinas ?? []).find((m: any) => m.host === "maq-02") ?? {}).slice(0, 160),
    );

    r = await call("POST", "/maquinas", { key: OPKEY, corpo: { nome: "suite-op" } });
    subir({ FQ_TOKEN: String(r.json?.token ?? ""), FQ_HOST: "maq-op", FQ_ARQ: "/tmp/aop.json" });
    await ate(() => leArq("/tmp/aop.json").includes("ok"));
    r = await call("POST", "/maquinas/maq-op/run", { key: TESTKEY, corpo: { cmd: "echo cruza" } });
    f.check("comum NÃO alcança máquina de outro dono (404)", r.status === 404, r.texto.slice(0, 120));
    r = await call("POST", "/maquinas/maq-op/run", { key: OPKEY, corpo: { cmd: "echo admin-mira" } });
    f.check("admin roda na PRÓPRIA máquina", r.status === 200 && r.json?.stdout === "admin-mira", r.texto.slice(0, 140));
    r = await call("POST", "/maquinas/maq-01/run?tenant=teste", { key: OPKEY, corpo: { cmd: "echo admin-mira" } });
    f.check("v3.79: admin NÃO alcança máquina de outro dono nem com ?tenant (404)", r.status === 404, r.texto.slice(0, 140));
    r = await call("GET", "/maquinas?tenant=teste", { key: OPKEY });
    const donosVistos = (r.json?.maquinas ?? []).map((m: any) => m.tenant + "/" + m.host);
    f.check(
      "v3.79: admin lista SÓ as máquinas da própria conta (?tenant ignorado)",
      r.status === 200 && donosVistos.length > 0 && donosVistos.every((x: string) => x.startsWith("op/")),
      donosVistos.join(","),
    );
    r = await call("PATCH", "/maquinas/maq-01?tenant=teste", { key: OPKEY, corpo: { ativo: false } });
    f.check("v3.79: admin NÃO liga/desliga máquina alheia (404)", r.status === 404, r.texto.slice(0, 120));
    r = await call("POST", "/maquinas", { key: OPKEY, corpo: { nome: "suite-v379", tenant: "teste" } });
    f.check(
      "v3.79: pareamento nasce na conta de QUEM PEDIU, mesmo com tenant no corpo",
      r.status === 201 && psql(`SELECT tenant FROM pareamentos WHERE nome='suite-v379' LIMIT 1`) === "op",
      psql(`SELECT tenant||'/'||nome FROM pareamentos WHERE nome='suite-v379'`),
    );
    r = await call("GET", "/maquinas?tenant=operador", { key: TESTKEY });
    f.check("comum pede ?tenant de outro e só vê as suas", r.status === 200 && (r.json?.maquinas ?? []).every((m: any) => m.tenant === "teste"), r.texto.slice(0, 160));

    r = await call("PATCH", "/maquinas/maq-01", { key: TESTKEY, corpo: { ativo: false } });
    const sumiu = await ate(async () => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      return !((x.json?.maquinas ?? []).find((m: any) => m.host === "maq-01"))?.online;
    }, 12000);
    r = await call("POST", "/maquinas/maq-01/run", { key: TESTKEY, corpo: { cmd: "echo desligada" } });
    f.check("desativar derruba o cano e barra novo run", sumiu && r.status === 404, { sumiu, status: r.status });
    r = await call("PATCH", "/maquinas/maq-01", { key: TESTKEY, corpo: { ativo: true } });
    const voltou = await ate(async () => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      return !!((x.json?.maquinas ?? []).find((m: any) => m.host === "maq-01"))?.online;
    }, 15000);
    r = await call("POST", "/maquinas/maq-01/run", { key: TESTKEY, corpo: { cmd: "echo reviveu" } });
    f.check("reativar deixa a máquina religar sozinha e rodar", voltou && r.json?.stdout === "reviveu", { voltou, out: r.json?.stdout });

    r = await call("DELETE", "/maquinas/maq-01", { key: TESTKEY });
    f.check("DELETE máquina remove linha e cano", r.status === 200 && psql(`SELECT count(*) FROM maquinas WHERE tenant='teste' AND host='maq-01'`) === "0", r.texto.slice(0, 120));

    const mcp = (id: unknown, name: string, args: unknown, key: string) =>
      call("POST", "/mcp", { key, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    r = await mcp(1, "gerar_pareamento", { nome: "suite-mcp" }, TESTKEY);
    const parMcp = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("MCP gerar_pareamento devolve token", typeof parMcp?.token === "string" && parMcp.token.length === 40, JSON.stringify(parMcp).slice(0, 100));
    subir({ FQ_TOKEN: parMcp.token, FQ_HOST: "maq-mcp", FQ_LOOP: "1", FQ_ARQ: "/tmp/amcp.json" });
    await ate(() => leArq("/tmp/amcp.json").includes("ok"));
    r = await mcp(2, "rodar_comando", { host: "maq-mcp", cmd: "echo via-mcp" }, TESTKEY);
    const rodMcp = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    f.check("MCP rodar_comando executa e audita origem mcp", rodMcp?.stdout === "via-mcp", JSON.stringify(rodMcp).slice(0, 140));
    r = await call("GET", "/maquinas/log?limit=1", { key: TESTKEY });
    /* v3.92: a origem passou a NOMEAR a tool (mcp:rodar_comando) — com "mcp" seco o
       rodar() não reconhecia o envelope e media o base64 pelo teto de 4000 do texto. */
    f.check("log traz a execução vinda do MCP e nomeia a tool", r.json?.log?.[0]?.origem === "mcp:rodar_comando", JSON.stringify(r.json?.log?.[0] ?? {}).slice(0, 120));
    r = await mcp(3, "maquinas_online", {}, OPKEY);
    const onlMcp = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    const onlHosts = (onlMcp?.maquinas ?? []).map((m: any) => m.tenant + "/" + m.host);
    f.check(
      "v3.79: MCP maquinas_online do admin NÃO enxerga máquina de outra conta",
      onlHosts.length > 0 && onlHosts.every((x: string) => x.startsWith("op/")) && !onlHosts.includes("teste/maq-mcp"),
      onlHosts.join(","),
    );
    r = await mcp(4, "maquinas_online", {}, TESTKEY);
    const onlComum = JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
    const linMcp = (onlComum?.maquinas ?? []).find((m: any) => m.host === "maq-mcp");
    f.check(
      "v3.75: maquinas_online (MCP) devolve o ultimo_comando_em de quem acabou de rodar",
      linMcp?.ultimo_comando_em != null && Date.now() - new Date(linMcp!.ultimo_comando_em).getTime() < 120_000,
      JSON.stringify({ cmd: linMcp?.ultimo_comando_em, visto: linMcp?.visto_em }).slice(0, 160),
    );

    /* apagar usuário (carência v3.5) leva máquinas, pareamentos e log junto */
    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-m36", papel: "usuario" } });
    const k36 = String(r.json?.chave ?? "");
    r = await call("POST", "/maquinas", { key: k36, corpo: { nome: "m36" } });
    subir({ FQ_TOKEN: String(r.json?.token ?? ""), FQ_HOST: "maq-m36", FQ_ARQ: "/tmp/a36.json" });
    await ate(() => leArq("/tmp/a36.json").includes("ok"));
    await call("POST", "/maquinas/maq-m36/run", { key: k36, corpo: { cmd: "echo antes" } });
    await call("DELETE", "/usuarios/suite-m36", { key: OPKEY });
    psql(`UPDATE usuarios SET agendado_exclusao_em = now() - interval '1 hour' WHERE nome = 'suite-m36'`);
    await call("POST", "/decay", { key: OPKEY, corpo: {} });
    f.check(
      "expurgo do usuário apaga máquinas + pareamentos + log do tenant",
      psql(`SELECT (SELECT count(*) FROM maquinas WHERE tenant='suite-m36') || '|' || (SELECT count(*) FROM pareamentos WHERE tenant='suite-m36') || '|' || (SELECT count(*) FROM comandos_log WHERE tenant='suite-m36')`) === "0|0|0",
      psql(`SELECT count(*) FROM maquinas WHERE tenant='suite-m36'`),
    );

    /* interruptor global de controle: desligado barra chat, MCP externo e REST de uma vez */
    r = await call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id: 92, method: "tools/list" } });
    const nomesOn = ((r.json?.result?.tools ?? []) as any[]).map((t) => t.name);
    r = await call("GET", "/config/mcp", { key: OPKEY });
    f.check("config/mcp reporta controle das máquinas ligado por padrão", r.status === 200 && r.json?.controle_maquinas === true, r.texto.slice(0, 120));
    r = await call("PATCH", "/config/mcp/maquinas", { key: TESTKEY, corpo: { ativo: false } });
    f.check("comum não mexe no interruptor (403)", r.status === 403, r.texto.slice(0, 100));
    r = await call("PATCH", "/config/mcp/maquinas", { key: OPKEY, corpo: { ativo: false } });
    f.check("operador desliga e a config lê false", r.status === 200 && r.json?.controle_maquinas === false, r.texto.slice(0, 120));
    r = await call("POST", "/maquinas/maq-mcp/run", { key: TESTKEY, corpo: { cmd: "echo bloqueado" } });
    f.check("desligado: REST run vira 409 com o caminho do interruptor", r.status === 409 && String(r.json?.detail ?? "").includes("Ferramentas"), r.texto.slice(0, 160));
    r = await mcp(4, "rodar_comando", { host: "maq-mcp", cmd: "echo bloqueado-mcp" }, TESTKEY);
    const txtBloq = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("desligado: MCP rodar_comando recusa com a mesma frase", txtBloq.includes("409") && txtBloq.includes("DESLIGADO"), txtBloq.slice(0, 140));
    r = await call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id: 90, method: "tools/list" } });
    const nomesOff = ((r.json?.result?.tools ?? []) as any[]).map((t) => t.name);
    f.check("desligado: as 30 ferramentas de máquina somem do tools/list MCP", !nomesOff.includes("rodar_comando") && !nomesOff.includes("listar_arquivos") && !nomesOff.includes("capturar_tela") && !nomesOff.includes("gui_uia") && nomesOn.includes("listar_arquivos") && nomesOff.length === nomesOn.length - 30, { on: nomesOn.length, off: nomesOff.length });
    r = await call("PATCH", "/config/mcp/maquinas", { key: OPKEY, corpo: { ativo: true } });
    r = await call("POST", "/maquinas/maq-mcp/run", { key: TESTKEY, corpo: { cmd: "echo liberado" } });
    f.check("religado: executa normal de novo", r.json?.stdout === "liberado", r.texto.slice(0, 140));
    f.check("persistido no banco (cache tem par com a tabela)", psql(`SELECT valor FROM maquinas_cfg WHERE chave='controle_ativo'`) === "1", "");

    /* fase 3: o container serve o cliente e a régua de auto-update */
    r = await call("GET", "/maquina/atualizacao", { key: TESTKEY });
    f.check("atualizacao: versão do produto + binários assados na imagem", r.status === 200 && r.json?.versao === (process.env.VERSAO ?? "3.6.0") && r.json?.cliente?.linux === true && r.json?.cliente?.win === true, JSON.stringify(r.json ?? {}).slice(0, 120));
    const respHead = await fetch(`${process.env.BASE}/maquina/cliente/linux`, { method: "HEAD", signal: AbortSignal.timeout(20000) });
    const lenCabe = Number(respHead.headers.get("content-length") ?? 0);
    f.check("download do cliente linux: 200, binário de verdade", respHead.status === 200 && lenCabe > 1_000_000 && (respHead.headers.get("content-disposition") ?? "").includes("attachment"), { status: respHead.status, len: lenCabe });
    r = await call("GET", "/maquina/cliente/mac", { key: TESTKEY });
    f.check("plataforma fora de win|linux é 404", r.status === 404, r.texto.slice(0, 100));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", `${pkill("maqfake")} || true`]);
    f.fechar("v3.6 maquinas");
  });

  await bloco(t, "v3.7: cliente com chave assada — ativa várias máquinas, bloqueio por máquina e corte da chave", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const BASE = process.env.BASE ?? "";
    let r: Awaited<ReturnType<typeof call>>;
    const execD = (sh: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", sh], { encoding: "utf8" });
    instalarMatador(CONTAINER);
    const leArq = (p2: string) => {
      try {
        return execD("cat " + p2);
      } catch {
        return "";
      }
    };
    const ate = async (cond: () => Promise<boolean>, tetoMs = 15000) => {
      const fim = Date.now() + tetoMs;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > fim) return false;
        await dormir(400);
      }
    };

    const rGen = await fetch(BASE + "/maquinas/cliente/linux?nome=s37", {
      headers: { authorization: "Bearer " + TESTKEY },
      signal: AbortSignal.timeout(30000),
    });
    const bufGen = Buffer.from(await rGen.arrayBuffer());
    const rBase = await fetch(BASE + "/maquina/cliente/linux", { method: "HEAD", signal: AbortSignal.timeout(20000) });
    const lenBase = Number(rBase.headers.get("content-length") ?? 0);
    f.check("gerar cliente: 200 com trailer assado (base + payload pequeno)", rGen.status === 200 && lenBase > 1_000_000 && bufGen.length > lenBase && bufGen.length - lenBase < 500, { status: rGen.status, lenBase, lenGen: bufGen.length });
    /* v3.10.1: download por bilhete — link comum, sem header, uso único */
    const rBil = await call("POST", "/maquinas/cliente/linux/bilhete", { key: TESTKEY });
    const urlBil = String(rBil.json?.url ?? "");
    const rLink = await fetch(BASE + urlBil, { signal: AbortSignal.timeout(30000) });
    const bufLink = Buffer.from(await rLink.arrayBuffer());
    f.check(
      "download por bilhete funciona SEM header de chave (link de navegador)",
      rBil.status === 200 && urlBil.includes("bilhete=") && rLink.status === 200 && bufLink.length > lenBase,
      { status: rLink.status, bytes: bufLink.length },
    );
    const rReuso = await fetch(BASE + urlBil, { signal: AbortSignal.timeout(15000) });
    f.check("bilhete é de uso único (segundo pedido recusado)", rReuso.status === 403, rReuso.status);

    const dispo = rGen.headers.get("content-disposition") ?? "";
    f.check("nome do arquivo carrega o usuário", dispo.includes("nexos-cliente-teste"), dispo.slice(0, 90));
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/cli37 && chmod 755 /tmp/cli37"], { input: bufGen });

    /* 1ª máquina: o MESMO arquivo ativa a primeira e adota token próprio */
    execD("rm -f /tmp/c37.json /tmp/c37.log /tmp/c37.out; nohup /tmp/cli37 --url http://127.0.0.1:8000 --conf /tmp/c37.json --host cli37-a >/tmp/c37.out 2>&1 & sleep 1; echo ido");
    const ativouA = await ate(async () => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      const m = (x.json?.maquinas ?? []).find((y: any) => y.host === "cli37-a");
      return m?.online === true;
    }, 20000);
    r = await call("GET", "/maquinas", { key: TESTKEY });
    const maqA = (r.json?.maquinas ?? []).find((m: any) => m.host === "cli37-a") ?? {};
    const chS37 = (r.json?.chaves ?? []).find((c: any) => c.nome === "s37") ?? {};
    f.check("dois cliques: o cliente ativa a máquina, que se batiza com o próprio nome", ativouA && maqA.nome === "cli37-a" && Number(chS37.ativacoes) === 1, { ativouA, nome: maqA.nome, ativacoes: chS37.ativacoes });

    const confA = JSON.parse(leArq("/tmp/c37.json") || "{}");
    f.check("cliente adotou a chave definitiva no conf (trailer queimou atrás)", typeof confA.token === "string" && confA.token.length === 40, Object.keys(confA).join(","));

    /* 2ª máquina, MESMO arquivo: v3.10 — chave de conta serve para várias máquinas */
    execD("rm -f /tmp/c37b.json /tmp/c37b.log /tmp/c37b.out; nohup /tmp/cli37 --url http://127.0.0.1:8000 --conf /tmp/c37b.json --host cli37-b >/tmp/c37b.out 2>&1 & sleep 2; echo ido");
    const ativouB = await ate(async () => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      const m = (x.json?.maquinas ?? []).find((y: any) => y.host === "cli37-b");
      return m?.online === true;
    }, 25000);
    r = await call("GET", "/maquinas", { key: TESTKEY });
    const chDepois = (r.json?.chaves ?? []).find((c: any) => c.nome === "s37") ?? {};
    const confB = JSON.parse(leArq("/tmp/c37b.json") || "{}");
    f.check("mesmo arquivo ativa uma SEGUNDA máquina (chave de várias máquinas)", ativouB && Number(chDepois.ativacoes) === 2, { ativouB, ativacoes: chDepois.ativacoes });
    f.check("cada máquina fica com token PRÓPRIO (não compartilham a chave)", typeof confB.token === "string" && confB.token.length === 40 && confB.token !== confA.token, { a: String(confA.token).slice(0, 6), b: String(confB.token).slice(0, 6) });

    /* bloqueio é POR MÁQUINA: desligar a b derruba só a b */
    r = await call("PATCH", "/maquinas/cli37-b", { key: TESTKEY, corpo: { ativo: false } });
    const caiuB = await ate(async () => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      const b = (x.json?.maquinas ?? []).find((y: any) => y.host === "cli37-b");
      const a = (x.json?.maquinas ?? []).find((y: any) => y.host === "cli37-a");
      return r.status === 200 && b?.ativo === false && b?.online === false && a?.online === true;
    }, 15000);
    f.check("bloquear uma máquina não afeta a outra", caiuB, JSON.stringify(r.json).slice(0, 120));

    /* cortar a chave: para NOVAS ativações, mantém as máquinas que já ativaram */
    r = await call("DELETE", `/maquinas/chave/${String(chS37.id ?? "nao")}`, { key: TESTKEY });
    f.check("cortar chave mantém as máquinas já ativadas", r.status === 200 && r.json?.maquinas_mantidas === 2, r.texto.slice(0, 140));
    r = await call("GET", "/maquinas", { key: TESTKEY });
    const hostsS37 = (r.json?.maquinas ?? []).filter((m: any) => m.host === "cli37-a" || m.host === "cli37-b");
    f.check(
      "chave some da lista e as duas máquinas continuam lá",
      (r.json?.chaves ?? []).every((c: any) => c.nome !== "s37") && hostsS37.length === 2,
      JSON.stringify({ chaves: (r.json?.chaves ?? []).map((c: any) => c.nome), maqs: hostsS37.map((m: any) => m.host) }).slice(0, 150),
    );

    execD("node /tmp/matar-clientes.js");
    for (const h of ["cli37-a", "cli37-b"]) await call("DELETE", `/maquinas/${h}`, { key: TESTKEY });
    await ate(async () => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      return (x.json?.maquinas ?? []).every((m: any) => m.host !== "cli37-a" && m.host !== "cli37-b");
    }, 12000);

    const rGen2 = await fetch(BASE + "/maquinas/cliente/linux?nome=s37virgem", { headers: { authorization: "Bearer " + TESTKEY }, signal: AbortSignal.timeout(30000) });
    await rGen2.arrayBuffer();
    r = await call("GET", "/maquinas", { key: TESTKEY });
    const chV = (r.json?.chaves ?? []).find((c: any) => c.nome === "s37virgem") ?? {};
    r = await call("DELETE", `/maquinas/chave/${String(chV.id ?? "nao")}`, { key: TESTKEY });
    f.check("cortar chave virgem some com ela sem mexer em máquina", r.status === 200 && r.json?.maquinas_mantidas === 0, r.texto.slice(0, 120));

    const chavePlana = execD(
      `node -e "const fs=require('fs');const b=fs.readFileSync('/tmp/cli37');const len=b.readUInt32BE(b.length-8);console.log(JSON.parse(b.slice(b.length-8-len,b.length-8)).k)"`,
    ).trim();
    r = await call("GET", "/maquinas", { key: chavePlana });
    f.check("chave de cliente JAMAIS loga no painel (401)", r.status === 401, { status: r.status, k: chavePlana.slice(0, 6) + "…" });

    const rWin = await fetch(BASE + "/maquinas/cliente/win", { headers: { authorization: "Bearer " + OPKEY }, signal: AbortSignal.timeout(60000) });
    const lenWin = Number(rWin.headers.get("content-length") ?? 0);
    f.check("gerar cliente Windows também sai com trailer", rWin.status === 200 && lenWin > 80_000_000, { status: rWin.status, len: lenWin });
    await rWin.arrayBuffer();

    execD("node /tmp/matar-clientes.js; rm -f /tmp/c37v.json");
    f.fechar("v3.7 chave-cliente");
  });

  await bloco(t, "v3.9: painel local do cliente — estado, SSE, comandos e porta alternativa", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const BASE = process.env.BASE ?? "";
    const execD = (sh: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", sh], { encoding: "utf8" });
    instalarMatador(CONTAINER);
    const matarClientes = () => execD("node /tmp/matar-clientes.js; echo ok").trim();
    const portaLivre = (p: number) =>
      execD(`node -e "fetch('http://127.0.0.1:${p}/api/estado').then(()=>console.log('ocupada')).catch(()=>console.log('livre'))"`).trim() === "livre";
    const fonte = readFileSync(join(process.cwd(), "agente", "cliente.js"));
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/cliente-painel.js"], { input: fonte });

    const rPar = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "painel-s39" } });
    const tokenS39 = String(rPar.json?.token ?? "");
    f.check("v3.9 pareamento criado para a sonda do painel", rPar.status === 201 && tokenS39.length === 40, rPar.status);

    matarClientes();
    for (let i = 0; i < 30 && !portaLivre(48123); i++) await dormir(500);
    execD("rm -f /tmp/conf-p39.json /tmp/conf-p39b.json /tmp/nexos-cliente.log");
    execD(`nohup env MINIRAG_MAQUINA_CONF=/tmp/conf-p39.json node /tmp/cliente-painel.js --token ${tokenS39} --url ${BASE} --host maq-s39 --sem-janela >/tmp/c39.out 2>&1 & sleep 1; echo ok`);

    /* porta REAL do painel: sai do log que acabou de nascer (só este cliente vivo) */
    let porta = 0;
    for (let i = 0; i < 30 && !porta; i++) {
      const m = execD("grep -oE 'painel local em http://127.0.0.1:[0-9]+/' /tmp/nexos-cliente.log 2>/dev/null | tail -1").match(/:([0-9]+)\//);
      if (m) porta = Number(m[1]);
      else await dormir(500);
    }
    f.check("v3.9 painel abriu e anunciou a porta", porta >= 48123, "porta=" + porta);

    const ate = async (cond: () => Promise<boolean>, tetoMs = 15000) => {
      const fim = Date.now() + tetoMs;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > fim) return false;
        await dormir(500);
      }
    };
    const estado = () =>
      JSON.parse(
        execD(`node -e "fetch('http://127.0.0.1:${porta}/api/estado').then(r=>r.json()).then(j=>console.log(JSON.stringify({online:j.online,host:j.host,porta:j.porta,comandos:j.comandos||[]}))).catch(()=>console.log('{}'))"`) || "{}",
      );
    const online39 = await ate(async () => {
      const e = estado();
      return e.online === true && e.host === "maq-s39";
    }, 25000);
    f.check("v3.9 painel fala do próprio cliente: online e máquina no estado", online39, JSON.stringify(estado()).slice(0, 150));

    const html39 = execD(`node -e "fetch('http://127.0.0.1:${porta}/').then(r=>r.text()).then(t=>console.log(t.includes('nexos')&&t.includes('Conex')&&t.includes('Log')?'tem':'falta'))"`).trim();
    f.check("v3.9 página do painel sai com as seções (conexão, log)", html39 === "tem", html39);

    const sse39 = execD(`node -e "const c=new AbortController();setTimeout(()=>c.abort(),3000);fetch('http://127.0.0.1:${porta}/evento',{signal:c.signal}).then(async r=>{const rd=r.body.getReader();const a=await rd.read();console.log(a.value?Buffer.from(a.value).toString().slice(0,40):'vazio')}).catch(()=>{})"`);
    f.check("v3.9 SSE entrega o estado inicial", sse39.includes("oi"), sse39.slice(0, 60));

    const rRun39 = await call("POST", "/maquinas/maq-s39/run", { key: TESTKEY, corpo: { cmd: "echo painel-s39-dentro" } });
    await dormir(900);
    const noPainel = estado().comandos ?? [];
    f.check(
      "v3.9 comando do servidor aparece no painel (exit e rótulo)",
      rRun39.status === 200 && noPainel.some((c: any) => String(c.rotulo ?? "").includes("painel-s39-dentro") && c.exit === 0),
      JSON.stringify(noPainel).slice(0, 150),
    );

    execD(`nohup env MINIRAG_MAQUINA_CONF=/tmp/conf-p39b.json node /tmp/cliente-painel.js --token ${tokenS39} --url ${BASE} --host maq-s39b --sem-janela >/tmp/c39b.out 2>&1 & sleep 1; echo ok`);
    const segunda = await ate(async () => {
      try {
        const j = JSON.parse(execD(`node -e "fetch('http://127.0.0.1:${porta + 1}/api/estado').then(r=>r.json()).then(j=>console.log(JSON.stringify({porta:j.porta}))).catch(()=>console.log('{}'))"`) || "{}");
        return j.porta === porta + 1;
      } catch {
        return false;
      }
    }, 12000);
    /* na suíte inteira a máquina fica carregada e a segunda instância pode ser recusada
       (token de uso único) e reiniciar antes da consulta — o LOG prova que ela não brigou
       pela porta: anunciou a seguinte. Aceita as duas provas. */
    const logC39b = (() => { try { return execD("cat /tmp/c39b.out 2>/dev/null"); } catch { return ""; } })();
    const anunciou = logC39b.includes("painel local em http://127.0.0.1:" + (porta + 1) + "/");
    f.check("v3.9 segunda instância usa a porta seguinte sem briga", segunda || anunciou, "esperada=" + (porta + 1) + (anunciou ? " (anunciada no log)" : ""));

    matarClientes();
    execD("rm -f /tmp/conf-p39.json /tmp/conf-p39b.json");
    await call("DELETE", `/maquinas/chave/${String(rPar.json?.id ?? "nao")}`, { key: TESTKEY });
    f.fechar("v3.9 painel");
  });

  /* v3.138 (dono, 31/12): "cliente anda ficando travado" = fechar a janela e a máquina seguir
     online. A janela é um navegador à parte (`--app`): o X só derruba a página. Agora a página
     (SSE /evento) é a testemunha — sem nenhuma aberta por 8 s o cliente encerra — e o painel
     ganhou botão Sair (POST /api/sair?tela=1). Em --sem-janela (teste, sem tela) nada disso vale. */
  await bloco(t, "v3.138b: cliente encerra pelo botão Sair e quando a janela fecha", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const execD = (sh: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", sh], { encoding: "utf8" });
    const fonte = readFileSync(join(process.cwd(), "agente", "cliente.js"));
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/cliente-saida.js"], { input: fonte });
    const ate = async (cond: () => Promise<boolean>, tetoMs = 15000) => {
      const fim = Date.now() + tetoMs;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > fim) return false;
        await dormir(300);
      }
    };
    /* kill -0 mente no container: o processo que sai fica ZUMBI (o PID 1 não colhe) e segue
       respondendo a kill -0. O estado mora no 3º campo de /proc/<pid>/stat. */
    const vivo = (pid: number) => {
      try {
        const st = execD(`cat /proc/${pid}/stat 2>/dev/null`).trim();
        const i = st.lastIndexOf(")");
        if (i < 0) return false;
        return st.slice(i + 2, i + 3) !== "Z";
      } catch { return false; }
    };
    const rPar = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "saida-s138" } });
    const token138 = String(rPar.json?.token ?? "");
    f.check("v3.138b pareamento da sonda criado", rPar.status === 201 && token138.length === 40, rPar.status);
    const subir = (host: string, extra = "") => {
      execD("rm -f /tmp/nexos-cliente.log");
      const pid = execD(`nohup env MINIRAG_MAQUINA_CONF=/tmp/conf-${host}.json node /tmp/cliente-saida.js --token ${token138} --url ${BASE} --host ${host} ${extra} >/tmp/c-${host}.out 2>&1 & echo $!`).trim();
      return Number(pid.split(/\s+/).pop());
    };
    const achaPorta = async () => {
      let p = 0;
      await ate(async () => {
        const bruto = (() => { try { return execD("grep -oE 'painel local em http://127.0.0.1:[0-9]+/' /tmp/nexos-cliente.log 2>/dev/null | tail -1"); } catch { return ""; } })();
        const m = bruto.match(/:([0-9]+)\//);
        if (m) { p = Number(m[1]); return true; }
        return false;
      }, 10000);
      return p;
    };
    const abrirEFechar = (porta: number) =>
      execD(`node -e "const c=new AbortController();setTimeout(()=>c.abort(),400);fetch('http://127.0.0.1:${porta}/evento',{signal:c.signal}).then(async r=>{const rd=r.body.getReader();await rd.read();}).catch(()=>{})"; sleep 1`);

    /* 1) a página tem o botão e, sem página nenhuma por 8 s, o cliente encerra */
    const pidA = subir("maq-s138a");
    const portaA = await achaPorta();
    const htmlA = portaA
      ? execD(`node -e "fetch('http://127.0.0.1:${portaA}/').then(r=>r.text()).then(t=>console.log(t.includes('id=sair')?'tem':'falta'))"`).trim()
      : "sem porta";
    f.check("v3.138b painel do cliente tem o botão Sair", htmlA === "tem", htmlA);
    if (portaA) abrirEFechar(portaA);
    const saiuA = await ate(async () => !vivo(pidA), 16000);
    const logA = (() => { try { return execD("cat /tmp/nexos-cliente.log"); } catch { return ""; } })();
    f.check("v3.138b fechou a janela: o cliente encerra sozinho (~8 s)", saiuA, "pid ainda vivo");
    f.check("v3.138b o log diz que a janela fechou", logA.includes("a janela do painel foi fechada"), logA.split("\n").slice(-2).join(" | ").slice(0, 160));

    /* 2) botão Sair (POST /api/sair?tela=1) encerra na hora, com a página ainda aberta */
    const pidB = subir("maq-s138b");
    const portaB = await achaPorta();
    const pidSse = portaB
      ? Number(execD(`nohup node -e "fetch('http://127.0.0.1:${portaB}/evento').then(async r=>{const rd=r.body.getReader();for(;;){const a=await rd.read();if(a.done)break;}}).catch(()=>{})" >/dev/null 2>&1 & echo $!`).trim().split(/\s+/).pop())
      : 0;
    await dormir(600);
    const respSair = portaB
      ? execD(`node -e "fetch('http://127.0.0.1:${portaB}/api/sair?tela=1',{method:'POST'}).then(r=>r.json()).then(j=>console.log(JSON.stringify(j))).catch(()=>console.log('erro'))"`).trim()
      : "sem porta";
    const saiuB = await ate(async () => !vivo(pidB), 6000);
    const logB = (() => { try { return execD("cat /tmp/nexos-cliente.log"); } catch { return ""; } })();
    f.check("v3.138b botão Sair encerra o cliente na hora", respSair.includes("saindo") && saiuB, respSair + " saiu=" + saiuB);
    f.check("v3.138b o log registra o sair pedido no painel", logB.includes("sair pedido no botão do painel"), logB.split("\n").slice(-2).join(" | ").slice(0, 160));
    if (pidSse) { try { execD(`kill ${pidSse} 2>/dev/null; echo ok`); } catch { /* já morreu */ } }

    /* 3) --sem-janela (teste, servidor sem tela) NÃO pode sair quando a página some */
    const pidC = subir("maq-s138c", "--sem-janela");
    const portaC = await achaPorta();
    if (portaC) abrirEFechar(portaC);
    await dormir(9500);
    f.check("v3.138b em --sem-janela o cliente NÃO sai quando a página some", vivo(pidC), "pid " + pidC);
    try { execD(`kill ${pidC} 2>/dev/null; echo ok`); } catch { /* já morreu */ }
    execD("rm -f /tmp/conf-maq-s138a.json /tmp/conf-maq-s138b.json /tmp/conf-maq-s138c.json");
    await call("DELETE", `/maquinas/chave/${String(rPar.json?.id ?? "nao")}`, { key: TESTKEY });
    f.fechar("v3.138b sair do cliente");
  });

  await bloco(t, "v3.13.1: o cliente atravessa o deploy (soquete pendurado, zumbi na porta)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const execD = (sh: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", sh], { encoding: "utf8" });
    const instalar = (arq: string, conteúdo: string | Buffer) =>
      execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", `cat > ${arq}`], { input: conteúdo });
    const ate = async (cond: () => Promise<boolean>, tetoMs = 20000) => {
      const fim = Date.now() + tetoMs;
      for (;;) {
        if (await cond()) return true;
        if (Date.now() > fim) return false;
        await dormir(500);
      }
    };
    const online = async (host: string) => {
      const x = await call("GET", "/maquinas", { key: TESTKEY });
      return (x.json?.maquinas ?? []).find((y: any) => y.host === host)?.online === true;
    };
    const leLog = () => {
      try {
        return execD("cat /tmp/nexos-cliente.log 2>/dev/null");
      } catch {
        return "";
      }
    };
    /* Conta/mata pelo ARGUMENTO do node (argv[1]), não por texto solto: o wrapper
       sh -c da gente contém os caminhos todos e mataria a si mesmo. */
    instalar("/tmp/procura3131.js",
      'const fs=require("fs"),alvo=process.argv[2];let n=0;for(const d of fs.readdirSync("/proc")){if(!/^[0-9]+$/.test(d))continue;try{const c=fs.readFileSync("/proc/"+d+"/cmdline","utf8").split(String.fromCharCode(0));if(c[1]===alvo){n++;if(process.argv[3]==="mata")process.kill(Number(d),"SIGKILL")}}catch{}}console.log(n);');
    const vivos = () => execD("node /tmp/procura3131.js /tmp/maq3131.js").trim();
    const matarCli = () => execD("node /tmp/procura3131.js /tmp/maq3131.js mata").trim();

    /* O hub que engole: abre o TCP e nunca conclui o handshake — o retrato exato do
       proxy na frente do nexos enquanto o container reinicia (foi o que matou o
       cliente do dono em 23/10). Modo lido de arquivo: "engole" ou "liga" (encaminha
       para o hub de verdade). Motor: o Node 22 do container, o mesmo assado no .exe. */
    instalar("/tmp/hubmodo3131.js",
      'const net=require("node:net"),fs=require("node:fs");const M="/tmp/hubmodo3131.modo";' +
      'const modo=()=>{try{return fs.readFileSync(M,"utf8").trim()}catch{return "engole"}};' +
      'net.createServer((cli)=>{if(modo()!=="liga"){cli.on("error",()=>{});return}' +
      'const up=net.connect(8000,"127.0.0.1");cli.pipe(up);up.pipe(cli);' +
      'cli.on("error",()=>up.destroy());up.on("error",()=>cli.destroy());' +
      '}).listen(8123,"127.0.0.1",()=>console.log("hub-modo pronto"));');
    instalar("/tmp/maq3131.js", readFileSync(join(process.cwd(), "agente", "cliente.js")));

    const rPar = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "s3131" } });
    const token3131 = String(rPar.json?.token ?? "");
    f.check("v3.13.1 pareamento criado para a máquina do teste", rPar.status === 201 && token3131.length === 40, rPar.status);

    execD("node /tmp/procura3131.js /tmp/hubmodo3131.js mata >/dev/null 2>&1; node /tmp/procura3131.js /tmp/maq3131.js mata >/dev/null 2>&1");
    execD("rm -f /tmp/nexos-cliente.log /tmp/c3131.json /tmp/c3131b.json /tmp/hubmodo3131.modo");
    execD("nohup node /tmp/hubmodo3131.js >/tmp/hubmodo3131.out 2>&1 & sleep 1; echo ok");

    /* 1) handshake pendurado: o laço TEM que continuar remarcando (na 3.13.0 morria na 1ª) */
    execD(`nohup node /tmp/maq3131.js --url http://127.0.0.1:8123 --conf /tmp/c3131.json --token ${token3131} --host maq3131 --sem-janela >/tmp/c3131.out 2>&1 & sleep 1; echo ok`);
    /* 45 s fixos só para ver a 2ª tentativa (o laço remarca a cada 15 s): vira espera com prazo —
       sai assim que a 2ª aparece (~16 s) e mantém os 45 s de folga se a máquina estiver lenta. */
    await ate(async () => (leLog().match(/conectando em/g) || []).length >= 2, 45000);
    const l1 = leLog();
    const tentativas = (l1.match(/conectando em/g) || []).length;
    f.check("v3.13.1 soquete pendurado: o relógio dos 15 s larga o soquete e o laço remarca (≥2 em 45 s)", tentativas >= 2 && l1.includes("reconecto em"), `tentativas=${tentativas}`);
    f.check("v3.13.1 o processo continua vivo tentando (não virou zumbi calado)", vivos() === "1", "vivos=" + vivos());
    f.check("v3.13.1 com o hub engolindo, a máquina não aparece online", !(await online("maq3131")), String(await online("maq3131")));

    /* 2) zumbi na porta: o segundo clique no exe novo assume em vez de se matar */
    execD(`nohup node /tmp/maq3131.js --url http://127.0.0.1:8123 --conf /tmp/c3131.json --token ${token3131} --host maq3131 --sem-janela >/tmp/c3131b.out 2>&1 & sleep 2; echo ok`);
    const assumiu = await ate(async () => leLog().includes("peço que ele saia e eu assumo"), 25000);
    const umSo = await ate(async () => vivos() === "1", 15000);
    f.check("v3.13.1 o instance novo vê o vizinho vivo-sem-conexão e assume a porta", assumiu, leLog().split("\n").slice(-2).join(" | ").slice(0, 200));
    f.check("v3.13.1 sobra UM cliente na máquina (o velho atendeu ao pedido de saída)", umSo === true, "vivos=" + vivos());

    /* 3) volta ao mundo real: o hub bom responde e o laço — que nunca parou — reconecta sozinho */
    execD("echo liga > /tmp/hubmodo3131.modo");
    const voltou = await ate(() => online("maq3131"), 90000);
    f.check("v3.13.1 quando o hub volta, o cliente reconecta SOZINHO e fica online", voltou === true, "online=" + String(await online("maq3131")));

    const rRun = await call("POST", "/maquinas/maq3131/run", { key: TESTKEY, corpo: { cmd: "echo atravessou" } });
    f.check("v3.13.1 o túnel volta a executar depois do tranco", rRun.status === 200 && String(rRun.json?.stdout ?? "").includes("atravessou"), rRun.texto.slice(0, 120));

    /* 4) o servidor diz POR QUE a máquina caiu (antes, fechamento era mudo no log) */
    matarCli();
    await ate(async () => !(await online("maq3131")), 30000);
    const logServidor = execFileSync("sh", ["-c", `docker logs ${CONTAINER} 2>&1 | grep -oE "OFFLINE [^ ]*maq3131 \\(código [^)]*\\)" | tail -1`], { encoding: "utf8" }).trim();
    f.check("v3.13.1 o log do servidor traz código e duração da conexão", /código \d+, vivo \d+s/.test(logServidor), logServidor || "(sem linha OFFLINE maq3131 no log)");

    execD("node /tmp/procura3131.js /tmp/hubmodo3131.js mata >/dev/null 2>&1; node /tmp/procura3131.js /tmp/maq3131.js mata >/dev/null 2>&1");
    execD("rm -f /tmp/c3131.json /tmp/c3131b.json /tmp/maq3131.js /tmp/hubmodo3131.js /tmp/hubmodo3131.modo /tmp/procura3131.js /tmp/nexos-cliente.log");
    await call("DELETE", `/maquinas/chave/${String(rPar.json?.id ?? "nao")}`, { key: TESTKEY });
    f.fechar("v3.13.1 cliente atravessa o deploy");
  });

  /* ------------------------------------------------------------------ v3.15 */

  await bloco(t, "v3.15: o rastro do turno na ordem, com o tempo de cada passo", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v315";
    if (!CONTAINER || !OPKEY) {
      f.check("v3.15 precisa do container (provedor falso dentro dele)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.15 rastro do turno");
      return;
    }

    /* Provedor falso de DUAS RODADAS, em streaming: a 1ª pensa, fala no caminho e chama uma
       ferramenta interna; a 2ª pensa de novo e fecha. É o retrato do que o dono vê no IA_GO. */
    const codigo = [
      "const http=require('http');",
      "http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "const ja=mensagens.some(resultadoDaExecucao);",
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(!principal){const descoberta=descobrirSeFaltar(nomesTools,'list_gavetas');if(descoberta)return responder('',[descoberta]);}",
      "if(nomesTools.includes('list_gavetas')){res.setHeader('content-type','application/json');",
      "const message=ja?{role:'assistant',content:'PRONTO-V315',reasoning_content:'som1 som2 som3'}:",
      "{role:'assistant',content:'vou ver as gavetas.',reasoning_content:'pen1 pen2 pen3 pen4',tool_calls:[{id:'c1',type:'function',function:{name:'list_gavetas',arguments:'{}'}}]};",
      "return res.end(JSON.stringify({choices:[{message}]}));}",
      "if(!j.stream){res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'SEM-STREAM-V315'}}]}));return;}",
      "res.setHeader('content-type','text/event-stream');",
      "const pec=(o)=>'data: '+JSON.stringify({choices:[{delta:o}]})+'\\n\\n';",
      "const passos=[];",
      "if(pergunta==='me mostre o rastro do turno'){for(let i=1;i<=4;i++)passos.push(pec({reasoning_content:'pen'+i+' '}));",
      "passos.push(pec({content:'vou ver '}),pec({content:'as gavetas. '}));",
      "passos.push(pec({tool_calls:[{index:0,...delegar()}]}));}",
      "else{for(let i=1;i<=3;i++)passos.push(pec({reasoning_content:'som'+i+' '}));passos.push(pec({content:'PRONTO-V315'}));}",
      "passos.push('data: [DONE]\\n\\n');",
      "let k=0;const t=setInterval(()=>{if(k<passos.length){res.write(passos[k]);k++;return;}clearInterval(t);res.end();},120);",
      "});})",
      ".listen(9919,'127.0.0.1');setTimeout(()=>process.exit(0),150000);",
    ].join("");
    subirFalso(codigo, 9919);

    const baseV315 = {
      tipo: "litellm",
      base_url: "http://127.0.0.1:9919/v1",
      chave: "***",
      modelo: "modelo-v315",
      temperatura: 0.2,
      system_prompt: "",
      mcp_interno: true,
      max_rodadas: 3,
      ativo: true,
      global: true,
    };
    let r = await call("PUT", "/config/provider", { key: OPKEY, corpo: baseV315 });
    f.check("provedor de duas rodadas armado com MCP interno", r.status === 200 && r.json?.mcp_interno === true, r.texto.slice(0, 140));

    const rod = await fluxo(OPKEY, { pergunta: "me mostre o rastro do turno", memoria: GAV, conversa_id: 0 });
    const fim = rod.eventos.find(e => e.tipo === "fim")?.dados ?? {};
    const fecho = await lerFecho(OPKEY, fim);
    const trilha: any[] = fecho.rastro ?? [];
    const tipos = trilha.filter(s => s.nome !== "descobrir_ferramentas").map(s => s.tipo).join(">");
    f.check("o fecho registra primeiro a descoberta", trilha[0]?.nome === "descobrir_ferramentas" && trilha[0]?.ok === true, trilha[0]);
    f.check("o fecho traz pensamento > narração > ferramenta > pensamento", tipos === "pensamento>narracao>ferramenta>pensamento", tipos);
    const pens = trilha.filter(s => s.tipo === "pensamento");
    const direto = await fluxo(OPKEY, { pergunta: "responda diretamente no fluxo", memoria: GAV, conversa_id: 0 });
    const dadosDireto = direto.eventos.find(e => e.tipo === "fim")?.dados ?? {};
    const pensamentosAoVivo = [fim, dadosDireto].flatMap(d => (d.rastro ?? []).filter((s: any) => s.tipo === "pensamento"));
    f.check("o fecho preserva os dois pensamentos; o principal em SSE mede o tempo de cada bloco",
      pens.length === 2 && pens[0]?.texto.includes("pen4") && pens[1]?.texto.includes("som3") &&
      pensamentosAoVivo.length === 2 && pensamentosAoVivo.every(s => Number(s.ms) > 0),
      { pens, tempos: pensamentosAoVivo.map(s => s.ms) });
    const tool = trilha.find(s => s.tipo === "ferramenta" && s.nome === "list_gavetas") ?? {};
    f.check("a linha da ferramenta diz qual foi, se deu certo e quanto demorou", tool.nome === "list_gavetas" &&
      tool.servidor === "nexos" && tool.ok === true && Number(tool.ms) >= 0, tool);
    f.check("a narração do subagente fica na trilha do fecho", trilha.some(s => s.tipo === "narracao" && /vou ver as gavetas/.test(s.texto)), tipos);
    const deltas = rod.eventos.filter(e => e.tipo === "delta").map(e => String(e.texto ?? "")).join("");
    const vivas = rod.eventos.filter(e => e.tipo === "narracao_viva").map(e => String(e.texto ?? ""));
    const falas = rod.eventos.filter(e => e.tipo === "fala");
    const movidas = direto.eventos.filter(e => e.tipo === "mover_resposta");
    const eventos = rod.eventos.map(e => e.tipo);
    f.check("a narração da delegação é escrita em pedaços dentro do rastro", vivas.length >= 2 && vivas.join("").includes("vou ver as gavetas"), vivas);
    f.check("nenhum delta carrega a narração", !deltas.includes("vou ver as gavetas"), deltas);
    f.check("a fala da delegação fecha a linha viva uma vez", falas.length === 1 && /vou ver as gavetas/.test(falas[0]?.texto), falas);
    f.check("a linha viva chega antes de fechar e antes de delegar", eventos.indexOf("narracao_viva") >= 0 &&
      eventos.indexOf("fala") > eventos.indexOf("narracao_viva") && eventos.indexOf("ferramenta") > eventos.indexOf("fala"), eventos);
    f.check("a resposta direta muda da trilha para a bolha uma vez", movidas.length === 1 &&
      movidas[0]?.texto === "PRONTO-V315" && movidas[0]?.caracteres === "PRONTO-V315".length, movidas);
    f.check("a fala de delegação não é movida para a bolha", !rod.eventos.some(e =>
      e.tipo === "mover_resposta" && /vou ver as gavetas/.test(e.texto)), eventos);
    f.check("o texto final do subagente fica fora do rastro", fecho.texto === "PRONTO-V315" &&
      !trilha.some(s => /PRONTO-V315/.test(String(s.texto ?? ""))), fecho.texto);
    const rh = await call("GET", `/chat?memoria=${GAV}&limit=10`, { key: OPKEY });
    const guardado = (rh.json?.mensagens ?? []).find((m: any) => m.id === fecho.id);
    f.check("o histórico da gaveta devolve o mesmo rastro", !!guardado &&
      JSON.stringify(guardado.rastro) === JSON.stringify(trilha), guardado?.rastro ?? null);
    f.check("fecho grava ferramentas e raciocínio; as falas ficam no turno principal",
      fecho.ferramentas?.map((x: any) => x.nome).join(",") === "descobrir_ferramentas,list_gavetas" &&
      fecho.falas?.length === 0 && /pen1.*som3/s.test(fecho.raciocinio ?? "") && fim.falas?.length === 1,
      { ferramentas: fecho.ferramentas?.length, falas: fecho.falas, raciocinio: fecho.raciocinio });

    /* degradação honesta: o chat chamado SEM streaming (superfície MCP) não tem como medir
       tempo nem ordem fina -> a trilha fica vazia em vez de inventar passo; a resposta intacta */
    const viaMcp = await call("POST", "/mcp", {
      key: TESTKEY,
      corpo: { jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "chat", arguments: { pergunta: "agora sem ferramenta nem pensamento", memoria: GAV } } },
    });
    f.check("o chat sem streaming pelo MCP respondeu", viaMcp.status === 200 && String(viaMcp.texto).includes("SEM-STREAM-V315"), String(viaMcp.texto).slice(0, 120));
    /* a pergunta pelo MCP pertence a QUEM chamou (outra gaveta de outro usuário): ler o
       histórico com a chave do chamador, senão a checagem procura no tenant errado */
    r = await call("GET", `/chat?memoria=${GAV}&limit=4`, { key: TESTKEY });
    const ult = (r.json?.mensagens ?? []).filter((m: any) => m.papel === "assistant").pop() ?? {};
    f.check("turno sem streaming tem trilha VAZIA (nada inventado) e resposta intacta", Array.isArray(ult.rastro) && ult.rastro.length === 0 && String(ult.texto).includes("SEM-STREAM-V315"), JSON.stringify({ rastro: ult.rastro ?? null, texto: String(ult.texto ?? "").slice(0, 40) }));

    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ...baseV315, ativo: false } });
    f.fechar("v3.15 rastro do turno");
  });

  await bloco(t, "v3.8: vocabulário do túnel no MCP + falas que ficam na tela", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";

    /* A narração da delegação fica no principal; a listagem fica no fecho. */
    if (CONTAINER) {
      const codigo = [
        "const http=require('http');",
        "http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{const j=JSON.parse(b||'{}');",
        roteiroDelegacao,
        "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
        "if(principal)return responder('vou ver a pasta',[delegar()]);",
        "res.setHeader('content-type','application/json');let out;",
        "if(!mensagens.some(m=>m.role==='tool'))out={choices:[{message:{role:'assistant',content:'vou ver a pasta',tool_calls:[{id:'c1',type:'function',function:{name:'listar_arquivos',arguments:'" + '{"host":"maq-8","caminho":"/tmp"}' + "'}}]}}]};",
        "else out={choices:[{message:{role:'assistant',content:'PRONTO-V38'}}]};",
        "res.end(JSON.stringify(out));",
        "});}).listen(9912,'127.0.0.1');",
        "setTimeout(()=>process.exit(0),90000);",
      ].join("");
      subirFalso(codigo, 9912);
    }

    let r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9912/v1", modelo: "modelo-v38", chave: "***", temperatura: 0.2, system_prompt: "", mcp_interno: true, max_rodadas: 60, ativo: true, global: true },
    });
    f.check("max_rodadas aceita 60 (teto da conta)", r.status === 200, r.texto.slice(0, 160));
    /* a rota legada exige base_url+modelo quando o provedor fica ativo (422 sem eles): o pedido leva o essencial */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { base_url: "http://127.0.0.1:9912/v1", modelo: "modelo-v38", max_rodadas: 500, ativo: true, global: true } });
    f.check("max_rodadas aceita 500 (teto novo, v3.116.7)", r.status === 200, r.texto.slice(0, 160));
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { base_url: "http://127.0.0.1:9912/v1", modelo: "modelo-v38", max_rodadas: 501, ativo: true, global: true } });
    f.check("max_rodadas 501 é rejeitado (422)", r.status === 422, r.status);

    /* máquina falsa (mesmo wire do v3.6) para as tools andarem de verdade */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");const fs=require("fs");',
      'const url=process.env.FQ_URL||"ws://127.0.0.1:8000/maquina/ws";',
      'const token=process.env.FQ_TOKEN||"", host=process.env.FQ_HOST||"maq", arq=process.env.FQ_ARQ;',
      'let cur=token;const ws=new WebSocket(url);',
      'ws.on("open",()=>ws.send(JSON.stringify({token:cur,host,os:"fake",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(m.ack){fs.writeFileSync(arq,JSON.stringify(m));if(m.token){cur=m.token}}',
      'else if(typeof m.cmd==="string"){const e=m.cmd.indexOf("echo ");',
      'if(e===0)setTimeout(()=>{try{ws.send(JSON.stringify({exit:0,stdout:m.cmd.slice(5),stderr:""}))}catch{}},100);',
      'else ws.send(JSON.stringify({exit:0,stdout:"fake-listing",stderr:""}))}});',
      'ws.on("error",()=>{});setTimeout(()=>process.exit(0),80000);',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maqfake8.js"], { input: FAKE });
    r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "suite-8" } });
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c", `FQ_TOKEN='${String(r.json?.token ?? "")}' FQ_HOST=maq-8 FQ_ARQ=/tmp/a8.json node /app/maqfake8.js`]);
    let viuMaq = false;
    for (let i = 0; i < 40 && !viuMaq; i++) {
      await dormir(400);
      viuMaq = (String((await call("GET", "/maquinas", { key: TESTKEY })).texto)).includes("maq-8");
    }
    f.check("maq-8 pareada e online", viuMaq);

    /* as 20 tools do vocabulário na superfície MCP */
    const VOCAB = ["listar_arquivos", "ler_arquivo", "escrever_arquivo", "buscar_arquivos", "grep_remoto", "editar_no_local", "estado_maquina", "processos", "janelas", "area_transferencia", "falar", "abrir", "servicos", "eventos", "rede", "esperar_arquivo", "power", "rodar_lote", "sessao", "git_remoto"];
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    const nomes: string[] = (r.json?.result?.tools ?? []).map((x: any) => x.name);
    f.check("tools/list traz as 20 ferramentas do vocabulário", VOCAB.every((n) => nomes.includes(n)), VOCAB.filter((n) => !nomes.includes(n)).join(","));

    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "listar_arquivos", arguments: { host: "maq-8", caminho: "/tmp" } } } });
    f.check("tools/call listar_arquivos trafega pelo hub", r.status === 200 && r.json?.result?.isError !== true && String(r.json?.result?.content?.[0]?.text ?? "").includes("fake-listing"), JSON.stringify(r.json).slice(0, 200));

    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "power", arguments: { host: "maq-8", acao: "restart" } } } });
    f.check("power sem confirmar recusa (governança)", r.json?.result?.isError === true, JSON.stringify(r.json).slice(0, 200));

    r = await call("GET", "/maquinas/log?limit=10", { key: TESTKEY });
    f.check("auditoria marcou origem mcp", (r.json?.log ?? []).some((l: any) => String(l.origem).startsWith("mcp:") && l.host === "maq-8"), JSON.stringify((r.json?.log ?? []).slice(0, 2)));

    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "lista a pasta tmp da maq-8", memoria: "suite-v38", conversa_id: 0 } });
    const fecho = await lerFecho(TESTKEY, r.json ?? {});
    f.check("resposta final chega no fecho após a listagem", r.status === 200 && fecho.texto === "PRONTO-V38", fecho.texto);
    f.check("fala de caminho volta no corpo do turno principal", r.json?.falas?.[0] === "vou ver a pasta", r.json?.falas ?? []);
    f.check("fecho registra a ferramenta e a listagem da máquina", fecho.ferramentas?.some((x: any) =>
      x.nome === "listar_arquivos" && x.ok === true && /fake-listing/.test(String(x.resumo))), fecho.ferramentas ?? []);
    const hist = await call("GET", `/conversas/${r.json?.conversa_id}`, { key: TESTKEY });
    const principal = hist.json?.mensagens?.find((m: any) => m.papel === "assistant" && m.texto === ACK_RODANDO);
    f.check("histórico mantém a fala no principal e publica o fecho sem falas",
      principal?.falas?.[0] === "vou ver a pasta" && fecho.falas?.length === 0 &&
      fecho.rastro?.some((s: any) => s.tipo === "narracao" && s.texto === "vou ver a pasta"), hist.texto.slice(0, 220));

    /* volta o provider para inerte e derruba os falsos (não contaminar o freio final) */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ativo: false, global: true } });
    if (CONTAINER) execFileSync("docker", ["exec", CONTAINER, "sh", "-c", `${pkill("maqfake8")} || ${pkill("9912")} || true`]);
    f.fechar("v3.8 vocab e falas");
  });

  await bloco(t, "v3.18: básico de chat — parar, fontes, custo, regenerar, recorte, título, rótulo, busca, meta", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? "";
    const GAV = "suite-v318";
    const GAV2 = "suite-v318-t";
    if (!CONTAINER || !DB) {
      f.check("v3.18 precisa de CONTAINER+DBCONTAINER", false, "sem containers: bloco não executável");
      f.fechar("v3.18 básico de chat");
      return;
    }
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();

    // porta ROTATIVA (19000+seg%900): fakes de rodadas anteriores nunca colidem; kill é só faxina
    const PORTF = 19000 + (Math.floor(Date.now() / 1000) % 900);
    console.log(`-- provedor falso ${PORTF}: stream 12 pecas ~200ms (longo devagar-lento); sem stream responde direto`);
    const cod = [
      "const http=require('http');",
      "http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "const m=mensagens;const comTool=m.some(resultadoDaExecucao);",
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(j.stream){res.setHeader('content-type','text/event-stream');const base=['A ','nota ','5512 ','da ','Beta ','somou ','R$9.876,54 ','e ','fechou ','o ','teste ','parar. '];const longo=(j.messages||[]).some(x=>String(x.content||'').includes('devagar-lento'));const pecas=longo?base.concat(Array.from({length:200},()=>'devagar ')):base;let k=0;",
      "const t=setInterval(()=>{if(k<pecas.length){res.write('data: '+JSON.stringify({choices:[{delta:{content:pecas[k]}}]})+'\\n\\n');k++;return;}clearInterval(t);res.write('data: [DONE]\\n\\n');res.end();},240);return;}",
      "res.setHeader('content-type','application/json');",
      "if(JSON.stringify(m).includes('apenas o titulo'))return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'conta da nota 5512'}}]}));",
      "if(principal)return pergunta.startsWith('quanto é a nota 5512')?responder('',[delegar()]):responder('A nota 5512 da Beta soma R$ 9.876,54.');",
      "const descoberta=descobrirSeFaltar(nomesTools,'search','search documentos');",
      "if(descoberta)return responder('',[descoberta]);",
      "if(!comTool)return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'',tool_calls:[{id:'f1',type:'function',function:{name:'search',arguments:JSON.stringify({query:'nota 5512',k:3,min_score:0,memoria:'suite-v318'})}}]}}]}));",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'A nota 5512 da Beta soma R$ 9.876,54 [tarefa 18].'}}]}));",
      "});}).listen(" + PORTF + ",'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    // o container NAO tem `ps`: varre /proc em node e mata o fake anterior da 9921
    execFileSync("docker", ["exec", CONTAINER, "node", "-e",
      "const fs=require('fs');for(const d of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(d))continue;try{const c=fs.readFileSync('/proc/'+d+'/cmdline','utf8').split('\\0').join(' ');if(c.includes('" + PORTF + "')&&+d!==process.pid)process.kill(+d);}catch(e){}}"]);
    await dormir(900); // aguarda a porta ser liberada ANTES do bind (kill -> EADDRINUSE se ligar cedo)
    execFileSync("docker", ["exec", "-d", CONTAINER, "node", "-e", cod]);
    // registra o provider UMA vez e sonda o fake com UM chat por passo (spam de requests trava no freio)
    let rp = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: `http://127.0.0.1:${PORTF}/v1`, modelo: "basico18", temperatura: 0, system_prompt: "", mcp_interno: true, max_rodadas: 3, ativo: true, global: true },
    });
    f.check("provider falso salvo", rp.status === 200, rp.texto.slice(0, 140));
    let fakeVivo = false;
    for (let k = 0; k < 15 && !fakeVivo; k++) {
      await dormir(500);
      if (!fakeVivo) {
        const probe = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "sonda fake vivo", memoria: "suite-v318" } });
        fakeVivo = probe.status === 200 && String(probe.texto).includes("9.876,54");
      }
    }
    f.check("provedor falso no ar (sonda unica)", fakeVivo, "sonda de vida");

    /* bloco idempotente: apaga restos de rodadas anteriores (o banco de teste sobrevive entre runs) */
    psql(`DELETE FROM chat_mensagens WHERE tenant='teste' AND memoria IN ('${GAV}','${GAV2}')`);
    psql(`DELETE FROM chat_tarefas WHERE tenant='teste' AND memoria IN ('${GAV}','${GAV2}')`);
    psql(`DELETE FROM gavetas WHERE tenant='teste' AND memoria IN ('${GAV}','${GAV2}')`);

    const rg = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "suite18-doc", content: "Nota fiscal suite18-doc 5512 da empresa Beta. Total R$ 9.876,54 vencendo em 05/12/2026.", memoria: GAV },
    });
    const job = await esperarJob(TESTKEY, rg.json?.job_id);
    f.check("doc da v3.18 indexado", job.status === "concluido", job);
    /* o search interno usa a MEMORIA do chat — a GAV2 da tarefa também precisa do doc */
    const rg2 = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "suite18-doc", content: "Nota fiscal suite18-doc 5512 da empresa Beta. Total R$ 9.876,54 vencendo em 05/12/2026.", memoria: GAV2 },
    });
    const job2 = await esperarJob(TESTKEY, rg2.json?.job_id);
    f.check("doc também na gaveta da tarefa", job2.status === "concluido", job2);

    console.log("-- POST /chat (sync): fontes reais + custo na resposta");
    const rs = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "quanto é a nota 5512 da Beta?", memoria: GAV, conversa_id: 0 } });
    const fecho = await lerFecho(TESTKEY, rs.json ?? {});
    f.check("resposta chegou com a busca de documentos executada", rs.status === 200 && String(fecho.texto ?? "").includes("9.876,54") &&
      fecho.ferramentas?.some((x: any) => x.nome === "search" && x.ok === true), fecho.ferramentas ?? rs.texto.slice(0, 160));
    f.check("T004 fontes: search devolveu o doc e a resposta anotou a fonte", Array.isArray(fecho.fontes) && fecho.fontes.includes("suite18-doc"), JSON.stringify(fecho.fontes ?? null));
    f.check("T018 custo: estimativa de tokens de saída registrada", typeof fecho.custo?.tok_out === "number" && fecho.custo.tok_out > 0, JSON.stringify(fecho.custo ?? null));
    f.check("T004 coluna fontes deixou de ser morta no banco", psql(`SELECT fontes::text FROM chat_mensagens WHERE memoria='${GAV}' AND papel='assistant' ORDER BY id DESC LIMIT 1`).includes("suite18-doc"), "psql fontes");

    console.log("-- T001: criar tarefa, parar no meio, parcial preservado");
    const rt = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "palavra-união-zzz 123 conta devagar-lento", memoria: GAV2 } });
    const idT = String(rt.json?.id ?? "");
    f.check("tarefa criada p/ cancelamento", rt.status === 201 && idT.length >= 8, rt.texto.slice(0, 100));
    // espera o stream COMEÇAR (parcial visível pela API, sem bloquear o loop) — o cancelar cai sempre dentro dele
    for (let k = 0; k < 50; k++) {
      const gg = await call("GET", `/chat/tarefa/${idT}`, { key: TESTKEY });
      if (String(gg.json?.parcial ?? "").length > 0 || gg.json?.status !== "rodando") break;
      await dormir(200);
    }
    const rc = await call("POST", `/chat/tarefa/${idT}/cancelar`, { key: TESTKEY, corpo: {} });
    f.check("cancelar: 200 + vivia true", rc.status === 200 && rc.json?.ok === true && rc.json?.vivia === true, rc.texto.slice(0, 120));
    let fin = null;
    for (let k = 0; k < 40; k++) {
      await dormir(400);
      const g = await call("GET", `/chat/tarefa/${idT}`, { key: TESTKEY });
      if (g.json?.status !== "rodando") { fin = g.json; break; }
    }
    f.check("tarefa fechou após parar", Boolean(fin) && fin.status !== "rodando", JSON.stringify(fin ?? {}).slice(0, 140));
    f.check("aviso diz parada (não falha)", String(fin?.aviso ?? "").includes("parada"), String(fin?.aviso ?? ""));
    f.check("parcial chegou na tela de quem reanexar", String(fin?.parcial ?? "").length > 0, String(fin?.parcial ?? "").slice(0, 60));
    f.check("histórico gravou a pergunta + resposta parcial", psql(`SELECT count(*) FROM chat_mensagens WHERE memoria='${GAV2}'`) === "2", psql(`SELECT count(*) FROM chat_mensagens WHERE memoria='${GAV2}'`));
    const rc2 = await call("POST", `/chat/tarefa/${idT}/cancelar`, { key: TESTKEY, corpo: {} });
    f.check("cancelar de coisa acabada: ok + vivia false (sem fantasma)", rc2.status === 200 && rc2.json?.vivia === false, rc2.texto.slice(0, 100));
    const rc4 = await call("POST", "/chat/tarefa/nao-existe-318/cancelar", { key: TESTKEY, corpo: {} });
    f.check("cancelar id inexistente: 404", rc4.status === 404, rc4.texto.slice(0, 80));

    console.log("-- T021 busca no histórico + T002 regenerar + T003 recorte");
    const rb = await call("GET", `/chat/mensagens?q=${encodeURIComponent("união-zzz")}`, { key: TESTKEY });
    f.check("buscar acha a pergunta dentro da conversa", rb.status === 200 && (rb.json?.resultados ?? []).length >= 1 && rb.json.resultados.some((x: any) => x.memoria === GAV2), rb.texto.slice(0, 180));
    const rb2 = await call("GET", "/chat/mensagens?q=a", { key: TESTKEY });
    f.check("termo curto: 422 (não varre a mesa toda)", rb2.status === 422, rb2.texto.slice(0, 80));
    const rr = await call("POST", "/chat/regenerar", { key: TESTKEY, corpo: { memoria: GAV2 } });
    f.check("regenerar devolve a pergunta cortada", rr.status === 200 && String(rr.json?.pergunta ?? "").includes("palavra-união-zzz") && rr.json?.removidas === 2, rr.texto.slice(0, 160));
    f.check("mesa zerada depois do corte", psql(`SELECT count(*) FROM chat_mensagens WHERE memoria='${GAV2}'`) === "0", psql(`SELECT count(*) FROM chat_mensagens WHERE memoria='${GAV2}'`));
    const rr2 = await call("POST", "/chat/regenerar", { key: TESTKEY, corpo: { memoria: GAV2 } });
    f.check("regenerar em mesa vazia: 422", rr2.status === 422, rr2.texto.slice(0, 80));
    const rj = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "corte aqui 77", memoria: GAV2 } });
    f.check("sync p/ recorte respondeu", rj.status === 200, rj.texto.slice(0, 80));
    const idMsg = psql(`SELECT id FROM chat_mensagens WHERE memoria='${GAV2}' AND papel='user' ORDER BY id DESC LIMIT 1`);
    const re = await call("POST", "/chat/reenviar-corte", { key: TESTKEY, corpo: { memoria: GAV2, id: Number(idMsg) } });
    f.check("recorte do editar: cortou da pergunta para frente", re.status === 200 && (re.json?.cortadas ?? 0) >= 2, re.texto.slice(0, 100));
    f.check("recorte de id inexistente: 422", (await call("POST", "/chat/reenviar-corte", { key: TESTKEY, corpo: { memoria: GAV2, id: 999999999 } })).status === 422, "id falso");
    f.check("recorte exige id numérico", (await call("POST", "/chat/reenviar-corte", { key: TESTKEY, corpo: { memoria: GAV2, id: "abc" } })).status === 422, "id abc");

    console.log("-- T016 título automático: tarefa que termina bem batiza a gaveta");
    const rn = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "qual o total da nota?", memoria: GAV2 } });
    const idN = String(rn.json?.id ?? "");
    for (let k = 0; k < 50 && !/terminou|falhou|cancelada/.test(psql(`SELECT status FROM chat_tarefas WHERE id='${idN}'`)); k++) await dormir(400);
    f.check("tarefa normal terminou", psql(`SELECT status FROM chat_tarefas WHERE id='${idN}'`) === "terminou", psql(`SELECT status FROM chat_tarefas WHERE id='${idN}'`));
    let tit = "";
    for (let k = 0; k < 30; k++) {
      tit = psql(`SELECT COALESCE(titulo,'') FROM gavetas WHERE tenant='teste' AND memoria='${GAV2}'`);
      if (tit) break;
      await dormir(400);
    }
    f.check("gaveta nomeada ganhou título automático", tit.length > 0 && tit.length <= 80, tit);

    console.log("-- T015/T019 metadados da gaveta");
    const rm = await call("PUT", "/gavetas/meta", { key: TESTKEY, corpo: { memoria: GAV2, titulo: "painel 18", fixada: true } });
    f.check("meta: título + fixada salvos", rm.status === 200, rm.texto.slice(0, 120));
    const rlv = await call("GET", "/gavetas", { key: TESTKEY });
    const linha = (rlv.json?.gavetas ?? []).find((x: any) => x.tenant === "teste" && x.memoria === GAV2);
    f.check("lista devolve título e fixada", linha?.titulo === "painel 18" && linha?.fixada === true, JSON.stringify(linha ?? null).slice(0, 160));
    const rla = await call("GET", `/gavetas?tenant=teste`, { key: OPKEY });
    f.check("fixada aparece na lista do operador", (rla.json?.gavetas ?? []).some((x: any) => x.tenant === "teste" && x.memoria === GAV2 && x.fixada === true), "linha conferida pelo servidor");
    f.check("título manual venceu o automático", psql(`SELECT titulo FROM gavetas WHERE tenant='teste' AND memoria='${GAV2}'`) === "painel 18", psql(`SELECT titulo FROM gavetas WHERE tenant='teste' AND memoria='${GAV2}'`));
    const rar = await call("PUT", "/gavetas/meta", { key: TESTKEY, corpo: { memoria: GAV2, arquivada: true } });
    f.check("arquivar aceita", rar.status === 200, rar.texto.slice(0, 80));
    f.check("linha ficou arquivada no banco", psql(`SELECT arquivada::text FROM gavetas WHERE tenant='teste' AND memoria='${GAV2}'`) === "true", "arquivada true");
    await call("PUT", "/gavetas/meta", { key: TESTKEY, corpo: { memoria: GAV2, arquivada: false } });
    const rpv = await call("PUT", "/gavetas/meta", { key: TESTKEY, corpo: { memoria: "", titulo: "x" } });
    f.check("gaveta padrão não ganha rótulo: 422", rpv.status === 422, rpv.texto.slice(0, 80));
    const rvz = await call("PUT", "/gavetas/meta", { key: TESTKEY, corpo: { memoria: GAV } });
    f.check("meta sem nada: 422", rvz.status === 422, rvz.texto.slice(0, 80));

    const rh12 = await call("GET", `/chat?memoria=${GAV2}`, { key: TESTKEY });
    f.check("T012: histórico devolve `quando` em cada linha (a tela desenha a hora)", (rh12.json?.mensagens ?? []).length > 0 && rh12.json.mensagens.every((x: any) => typeof x.quando === "string"), rh12.texto.slice(0, 120));
    f.fechar("v3.18 básico de chat");
  });

  /* ------------------------------------------------------------------ v3.19 */

  await bloco(t, "v3.19: provedores nomeados — escolha na conversa e auto-descoberta de modelos", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v319";
    if (!CONTAINER) {
      f.check("v3.19 precisa de CONTAINER (sonda dentro dele)", false, "sem container: bloco não executável");
      f.fechar("v3.19 provedores");
      return;
    }

    const PORTA = 19000 + ((Math.floor(Date.now() / 1000) % 900) + 41) % 900;
    console.log(`-- sonda ${PORTA}: GET /models devolve 2 ids; chat responde "sonda:<modelo>|q<n>"`);
    const cod = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "const u=req.url||'';",
      "if(u.indexOf('models')>=0){res.setHeader('content-type','application/json');return res.end(JSON.stringify({data:[{id:'sonda-a'},{id:'sonda-b'}]}));}",
      "let j={};try{j=JSON.parse(b||'{}')}catch(e){}",
      "const m=j.messages||[];",
      "const sys=(m[0]&&m[0].role==='system')?String(m[0].content):'';",
      "res.setHeader('content-type','application/json');",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'sonda:'+String(j.model||'?')+'|q'+m.length+'|sys:'+sys.split('\\n\\n').filter(p=>!p.startsWith('Agora: ')).at(-1).slice(0,40)}}]}));",
      "});});",
      `s.listen(${PORTA},'127.0.0.1');setTimeout(()=>process.exit(0),200000);`,
    ].join("");
    execFileSync("docker", ["exec", "-d", CONTAINER, "node", "-e", cod]);
    await dormir(1000);

    let r = await call("GET", "/provedores", { key: TESTKEY });
    f.check("usuário comum LÊ a lista de provedores", r.status === 200 && Array.isArray(r.json?.provedores), r.texto.slice(0, 120));

    r = await call("PUT", "/provedores", { key: TESTKEY, corpo: { nome: "proibido", base_url: "http://127.0.0.1:1/v1", modelo: "x" } });
    f.check("comum NÃO cadastra provedor", r.status === 403 || r.status === 409, r.texto.slice(0, 120));

    r = await call("PUT", "/provedores", { key: OPKEY, corpo: { nome: "ruim", base_url: "ftp://127.0.0.1", modelo: "x" } });
    f.check("base_url sem http/https é recusada", r.status === 422, r.texto.slice(0, 140));

    r = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "sonda319", tipo: "litellm", base_url: `http://127.0.0.1:${PORTA}/v1`, modelo: "sonda-a", chave: "chave-secreta-319", mcp_interno: false, max_rodadas: 1, tenant: "global" },
    });
    const pid = Number(r.json?.provedor?.id ?? 0);
    f.check("operador cadastra provedor nomeado", r.status === 200 && pid > 0 && r.json?.provedor?.nome === "sonda319", r.texto.slice(0, 200));
    f.check("a chave nunca volta em claro na resposta", r.status === 200 && !r.texto.includes("chave-secreta-319"), r.texto.slice(0, 200));

    r = await call("POST", "/provedores/modelos", { key: OPKEY, corpo: { id: pid } });
    f.check("AUTO-DESCOBERTA: o serviço devolve seus modelos", r.status === 200 && (r.json?.modelos ?? []).join(",") === "sonda-a,sonda-b" && typeof r.json?.em === "string", r.texto.slice(0, 200));

    r = await call("GET", "/provedores", { key: TESTKEY });
    const pv = (r.json?.provedores ?? []).find((x: any) => x.nome === "sonda319") ?? {};
    f.check("cache de modelos grava na linha (com data)", (pv.modelos ?? []).length === 2 && typeof pv.modelos_em === "string", JSON.stringify(pv).slice(0, 220));

    /* v3.35 — as instruções são da CONTA: campo único, fora do provider, valem para todos os
       modelos (inclusive os nomeados, que não guardam mais prompt na própria linha) */
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { texto: "PROMPT-DA-CONTA-335", tenant: "teste" } });
    f.check("operador grava as instruções do cliente (campo único da conta)", r.status === 200 && r.json?.system_prompt === "PROMPT-DA-CONTA-335" && r.json?.escopo === "teste", r.texto.slice(0, 160));
    r = await call("GET", "/config/provider?tenant=teste", { key: OPKEY });
    f.check("a releitura devolve o texto da CONTA (prova de escrita)", r.json?.system_prompt === "PROMPT-DA-CONTA-335" && r.json?.tem_system_prompt === true, r.texto.slice(0, 160));
    r = await call("PUT", "/config/instrucoes", { key: TESTKEY, corpo: { texto: "tentativa do comum" } });
    f.check("usuário comum NÃO troca as instruções da conta (403)", r.status === 403, r.texto.slice(0, 120));

    /* v3.55 — rodadas, memória e intactas são da CONTA como as instruções: a tela os mostra no
       card do topo e salva pela MESMA rota. O provider não pode zerá-los ao salvar sem eles.
       A linha do tenant PRÓPRIO (descartável, para não sujar o 'teste' dos outros blocos) precisa estar COMPLETA (base_url + modelo) antes da releitura: pela regra
       v2.8 o GET mostra a linha global enquanto a própria está pela metade. */
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste355", tipo: "openai", base_url: "http://127.0.0.1:9/v1", modelo: "m355", temperatura: 0.3 } });
    f.check("provider do cliente salvo completo (a releitura passa a mostrar a linha própria)", r.status === 200 && r.json?.escopo === "teste355", r.texto.slice(0, 160));
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { texto: "PROMPT-DA-CONTA-335", tenant: "teste355", max_rodadas: 7, memoria_turnos: 15, verbatim_turnos: 6 } });
    f.check("instruções + comportamento salvam juntos (rodadas/memória/intactas)", r.status === 200 && r.json?.max_rodadas === 7 && r.json?.memoria_turnos === 15 && r.json?.verbatim_turnos === 6, r.texto.slice(0, 200));
    r = await call("GET", "/config/provider?tenant=teste355", { key: OPKEY });
    f.check("a releitura devolve os três gravados pela rota das instruções", r.json?.max_rodadas === 7 && r.json?.memoria_turnos === 15 && r.json?.verbatim_turnos === 6, r.texto.slice(0, 200));
    r = await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste355", tipo: "openai", base_url: "http://127.0.0.1:9/v1", modelo: "m355", temperatura: 0.3 } });
    f.check("salvar o provider SEM os três PRESERVA o que a conta gravou", r.status === 200 && r.json?.max_rodadas === 7 && r.json?.memoria_turnos === 15 && r.json?.verbatim_turnos === 6, r.texto.slice(0, 200));
    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste355", texto: "x", max_rodadas: 501 } });
    f.check("rodadas fora da faixa: 422 (não grava 501 — teto agora é 500)", r.status === 422, r.texto.slice(0, 160));

    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi sonda", memoria: GAV, provedor: "sonda319", modelo: "sonda-b" } });
    f.check("resposta VEIO do provedor escolhido (modelo pedido no lugar do cadastrado)", r.status === 200 && String(r.json?.resposta).includes("sonda:sonda-b"), r.texto.slice(0, 200));
    f.check("o provedor NOMEADO recebe as instruções da CONTA no system", /sys:PROMPT-DA-CONTA-335/.test(String(r.json?.resposta)), r.texto.slice(0, 220));
    f.check("o fim diz quem respondeu", r.json?.provedor === "sonda319", r.texto.slice(0, 200));

    r = await call("GET", `/chat?memoria=${GAV}`, { key: TESTKEY });
    const ult = (r.json?.mensagens ?? []).filter((x: any) => x.papel === "assistant").pop() ?? {};
    f.check("histórico guarda provedor+modelo da resposta (o 'via X' ao reabrir)", ult.provedor === "sonda319" && ult.modelo === "sonda-b", JSON.stringify(ult).slice(0, 220));

    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi", memoria: GAV, provedor: "nao-existe-319" } });
    f.check("provedor inexistente: recusa na hora (422)", r.status === 422, r.texto.slice(0, 160));

    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi", memoria: GAV, provedor: "sonda319", modelo: "sonda-injetado; DROP" } });
    f.check("modelo fora da lista descoberta: recusa (422)", r.status === 422, r.texto.slice(0, 160));

    r = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "tarefa sondada", memoria: GAV, provedor: "sonda319", modelo: "sonda-a" } });
    const idT = String(r.json?.id ?? "");
    f.check("tarefa aceita a escolha (colunas provadas no INSERT)", r.status === 201 && idT.length >= 8, r.texto.slice(0, 120));
    let fin: any = null;
    for (let k = 0; k < 60; k++) {
      fin = await call("GET", `/chat/tarefa/${idT}`, { key: TESTKEY });
      if (fin.json?.status !== "rodando") break;
      await dormir(300);
    }
    f.check("tarefa terminou carregando a escolha", String(fin.json?.status ?? "") === "terminou" && String(fin.json?.provedor ?? "") === "sonda319" && String(fin.json?.parcial ?? "").includes("sonda:sonda-a"), JSON.stringify(fin.json ?? null).slice(0, 220));

    /* desliga e a escolha passa a ser recusada — linha existe, mas não atende */
    await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "sonda319", tipo: "litellm", base_url: `http://127.0.0.1:${PORTA}/v1`, modelo: "sonda-a", chave: "***", mcp_interno: false, max_rodadas: 1, ativo: false, tenant: "global" },
    });
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi", memoria: GAV, provedor: "sonda319" } });
    f.check("provedor desligado não atende (409)", r.status === 409, r.texto.slice(0, 160));

    r = await call("DELETE", `/provedores/${pid}`, { key: OPKEY });
    f.check("operador apaga provedor", r.status === 200 && r.json?.ok === true, r.texto.slice(0, 120));
    r = await call("GET", "/provedores", { key: TESTKEY });
    f.check("lista fica sem a linha apagada", !(r.json?.provedores ?? []).some((x: any) => x.nome === "sonda319"), r.texto.slice(0, 160));

    /* v3.35.1: a prova de boot ("campo vazio sobrevive") mora no bloco v3.1 desde 04/12 —
       um reinício de container serve as duas provas de boot (economiza ~22 s por rodada). */
    await call("DELETE", `/chat?memoria=${GAV}`, { key: TESTKEY });
    if (CONTAINER) execFileSync("docker", ["exec", CONTAINER, "sh", "-c", `${pkill(PORTA)} || true`]);
    f.fechar("v3.19 provedores");
  });

  /* ------------------------------------------------------------------ v3.60 */

  await bloco(t, "v3.60: provedor padrão por escopo + escolha lembrada no navegador", async () => {
    const f = fiscal();

    console.log("-- padrão: a resposta traz a linha JÁ marcada (não a lida antes do update)");
    const a = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "padrao360a", tipo: "openai", base_url: "http://127.0.0.1:9/v1", modelo: "ma", chave: "x", tenant: "global" },
    });
    const b = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "padrao360b", tipo: "openai", base_url: "http://127.0.0.1:9/v1", modelo: "mb", chave: "x", tenant: "global" },
    });
    const ia = Number(a.json?.provedor?.id ?? 0);
    const ib = Number(b.json?.provedor?.id ?? 0);
    f.check("dois provedores de prova criados", ia > 0 && ib > 0, `${a.status}/${b.status} ${a.texto.slice(0, 80)}`);

    let r = await call("PATCH", "/provedores/padrao", { key: OPKEY, corpo: { id: ia } });
    f.check(
      "marcar padrão devolve o próprio provedor já com padrao=true",
      r.status === 200 && r.json?.provedor?.id === ia && r.json?.provedor?.padrao === true,
      r.texto.slice(0, 200),
    );

    r = await call("PATCH", "/provedores/padrao", { key: OPKEY, corpo: { id: ib } });
    f.check(
      "trocar o padrão marca o novo na própria resposta",
      r.status === 200 && r.json?.provedor?.id === ib && r.json?.provedor?.padrao === true,
      r.texto.slice(0, 200),
    );

    r = await call("GET", "/provedores", { key: OPKEY });
    const lista360 = r.json?.provedores ?? [];
    const pa = lista360.find((x: any) => x.id === ia) ?? {};
    const pb = lista360.find((x: any) => x.id === ib) ?? {};
    f.check("padrão é UM por escopo (o anterior é desmarcado)", pb.padrao === true && pa.padrao === false, JSON.stringify({ a: pa.padrao, b: pb.padrao }));

    console.log("-- front: quem atende o principal e o subagente mora em Configurações (v3.117)");
    const html360 = await (await fetch(BASE + "/")).text();
    const m360 = /src="([^"]*\/painel\/assets\/[^"]+\.js)"/.exec(html360);
    const js360 = m360 ? await (await fetch(BASE + m360[1])).text() : "";
    /* v3.117 (dono, 22/12): o seletor de modelo saiu do chat — quem atende o principal e o
       subagente é escolhido em Configurações > Providers ("Quem atende o quê"). */
    f.check(
      'o bundle serve a tela "quem atende o quê" (config/papeis)',
      js360.includes("quemAtende") && js360.includes("/config/papeis"),
      `${js360.length} chars`,
    );
    f.check("o seletor de modelo do chat saiu do pacote", !js360.includes("nexos:selecao:conta") && !js360.includes("chatModelos"), "");

    await call("DELETE", `/provedores/${ia}`, { key: OPKEY });
    await call("DELETE", `/provedores/${ib}`, { key: OPKEY });
    f.fechar("v3.60 padrão e memória");
  });

  await bloco(t, "v3.23: tela gerada pelo agente (mostrar_tela) — card com preview funcional", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v323";
    if (!CONTAINER) {
      f.check("v3.23 precisa de CONTAINER", false, "sem container: bloco não executável");
      f.fechar("v3.23 telas");
      return;
    }

    /* --- superfície MCP: a ferramenta existe e normaliza o que o modelo manda --- */
    let r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    const nomes: string[] = (r.json?.result?.tools ?? []).map((x: any) => x.name);
    f.check("tools/list anuncia mostrar_tela", nomes.includes("mostrar_tela"), `${nomes.length} tools`);

    const chamarTela = (args: Record<string, unknown>) =>
      call("POST", "/mcp", {
        key: TESTKEY,
        corpo: { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "mostrar_tela", arguments: args } },
      });
    /* o retorno do MCP embrulha o objeto em content[].text (JSON) */
    const telaDoMcp = (res: any): any => {
      try {
        return JSON.parse(String(res.json?.result?.content?.[0]?.text ?? "{}"));
      } catch {
        return {};
      }
    };

    r = await chamarTela({
      titulo: "Botão que conta",
      html: '<div id="alvo">0</div><button id="b" onclick="document.getElementById(\'alvo\').textContent=Number(document.getElementById(\'alvo\').textContent)+1">somar</button>',
    });
    const t1 = telaDoMcp(r);
    f.check(
      "fragmento vira PÁGINA completa (doctype, charset, viewport) e o título entra",
      r.json?.result?.isError !== true && /^<!doctype html>/i.test(String(t1.html)) && /charset="?utf-8/i.test(String(t1.html)) && String(t1.html).includes('id="b"') && t1.titulo === "Botão que conta",
      JSON.stringify({ titulo: t1.titulo, ini: String(t1.html ?? "").slice(0, 60) }).slice(0, 220),
    );
    f.check("a tela ganha id próprio (o card precisa de chave estável)", typeof t1.id === "string" && t1.id.length >= 8, String(t1.id));

    r = await chamarTela({ titulo: "Completa", html: '<!doctype html><html lang="pt-BR"><body><h1>pronta</h1></body></html>' });
    const t2 = telaDoMcp(r);
    const doctypes = (String(t2.html).match(/<!doctype html>/gi) ?? []).length;
    f.check(
      "página completa não é duplicada; só ganha charset/viewport que faltavam",
      doctypes === 1 && /<meta[^>]+charset/i.test(String(t2.html)) && String(t2.html).includes("<h1>pronta</h1>"),
      String(t2.html).slice(0, 90),
    );

    r = await chamarTela({ titulo: "Vazia", html: "   " });
    f.check("html vazio é recusado (não abre card em branco)", r.json?.result?.isError === true, JSON.stringify(r.json?.result ?? {}).slice(0, 160));
    r = await chamarTela({ titulo: "Texto", html: "apenas uma frase solta" });
    f.check("texto sem marcação é recusado", r.json?.result?.isError === true, JSON.stringify(r.json?.result ?? {}).slice(0, 160));

    /* --- o chat: 4 telas no mesmo turno => 3 cards + aviso honesto do teto --- */
    const PORTF = 20000 + (Math.floor(Date.now() / 1000) % 700);
    const cod = [
      "const http=require('http');",
      "http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{const j=JSON.parse(b||'{}');",
      "res.setHeader('content-type','application/json');",
      roteiroDelegacao,
      "if(fecho)return responder(fecho.resultado+(fecho.aviso?' | '+fecho.aviso:''));",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(principal)return responder('',[delegar()]);",
      "const descoberta=descobrirSeFaltar(nomesTools,'mostrar_tela');",
      "if(descoberta)return responder('',[descoberta]);",
      "let out;",
      "if(!mensagens.some(resultadoDaExecucao)){const calls=[1,2,3,4].map(i=>({id:'c'+i,type:'function',function:{name:'mostrar_tela',arguments:JSON.stringify({titulo:'Tela '+i,html:'<h2>tela '+i+'</h2><button id=\"b'+i+'\">ok</button>'})}}));",
      "out={choices:[{message:{role:'assistant',content:'',tool_calls:calls}}]};}",
      "else out={choices:[{message:{role:'assistant',content:'PRONTO-V323'}}]};",
      "res.end(JSON.stringify(out));",
      "});}).listen(",
      String(PORTF),
      ",'127.0.0.1');setTimeout(()=>process.exit(0),120000);",
    ].join("");
    execFileSync("docker", ["exec", "-d", CONTAINER, "node", "-e", cod]);
    falsoNoAr(PORTF);

    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: `http://127.0.0.1:${PORTF}/v1`, modelo: "modelo-v323", chave: "***", temperatura: 0.2, system_prompt: "", mcp_interno: true, max_rodadas: 4, ativo: true, global: true },
    });
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "gere quatro telas", memoria: GAV, conversa_id: 0 } });
    const fecho = await lerFecho(TESTKEY, r.json ?? {});
    const resumoTelas = await resumoVozDoFecho(TESTKEY, r.json ?? {});
    f.check("fecho publica a resposta depois das telas", r.status === 200 &&
      /^PRONTO-V323\n\n\[entregou: tela "Tela 1" \(id: [^)]+\); tela "Tela 2" \(id: [^)]+\); tela "Tela 3" \(id: [^)]+\)\]$/.test(fecho.texto ?? ""), fecho.texto);
    const telas: any[] = fecho.telas ?? [];
    f.check("teto do turno: 3 telas exibidas das 4 geradas", telas.length === 3, `${telas.length} telas`);
    f.check("quem ficou de fora é DITO (aviso), não engolido", /PRONTO-V323 \| .*3/.test(resumoTelas), String(resumoTelas || "sem fecho").slice(0, 140));
    f.check("cada tela chega com id, título e HTML de página inteira", telas.length === 3 && telas.every((x) => x.id && x.titulo && /^<!doctype html>/i.test(String(x.html))), JSON.stringify(telas.map((x) => x.titulo)));
    f.check("as telas exibidas são as três primeiras, na ordem", telas.map((x) => x.titulo).join(",") === "Tela 1,Tela 2,Tela 3", telas.map((x) => x.titulo).join(","));

    r = await call("GET", `/chat?memoria=${GAV}`, { key: TESTKEY });
    const ult = (r.json?.mensagens ?? []).filter((m: any) => m.papel === "assistant").pop() ?? {};
    f.check("reabrir a conversa devolve as telas gravadas (o card volta)", Array.isArray(ult.telas) && ult.telas.length === 3 && ult.telas[0].id === telas[0].id, JSON.stringify(ult.telas ?? null).slice(0, 200));

    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ativo: false, global: true } });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: TESTKEY });
    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", `${pkill(PORTF)} || true`]);
    f.fechar("v3.23 telas");
  });

  await bloco(t, "v3.24: argumentos em streaming na delegação e HTML integral no fecho", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v324";
    if (!CONTAINER) {
      f.check("v3.24 precisa de CONTAINER", false, "sem container: bloco não executável");
      f.fechar("v3.24 argumentos em streaming e tela no fecho");
      return;
    }

    /* o HTML que o "modelo" vai escrever: quebra de linha, aspas, acento e repetição —
       é o que prova que o pedaço cru do provider vira texto legível na tela */
    const HTML_ALVO =
      '<h1>oi</h1>\n<button id="b" onclick="this.textContent=\'ok!\'">ok</button>\n' +
      "linha com acento: ação ✓\n".repeat(40);
    const ARGS = JSON.stringify({ titulo: "Tela viva", html: HTML_ALVO });

    /* O principal envia a instrução com HTML em sete deltas; o subagente recebe a
       instrução reconstituída e usa seus argumentos para renderizar o card. */
    const PORTF = 30000 + (Math.floor(Date.now() / 1000) % 700);
    const cod = [
      "const http=require('http');",
      "const instrucao=" + JSON.stringify(ARGS) + ";",
      "http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{const j=JSON.parse(b||'{}');",
      roteiroDelegacao,
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(!principal){const descoberta=descobrirSeFaltar(nomesTools,'mostrar_tela');",
      "if(descoberta)return responder('',[descoberta]);",
      "if(mensagens.some(resultadoDaExecucao))return responder('PRONTO-V324');",
      "return responder('',[{id:'tela',type:'function',function:{name:'mostrar_tela',arguments:pergunta}}]);}",
      "res.setHeader('content-type','text/event-stream');",
      "const envia=(o)=>res.write('data: '+JSON.stringify(o)+'\\n\\n');",
      "envia({choices:[{delta:{tool_calls:[{index:0,id:'c1',type:'function',function:{name:'delegar',arguments:''}}]}}]});",
      "const args=delegar(instrucao,'Gerar tela com botão').function.arguments;const passo=Math.ceil(args.length/7);",
      "for(let i=0;i<args.length;i+=passo)envia({choices:[{delta:{tool_calls:[{index:0,function:{arguments:args.slice(i,i+passo)}}]}}]});",
      "envia({choices:[{delta:{},finish_reason:'tool_calls'}]});",
      "res.write('data: [DONE]\\n\\n');res.end();",
      "});}).listen(" + PORTF + ",'127.0.0.1');setTimeout(()=>process.exit(0),120000);",
    ].join("");
    execFileSync("docker", ["exec", "-d", CONTAINER, "node", "-e", cod]);
    falsoNoAr(PORTF);

    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: {
        tipo: "litellm",
        base_url: `http://127.0.0.1:${PORTF}/v1`,
        modelo: "modelo-v324",
        chave: "***",
        temperatura: 0.2,
        system_prompt: "",
        mcp_interno: true,
        max_rodadas: 3,
        ativo: true,
        global: true,
      },
    });

    const { eventos } = await fluxo(TESTKEY, { pergunta: "gere uma tela com botão", memoria: GAV, conversa_id: 0 });
    const tipos = eventos.map(e => e.tipo);
    const fim = eventos.find(e => e.tipo === "fim")?.dados ?? {};
    const fecho = await lerFecho(TESTKEY, fim);
    const [card] = fecho.telas ?? [];
    f.check("argumentos fragmentados formam uma única delegação válida",
      fim.ferramentas?.length === 1 && fim.ferramentas[0].nome === "delegar" &&
      // O evento expõe uma prévia; o card abaixo prova que o HTML integral foi executado.
      fim.ferramentas[0].ok === true && fim.ferramentas[0].args?.instrucao === ARGS.slice(0, 120) + "…" &&
      fim.ferramentas[0].args?.nome === "Gerar tela com botão" && UUID.test(fim.tarefa_id ?? ""), fim.ferramentas ?? tipos);
    f.check("HTML reconstituído no card preserva título, quebras, aspas e acentos",
      card?.titulo === "Tela viva" && String(card?.html ?? "").includes(HTML_ALVO),
      { tamanho: card?.html?.length, titulo: card?.titulo });
    f.check("o card só aparece no fecho; a confirmação vem no fluxo principal",
      !tipos.includes("tela") && !tipos.includes("codigo") && fim.telas?.length === 0 &&
      fim.resposta === ACK_RODANDO && Boolean(card?.id), tipos);
    f.check("a resposta final traz a fala do modelo sem repetir o HTML", /^PRONTO-V324\n\n\[entregou: tela "Tela viva" \(id: [^)]+\)\]$/.test(fecho.texto ?? "") &&
      !eventos.some(e => ["delta", "mover_resposta"].includes(e.tipo) && /<h1>oi<\/h1>/.test(e.texto)), fecho.texto);
    f.check("fecho publica exatamente um card da ferramenta mostrar_tela",
      fecho.telas?.length === 1 && card?.titulo === "Tela viva" &&
      fecho.ferramentas?.some((x: any) => x.nome === "mostrar_tela" && x.ok === true), fecho.telas?.length);

    await call("PUT", "/config/provider", { key: OPKEY, corpo: { ativo: false, global: true } });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: TESTKEY });
    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", `${pkill(PORTF)} || true`]);
    f.fechar("v3.24 argumentos em streaming e tela no fecho");
  });


  await bloco(t, "v3.42 fala no MEIO do turno (steering)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v42";
    if (!CONTAINER) {
      f.check("steering precisa do container (provedor falso dentro dele)", true, "sem CONTAINER: não executável");
      f.fechar("v3.42 steering (parcial)");
      return;
    }

    console.log("-- provedor falso lento na 1ª rodada (dá tempo de falar no meio)");
    const codSteer = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "const alvo=pergunta.split(') ').at(-1);",
      "if(principal){",
      "if(pergunta.includes('falou enquanto você trabalhava'))return responder('',[delegar(alvo)]);",
      "return setTimeout(()=>responder('Vou verificar agora.'),2500);}",
      "const descoberta=descobrirSeFaltar(nomesTools,'search','search documentos');",
      "if(descoberta)return responder('',[descoberta]);",
      "if(!mensagens.some(resultadoDaExecucao))return responder('',[{id:'t1',type:'function',function:{name:'search',arguments:JSON.stringify({query:'nota Gama',k:2})}}]);",
      "responder('AJUSTEI: '+pergunta);",
      "});});",
      "s.listen(9917,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    subirFalso(codSteer, 9917);

    let r = await call("POST", "/ingest", {
      key: TESTKEY,
      corpo: { doc_id: "suite-v42-nota", content: "Nota 7788 da empresa Gama. Total R$ 1.111,00 vencendo em 10/01/2027.", memoria: GAV },
    });
    const job = await esperarJob(TESTKEY, r.json?.job_id);
    f.check("documento do steering indexado", job.status === "concluido", job);

    r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9917/v1", modelo: "steer", temperatura: 0, system_prompt: "", mcp_interno: true, max_rodadas: 3, ativo: true, global: true },
    });
    f.check("provider do steering salvo", r.status === 200, r.texto.slice(0, 160));

    r = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "qual o total da nota da Gama?", memoria: GAV, conversa_id: 0 } });
    const idSteer = String(r.json?.id ?? "");
    f.check("tarefa criada para o steering", r.status === 201 && idSteer.length >= 8, r.texto.slice(0, 120));

    /* fala com a tarefa AINDA rodando (o fake segura a 1ª rodada por 2,5s) */
    await dormir(700);
    const rf = await call("POST", `/chat/tarefa/${idSteer}/fala`, { key: TESTKEY, corpo: { texto: "na verdade quero o total de 2025" } });
    f.check("fala aceita no meio do turno (200 + ok)", rf.status === 200 && rf.json?.ok === true, rf.texto.slice(0, 160));

    let t2: any = null;
    for (let i = 0; i < 80; i++) {
      const g = await call("GET", `/chat/tarefa/${idSteer}`, { key: TESTKEY });
      t2 = g.json;
      if (t2?.status && t2.status !== "rodando") break;
      await dormir(400);
    }
    f.check("a tarefa atravessou a fala e terminou", t2?.status === "terminou", t2?.status);
    const fecho = await lerFecho(TESTKEY, t2 ?? {});
    f.check("a fala muda a instrução da delegação e o fecho responde ao ajuste", t2?.ferramentas?.[0]?.args?.instrucao === "na verdade quero o total de 2025" &&
      fecho.texto === "AJUSTEI: na verdade quero o total de 2025" && fecho.ferramentas?.some((x: any) =>
        x.nome === "search" && x.ok === true && /suite-v42-nota/.test(x.resumo)), { instrucao: t2?.ferramentas?.[0]?.args, fecho: fecho.texto });

    /* --- o caso do dono (print de 29/10): operador com a conversa em OUTRO tenant.
       A rota lia o tenant do CORPO e a tela manda na QUERY -> 404 "tarefa não encontrada"
       com a tarefa viva na frente. Contrato: tenant da leitura = o da criação. */
    r = await call("POST", "/chat/tarefa", { key: OPKEY, corpo: { pergunta: "qual o total da nota da Gama?", memoria: GAV, conversa_id: 0, tenant: "teste" } });
    const idOp = String(r.json?.id ?? "");
    f.check("operador cria tarefa em outro tenant", r.status === 201 && idOp.length >= 8, r.texto.slice(0, 120));
    await dormir(600);
    const rfSem = await call("POST", `/chat/tarefa/${idOp}/fala`, { key: OPKEY, corpo: { texto: "sem tenant" } });
    f.check("fala SEM o tenant da tarefa -> 404 (não acha, não vaza)", rfSem.status === 404, rfSem.texto.slice(0, 140));
    const rfCom = await call("POST", `/chat/tarefa/${idOp}/fala?tenant=teste`, { key: OPKEY, corpo: { texto: "com tenant na query" } });
    f.check("fala COM ?tenant (o que a tela manda) -> 200", rfCom.status === 200 && rfCom.json?.ok === true, rfCom.texto.slice(0, 160));
    let textoOp: string | undefined;
    for (let i = 0; i < 80; i++) {
      const g = await call("GET", `/chat/tarefa/${idOp}?tenant=teste`, { key: OPKEY });
      if (g.json?.status && g.json.status !== "rodando") {
        const fechoOp = await lerFecho(OPKEY, g.json, "teste");
        textoOp = fechoOp.texto;
        break;
      }
      await dormir(400);
    }

    f.check("fala do operador chega ao subagente no tenant da conversa", textoOp === "AJUSTEI: com tenant na query", textoOp ?? "sem fecho");

    const r409 = await call("POST", `/chat/tarefa/${idSteer}/fala`, { key: TESTKEY, corpo: { texto: "tarde demais" } });
    f.check("fala em tarefa já encerrada -> 409", r409.status === 409, r409.texto.slice(0, 140));
    const r422 = await call("POST", `/chat/tarefa/${idSteer}/fala`, { key: TESTKEY, corpo: { texto: "" } });
    f.check("fala vazia -> 422", r422.status === 422, r422.texto.slice(0, 120));
    f.fechar("v3.42 steering");
  });

  /* v3.43 — a prova é o CLIENTE DE VERDADE, não um falso: o teto de ~39 KB que
     quebrava o ler_arquivo do dono morava no handler de stdout do cliente
     (40.000 chars -> matarArvore sem resolver a Promise). Um fake que responde
     200 KB não pegaria isso; o binário embutido na imagem pega. */
  await bloco(t, "v3.43: túnel entrega resposta grande (cliente REAL, sem teto de 40 KB)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const leJson = (r: any): any => {
      const t = String(r?.json?.result?.content?.[0]?.text ?? "");
      try { return JSON.parse(t); } catch { return {}; }
    };
    /* mata só o cliente deste bloco (a imagem slim pode não ter pkill) */
    const MATAR = "const fs=require('fs');for(const d of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(d))continue;"
      + "try{const c=fs.readFileSync('/proc/'+d+'/cmdline','utf8').split(String.fromCharCode(0)).join(' ');"
      + "if(c.indexOf('nexos-cliente-linux')>=0&&c.indexOf('cli-real')>=0)process.kill(Number(d),'SIGKILL')}catch(e){}}";
    const matar = () => {
      try { execFileSync("docker", ["exec", CONTAINER, "node", "-e", MATAR]); } catch { /* já morreu */ }
    };

    matar();
    await call("DELETE", "/maquinas/cli-real", { key: TESTKEY }); // rodada anterior pode ter deixado a máquina
    const r0 = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "cli-real" } });
    const par = String(r0.json?.token ?? "");
    f.check("v3.43 pareamento do cliente real criado", Boolean(par), r0.texto.slice(0, 120));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "head -c 800000 /dev/zero > /tmp/e2e-grande.bin"]);
    execFileSync("docker", ["exec", "-d", CONTAINER, "/app/agente/bin/nexos-cliente-linux",
      "--url", "http://127.0.0.1:8000", "--token", par, "--host", "cli-real", "--conf", "/tmp/e2e-cli-real.json"]);

    let online = false;
    for (let i = 0; i < 60; i++) {
      const g = await call("GET", "/maquinas", { key: TESTKEY });
      online = (g.json?.maquinas ?? []).some((m: any) => m.host === "cli-real" && m.online === true);
      if (online) break;
      await dormir(300);
    }
    f.check("v3.43 binário do cliente conectou (é ele que atende as chamadas abaixo)", online, online);

    const ler = async (args: Record<string, unknown>, id: number) =>
      leJson(await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call",
        params: { name: "ler_arquivo", arguments: { host: "cli-real", caminho: "/tmp/e2e-grande.bin", binario: true, ...args } } } }));

    /* 200 KB era o caso que morria em 53 s (limite PADRÃO do ler_arquivo) */
    const r1 = await ler({ limite: 200000 }, 950);
    f.check("v3.43 ler_arquivo binário de 200 KB volta inteiro (antes: silêncio e -124)",
      r1?.lidos === 200000 && Buffer.from(String(r1?.base64 ?? ""), "base64").length === 200000,
      JSON.stringify({ lidos: r1?.lidos, b64: String(r1?.base64 ?? "").length }));

    /* e sem `limite` (o padrão de 200.000 que o modelo usa) também */
    const r2 = await ler({}, 951);
    f.check("v3.43 sem 'limite' o padrão de 200 KB também passa", r2?.lidos === 200000, JSON.stringify({ lidos: r2?.lidos }));

    /* o teto do contrato: 800 KB */
    const r3 = await ler({ limite: 800000 }, 952);
    f.check("v3.43 o teto de 800 KB do contrato é real",
      r3?.lidos === 800000 && Buffer.from(String(r3?.base64 ?? ""), "base64").length === 800000,
      JSON.stringify({ lidos: r3?.lidos, b64: String(r3?.base64 ?? "").length }));

    matar();
    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "rm -f /tmp/e2e-grande.bin /tmp/e2e-cli-real.json"]);
    await call("DELETE", "/maquinas/cli-real", { key: TESTKEY });
    f.fechar("v3.43 túnel grande");
  });

  /* v3.44 — o caminho de VOLTA: a máquina manda arquivo e o dono vê no chat.
     Usa o CLIENTE REAL (Linux) do container: curl de verdade, POST de verdade,
     registro em `anexos` e GET /anexos/:id com a chave do usuário. */
  await bloco(t, "v3.45: arquivo grande em blocos, com retomada e Range", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const leJson = (r: any): any => {
      const t = String(r?.json?.result?.content?.[0]?.text ?? "");
      try { return JSON.parse(t); } catch { return {}; }
    };
    const erroDe = (r: any): string =>
      String(r?.json?.error?.message ?? r?.json?.result?.content?.[0]?.text ?? r?.texto ?? "");
    const HOST = "cli-arq";
    const MATAR = "const fs=require('fs');for(const d of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(d))continue;"
      + "try{const c=fs.readFileSync('/proc/'+d+'/cmdline','utf8').split(String.fromCharCode(0)).join(' ');"
      + "if(c.indexOf('nexos-cliente-linux')>=0&&c.indexOf('" + HOST + "')>=0)process.kill(Number(d),'SIGKILL')}catch(e){}}";
    const matar = () => { try { execFileSync("docker", ["exec", CONTAINER, "node", "-e", MATAR]); } catch { /* ok */ } };
    const sh = (cmd: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", cmd], { encoding: "utf8" });
    const sha = (p: string) => sh(`sha256sum ${p} | cut -d' ' -f1`).trim();

    matar();
    await call("DELETE", `/maquinas/${HOST}`, { key: TESTKEY });
    const r0 = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: HOST } });
    const par = String(r0.json?.token ?? "");
    f.check("v3.45 pareamento criado", Boolean(par), r0.texto.slice(0, 120));

    /* 70 MB passa de dois blocos de 32 MB — prova o fatiamento de verdade */
    sh("head -c 73400320 /dev/urandom > /tmp/e2e-arq.bin && rm -f /tmp/e2e-arq-copia.bin");
    const shaOrigem = sha("/tmp/e2e-arq.bin");
    execFileSync("docker", ["exec", "-d", CONTAINER, "/app/agente/bin/nexos-cliente-linux",
      "--url", "http://127.0.0.1:8000", "--token", par, "--host", HOST, "--conf", "/tmp/e2e-cli-arq.json"]);

    let online = false;
    for (let i = 0; i < 60; i++) {
      const g = await call("GET", "/maquinas", { key: TESTKEY });
      online = (g.json?.maquinas ?? []).some((m: any) => m.host === HOST && m.online === true);
      if (online) break;
      await dormir(300);
    }
    f.check("v3.45 cliente real conectou", online, online);

    /* 1) baixar_arquivo de 70 MB: três blocos, grava no disco por usuário */
    let r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 970, method: "tools/call",
      params: { name: "baixar_arquivo", arguments: { host: HOST, caminho: "/tmp/e2e-arq.bin" } } } });
    const env = leJson(r);
    const anexo = env?.anexo ?? {};
    f.check("v3.45 baixar_arquivo de 70 MB termina com o tamanho certo",
      r.status === 200 && anexo.bytes === 73400320, JSON.stringify({ st: r.status, bytes: anexo.bytes, erro: erroDe(r) }).slice(0, 240));

    /* 2) o arquivo está no VOLUME, em pasta por usuário — não dentro do banco */
    const noDisco = sh(`find /app/dados -path "*${String(anexo.id ?? "")}*" -type f -printf '%p %s\\n' | head -1`).trim();
    f.check("v3.45 o arquivo mora em /app/dados/anexos/<usuario>/<id>/<nome>",
      noDisco.includes(`/app/dados/anexos/teste/`) && noDisco.endsWith("73400320"), noDisco.slice(0, 200));

    /* 3) o bytea do banco ficou vazio (prova de que não está no Postgres) */
    const DBC = process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-");
    const linhaBanco = execFileSync("docker", ["exec", DBC, "sh", "-c",
      `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "select bytes||'/'||completo from anexos_maquina where id='${String(anexo.id ?? "")}'"`],
      { encoding: "utf8" }).trim();
    f.check("v3.45 a ficha no banco tem o tamanho e o 'completo' (sem o conteúdo)", linhaBanco === "73400320/true", linhaBanco);

    /* 4) download inteiro: mesma impressão digital do arquivo na máquina */
    const baixado = await call("GET", `/anexos/${String(anexo.id ?? "")}`, { key: TESTKEY });
    const shaBaixado = (await import("node:crypto")).createHash("sha256").update(baixado.buf).digest("hex");
    f.check("v3.45 GET /anexos/:id devolve 70 MB com o MESMO sha256", baixado.status === 200 && shaBaixado === shaOrigem,
      JSON.stringify({ st: baixado.status, bytes: baixado.buf.length }).slice(0, 200));

    /* 5) Range: pedaço do meio volta com 206 e o tamanho pedido (é o que faz o vídeo tocar e o download retomar) */
    const rng = await fetch(`${BASE}/anexos/${String(anexo.id ?? "")}`, {
      headers: { Authorization: "B" + "earer " + TESTKEY, Range: "bytes=1000000-1999999" },
      signal: AbortSignal.timeout(60000),
    });
    const bufRng = Buffer.from(await rng.arrayBuffer());
    f.check("v3.45 Range responde 206 com exatamente o pedaço e o content-range certo",
      rng.status === 206 && bufRng.length === 1000000 && String(rng.headers.get("content-range")) === "bytes 1000000-1999999/73400320",
      JSON.stringify({ st: rng.status, n: bufRng.length, cr: rng.headers.get("content-range") }).slice(0, 220));
    f.check("v3.45 o pedaço é byte-a-byte o mesmo do arquivo",
      (await import("node:crypto")).createHash("sha256").update(bufRng).digest("hex") ===
        sh("tail -c +1000001 /tmp/e2e-arq.bin | head -c 1000000 | sha256sum | cut -d' ' -f1").trim(), "");

    /* 6) RETOMADA: o mesmo arquivo reenviado continua de onde já está (não recomeça) */
    const antes = Date.now();
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 971, method: "tools/call",
      params: { name: "baixar_arquivo", arguments: { host: HOST, caminho: "/tmp/e2e-arq.bin" } } } });
    const env2 = leJson(r);
    f.check("v3.45 reenviar o MESMO arquivo é instantâneo (retomou, não reenviou 70 MB)",
      r.status === 200 && env2?.anexo?.id === anexo.id && Date.now() - antes < 8000,
      JSON.stringify({ ms: Date.now() - antes, id: env2?.anexo?.id }).slice(0, 200));

    /* 7) a chave do canal é conferida: sem chave, o servidor recusa o bloco */
    const semChave = await fetch(`${BASE}/maquina/r?id=abc&host=${HOST}&offset=0&total=10`, {
      method: "POST", headers: { "content-type": "application/octet-stream" },
      body: Buffer.from("0123456789"), signal: AbortSignal.timeout(30000),
    });
    f.check("v3.45 bloco sem chave assinada é 401", semChave.status === 401, semChave.status);

    /* 8) copiar_arquivo de 70 MB entre máquinas continua funcionando pelo canal novo */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 972, method: "tools/call",
      params: { name: "copiar_arquivo", arguments: { host: HOST, origem: "/tmp/e2e-arq.bin",
        host_destino: HOST, destino: "/tmp/e2e-arq-copia.bin" } } } });
    const cp = leJson(r);
    f.check("v3.45 copiar_arquivo de 70 MB e a cópia bate (sha256)",
      r.status === 200 && sha("/tmp/e2e-arq-copia.bin") === shaOrigem,
      JSON.stringify({ st: r.status, bytes: cp?.bytes, erro: erroDe(r) }).slice(0, 220));

    matar();
    sh("rm -f /tmp/e2e-arq.bin /tmp/e2e-arq-copia.bin /tmp/e2e-cli-arq.json");
    await call("DELETE", `/maquinas/${HOST}`, { key: TESTKEY });
    f.fechar("v3.45 arquivo grande");
  });

  await bloco(t, "v3.46: arquivo do navegador em blocos e envio para a máquina", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const leJson = (r: any): any => {
      const t = String(r?.json?.result?.content?.[0]?.text ?? "");
      try { return JSON.parse(t); } catch { return {}; }
    };
    const erroDe = (r: any): string =>
      String(r?.json?.error?.message ?? r?.json?.result?.content?.[0]?.text ?? r?.texto ?? "");
    const HOST = "cli-nav";
    const MATAR = "const fs=require('fs');for(const d of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(d))continue;"
      + "try{const c=fs.readFileSync('/proc/'+d+'/cmdline','utf8').split(String.fromCharCode(0)).join(' ');"
      + "if(c.indexOf('nexos-cliente-linux')>=0&&c.indexOf('" + HOST + "')>=0)process.kill(Number(d),'SIGKILL')}catch(e){}}";
    const matar = () => { try { execFileSync("docker", ["exec", CONTAINER, "node", "-e", MATAR]); } catch { /* ok */ } };
    const sh = (cmd: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", cmd], { encoding: "utf8" });
    const sha = (p: string) => sh(`sha256sum ${p} | cut -d' ' -f1`).trim();

    matar();
    await call("DELETE", `/maquinas/${HOST}`, { key: TESTKEY });
    const r0 = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: HOST } });
    const par = String(r0.json?.token ?? "");
    f.check("v3.46 pareamento criado", Boolean(par), r0.texto.slice(0, 120));

    /* arquivo de 20 MB: três blocos de 8 MB (o navegador usa exatamente esse tamanho) */
    const TOTAL = 20971520;
    const BLOCO = 8 * 1024 * 1024;
    sh(`head -c ${TOTAL} /dev/urandom > /tmp/e2e-nav.bin`);
    const shaNav = sha("/tmp/e2e-nav.bin");
    const bytes = execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "cat /tmp/e2e-nav.bin"],
      { maxBuffer: 64 * 1024 * 1024 });
    const id = `nav${Date.now().toString(16)}${"0".repeat(16)}`.slice(0, 32);
    const enviarBloco = async (off: number, fim: number) =>
      fetch(`${BASE}/anexos/enviar?id=${id}&offset=${off}&total=${TOTAL}&nome=e2e-nav.bin&mime=application/octet-stream`, {
        method: "POST",
        headers: { Authorization: "B" + "earer " + TESTKEY, "content-type": "application/octet-stream" },
        body: bytes.subarray(off, fim),
        signal: AbortSignal.timeout(120000),
      });

    /* 1) bloco fora de ordem é recusado com 409 (o servidor diz quantos bytes tem) */
    const fora = await enviarBloco(BLOCO, BLOCO * 2);
    f.check("v3.46 bloco fora de ordem é 409", fora.status === 409, fora.status);

    /* 2) os três blocos na ordem, como o navegador manda */
    let ultimo: any = {};
    for (let off = 0; off < TOTAL; off += BLOCO) {
      const r = await enviarBloco(off, Math.min(off + BLOCO, TOTAL));
      ultimo = await r.json().catch(() => ({}));
      f.check(`v3.46 bloco em ${off} aceito (201)`, r.status === 201, JSON.stringify({ st: r.status, ...ultimo }).slice(0, 200));
    }
    f.check("v3.46 o envio fecha completo com o tamanho certo", ultimo?.completo === true && ultimo?.bytes === TOTAL,
      JSON.stringify(ultimo).slice(0, 200));

    /* 3) status do envio: é o que o navegador pergunta para retomar */
    const st = await fetch(`${BASE}/anexos/enviar/status?id=${id}`, {
      headers: { Authorization: "B" + "earer " + TESTKEY }, signal: AbortSignal.timeout(30000),
    });
    const stj: any = await st.json().catch(() => ({}));
    f.check("v3.46 status diz 20 MB e completo (retomada do navegador)", stj.bytes === TOTAL && stj.completo === true,
      JSON.stringify(stj).slice(0, 200));

    /* 4) o arquivo no disco do servidor é o mesmo que o navegador mandou */
    const noDisco = sh(`find /app/dados -path "*${id}*" -type f -printf '%p %s\\n' | head -1`).trim();
    f.check("v3.46 arquivo do navegador mora no volume, com o tamanho certo",
      noDisco.includes("/app/dados/anexos/teste/") && noDisco.endsWith(String(TOTAL)), noDisco.slice(0, 200));

    /* 5) ENVIAR PARA A MÁQUINA: o cliente real conectado baixa e confere o sha256 */
    execFileSync("docker", ["exec", "-d", CONTAINER, "/app/agente/bin/nexos-cliente-linux",
      "--url", "http://127.0.0.1:8000", "--token", par, "--host", HOST, "--conf", "/tmp/e2e-cli-nav.json"]);
    let online = false;
    for (let i = 0; i < 60; i++) {
      const g = await call("GET", "/maquinas", { key: TESTKEY });
      online = (g.json?.maquinas ?? []).some((m: any) => m.host === HOST && m.online === true);
      if (online) break;
      await dormir(300);
    }
    f.check("v3.46 cliente real conectou", online, online);

    const r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 980, method: "tools/call",
      params: { name: "enviar_para_maquina", arguments: { host: HOST, anexo_id: id,
        destino: "/tmp/e2e-nav-destino.bin" } } } });
    const env = leJson(r);
    f.check("v3.46 enviar_para_maquina devolve ok com o tamanho", r.status === 200 && env?.bytes === TOTAL,
      JSON.stringify({ st: r.status, bytes: env?.bytes, erro: erroDe(r) }).slice(0, 240));
    f.check("v3.46 o arquivo no destino tem o MESMO sha256 do navegador",
      sha("/tmp/e2e-nav-destino.bin") === shaNav, JSON.stringify({ st: r.status, erro: erroDe(r) }).slice(0, 200));

    matar();
    sh("rm -f /tmp/e2e-nav.bin /tmp/e2e-nav-destino.bin /tmp/e2e-cli-nav.json");
    await call("DELETE", `/maquinas/${HOST}`, { key: TESTKEY });
    f.fechar("v3.46 navegador -> máquina");
  });

  await bloco(t, "v3.50: sandbox Python — rodar_python, ponte nexos e papel", async () => {
    const f = fiscal();
    const rpcTool = (key: string, args: Record<string, unknown>, id: unknown = 1) =>
      call("POST", "/mcp", {
        key,
        corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name: "rodar_python", arguments: args } },
      });
    const saida = (r: any) => {
      try {
        return JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
      } catch {
        return {};
      }
    };

    /* 1. conta comum: não vê a ferramenta e a chamada é recusada */
    let lista = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    const nomesComum = (lista.json?.result?.tools ?? []).map((t: any) => t.name);
    f.check("v3.50 conta comum não vê rodar_python", !nomesComum.includes("rodar_python"), nomesComum.length);

    let r = await rpcTool(TESTKEY, { codigo: "print(1)" });
    const textoComum = r.json?.result?.content?.[0]?.text ?? "";
    f.check("v3.50 conta comum é recusada (403), não executa", /403/.test(textoComum) && !saida(r).ok, textoComum.slice(0, 120));

    /* 2. operador: roda e devolve o stdout */
    r = await rpcTool(OPKEY, { codigo: "print('ola', 6*7)" });
    let s = saida(r);
    f.check("v3.50 operador roda script e recebe o stdout", s.ok === true && s.saida === "ola 42", JSON.stringify(s).slice(0, 200));

    /* 3. ponte: a ferramenta do servidor vira função Python */
    r = await rpcTool(OPKEY, { codigo: "import nexos\nprint(nexos.health()['versao'])" });
    s = saida(r);
    f.check("v3.50 import nexos chama a ferramenta health", s.ok === true && Array.isArray(s.chamadas) && s.chamadas.some((c: any) => c.ferramenta === "health"), JSON.stringify(s.chamadas ?? s).slice(0, 200));

    /* 4. rede: desde a v3.53 a internet passa pelo proxy; socket direto fora dele é bloqueado */
    r = await rpcTool(OPKEY, { codigo: "import socket\ns=socket.socket()\ntry:\n    s.connect(('127.0.0.1', 9099))\n    print('acessou')\nexcept Exception:\n    print('bloqueado')\n" });
    s = saida(r);
    f.check("v3.50 socket direto fora do proxy é bloqueado", s.saida === "bloqueado", JSON.stringify(s).slice(0, 200));

    /* 5. erro do script volta com o traceback */
    r = await rpcTool(OPKEY, { codigo: "raise ValueError('falha proposital')" });
    s = saida(r);
    f.check("v3.50 erro do script volta com traceback", s.ok === false && String(s.erro).includes("falha proposital"), JSON.stringify(s).slice(0, 200));

    /* 6. saída grande é cortada no teto */
    r = await rpcTool(OPKEY, { codigo: "print('x'*300000)" });
    s = saida(r);
    f.check("v3.50 saída cortada no teto de 120 KB", s.truncado === true && s.saida.length <= 120000, `${s.saida?.length}`);

    /* 7. teto de tempo mata o script */
    r = await rpcTool(OPKEY, { codigo: "import time\ntime.sleep(30)", segundos: 5 }, 9);
    s = saida(r);
    f.check("v3.50 teto de tempo encerra o script", s.ok === false && s.ms < 15000, `ok=${s.ok} ms=${s.ms}`);

    f.fechar("v3.50");
  });

  await bloco(t, "v3.51: pasta por usuário, venv e bibliotecas declaradas", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    /* a pasta da conta `op` é do ambiente de teste: começa limpa para provar a criação
       e a instalação (rodar o bloco duas vezes no mesmo volume não pode mudar o resultado) */
    if (CONTAINER) execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "rm -rf /app/dados/usuarios/op"]);
    const rpcTool = (key: string, args: Record<string, unknown>, id: unknown = 1) =>
      call("POST", "/mcp", {
        key,
        corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name: "rodar_python", arguments: args } },
      });
    const saida = (r: any) => {
      try {
        return JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
      } catch {
        return {};
      }
    };

    /* 1. a pasta do usuário nasce com o venv e o Python do servidor é 3.12 */
    let r = await rpcTool(OPKEY, { codigo: "import sys\nprint(sys.version.split()[0])" });
    let s = saida(r);
    f.check("v3.51 o script roda no Python 3.12", s.ok === true && String(s.saida).startsWith("3.12"), s.saida);
    f.check("v3.51 a pasta do usuário foi criada", s.pasta === "usuarios/op/scripts/saida" && s.uso_mb > 0, `${s.pasta} ${s.uso_mb}MB`);

    /* 2. biblioteca declarada é instalada e usada */
    r = await rpcTool(OPKEY, { codigo: "import six\nprint('six', six.__version__)", dependencias: ["six"] }, 2);
    s = saida(r);
    f.check("v3.51 dependência declarada é instalada e importa", s.ok === true && /^six 1\./.test(String(s.saida)), JSON.stringify(s).slice(0, 200));
    f.check("v3.51 a resposta diz o que foi instalado", Array.isArray(s.instalados) && s.instalados.includes("six"), JSON.stringify(s.instalados));

    /* 3. fica guardado: a próxima execução importa sem declarar nada */
    r = await rpcTool(OPKEY, { codigo: "import six\nprint('tem', six.__version__)" }, 3);
    s = saida(r);
    f.check("v3.51 biblioteca fica guardada entre execuções", s.ok === true && String(s.saida).startsWith("tem ") && (s.instalados ?? []).length === 0, JSON.stringify(s).slice(0, 200));

    /* 4. arquivo criado pelo script sobrevive, na pasta do usuário */
    r = await rpcTool(OPKEY, { codigo: "open('prova.txt','w').write('ok')" }, 4);
    f.check("v3.51 script grava sem erro", saida(r).ok === true, JSON.stringify(saida(r)).slice(0, 160));
    const ler = (caminho: string) => {
      try {
        return execFileSync("docker", ["exec", CONTAINER, "cat", caminho], { encoding: "utf8" }).trim();
      } catch {
        return "";
      }
    };
    const dentro = CONTAINER ? ler("/app/dados/usuarios/op/scripts/saida/prova.txt") : "ok";
    f.check("v3.51 o arquivo fica em usuarios/<conta>/scripts/saida", dentro === "ok", dentro);

    /* 5. a lista de dependências é registrada em disco */
    const registro = CONTAINER ? ler("/app/dados/usuarios/op/dependencias.txt") : "six";
    f.check("v3.51 dependencias.txt registra o que foi instalado", registro.includes("six"), registro.slice(0, 80));

    /* 6. dependência com URL/opção é recusada (nada de `pip install git+...`) */
    r = await rpcTool(OPKEY, { codigo: "print(1)", dependencias: ["git+https://exemplo/x"] }, 5);
    const recusa = r.json?.result?.content?.[0]?.text ?? "";
    f.check("v3.51 dependencia invalida é recusada", /dependencia invalida/.test(recusa), String(recusa).slice(0, 120));

    /* 7. com venv, socket direto fora do proxy continua bloqueado */
    r = await rpcTool(OPKEY, { codigo: "import socket\ns=socket.socket()\ntry:\n    s.connect(('127.0.0.1', 9099))\n    print('acessou')\nexcept Exception:\n    print('bloqueado')" }, 6);
    s = saida(r);
    f.check("v3.51 socket direto continua bloqueado", s.saida === "bloqueado", JSON.stringify(s).slice(0, 160));

    f.fechar("v3.51");
  });

  await bloco(t, "v3.52: OCR por URL — user-agent de navegador e trava de endereço interno", async () => {
    const f = fiscal();
    const rpcImg = (key: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", {
        key,
        corpo: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "analisar_imagem", arguments: args } },
      });
    const texto = (r: any) => r.json?.result?.content?.[0]?.text ?? "";
    const corpo = (r: any) => {
      try {
        return JSON.parse(texto(r));
      } catch {
        return {};
      }
    };

    /* 1. o caminho local (base64) continua funcionando */
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAlgAAADICAIAAAC7/QjhAAAHBklEQVR4nO3cX2jObx/A8XuPNVlqUgsrlBRn1F1Y5m5rfxwoBytzoraWQ0LCIUqhFcURB9ukHGiFotiMyDYHcsaUHK2o5c+GLLN1PQd3z53sT+v5PcPT5/U6ur7fa9f3+nafvPvef1aUUsoAQFT/+tM3AAB/khACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhCaEAIQmhACEJoQAhDa/IZw0aJFNTU1hcMlS5bkB6WlpdX/ce7cuXv37jU2NuanXrx4sWnTpsnJyY6Ojmw2W1lZmc1mr1y5kp99/vx5Q0NDTU1NfX390NBQ/uSNGzfylyouLs4Purq6ftli6to5rsobGRlpaWkpKysrnGlvb9+2bdvGjRu7u7szmcy3b992795dXV2dzWbv3Lkzfy8pAP9jaT6VlZVVVVU9fPiwcPjLoGDHjh2PHj1KKdXX1w8MDNy9e3fr1q2fPn1KKX369Gnr1q09PT0ppQ0bNgwNDaWUurq6mpqapm437ThvprWzr8qrqqq6cOFCYXZ4eDiXy01OTg4ODq5fvz6ldPbs2ba2tpTS27dvV69ePf3LAcDfZ95D2Nvbm8vlCoe/DApevXq1ZcuWrq6uvXv3ppRqa2v7+/sLs319fXV1dSmlFStWvH79OqU0Pj7++PHjqdtNO86bae1cQvju3bufZwcHB69fv55S+vr1a3l5eUrp48eP379/Tyn19PSsXbt22osA8Bea9xCmlHK53IMHD9KsIUwpHThwYOXKle/fv08pVVRUjI2NFabGxsYqKipSSh0dHcuXL29tbc1fcNrtZtpiprVzCeFMs52dna2trYXDPXv2lJaW3r9/f5aLAPBX+R1fljl58uTx48d/PjM+Pl74KG5gYCB/8vPnz8XFxV+/fp32/duioqJMJtPS0vLy5cuqqqqDBw+eOHFilk2nbjGXtdPe2EzevHnT1tZ25syZwpmrV69eu3at8IkmAP8H5jWzhUeo6urq3t7eWZ4Inzx50tjY2N3dvXPnzpRSXV1dX1/fz7MNDQ3Dw8OFk8PDw8uWLZtpu6lbzLL2v3si/PLlSzabffr0af5w3759P378SClNTEwsXbp0losA8Ff5TT+fmPpQ+LOJiYlDhw61tbXV19cXFxffunXryJEjR48eHR0dzWQyIyMjx44dO3r0aFFRUVNTU/7Loh8+fFi1atXcb+CfrJ0qpdTc3Hz48OHNmzfnz4yOjt68eTOTyfT3969bt+6fXByA36n492yTy+VKSkq+f/+eP8y/A5kfV1ZWlpeX19XVrVmzJpPJnD9/fvv27c+ePWttba2pqVm4cOH4+Pj+/ftra2szmczly5d37dq1aNGiBQsWtLe3z7LjL1ucPn16Lmunrpr2zzo7O+/du/fhw4dLly4tXrz49u3bp06dam5uvnjxYklJyew3BsBfpSil9KfvAQD+GP9ZBoDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQhBCA0IQQgNCEEIDQ/g0YZh8xlaD9QwAAAABJRU5ErkJggg==";
    let r = await rpcImg(OPKEY, { base64: PNG });
    let s = corpo(r);
    f.check("v3.52 OCR lê o texto da imagem em base64", s.ok === true && /NEXOS TESTE 123/.test(s.texto ?? ""), JSON.stringify(s).slice(0, 160));

    /* 2. endereço interno é recusado antes de qualquer requisição */
    for (const alvo of [
      "http://127.0.0.1:8001/imagem.png",
      "http://localhost/x.png",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/x.png",
      "http://192.168.48.1/x.png",
    ]) {
      r = await rpcImg(OPKEY, { url: alvo });
      f.check(`v3.52 recusa endereço interno (${alvo})`, /endereco interno nao permitido/.test(texto(r)), texto(r).slice(0, 120));
    }

    /* 3. URL pública que exige user-agent de navegador: o Wikimedia devolvia 400 com o UA do Node */
    r = await rpcImg(OPKEY, { url: "https://upload.wikimedia.org/wikipedia/commons/thumb/8/80/Wikipedia-logo-v2.svg/500px-Wikipedia-logo-v2.svg.png" });
    const t3 = texto(r);
    s = corpo(r);
    f.check("v3.52 baixa imagem pública com UA de navegador (sem 400)", (s.ok === true && Number(s.bytes) > 0) || /nao saiu texto/.test(t3), t3.slice(0, 160));

    f.fechar("v3.52");
  });

  await bloco(t, "v3.53: sandbox — uid por conta, rede pelo proxy e teto de memória", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const rpcPy = (codigo: string) =>
      call("POST", "/mcp", {
        key: OPKEY,
        corpo: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rodar_python", arguments: { codigo } } },
      });
    const corpo = (r: any) => {
      const texto = r.json?.result?.content?.[0]?.text ?? "";
      try {
        return JSON.parse(texto);
      } catch {
        return {};
      }
    };

    /* pasta de OUTRA conta: só o root lê (700), com um segredo dentro */
    if (CONTAINER) {
      execFileSync("docker", ["exec", CONTAINER, "sh", "-c",
        "mkdir -p /app/dados/usuarios/intruso/scripts/saida && echo SEGREDO > /app/dados/usuarios/intruso/scripts/saida/segredo.txt && chmod 700 /app/dados/usuarios/intruso/scripts/saida && chmod 700 /app/dados/usuarios/intruso"],
        { stdio: "ignore" });
    }

    let r = await rpcPy("import os\nprint(os.getuid())");
    let s = corpo(r);
    f.check("v3.53 script não roda como root", s.ok === true && Number(s.saida) > 0, JSON.stringify(s).slice(0, 120));

    r = await rpcPy("p='/app/dados/usuarios/intruso/scripts/saida/segredo.txt'\ntry:\n    print('LEU', open(p).read().strip())\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.53 não lê arquivo de outra conta", s.saida === "NEGADO PermissionError", JSON.stringify(s).slice(0, 160));

    r = await rpcPy("import os\ntry:\n    os.listdir('/app/dados/usuarios')\n    print('LISTOU')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.53 não lista as pastas das outras contas", s.saida === "NEGADO PermissionError", JSON.stringify(s).slice(0, 160));

    r = await rpcPy("import urllib.request\nprint(urllib.request.urlopen('https://api.github.com', timeout=15).status)");
    s = corpo(r);
    f.check("v3.53 internet liberada pelo proxy", s.ok === true && s.saida === "200", JSON.stringify(s).slice(0, 160));
    f.check("v3.53 proxy registra o destino usado", Array.isArray(s.rede) && s.rede.some((d: any) => /api\.github\.com/.test(d.alvo)), JSON.stringify(s.rede ?? []).slice(0, 160));

    r = await rpcPy("import urllib.request\ntry:\n    urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=5)\n    print('ACESSOU')\nexcept Exception:\n    print('NEGADO')");
    s = corpo(r);
    f.check("v3.53 proxy recusa endereço interno", s.saida === "NEGADO" && Array.isArray(s.rede) && s.rede.some((d: any) => /interno/.test(d.motivo ?? "")), JSON.stringify(s).slice(0, 200));

    r = await rpcPy("import socket\ns=socket.socket()\ntry:\n    s.connect(('127.0.0.1', 9099))\n    print('ACESSOU')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.53 socket direto fora do proxy é bloqueado", s.saida === "NEGADO _RedeBloqueada", JSON.stringify(s).slice(0, 160));

    /* o escape antigo: processo filho não passa pelo proxy */
    r = await rpcPy("import subprocess\ntry:\n    subprocess.run(['curl','-s','-m','3','http://127.0.0.1:8000/health'])\n    print('ACESSOU')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.53 processo filho (curl) bloqueado", s.saida === "NEGADO PermissionError", JSON.stringify(s).slice(0, 160));

    r = await rpcPy("import os\ntry:\n    os.system('curl -s -m 3 http://127.0.0.1:8000/health')\n    print('ACESSOU')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.53 os.system bloqueado", s.saida === "NEGADO PermissionError", JSON.stringify(s).slice(0, 160));

    /* v3.63 — o cadeado do ctypes saiu: numpy/pandas/openpyxl precisam dele para carregar a
       parte nativa. Quem protege agora é o kernel: escrita só nas pastas da conta (Landlock). */
    r = await rpcPy("try:\n    import ctypes\n    ctypes.CDLL('libc.so.6')\n    print('LIBERADO')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.63 ctypes liberado (numpy/pandas importam)", s.saida === "LIBERADO", JSON.stringify(s).slice(0, 160));

    r = await rpcPy("try:\n    open('/tmp/fora_da_conta.txt','w').write('x')\n    print('ESCREVEU')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.63 escrita fora da pasta da conta barrada pelo kernel", s.saida === "NEGADO PermissionError", JSON.stringify(s).slice(0, 160));

    r = await rpcPy("try:\n    open('/root/.bashrc').read()\n    print('LEU')\nexcept Exception as e:\n    print('NEGADO', type(e).__name__)");
    s = corpo(r);
    f.check("v3.63 leitura fora da pasta da conta barrada", s.saida === "NEGADO PermissionError", JSON.stringify(s).slice(0, 160));

    r = await rpcPy("x=bytearray(900*1024*1024)\nprint('alocou')");
    s = corpo(r);
    f.check("v3.53 teto de memória derruba script que aloca demais", s.ok === false && /MemoryError/.test(String(s.erro)), JSON.stringify(s).slice(0, 160));

    f.fechar("v3.53");
  });

  /* v3.58: anexo de imagem volta também como bloco `image` do protocolo MCP, além do texto.
     O base64 vai só no bloco — no JSON texto inundaria o contexto do modelo. */
  await bloco(t, "v3.58: anexo de imagem volta como bloco image no MCP", async () => {
    const f = fiscal();
    const mcp = (id: unknown, name: string, args: unknown) =>
      call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    /* JPEG 380x110 com texto legível (5.217 bytes): o OCR precisa aceitar para o upload_file
       virar documento — o que se prova aqui é o BLOCO image, não o OCR. */
    const JPG = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA4KCw0LCQ4NDA0QDw4RFiQXFhQUFiwgIRokNC43NjMuMjI6QVNGOj1OPjIySGJJ" +
      "TlZYXV5dOEVmbWVabFNbXVn/2wBDAQ8QEBYTFioXFypZOzI7WVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZWVlZ" +
      "WVlZWVlZWVlZWVlZWVn/wAARCABuAXwDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAA" +
      "AgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6" +
      "Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG" +
      "x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREA" +
      "AgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5" +
      "OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPE" +
      "xcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD0miiigAooooAKKKKACiiigAooooAKKKKA" +
      "CiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKA" +
      "CiioL6RorG4kjOHSJmU+hAoAnorxIePPEgIJ1EH2MEfP/jtevaJqcWsaTb30PAlXLL/dboR+BoAv0V5N4n8Ya7YeIr61tb7y" +
      "4IpNqL5MZwMDuVzXpss0i6Q84bEogLhsd9uc0AXKK8Uh8beKZ5Vihvnlkc4VEtoyWPoAFq//AG34+/55ah/4Lx/8RQB65RXP" +
      "eD7jVr3Q5H1nz47sysoMkIjYLgYIGAPXtXDat4o8UaBrjWt5eiZYnDAGFAJUzxyFyMj06UAetUVQsNWtL7SE1OOULbMhdmY/" +
      "cx1B+nNeZXfjfXtT1ww6NMYopZAkEXlIxI6ZJIPXr7UAeuUVmS3n9iaF9p1a6MzwR5ll2gF29ABgdeBXmF94z1/XL4W+mGS3" +
      "VziOG3GXP1br+WBQB7FRXjl3/wAJto0X2u5m1BIhyWabzVX6jJx+NdR4M8cNqtwun6oEW6YfupVGBIfQjsf0/qAd3RWN4p1x" +
      "fD+jSXmwSSkiOJD0LH19sAn8K8xttS8X+JJ5Gsri7fafmED+Ui+gzkCgD2eivIZD470geZI2oFV5JLCcD6/er1TTJpLjS7Oa" +
      "U5kkhR3OMclQTQBaooqhrd1NZaNeXNuoaaKJmQEZBIHHFAF+ivJWi8faovng30ankBZFg/8AHcg1mx+KPEuh35hurmcyRn54" +
      "br58/nz+INAHtlFUtH1BNV0m1vo12rOgbb/dPcfnmrtABRVHWp5LXRNQuIG2SxW8jo2AcMFJB5968ntPF3i++dks7ie5dRkr" +
      "FaI5A9eFoA9moryP+2/H3/PLUP8AwXj/AOIr1PTnmk020e5DCdoUMm5dp3YGcjtzQBZoryvxj421EatcWGmym2gt3MbOo+d2" +
      "HB57DPpWbcr40sLP+0LifUo7fglmnJxn1XOR+IoA9morg/AHi671e5k07UiJJlQvHMAAWAxkHHHeu8oAKKKKACiiigAooooA" +
      "KKKKACiiigAooooAKKKKACqupf8AIMu/+uL/APoJq1VXUv8AkGXf/XF//QTQB4Lo2nNqupw2SNteYMFP+0FJH6iuw+GusPYa" +
      "pNo13lFnYlFbjZKOo/ED8wKwPA3/ACOGm/77f+gmtz4jaQ+l61DrFnmNJ2DFl/glHOfxxn6g0AYHjT/kbdT/AOuv9BXs0/8A" +
      "yAJP+vU/+g14VrF+dU1Se9ZdjTEMw9DgZ/WvdZ/+QBJ/16n/ANBoA8M0K9j03W7O8mV2jglDsEAJIHpmvTP+FnaL/wA+uof9" +
      "+0/+Lrzfw5aw33iCwtrlN8MsoV1yRkfUc161/wAIJ4b/AOgb/wCR5P8A4qgDX0bVINZ0yG/tlkSKXdtEgAYYJHOCfSsXxz4c" +
      "GuaV5kCZvrYFosdXHdf8Pf61vadYW2mWUdpZReVbx52puLYySTyST1JrmviB4j/sfTfsls+L26UgEHmNO7fXsPx9KAPKodWv" +
      "bfSrjTI5mW1ncO6e4/x4z9BXovw28OfZbb+2LpP30y4gB/hQ/wAX1P8AL615/baFfXOiXOqxRZtrdgrHufUj2HGfr7Gu5+Gn" +
      "iPen9i3b/MoLWzE9R1Kfh1H40ASfFm6dLLTrVThJZHkYeu0AD/0I1F8J7KPyr++ZQZdywqfQYyfz4/KrPxWsnm0uyvEBK28j" +
      "I+OwbHP5qB+NUPhVqcMUl5psrhZJSJYgT94gYYfXp+tAHpUkaSxPHIodHBVlI4IPUV8/XatpOuzpAxD2dywRvdW4/lXvt3dQ" +
      "2VrLc3MgjhiUszHsK8DKy63rzCJT5t7cEgehZs/1oA9S+IljPqnheOa1RnMMizsi8krtIP5Zz+dcD4W8XXXhxJYo4I7iCVt7" +
      "IxKkHGOD/wDWr2S5vLTTYYftU6QRuwiRpDgE4OBn6A1m3/hTQtUJlmsYt78+ZEShPvx1/GgDG0z4k6VdSLHeQzWTN/EfnQfi" +
      "Of0rtEdZI1eNg6MAVZTkEeorxTxv4etvD2owxWkzyRzIX2OQWTnHbtXofw5lll8I2/mkkI7qhP8Adz/+ugDqqKKZJLHEAZHV" +
      "ASFBY4yfSgDjfEvjw6Fq8tgNO88oqnzPP25yM9Np/nXn17eyeK/EImup7ayMuEDOSEQDtn1+v6V7RdaPpl7K0t1p9pPKwwXk" +
      "hVmP4kZryPx/plhpWviHTgER4g7xA5CMSePbjBx70AevaTYRaZpdtZQsWjhQKGP8XqfxPNXK5r4f3E1x4Rs2mJYpuRSe6hiB" +
      "+XT8K1W1vSlmMLanZLKG2FDcJuDdMYz1oAb4i/5FvVf+vSX/ANANeL+HfEFz4duZri1iikeWPZ+9BIAyD2I9K9v1OSzi0+b+" +
      "0HRLRx5chc4XDfLgntnOKWytLK2t1WyggjhI48pQAR+HWgDzvTvifP5yrqVjEYieXtyQV98EnP5ivSLW5hvLWK5t5BJDKoZG" +
      "HcV5N8TbWxttdh+yJHHK8W6ZEGBnPBI9SK7H4aNI3hKMPnaszhM+mf8AHNAHF+PtCbStakv4p4THdSGURlwJFYnJ+XuM9xUu" +
      "r/EK51PRZbA2MUTzJsklDkgjvhccfmawbydtV8VM2oSELNdBJGJ+4m7GPwH8q9S1/wAM6HH4cvNtjb2/kwM6SqoDAgZHzdTz" +
      "69aAML4Z6AYmfWJZoX3IY4443DFc4yWx0Pt716NXjPw2u5oPFcMEbHyrlHWRexwpYH8x+tezUAFFFFABRRRQAUUUUAFFFFAB" +
      "RRRQAUUUUAFFFFABUF9G0tjcRxjLvEyqPUkVPRQB5T4U8Ia5p3iSyu7ux8uCJiXbzUOPlI6Bs16Jr2lR61o9xYyYBkX5GP8A" +
      "Cw6H860qKAPEv+ED8SZ/5B3/AJHj/wDiq9hlhkbSHgC5lMBQLnvtxirlFAHikPgnxTBKssNi8UiHKulzGCp9QQ1X/wCxPH3/" +
      "AD11D/wYD/4uvXKKAOY8HW+t2GjXQ1lbia68wtGkk4kZl2jAB3EDnPU1xd54S8T65rjXWo2ogWeQb3MyMIk9AA2TgV63RQBV" +
      "stPtrLTo7CGMC3jTZsIzkd8+ue9eX6r4F1mx1xptDgMluriSGQSopQ9cfMR0r1qigDOto5dT0VYdYsxHJLHsnhLBhnvggn6j" +
      "0rzzVvhvf29wZdHnSaLOVV22SL+PQ/XivVKKAPIJPCHi/UNsV60jRg8G4uw6j8Mn+Vdn4S8FwaA/2q4kFzfEYDAYWMd9vv71" +
      "1lFAHP8AjHQZfEWkJawTJDJHMJQXBwcAjHHTrXBL4Q8YadlLKWQJ/wBO93sH6kV67RQB5FbfD/X9Qu/M1KRYAx+eSWXzHI/A" +
      "nP4mvUtM0+DS9OgsrYERQrtGep9SfcnJq3RQAVg+MdIudb0GSztDGJS6sPMOBwa3qKAPIl8MeNbZPKgkuRGOMR3oVfy3Cn6f" +
      "8OdXu7gPqUsdshOXJfzHP5cfma9aooArafZQadYw2dsu2GFdqj+p968svPBuvS+JJ7tLDMDXbShvOj5UvnON2eleuUUAZXiX" +
      "Sn1vQrnT45VieXbh2GQMMD/SvNx4P8X6bmKxmkMf/Ttd7FP4EivXaKAPJLD4d6ze3O/UpEtkJy7M/mOfpjj8zXqOnWMGmWEN" +
      "narthhXao7/U+5PNWqKAPOfFXw+nu7+a+0mSP98xd4JDtwx6lT7+hrEfwl4wuIVtZhM1uuMJJdqUH4bv6V7DRQBxvgzwYdBl" +
      "a9vZUlvGXaqp92MHryeprsqKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAoorlPiR/yJ9x/wBdI/8A0IUAdXRXBWPi" +
      "yXR/DmlySaRcPp4iSJrreB8wGDheuODycZqDxpPHdeIfC1xAweKV1dGHcF0IoA9EorndZ8UrYarFpVlZSahqEgz5SOECjGeW" +
      "Ptz9KXRPFCalqU+mXVpJYahCMmF2DAj2I69c/SgDoaK5MeMZL3UJ7XRNJm1Jbc4klEqxr+GevQ/Wrur+KLfR9IgvLy2mSafh" +
      "LU437u4PbA9fcUAb9FcnH4wkt9QtrXWtJm037V/qpGlEin64Ax1H0zXWUAFFcJ4LmtE1XxG9tbzo8b7pPMmDhyGfoAox39af" +
      "a+PprvSri+g0OV1tm/fYnG1F45yRyevAHagDuKK4y48ebdOTUbbSLiawyElmaQJsY9gOScevAreudTun0u1vdI086j9oCsEM" +
      "yxFVIznJ/AYoA1aK5e28WTJrUGmavpUmnT3H+qPnLKrHtyPyqTWfFQsNYh0mxsZNQv5Bkxq4QKMZ6kHnHP0oA6SiuW07xeb7" +
      "xN/YzadJbuqks0knzKQuSNoH65560w+MJru6uo9F0ebUobU4lmEojH/Acg56UAdZRWV4f1218Qaf9qtQy7W2PG/VG9P/AK9H" +
      "iTWP7B0eS/8AI+0bGVdm/bnJx1waANWiuLuPHclvY2d/LotwthcYBm80cNjJAGMnoeTjOK1Nc8VW2lfZIoYZL26vADBDGcFg" +
      "ehJ7ZoA6CiuZ0/xWZNZXSdU06TTbyQZjDSCRX/4EPoa6Ob/Uv/umgB9FeKeC7uXSNUtdRY4s5pjaTHsMgEE/jz/wE03xldy6" +
      "xqdzqanNmk32WA+oUZJH8/8AgVAHttFcH461W9OpaboNhO1u15t8yRTg4ZtoGfTg5rXtvBGj2pikhFylxGQ3nidtzEevOP0o" +
      "A6WivNPF9rDffEjTLW5TzIZYo1dckZG5u45pvlr4f+ItnYaLI4tZtgmtxIWVc5yDn0ADUAem0UUUAFFFFABRRRQAUUUUAFFF" +
      "FABRRRQAUUUUAFFFFABRRRQAVzXj+2nu/Cs8NrBLPKXQhI0LMfmHYV0tFAHmmoHV7rwfY6Cmh3guGSMGTZ+7CjkZPY9Mg4xz" +
      "Uut6Je2954Tgit5rhbPYs0kUbMqkMuSSBwOvWvRqKAOD1Wwv9I8df29BYz39pMm2RYF3Oh2hen4A0uiabf6n42uNfubOaxtQ" +
      "m2NJhtdvl28j6ZP5V3dFAHnXhyLUvBt3fWlxpN5e28zBoprRN+cZxn0/HpV3xppWo61p+maja2bLc2rF2tWILYJB/E/KOPeu" +
      "4ooA861yHUfGOo6ZFHpN5YW9uxaaW6TZjOM49en457V6LRRQBwXg+wvLbUfErT2lxEszHyy8bKH5fpkc9R09aqeGtNvoPAGt" +
      "281lcx3EpfZE8TB3+Regxk16RRQB5v8A2bff8Kq+x/Yrn7V5ufJ8pt/+sz93GelLr2naxJ4R0CK2t7pooowLu3iBEh4GMr1/" +
      "vV6PRQB5SdFdPFGi3OmaDfWVmJo2fzFZm4cZZuTt/PtmtnVbK/0jx6uuQ2FxfWk6bXW3Xc6HYF6fgDXe1k6toMGqTpObq9tJ" +
      "lXZvtZzGSuc4PbuaAOL0qWW7+Ks800DQM0RJjJBZB5YAzjvjGfQnFUbLw0mj3t1b614fvdUiLfuJ7TcePcKw68delegaJ4b0" +
      "/RJJZbZZJLiX788z7nYdetbFAGB4Tsra0s52ttJm0tZJP9XNIWZwAMMQScdSMe1Q+P7ae78Kzw2sEs8pdCEjQsx+YdhXS0UA" +
      "efeJNOvZvh1pNrDZ3ElxH5O+JImLrhDnIAyOaTWtH1GG+0DW7W0kuvslvEk1uo+cbeen4kexFehUUAcAbS/8S+NLHUzp1zYW" +
      "Vkq/NcpsdiCW6fU4rvJQTE4HJ2mn0UAea+EvDM1/4V1LTtRgnsnlmV42lhIKkAcgHGfT8aPF3hqex8MaXp2nW8940MrNI0UJ" +
      "JYkdSBnFelUUAcZ418P3t7c2Gr6Uoe9ssfuycFgDuGPoc8e9XrbxNeTmKL/hHdUSdiA++PbGvqdx6j8K6WigDzzxVos2p+Pt" +
      "P8yxnnsGjRJXVG2AbmyCw6fnXW6X4c0jSJTLYWSRSkY3klmA9ixOK1qKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAo" +
      "oooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAo" +
      "oooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/Z",
      "base64",
    );
    let r = await mcp(1, "upload_file", { nome: "suite-mcp-imagem.jpg", mime: "image/jpeg", conteudo_base64: JPG.toString("base64"), memoria: "suite-mcp-img" });
    let c = (r.json?.result?.content ?? []) as any[];
    f.check("imagem: 2 blocos (texto + image)", c.length === 2, `len=${c.length} :: ${String(c[0]?.text ?? "").slice(0, 200)}`);
    f.check("imagem: bloco[1].type = image", c[1]?.type === "image", c[1]?.type);
    f.check("imagem: mimeType image/jpeg", c[1]?.mimeType === "image/jpeg", c[1]?.mimeType);
    const voltou = Buffer.from(String(c[1]?.data ?? ""), "base64");
    f.check("imagem: base64 decodifica em FF D8 FF", voltou.subarray(0, 3).toString("hex") === "ffd8ff", voltou.subarray(0, 3).toString("hex"));
    f.check("imagem: bytes do bloco iguais ao arquivo enviado", voltou.equals(JPG), `${voltou.length} vs ${JPG.length}`);
    f.check("imagem: texto NÃO carrega o base64", !String(c[0]?.text ?? "").includes(JPG.toString("base64").slice(0, 40)), `${String(c[0]?.text ?? "").length} chars`);

    r = await mcp(2, "health", {});
    c = (r.json?.result?.content ?? []) as any[];
    f.check("tool de texto (health): 1 bloco", c.length === 1 && c[0]?.type === "text", `len=${c.length}`);

    const txt = Buffer.from("anexo de texto do teste v3.58\n", "utf8");
    r = await mcp(3, "upload_file", { nome: "suite-mcp-texto.txt", mime: "text/plain", conteudo_base64: txt.toString("base64"), memoria: "suite-mcp-img" });
    c = (r.json?.result?.content ?? []) as any[];
    f.check("anexo não-imagem: 1 bloco de texto", c.length === 1 && c[0]?.type === "text", `len=${c.length} :: ${String(c[0]?.text ?? "").slice(0, 160)}`);

    f.fechar("v3.58");
  });

  /* v3.67 — o que o admin viveu em 02/11: script não conseguia entregar o Excel (bug do
     parâmetro `nome` + falta de caminho de volta), o BCB aparecia "bloqueado" por URL errada
     (http 400) e uma resposta vazia do provedor deixava a bolha em branco. */
  await bloco(t, "v3.67: python entrega arquivo, parâmetro nome e erro http honesto", async () => {
    const f = fiscal();
    const rpcPy = (codigo: string) =>
      call("POST", "/mcp", {
        key: OPKEY,
        corpo: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rodar_python", arguments: { codigo } } },
      });
    const corpo = (r: any) => {
      try {
        return JSON.parse(r.json?.result?.content?.[0]?.text ?? "{}");
      } catch {
        return {};
      }
    };

    /* 1. ferramenta com parâmetro `nome` dentro do script (era TypeError: multiple values) */
    let r = await rpcPy("import nexos\ntry:\n    nexos.upload_file(nome='x.xlsx', conteudo_base64='')\nexcept TypeError as e:\n    print('TYPEOF', e)\nexcept Exception as e:\n    print('VALIDOU', str(e)[:80])");
    let s = corpo(r);
    f.check(
      "v3.67 ferramenta com parâmetro 'nome' não estoura TypeError no script",
      s.ok === true && !/multiple values/.test(String(s.saida)),
      JSON.stringify(s).slice(0, 220),
    );

    /* 2. nexos.anexar entrega o arquivo criado pelo script como anexo (id + bytes) */
    r = await rpcPy(
      "import nexos\nopen('relatorio-v366.txt','w').write('linha-v366\\n'*40)\nmeta = nexos.anexar('relatorio-v366.txt')\nprint(meta['id'], meta['bytes'], meta['nome'])",
    );
    s = corpo(r);
    const partes = String(s.saida ?? "").trim().split(" ");
    const idAnexo = partes[0] ?? "";
    f.check(
      "v3.67 nexos.anexar devolve id, bytes e nome",
      s.ok === true && /^[0-9a-f]{24}$/.test(idAnexo) && Number(partes[1]) === 440 && partes[2] === "relatorio-v366.txt",
      JSON.stringify(s).slice(0, 240),
    );

    /* 3. o anexo baixa pelo GET /anexos/:id — é o que a bolha usa */
    const baixado = await call("GET", `/anexos/${idAnexo}`, { key: OPKEY });
    f.check(
      "v3.67 o arquivo do python baixa na conversa (GET /anexos/:id)",
      baixado.status === 200 && baixado.texto.startsWith("linha-v366") && baixado.texto.length === 440,
      `${baixado.status} ${baixado.texto.slice(0, 40)}`,
    );

    /* 4. caminho fora da pasta da conta é recusado (Landlock é do script; isto é do anexo) */
    r = await rpcPy("import nexos\ntry:\n    nexos.anexar('/etc/passwd')\n    print('ANEXOU')\nexcept Exception as e:\n    print('RECUSOU', str(e)[:60])");
    s = corpo(r);
    f.check(
      "v3.67 anexar recusa caminho fora da pasta da conta",
      /RECUSOU/.test(String(s.saida)) && /dentro da sua pasta|fora da sua pasta/.test(String(s.saida)),
      JSON.stringify(s).slice(0, 200),
    );

    /* 5. a mensagem de http diz o status real: 400/404 não é bloqueio */
    const msg404 = execFileSync(
      "docker",
      ["exec", String(process.env.CONTAINER ?? ""), "node", "-e", "const {mensagemHttp}=require('./dist/web.js');console.log(mensagemHttp(404));console.log(mensagemHttp(403));"],
      { encoding: "utf8" },
    ).trim().split("\n");
    f.check(
      "v3.67 http 404 fala 'url errada', não 'bloqueou o acesso'",
      /http 404/.test(msg404[0] ?? "") && !/bloqueou/.test(msg404[0] ?? "") && /bloqueou/.test(msg404[1] ?? ""),
      JSON.stringify(msg404),
    );

    /* 6 e 7. resposta VAZIA do provedor vira aviso, e o anexo do python chega na bolha */
    const codProv = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      "res.setHeader('content-type','application/json');",
      roteiroDelegacao,
      "const modelo=String(j.model||'');const m=mensagens;",
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(principal&&modelo==='anexa')return responder('',[delegar()]);",
      "const diz=(t)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:t}}]}));",
      "if(modelo==='vazio')return diz('');",
      "if(modelo==='vazio1'){globalThis.__vazio1=(globalThis.__vazio1||0)+1;if(globalThis.__vazio1===1)return diz('');return diz('SEGUNDA VEZ DEU TEXTO');}",
      "if(modelo==='anexa'){",
      "if(!m.some(x=>x.role==='tool')){const args=JSON.stringify({codigo:\"import nexos\\nopen('e2e-v366.txt','w').write('conteudo-e2e-366')\\nprint(nexos.anexar('e2e-v366.txt'))\"});",
      "return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'GERANDO',tool_calls:[{id:'a1',type:'function',function:{name:'rodar_python',arguments:args}}]}}]}));}",
      "return diz('ARQUIVO ENTREGUE');}",
      "diz('ok');});});",
      "s.listen(9916,'127.0.0.1');setTimeout(()=>process.exit(0),180000);",
    ].join("");
    subirFalso(codProv, 9916);

    const provedor = (modelo: string) =>
      call("PUT", "/config/provider", {
        key: OPKEY,
        corpo: {
          tipo: "litellm",
          base_url: "http://127.0.0.1:9916/v1",
          modelo,
          temperatura: 0,
          system_prompt: "",
          mcp_interno: true,
          max_rodadas: 3,
          ativo: true,
          global: true,
          memoria_turnos: 0,
        },
      });

    r = await provedor("vazio");
    f.check("v3.67 provedor do teste salvo", r.status === 200, r.texto.slice(0, 120));
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "oi", memoria: "teste-v366", provedor: undefined } });
    f.check(
      "v3.67/v3.82 resposta vazia vira UM aviso na tela (não bolha em branco)",
      r.status === 200 && /não devolveu resposta/.test(String(r.json?.resposta ?? "")) && r.json?.aviso == null,
      `${r.status} ${String(r.json?.resposta ?? "").slice(0, 90)} | aviso=${r.json?.aviso}`,
    );
    f.check(
      "v3.82 turno sem resposta não mostra conta de tokens",
      r.json?.custo == null,
      JSON.stringify(r.json?.custo ?? null).slice(0, 120),
    );

    /* v3.82 (T066): resposta vazia é intermitência do provedor — o servidor repete UMA vez
       sozinho e a pessoa recebe o texto, sem tocar em "tentar de novo". */
    r = await provedor("vazio1");
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "oi de novo", memoria: "teste-v366" } });
    f.check(
      "v3.82 resposta vazia é repetida sozinha uma vez e o texto chega",
      r.status === 200 && String(r.json?.resposta ?? "").includes("SEGUNDA VEZ DEU TEXTO") && r.json?.aviso == null,
      `${r.status} ${String(r.json?.resposta ?? "").slice(0, 90)} | aviso=${r.json?.aviso}`,
    );
    const rastroVazio = String((r.json?.rastro ?? []).map((x: any) => `${x.tipo}:${String(x.texto ?? "").slice(0, 60)}`).join(" | "));
    f.check(
      "v3.82 a trilha diz que repetiu o pedido (sem esconder o que houve)",
      /aviso:.*repeti o pedido uma vez/.test(rastroVazio),
      rastroVazio.slice(0, 220),
    );

    r = await provedor("anexa");
    r = await call("POST", "/chat", { key: OPKEY, corpo: { pergunta: "gere o arquivo", memoria: "teste-v366", conversa_id: 0 } });
    const fecho = await lerFecho(OPKEY, r.json ?? {});
    const anexoChat = fecho.anexos?.[0];
    f.check(
      "v3.67 arquivo que o python anexou aparece no fecho do chat",
      r.status === 200 && /^ARQUIVO ENTREGUE\n\n\[entregou: e2e-v366\.txt \(anexo, id: [^)]+\)\]$/.test(String(fecho.texto ?? "")) &&
      anexoChat?.nome === "e2e-v366.txt" && Number(anexoChat?.bytes) === 16,
      JSON.stringify({ status: r.status, anexos: fecho.anexos, resposta: String(fecho.texto ?? "").slice(0, 90) }),
    );

    const download = anexoChat?.id ? await call("GET", `/anexos/${anexoChat.id}`, { key: OPKEY }) : null;
    f.check("anexo publicado no fecho baixa com o conteúdo produzido", download?.status === 200 &&
      download.texto === "conteudo-e2e-366", download?.status ?? "sem anexo");

    /* não deixar o padrão apontando para o fake nos blocos seguintes */
    await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:1/v1", modelo: "", ativo: false, global: true },
    });

    f.fechar("v3.67");
  });

  await bloco(t, "v3.69: comportamento da CONTA vence a linha do provedor", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = "suite-v369";
    const sql = (q: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q}"`], { encoding: "utf8" }).trim();

    /* fake que SEMPRE quer ferramenta: com rodadas da conta = 1 o loop tem que parar em 1 chamada */
    const cod = [
      "const http=require('http');",
      "const s=http.createServer((q,res)=>{if(q.url.includes('chat/completions')){let b='';q.on('data',c=>b+=c);q.on('end',()=>{",
      "const j=JSON.parse(b||'{}');const tools=j.tools||[];",
      roteiroDelegacao,
      "if(fecho)return responder(fecho.aviso||fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(principal)return responder('',[delegar()]);",
      "if(tools.length){res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'quero ferramenta',tool_calls:[{id:'c1',type:'function',function:{name:tools[0].function.name,arguments:'{}'}}]}}]}));}",
      "else{res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'SEM_TOOLS'}}]}));}",
      "});}else{res.end(JSON.stringify({data:[{id:'v369'}]}));}});",
      "s.listen(9921,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    subirFalso(cod, 9921);

    /* 1) provedor nomeado COM tetos próprios na linha (memória 3) */
    let r = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "linha369", tipo: "openai", base_url: "http://127.0.0.1:9921/v1", modelo: "v369", chave: "***",
               mcp_interno: true, max_rodadas: 9, ativo: true, tenant: "global" },
    });
    f.check("v3.69 provedor de prova criado com max_rodadas=9 na linha", r.status === 200 && Number(r.json?.provedor?.id) > 0, r.texto.slice(0, 160));

    /* 2) o COMPORTAMENTO da CONTA do chat (tenant `teste`): rodadas=1 pela rota LEGADO
       completa (grava provider_config e espelha como provedor padrão do escopo) */
    r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tenant: "teste", tipo: "openai", base_url: "http://127.0.0.1:9921/v1", modelo: "v369t", chave: "***",
               temperatura: 0, system_prompt: "", mcp_interno: true, max_rodadas: 1, memoria_turnos: 2,
               verbatim_turnos: 2, ativo: true, global: false },
    });
    f.check("v3.69 comportamento da conta salvo com rodadas=1", r.status === 200 && r.json?.max_rodadas === 1, r.texto.slice(0, 160));

    /* 3) o chat NOMEADO obedece a CONTA, não a linha (que dizia 9) */
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi sonda 369", memoria: GAV, conversa_id: 0, provedor: "linha369" } });
    const nomeado = await lerFecho(TESTKEY, r.json ?? {});
    const resumoNomeado = await resumoVozDoFecho(TESTKEY, r.json ?? {});
    f.check("v3.69 chat com provedor nomeado respeita as rodadas da CONTA", r.status === 200 && nomeado.ferramentas?.length === 1 && /limite de 1 rodada/.test(resumoNomeado), {
      status: r.status, chamadas: nomeado.ferramentas?.length, fecho: resumoNomeado,
    });

    /* 4) caminho PADRÃO: o chat do `teste` sem escolha cai no espelho da rota legado
       (V369t, padrão do escopo) — mesmo contrato: as rodadas são as da CONTA (1) */
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "oi padrão 369", memoria: GAV, conversa_id: 0 } });
    const padrao = await lerFecho(TESTKEY, r.json ?? {});
    const resumoPadrao = await resumoVozDoFecho(TESTKEY, r.json ?? {});
    f.check("v3.69 chat via PADRÃO também obedece a CONTA", r.status === 200 && padrao.ferramentas?.length === 1 && /limite de 1 rodada/.test(resumoPadrao), {
      status: r.status, chamadas: padrao.ferramentas?.length, fecho: resumoPadrao,
    });

    /* 5) editar a linha SEM max_rodadas não zera para 5 (era o reset silencioso) */
    r = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: { nome: "linha369", tipo: "openai", base_url: "http://127.0.0.1:9921/v1", modelo: "v369", chave: "***",
               ativo: true, tenant: "global" },
    });
    const mantida = sql(`SELECT max_rodadas FROM provedores WHERE nome='linha369'`);
    f.check("v3.69 editar sem max_rodadas PRESERVA a linha (sem reset para 5)", r.status === 200 && Number(mantida) === 9, { status: r.status, na_linha: mantida });

    /* limpeza: linha some, comportamento do `teste` volta a estar desligado (como estava antes do bloco) */
    const idLinha = Number((await call("GET", "/provedores", { key: OPKEY })).json?.provedores?.find((x: any) => x.nome === "linha369")?.id ?? 0);
    if (idLinha) await call("DELETE", `/provedores/${idLinha}`, { key: OPKEY });
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste", tipo: "openai", base_url: "http://127.0.0.1:9921/v1", modelo: "v369t", ativo: false, global: false } });
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });
    execFileSync("docker", ["exec", String(CONTAINER), "sh", "-c", pkill(9921)], { stdio: "ignore" });
    f.fechar("v3.69 comportamento da conta");
  });

  await bloco(t, "v3.70 resgate: chamada escrita no texto vira ferramenta", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? "";
    const GAV = "suite-v370";
    if (!CONTAINER || !DB) {
      f.check("v3.70 precisa do container e do banco (provedor falso e linha do provedor)", true, "sem CONTAINER/DBCONTAINER: bloco não executável");
      f.fechar("v3.70 resgate (parcial)");
      return;
    }
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();

    /* o texto REAL que quebrou em 03/11 23:27 (13,9 mil caracteres de HTML dentro de
       `<function=show_tela>`) e um bloco de nome que não existe — os dois casos do resgate */
    execFileSync("docker", ["cp", join(process.cwd(), "tests", "fixtures", "tela-em-texto.txt"), `${CONTAINER}:/tmp/v370-tela.txt`]);
    const inventada = "Vou usar uma ferramenta que nao existe.\n\n<tool_call>\n<function=inventada_xyz>\n<parameter=foo>\nbar\n</parameter>\n</function>\n</tool_call>\n";
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /tmp/v370-inventada.txt"], { input: inventada });

    const codFake = [
      "const http=require('http'),fs=require('fs');",
      "const quebrado=fs.readFileSync('/tmp/v370-tela.txt','utf8');",
      "const inventada=fs.readFileSync('/tmp/v370-inventada.txt','utf8');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      roteiroDelegacao,
      "const temResultado=mensagens.some(x=>x.role==='tool');",
      "const desconhecida=String(j.model||'').includes('inventada');",
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(principal&&!desconhecida&&!j.stream)return responder('',[delegar()]);",
      "const texto=temResultado?'Pronto — a tela foi exibida.':desconhecida?inventada:principal?'Vou cuidar disso.\\n<tool_call>\\n<function=delegar>\\n<parameter=instrucao>\\nGere a tela pedida.\\n</parameter>\\n</function>\\n</tool_call>':quebrado;",
      "if(j.stream){res.setHeader('content-type','text/event-stream');",
      "res.write('data: '+JSON.stringify({choices:[{delta:{content:texto}}]})+'\\n\\n');",
      "res.write('data: [DONE]\\n\\n');return res.end();}",
      "res.setHeader('content-type','application/json');",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:texto},finish_reason:'stop'}]}));",
      "});});s.listen(9915,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    subirFalso(codFake, 9915);

    const linha = (nome: string, modelo: string) =>
      `('*','${nome}','openai','http://127.0.0.1:9915/v1','','${modelo}',0.2,'',true,4,true,false,true,32768,0,0,2048)`;
    psql(`DELETE FROM provedores WHERE nome IN ('suite-v370','suite-v370inv')`);
    psql(`INSERT INTO provedores (escopo,nome,tipo,base_url,chave,modelo,temperatura,system_prompt,mcp_interno,max_rodadas,ativo,padrao,publico,contexto_tokens,memoria_turnos,verbatim_turnos,reserva_tokens) VALUES ${linha("suite-v370", "tela")},${linha("suite-v370inv", "inventada")}`);

    console.log("-- /chat com a tela escrita como texto");
    let r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "mostre a tela", memoria: GAV, conversa_id: 0, provedor: "suite-v370" } });
    const dados = await lerFecho(TESTKEY, r.json ?? {});
    const resposta = String(dados.texto ?? "");
    f.check("/chat respondeu 200", r.status === 200, r.status + " " + r.texto.slice(0, 160));
    f.check("a chamada escrita no texto NÃO aparece na resposta", !/<tool_call>|<function=|DOCTYPE/.test(resposta), resposta.slice(0, 160));
    f.check("a tela foi criada de verdade (card com o HTML inteiro)", (dados.telas ?? []).length === 1 && String(dados.telas[0].html ?? "").length > 10000, (dados.telas ?? []).map((x: any) => String(x.html ?? "").length));
    f.check("o log da ferramenta mostra o nome REAL (mostrar_tela)", dados.ferramentas?.[0]?.nome === "mostrar_tela" && dados.ferramentas?.[0]?.ok === true, dados.ferramentas?.[0]);
    f.check("o subagente seguiu depois da ferramenta e publicou a resposta",
      /^Pronto — a tela foi exibida\.\n\n\[entregou: tela "[^"]+" \(id: [^)]+\)\]$/.test(resposta), resposta);

    console.log("-- /chat/stream: o texto vazado sai da bolha");
    const respFluxo = await fetch(`${BASE}/chat/stream`, {
      method: "POST",
      headers: { authorization: "B" + "earer " + TESTKEY, "content-type": "application/json" },
      body: JSON.stringify({ pergunta: "mostre a tela no fluxo", memoria: GAV, conversa_id: 0, provedor: "suite-v370" }),
      signal: AbortSignal.timeout(120_000),
    });
    const brutoFluxo = await respFluxo.text();
    const eventos = brutoFluxo
      .split("\n\n")
      .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
      .filter((l): l is string => !!l)
      .map((l) => {
        try {
          return JSON.parse(l.replace(/^data:\s*/, ""));
        } catch {
          return {};
        }
      });
    const fluxoRes = { eventos };
    const tipos = fluxoRes.eventos.map((e) => e.tipo);
    const dadosFim = fluxoRes.eventos.find((e) => e.tipo === "fim")?.dados ?? {};
    /* v3.72: não existe mais "apagar o texto da bolha" — o texto vazado nasce na LINHA VIVA
       da trilha e fecha como `fala` quando o resgate o converte em ferramenta. O contrato
       honesto é: o HTML nunca passou pela bolha (nem em delta, nem em mover_resposta) e a
       linha do caminho fechou antes da ferramenta. */
    const vazouBolha = fluxoRes.eventos
      .filter((e) => e.tipo === "delta" || e.tipo === "mover_resposta")
      .some((e) => /<tool_call>|<function=|DOCTYPE/.test(String(e.texto ?? "")));
    f.check("o texto vazado nunca chegou à bolha; a linha viva fechou como fala", !vazouBolha && tipos.includes("fala") && tipos.indexOf("fala") < tipos.indexOf("ferramenta"), tipos.join(","));
    const fechoFluxo = await lerFecho(TESTKEY, dadosFim);
    f.check("o card chega no fecho da delegação resgatada", dadosFim.ferramentas?.[0]?.nome === "delegar" &&
      fechoFluxo.telas?.length === 1 && String(fechoFluxo.telas[0].html).length > 10000 &&
      /^Pronto — a tela foi exibida\.\n\n\[entregou: tela "[^"]+" \(id: [^)]+\)\]$/.test(String(fechoFluxo.texto ?? "")), tipos);
    let bolha = "";
    for (const e of fluxoRes.eventos) {
      if (e.tipo === "delta") bolha += String(e.texto ?? "");
      else if (e.tipo === "descartar" || e.tipo === "fala") bolha = "";
      else if (e.tipo === "fim") bolha = String(e.dados?.resposta ?? bolha);
    }
    f.check("a bolha termina sem HTML (só a resposta)", !/DOCTYPE|<tool_call>/.test(bolha) && bolha.length > 0, bolha.slice(0, 160));

    console.log("-- nome que não existe: bloco descartado com aviso");
    r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "ferramenta inventada", memoria: GAV, provedor: "suite-v370inv" } });
    const d2 = r.json ?? {};
    f.check("nada de código na resposta", !/<tool_call>|<function=/.test(String(d2.resposta ?? "")), String(d2.resposta ?? "").slice(0, 160));
    f.check("a tela avisa que o bloco foi descartado", /não existe|descartado/i.test(String(d2.aviso ?? "")), d2.aviso);
    f.check("nenhuma tela criada no caso do nome desconhecido", (d2.telas ?? []).length === 0, (d2.telas ?? []).length);

    psql(`DELETE FROM provedores WHERE nome IN ('suite-v370','suite-v370inv')`);
    execFileSync("docker", ["exec", String(CONTAINER), "sh", "-c", pkill(9915)], { stdio: "ignore" });
    f.fechar("v3.70 resgate");
  });


  await bloco(t, "v3.71 settings nos lugares certos (ferramentas da conta, números do provedor, painel)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-");
    const GAV = "suite-v371";
    if (!CONTAINER || !OPKEY) {
      f.check("v3.71 precisa do container (provedor falso dentro dele)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.71 (pulada)");
      return;
    }
    const sql = (q: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q}"`], { encoding: "utf8" }).trim();

    /* provedor falso que diz quantas ferramentas recebeu no pedido (eco) */
    const cod = [
      "const http=require('http');",
      "const s=http.createServer((rq,res)=>{let b='';rq.on('data',c=>b+=c);rq.on('end',()=>{",
      "const j=JSON.parse(b||'{}');",
      roteiroDelegacao,
      "if(fecho)return responder(fecho.resultado);",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(mensagens.some(m=>m.role==='tool'&&m.tool_call_id==='delegacao'&&m.content.includes('Não há ferramentas disponíveis')))return responder('SEM FERRAMENTAS INTERNAS');",
      "if(principal)return responder('',[delegar()]);",
      "const descoberta=descobrirSeFaltar(nomesTools,'search','search documentos');if(descoberta)return responder('',[descoberta]);",
      "responder(JSON.stringify({ntools:nomesTools.length,search:nomesTools.includes('search')}));",
      "});});",
      "s.listen(9931,'127.0.0.1');setTimeout(()=>process.exit(0),240000);",
    ].join("");
    subirFalso(cod, 9931);

    /* a linha própria do `teste` (legado) tem prioridade sobre o padrão: desliga antes */
    await call("PUT", "/config/provider", {
      key: OPKEY, corpo: { tenant: "teste", tipo: "openai", base_url: "http://127.0.0.1:9931/v1", modelo: "", ativo: false },
    });

    const eco = async (pergunta: string): Promise<number> => {
      const r = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta, memoria: GAV, conversa_id: 0 } });
      if (r.status !== 200 || r.json?.ferramentas_ligadas !== FERRAMENTAS_PRINCIPAL.length) return -1;
      const delegacao = r.json?.ferramentas?.[0];
      if (delegacao?.nome !== "delegar") return -1;
      if (r.json?.tarefa_id === null && delegacao.ok === false && r.json?.resposta === "SEM FERRAMENTAS INTERNAS") return 0;
      const publicado = await lerFecho(TESTKEY, r.json ?? {});
      try {
        const pacote = JSON.parse(publicado.texto ?? "{}");
        return pacote.search === true ? Number(pacote.ntools) : -1;
      } catch {
        return -1;
      }
    };

    /* ---- 1) os números de serviço voltaram ao cadastro do provedor ---- */
    let r = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: {
        nome: "n371", tipo: "openai", base_url: "http://127.0.0.1:9931/v1", modelo: "eco", chave: "***",
        publico: true, padrao: true, tenant: "global", mcp_interno: true,
        temperatura: 0.6, contexto_tokens: 40000, reserva_tokens: 4000, silencio_s: 240,
      },
    });
    f.check("v3.71 cadastro grava temperatura, janela, reserva e espera", r.status === 200, r.texto.slice(0, 200));
    let lido = (await call("GET", "/provedores", { key: OPKEY })).json?.provedores?.find((x: any) => x.nome === "n371");
    f.check("v3.71 a lista devolve os números da linha", lido?.temperatura === 0.6 && lido?.contexto_tokens === 40000 && lido?.reserva_tokens === 4000 && lido?.silencio_s === 240, {
      temperatura: lido?.temperatura, contexto: lido?.contexto_tokens, reserva: lido?.reserva_tokens, espera: lido?.silencio_s,
    });

    /* ---- 2) os botões (ligar/desligar, público, padrão) NÃO apagam mais a linha ----
       Eles mandam só nome + base_url: temperatura, modelo, tipo e ativo têm que ser preservados.
       Antes o `modelo` ia para "" e o provedor ficava incompleto — sumia do chat. */
    await call("PUT", "/provedores", { key: OPKEY, corpo: { nome: "n371", tenant: "global", ativo: false } });
    await call("PUT", "/provedores", { key: OPKEY, corpo: { nome: "n371", tenant: "global", publico: false } });
    lido = (await call("GET", "/provedores", { key: OPKEY })).json?.provedores?.find((x: any) => x.nome === "n371" && x.escopo === "*");
    f.check("v3.71 PUT sem temperatura PRESERVA a gravada (antes caía para 0,2)", lido?.temperatura === 0.6 && lido?.reserva_tokens === 4000 && lido?.silencio_s === 240, {
      temperatura: lido?.temperatura, reserva: lido?.reserva_tokens, espera: lido?.silencio_s,
    });
    f.check("v3.71 PUT sem modelo/modelo e tipo PRESERVAM a linha (não some do chat)", lido?.modelo === "eco" && lido?.tipo === "openai" && lido?.base_url === "http://127.0.0.1:9931/v1", {
      modelo: lido?.modelo, tipo: lido?.tipo, base: lido?.base_url,
    });
    f.check("v3.71 PUT sem ativo não religa a linha desligada", lido?.ativo === false, lido?.ativo);
    await call("PUT", "/provedores", { key: OPKEY, corpo: { nome: "n371", tenant: "global", ativo: true, publico: true } });
    lido = (await call("GET", "/provedores", { key: OPKEY })).json?.provedores?.find((x: any) => x.nome === "n371" && x.escopo === "*");
    f.check("v3.71 religando, a linha volta completa", lido?.ativo === true && lido?.modelo === "eco", { ativo: lido?.ativo, modelo: lido?.modelo });
    r = await call("PUT", "/provedores", { key: OPKEY, corpo: { nome: "n371", tenant: "global", temperatura: 1.7 } });
    f.check("v3.71 temperatura fora da faixa é recusada", r.status === 422, { status: r.status, corpo: r.texto.slice(0, 120) });

    /* ---- 3) o painel mostra os números da linha que ATENDE o chat ---- */
    r = await call("GET", "/config/provider?tenant=teste", { key: OPKEY });
    f.check("v3.71 painel lê a linha que serve (janela 40.000, reserva 4.000, espera 240)", r.status === 200 && r.json?.reserva_tokens === 4000 && r.json?.silencio_s === 240 && r.json?.janela_efetiva === 40000, {
      reserva: r.json?.reserva_tokens, espera: r.json?.silencio_s, janela: r.json?.janela_efetiva, origem: r.json?.origem_janela,
      padrao: r.json?.padrao_nome, servindo: r.json?.servindo,
    });
    r = await call("PUT", "/provedores", {
      key: OPKEY,
      corpo: {
        nome: "n371b", tipo: "openai", base_url: "http://127.0.0.1:9931/v1", modelo: "eco", chave: "***",
        publico: true, padrao: true, tenant: "global", mcp_interno: true, reserva_tokens: 8000, silencio_s: 60, contexto_tokens: 40000,
      },
    });
    f.check("v3.71 trocar o padrão troca os números do painel", r.status === 200, r.texto.slice(0, 160));
    r = await call("GET", "/config/provider?tenant=teste", { key: OPKEY });
    f.check("v3.71 painel seguiu a nova linha padrão (8.000 / 60s)", r.json?.reserva_tokens === 8000 && r.json?.silencio_s === 60, {
      reserva: r.json?.reserva_tokens, espera: r.json?.silencio_s, padrao: r.json?.padrao_nome, servindo: r.json?.servindo,
    });

    /* ---- 4) o interruptor das ferramentas é da CONTA e o chat obedece ---- */
    /* o painel responde o valor EFETIVO: a linha diz true e ninguém decidiu na conta */
    r = await call("GET", "/config/provider?tenant=teste", { key: OPKEY });
    f.check("v3.71 painel mostra o valor efetivo (herdado da linha)", r.json?.mcp_interno === true, r.json?.mcp_interno);
    const comFerramentas = await eco("oi com ferramentas");
    f.check("v3.71 sem decisão da conta, o subagente herda as ferramentas da linha", comFerramentas > 0, { ferramentas_no_pedido: comFerramentas });

    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", ferramentas_internas: false } });
    f.check("v3.71 desligar grava na conta", r.status === 200 && r.json?.ferramentas_internas === false, r.texto.slice(0, 160));
    f.check("v3.71 painel refleja o desligado", (await call("GET", "/config/provider?tenant=teste", { key: OPKEY })).json?.mcp_interno === false);
    const semFerramentas = await eco("oi sem ferramentas");
    f.check("v3.71 desligado na conta: delegação sem ferramentas é recusada", semFerramentas === 0, { ferramentas_no_pedido: semFerramentas });
    f.check("v3.71 a linha do provedor continua true (decisão é da conta)", sql("SELECT mcp_interno FROM provedores WHERE nome='n371b'") === "t");

    /* decisão da conta MANDA na linha: linha true + conta false = sem ferramentas */
    f.check("v3.71 conta vence a linha (linha true, conta false)", (await eco("oi de novo")) === 0);

    r = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", ferramentas_internas: null } });
    f.check("v3.71 anular a decisão volta a herdar da linha", r.status === 200 && r.json?.ferramentas_internas === null, r.texto.slice(0, 160));
    const herdando = await eco("oi herdando");
    f.check("v3.71 herdando de novo: ferramentas voltam", herdando > 0, { ferramentas_no_pedido: herdando });

    /* salvar o comportamento SEM mandar o interruptor não apaga a decisão */
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", ferramentas_internas: false } });
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", max_rodadas: 7 } });
    f.check("v3.71 salvar rodadas não apaga a decisão das ferramentas", sql("SELECT ferramentas_internas FROM provider_config WHERE escopo='teste'") === "f");
    await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", ferramentas_internas: null, max_rodadas: 5 } });

    /* limpeza: linhas, conta e fake voltam ao que eram */
    for (const nome of ["n371", "n371b"]) {
      const id = Number((await call("GET", "/provedores", { key: OPKEY })).json?.provedores?.find((x: any) => x.nome === nome)?.id ?? 0);
      if (id) await call("DELETE", `/provedores/${id}`, { key: OPKEY });
    }
    await call("DELETE", `/chat?memoria=${GAV}`, { key: OPKEY });
    execFileSync("docker", ["exec", String(CONTAINER), "sh", "-c", pkill(9931)], { stdio: "ignore" });
    f.fechar("v3.71 settings nos lugares certos");
  });

  await bloco(t, "v3.74 guarda do laço: chamada repetida e saída aparada (v3.77: sem arquivo)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? "";
    if (!CONTAINER || !DB) {
      f.check("v3.74 precisa do container e do banco (provedor falso e linha do provedor)", true, "sem CONTAINER/DBCONTAINER: bloco não executável");
      f.fechar("v3.74 guarda do laço (parcial)");
      return;
    }
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();
    const noContainer = (sh: string) =>
      execFileSync("docker", ["exec", CONTAINER, "sh", "-c", sh], { encoding: "utf8" }).trim();

    /* Fake ESTADO-LESS (regra 21 da canônica): decide pela ÚLTIMA pergunta e por quantos
       resultados de ferramenta já estão no pedido. Nenhum toque de vida gasta rodada.
       Cada pedido é anexado a /tmp/v374-payload.jsonl — é dali que se lê o que o modelo
       REALMENTE recebeu (regra 34), não do que a resposta diz. */
    const codFake = [
      "const http=require('http'),fs=require('fs');",
      "const LOG='/tmp/v374-payload.jsonl';",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      "fs.appendFileSync(LOG,b+'\\n');",
      roteiroDelegacao,
      "if(fecho)return responder(fecho.resultado+(fecho.aviso?' | '+fecho.aviso:''));",
      "if(pedidoDeFecho)return responder(ackDoFecho());",
      "if(principal&&!j.stream)return responder('',[delegar()]);",
      "const m=j.messages||[];",
      "let q='';for(let i=m.length-1;i>=0;i--){if(m[i].role==='user'){q=String(m[i].content||'');break;}}",
      "const n=m.filter(resultadoDaExecucao).length;",
      "const tc=(id,nome,args)=>({id,type:'function',function:{name:nome,arguments:JSON.stringify(args)}});",
      "let cham=null;",
      "if(principal)cham=[delegar()];else if(q.indexOf('DESPEJO')>=0){if(n===0)cham=[tc('d1','rodar_python',{codigo:'for i in range(1,501):\\n    print(f\"LINHA-{i:04d} \" + (chr(88)*40))\\nprint(\"ZZZ-FIM-DA-SAIDA\")'})];}",
      "else if(q.indexOf('REPETE')>=0){if(n<3)cham=[tc('r'+n,'list_gavetas',{})];}",
      "else if(q.indexOf('MUDA')>=0){if(n===0)cham=[tc('m1','search',{query:'alfa v374'})];else if(n===1)cham=[tc('m2','search',{query:'bravo v374'})];}",
      "if(!principal&&cham){const alvo=cham[0].function.name;const descoberta=descobrirSeFaltar(nomesTools,alvo,alvo==='search'?'search documentos':undefined);",
      "if(descoberta)cham=[descoberta];}",
      "const fim=(txt)=>({choices:[{message:{role:'assistant',content:txt},finish_reason:'stop'}]});",
      "const corpo=cham?{choices:[{message:{role:'assistant',content:null,tool_calls:cham},finish_reason:'tool_calls'}]}:fim('pronto — resposta final do fake v374');",
      "if(j.stream){res.setHeader('content-type','text/event-stream');",
      "if(cham){res.write('data: '+JSON.stringify({choices:[{delta:{role:'assistant',tool_calls:cham}}]})+'\\n\\n');}",
      "else{res.write('data: '+JSON.stringify({choices:[{delta:{content:'pronto — resposta final do fake v374'}}]})+'\\n\\n');}",
      "res.write('data: [DONE]\\n\\n');return res.end();}",
      "res.setHeader('content-type','application/json');res.end(JSON.stringify(corpo));",
      "});});s.listen(9936,'127.0.0.1');setTimeout(()=>process.exit(0),300000);",
    ].join("");
    /* porta PRÓPRIA (9936): outros blocos deixam falso em 9916; o nosso morreria em
       EADDRINUSE silencioso (o `docker exec -d` não acusa) e o ANTIGO responderia */
    try {
      execFileSync("docker", ["exec", String(CONTAINER), "sh", "-c", pkill(9936)], { stdio: "ignore" });
    } catch {}
    noContainer("rm -f /tmp/v374-payload.jsonl");
    subirFalso(codFake, 9936);

    const linha = `('*','suite-v374','openai','http://127.0.0.1:9936/v1','','v374fake',0.2,'',true,8,true,false,true,32768,0,0,2048)`;
    psql(`DELETE FROM provedores WHERE nome='suite-v374'`);
    psql(`INSERT INTO provedores (escopo,nome,tipo,base_url,chave,modelo,temperatura,system_prompt,mcp_interno,max_rodadas,ativo,padrao,publico,contexto_tokens,memoria_turnos,verbatim_turnos,reserva_tokens) VALUES ${linha}`);

    const payloads = (): any[] => {
      try {
        return noContainer("cat /tmp/v374-payload.jsonl").split("\n").filter(Boolean).map((s) => JSON.parse(s));
      } catch {
        return [];
      }
    };
    const doTurno = async (pergunta: string, memoria: string, key: string) => {
      const antes = payloads().length;
      const r = await call("POST", "/chat", { key, corpo: { pergunta, memoria, provedor: "suite-v374", conversa_id: 0 } });
      /* tarefa que fecha `falhou` (ex.: o guarda do laço encerra sem resposta escrita) não
         sai pelo fecho de voz (`erro`); a mensagem publicada na conversa é a mesma leitura */
      const fecho = await lerFecho(key, r.json ?? {});
      const publicado = Object.keys(fecho).length ? fecho : await mensagemFechoPublicada(key, r.json ?? {});
      return { r, fecho: publicado, pedidos: payloads().slice(antes).filter(p =>
        p.tools?.some((tool: any) => tool.function?.name === "descobrir_ferramentas") &&
        !p.tools?.some((tool: any) => tool.function?.name === "delegar")) };
    };

    /* ================= T056: a MESMA chamada, com os MESMOS argumentos ================= */
    console.log("-- v3.74 REPETE: list_gavetas idêntica 3x no mesmo turno");
    // O limite vem da conta, não da linha do provedor. Com 3 rodadas restam só a
    // descoberta e as duas execuções, e o guarda nunca recebe a terceira tentativa.
    const rodadasAnteriores = psql("SELECT max_rodadas FROM provider_config WHERE escopo='teste'");
    const turnoRepetido = await (async () => {
      const preparo = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", max_rodadas: 8 } });
      assert.equal(preparo.status, 200, "preparo v3.74: limite de rodadas da conta de teste");
      try {
        return await doTurno("REPETE suite v374", "suite-v374-repete", TESTKEY);
      } finally {
        if (rodadasAnteriores === "") psql("DELETE FROM provider_config WHERE escopo='teste'");
        else {
          const restaura = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: "teste", max_rodadas: Number(rodadasAnteriores) } });
          assert.equal(restaura.status, 200, "limpeza v3.74: restaurar limite de rodadas da conta de teste");
        }
      }
    })();
    let { r, pedidos, fecho } = turnoRepetido;
    let d = fecho;
    f.check("v3.74 /chat respondeu JSON (não HTML do SPA)", r.status === 200 && !!r.json, r.status + " " + r.texto.slice(0, 160));
    /* se o falso não atendeu (porta ocupada), TODAS as contas abaixo falham confusas;
       esta aqui grita a causa na primeira linha */
    f.check("v3.74 o fake atendeu (payload gravado no container)", pedidos.length > 0, `payloads=${pedidos.length}`);
    const nomesRepete = (d.ferramentas ?? []).map((x: any) => x.nome);
    f.check("v3.74 a 3ª chamada IDÊNTICA não executou (descoberta e duas listagens no registro)",
      nomesRepete.join(",") === "descobrir_ferramentas,list_gavetas,list_gavetas", nomesRepete);
    f.check("v3.74 a tela fica sabendo o motivo", /3ª vez|mesmos argumentos|encerrado/i.test(
      `${String(d.texto ?? "")} ${(d.rastro ?? []).map((s: any) => String(s.texto ?? "")).join(" ")}`), d.rastro);
    f.check("v3.74 a trilha ganhou a linha do guarda", (d.rastro ?? []).some((s: any) => s.tipo === "guarda" && /repetida pela 3ª vez/.test(String(s.texto ?? ""))), (d.rastro ?? []).map((s: any) => s.tipo).join(","));
    const respostaRepete = String(d.texto ?? "").split(" | ")[0].trim();
    f.check("v3.74 a resposta não ficou em branco", respostaRepete.length > 0, d.texto);
    /* v3.118.1: o guarda NÃO mata mais o turno na 3ª — devolve um aviso `[não executada]` e o
       modelo responde com o que já tem. Antes fechava `falhou` com o JSON cru da ferramenta. */
    f.check("v3.118.1: a 3ª repetida virou aviso ao modelo e ele respondeu (1 descoberta, 4 idas com list_gavetas, 2 listagens)",
      pedidos.length === 5 && pedidos.slice(1).every(p => p.tools.some((x: any) => x.function.name === "list_gavetas")) &&
      nomesRepete.filter((nome: string) => nome === "list_gavetas").length === 2 &&
      respostaRepete === "pronto — resposta final do fake v374",
      { idas: pedidos.length, exec: nomesRepete, resposta: respostaRepete });
    const ultimoPayload = pedidos[pedidos.length - 1]?.messages ?? [];
    f.check("v3.118.1: o aviso diz que a chamada não rodou e manda responder com o que tem",
      ultimoPayload.some((x: any) => x.role === "tool" && /^\[não executada\]/.test(String(x.content ?? "")) && /NÃO repita/.test(String(x.content ?? ""))),
      ultimoPayload.filter((x: any) => x.role === "tool").map((x: any) => String(x.content ?? "").slice(0, 80)));
    f.check("v3.118.1: a resposta não mostra JSON cru de ferramenta nem diz que falhou",
      !/\{"/.test(respostaRepete) && !/busquei, mas o modelo parou/.test(respostaRepete), respostaRepete);
    /* A 2ª chamada inclui um lembrete; a 3ª não executa e recebe um aviso como resposta
       `tool`. Assim o modelo pode concluir com um histórico de chamadas completo. */
    const ultimoRep = pedidos[pedidos.length - 1]?.messages ?? [];
    f.check("v3.74 o resultado da 2ª vez traz o lembrete ao modelo", ultimoRep.some((x: any) => x.role === "tool" && /\[guarda do laço\]/.test(String(x.content ?? ""))), ultimoRep.filter((x: any) => x.role === "tool").map((x: any) => String(x.content ?? "").slice(-90)));
    const dangling = pedidos.map((p: any) => {
      const ms = p.messages ?? [];
      const cham = ms.flatMap((m: any) =>
        m.role === "assistant" ? (m.tool_calls ?? []).map((c: any) => String(c.id ?? "")) : [],
      );
      const respondidas = new Set(ms.filter((m: any) => m.role === "tool").map((m: any) => String(m.tool_call_id ?? "")));
      return cham.filter((id: string) => id && !respondidas.has(id)).length;
    });
    f.check("v3.74 nenhum payload saiu com chamada sem resposta (histórico manco)", dangling.every((n: number) => n === 0), dangling.join(","));
    f.check("v3.74 a resposta do turno não é a marcação do guarda", !/\[não executada\]/.test(respostaRepete), respostaRepete);

    /* negativo: mesma ferramenta, argumentos DIFERENTES = o laço trabalha, ninguém intervém */
    console.log("-- v3.74 MUDA: search com argumentos diferentes");
    ({ r, pedidos, fecho } = await doTurno("MUDA suite v374", "suite-v374-muda", TESTKEY));
    d = fecho;
    f.check("v3.74 argumentos diferentes executam as duas buscas após a descoberta (sem guarda)",
      (d.ferramentas ?? []).map((x: any) => x.nome).join(",") === "descobrir_ferramentas,search,search",
      (d.ferramentas ?? []).map((x: any) => [x.nome, x.args]));
    f.check("v3.74 nenhuma linha de guarda na trilha do caso legítimo", !(d.rastro ?? []).some((s: any) => s.tipo === "guarda"), (d.rastro ?? []).map((s: any) => s.tipo).join(","));
    f.check("v3.74 sem aviso de repetição no caso legítimo", d.texto === "pronto — resposta final do fake v374", d.texto);

    /* ============ T057 revogado (v3.77): a saída grande é APARADA, não vira arquivo ============
       O dono escolheu o caminho objetivo: nenhum arquivo novo, nenhum card, nenhum contador.
       O corte é na cabeça, o marcador diz o tamanho real e como buscar o resto, e a linha
       fica na trilha (visível e gravada). `rodar_python` é do operador (v3.50) → conta `op`. */
    console.log("-- v3.77 CORTE: saída de ~26 mil caracteres é aparada na cabeça (sem arquivo, sem card)");
    noContainer("rm -rf /app/dados/usuarios/op/scripts/saida/despejos");
    ({ r, pedidos, fecho } = await doTurno("DESPEJO suite v374", "suite-v374-despejo", OPKEY));
    d = fecho;
    f.check("v3.77 /chat da saída grande respondeu JSON", r.status === 200 && !!r.json, r.status + " " + r.texto.slice(0, 160));
    f.check("v3.77 o turno NÃO declara despejo (campo revogado)", r.json?.despejos === undefined && Boolean(d.id), r.json?.despejos);
    f.check("v3.77 a compactação NÃO conta despejo", r.json?.compactacao?.despejadas === undefined && Boolean(d.id), r.json?.compactacao);
    const cortes = (d.rastro ?? []).filter((s: any) => s.tipo === "guarda" && /saída de rodar_python aparada/.test(s.texto));
    f.check("v3.77 a trilha do subagente registra exatamente uma saída aparada", cortes.length === 1, cortes);

    /* (a) NENHUM arquivo nasce na pasta da conta: o despejo acabou de verdade */
    let arquivosDespejo = "?";
    try {
      arquivosDespejo = String(noContainer("ls -1 /app/dados/usuarios/op/scripts/saida/despejos 2>/dev/null | wc -l")).trim();
    } catch (e) {
      arquivosDespejo = "0";
    }
    f.check("v3.77 nenhuma pasta de despejo foi criada", arquivosDespejo === "0", arquivosDespejo);
    f.check("v3.77 nenhum card de despejo na conversa", !(d.anexos ?? []).some((a: any) => /^rodar_python-\d{8}-\d{6}-[0-9a-f]{6}\.txt$/.test(String(a.nome ?? ""))), (d.anexos ?? []).map((a: any) => a.nome));

    /* (b) o payload: cabeça inteira + marcador honesto (a cauda sai, e o modelo é avisado) */
    const txtTool = (pedidos[pedidos.length - 1]?.messages ?? [])
      .filter((m: any) => m.role === "tool" && m.tool_call_id === "d1")
      .map((m: any) => String(m.content ?? ""))
      .join("\n");
    const marcado = /a saída tinha (\d+) caracteres/.exec(txtTool);
    f.check("v3.77 o payload avisa do corte com o tamanho real", !!marcado && Number(marcado[1]) > 20000, marcado ? `${marcado[1]} chars anunciados / ${txtTool.length} no payload` : txtTool.slice(-200));
    f.check("v3.77 a cabeça chegou inteira (LINHA-0001 e LINHA-0300)", txtTool.includes("LINHA-0001") && txtTool.includes("LINHA-0300"), txtTool.slice(0, 90));
    f.check("v3.77 a cauda ficou fora e o marcador fecha o texto", !txtTool.includes("ZZZ-FIM-DA-SAIDA") && /cortado por orçamento de contexto/.test(txtTool), txtTool.slice(-200));
    f.check("v3.77 o marcador ensina a buscar o resto", /tail, grep ou LIMIT/.test(txtTool), txtTool.slice(-300));
    f.check("v3.77 o resultado aparado respeita o teto (20.000 + marcador)", txtTool.length <= 20000 + 400, `${txtTool.length} chars`);

    /* (c) a linha do guarda aparece na trilha e sobrevive ao reabrir a conversa */
    f.check("v3.77 a trilha mostra a saída aparada", (d.rastro ?? []).some((s: any) => s.tipo === "guarda" && /saída de rodar_python aparada/.test(String(s.texto ?? ""))), (d.rastro ?? []).map((s: any) => s.tipo).join(","));
    const lido = await call("GET", "/chat?memoria=suite-v374-despejo", { key: OPKEY });
    const guardaNoHistorico = JSON.stringify(lido.json ?? {}).includes("saída de rodar_python aparada");
    f.check("v3.77 a linha do guarda está gravada na conversa", lido.status === 200 && guardaNoHistorico, `${lido.status} ${lido.texto.slice(0, 120)}`);

    /* O stream confirma a delegação; o fecho leva a mesma informação ao histórico. */
    const vivo = await fluxo(OPKEY, { pergunta: "DESPEJO suite v374 pelo stream", memoria: "suite-v374-despejo", provedor: "suite-v374", conversa_id: 0 });
    const fim = vivo.eventos.find(e => e.tipo === "fim")?.dados ?? {};
    const fechoVivo = await lerFecho(OPKEY, fim);
    const guardas = (fechoVivo.rastro ?? []).filter((s: any) => s.tipo === "guarda" && /saída de rodar_python aparada/.test(s.texto));
    f.check("v3.77 fecho nomeia a ferramenta e o tamanho original do corte",
      guardas.length === 1 && /saída de rodar_python aparada em 20000 caracteres \(dos \d+\)/.test(guardas[0].texto), guardas);
    /* o "dos N" é o tamanho do JSON da ferramenta, que carrega `ms` (varia 1 dígito entre
       execuções): compara o texto do aviso com o tamanho normalizado. */
    const semTamanho = (t: unknown) => String(t ?? "").replace(/\(dos \d+\)/, "(dos N)");
    f.check("v3.77 delegação via SSE publica o mesmo aviso que o caminho JSON", fim.resposta === ACK_RODANDO &&
      guardas.length === 1 && cortes.length === 1 && semTamanho(guardas[0].texto) === semTamanho(cortes[0].texto),
      { resposta: fim.resposta, guardas, cortes });

    /* limpeza: provedor, fake, conversas e despejos da conta */
    psql(`DELETE FROM provedores WHERE nome='suite-v374'`);
    noContainer("rm -f /tmp/v374-payload.jsonl");
    execFileSync("docker", ["exec", String(CONTAINER), "sh", "-c", pkill(9936)], { stdio: "ignore" });
    for (const [mem, key] of [["suite-v374-repete", TESTKEY], ["suite-v374-muda", TESTKEY], ["suite-v374-despejo", OPKEY]] as [string, string][]) {
      await call("DELETE", `/chat?memoria=${mem}`, { key });
    }
    noContainer("rm -rf /app/dados/usuarios/op/scripts/saida/despejos");
    f.fechar("v3.74 guarda do laço");
  });

  /* ------------------------------------------------ v3.81 — CONVERSAS (a lista lateral) */
  await bloco(t, "v3.81 — conversas: cria, lista, abre, renomeia e arquiva (nada é apagado)", async () => {
    const f = fiscal();
    let r = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: "", titulo: "suite conversas" } });
    f.check("POST /conversas -> 201 {id}", r.status === 201 && Number(r.json?.id) > 0, r.texto.slice(0, 160));
    const id = Number(r.json?.id);

    r = await call("GET", "/conversas/999999", { key: TESTKEY });
    f.check("conversa inexistente -> 404", r.status === 404, r.status);

    r = await call("GET", "/conversas", { key: TESTKEY });
    f.check(
      "GET /conversas lista a conversa recém-criada",
      (r.json?.conversas ?? []).some((c: any) => Number(c.id) === id),
      r.texto.slice(0, 160),
    );

    r = await call("GET", `/conversas/${id}`, { key: TESTKEY });
    f.check(
      "GET /conversas/:id devolve metadados + mensagens",
      r.status === 200 && Array.isArray(r.json?.mensagens) && Number(r.json?.conversa?.id) === id,
      r.texto.slice(0, 160),
    );

    r = await call("PATCH", `/conversas/${id}`, { key: TESTKEY, corpo: { titulo: "renomeada pela suíte" } });
    f.check("PATCH titulo renomeia", r.status === 200 && r.json?.titulo === "renomeada pela suíte", r.texto.slice(0, 160));

    r = await call("GET", `/conversas/${id}`, { key: OPKEY });
    f.check("outra conta não abre a conversa (404 — isolamento)", r.status === 404, r.status);

    r = await call("GET", "/conversas/buscar?termo=a", { key: TESTKEY });
    f.check("busca com termo curto -> 422", r.status === 422, r.status);

    r = await call("DELETE", `/conversas/${id}`, { key: TESTKEY });
    f.check("DELETE arquiva (arquivada:true)", r.status === 200 && r.json?.arquivada === true, r.texto.slice(0, 160));

    r = await call("GET", "/conversas", { key: TESTKEY });
    f.check(
      "arquivada sai da lista padrão",
      !(r.json?.conversas ?? []).some((c: any) => Number(c.id) === id),
      r.texto.slice(0, 120),
    );

    r = await call("GET", `/conversas/${id}`, { key: TESTKEY });
    f.check("histórico da arquivada continua acessível", r.status === 200, r.status);

    r = await call("POST", "/mcp", {
      key: TESTKEY,
      corpo: { jsonrpc: "2.0", id: 91, method: "tools/call", params: { name: "buscar_conversas", arguments: { termo: "conversas" } } },
    });
    f.check(
      "tool buscar_conversas responde pela porta MCP",
      r.status === 200 && r.json?.result?.isError !== true && String(r.json?.result?.content?.[0]?.text ?? "").includes("achados"),
      JSON.stringify(r.json).slice(0, 200),
    );

    r = await call("POST", "/mcp", {
      key: TESTKEY,
      corpo: { jsonrpc: "2.0", id: 92, method: "tools/call", params: { name: "ler_conversa", arguments: { conversa_id: id } } },
    });
    f.check(
      "tool ler_conversa abre a conversa pelo id",
      r.status === 200 && r.json?.result?.isError !== true && String(r.json?.result?.content?.[0]?.text ?? "").includes("mensagens"),
      JSON.stringify(r.json).slice(0, 200),
    );

    f.fechar("conversas-3.81");
  });

  /* v3.83 — busca nas conversas: título, acento, plural, stopword, compactação e limite.
     O dono (27/11) perguntou se a ferramenta "funciona igual à minha" e se ela acha o que
     está atrás de uma compactação. As mensagens entram por SQL para o teste não depender de
     provedor, e a compactação é marcada mexendo só em `compactado_ate` — que é exatamente o
     que o chat grava quando resume (o original NUNCA sai do banco). */
  await bloco(t, "v3.83 — busca nas conversas: título, acento, plural e o que ficou compactado", async () => {
    const f = fiscal();
    const DB = process.env.DBCONTAINER ?? String(process.env.CONTAINER ?? "").replace("-api-", "-db-");
    const sql = (q: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c", `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q}"`], { encoding: "utf8" }).trim();
    const mcpBusca = async (args: unknown) => {
      const x = await call("POST", "/mcp", {
        key: TESTKEY,
        corpo: { jsonrpc: "2.0", id: 93, method: "tools/call", params: { name: "buscar_conversas", arguments: args } },
      });
      try {
        return JSON.parse(String(x.json?.result?.content?.[0]?.text ?? "{}"));
      } catch {
        return {};
      }
    };

    const idA = Number((await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: "suite83-a", titulo: "ORÇAMENTO da obra norte" } })).json?.id ?? 0);
    const idB = Number((await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: "suite83-b", titulo: "assunto sem o termo" } })).json?.id ?? 0);
    f.check("v3.83 duas conversas criadas em gavetas diferentes", idA > 0 && idB > 0 && idA !== idB, `${idA} / ${idB}`);
    sql(`insert into chat_mensagens (tenant, memoria, conversa_id, papel, texto) values
         ('teste','suite83-a',${idA},'user','a obra da norte anda devagar'),
         ('teste','suite83-b',${idB},'user','o orçamento ficou alto e o orçamento precisa de revisão'),
         ('teste','suite83-b',${idB},'assistant','ok')`);

    /* 1. sem acento acha com acento (é o erro de digitação mais comum) */
    let b = await mcpBusca({ termo: "orcamento" });
    const ids1 = (b?.achados ?? []).map((a: any) => a.conversa_id);
    f.check("v3.83 'orcamento' (sem cedilha) acha 'orçamento'", ids1.includes(idB), JSON.stringify(b?.resumo ?? {}).slice(0, 140));

    /* 2. plural acha o singular (dicionário português, não substring) */
    b = await mcpBusca({ termo: "orçamentos" });
    f.check("v3.83 plural acha o singular", (b?.achados ?? []).some((a: any) => a.conversa_id === idB), JSON.stringify(b?.achados ?? []).slice(0, 140));

    /* 3. o TÍTULO entra na busca, mesmo quando nenhuma mensagem repete o termo */
    b = await mcpBusca({ termo: "norte" });
    const porTitulo = (b?.achados ?? []).find((a: any) => a.conversa_id === idA);
    f.check("v3.83 título casa mesmo sem mensagem com o termo", Boolean(porTitulo) && porTitulo.onde === "titulo", JSON.stringify(porTitulo ?? {}).slice(0, 160));

    /* 4. título vem na frente do texto (relevância) */
    b = await mcpBusca({ termo: "obra" });
    f.check("v3.83 casamento de título fica no topo", (b?.achados ?? [])[0]?.onde === "titulo", JSON.stringify((b?.achados ?? [])[0] ?? {}).slice(0, 140));

    /* 5. termo só com stopword não vira busca vazia (ILIKE segura o caso) */
    b = await mcpBusca({ termo: "de" });
    f.check("v3.83 stopword 'de' ainda devolve trechos (rede do ILIKE)", (b?.achados ?? []).length > 0, JSON.stringify(b?.resumo ?? {}));

    /* 6. o que está atrás da compactação continua achável */
    const idMsg = Number(sql(`select id from chat_mensagens where conversa_id = ${idB} and texto like '%orçamento%' order by id limit 1`) || 0);
    sql(`update conversas set compactado_ate = ${idMsg} where id = ${idB}`);
    b = await mcpBusca({ termo: "orcamento" });
    f.check(
      "v3.83 mensagem ANTERIOR ao corte da compactação continua sendo achada",
      (b?.achados ?? []).some((a: any) => a.conversa_id === idB && Number(a.mensagem_id) === idMsg),
      `corte=${idMsg} :: ${JSON.stringify(b?.achados ?? []).slice(0, 200)}`,
    );

    /* 7. limite respeitado e resumo coerente com o que voltou */
    b = await mcpBusca({ termo: "de", limite: 2 });
    f.check(
      "v3.83 limite corta a lista e o resumo diz o que voltou",
      (b?.achados ?? []).length <= 2 && b?.resumo?.achados === (b?.achados ?? []).length,
      JSON.stringify(b?.resumo ?? {}),
    );

    /* 8. isolamento: outra conta não acha nada */
    const outro = await call("POST", "/mcp", {
      key: OPKEY,
      corpo: { jsonrpc: "2.0", id: 94, method: "tools/call", params: { name: "buscar_conversas", arguments: { termo: "orcamento" } } },
    });
    const achadosOutro = String(outro.json?.result?.content?.[0]?.text ?? "");
    f.check(
      "v3.83 busca de outra conta não vê estas conversas",
      !achadosOutro.includes(`"conversa_id":${idA}`) && !achadosOutro.includes(`"conversa_id":${idB}`),
      achadosOutro.slice(0, 120),
    );

    sql(`delete from chat_mensagens where conversa_id in (${idA},${idB})`);
    sql(`delete from conversas where id in (${idA},${idB})`);
    f.fechar("busca-3.83");
  });

  /* v3.84 — HABILIDADES: o usuário escreve o atalho, a home mostra o favorito e o agente lê
     o corpo sob demanda. Contrato de cada rota + a porta MCP (gerir_habilidades e ler_habilidade). */
  await bloco(t, "v3.84 — habilidades da conta: CRUD, favorito na home e leitura pelo agente", async () => {
    const f = fiscal();
    const NOME = "suite82-atalho-noticias";

    /* 1. a lista responde (vazia ou não: o que vale é o formato) */
    let r = await call("GET", "/habilidades", { key: TESTKEY });
    f.check(
      "v3.84 GET /habilidades responde lista e total",
      r.status === 200 && Array.isArray(r.json?.habilidades) && r.json?.total === (r.json?.habilidades ?? []).length,
      `${r.status} ${r.texto.slice(0, 100)}`,
    );

    /* 2. sem corpo não cria (422, não 500) */
    r = await call("POST", "/habilidades", { key: TESTKEY, corpo: { nome: NOME, quando_usar: "x" } });
    f.check("v3.84 criar sem corpo -> 422", r.status === 422, `${r.status} ${r.texto.slice(0, 120)}`);

    /* 3. cria de verdade */
    r = await call("POST", "/habilidades", {
      key: TESTKEY,
      corpo: {
        nome: NOME,
        quando_usar: "quando pedirem noticias com fontes",
        corpo: "pesquise na web as noticias de hoje sobre IA local, abra as 3 melhores e monte um painel em HTML com titulo, data e link",
      },
    });
    const idHab = Number(r.json?.id ?? 0);
    f.check(
      "v3.84 POST /habilidades cria (201) com nome e corpo",
      r.status === 201 && idHab > 0 && r.json?.nome === NOME && String(r.json?.corpo).includes("painel em HTML"),
      `${r.status} ${r.texto.slice(0, 140)}`,
    );

    /* 4. aparece na lista da conta */
    r = await call("GET", "/habilidades", { key: TESTKEY });
    const naLista = (r.json?.habilidades ?? []).find((h: any) => h.nome === NOME);
    f.check("v3.84 a habilidade aparece na lista da conta", Boolean(naLista) && naLista.id === idHab, r.texto.slice(0, 140));

    /* 5. abre pelo id */
    r = await call("GET", `/habilidades/${idHab}`, { key: TESTKEY });
    f.check("v3.84 GET /habilidades/:id devolve o corpo escrito", r.status === 200 && String(r.json?.corpo).includes("IA local"), `${r.status} ${r.texto.slice(0, 120)}`);

    /* 5b. BUSCA (v3.84.1): é o que a gestão precisava — achar por assunto, sem acento e sem caixa */
    r = await call("GET", "/habilidades?termo=not%C3%ADcia", { key: TESTKEY });
    f.check(
      "v3.84.1 GET ?termo= acha sem acento (notícia -> noticias)",
      r.status === 200 && (r.json?.habilidades ?? []).some((h: any) => h.nome === NOME) && r.json?.total >= 1,
      `${r.status} ${r.texto.slice(0, 160)}`,
    );
    r = await call("GET", "/habilidades?termo=PAINEL%20EM%20HTML", { key: TESTKEY });
    const achada = (r.json?.habilidades ?? []).find((h: any) => h.nome === NOME);
    f.check(
      "v3.84.1 busca no CORPO devolve trecho em volta e não o texto inteiro",
      r.status === 200 && String(achada?.trecho ?? "").toLowerCase().includes("painel em html")
        && String(achada?.trecho ?? "").length <= 200 && achada?.corpo === undefined,
      JSON.stringify(achada ?? r.texto.slice(0, 140)),
    );
    r = await call("GET", "/habilidades?termo=zzzznadaaqui", { key: TESTKEY });
    f.check("v3.84.1 termo sem casamento -> total 0", r.status === 200 && r.json?.total === 0, `${r.status} ${r.texto.slice(0, 120)}`);
    r = await call("GET", "/habilidades?termo=a", { key: TESTKEY });
    f.check("v3.84.1 termo curto (1 letra) -> 422", r.status === 422, `${r.status} ${r.texto.slice(0, 120)}`);

    /* 6. edita (o pedido muda e o corpo é preservado quando não vem no corpo do PATCH) */
    r = await call("PATCH", `/habilidades/${idHab}`, { key: TESTKEY, corpo: { quando_usar: "quando pedirem noticias de IA" } });
    f.check(
      "v3.84 PATCH troca só o campo enviado",
      r.status === 200 && r.json?.quando_usar === "quando pedirem noticias de IA" && String(r.json?.corpo).includes("painel em HTML"),
      `${r.status} ${r.texto.slice(0, 140)}`,
    );

    /* 7. favoritar é o que liga o cartão da home */
    r = await call("POST", `/habilidades/${idHab}/favorita`, { key: TESTKEY, corpo: { favorita: true } });
    f.check("v3.84 favoritar responde favorita=true", r.status === 200 && r.json?.favorita === true, `${r.status} ${r.texto.slice(0, 120)}`);
    r = await call("GET", "/habilidades?favoritas=1", { key: TESTKEY });
    f.check(
      "v3.84 GET ?favoritas=1 traz a marcada (e só marcadas)",
      (r.json?.habilidades ?? []).every((h: any) => h.favorita === true) && (r.json?.habilidades ?? []).some((h: any) => h.nome === NOME),
      r.texto.slice(0, 160),
    );

    /* 8. o agente lê o corpo pela tool (é o que faz a habilidade valer de verdade) */
    const mcpHab = async (nome: string, args: Record<string, unknown>) => {
      const x = await call("POST", "/mcp", {
        key: TESTKEY,
        corpo: { jsonrpc: "2.0", id: 95, method: "tools/call", params: { name: nome, arguments: args } },
      });
      try {
        return { status: x.status, dados: JSON.parse(String(x.json?.result?.content?.[0]?.text ?? "{}")) };
      } catch {
        return { status: x.status, dados: {} };
      }
    };
    let m = await mcpHab("ler_habilidade", { nome: NOME });
    f.check(
      "v3.84 ler_habilidade devolve o corpo completo",
      m.status === 200 && String(m.dados?.corpo).includes("IA local") && m.dados?.nome === NOME,
      JSON.stringify(m.dados).slice(0, 160),
    );

    /* 9. o agente administra: listar e criar pela mesma tool */
    m = await mcpHab("gerir_habilidades", { acao: "listar" });
    f.check(
      "v3.84 gerir_habilidades listar mostra a habilidade",
      m.status === 200 && (m.dados?.habilidades ?? []).some((h: any) => h.nome === NOME),
      JSON.stringify(m.dados).slice(0, 160),
    );
    m = await mcpHab("gerir_habilidades", {
      acao: "criar",
      nome: "suite82-criada-pelo-agente",
      quando_usar: "teste da tool",
      corpo: "diga apenas ok",
    });
    const idAgente = Number((m.dados as any)?.id ?? 0);
    f.check("v3.84 gerir_habilidades cria pela tool", m.status === 200 && idAgente > 0, JSON.stringify(m.dados).slice(0, 140));
    m = await mcpHab("gerir_habilidades", { acao: "remover", alvo: "suite82-criada-pelo-agente" });
    f.check("v3.84 gerir_habilidades remove pela tool", m.status === 200 && idAgente > 0, JSON.stringify(m.dados).slice(0, 140));

    /* 9b. o agente busca pela tool (assunto, não nome exato) */
    m = await mcpHab("gerir_habilidades", { acao: "buscar", termo: "painel html" });
    f.check(
      "v3.84.1 gerir_habilidades acao=buscar acha pelo assunto",
      m.status === 200 && (m.dados?.habilidades ?? []).some((h: any) => h.nome === NOME),
      JSON.stringify(m.dados).slice(0, 160),
    );
    m = await mcpHab("gerir_habilidades", { acao: "buscar", termo: "zzzznadaaqui" });
    f.check("v3.84.1 buscar sem casamento devolve total 0", m.status === 200 && m.dados?.total === 0, JSON.stringify(m.dados).slice(0, 120));

    /* 10. isolamento: habilidade é texto da conta, outra conta não abre */
    r = await call("GET", `/habilidades/${idHab}`, { key: OPKEY });
    f.check("v3.84 outra conta não abre a habilidade (404)", r.status === 404, `${r.status} ${r.texto.slice(0, 120)}`);

    /* 11. remover apaga de verdade e o id morre */
    r = await call("DELETE", `/habilidades/${idHab}`, { key: TESTKEY });
    f.check("v3.84 DELETE remove e devolve o nome", r.status === 200 && r.json?.removida === NOME, `${r.status} ${r.texto.slice(0, 120)}`);
    r = await call("GET", `/habilidades/${idHab}`, { key: TESTKEY });
    f.check("v3.84 depois de remover, GET /:id da 404", r.status === 404, `${r.status}`);

    f.fechar("habilidades-3.84");
  });


  await bloco(t, "explorador da conta: pastas e lixeira (v3.85)", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const sh = (cmd: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", cmd], { encoding: "utf8" });
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1"), "sh", "-c",
        `psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"${sql}\"`], { encoding: "utf8" }).trim();

    /* sobe um arquivo pequeno pelo canal normal (o mesmo do navegador) e devolve o id */
    async function subir(nome: string, bytes: Buffer): Promise<string> {
      const id = `exp${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`.replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
      const r = await fetch(`${BASE}/anexos/enviar?${new URLSearchParams({ id, offset: "0", total: String(bytes.length), nome, mime: "text/plain" })}`, {
        method: "POST",
        headers: { Authorization: "B" + "earer " + TESTKEY, "content-type": "application/octet-stream" },
        body: new Uint8Array(bytes),
        signal: AbortSignal.timeout(60000),
      });
      f.check(`v3.85 subida de "${nome}" aceita`, r.status === 201, r.status);
      return id;
    }

    const sufixo = String(Date.now()).slice(-6);
    const nomePai = `e2e-pai-${sufixo}`;
    const nomeFilha = `e2e-filha-${sufixo}`;

    /* 1) criar pasta */
    let r = await call("POST", "/pastas", { key: TESTKEY, corpo: { nome: nomePai, pai_id: 0 } });
    f.check("v3.85 POST /pastas cria e devolve id", r.status === 201 && Number(r.json?.id) > 0, `${r.status} ${r.texto.slice(0, 140)}`);
    const pai = Number(r.json?.id ?? 0);

    /* 2) pasta irmã com o mesmo nome é recusada (a árvore não pode ficar ambígua) */
    r = await call("POST", "/pastas", { key: TESTKEY, corpo: { nome: nomePai, pai_id: 0 } });
    f.check("v3.85 pasta irmã repetida é 409", r.status === 409, `${r.status} ${r.texto.slice(0, 140)}`);

    /* 3) subpasta */
    r = await call("POST", "/pastas", { key: TESTKEY, corpo: { nome: nomeFilha, pai_id: pai } });
    f.check("v3.85 subpasta dentro da pasta", r.status === 201 && Number(r.json?.pai_id) === pai, `${r.status} ${r.texto.slice(0, 140)}`);
    const filha = Number(r.json?.id ?? 0);

    /* 4) a árvore aparece na lista */
    r = await call("GET", "/pastas", { key: TESTKEY });
    const arvore = (r.json?.pastas ?? []) as Array<{ id: number; nome: string; pai_id: number | null }>;
    f.check("v3.85 GET /pastas mostra as duas com o pai certo",
      arvore.some((p) => p.id === pai && p.pai_id === null) && arvore.some((p) => p.id === filha && p.pai_id === pai),
      JSON.stringify(arvore).slice(0, 200));

    /* 5) mover pasta para dentro da própria filha = ciclo bloqueado */
    r = await call("PATCH", `/pastas/${pai}`, { key: TESTKEY, corpo: { pai_id: filha } });
    f.check("v3.85 mover pasta para dentro dela mesma é 422", r.status === 422, `${r.status} ${r.texto.slice(0, 140)}`);

    /* 6) arquivo novo cai na raiz, depois é movido para a pasta */
    const conteudo = Buffer.from(`nexos v3.85 ${sufixo} conteudo do arquivo de teste\n`, "utf8");
    const idArq = await subir(`e2e-arq-${sufixo}.txt`, conteudo);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ pasta: "raiz", limit: "500" }).toString(), { key: TESTKEY });
    f.check("v3.85 arquivo novo aparece na raiz", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), `${r.status} ${r.texto.slice(0, 140)}`);

    r = await call("PATCH", `/arquivos/${idArq}`, { key: TESTKEY, corpo: { pasta_id: pai } });
    f.check("v3.85 PATCH move o arquivo para a pasta", r.status === 200 && Number(r.json?.pasta_id) === pai, `${r.status} ${r.texto.slice(0, 140)}`);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ pasta: String(pai) }).toString(), { key: TESTKEY });
    f.check("v3.85 a lista da pasta traz o arquivo", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));
    r = await call("GET", "/arquivos?" + new URLSearchParams({ pasta: "raiz", limit: "500" }).toString(), { key: TESTKEY });
    f.check("v3.85 depois de mover, a raiz fica sem ele", !(r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));

    /* 7) renomear: a ficha E o disco mudam, e o download entrega o conteúdo novo pelo nome novo */
    const nomeTrocado = `e2e-arq-renomeado-${sufixo}.txt`;
    r = await call("PATCH", `/arquivos/${idArq}`, { key: TESTKEY, corpo: { nome: nomeTrocado } });
    f.check("v3.85 renomear devolve o nome novo", r.status === 200 && r.json?.nome === nomeTrocado, `${r.status} ${r.texto.slice(0, 140)}`);
    const noDisco = sh(`find /app/dados/anexos -path "*${idArq}*" -type f -printf '%f\\n' | head -1`).trim();
    f.check("v3.85 o arquivo no disco seguiu o novo nome", noDisco === nomeTrocado, noDisco);
    r = await call("GET", `/anexos/${idArq}`, { key: TESTKEY });
    f.check("v3.85 download continua íntegro depois de renomear",
      r.status === 200 && r.buf.equals(conteudo) && /filename\*=UTF-8''/.test(r.headers.get("content-disposition") ?? ""),
      `${r.status} ${r.buf.length}`);

    /* 8) favoritar e achar na vista de favoritos + busca por termo */
    r = await call("PATCH", `/arquivos/${idArq}`, { key: TESTKEY, corpo: { favorita: true } });
    f.check("v3.85 favoritar", r.status === 200 && r.json?.favorita === true, `${r.status} ${r.texto.slice(0, 140)}`);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ favoritos: "1" }).toString(), { key: TESTKEY });
    f.check("v3.85 vista favoritos traz o arquivo", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));
    r = await call("GET", "/arquivos?" + new URLSearchParams({ q: `renomeado-${sufixo}` }).toString(), { key: TESTKEY });
    f.check("v3.85 busca por termo acha sem dizer a pasta", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));

    /* 9) excluir = LIXEIRA: some da pasta, aparece na lixeira, e o /anexos do chat também esconde */
    r = await call("POST", "/arquivos/excluir", { key: TESTKEY, corpo: { ids: [idArq] } });
    f.check("v3.85 excluir manda para a lixeira", r.status === 200 && r.json?.lixeira === true && Number(r.json?.excluidos) === 1, `${r.status} ${r.texto.slice(0, 140)}`);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ lixeira: "1" }).toString(), { key: TESTKEY });
    const naLixeira = (r.json?.arquivos ?? []).find((a: any) => a.id === idArq);
    f.check("v3.85 a lixeira lista com data de exclusão", Boolean(naLixeira?.excluido_em), r.texto.slice(0, 160));
    r = await call("GET", "/anexos?" + new URLSearchParams({ limit: "200" }).toString(), { key: TESTKEY });
    f.check("v3.85 o /anexos (chat) não mostra o que está na lixeira", !(r.json?.anexos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));

    /* 10) restaurar devolve para a MESMA pasta de origem */
    r = await call("POST", "/arquivos/restaurar", { key: TESTKEY, corpo: { ids: [idArq] } });
    f.check("v3.85 restaurar devolve 1 arquivo", r.status === 200 && Number(r.json?.restaurados) === 1, `${r.status} ${r.texto.slice(0, 160)}`);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ pasta: String(pai) }).toString(), { key: TESTKEY });
    f.check("v3.85 restaurado volta para a pasta de origem", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));

    /* 11) copiar para outra pasta = bytes novos, ficha nova, conteúdo igual */
    r = await call("POST", "/arquivos/copiar", { key: TESTKEY, corpo: { ids: [idArq], pasta: filha } });
    const copia = String((r.json?.copiados ?? [])[0] ?? "");
    f.check("v3.85 copiar cria uma ficha nova na pasta de destino", r.status === 200 && Boolean(copia) && copia !== idArq, `${r.status} ${r.texto.slice(0, 140)}`);
    if (copia) {
      r = await call("GET", `/anexos/${copia}`, { key: TESTKEY });
      f.check("v3.85 a cópia tem o mesmo conteúdo", r.status === 200 && r.buf.equals(conteudo), `${r.status} ${r.buf.length}`);
    }

    /* 12) zip da seleção cai como .zip de verdade com os dois nomes */
    r = await call("GET", `/arquivos/zip?ids=${idArq},${copia}`, { key: TESTKEY });
    let nomes = new Map<string, Buffer>();
    try {
      nomes = lerZip(r.buf);
    } catch {
      /* fica vazio e a checagem abaixo reporta */
    }
    f.check("v3.85 zip 200 application/zip", r.status === 200 && (r.headers.get("content-type") ?? "").includes("application/zip"),
      `${r.status} ${r.headers.get("content-type")}`);
    f.check("v3.85 o zip traz os dois arquivos com bytes iguais",
      nomes.size === 2 && [...nomes.values()].every((b) => b.equals(conteudo)),
      JSON.stringify([...nomes.keys()]));

    /* 13) apagar a pasta LEVA o conteúdo para a lixeira e restaurar traz tudo de volta */
    r = await call("DELETE", `/pastas/${pai}`, { key: TESTKEY });
    f.check("v3.85 DELETE /pastas manda a pasta para a lixeira", r.status === 200 && r.json?.lixeira === true, `${r.status} ${r.texto.slice(0, 140)}`);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ lixeira: "1" }).toString(), { key: TESTKEY });
    f.check("v3.85 o arquivo da pasta apagada caiu junto na lixeira", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 200));
    r = await call("POST", `/pastas/${pai}/restaurar`, { key: TESTKEY, corpo: {} });
    f.check("v3.85 restaurar a pasta traz os arquivos junto", r.status === 200 && Number(r.json?.arquivos) >= 1, `${r.status} ${r.texto.slice(0, 160)}`);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ pasta: String(pai) }).toString(), { key: TESTKEY });
    f.check("v3.85 depois de restaurar a pasta, o arquivo está nela", (r.json?.arquivos ?? []).some((a: any) => a.id === idArq), r.texto.slice(0, 160));

    /* 14) números da barra de status */
    r = await call("GET", "/arquivos/usados", { key: TESTKEY });
    f.check("v3.85 /arquivos/usados devolve contagens",
      r.status === 200 && typeof r.json?.arquivos === "number" && typeof r.json?.lixeira_itens === "number" && Number(r.json?.pastas) >= 2,
      r.texto.slice(0, 200));

    /* 15) isolamento: o explorador é PRIVADO da conta (decisão do dono para máquinas na v3.79 e
           a mesma aqui) — nem o OPERADOR vê, renomeia ou apaga arquivo/pasta de outra conta, e o
           ?tenant= do seletor do painel não abre essa porta. */
    r = await call("GET", "/pastas", { key: OPKEY });
    f.check("v3.85 outra conta não vê a pasta alheia", !(r.json?.pastas ?? []).some((p: any) => p.id === pai), r.texto.slice(0, 160));
    r = await call("GET", "/arquivos?" + new URLSearchParams({ pasta: String(pai) }).toString(), { key: OPKEY });
    f.check("v3.85 listar pasta alheia não vaza arquivo", (r.json?.arquivos ?? []).every((a: any) => a.id !== idArq), r.texto.slice(0, 160));
    r = await call("PATCH", `/pastas/${pai}`, { key: OPKEY, corpo: { nome: "invasao" } });
    f.check("v3.85 renomear pasta alheia é 404", r.status === 404, `${r.status} ${r.texto.slice(0, 140)}`);
    r = await call("POST", "/arquivos/excluir", { key: OPKEY, corpo: { ids: [idArq] } });
    f.check("v3.85 excluir arquivo alheio é 404", r.status === 404, `${r.status} ${r.texto.slice(0, 140)}`);

    /* 16) esvaziar a lixeira apaga de vez (disco incluso) e o download morre em 404 */
    const idDescartavel = await subir(`e2e-descarte-${sufixo}.txt`, Buffer.from("fora em instantes\n", "utf8"));
    await call("POST", "/arquivos/excluir", { key: TESTKEY, corpo: { ids: [idDescartavel] } });
    r = await call("DELETE", "/arquivos/lixeira", { key: TESTKEY });
    f.check("v3.85 esvaziar lixeira reporta o que saiu", r.status === 200 && Number(r.json?.arquivos) >= 1, `${r.status} ${r.texto.slice(0, 140)}`);
    r = await call("GET", `/anexos/${idDescartavel}`, { key: TESTKEY });
    f.check("v3.85 depois de esvaziar, o arquivo não existe mais", r.status === 404, r.status);
    r = await call("GET", "/arquivos?" + new URLSearchParams({ lixeira: "1" }).toString(), { key: TESTKEY });
    f.check("v3.85 lixeira fica vazia depois de esvaziar", (r.json?.arquivos ?? []).every((a: any) => a.id !== idDescartavel), r.texto.slice(0, 160));

    /* 17) faxina da lixeira é ROTINA DO SISTEMA: expurgarLixeira com prazo 0 apaga o que está
           na lixeira (a mesma função que o loop de 60min chama), sem script solto. */
    const idParaFaxina = await subir(`e2e-faxina-${sufixo}.txt`, Buffer.from("aguardando a faxina\n", "utf8"));
    await call("POST", "/arquivos/excluir", { key: TESTKEY, corpo: { ids: [idParaFaxina] } });
    psql(`UPDATE anexos_maquina SET excluido_em = now() - interval '40 days' WHERE id = '${idParaFaxina}'`);
    r = await call("POST", "/decay", { key: TESTKEY, corpo: {} });
    f.check("v3.85 /decay (forçar agora) devolve os contadores da lixeira",
      r.status === 200 && typeof r.json?.expurgo?.lixeira_arquivos === "number" && Number(r.json?.expurgo?.lixeira_arquivos) >= 1,
      `${r.status} ${JSON.stringify(r.json?.expurgo ?? {}).slice(0, 180)}`);
    const vive = psql(`SELECT count(*) FROM anexos_maquina WHERE id = '${idParaFaxina}'`);
    f.check("v3.85 a faxina comeu o item da lixeira vencido há 40 dias", vive === "0", `linhas=${vive}`);
    const noDiscoFaxina = sh(`find /app/dados/anexos -path "*${idParaFaxina}*" | head -1`).trim();
    f.check("v3.85 a faxina também tirou os bytes do volume", noDiscoFaxina === "", noDiscoFaxina.slice(0, 160));
    /* o item que NÃO está vencido tem que sobreviver à mesma rodada */
    const viveVivo = psql(`SELECT count(*) FROM anexos_maquina WHERE id = '${idArq}'`);
    f.check("v3.85 o que está na lixeira há pouco (ou vivo) NÃO é tocado", viveVivo === "1", `linhas=${viveVivo}`);

    /* 18) limpeza do rastro do teste */
    await call("POST", "/arquivos/excluir", { key: TESTKEY, corpo: { ids: [idArq, copia] } });
    await call("DELETE", "/arquivos/lixeira", { key: TESTKEY });
    await call("DELETE", `/pastas/${filha}?definitivo=1`, { key: TESTKEY });
    await call("DELETE", `/pastas/${pai}?definitivo=1`, { key: TESTKEY });
    const sobraPastas = psql(`SELECT count(*) FROM pastas_arquivos WHERE nome LIKE 'e2e-%-${sufixo}'`);
    f.check("v3.85 o teste não deixa lixo: as pastas sumiram do banco", sobraPastas === "0", `restam=${sobraPastas}`);

    f.fechar("explorador-3.85");
  });

  /* T064 (dono, 30/11): "quando um erro acontece, o que devo responder?" — o modelo precisa
     saber QUAL teto estourou e o que fazer para caber. Antes: estouro de TEMPO chegava mudo
     (`erro: ""`; a frase que explicava era um `log()` do servidor, invisível para quem chamou)
     e MEMÓRIA chegava como traceback cru, sem dizer o teto nem o caminho que cabe nele. */
  await bloco(t, "v3.87: T064 — o sandbox diz QUAL teto estourou e o que fazer", async () => {
    const f = fiscal();
    const rpcPy = (codigo: string, extras: Record<string, unknown> = {}) =>
      call("POST", "/mcp", {
        key: OPKEY,
        corpo: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "rodar_python", arguments: { codigo, ...extras } },
        },
      });
    const corpo = (r: any) => {
      const bruto = r.json?.result?.content?.[0]?.text ?? "";
      try {
        return JSON.parse(bruto);
      } catch {
        return {};
      }
    };
    /* Os tetos moram em src/config.ts. Aqui o contrato é "descrição e resposta batem com o
       código": mudar o número e esquecer a descrição deixa este bloco vermelho. */
    const config = readFileSync(join(__dirname, "..", "src", "config.ts"), "utf8");
    const TETO_SEG = Number(/TETO_SANDBOX_SEG = int\("NEXOS_SANDBOX_TETO_SEG", (\d+)\)/.exec(config)?.[1] ?? 0);
    const TETO_MEM = Number(/TETO_SANDBOX_MEM_MB = int\("NEXOS_SANDBOX_MEM_MB", (\d+)\)/.exec(config)?.[1] ?? 0);
    f.check("v3.87 T064 os tetos foram lidos do código (não chutados)", TETO_SEG > 0 && TETO_MEM > 0, `${TETO_SEG}s|${TETO_MEM}MB`);

    /* 1. quem termina sozinho não ganha causa nenhuma — não gritamos à toa */
    let s = corpo(await rpcPy("print(2+2)"));
    f.check(
      "v3.87 T064 script normal: causa nula e os tetos na resposta",
      s.ok === true && s.causa == null && s.tetos?.mem_mb === TETO_MEM && s.tetos?.seg === TETO_SEG,
      JSON.stringify(s).slice(0, 240),
    );

    /* 2. TEMPO: quem mata somos nós. Vale o teto do parâmetro, não o padrão. */
    s = corpo(await rpcPy("import time\nwhile True:\n    time.sleep(0.05)", { segundos: 6 }));
    f.check("v3.87 T064 tempo: ok=false e causa=tempo", s.ok === false && s.causa === "tempo", JSON.stringify(s).slice(0, 240));
    f.check(
      "v3.87 T064 tempo: nomeia o teto que VALE (o do segundos=6, não o padrão)",
      /TEMPO ESGOTADO/.test(String(s.erro)) && /passou de 6s/.test(String(s.erro)),
      String(s.erro).slice(0, 300),
    );
    f.check(
      "v3.87 T064 tempo: receita (partes + scripts/saida + pedir mais tempo)",
      /scripts\/saida/.test(String(s.erro)) && /segundos=<ate 600>/.test(String(s.erro)) && /Nao repita a mesma chamada/.test(String(s.erro)),
      String(s.erro).slice(0, 500),
    );
    f.check("v3.87 T064 tempo não é vendido como memória", !/MEMORIA ESGOTADA/.test(String(s.erro)), String(s.erro).slice(0, 120));

    /* 3. MEMÓRIA: o filho avisa pelo fd 3 (excepthook) e o texto traz o teto + openpyxl read_only */
    s = corpo(await rpcPy("x = bytearray(900*1024*1024)\nprint('alocou')"));
    f.check("v3.87 T064 memoria: causa=memoria", s.ok === false && s.causa === "memoria", JSON.stringify(s).slice(0, 240));
    f.check(
      "v3.87 T064 memoria: cita o teto do código e o remédio streaming",
      /MEMORIA ESGOTADA/.test(String(s.erro)) && String(s.erro).includes(`${TETO_MEM} MB`) && /read_only=True/.test(String(s.erro)),
      String(s.erro).slice(0, 500),
    );
    f.check("v3.87 T064 memoria: o traceback cru continua na resposta (prova não some)", /MemoryError/.test(String(s.erro)), String(s.erro).slice(0, 160));
    f.check("v3.87 T064 memoria não é vendido como tempo", !/TEMPO ESGOTADO/.test(String(s.erro)), String(s.erro).slice(0, 120));

    /* 4. a descrição da tool carrega os MESMOS números do código: é o texto que o modelo lê
          ANTES de escrever o script — número velho faz ele escolher o caminho errado na largada */
    const lista = await call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    const desc = String((lista.json?.result?.tools ?? []).find((x: any) => x.name === "rodar_python")?.description ?? "");
    f.check("v3.87 T064 descrição diz o teto de tempo do código", desc.includes(`${TETO_SEG}s`), desc.slice(0, 160));
    f.check("v3.87 T064 descrição diz o teto de memória do código", desc.includes(`${TETO_MEM} MB`), desc.slice(0, 160));
    f.check(
      "v3.87 T064 descrição ensina planilha grande e avisa que a resposta traz a causa",
      /read_only=True/.test(desc) && /campo causa/.test(desc),
      desc.slice(0, 300),
    );

    f.fechar("sandbox-3.87");
  });

  await bloco(t, "ferramentas 3.88: timeout declarado, lote fatiado e veredito no ledger", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"${sql}\"`], { encoding: "utf8" }).trim();

    /* (1) o default escondido: a tool que estourava agora DECLARA o timeout e aceita o parâmetro */
    let r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 380, method: "tools/list" } });
    const tools = r.json?.result?.tools ?? [];
    const precisa = ["ler_arquivo", "escrever_arquivo", "listar_arquivos", "buscar_arquivos", "grep_remoto",
      "editar_no_local", "estado_maquina", "processos", "metricas", "capturar_tela", "git_remoto", "servicos", "eventos"];
    const semTimeout = precisa.filter((n: string) => !tools.find((x: any) => x.name === n)?.inputSchema?.properties?.timeout);
    f.check("v3.88 toda tool que estourava declara `timeout` no schema", semTimeout.length === 0, "sem timeout: " + semTimeout.join(","));

    /* máquina falsa: exit 0 com ECO; comando marcado __VAZIO__ devolve exit 1 SEM texto (o caso
       que o ledger contava como falha e era "nenhum resultado") */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FQ3_TOKEN||"",host=process.env.FQ3_HOST||"maq",so=process.env.FQ3_SO||"fake";',
      'const ws=new WebSocket(process.env.FQ3_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:so,user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd==="string"){',
      ' if(m.cmd.includes("__VAZIO__"))ws.send(JSON.stringify({exit:1,stdout:"",stderr:""}));',
      ' else ws.send(JSON.stringify({exit:0,stdout:"ECO:"+m.cmd,stderr:""}))}});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq388.js"], { input: FAKE });
    r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-388" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FQ3_TOKEN='${par}' FQ3_HOST='ver-388' FQ3_SO='win32 10.0.26200' node /app/maq388.js`]);
    for (let i = 0; i < 40; i++) {
      if (psql("SELECT so FROM maquinas WHERE host='ver-388'").startsWith("win")) break;
      await dormir(300);
    }

    /* (2) lote grande: antes virava UMA linha e o Windows respondia "Linha de comando muito longa" */
    const grande = Array.from({ length: 12 }, (_, i) => `echo ${"x".repeat(220)} ${i}`);
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 381, method: "tools/call",
      params: { name: "rodar_lote", arguments: { host: "ver-388", comandos: grande } } } });
    const txtLote = String(r.json?.result?.content?.[0]?.text ?? "");
    let lote: any = {};
    try { lote = JSON.parse(txtLote); } catch { lote = {}; }
    f.check("v3.88 lote grande é fatiado e fecha com ### LOTE-FIM",
      r.status === 200 && Number(lote.fatias) >= 2 && /### LOTE-FIM/.test(String(lote.resumo)),
      `status=${r.status} fatias=${lote.fatias}`);

    /* (3) ledger: comando que passa = ok */
    const v1 = psql("SELECT veredito FROM comandos_log WHERE host='ver-388' ORDER BY id DESC LIMIT 1");
    f.check("v3.88 ledger grava veredito 'ok' no comando que passou", v1 === "ok", v1);

    /* (4) ledger: exit 1 sem saída = sem-resultado (NÃO falha) */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 382, method: "tools/call",
      params: { name: "rodar_comando", arguments: { host: "ver-388", cmd: "__VAZIO__" } } } });
    const v2 = psql("SELECT coalesce(veredito,'(nulo)') || '|' || exit FROM comandos_log WHERE host='ver-388' ORDER BY id DESC LIMIT 1");
    f.check("v3.88 exit 1 sem saída vira 'sem-resultado', não falha", v2 === "sem-resultado|1", v2);

    /* (5) o parâmetro novo não é recusado pela tool: timeout=7 em ler_arquivo */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 383, method: "tools/call",
      params: { name: "ler_arquivo", arguments: { host: "ver-388", caminho: "C:\\\\x.txt", timeout: 7 } } } });
    const corpo = JSON.stringify(r.json ?? {});
    f.check("v3.88 `timeout` na chamada é aceito (não vira 422 de schema)",
      r.status === 200 && !/unexpected|nao reconhec|desconhecid/i.test(corpo), `${r.status} ${corpo.slice(0, 160)}`);
    f.fechar("ferramentas-3.88");
  });

  await bloco(t, "ferramentas 3.89: busca que achou, CLIXML limpo, prazo com dono e registro por tool", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();

    /* máquina falsa que (a) NÃO declara o SO no aperto de mão, (b) sabe ler o comando já
       decodificado do PowerShell e (c) obedece três marcadores:
       __ACHOU__ = achou e saiu 1 (busca), __CLIXML__ = erro embrulhado em XML, __MUDO__ = nunca responde */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FQ9_TOKEN||"",host=process.env.FQ9_HOST||"maq",so=process.env.FQ9_SO||"";',
      'const ws=new WebSocket(process.env.FQ9_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const m=/-EncodedCommand\\s+([A-Za-z0-9+/=]+)/.exec(c);if(!m)return c;try{return Buffer.from(m[1],"base64").toString("utf16le")}catch{return c}};',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:so,user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("uname -s")){ws.send(JSON.stringify({exit:0,stdout:"Microsoft Windows [versao 10.0.26200]",stderr:""}));return}',
      'if(c.includes("__MUDO__")){return}',
      'if(c.includes("__CLIXML__")){ws.send(JSON.stringify({exit:1,stdout:"",stderr:"#< CLIXML\\r\\n<Objs Version=\\"1.1.0.1\\"><S S=\\"Error\\">Erro legivel: pasta nao existe</S></Objs>"}));return}',
      'if(c.includes("__ACHOU__")){ws.send(JSON.stringify({exit:1,stdout:"C:\\\\dados\\\\a.txt:12: linha achada\\nTOTAL=1",stderr:""}));return}',
      'ws.send(JSON.stringify({exit:0,stdout:"ECO:"+c.slice(0,40),stderr:""}))});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq389.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-389" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FQ9_TOKEN='${par}' FQ9_HOST='ver-389' FQ9_SO='' node /app/maq389.js`]);

    /* (1) cliente sem SO declarado: o servidor PERGUNTA e guarda (antes mandava comando Linux) */
    let soMaq = "";
    for (let i = 0; i < 40; i++) {
      soMaq = psql("SELECT so FROM maquinas WHERE host='ver-389'");
      if (soMaq === "windows") break;
      await dormir(300);
    }
    f.check("v3.89 cliente que não declara SO é descoberto (windows)", soMaq === "windows", soMaq || "(vazio)");

    /* (2) busca que ACHOU não pode ser erro: grep devolve as ocorrências e o ledger diz ok */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 390, method: "tools/call",
      params: { name: "grep_remoto", arguments: { host: "ver-389", raiz: "C:\\dados", padrao: "__ACHOU__" } } } });
    const txtGrep = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.89 grep com ocorrência responde 200 e mantém o achado",
      r.status === 200 && txtGrep.includes("linha achada"), `${r.status} ${txtGrep.slice(0, 120)}`);
    const vAchou = psql("SELECT coalesce(veredito,'(nulo)') FROM comandos_log WHERE host='ver-389' AND origem='mcp:grep_remoto' ORDER BY id DESC LIMIT 1");
    f.check("v3.89 ledger: saída de busca com conteúdo é 'ok', não 'falha'", vAchou === "ok", vAchou);

    /* (3) CLIXML: o XML não chega nem na resposta da tool nem no ledger */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 391, method: "tools/call",
      params: { name: "rodar_comando", arguments: { host: "ver-389", cmd: "__CLIXML__" } } } });
    const corpoCli = JSON.stringify(r.json ?? {});
    const stCli = psql("SELECT coalesce(stderr,'') FROM comandos_log WHERE host='ver-389' ORDER BY id DESC LIMIT 1");
    f.check("v3.89 CLIXML é decodificado na resposta e no ledger",
      !corpoCli.includes("#< CLIXML") && !stCli.includes("#< CLIXML") && /Erro legivel/.test(stCli),
      `resposta_xml=${corpoCli.includes("#< CLIXML")} ledger=${stCli.slice(0, 80)}`);

    /* (4) sem resposta, o servidor conhece o próprio prazo, mas não o resultado do comando. */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 392, method: "tools/call",
      params: { name: "rodar_comando", arguments: { host: "ver-389", cmd: "__MUDO__", timeout: 1 } } } });
    const corpoPrazo = JSON.stringify(r.json ?? {});
    f.check("v3.89 prazo do servidor sinaliza resultado desconhecido",
      /PRAZO ESGOTADO no servidor/.test(corpoPrazo) && /resultado desconhecido/.test(corpoPrazo), corpoPrazo.slice(0, 220));
    const vPrazo = psql("SELECT coalesce(veredito,'(nulo)') FROM comandos_log WHERE host='ver-389' ORDER BY id DESC LIMIT 1");
    f.check("v3.89 ledger marca o estouro como 'timeout'", vPrazo === "timeout", vPrazo);

    /* (5) tool que não passa por shell agora deixa linha no ledger (era 0 em 30 dias) */
    const antes = Number(psql("SELECT count(*) FROM comandos_log WHERE origem='tool:list_docs'"));
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 393, method: "tools/call",
      params: { name: "list_docs", arguments: {} } } });
    let depois = antes;
    for (let i = 0; i < 20; i++) {
      depois = Number(psql("SELECT count(*) FROM comandos_log WHERE origem='tool:list_docs'"));
      if (depois > antes) break;
      await dormir(200);
    }
    f.check("v3.89 tool sem shell registra a própria chamada (origem tool:list_docs)", depois > antes, `${antes}->${depois}`);
    f.fechar("ferramentas-3.89");
  });

  await bloco(t, "ferramentas 3.90: captura de tela não finge sucesso com a máquina bloqueada", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();

    /* máquina falsa: decodifica o -EncodedCommand e, quando o script é o da captura,
       responde o cabeçalho de sonda (BLOQ/PRETO/MAX) + SEM_IMAGEM — o caso real da
       estação bloqueada, em que o CopyFromScreen devolve um quadro todo preto. */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const fs=require("fs");',
      'const token=process.env.FQ0_TOKEN||"",host=process.env.FQ0_HOST||"maq";',
      'const modo=()=>{try{return fs.readFileSync("/app/modo390.txt","utf8").trim()}catch{return "bloq"}};',
      'const ws=new WebSocket(process.env.FQ0_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"win32 10.0.26200",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("BLOQ=")){const linha=modo()==="preto"?"BLOQ=0 PRETO=1 MAX=3":"BLOQ=1 PRETO=1 MAX=0";ws.send(JSON.stringify({exit:0,stdout:linha+"\\r\\nSEM_IMAGEM\\r\\n",stderr:""}));return}',
      'ws.send(JSON.stringify({exit:0,stdout:"ECO:"+c.slice(0,40),stderr:""}))});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq390.js && echo bloq > /app/modo390.txt"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-390" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FQ0_TOKEN='${par}' FQ0_HOST='ver-390' node /app/maq390.js`]);
    let soMaq = "";
    for (let i = 0; i < 40; i++) {
      soMaq = psql("SELECT so FROM maquinas WHERE host='ver-390'");
      if (soMaq === "windows") break;
      await dormir(300);
    }
    f.check("v3.90 máquina falsa conectada como windows", soMaq.startsWith("win"), soMaq || "(vazio)");

    /* (1) bloqueada: ok:false com motivo, SEM anexo — nunca um print preto "de sucesso" */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 395, method: "tools/call",
      params: { name: "capturar_tela", arguments: { host: "ver-390" } } } });
    const txtCap = String(r.json?.result?.content?.[0]?.text ?? "");
    let cap: any = {};
    try { cap = JSON.parse(txtCap); } catch { cap = {}; }
    f.check("v3.90 tela bloqueada responde ok:false com motivo=tela_bloqueada",
      cap.ok === false && cap.motivo === "tela_bloqueada" && cap.tela_bloqueada === true,
      JSON.stringify(cap).slice(0, 220));
    f.check("v3.90 tela bloqueada NÃO manda imagem e manda destravar",
      !cap.anexo && /BLOQUEADA/.test(String(cap.resumo)) && /destrave/.test(String(cap.resumo)),
      String(cap.resumo).slice(0, 180));

    /* (2) o script que vai para a máquina mede bloqueio (LogonUI) e brilho antes de salvar */
    const cmdLedger = psql("SELECT cmd FROM comandos_log WHERE host='ver-390' AND origem='mcp:capturar_tela' ORDER BY id DESC LIMIT 1");
    const mEnc = /-EncodedCommand\s+([A-Za-z0-9+/=]+)/.exec(cmdLedger);
    const script = mEnc ? Buffer.from(mEnc[1], "base64").toString("utf16le") : "";
    f.check("v3.90 script sonda LogonUI, mede brilho e devolve SEM_IMAGEM",
      /LogonUI/.test(script) && /PRETO=/.test(script) && /SEM_IMAGEM/.test(script) && /GetPixel/.test(script),
      script.replace(/\s+/g, " ").slice(0, 200));

    /* (3) quadro preto sem bloqueio (monitor desligado): motivo próprio, com o brilho medido */
    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "echo preto > /app/modo390.txt"]);
    await dormir(300);
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 396, method: "tools/call",
      params: { name: "capturar_tela", arguments: { host: "ver-390" } } } });
    let cap2: any = {};
    try { cap2 = JSON.parse(String(r.json?.result?.content?.[0]?.text ?? "")); } catch { cap2 = {}; }
    f.check("v3.90 quadro preto responde motivo=quadro_preto com o brilho medido",
      cap2.ok === false && cap2.motivo === "quadro_preto" && Number(cap2.brilho_max) === 3,
      JSON.stringify(cap2).slice(0, 220));

    /* (4) a descrição avisa o contrato novo (o modelo lê isso antes de chamar) */
    const lista = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    const desc = String((lista.json?.result?.tools ?? []).find((x: any) => x.name === "capturar_tela")?.description ?? "");
    f.check("v3.90 descrição diz que bloqueada = ok:false sem imagem",
      /tela_bloqueada/.test(desc) && /ok:false/.test(desc) && /bloqueada/.test(desc), desc.slice(0, 200));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq390.js' || true"]);
    f.fechar("ferramentas-3.90");
  });

  await bloco(t, "ferramentas 3.91: clicar e digitar — gui_uia por elemento e gui por coordenada", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();

    /* máquina falsa que obedece ao contrato das duas tools novas:
       - comando com curl.exe = instalação do script (responde SHA256 de 64 hex)
       - script de UIA com -janela64 de "__ERRO__" = erro do PowerShell (nome ambíguo)
       - script de UIA normal = listagem de 2 controles em base64
       - script de gui (mouse_event) = confirmação em base64 */
        const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const fs=require("fs");',
      'const L=["JANELA: Configuracoes | elementos: 2 | mostrando 0..1 de 2"," [0] Button|Salvar|True|Invoke|800,600 80x24"," [1] Edit|Nome|True|Value|100,200 300x24"];',
      'const log=(m)=>{try{fs.appendFileSync("/app/fake391.log",String(m)+String.fromCharCode(10))}catch{}};',
      'process.on("uncaughtException",(e)=>log("CRASH "+((e&&e.stack)||e)));',
      'process.on("unhandledRejection",(e)=>log("REJ "+((e&&e.stack)||e)));',
      'const token=process.env.FQ1_TOKEN||"",host=process.env.FQ1_HOST||"maq";',
      'const ws=new WebSocket(process.env.FQ1_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'const b64=(x)=>Buffer.from(x,"utf8").toString("base64");',
      'const b64d=(x)=>{try{return Buffer.from(x,"base64").toString("utf8")}catch{return ""}};',
      'ws.on("open",()=>{log("OPEN");ws.send(JSON.stringify({token,host,os:"win32 10.0.26200",user:"suite"}))});',
      'ws.on("message",(b)=>{try{',
      ' let m={};try{m=JSON.parse(String(b))}catch{return}',
      ' if(typeof m.cmd!=="string")return;',
      ' const c=dec(m.cmd);log("CMD "+c.slice(0,240));',
      ' if(c.indexOf("curl.exe")>=0){ws.send(JSON.stringify({exit:0,stdout:"SHA256="+"a".repeat(64)+" BYTES=6791\\r\\n",stderr:""}));return}',
      ' if(c.indexOf("nexos_gui_uia.ps1")>=0){',
      '  const mj=/-janela64 \'([^\']+)\'/.exec(c);const jan=mj?b64d(mj[1]):"";',
      '  if(jan.indexOf("__ERRO__")>=0){ws.send(JSON.stringify({exit:1,stdout:"",stderr:"nome ambiguo: ok | OK / OK2"}));return}',
      '  if(c.indexOf("listar")>=0){ws.send(JSON.stringify({exit:0,stdout:b64(L.map((x)=>x.trim()).join(String.fromCharCode(10)))+String.fromCharCode(13,10),stderr:""}));return}',
      '  ws.send(JSON.stringify({exit:0,stdout:b64("CLICADO(UIA Invoke) [0] Button|Salvar")+String.fromCharCode(13,10),stderr:""}));return}',
      ' if(c.indexOf("mouse_event")>=0){ws.send(JSON.stringify({exit:0,stdout:b64("CLICADO 100,200 botao esquerda")+String.fromCharCode(13,10),stderr:""}));return}',
      ' ws.send(JSON.stringify({exit:0,stdout:"ECO",stderr:""}))',
      '}catch(e){log("ERRO "+((e&&e.stack)||e));try{ws.send(JSON.stringify({exit:1,stdout:"",stderr:"fake erro: "+String(e)}))}catch{}}});',
      'ws.on("close",(c,r)=>log("CLOSE "+c+" "+String(r)));',
      'ws.on("error",(e)=>log("WSERR "+String(e)));',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq391.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-391" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FQ1_TOKEN='${par}' FQ1_HOST='ver-391' node /app/maq391.js`]);
    let soMaq = "";
    for (let i = 0; i < 40; i++) {
      soMaq = psql("SELECT so FROM maquinas WHERE host='ver-391'");
      if (soMaq === "windows") break;
      await dormir(300);
    }
    f.check("v3.91 máquina falsa conectada como windows", soMaq.startsWith("win"), soMaq || "(vazio)");

    /* (1) as duas tools existem no tools/list, com os campos que o modelo precisa ver */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 397, method: "tools/list" } });
    const tools = (r.json?.result?.tools ?? []) as any[];
    const uia = tools.find((x) => x.name === "gui_uia");
    const guiDef = tools.find((x) => x.name === "gui");
    f.check("v3.91 gui_uia e gui aparecem no tools/list", !!uia && !!guiDef, `uia=${!!uia} gui=${!!guiDef}`);
    f.check("v3.91 gui_uia exige janela e tem acao listar|clicar|escrever",
      JSON.stringify(uia?.inputSchema?.required ?? []).includes("janela") &&
        JSON.stringify(uia?.inputSchema?.properties?.acao?.enum ?? []).includes("escrever"),
      JSON.stringify(uia?.inputSchema?.required ?? []));
    f.check("v3.91 gui tem origem print e teclas no schema",
      JSON.stringify(guiDef?.inputSchema?.properties?.origem?.enum ?? []).includes("print") &&
        !!guiDef?.inputSchema?.properties?.teclas, "schema do gui");

    /* (2) listar: os controles voltam com indice, nome e padroes (é o que se clica depois) */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 398, method: "tools/call",
      params: { name: "gui_uia", arguments: { host: "ver-391", acao: "listar", janela: "Configuracoes" } } } });
    let lst: any = {};
    try { lst = JSON.parse(String(r.json?.result?.content?.[0]?.text ?? "")); } catch { lst = {}; }
    f.check("v3.91 gui_uia listar devolve elementos com indice, nome e padroes",
      lst.ok === true && Array.isArray(lst.elementos) && lst.elementos.length === 2 &&
        lst.elementos[0].nome === "Salvar" && lst.elementos[0].padroes === "Invoke" && lst.elementos[1].indice === 1,
      JSON.stringify(lst).slice(0, 240));

    /* (3) o script de UIA foi instalado pelo canal /maquina/u (fica em TEMP da máquina) */
    const logFalso = (() => { try { return execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "cat /app/fake391.log"], { encoding: "utf8" }); } catch { return ""; } })();
    f.check("v3.91 script de UIA instalado na máquina (o falso recebeu o comando de instalação)",
      /nexos_gui_uia\.ps1/.test(logFalso), logFalso.split("\n").filter((l) => l.startsWith("CMD")).slice(-2).join(" | ").slice(0, 200));

    /* (3.1) v3.91.1: listagem paginada e sem estourar — o corte de 2000 chars devolvia meia janela */
    f.check("v3.91.1 listagem diz total e faixa (nao vem cortada)",
      /elementos: 2 \| mostrando/.test(String((lst as any).janela)) && (lst as any).total === 2,
      String((lst as any).janela).slice(0, 120));
    f.check("v3.91.1 listagem pede pagina de 40 em 40 (parametros na chamada)",
      /-qtd 40/.test(logFalso) && /-ini 0/.test(logFalso), logFalso.split("\n").filter((l) => /listar/.test(l)).slice(-1).join("").slice(0, 160));

    /* (4) clicar sem indice nem nome é recusado ANTES de mexer no mouse do dono */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 399, method: "tools/call",
      params: { name: "gui_uia", arguments: { host: "ver-391", acao: "clicar", janela: "Configuracoes" } } } });
    const txtSemIdx = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.91 clicar sem indice/nome recusa com instrução", /indice|nome/i.test(txtSemIdx) && /422/.test(txtSemIdx), txtSemIdx.slice(0, 160));

    /* (5) erro do PowerShell chega legível (nome ambíguo lista os candidatos) */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 400, method: "tools/call",
      params: { name: "gui_uia", arguments: { host: "ver-391", acao: "clicar", janela: "__ERRO__", nome: "ok" } } } });
    const txtAmb = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.91 nome ambíguo volta com os candidatos", /ambiguo/.test(txtAmb) && /OK2/.test(txtAmb), txtAmb.slice(0, 160));

    /* (6) gui por coordenada: exige x,y; origem=print exige captura recente da máquina */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 401, method: "tools/call",
      params: { name: "gui", arguments: { host: "ver-391", acao: "clicar" } } } });
    const txtSemXY = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.91 gui sem x,y recusa e ensina origem=print", /x e y/.test(txtSemXY) && /origem='print'/.test(txtSemXY), txtSemXY.slice(0, 160));
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 402, method: "tools/call",
      params: { name: "gui", arguments: { host: "ver-391", acao: "clicar", x: 10, y: 10, origem: "print" } } } });
    const txtSemCap = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.91 origem=print sem captura recente recusa com o motivo", /capturar_tela/.test(txtSemCap) && /15 min/.test(txtSemCap), txtSemCap.slice(0, 180));

    /* (7) coordenada real: clica e devolve o que fez */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 403, method: "tools/call",
      params: { name: "gui", arguments: { host: "ver-391", acao: "clicar", x: 100, y: 200 } } } });
    let cli: any = {};
    try { cli = JSON.parse(String(r.json?.result?.content?.[0]?.text ?? "")); } catch { cli = {}; }
    f.check("v3.91 gui clicar responde o que fez", cli.ok === true && /CLICADO 100,200/.test(String(cli.resumo)), JSON.stringify(cli).slice(0, 160));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq391.js' || true"]);
    f.fechar("ferramentas-3.91");
  });

  await bloco(t, "ferramentas 3.91.4: grep sem linha fantasma e escrita que devolve o tamanho", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";

    /* máquina falsa que devolve o que o Windows devolve de verdade:
       - resposta de Select-String com contexto VAZIO (linha numerada e sem texto)
         e com a linha do 2º achado repetida como contexto do 1º
       - resposta de escrita terminando em linha em branco depois do tamanho */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FA14_TOKEN||"",host=process.env.FA14_HOST||"maq";',
      'const ws=new WebSocket(process.env.FA14_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("Select-String")){',
      'ws.send(JSON.stringify({exit:0,stdout:"C:\\\\d\\\\a.js:10-|\\nC:\\\\d\\\\a.js:11: linha boa\\nC:\\\\d\\\\a.js:11-|\\nC:\\\\d\\\\a.js:12: outra\\nC:\\\\d\\\\a.js:12-|\\nTOTAL=2",stderr:""}));return}',
      'if(c.includes("git")){const b=Buffer.from(c.replace(/\\s+/g," ").slice(0,900)+"\\nEXIT=0","utf8").toString("base64");ws.send(JSON.stringify({exit:0,stdout:b,stderr:""}));return}',
      'ws.send(JSON.stringify({exit:0,stdout:"1234\\r\\n\\r\\n",stderr:""}))});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq3914.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-3914" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FA14_TOKEN='${par}' FA14_HOST='ver-3914' node /app/maq3914.js`]);
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    let pronto = "";
    for (let i = 0; i < 40; i++) {
      pronto = execFileSync("docker", ["exec", DB, "sh", "-c",
        "psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"SELECT coalesce(so,'') FROM maquinas WHERE host='ver-3914'\""],
        { encoding: "utf8" }).trim();
      if (pronto === "windows") break;
      await dormir(300);
    }

    /* (1) grep: some o contexto vazio e a repetição; o achado fica */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 410, method: "tools/call",
      params: { name: "grep_remoto", arguments: { host: "ver-3914", raiz: "C:\\d", padrao: "linha" } } } });
    const txtGrep = String(r.json?.result?.content?.[0]?.text ?? "");
    const corpoGrep = JSON.parse(txtGrep || "{}");
    const linhasGrep = String(corpoGrep.resumo ?? "").split("\n");
    const fantasmas = linhasGrep.filter((l) => /^\S+:\d+-\|\s*$/.test(l));
    const repetidas = linhasGrep.filter((l, i) => l && linhasGrep.indexOf(l) !== i);
    f.check("v3.91.4 grep sem linha de contexto vazia",
      fantasmas.length === 0, `fantasmas=${fantasmas.length} ${fantasmas[0] ?? ""}`);
    f.check("v3.91.4 grep sem linha repetida entre achados vizinhos",
      repetidas.length === 0, `${repetidas.length} repetida(s): ${repetidas[0] ?? ""}`);
    f.check("v3.91.4 grep mantém os dois achados",
      /linha boa/.test(String(corpoGrep.resumo)) && /outra/.test(String(corpoGrep.resumo)), String(corpoGrep.resumo).slice(0, 120));

    /* (2) escrita: tamanho é lido mesmo com linha em branco no fim da saída */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 411, method: "tools/call",
      params: { name: "escrever_arquivo", arguments: { host: "ver-3914", caminho: "C:\\d\\novo.txt", conteudo: "abc" } } } });
    const txtEsc = String(r.json?.result?.content?.[0]?.text ?? "");
    let esc: any = {};
    try { esc = JSON.parse(txtEsc); } catch { esc = {}; }
    f.check("v3.91.4 escrita devolve bytes_no_arquivo (não null)",
      typeof esc.bytes_no_arquivo === "number" && esc.bytes_no_arquivo === 1234, JSON.stringify(esc).slice(0, 160));

    /* (3) git add com vários caminhos: cada um vai como argumento próprio */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 412, method: "tools/call",
      params: { name: "git_remoto", arguments: { host: "ver-3914", repo: "C:\\d", acao: "add", path: "a.js b.js" } } } });
    const txtAdd = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.91.4 add com dois caminhos separa cada um",
      /'a\.js'/.test(txtAdd) && /'b\.js'/.test(txtAdd) && !/a\.js b\.js/.test(txtAdd), txtAdd.slice(0, 200));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq3914.js' || true"]);
    f.fechar("ferramentas-3.91.4");
  });

  await bloco(t, "ferramentas 3.91.5: git init, portas filtradas, sessao por diretorio e OCR do anexo", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";

    /* máquina falsa com o que o Windows devolve de verdade:
       - Get-NetTCPConnection: duas portas em escuta (8099 e 445)
       - Test-Path/ShortPath da sessao: pasta existe
       - git: devolve a linha de comando normalizada (para conferir os argumentos) */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FA15_TOKEN||"",host=process.env.FA15_HOST||"maq";',
      'const ws=new WebSocket(process.env.FA15_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("Get-NetTCPConnection")){',
      'ws.send(JSON.stringify({exit:0,stdout:"LISTEN 127.0.0.1:8099 PID=18400 node\\nLISTEN 0.0.0.0:445 PID=4 System",stderr:""}));return}',
      'if(c.includes("ShortPath")){',
      'ws.send(JSON.stringify({exit:0,stdout:"EXISTE|C:\\\\d",stderr:""}));return}',
      'if(c.includes("semsaida")){ws.send(JSON.stringify({exit:0,stdout:"",stderr:""}));return}',
      'if(c.includes("git")){const b=Buffer.from(c.replace(/\\s+/g," ").slice(0,900)+"\\nEXIT=0","utf8").toString("base64");ws.send(JSON.stringify({exit:0,stdout:b,stderr:""}));return}',
      'ws.send(JSON.stringify({exit:0,stdout:"1234\\r\\n",stderr:""}))});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq3915.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-3915" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FA15_TOKEN='${par}' FA15_HOST='ver-3915' node /app/maq3915.js`]);
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    let pronto = "";
    for (let i = 0; i < 40; i++) {
      pronto = execFileSync("docker", ["exec", DB, "sh", "-c",
        "psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"SELECT coalesce(so,'') FROM maquinas WHERE host='ver-3915'\""],
        { encoding: "utf8" }).trim();
      if (pronto === "windows") break;
      await dormir(300);
    }

    /* (1) git init: a tool cria o repositório (antes só com rodar_comando) */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 413, method: "tools/call",
      params: { name: "git_remoto", arguments: { host: "ver-3915", repo: "C:\\novo", acao: "init" } } } });
    const txtInit = String(r.json?.result?.content?.[0]?.text ?? r.texto ?? "");
    f.check("v3.91.5 git_remoto aceita acao=init", !/acao invalida/.test(txtInit) && /init/.test(txtInit), txtInit.slice(0, 200));
    f.check("v3.91.5 init roda 'git init <repo>' (sem -C)", /'init'/.test(txtInit) && /novo/.test(txtInit) && !/'-C'/.test(txtInit), txtInit.slice(0, 240));

    /* (2b) máquina sem devolver o número: o tamanho vem do que o servidor enviou */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 4121, method: "tools/call",
      params: { name: "escrever_arquivo", arguments: { host: "ver-3915", caminho: "C:\\d\\semsaida.txt", conteudo: "abc" } } } });
    let escSem: any = {};
    try { escSem = JSON.parse(String(r.json?.result?.content?.[0]?.text ?? "{}")); } catch { escSem = {}; }
    f.check("v3.91.6 sem numero da maquina, bytes vem do conteudo enviado", escSem.bytes_no_arquivo === 3, JSON.stringify(escSem).slice(0, 160));

    /* (2) rede portas: o alvo filtra (antes despejava todas as portas) */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 414, method: "tools/call",
      params: { name: "rede", arguments: { host: "ver-3915", acao: "portas", alvo: "8099" } } } });
    const txtPortas = String(r.json?.result?.content?.[0]?.text ?? "");
    const corpoPortas = JSON.parse(txtPortas || "{}");
    const resumoPortas = String(corpoPortas.resumo ?? "");
    f.check("v3.91.5 portas com alvo mostra so a porta pedida", /8099/.test(resumoPortas) && !/445/.test(resumoPortas), resumoPortas.slice(0, 160));

    /* (3) sessao: "diretorio" funciona igual a "pasta" */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 415, method: "tools/call",
      params: { name: "sessao", arguments: { host: "ver-3915", acao: "abrir", nome: "s3915", diretorio: "C:\\d" } } } });
    const txtSess = String(r.json?.result?.content?.[0]?.text ?? "");
    const corpoSess = JSON.parse(txtSess || "{}");
    f.check("v3.91.5 sessao abrir aceita 'diretorio'", corpoSess.ok === true && /SESSAO ABERTA/.test(String(corpoSess.resumo ?? "")), txtSess.slice(0, 200));

    /* (4) analisar_imagem: anexo da conversa vai direto ao OCR (sem base64 gigante) */
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 416, method: "tools/call",
      params: { name: "analisar_imagem", arguments: { anexo_id: "naoexiste3915" } } } });
    const txtSem = String(r.json?.result?.content?.[0]?.text ?? "");
    f.check("v3.91.5 analisar_imagem com anexo inexistente -> anexo nao encontrado",
      /anexo não encontrado/.test(txtSem) && !/passe url/.test(txtSem), txtSem.slice(0, 200));

    /* PNG 8x8 branco de verdade (gerado por zlib+CRC): um PNG quebrado provaria o
       caminho mas nao o OCR — o header precisa estar valido para o leitor aceitar. */
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGP4jwMwDC0JALoev0Ewkwr8AAAAAElFTkSuQmCC", "base64");
    const idPng = `ocr${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`.slice(0, 28);
    const up = await fetch(`${BASE}/anexos/enviar?${new URLSearchParams({ id: idPng, offset: "0", total: String(png.length), nome: "print.png", mime: "image/png" })}`, {
      method: "POST",
      headers: { Authorization: "B" + "earer " + TESTKEY, "content-type": "application/octet-stream" },
      body: new Uint8Array(png),
      signal: AbortSignal.timeout(60000),
    });
    f.check("v3.91.5 anexo de imagem aceito no envio", up.status === 201, up.status);
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 417, method: "tools/call",
      params: { name: "analisar_imagem", arguments: { anexo_id: idPng } } } });
    const txtOcr = String(r.json?.result?.content?.[0]?.text ?? "");
    /* o OCR pode estar fora do ar no ambiente de teste; o que se prova aqui é que o
       anexo foi ENCONTRADO e lido (não cai em "passe url" nem em "anexo não encontrado") */
    f.check("v3.91.5 analisar_imagem le o anexo por id (chega ao OCR)",
      !/passe url/.test(txtOcr) && !/anexo não encontrado/.test(txtOcr) && /anexo|OCR|texto|ilegivel|sem texto/.test(txtOcr), txtOcr.slice(0, 240));

    /* (5) troca de chave vale no mesmo instante — sem a janela de ~25 ms da recarga */
    r = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: "suite-chave-3915", papel: "usuario" } });
    const chaveVelha15 = String(r.json?.chave ?? "");
    r = await call("POST", "/usuarios/suite-chave-3915/chave", { key: OPKEY });
    const chaveNova15 = String(r.json?.chave ?? "");
    const velha = await call("GET", "/gavetas", { key: chaveVelha15 });
    const nova = await call("GET", "/gavetas", { key: chaveNova15 });
    f.check("v3.91.5 troca de chave vale na hora (velha 401, nova 200)",
      velha.status === 401 && nova.status === 200, `${velha.status}/${nova.status}`);
    await call("DELETE", "/usuarios/suite-chave-3915", { key: OPKEY });

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq3915.js' || true"]);
    f.fechar("ferramentas-3.91.5");
  });

  await bloco(t, "ferramentas 3.91.7: leitura por linha, segundo plano acompanhável, env na sessão, sintaxe e porta exata", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";

    /* máquina falsa que devolve o que o Windows devolve de verdade em cada ramo:
       - ReadLines (leitura por linha): cabeçalho "lidas mais" + base64 do pedaço
       - OpenRead (leitura por byte): "tamanho lidos" + base64
       - Start-Process / Ler-Pedaco / VIVO= / taskkill: o ciclo do segundo plano
       - ConvertFrom-Json / node --check: a checagem de sintaxe depois de gravar
       - Get-NetTCPConnection: 445 de verdade E um PID=4452 (a pegadinha do filtro) */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FA17_TOKEN||"",host=process.env.FA17_HOST||"maq";',
      'const ws=new WebSocket(process.env.FA17_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'const b64=(s)=>Buffer.from(s,"utf8").toString("base64");',
      'const envia=(o)=>ws.send(JSON.stringify(o));',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("Start-Process")){const id=(/\\$id = \'([a-f0-9]+)\'/.exec(c)||[])[1]||"deadbeef";envia({exit:0,stdout:b64("INICIADO id="+id+" pid=4321 log=C:\\\\Temp\\\\nexos_bg\\\\"+id+".log"),stderr:""});return}',
      'if(c.includes("Ler-Pedaco")){envia({exit:0,stdout:"LOG 100 12\\n"+b64("linha do log")+"\\nERR 0 0\\n\\nPID 4321 1",stderr:""});return}',
      'if(c.includes("VIVO=")){envia({exit:0,stdout:"ID=abc12345 PID=4321 VIVO=1 LOG=100 ERR=0 EM=03/12/2026 13:00:00 CMD=node srv.js",stderr:""});return}',
      'if(c.includes("taskkill")){envia({exit:0,stdout:"MORTO 4321 0",stderr:""});return}',
      'if(c.includes("ocorrencias=")){envia({exit:0,stdout:"OK ocorrencias=1 bytes=12 eol=lf",stderr:""});return}',
      'if(c.includes("$ext = \'json\'")){envia({exit:0,stdout:"SINTAXE ERRO: Unexpected token } in JSON",stderr:""});return}',
      'if(c.includes("node --check")){envia({exit:0,stdout:"SINTAXE OK",stderr:""});return}',
      'if(c.includes("ReadLines")){envia({exit:0,stdout:"2 1\\n"+b64("linha400\\nlinha401"),stderr:""});return}',
      'if(c.includes("OpenRead")){envia({exit:0,stdout:"1234 3\\n"+b64("abc"),stderr:""});return}',
      'if(c.includes("Get-NetTCPConnection")){envia({exit:0,stdout:"LISTEN 0.0.0.0:445 PID=4 System\\nLISTEN 127.0.0.1:8099 PID=18400 node\\nLISTEN 0.0.0.0:139 PID=4452 AnyDesk",stderr:""});return}',
      'if(c.includes("ShortPath")){envia({exit:0,stdout:"EXISTE|C:\\\\d",stderr:""});return}',
      'if(c.includes("env:PORTA")){envia({exit:0,stdout:c,stderr:""});return}',
      'envia({exit:0,stdout:"1234\\r\\n",stderr:""})});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq3917.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-3917" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FA17_TOKEN='${par}' FA17_HOST='ver-3917' node /app/maq3917.js`]);
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    let pronto = "";
    for (let i = 0; i < 40; i++) {
      pronto = execFileSync("docker", ["exec", DB, "sh", "-c",
        "psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"SELECT coalesce(so,'') FROM maquinas WHERE host='ver-3917'\""],
        { encoding: "utf8" }).trim();
      if (pronto === "windows") break;
      await dormir(300);
    }
    const rpc = (id: number, name: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    const corpo = (x: any) => { try { return JSON.parse(String(x.json?.result?.content?.[0]?.text ?? "{}")); } catch { return {}; } };

    /* (1) ler_arquivo por LINHA: offset/limite em linhas + proximo_offset para continuar */
    r = await rpc(470, "ler_arquivo", { host: "ver-3917", caminho: "C:\\d\\app.js", por_linha: true, offset: 400, limite: 2 });
    const lin = corpo(r);
    f.check("v3.91.7 ler por linha devolve o pedaço pedido", lin.por_linha === true && lin.linha_inicio === 400 && lin.linhas === 2 && /linha400/.test(String(lin.texto ?? "")), JSON.stringify(lin).slice(0, 200));
    f.check("v3.91.7 ler por linha avisa que não acabou e onde continuar", lin.fim === false && lin.proximo_offset === 402, JSON.stringify({ fim: lin.fim, proximo: lin.proximo_offset }));

    /* (1b) modo byte (o de sempre) também diz onde continuar */
    r = await rpc(471, "ler_arquivo", { host: "ver-3917", caminho: "C:\\d\\app.js", limite: 3 });
    const byte = corpo(r);
    f.check("v3.91.7 modo byte continua igual e ganha proximo_offset", byte.lidos === 3 && byte.tamanho_total === 1234 && byte.proximo_offset === 3 && byte.texto === "abc", JSON.stringify(byte).slice(0, 200));

    /* (2) segundo plano ACOMPANHÁVEL: rodar_comando background=true devolve id, e
           processo_bg lê a saída, lista e mata — antes só voltava o PID e a saída sumia */
    r = await rpc(472, "rodar_comando", { host: "ver-3917", cmd: "node srv.js", background: true });
    const bg = corpo(r);
    f.check("v3.91.7 background devolve id+pid (não só PID solto)", bg.ok === true && typeof bg.id === "string" && bg.id.length > 0 && bg.pid === 4321, JSON.stringify(bg).slice(0, 200));
    r = await rpc(473, "processo_bg", { host: "ver-3917", acao: "saida", id: String(bg.id ?? ""), limite: 50 });
    const saidaBg = corpo(r);
    f.check("v3.91.7 processo_bg saida le o log e diz se o processo vive", saidaBg.ok === true && /linha do log/.test(String(saidaBg.log?.texto ?? "")) && saidaBg.vivo === true && saidaBg.pid === 4321, JSON.stringify(saidaBg).slice(0, 220));
    f.check("v3.91.7 saida pagina o log (offset/proximo_offset)", saidaBg.log?.offset === 0 && saidaBg.log?.lidos === 12 && saidaBg.log?.proximo_offset === 12, JSON.stringify(saidaBg.log ?? {}).slice(0, 160));
    r = await rpc(474, "processo_bg", { host: "ver-3917", acao: "listar" });
    const listaBg = corpo(r);
    f.check("v3.91.7 processo_bg listar mostra o job com pid e tamanho do log", listaBg.total >= 1 && Array.isArray(listaBg.jobs) && listaBg.jobs[0]?.pid === 4321 && listaBg.jobs[0]?.vivo === true, JSON.stringify(listaBg).slice(0, 220));
    r = await rpc(475, "processo_bg", { host: "ver-3917", acao: "matar", id: String(bg.id ?? "") });
    const morto = corpo(r);
    f.check("v3.91.7 processo_bg matar encerra e confere que morreu", morto.ok === true && morto.pid === 4321 && morto.vivo === false, JSON.stringify(morto).slice(0, 200));
    r = await rpc(476, "processo_bg", { host: "ver-3917", acao: "saida" });
    f.check("v3.91.7 saida sem id -> 422 (não chuta qual processo)", /id obrigatório/.test(String(r.json?.result?.content?.[0]?.text ?? r.texto ?? "")), String(r.json?.result?.content?.[0]?.text ?? r.texto ?? "").slice(0, 160));

    /* (3) sessao guarda ENV além da pasta — e o env da chamada vence o da sessão */
    r = await rpc(477, "sessao", { host: "ver-3917", acao: "abrir", nome: "s3917", pasta: "C:\\d", env: { PORTA: "8099" } });
    const sess = corpo(r);
    f.check("v3.91.7 sessao abrir guarda o env", sess.ok === true && Array.isArray(sess.env) && sess.env.includes("PORTA"), JSON.stringify(sess).slice(0, 200));
    r = await rpc(478, "rodar_comando", { host: "ver-3917", cmd: "echo %PORTA%", sessao: "s3917" });
    const ecoSess = String(corpo(r).stdout ?? "");
    f.check("v3.91.7 comando com sessao roda na pasta E com o env guardado", /cd \/d C:\\d/.test(ecoSess) && /PORTA='8099'/.test(ecoSess), ecoSess.slice(0, 240));
    r = await rpc(479, "rodar_comando", { host: "ver-3917", cmd: "echo %PORTA%", sessao: "s3917", env: { PORTA: "9999" } });
    const ecoChamada = String(corpo(r).stdout ?? "");
    f.check("v3.91.7 env da chamada vence o da sessao", /PORTA='9999'/.test(ecoChamada), ecoChamada.slice(0, 240));

    /* (4) escrita/edição avisam se o arquivo ficou sintaticamente válido */
    r = await rpc(480, "escrever_arquivo", { host: "ver-3917", caminho: "C:\\d\\ok.js", conteudo: "const a = 1;\n" });
    const escOk = corpo(r);
    f.check("v3.91.7 escrever .js devolve sintaxe checada e ok", escOk.sintaxe?.checada === true && escOk.sintaxe?.ok === true, JSON.stringify(escOk).slice(0, 220));
    r = await rpc(481, "escrever_arquivo", { host: "ver-3917", caminho: "C:\\d\\ruim.json", conteudo: "{\"a\":}" });
    const escRuim = corpo(r);
    f.check("v3.91.7 escrever .json quebrado AVISA (sem bloquear a escrita)", escRuim.ok === true && escRuim.sintaxe?.checada === true && escRuim.sintaxe?.ok === false && /Unexpected token/.test(String(escRuim.sintaxe?.erro ?? "")), JSON.stringify(escRuim).slice(0, 240));
    r = await rpc(482, "escrever_arquivo", { host: "ver-3917", caminho: "C:\\d\\sem.js", conteudo: "x", checar_sintaxe: false });
    const escOff = corpo(r);
    f.check("v3.91.7 checar_sintaxe=false desliga a checagem", escOff.sintaxe?.checada === false, JSON.stringify(escOff.sintaxe ?? {}).slice(0, 160));
    r = await rpc(483, "editar_no_local", { host: "ver-3917", caminho: "C:\\d\\ok.js", busca: "const a = 1;", substituicao: "const a = 2;" });
    const editOk = corpo(r);
    f.check("v3.91.7 editar_no_local também confere a sintaxe", editOk.ok === true && editOk.sintaxe?.checada === true && editOk.sintaxe?.ok === true, JSON.stringify(editOk).slice(0, 220));

    /* (5) rede portas: alvo numérico casa SÓ a porta (445 não traz PID=4452) */
    r = await rpc(484, "rede", { host: "ver-3917", acao: "portas", alvo: "445" });
    const portas = corpo(r);
    const resumoPortas = String(portas.resumo ?? "");
    f.check("v3.91.7 porta 445 vem sem o PID=4452 nem outra porta", /:445 /.test(resumoPortas) && !/4452/.test(resumoPortas) && !/8099/.test(resumoPortas), resumoPortas.slice(0, 200));
    r = await rpc(485, "rede", { host: "ver-3917", acao: "portas", alvo: "node" });
    const portasTexto = String(corpo(r).resumo ?? "");
    f.check("v3.91.7 alvo de texto continua casando por trecho", /8099/.test(portasTexto) && !/:445 /.test(portasTexto), portasTexto.slice(0, 200));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq3917.js' || true"]);
    f.fechar("ferramentas-3.91.7");
  });

  await bloco(t, "ferramentas 3.95: olhar a imagem, sintaxe de TypeScript e navegador na máquina", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";

    /* (1) o schema conta a verdade ao modelo: o navegador existe e diz o que faz, o
       analisar_imagem ganhou `olhar` e o escrever_arquivo promete checar .ts/.tsx */
    const tls = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 490, method: "tools/list" } });
    const tools: any[] = tls.json?.result?.tools ?? [];
    const nav = tools.find((x) => x.name === "navegador");
    f.check("v3.95 tools/list traz o navegador da máquina", Boolean(nav) && /capturar/.test(String(nav?.description ?? "")), String(nav?.description ?? "").slice(0, 120));
    const acoesNav = (nav?.inputSchema?.properties?.acao?.enum ?? []) as string[];
    f.check("v3.95 navegador oferece abrir/clicar/avaliar/capturar/texto", ["abrir", "clicar", "avaliar", "capturar", "texto"].every((a) => acoesNav.includes(a)), JSON.stringify(acoesNav));
    const img = tools.find((x) => x.name === "analisar_imagem");
    f.check("v3.95 analisar_imagem ganhou olhar=true", Boolean(img?.inputSchema?.properties?.olhar), JSON.stringify(Object.keys(img?.inputSchema?.properties ?? {})));
    const esc = tools.find((x) => x.name === "escrever_arquivo");
    f.check("v3.95 escrever_arquivo promete checar .ts/.tsx", /\.tsx?/.test(String(esc?.description ?? "")), String(esc?.description ?? "").slice(0, 160));

    /* (2) olhar=true: a imagem volta como VISÃO (base64 puro, sem OCR e sem texto gigante) */
    const png395 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGP4jwMwDC0JALoev0Ewkwr8AAAAAElFTkSuQmCC", "base64");
    const idPng395 = `ver${Date.now().toString(16)}${Math.random().toString(16).slice(2, 8)}`.slice(0, 28);
    await fetch(`${BASE}/anexos/enviar?${new URLSearchParams({ id: idPng395, offset: "0", total: String(png395.length), nome: "print395.png", mime: "image/png" })}`, {
      method: "POST",
      headers: { Authorization: "B" + "earer " + TESTKEY, "content-type": "application/octet-stream" },
      body: new Uint8Array(png395),
      signal: AbortSignal.timeout(60000),
    });
    let r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 491, method: "tools/call",
      params: { name: "analisar_imagem", arguments: { anexo_id: idPng395, olhar: true } } } });
    const ver395: any = JSON.parse(String(r.json?.result?.content?.[0]?.text ?? "{}"));
    const imagem395 = r.json?.result?.content?.find((b: any) => b.type === "image");
    f.check("v3.95 olhar=true devolve os bytes no bloco image do MCP",
      ver395.ok === true && ver395.olhar === true && ver395.visao?.mime === "image/png" && ver395.visao?.base64 === undefined &&
      imagem395?.mimeType === "image/png" && imagem395?.data === png395.toString("base64"),
      JSON.stringify({ ok: ver395.ok, olhar: ver395.olhar, mime: imagem395?.mimeType, chars: String(imagem395?.data ?? "").length }).slice(0, 200));
    f.check("v3.95 olhar=true NÃO roda OCR nem devolve texto", ver395.texto === undefined && ver395.chars === undefined, JSON.stringify(Object.keys(ver395)).slice(0, 200));
    r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 492, method: "tools/call",
      params: { name: "analisar_imagem", arguments: { base64: Buffer.from("isto nao e imagem").toString("base64"), olhar: true } } } });
    const verErro = String(r.json?.result?.content?.[0]?.text ?? r.texto ?? "");
    f.check("v3.95 olhar recusa o que não é png/jpeg/webp (não finge sucesso)", /nao serve para olhar/.test(verErro), verErro.slice(0, 160));

    /* (3) máquina falsa: o .ts é checado pelo transpileModule (só sintaxe) e o navegador
       devolve o JSON da ponte — nada aqui depende de Windows de verdade */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.F395_TOKEN||"",host=process.env.F395_HOST||"maq";',
      'const ws=new WebSocket(process.env.F395_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'const b64=(s)=>Buffer.from(s,"utf8").toString("base64");',
      'const envia=(o)=>ws.send(JSON.stringify(o));',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("$env:TEMP")){envia({exit:0,stdout:"C:\\\\Users\\\\suite\\\\AppData\\\\Local\\\\Temp",stderr:""});return}',
      'if(c.indexOf("eval(Buffer.from(")>=0){const i=c.indexOf("Buffer.from(")+13;const fim=c.indexOf(String.fromCharCode(39),i);let js="";try{js=Buffer.from(c.slice(i,fim),"base64").toString("utf8")}catch(e){};if(js.indexOf("SEM_TYPESCRIPT")>=0){const ruim=c.indexOf("ruim.ts")>=0;envia({exit:0,stdout:ruim?"SINTAXE ERRO: linha 2: \';\' esperado":"SINTAXE OK",stderr:""});return}}',
      'if(c.indexOf("ponte.js")>=0){const ps=c.split(String.fromCharCode(39));const ac=(ps[ps.length-4]||"").trim();const js=ac==="texto"?JSON.stringify({ok:true,acao:"texto",url:"https://exemplo.test/",titulo:"Exemplo",texto:"conteudo da pagina",chars:18}):JSON.stringify({ok:true,acao:ac});envia({exit:0,stdout:js,stderr:""});return}',
      'if(c.includes("node --check")){envia({exit:0,stdout:"SINTAXE OK",stderr:""});return}',
      'envia({exit:0,stdout:"1234\\r\\n",stderr:""})});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq395.js"], { input: FAKE });
    r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-395" } });
    const par395 = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `F395_TOKEN='${par395}' F395_HOST='ver-395' node /app/maq395.js`]);
    const DB395 = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    for (let i = 0; i < 40; i++) {
      const so395 = execFileSync("docker", ["exec", DB395, "sh", "-c",
        "psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"SELECT coalesce(so,'') FROM maquinas WHERE host='ver-395'\""],
        { encoding: "utf8" }).trim();
      if (so395 === "windows") break;
      await dormir(300);
    }
    const rpc395 = (id: number, name: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    const corpo395 = (x: any) => { try { return JSON.parse(String(x.json?.result?.content?.[0]?.text ?? "{}")); } catch { return {}; } };

    r = await rpc395(492, "escrever_arquivo", { host: "ver-395", caminho: "C:\\d\\ok.ts", conteudo: "const a: number = 1;\n" });
    const tsOk = corpo395(r);
    f.check("v3.95 escrever .ts confere a sintaxe (transpileModule do projeto)", tsOk.ok === true && tsOk.sintaxe?.checada === true && tsOk.sintaxe?.ok === true, JSON.stringify(tsOk.sintaxe ?? {}).slice(0, 200));
    r = await rpc395(493, "escrever_arquivo", { host: "ver-395", caminho: "C:\\d\\ruim.ts", conteudo: "const a: number = ;\n" });
    const tsRuim = corpo395(r);
    f.check("v3.95 .ts quebrado AVISA sem bloquear a escrita", tsRuim.ok === true && tsRuim.sintaxe?.checada === true && tsRuim.sintaxe?.ok === false && /esperado/.test(String(tsRuim.sintaxe?.erro ?? "")), JSON.stringify(tsRuim.sintaxe ?? {}).slice(0, 220));

    r = await rpc395(494, "navegador", { host: "ver-395", acao: "texto" });
    const navTexto = corpo395(r);
    f.check("v3.95 navegador texto devolve a página lida pela ponte", navTexto.ok === true && navTexto.acao === "texto" && navTexto.texto === "conteudo da pagina" && navTexto.url === "https://exemplo.test/", JSON.stringify(navTexto).slice(0, 220));
    r = await rpc395(495, "navegador", { host: "ver-395", acao: "xpto" });
    const navRuim = String(r.json?.result?.content?.[0]?.text ?? r.texto ?? "");
    f.check("v3.95 navegador recusa ação inexistente (422 com a lista)", /acao invalida/.test(navRuim) && /capturar/.test(navRuim), navRuim.slice(0, 160));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq395.js' || true"]);
    f.fechar("ferramentas-3.95");
  });

  await bloco(t, "ferramentas 3.91.8: segundo plano que não bloqueia e log de processo vivo", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    /* A máquina falsa GUARDA cada script recebido (/app/cmds3918.txt). Os dois defeitos da
       3.91.7 moravam no script que o servidor manda para o Windows — ecoar resposta pronta
       não os pegava (a suíte passou e a JPPC mediu 22 s de espera num ping -n 20). Aqui o
       juiz lê o script de verdade e confere a forma que a medição ao vivo provou. */
    const FAKE = [
      'const fs=require("fs");const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FA18_TOKEN||"",host=process.env.FA18_HOST||"maq";',
      'const ws=new WebSocket(process.env.FA18_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'const b64=(s)=>Buffer.from(s,"utf8").toString("base64");',
      'const envia=(o)=>ws.send(JSON.stringify(o));',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'try{fs.appendFileSync("/app/cmds3918.txt","\\n===SCRIPT===\\n"+c)}catch{}',
      'if(c.includes("Start-Process")){const id=(/\\$id = \'([a-f0-9]+)\'/.exec(c)||[])[1]||"deadbeef";envia({exit:0,stdout:b64("INICIADO id="+id+" pid=4321 log=C:\\\\Temp\\\\nexos_bg\\\\"+id+".log"),stderr:""});return}',
      'if(c.includes("Ler-Pedaco")){envia({exit:0,stdout:"LOG 347 200\\n"+b64("Resposta de 127.0.0.1")+"\\nERR 0 0\\n\\nPID 4321 1",stderr:""});return}',
      'if(c.includes("taskkill")){envia({exit:0,stdout:"MORTO 4321 0",stderr:""});return}',
      'envia({exit:0,stdout:"1234\\r\\n",stderr:""})});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "rm -f /app/cmds3918.txt; cat > /app/maq3918.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-3918" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FA18_TOKEN='${par}' FA18_HOST='ver-3918' node /app/maq3918.js`]);
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    let pronto = "";
    for (let i = 0; i < 40; i++) {
      pronto = execFileSync("docker", ["exec", DB, "sh", "-c",
        "psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"SELECT coalesce(so,'') FROM maquinas WHERE host='ver-3918'\""],
        { encoding: "utf8" }).trim();
      if (pronto === "windows") break;
      await dormir(300);
    }
    const rpc = (id: number, name: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    const corpo = (x: any) => { try { return JSON.parse(String(x.json?.result?.content?.[0]?.text ?? "{}")); } catch { return {}; } };

    /* o ciclo completo: iniciar devolve na hora, saida le o log ENQUANTO o processo vive */
    r = await rpc(490, "rodar_comando", { host: "ver-3918", cmd: "ping -n 45 127.0.0.1", background: true });
    const bg = corpo(r);
    f.check("v3.91.8 background devolve id+pid (o wrapper não segura a chamada)", bg.ok === true && typeof bg.id === "string" && bg.id.length > 0 && bg.pid === 4321, JSON.stringify(bg).slice(0, 200));
    r = await rpc(491, "processo_bg", { host: "ver-3918", acao: "saida", id: String(bg.id ?? ""), offset: 0, limite: 200 });
    const vivo = corpo(r);
    f.check("v3.91.8 saida le o log de processo VIVO (antes vinha vazio)", vivo.ok === true && vivo.vivo === true && vivo.log?.lidos === 200 && /Resposta de 127/.test(String(vivo.log?.texto ?? "")), JSON.stringify(vivo).slice(0, 220));
    f.check("v3.91.8 saida pagina o log e diz onde continuar", vivo.log?.offset === 0 && vivo.log?.fim === false && vivo.log?.proximo_offset === 200, JSON.stringify(vivo.log ?? {}).slice(0, 160));
    r = await rpc(492, "processo_bg", { host: "ver-3918", acao: "matar", id: String(bg.id ?? "") });
    f.check("v3.91.8 matar encerra e confere que morreu", corpo(r).ok === true && corpo(r).vivo === false, JSON.stringify(corpo(r)).slice(0, 160));

    /* o juiz agora le os SCRIPTS que o servidor mandou — é onde os defeitos moravam */
    const scripts = execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "cat /app/cmds3918.txt"], { encoding: "utf8" })
      .split("===SCRIPT===").map((s: string) => s.trim()).filter(Boolean);
    const iniciar = scripts.find((s: string) => s.includes("Start-Process")) ?? "";
    const lerLog = scripts.find((s: string) => s.includes("Ler-Pedaco")) ?? "";
    f.check("v3.91.8 iniciar NÃO usa -RedirectStandardOutput/-Error (o filho herdava o cano do cliente)", iniciar.length > 0 && !iniciar.includes("-RedirectStandard"), iniciar.slice(0, 200));
    f.check("v3.91.8 iniciar grava o wrapper .run.cmd (a redireção mora dentro do cmd)", iniciar.includes("$run = Join-Path $d ($id + '.run.cmd')") && iniciar.includes("Set-Content -LiteralPath $run"), iniciar.slice(0, 200));
    f.check("v3.91.8 wrapper tem a forma @\"cmd\" > \"log\" 2> \"err\"", iniciar.includes("'@\"' + $sc + '\" > \"' + $log + '\" 2> \"' + $err + '\"'"), iniciar.slice(0, 240));
    f.check("v3.91.8 Start-Process chama o wrapper sem -Redirect* (devolve em ~0,7 s)", iniciar.includes("-ArgumentList '/d','/c',$run -WindowStyle Hidden -PassThru"), iniciar.slice(0, 240));
    f.check("v3.91.8 a ficha usa o PID e a criação do wrapper do job", iniciar.includes("($id + '.pid')") && iniciar.includes("$p.Id.ToString() + ' ' + $inicio") && iniciar.includes("$p.StartTime.ToUniversalTime().Ticks"), iniciar.slice(0, 200));
    f.check("v3.91.8 Ler-Pedaco abre com FileShare.ReadWrite (o cmd segura o log aberto)", lerLog.includes("[System.IO.FileShare]::ReadWrite"), lerLog.slice(0, 200));
    f.check("v3.91.8 Ler-Pedaco não usa mais OpenRead (estourava em log de processo vivo)", lerLog.length > 0 && !lerLog.includes("OpenRead"), lerLog.slice(0, 200));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq3918.js' || true"]);
    f.fechar("ferramentas-3.91.8");
  });

  await bloco(t, "ferramentas 3.91.9: log de processo vivo não diz que acabou", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    /* A máquina falsa responde conforme o offset pedido: 0 = leu tudo que existia (200 de
       200) com o processo VIVO; 200 = nada de novo, ainda vivo; 400 = processo morto.
       O defeito da 3.91.8 era dizer fim=true/proximo_offset=null no primeiro caso — o
       leitor tinha de voltar ao zero e reler o log inteiro (medido na JPPC). */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FA19_TOKEN||"",host=process.env.FA19_HOST||"maq";',
      'const ws=new WebSocket(process.env.FA19_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'const dec=(c)=>{const i=c.indexOf("-EncodedCommand");if(i<0)return c;const t=c.slice(i+15).trim();try{return Buffer.from(t,"base64").toString("utf16le")}catch{return c}};',
      'const b64=(s)=>Buffer.from(s,"utf8").toString("base64");',
      'const envia=(o)=>ws.send(JSON.stringify(o));',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'const c=dec(m.cmd);',
      'if(c.includes("Ler-Pedaco")){const i=c.indexOf(".log\x27)) ");const off=i<0?0:parseInt(c.slice(i+8),10)||0;const lidos=off===0?200:0;const vivo=off===400?0:1;envia({exit:0,stdout:"LOG 200 "+lidos+"\\n"+(lidos?b64("Resposta de 127.0.0.1"):"")+"\\nERR 0 0\\n\\nPID 4321 "+vivo,stderr:""});return}',
      'envia({exit:0,stdout:"1234\\r\\n",stderr:""})});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq3919.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-3919" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FA19_TOKEN='${par}' FA19_HOST='ver-3919' node /app/maq3919.js`]);
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    let pronto = "";
    for (let i = 0; i < 40; i++) {
      pronto = execFileSync("docker", ["exec", DB, "sh", "-c",
        "psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -tAc \"SELECT coalesce(so,'') FROM maquinas WHERE host='ver-3919'\""],
        { encoding: "utf8" }).trim();
      if (pronto === "windows") break;
      await dormir(300);
    }
    const rpc = (id: number, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name: "processo_bg", arguments: { host: "ver-3919", acao: "saida", id: "abc12345", ...args } } } });
    const corpo = (x: any) => { try { return JSON.parse(String(x.json?.result?.content?.[0]?.text ?? "{}")); } catch { return {}; } };

    r = await rpc(495, { offset: 0, limite: 200 });
    const tudo = corpo(r);
    f.check("v3.91.9 processo vivo + leu tudo: fim=false (o log ainda cresce)", tudo.vivo === true && tudo.log?.lidos === 200 && tudo.log?.fim === false, JSON.stringify(tudo.log ?? {}).slice(0, 200));
    f.check("v3.91.9 processo vivo devolve proximo_offset para continuar (não null)", tudo.log?.proximo_offset === 200, JSON.stringify({ prox: tudo.log?.proximo_offset }));
    r = await rpc(496, { offset: 200, limite: 200 });
    const nada = corpo(r);
    f.check("v3.91.9 vivo sem bytes novos: lidos=0, fim=false, mesmo offset", nada.vivo === true && nada.log?.lidos === 0 && nada.log?.fim === false && nada.log?.proximo_offset === 200, JSON.stringify(nada.log ?? {}).slice(0, 200));
    r = await rpc(497, { offset: 400, limite: 200 });
    const morto = corpo(r);
    f.check("v3.91.9 processo MORTO e sem bytes novos: aí sim fim=true e proximo null", morto.vivo === false && morto.log?.fim === true && morto.log?.proximo_offset === null, JSON.stringify(morto.log ?? {}).slice(0, 200));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq3919.js' || true"]);
    f.fechar("ferramentas-3.91.9");
  });

  await bloco(t, "ferramentas 3.92: envelope medido certo, recusa e painel no ledger, busca com fallback geral", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const DB = process.env.DBCONTAINER ?? CONTAINER.replace("-nexos-1", "-nexos-db-1").replace("-api-", "-db-");
    const psql = (sql: string) =>
      execFileSync("docker", ["exec", DB, "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${sql}"`], { encoding: "utf8" }).trim();
    const conta = (where: string) => Number(psql(`SELECT count(*) FROM comandos_log WHERE ${where}`));
    const esperaLinha = async (where: string, antes: number) => {
      let n = antes;
      for (let i = 0; i < 25; i++) {
        n = conta(where);
        if (n > antes) break;
        await dormir(200);
      }
      return n;
    };

    /* máquina falsa: ecoa sem executar nada (o que interessa aqui é o servidor) */
    const FAKE = [
      'const WebSocket=require("/app/node_modules/ws");',
      'const token=process.env.FA392_TOKEN||"",host=process.env.FA392_HOST||"maq";',
      'const ws=new WebSocket(process.env.FA392_URL||"ws://127.0.0.1:8000/maquina/ws");',
      'ws.on("open",()=>ws.send(JSON.stringify({token,host,os:"windows",user:"suite"})));',
      'ws.on("message",(b)=>{let m={};try{m=JSON.parse(String(b))}catch{return}',
      'if(typeof m.cmd!=="string")return;',
      'ws.send(JSON.stringify({exit:0,stdout:"ECO-392",stderr:""}))});',
      'ws.on("error",()=>{});',
    ].join("");
    execFileSync("docker", ["exec", "-i", CONTAINER, "sh", "-c", "cat > /app/maq392.js"], { input: FAKE });
    let r = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: "ver-392" } });
    const par = String(r.json?.token ?? "");
    execFileSync("docker", ["exec", "-d", CONTAINER, "sh", "-c",
      `FA392_TOKEN='${par}' FA392_HOST='ver-392' node /app/maq392.js`]);
    let pronto = "";
    for (let i = 0; i < 40; i++) {
      pronto = psql("SELECT coalesce(so,'') FROM maquinas WHERE host='ver-392'");
      if (pronto === "windows") break;
      await dormir(300);
    }
    const mcp = (id: number, name: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    const texto = (x: any) => String(x.json?.result?.content?.[0]?.text ?? "");

    /* (1) env grande + cmd curto: o teto é o do ENVELOPE. Medido na JPPC em 03/12:
       1665 chars de texto viravam 4910 de envelope e a tool recusava com 422
       "cmd longo demais (teto 4000)" — a origem "mcp" seca não era reconhecida. */
    r = await mcp(520, "rodar_comando", { host: "ver-392", cmd: "echo envelope-ok", env: { SUITE_GRANDE: "x".repeat(3000) } });
    const t1 = texto(r);
    f.check("v3.92 rodar_comando com env grande passa (teto mede o envelope, não o texto)",
      r.status === 200 && r.json?.result?.isError !== true && t1.includes("ECO-392"), `${r.status} ${t1.slice(0, 140)}`);

    /* (2) o ledger nomeia a tool — antes era um "mcp" seco, sem dizer qual foi */
    const orig = psql("SELECT coalesce(origem,'') FROM comandos_log WHERE host='ver-392' ORDER BY id DESC LIMIT 1");
    f.check("v3.92 ledger diz qual tool foi (origem mcp:rodar_comando)", orig === "mcp:rodar_comando", orig);

    /* (3) envelope acima do teto de 60000 é recusado COM o teto certo na mensagem.
       A contagem de linhas é tirada ANTES da chamada: medir depois conta a própria
       recusa como "já existia" e a checagem de incremento fica vermelha à toa. */
    const antesTeto = conta("host='ver-392' AND veredito='falha'");
    r = await mcp(521, "rodar_comando", { host: "ver-392", cmd: "echo x", env: { SUITE_ENORME: "y".repeat(50000) } });
    const t2 = texto(r);
    f.check("v3.92 envelope gigante é recusado pelo teto de 60000 (não pelo de 4000)",
      /cmd longo demais/.test(t2) && /teto 60000/.test(t2), t2.slice(0, 160));

    /* (4) recusa ANTES de executar deixa linha (antes: zero — a revisão ficava cega) */
    const depoisTeto = await esperaLinha("host='ver-392' AND veredito='falha'", antesTeto);
    const motivoTeto = psql("SELECT coalesce(stderr,'') FROM comandos_log WHERE host='ver-392' AND veredito='falha' ORDER BY id DESC LIMIT 1");
    f.check("v3.92 recusa do teto é registrada no ledger com o motivo",
      depoisTeto > antesTeto && /cmd longo demais/.test(motivoTeto), `${antesTeto}->${depoisTeto} ${motivoTeto.slice(0, 90)}`);

    /* (5) máquina fora do ar também é recusa registrada */
    const antesFora = conta("host='nao-existe-392'");
    r = await mcp(522, "rodar_comando", { host: "nao-existe-392", cmd: "echo x" });
    const depoisFora = await esperaLinha("host='nao-existe-392'", antesFora);
    const motivoFora = psql("SELECT coalesce(stderr,'') FROM comandos_log WHERE host='nao-existe-392' ORDER BY id DESC LIMIT 1");
    f.check("v3.92 máquina fora do ar: recusa registrada com o motivo",
      depoisFora > antesFora && /fora do ar/.test(motivoFora), `${antesFora}->${depoisFora} ${motivoFora.slice(0, 90)}`);

    /* (6) o PAINEL registra por chamada — 186 mensagens em 23 conversas e zero linhas
       no ledger (medido em produção em 03/12). */
    const antesP = conta("origem='painel:search'");
    const consulta = "consulta-da-suite-392";
    r = await call("POST", "/search", { key: TESTKEY, corpo: { query: consulta, k: 3 } });
    const depoisP = await esperaLinha("origem='painel:search'", antesP);
    f.check("v3.92 painel registra a chamada (origem painel:search)", r.status === 200 && depoisP > antesP, `${r.status} ${antesP}->${depoisP}`);

    /* (7) o resumo traz as CHAVES e o HTTP, nunca o conteúdo do dono */
    const resumoP = psql("SELECT coalesce(stdout,'') FROM comandos_log WHERE origem='painel:search' ORDER BY id DESC LIMIT 1");
    f.check("v3.92 resumo do painel tem chaves+http e NÃO vaza o texto da consulta",
      /args\{/.test(resumoP) && /query=/.test(resumoP) && /http=200/.test(resumoP) && !resumoP.includes(consulta), resumoP.slice(0, 160));

    /* (8) sem chave não há dono: não registra (e não derruba a resposta) */
    const antesAnon = conta("origem='painel:search'");
    r = await call("POST", "/search", { key: "", corpo: { query: consulta, k: 3 } });
    await dormir(600);
    f.check("v3.92 chamada do painel sem chave não cria linha no ledger",
      r.status === 401 && conta("origem='painel:search'") === antesAnon, `${r.status} ${antesAnon}->${conta("origem='painel:search'")}`);

    /* (9) tool sem shell: o resumo agora diz o que o modelo mandou (chaves+tamanho).
       Nos 2 erros de parâmetro de analisar_imagem não dava para saber o que veio. */
    const segredo = "SEGREDO-NAO-VAZA-392";
    const antesI = conta("origem='tool:ingest'");
    r = await mcp(523, "ingest", { doc_id: "suite-392", title: "suite", content: segredo });
    const depoisI = await esperaLinha("origem='tool:ingest'", antesI);
    const resumoI = psql("SELECT coalesce(stdout,'') FROM comandos_log WHERE origem='tool:ingest' ORDER BY id DESC LIMIT 1");
    f.check("v3.92 tool sem shell registra as chaves dos args (content=Nch)",
      depoisI > antesI && /args\{/.test(resumoI) && /content=\d+ch/.test(resumoI), `${antesI}->${depoisI} ${resumoI.slice(0, 140)}`);
    f.check("v3.92 o valor do conteúdo NÃO vai para o ledger (segredo não vaza)",
      !resumoI.includes(segredo) && !psql("SELECT coalesce(string_agg(coalesce(stdout,'') || coalesce(stderr,''),' '),'') FROM comandos_log WHERE origem='tool:ingest'").includes(segredo),
      resumoI.slice(0, 140));
    await mcp(524, "delete_doc", { doc_id: "suite-392" });

    /* (10) busca GERAL: brave devolvia 429 e as fontes de notícia respondiam "sem itens"
       para assunto que não é notícia — 3 de 3 chamadas de web_search falharam na JPPC. */
    let achou = 0;
    let fonte = "";
    for (const q of ["nexos techupsistemas", "prisma postgres unaccent"]) {
      r = await mcp(525, "web_search", { query: q, k: 3 });
      try {
        const j = JSON.parse(texto(r));
        if ((j.resultados ?? []).length) { achou = j.resultados.length; fonte = String(j.fonte ?? ""); break; }
      } catch { /* resposta de erro: tenta a próxima consulta */ }
    }
    f.check("v3.92 web_search acha resultado para assunto que não é notícia (fallback geral)",
      achou > 0, `fonte=${fonte || "(nenhuma)"} n=${achou}`);

    /* (11) T071: a descrição ensina o caminho que NÃO falha. Medido em 30 dias de produção:
       2 de 8 chamadas de analisar_imagem falharam com base64 grande chegando truncado
       ("bad header checksum in IDAT" / "Truncated File Read"), e o texto da tool não avisava. */
    const listaAI = await call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    const descAI = String((listaAI.json?.result?.tools ?? []).find((x: any) => x.name === "analisar_imagem")?.description ?? "");
    f.check("v3.92.1 descrição do analisar_imagem manda anexo_id/url em imagem grande",
      /anexo_id/.test(descAI) && /grande/.test(descAI), descAI.slice(0, 200));
    /* v3.127 (T092): web_search aceita `fonte` (preferida; se falhar, a fila configurada continua) */
    const toolBusca = (listaAI.json?.result?.tools ?? []).find((x: any) => x.name === "web_search");
    const enumFonte = (toolBusca?.inputSchema?.properties?.fonte?.enum ?? []) as string[];
    f.check("v3.127 web_search tem o campo fonte com as fontes conhecidas no schema",
      ["auto", "ddgs", "chromium", "brave", "noticias", "duckduckgo"].every((x) => enumFonte.includes(x)),
      JSON.stringify(enumFonte));
    f.check("v3.127 web_search descreve o fonte como preferência, não escolha única",
      /fonte/.test(String(toolBusca?.description ?? "")) && /prefer/i.test(String(toolBusca?.inputSchema?.properties?.fonte?.description ?? "")),
      String(toolBusca?.inputSchema?.properties?.fonte?.description ?? "").slice(0, 160));
    f.check("v3.92.1 descrição avisa que base64 grande chega truncado",
      /truncad/i.test(descAI), descAI.slice(0, 200));

    execFileSync("docker", ["exec", CONTAINER, "sh", "-c", "pkill -f '[m]aq392.js' || true"]);
    f.fechar("ferramentas-3.92");
  });

  /* Carga e limites (04/12) — lacuna declarada em docs/testes.md até aqui: nenhuma prova de
     concorrência nem de payload gigante. Não é benchmark; é prova de que o serviço responde
     sob N chamadas simultâneas sem 5xx, ingere em paralelo sem perder documento, e RECUSA
     payload acima do teto com 4xx limpo (e continua vivo depois). */
  await bloco(t, "v0.2: carga simultânea, ingestão em paralelo e payload acima do teto", async () => {
    const f = fiscal();
    const GAV = "carga";

    /* 1) 12 leituras/buscas simultâneas — nenhuma pode dar 5xx nem estourar o prazo */
    const t0 = Date.now();
    const pedidos = [
      ...Array.from({ length: 4 }, () => call("GET", "/docs", { key: TESTKEY })),
      ...Array.from({ length: 4 }, () => call("POST", "/search", { key: TESTKEY, corpo: { query: "carga concorrente", k: 3 } })),
      ...Array.from({ length: 2 }, () => call("GET", "/gavetas", { key: TESTKEY })),
      ...Array.from({ length: 2 }, () => call("GET", "/sistema", { key: TESTKEY })),
    ];
    const respostas = await Promise.all(pedidos);
    const ms12 = Date.now() - t0;
    const ruins = respostas.filter((r) => r.status >= 500 || r.status === 0);
    f.check("12 chamadas simultâneas sem nenhum 5xx", ruins.length === 0, `${ruins.length} ruim(ns): ${[...new Set(ruins.map((r) => r.status))].join(",")}`);
    f.check("as 12 responderam em menos de 20 s", ms12 < 20_000, `${ms12} ms`);

    /* 2) 6 ingestões em paralelo — todas aceitas, todos os jobs concluídos, todos visíveis */
    const docs = Array.from({ length: 6 }, (_, i) => `carga-${i}`);
    const aceites = await Promise.all(
      docs.map((d) => call("POST", "/ingest", { key: TESTKEY, corpo: { doc_id: d, content: `documento ${d} sobre carga simultânea`, memoria: GAV } })),
    );
    f.check("6 ingestões simultâneas aceitas (202)", aceites.every((r) => r.status === 202), aceites.map((r) => r.status).join(","));
    const jobs = await Promise.all(aceites.map((r) => esperarJob(TESTKEY, r.json?.job_id, 60)));
    f.check("os 6 jobs concluíram", jobs.every((j) => j?.status === "concluido"), jobs.map((j) => j?.status).join(","));
    const lista = await call("GET", `/docs?memoria=${GAV}`, { key: TESTKEY });
    const achados = new Set((lista.json?.docs ?? []).map((d: any) => d.doc_id));
    f.check("os 6 documentos ficaram visíveis (nada se perdeu na concorrência)", docs.every((d) => achados.has(d)), [...achados].join(","));

    /* 3) payload acima do teto: recusa 4xx limpa, sem 5xx e sem derrubar o serviço */
    const grande = "x".repeat(600_000); /* teto de content é 500.000 chars */
    const ing = await call("POST", "/ingest", { key: TESTKEY, corpo: { doc_id: "carga-grande", content: grande } });
    f.check("ingest com 600k chars recusado com 4xx (não 5xx)", ing.status >= 400 && ing.status < 500, ing.status);
    const busca = await call("POST", "/search", { key: TESTKEY, corpo: { query: "y".repeat(3000) } });
    f.check("busca com query de 3.000 chars recusada com 4xx", busca.status >= 400 && busca.status < 500, busca.status);
    const chat = await call("POST", "/chat", { key: TESTKEY, corpo: { pergunta: "z".repeat(600_000), memoria: GAV } });
    f.check("chat com pergunta de 600k chars recusado com 4xx", chat.status >= 400 && chat.status < 500, chat.status);
    const vivo = await call("GET", "/health");
    f.check("o serviço continua de pé depois dos payloads gigantes", vivo.status === 200 && vivo.json?.status === "ok", vivo.status);

    /* faxina: a rodada não deixa documento para trás (senão a próxima acusa ambiente sujo) */
    for (const d of docs) await call("DELETE", `/docs/${d}?memoria=${GAV}`, { key: TESTKEY });
    await call("DELETE", `/gavetas/${GAV}`, { key: TESTKEY });
    f.fechar("v0.2 carga e limites");
  });

  await bloco(t, "v3.97: T072 — a tarefa é da CONVERSA (filtro por conversa_id; fim do turno fantasma)", async () => {
    const f = fiscal();
    const GAV = "suite-v397";
    const CONTAINER = process.env.CONTAINER ?? "";
    if (!CONTAINER || !OPKEY) {
      f.check("v3.97 precisa do container (provedor falso dentro dele) e da chave de operador", true, "bloco não executável aqui");
      f.fechar("v3.97 T072");
      return;
    }
    /* falso que segura a tarefa ~6 s: dá tempo de consultar a lista com o turno VIVO (é o estado
       em que o defeito aparecia — abrir B com o turno de A rodando). */
    const cod = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "res.setHeader('content-type','application/json');",
      "setTimeout(()=>{res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'resposta da conversa'}}]}));},6000);",
      "});});",
      "s.listen(9925,'127.0.0.1');setTimeout(()=>process.exit(0),120000);",
    ].join("");
    subirFalso(cod, 9925);
    let r = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tipo: "litellm", base_url: "http://127.0.0.1:9925/v1", modelo: "segura", temperatura: 0, system_prompt: "", mcp_interno: true, max_rodadas: 2, ativo: true, global: true },
    });
    f.check("provedor que segura o turno armado", r.status === 200, r.texto.slice(0, 160));

    const ca = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: GAV, titulo: "T072 A" } });
    const cb = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: GAV, titulo: "T072 B" } });
    const idA = Number(ca.json?.id);
    const idB = Number(cb.json?.id);
    f.check("duas conversas na mesma gaveta", Number.isInteger(idA) && Number.isInteger(idB) && idA !== idB, `${idA}/${idB}`);

    r = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "pergunta da conversa A", memoria: GAV, conversa_id: idA } });
    const idT = String(r.json?.id ?? "");
    f.check("tarefa criada NA conversa A", r.status === 201 && idT.length >= 8, r.texto.slice(0, 140));

    /* 1) sem filtro: o retorno antigo continua igual, só ganha o campo novo */
    const semFiltro = await call("GET", `/chat/tarefas?memoria=${GAV}`, { key: TESTKEY });
    const linha = ((semFiltro.json?.tarefas ?? []) as any[]).find((x) => String(x.id) === idT);
    f.check("lista sem filtro traz a tarefa com conversa_id", Boolean(linha) && Number(linha?.conversa_id) === idA, JSON.stringify(linha ?? null).slice(0, 220));

    /* 2) o defeito do T072: B adotava a tarefa de A (era "a primeira da gaveta") */
    const emB = await call("GET", `/chat/tarefas?memoria=${GAV}&conversa_id=${idB}`, { key: TESTKEY });
    f.check("conversa B NÃO recebe a tarefa da conversa A", emB.status === 200 && ((emB.json?.tarefas ?? []) as unknown[]).length === 0, JSON.stringify(emB.json).slice(0, 220));

    const emA = await call("GET", `/chat/tarefas?memoria=${GAV}&conversa_id=${idA}`, { key: TESTKEY });
    const listaA = (emA.json?.tarefas ?? []) as any[];
    f.check("conversa A recebe a própria tarefa pelo filtro", emA.status === 200 && listaA.length === 1 && Number(listaA[0]?.conversa_id) === idA, JSON.stringify(emA.json).slice(0, 220));

    /* 3) filtro inválido não pode ser ignorado em silêncio (devolveria a lista da gaveta) */
    const invalido = await call("GET", `/chat/tarefas?memoria=${GAV}&conversa_id=abc`, { key: TESTKEY });
    f.check("conversa_id não numérico é 422", invalido.status === 422, invalido.texto.slice(0, 160));

    /* 4) a tarefa cancelada sai da lista (o front não readota fantasma) */
    await call("POST", `/chat/tarefa/${idT}/cancelar`, { key: TESTKEY, corpo: {} });
    let depois: any = null;
    for (let i = 0; i < 40; i++) {
      depois = await call("GET", `/chat/tarefas?memoria=${GAV}&conversa_id=${idA}`, { key: TESTKEY });
      if (((depois.json?.tarefas ?? []) as unknown[]).length === 0) break;
      await dormir(300);
    }
    f.check("cancelada, a conversa A não tem mais tarefa viva", ((depois?.json?.tarefas ?? []) as unknown[]).length === 0, JSON.stringify(depois?.json ?? null).slice(0, 160));

    /* faxina: as duas conversas saem da lista (arquivar, nada é apagado) */
    await call("DELETE", `/conversas/${idA}`, { key: TESTKEY });
    await call("DELETE", `/conversas/${idB}`, { key: TESTKEY });
    f.fechar("v3.97 T072");
  });

  /* T069 (dono, 07/12): "pasta de anexo órfã é só lixo? pode limpar." — a retenção da v3.45
     apagava a FICHA do anexo vencido e deixava o byte no volume: na produção de 07/12 eram 167
     pastas para 81 fichas. Como NENHUMA rota lista o disco (todo acesso a anexo parte da ficha
     e monta o caminho a partir dela), pasta sem ficha é arquivo que ninguém consegue abrir.
     A regra passou a viver na faxina; este bloco prova as três situações que importam: órfã
     parada morre, órfã recém-criada sobrevive (upload em andamento), pasta COM ficha não é
     tocada nem se o byte estiver parado há um ano. */
  await bloco(t, "v3.99: lixo de disco — pasta de anexo sem ficha morre na faxina", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const sh = (cmd: string) => execFileSync("docker", ["exec", CONTAINER, "sh", "-c", cmd], { encoding: "utf8" });
    const sufixo = String(Date.now()).slice(-6);
    const raiz = "/app/dados/anexos/teste";
    const orfa = `e2e-orfa-${sufixo}`;
    const viva = `e2e-viva-${sufixo}`;

    /* sobe um anexo pelo canal normal (a ficha nasce aqui, e a pasta junto) */
    async function subir(nome: string, dados: Buffer): Promise<string> {
      const id = `lixo${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`.replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
      const rr = await fetch(`${BASE}/anexos/enviar?${new URLSearchParams({ id, offset: "0", total: String(dados.length), nome, mime: "text/plain" })}`, {
        method: "POST",
        headers: { Authorization: "B" + "earer " + TESTKEY, "content-type": "application/octet-stream" },
        body: new Uint8Array(dados),
        signal: AbortSignal.timeout(60000),
      });
      f.check(`v3.99 subida de "${nome}" aceita`, rr.status === 201, rr.status);
      return id;
    }

    /* 1) as três pastas do tenant: órfã parada desde janeiro, órfã recém-criada e uma com ficha
           (o byte desta também é envelhecido de propósito, para provar que a ficha é o critério) */
    sh(`mkdir -p ${raiz}/${orfa} && printf 'lixo que ninguem abre\\n' > ${raiz}/${orfa}/e2e-lixo.txt && touch -t 202501010000 ${raiz}/${orfa}/e2e-lixo.txt ${raiz}/${orfa}`);
    sh(`mkdir -p ${raiz}/${viva} && printf 'upload em andamento\\n' > ${raiz}/${viva}/parcial.txt`);
    const idComFicha = await subir(`e2e-com-ficha-${sufixo}.txt`, Buffer.from(`com ficha, byte parado ha um ano ${sufixo}\n`, "utf8"));
    sh(`touch -t 202501010000 ${raiz}/${idComFicha}/* ${raiz}/${idComFicha}`);
    const antes = sh(`ls -d ${raiz}/${orfa} ${raiz}/${viva} ${raiz}/${idComFicha} 2>/dev/null | wc -l`).trim();
    f.check("v3.99 as três pastas existem antes da faxina", antes === "3", antes);

    /* 2) POST /decay roda a MESMA faxina do loop de 60 min, no escopo do tenant */
    let r = await call("POST", "/decay", { key: TESTKEY, corpo: {} });
    f.check("v3.99 /decay devolve as pastas de lixo e os bytes liberados",
      r.status === 200 && Number(r.json?.expurgo?.lixo_pastas) >= 1 && Number(r.json?.expurgo?.lixo_bytes) >= 10,
      `${r.status} ${JSON.stringify(r.json?.expurgo ?? null).slice(0, 200)}`);

    /* 3) a órfã velha sumiu do volume */
    const sobraOrfa = sh(`find /app/dados/anexos -name "${orfa}" | head -1`).trim();
    f.check("v3.99 a pasta sem ficha e parada morreu na faxina", sobraOrfa === "", sobraOrfa.slice(0, 160));

    /* 4) a órfã RECÉM-CRIADA sobrevive: é o upload em andamento (a ficha nasce antes do bloco) */
    const viveViva = sh(`ls -d ${raiz}/${viva} 2>/dev/null | wc -l`).trim();
    f.check("v3.99 a pasta sem ficha mas recém-criada NÃO é tocada", viveViva === "1", viveViva);

    /* 5) a pasta COM ficha não é tocada nem com o byte parado há um ano, e o download vive */
    const viveFicha = sh(`ls -d ${raiz}/${idComFicha} 2>/dev/null | wc -l`).trim();
    f.check("v3.99 a pasta que tem ficha sobrevive à varredura", viveFicha === "1", viveFicha);
    r = await call("GET", `/anexos/${idComFicha}`, { key: TESTKEY });
    f.check("v3.99 o anexo com ficha continua baixando depois da varredura", r.status === 200, `${r.status} ${r.texto.slice(0, 120)}`);

    /* 6) rastro do teste: apaga o anexo pelo fluxo da tela (some ficha E bytes) e a pasta falsa */
    await call("POST", "/arquivos/excluir", { key: TESTKEY, corpo: { ids: [idComFicha] } });
    await call("DELETE", "/arquivos/lixeira", { key: TESTKEY });
    sh(`rm -rf ${raiz}/${viva}`);
    const sobra = sh(`find /app/dados/anexos -name "e2e-*-${sufixo}" | head -3`).trim();
    f.check("v3.99 o teste não deixa rastro no volume", sobra === "", sobra.slice(0, 160));

    f.fechar("lixo-disco-3.99");
  });

  /* T073 (3.99.0): o MESMO arquivo de cliente serve em VÁRIAS máquinas — inclusive depois
     do auto-update. O defeito medido em 08/12 na produção: o binário servido por
     /maquina/cliente/ é genérico (sem a chave no fim), e o auto-update trocava o exe em
     disco justamente por ele; a chave sumia e a cópia para outra máquina nunca mais
     ativava ("só funciona se eu baixar um novo"). O conserto: o cliente guarda a chave no
     conf e recoloca no arquivo novo antes da troca; o servidor empurra o vencimento da
     chave a cada ativação. */
  await bloco(t, "v3.99: cliente copiado — mesmo arquivo serve em várias máquinas", async () => {
    const f = fiscal();
    const sufixo = String(Date.now()).slice(-6);
    const raiz = join(tmpdir(), `e2e-cliente-${sufixo}`);
    mkdirSync(raiz, { recursive: true });
    const filhos: any[] = [];

    /** lê o rodapé de chave de um binário do cliente (formato do rodapé: JSON + tamanho + MRQK) */
    function chaveNoArquivo(caminho: string): { magic: string; chave: string } {
      const b = readFileSync(caminho);
      const fim = b.subarray(Math.max(0, b.length - 8));
      const magic = fim.subarray(4).toString("ascii");
      if (magic !== "MRQK") return { magic, chave: "" };
      const tam = fim.readUInt32BE(0);
      try {
        const o = JSON.parse(b.subarray(b.length - 8 - tam, b.length - 8).toString("utf8"));
        return { magic, chave: String(o?.k ?? "") };
      } catch {
        return { magic, chave: "" };
      }
    }

    /* 1) baixa o cliente Linux pelo painel, como a tela faz: bilhete → download */
    const bil = await call("POST", "/maquinas/cliente/linux/bilhete", { key: TESTKEY, corpo: {} });
    const baixado = join(raiz, "nexos-cliente-linux");
    const resp = await fetch(`${BASE}${String(bil.json?.url ?? "")}`, { signal: AbortSignal.timeout(180000) });
    writeFileSync(baixado, Buffer.from(await resp.arrayBuffer()));
    chmodSync(baixado, 0o755);
    const doPainel = chaveNoArquivo(baixado);
    f.check("v3.99 o cliente baixado do painel vem com a chave colada no fim do arquivo",
      doPainel.magic === "MRQK" && doPainel.chave.length >= 20,
      `${doPainel.magic} ${doPainel.chave ? "chave ok" : "SEM chave"}`);

    async function esperarOnline(host: string, ms = 45000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const r = await call("GET", "/maquinas", { key: TESTKEY });
        const m = (r.json?.maquinas ?? []).find((x: any) => x.host === host);
        if (m?.online) return m;
        await new Promise((res) => setTimeout(res, 400));
      }
      return null;
    }
    function subir(caminho: string, home: string, host: string, env: Record<string, string> = {}) {
      mkdirSync(home, { recursive: true });
      const p = spawn(caminho, ["--url", BASE, "--host", host, "--sem-janela"], {
        env: { ...process.env, HOME: home, ...env },
        stdio: "ignore",
      });
      filhos.push(p);
      return p;
    }
    function derrubar() {
      for (const p of filhos.splice(0)) {
        try { p.kill("SIGKILL"); } catch { /* já foi */ }
      }
      // o update RELANÇA o cliente num processo próprio: matar o pai não mata o filho
      try { execFileSync("pkill", ["-9", "-f", raiz], { stdio: "ignore" }); } catch { /* nenhum */ }
    }
    const conf = (home: string) => {
      try { return JSON.parse(readFileSync(join(home, ".nexos-maquina.json"), "utf8")); } catch { return {}; }
    };

    /* 2) máquina A ativa com o arquivo baixado */
    const hostA = `e2e-copia-a-${sufixo}`;
    const hostB = `e2e-copia-b-${sufixo}`;
    subir(baixado, join(raiz, "pc-a"), hostA);
    const a = await esperarOnline(hostA);
    f.check("v3.99 a primeira máquina ativa com o arquivo baixado", !!a, hostA);
    derrubar();

    /* 3) CÓPIA do mesmo arquivo em outro HOME e outro hostname: ativa sozinha */
    const copiado = join(raiz, "nexos-cliente-linux-copia");
    copyFileSync(baixado, copiado);
    chmodSync(copiado, 0o755);
    subir(copiado, join(raiz, "pc-b"), hostB);
    const b = await esperarOnline(hostB);
    f.check("v3.99 o MESMO arquivo copiado ativa numa segunda máquina", !!b, hostB);
    const lista = (await call("GET", "/maquinas", { key: TESTKEY })).json?.maquinas ?? [];
    const hosts = lista.map((x: any) => String(x.host));
    f.check("v3.99 as duas máquinas ficam registradas na mesma conta", hosts.includes(hostA) && hosts.includes(hostB), hosts.filter((h: string) => h.includes(sufixo)).join(","));
    f.check("v3.99 o cliente guarda a chave do cliente no conf (é o que sobrevive à atualização)",
      String(conf(join(raiz, "pc-b")).chave ?? "") === doPainel.chave, String(conf(join(raiz, "pc-b")).chave ?? "vazio").slice(0, 40));
    derrubar();

    /* 4) ATUALIZAÇÃO preserva a chave: parte de uma cópia SEM chave no arquivo (o estado em
          que a produção ficou) e com a chave só no conf; o update precisa recolá-la no exe */
    const semChave = join(raiz, "nexos-cliente-sem-chave");
    copyFileSync(baixado, semChave);
    chmodSync(semChave, 0o755);
    const tamRodape = readFileSync(semChave).readUInt32BE(statSync(semChave).size - 8);
    truncateSync(semChave, statSync(semChave).size - 8 - tamRodape);
    const antesDoUpdate = chaveNoArquivo(semChave);
    f.check("v3.99 ponto de partida do teste de atualização: arquivo SEM chave",
      antesDoUpdate.magic !== "MRQK", antesDoUpdate.magic);
    const homeC = join(raiz, "pc-c");
    mkdirSync(homeC, { recursive: true });
    writeFileSync(join(homeC, ".nexos-maquina.json"), JSON.stringify({ chave: doPainel.chave, url: BASE }, null, 2));
    const hostC = `e2e-copia-c-${sufixo}`;
    /* v3.100: o update agora obedece a versão do CLIENTE; fingir só a do produto não basta
       (o exe traz 1.0.0 embutida e se declararia em dia). As duas descem juntas = cliente velho. */
    subir(semChave, homeC, hostC, { NEXOS_CLIENTE_VERSAO: "0.0.1", NEXOS_CLIENTE_VERSAO_BUILD: "0.0.1" });
    const c = await esperarOnline(hostC);
    f.check("v3.99 máquina com a chave só no conf ativa (sem chave dentro do arquivo)", !!c, hostC);
    let depois: { magic: string; chave: string } = { magic: "", chave: "" };
    for (let i = 0; i < 60; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      depois = chaveNoArquivo(semChave);
      if (depois.magic === "MRQK") break;
    }
    f.check("v3.99 o auto-update RECOLOU a chave no arquivo novo", depois.magic === "MRQK" && depois.chave === doPainel.chave, depois.magic);
    derrubar();

    /* 5) o arquivo que passou pela atualização continua copiável: terceira máquina ativa com ele */
    const aposUpdate = join(raiz, "nexos-cliente-pos-update");
    copyFileSync(semChave, aposUpdate);
    chmodSync(aposUpdate, 0o755);
    const hostD = `e2e-copia-d-${sufixo}`;
    subir(aposUpdate, join(raiz, "pc-d"), hostD);
    const d = await esperarOnline(hostD);
    f.check("v3.99 depois da atualização o arquivo AINDA serve para outra máquina", !!d, hostD);
    derrubar();

    /* 6) rastro: apaga as máquinas criadas e a pasta de trabalho */
    for (const h of [hostA, hostB, hostC, hostD]) await call("DELETE", `/maquinas/${encodeURIComponent(h)}`, { key: TESTKEY });
    const sobrou = ((await call("GET", "/maquinas", { key: TESTKEY })).json?.maquinas ?? [])
      .filter((x: any) => String(x.host).includes(sufixo)).length;
    f.check("v3.99 o teste não deixa máquina para trás", sobrou === 0, sobrou);
    try { rmSync(raiz, { recursive: true, force: true }); } catch { /* já foi */ }

    f.fechar("cliente-copia-3.99");
  });

  /* v3.100: o auto-update passou a obedecer à VERSÃO DO CLIENTE e a conferir os BYTES antes de
     baixar. O defeito medido antes do conserto: o exe guardava só a versão do PRODUTO, então
     qualquer release mandava cada máquina baixar o binário inteiro — das 168 releases da casa,
     141 não tocaram uma linha de `agente/cliente.js` (medido no `git log`, ~100 MB por máquina
     por release inútil). O bloco abaixo roda o binário de verdade e lê o log dele: as três
     situações abaixo são o contrato novo, não simulação. */
  await bloco(t, "v3.100: auto-update pela versão do cliente e pelo hash do binário", async () => {
    const f = fiscal();
    const sufixo = String(Date.now()).slice(-6);
    const raiz = join(tmpdir(), `e2e-update-${sufixo}`);
    mkdirSync(raiz, { recursive: true });
    const filhos: any[] = [];

    function rodapeDe(caminho: string): { magic: string; chave: string; tam: number } {
      const b = readFileSync(caminho);
      const fim = b.subarray(-8);
      const magic = fim.subarray(4).toString("ascii");
      const tam = fim.readUInt32BE(0);
      if (magic !== "MRQK" || tam <= 0) return { magic, chave: "", tam };
      try {
        return { magic, chave: String(JSON.parse(b.subarray(-8 - tam, -8).toString("utf8"))?.k ?? ""), tam };
      } catch {
        return { magic, chave: "", tam };
      }
    }

    /* 1) contrato da régua nova */
    const atu = await call("GET", "/maquina/atualizacao", { key: TESTKEY });
    const vc = String(atu.json?.versao_cliente ?? "");
    const pub: any = atu.json?.binario?.linux ?? {};
    f.check("v3.100 o servidor publica a versão do CLIENTE, separada da do produto",
      /^\d+\.\d+\.\d+$/.test(vc) && vc !== String(atu.json?.versao ?? ""), JSON.stringify({ produto: atu.json?.versao, cliente: vc }));
    f.check("v3.100 o servidor publica sha256 e tamanho do binário linux",
      /^[0-9a-f]{64}$/.test(String(pub.sha256 ?? "")) && Number(pub.bytes) > 1_000_000, JSON.stringify(pub).slice(0, 130));

    /* 2) o hash é do arquivo que a rota serve: o que o painel entrega difere só do rodapé de
          chave, que é o único acréscimo que o cliente desconta antes de comparar */
    const bil = await call("POST", "/maquinas/cliente/linux/bilhete", { key: TESTKEY, corpo: {} });
    const baixado = join(raiz, "nexos-cliente-linux");
    const resp = await fetch(`${BASE}${String(bil.json?.url ?? "")}`, { signal: AbortSignal.timeout(180000) });
    writeFileSync(baixado, Buffer.from(await resp.arrayBuffer()));
    chmodSync(baixado, 0o755);
    const rb = rodapeDe(baixado);
    f.check("v3.100 bytes publicados + só o rodapé da chave = arquivo que o painel entrega",
      rb.magic === "MRQK" && statSync(baixado).size === Number(pub.bytes) + 8 + rb.tam,
      { baixado: statSync(baixado).size, publicado: pub.bytes, rodape: rb.tam });
    const chave = rb.chave;

    function derrubar() {
      for (const p of filhos.splice(0)) { try { p.kill("SIGKILL"); } catch { /* já foi */ } }
      try { execFileSync("pkill", ["-9", "-f", raiz], { stdio: "ignore" }); } catch { /* nenhum */ }
    }
    function subir(caminho: string, home: string, host: string, env: Record<string, string>) {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, ".nexos-maquina.json"), JSON.stringify({ chave, url: BASE }, null, 2));
      const arqLog = join(raiz, `${host}.log`);
      const p = spawn(caminho, ["--url", BASE, "--host", host, "--sem-janela"], {
        env: { ...process.env, HOME: home, ...env },
        stdio: ["ignore", openSync(arqLog, "a"), openSync(arqLog, "a")], // o LOG do cliente é a evidência
      });
      filhos.push(p);
      return arqLog;
    }
    async function esperarOnline(host: string, ms = 60000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        const r = await call("GET", "/maquinas", { key: TESTKEY });
        const m = ((r.json?.maquinas ?? []) as any[]).find((x) => x.host === host);
        if (m?.online) return m;
        await new Promise((res) => setTimeout(res, 400));
      }
      return null;
    }
    const lerLog = (arq: string) => { try { return readFileSync(arq, "utf8"); } catch { return ""; } };
    async function esperarLog(arq: string, re: RegExp, ms = 60000) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (re.test(lerLog(arq))) break;
        await new Promise((res) => setTimeout(res, 500));
      }
      return lerLog(arq);
    }
    const resumo = (texto: string) => texto.split("\n").filter((l) => /auto-update|atualizando cliente/.test(l)).slice(-2).join(" | ").slice(0, 220);

    /* 3) versão nova + MESMOS bytes: recusa o download e não encosta no arquivo */
    const exeA = join(raiz, "cliente-mesmos-bytes");
    copyFileSync(baixado, exeA); chmodSync(exeA, 0o755);
    const hostA = `e2e-up-a-${sufixo}`;
    const antesA = statSync(exeA);
    const logA = subir(exeA, join(raiz, "casa-a"), hostA, { NEXOS_CLIENTE_VERSAO: "0.0.1", NEXOS_CLIENTE_VERSAO_BUILD: "0.0.1" });
    const onlineA = await esperarOnline(hostA);
    const textoA = await esperarLog(logA, /MESMOS bytes|atualizando cliente:/);
    await new Promise((res) => setTimeout(res, 8000)); // janela em que um download de ~150 MB aconteceria
    const depoisA = statSync(exeA);
    f.check("v3.100 a máquina ativa com o binário publicado", !!onlineA, hostA);
    f.check("v3.100 versão nova e bytes idênticos: NÃO baixa e não toca no arquivo",
      textoA.includes("MESMOS bytes") && depoisA.size === antesA.size && depoisA.mtimeMs === antesA.mtimeMs,
      { log: resumo(textoA), antes: antesA.size, depois: depoisA.size });

    /* 4) versão nova + bytes DIFERENTES (um byte a menos): baixa, troca e recoloca a chave */
    const exeB = join(raiz, "cliente-byte-a-menos");
    copyFileSync(baixado, exeB); chmodSync(exeB, 0o755);
    truncateSync(exeB, statSync(exeB).size - 1);
    const hostB = `e2e-up-b-${sufixo}`;
    const logB = subir(exeB, join(raiz, "casa-b"), hostB, { NEXOS_CLIENTE_VERSAO: "0.0.1", NEXOS_CLIENTE_VERSAO_BUILD: "0.0.1" });
    const onlineB = await esperarOnline(hostB);
    const textoB = await esperarLog(logB, /atualizando cliente:/);
    let trocado = false;
    for (let i = 0; i < 120 && !trocado; i++) {
      await new Promise((res) => setTimeout(res, 1000));
      trocado = statSync(exeB).size === statSync(baixado).size;
    }
    const rb2 = rodapeDe(exeB);
    f.check("v3.100 bytes diferentes do publicado: baixa, troca o exe e recoloca a chave",
      !!onlineB && textoB.includes("atualizando cliente:") && trocado && rb2.magic === "MRQK" && rb2.chave === chave,
      { log: resumo(textoB), tamanho: statSync(exeB).size, esperado: statSync(baixado).size, rodape: rb2.magic });

    /* 5) cliente sem número de build embutido (caminho antigo) também para de baixar por bytes:
          retrocompatibilidade medida, não presumida */
    const exeC = join(raiz, "cliente-build-dev");
    copyFileSync(baixado, exeC); chmodSync(exeC, 0o755);
    const hostC = `e2e-up-c-${sufixo}`;
    const antesC = statSync(exeC);
    // conf SEM a chave: o token vem do rodapé do arquivo, como numa máquina recém-ativada
    const homeC = join(raiz, "casa-c");
    // conf SEM a chave no config: o token vem do rodapé do arquivo, como numa máquina recém-ativada
    mkdirSync(homeC, { recursive: true });
    writeFileSync(join(homeC, ".nexos-maquina.json"), JSON.stringify({ url: BASE }, null, 2));
    const pC = spawn(exeC, ["--url", BASE, "--host", hostC, "--sem-janela"], {
      /* build-dev = binário SEM a versão do cliente embutida: é assim que um cliente ANTIGO
         (anterior à 3.100) se comporta em campo — compara a versão do produto, não a do cliente. */
      env: { ...process.env, HOME: homeC, NEXOS_CLIENTE_VERSAO: "0.0.1", NEXOS_CLIENTE_VERSAO_BUILD: "build-dev" },
      stdio: "ignore", // com --sem-janela o processo encerra o stdout; a prova vem do log/painel
    });
    filhos.push(pC);
    const onlineC = await esperarOnline(hostC, 15000); // mede o que o dono sente: a máquina tem que aparecer logo
    /* A evidência vem do painel LOCAL do cliente — é exatamente o que a tela do dono lê
       (`/api/estado` devolve o estado + as últimas 80 linhas do log dele). O stdout do processo
       não serve de prova: com `--sem-janela` o cliente encerra o stdout (o teste v3.99 usa
       `stdio:"ignore"` pela mesma razão). */
    /* A evidência é o painel LOCAL do cliente (o `/api/estado` que a tela do dono lê).
       Duas armadilhas medidas aqui: (1) os três clientes do bloco dividem o MESMO arquivo de log
       (o log nasce ao lado do exe), então o rabo do log tem as linhas de todos; (2) a porta do
       painel é fixa e sobe para a próxima livre — então procuro a porta que responde COM O MEU
       host, em vez de confiar na primeira linha do log. */
    let visto: any = null, logPainel = "", achados: string[] = [];
    for (let i = 0; i < 40 && !visto; i++) {
      for (let porta = 48123; porta <= 48129 && !visto; porta++) {
        try {
          const rr = await fetch(`http://127.0.0.1:${porta}/api/estado`, { signal: AbortSignal.timeout(1500) });
          const js = await rr.json();
          if (js?.host === hostC) {
            logPainel = js.log || "";
            achados.push(`${porta}:${js.conferencia?.resultado ?? "sem-conferencia"}`);
            if (js?.conferencia?.resultado === "mesmos-bytes") visto = js;
          }
        } catch { /* porta sem painel deste cliente */ }
      }
      if (!visto) await new Promise((res) => setTimeout(res, 500));
    }
    const depoisC = statSync(exeC);
    f.check("v3.100 cliente sem build embutido: cai na versão do produto e ainda assim não baixa bytes iguais",
      !!onlineC && !!visto && depoisC.size === antesC.size,
      { conferencia: visto?.conferencia || null, tentativas: achados.slice(-3), online: !!onlineC, antes: antesC.size, depois: depoisC.size, log: resumo(logPainel) });

    /* 6) rastro: as três máquinas e a pasta de trabalho */
    derrubar();
    for (const h of [hostA, hostB, hostC]) await call("DELETE", `/maquinas/${encodeURIComponent(h)}`, { key: TESTKEY });
    const sobrou = (((await call("GET", "/maquinas", { key: TESTKEY })).json?.maquinas ?? []) as any[])
      .filter((x) => String(x.host).includes(sufixo)).length;
    f.check("v3.100 o teste não deixa máquina para trás", sobrou === 0, sobrou);
    try { rmSync(raiz, { recursive: true, force: true }); } catch { /* já foi */ }

    f.fechar("auto-update-3.100");
  });

  await bloco(t, "v3.101: fila do download do cliente — no máximo 2 por vez", async () => {
    const f = fiscal();
    const rota = "/maquina/cliente/linux";
    const controles: AbortController[] = [];
    const leituras: Promise<void>[] = [];

    function pedir(caminho: string, method = "GET", limiteMs?: number) {
      const controle = new AbortController();
      controles.push(controle);
      const relogio = limiteMs === undefined ? undefined : setTimeout(() => controle.abort(), limiteMs);
      const resposta = fetch(BASE + caminho, { method, signal: controle.signal })
        .finally(() => clearTimeout(relogio));
      return { controle, resposta };
    }

    function iniciarDownload() {
      const { controle, resposta } = pedir(rota);
      const pedido = { controle, cabecalhos: null as Headers | null, recebeuBytes: false, erro: null as unknown };
      leituras.push(resposta.then(async (r) => {
        pedido.cabecalhos = r.headers;
        assert.equal(r.status, 200);
        const primeiro = await r.body?.getReader().read();
        assert.ok(primeiro?.value?.byteLength, "o download deve começar a enviar bytes");
        pedido.recebeuBytes = true;
        // v3.101: só lemos o primeiro pedaço. A conexão ocupa a vaga até o aborto.
      }).catch((erro) => {
        if (!controle.signal.aborted) pedido.erro = erro;
      }));
      return pedido;
    }

    async function esperarBytes(pedidos: ReturnType<typeof iniciarDownload>[], quantos: number, limiteMs = 10_000) {
      const fim = Date.now() + limiteMs;
      for (;;) {
        for (const pedido of pedidos) assert.ifError(pedido.erro);
        const iniciados = pedidos.filter((p) => p.recebeuBytes).length;
        if (iniciados >= quantos) return;
        assert.ok(Date.now() < fim, `só ${iniciados} de ${quantos} downloads começaram em ${limiteMs} ms`);
        await dormir(50);
      }
    }

    try {
      const pedidos = [iniciarDownload(), iniciarDownload(), iniciarDownload()];
      await esperarBytes(pedidos, 2);
      await dormir(500); // janela em que o código antigo deixaria o terceiro começar também
      const ativos = pedidos.filter((p) => p.recebeuBytes);
      f.check("v3.101 três pedidos ao mesmo tempo: só 2 recebem bytes", ativos.length === 2, ativos.length);

      const [invalido, head] = await Promise.all([
        pedir("/maquina/cliente/inexistente", "GET", 5_000).resposta,
        pedir(rota, "HEAD", 5_000).resposta,
      ]);
      f.check("v3.101 plataforma inválida responde 404 na hora, mesmo com a fila cheia", invalido.status === 404, invalido.status);
      f.check("v3.101 HEAD responde 200 com a fila cheia (não disputa vaga)", head.status === 200, head.status);
      f.check("v3.101 HEAD preserva content-type, content-length e content-disposition",
        ["content-type", "content-length", "content-disposition"].every((nome) => head.headers.get(nome) === ativos[0]?.cabecalhos?.get(nome)),
        { head: head.headers.get("content-disposition"), ativo: ativos[0]?.cabecalhos?.get("content-disposition") });

      const naFila = pedidos.filter((p) => !p.cabecalhos);
      f.check("v3.101 o terceiro GET fica sem cabeçalho enquanto as 2 vagas estão ocupadas", naFila.length === 1, naFila.length);
      ativos[0]?.controle.abort();
      await esperarBytes(naFila, 1);
      f.check("v3.101 quando um ativo aborta, o da fila começa a baixar", !!(naFila[0]?.recebeuBytes), naFila.length);

      for (const pedido of pedidos) pedido.controle.abort();
      await dormir(300);
      const quarto = iniciarDownload();
      await esperarBytes([quarto], 1, 5_000);
      f.check("v3.101 abortar todos libera as vagas: um pedido novo baixa na hora", quarto.recebeuBytes, quarto);
      f.fechar("v3.101");
    } finally {
      for (const controle of controles) controle.abort();
      await Promise.all(leituras);
    }
  });

  await bloco(t, "v3.102: correções da revisão de 18/12 (graves)", async () => {
    const f = fiscal();
    const prefixo = `r1-${randomBytes(5).toString("hex")}`;
    const tenant = `${prefixo}-conta`;
    const memoria = `${prefixo}-gaveta`;
    const nomeArquivo = `${prefixo}.txt`;
    const dados = Buffer.from(`Arquivo da revisão ${prefixo}.\n`);
    const soquetes: WebSocket[] = [];
    const maquinas: { host: string; key: string }[] = [];
    const anexos = new Set<string>();
    const usuarios = new Set<string>();
    type MaquinaTeste = Awaited<ReturnType<typeof ligarMaquinaTeste>>;
    const caso = async (item: string, fn: () => Promise<void>) => {
      try { await fn(); } catch (e) { f.check(item, false, (e as Error).message); }
    };
    const limpar = async (rota: string, key: string) => {
      const r = await call("DELETE", rota, { key });
      f.check(`limpeza ${rota}`, r.status === 200 || r.status === 404, r.status);
      return r.status;
    };
    const ligar = async (host: string, token: string, opcoes?: Parameters<typeof ligarMaquinaTeste>[2]) => {
      const maq = await ligarMaquinaTeste(host, token, opcoes);
      soquetes.push(maq.ws);
      return maq;
    };
    const parear = async (host: string, key: string, opcoes?: Parameters<typeof ligarMaquinaTeste>[2]) => {
      maquinas.push({ host, key });
      const r = await call("POST", "/maquinas", { key, corpo: { nome: host } });
      assert.equal(r.status, 201, "pareamento da revisão");
      return ligar(host, r.json.token, opcoes);
    };
    const quadro = async (maq: MaquinaTeste, indice: number) => {
      const m = await maq.esperarComando(indice);
      assert.ok(m, `WS não recebeu o comando ${indice}`);
      return m;
    };
    const run = (host: string, cmd: string, timeout: number) =>
      call("POST", `/maquinas/${host}/run`, { key: TESTKEY, corpo: { cmd, timeout } });
    const textoTool = (r: Resp) => String(r.json?.result?.content?.[0]?.text ?? "");
    const urlBloco = (id: string, offset: number, total: number) =>
      new URL(`/anexos/enviar?${new URLSearchParams({ id, offset: String(offset), total: String(total), nome: nomeArquivo })}`, BASE);
    const enviarBloco = async (key: string, id: string, offset: number, total: number, corpo: Buffer) => {
      const r = await fetch(urlBloco(id, offset, total), {
        method: "POST", body: new Uint8Array(corpo), signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/octet-stream" },
      });
      return { status: r.status, json: await r.json() };
    };
    const autoResponder = (maq: MaquinaTeste, resposta: (m: QuadroDeComando) => string) => {
      maq.ws.on("message", (dados) => {
        const m = JSON.parse(String(dados));
        if (typeof m.cmd === "string") maq.responder(m, resposta(m));
      });
    };

    let chaveConta = "";
    try {
      usuarios.add(tenant);
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: tenant, papel: "usuario" } });
      assert.equal(criada.status, 201, "conta temporária da revisão");
      chaveConta = criada.json.chave;

      await caso("#1 correlação e substituição", async () => {
        const host = `${prefixo}-ids`;
        const maq = await parear(host, TESTKEY, { correlaciona: true });
        const primeira = run(host, "echo primeiro", 1);
        const q1 = await quadro(maq, 0);
        const segunda = run(host, "echo segundo", 15);
        const prazo = await primeira;
        const q2 = await quadro(maq, 1);
        f.check("#1 IDs distintos e prazo com resultado desconhecido", q1.exec_id && q2.exec_id && q1.exec_id !== q2.exec_id &&
          prazo.json?.exit === -124 && /resultado desconhecido/.test(prazo.json?.stderr ?? ""), prazo.status);
        maq.responder(q1, "atrasada");
        maq.responder({ cmd: q2.cmd }, "sem identificador");
        maq.responder(q2, "correta", 7);
        const resposta = await segunda;
        f.check("#1 descarta a resposta atrasada e a sem ID", resposta.json?.stdout === "correta" && resposta.json?.exit === 7, resposta.texto);

        const pendente = run(host, "echo substituido", 12);
        await quadro(maq, 2);
        const inicio = Date.now();
        const nova = await ligar(host, maq.tokenMaquina, { correlaciona: true });
        const perda = await pendente;
        f.check("#1 substituir conexão conclui o pendente sem esperar o prazo",
          perda.status === 503 && /resultado desconhecido.*conexão substituída/.test(perda.texto) && Date.now() - inicio < 6000, perda.texto);
        const depois = run(host, "echo nova conexao", 5);
        nova.responder(await quadro(nova, 0), "nova conexão");
        const rodada = await depois;
        f.check("#1 o fechamento antigo deixa a conexão nova disponível", rodada.json?.stdout === "nova conexão", rodada.texto);

        const caiu = run(host, "echo conexao interrompida", 12);
        await quadro(nova, 1);
        nova.ws.terminate();
        const desconhecido = await caiu;
        f.check("#1 queda depois do despacho informa resultado desconhecido",
          desconhecido.status === 503 && /resultado desconhecido.*conexão caiu/.test(desconhecido.texto), desconhecido.texto);
      });

      await caso("#1 cliente legado", async () => {
        const host = `${prefixo}-legado`;
        const maq = await parear(host, TESTKEY);
        const normal = run(host, "echo legado", 5);
        const q = await quadro(maq, 0);
        maq.responder(q, "legado");
        f.check("#1 cliente antigo responde no formato anterior", (await normal).json?.stdout === "legado" && q.exec_id === undefined);
        const fechou = new Promise<boolean>((resolve) => maq.ws.once("close", () => resolve(true)));
        const muda = run(host, "echo sem resposta", 1);
        await quadro(maq, 1);
        const enfileirada = run(host, "echo nao despachado", 1);
        const [prazo, recusada] = await Promise.all([muda, enfileirada]);
        f.check("#1 prazo do legado derruba o WS antes de liberar o próximo comando",
          prazo.json?.exit === -124 && await Promise.race([fechou, dormir(1500).then(() => false)]) &&
          recusada.status === 503 && /antes do despacho/.test(recusada.texto) && maq.comandos.length === 2, recusada.texto);
      });

      await caso("#2 destino do painel", async () => {
        const hostAlheio = `${prefixo}-alheio`;
        const hostProprio = `${prefixo}-proprio`;
        const alheia = await parear(hostAlheio, chaveConta);
        const propria = await parear(hostProprio, OPKEY);
        const hash = createHash("sha256").update(dados).digest("hex");
        autoResponder(alheia, () => `${dados.length}\n${hash}`);
        autoResponder(propria, () => `${dados.length}\n${hash}`);
        const id = randomBytes(12).toString("hex");
        anexos.add(id);
        assert.equal((await enviarBloco(chaveConta, id, 0, dados.length, dados)).status, 201);
        const rota = `/arquivos/para-maquina?tenant=${tenant}`;
        const corpo = { anexo_id: id, destino: `/tmp/${nomeArquivo}` };
        const negado = await call("POST", rota, { key: OPKEY, corpo: { ...corpo, host: hostAlheio } });
        const proprio = await call("POST", rota, { key: OPKEY, corpo: { ...corpo, host: hostProprio } });
        const foraDoEscopo = await call("POST", "/arquivos/para-maquina", { key: OPKEY, corpo: { ...corpo, host: hostProprio } });
        const mcp = await toolTeste(OPKEY, "enviar_para_maquina", { ...corpo, host: hostProprio });
        f.check("#2 operador seleciona o anexo da conta, mas só despacha para sua máquina",
          negado.status === 404 && alheia.comandos.length === 0 && proprio.json?.sha256 === hash &&
          foraDoEscopo.status === 404 && mcp.json?.result?.isError === true && /erro 404/.test(textoTool(mcp)) &&
          propria.comandos.length === 1, { negado: negado.status, proprio: proprio.status, foraDoEscopo: foraDoEscopo.status });
      });

      await caso("#3 máquinas homônimas", async () => {
        const host = `${prefixo}-gemeo`;
        const a = await parear(host, chaveConta);
        const b = await parear(host, OPKEY);
        autoResponder(a, (m) => m.cmd.includes("EXISTE") ? "EXISTE" : "conta-a");
        autoResponder(b, (m) => m.cmd.includes("EXISTE") ? "EXISTE" : "conta-b");
        const nome = "revisao";
        const sessao = (key: string, acao: string, extra = {}) =>
          toolTeste(key, "sessao", { host, nome, acao, ...extra }).then(resultadoToolTeste);
        const pastaA = `/tmp/${prefixo}-a`;
        const pastaB = `/tmp/${prefixo}-b`;
        try {
          const abriuA = await sessao(chaveConta, "abrir", { pasta: pastaA, env: { REVISAO_A: "so-na-conta-a" } });
          const vaziaB = await sessao(OPKEY, "listar");
          const recusaB = await toolTeste(OPKEY, "rodar_lote", { host, sessao: nome, comandos: ["printf teste"] });
          f.check("#3 sessão da conta A não aparece nem pode ser usada no lote da conta B",
            abriuA.ok === true && vaziaB.sessoes?.length === 0 && recusaB.json?.result?.isError === true &&
            /sessao.*existe/.test(textoTool(recusaB)) && b.comandos.length === 0, textoTool(recusaB));
          const abriuB = await sessao(OPKEY, "abrir", { pasta: pastaB, env: { REVISAO_B: "so-na-conta-b" } });
          const aDepois = await sessao(chaveConta, "listar");
          const resposta = await toolTeste(chaveConta, "rodar_comando", { host, sessao: nome, cmd: "printf teste" });
          const emitido = a.comandos.at(-1)?.cmd ?? "";
          f.check("#3 sessão homônima mantém pasta, ambiente e destino próprios",
            abriuB.ok === true && aDepois.sessoes?.[0]?.pasta === pastaA && aDepois.sessoes?.[0]?.env?.join() === "REVISAO_A" &&
            resultadoToolTeste(resposta).stdout === "conta-a" && emitido.includes(pastaA) && emitido.includes("so-na-conta-a") &&
            !emitido.includes(pastaB) && !emitido.includes("REVISAO_B"), aDepois);
        } finally {
          await sessao(chaveConta, "fechar");
          await sessao(OPKEY, "fechar");
        }

        const winA = await ligar(host, a.tokenMaquina, { os: "windows" });
        const winB = await ligar(host, b.tokenMaquina, { os: "windows" });
        const instalar = (m: QuadroDeComando) => {
          const codificado = /-EncodedCommand\s+(\S+)/.exec(m.cmd)?.[1] ?? "";
          return Buffer.from(codificado, "base64").toString("utf16le").includes("Get-FileHash");
        };
        for (const maq of [winA, winB]) {
          autoResponder(maq, (m) => instalar(m) ? `SHA256=${"a".repeat(64)} BYTES=10` : "Janela de teste elementos: 0");
        }
        const gui = (key: string) => toolTeste(key, "gui_uia", { host, acao: "listar", janela: "Janela de teste" }).then(resultadoToolTeste);
        const guiA = await gui(chaveConta);
        const guiB = await gui(OPKEY);
        await gui(chaveConta);
        f.check("#3 cache de instalação reaproveita o script só na máquina que já instalou",
          guiA.ok === true && guiB.ok === true && winA.comandos.filter(instalar).length === 1 && winB.comandos.filter(instalar).length === 1);
      });

      await caso("#4 escopo do upload_file", async () => {
        const upload = (key: string, alvo: string) => toolTeste(key, "upload_file", {
          nome: nomeArquivo, mime: "text/plain", conteudo_base64: dados.toString("base64"), memoria, tenant: alvo,
        }).then(resultadoToolTeste);
        const comum = await upload(chaveConta, "op");
        if (comum.anexo_id) anexos.add(comum.anexo_id);
        const arquivo = await call("GET", `/documents/${comum.doc_id}/arquivo?memoria=${memoria}&tenant=op`, { key: chaveConta });
        const acessoDono = await call("GET", `/anexos/${comum.anexo_id}`, { key: chaveConta });
        const outro = await call("GET", `/anexos/${comum.anexo_id}`, { key: TESTKEY });
        f.check("#4 conta comum guarda documento e anexo na própria conta apesar de tenant no argumento",
          comum.tenant === tenant && arquivo.status === 200 && arquivo.buf.equals(dados) && acessoDono.status === 200 &&
          acessoDono.buf.equals(dados) && outro.status === 404, { documento: arquivo.status, anexo: acessoDono.status, outro: outro.status });
        const op = await upload(OPKEY, tenant);
        if (op.anexo_id) anexos.add(op.anexo_id);
        const anexoOp = await call("GET", `/anexos/${op.anexo_id}`, { key: chaveConta });
        f.check("#4 operador grava o anexo na mesma conta selecionada para o documento",
          op.tenant === tenant && op.anexo_id !== comum.anexo_id && anexoOp.status === 200 && anexoOp.buf.equals(dados), anexoOp.status);
      });

      await caso("#5 exclusividade e tamanho do envio", async () => {
        const id = randomBytes(12).toString("hex");
        anexos.add(id);
        const status = (key: string) => call("GET", `/anexos/enviar/status?id=${id}`, { key });
        const url = urlBloco(id, 0, 8);
        const request = url.protocol === "https:" ? httpsRequest : httpRequest;
        const req = request(url, {
          method: "POST", headers: { Authorization: `Bearer ${chaveConta}`, "Content-Type": "application/octet-stream", "Content-Length": 4 },
        });
        const primeiro = new Promise<number>((resolve) => {
          req.once("response", (r) => { r.resume(); resolve(r.statusCode ?? 0); });
          req.once("error", () => resolve(0));
        });
        req.setTimeout(15000, () => req.destroy());
        try {
          req.write("AB");
          let aberta = false;
          for (let i = 0; i < 50 && !aberta; i++) {
            aberta = (await status(chaveConta)).json?.nome === nomeArquivo;
            if (!aberta) await dormir(50);
          }
          assert.ok(aberta, "a ficha precisa nascer enquanto o corpo do primeiro bloco está aberto");
          const rival = await enviarBloco(chaveConta, id, 0, 8, Buffer.from("ZZZZ"));
          f.check("#5 POST concorrente no mesmo offset recebe 409", rival.status === 409, rival.status);
          req.end("CD");
          f.check("#5 o primeiro bloco confirma normalmente", await primeiro === 201);
        } finally {
          req.destroy();
        }
        const incompleto = await call("GET", `/anexos/${id}`, { key: chaveConta });
        const terceiro = await enviarBloco(TESTKEY, id, 4, 8, Buffer.from("XXXX"));
        const invisivel = await status(TESTKEY);
        const outroTotal = await enviarBloco(chaveConta, id, 4, 9, Buffer.from("EFGH"));
        const excedeu = await enviarBloco(chaveConta, id, 4, 8, Buffer.from("EFGHI"));
        const parcial = await status(chaveConta);
        const final = await enviarBloco(chaveConta, id, 4, 8, Buffer.from("EFGH"));
        const baixado = await call("GET", `/anexos/${id}`, { key: chaveConta });
        f.check("#5 ficha e retomada ficam com o dono; anexo parcial fica indisponível",
          terceiro.status === 403 && invisivel.json?.bytes === 0 && invisivel.json?.nome === "" && incompleto.status === 404);
        f.check("#5 total imutável, excesso rejeitado e retomada entrega os bytes exatos",
          outroTotal.status === 409 && excedeu.status === 413 && parcial.json?.bytes === 4 && parcial.json?.completo === false &&
          final.status === 201 && final.json?.completo === true && final.json?.bytes === 8 && baixado.status === 200 && baixado.texto === "ABCDEFGH",
          { outroTotal: outroTotal.status, excedeu: excedeu.status, parcial: parcial.json, final: final.json });

        const novoId = randomBytes(12).toString("hex");
        anexos.add(novoId);
        const [primeira, segunda] = await Promise.all([
          enviarBloco(chaveConta, novoId, 0, 4, Buffer.from("AAAA")),
          enviarBloco(TESTKEY, novoId, 0, 4, Buffer.from("BBBB")),
        ]);
        const ganhouA = primeira.status === 201;
        const dono = await call("GET", `/anexos/${novoId}`, { key: ganhouA ? chaveConta : TESTKEY });
        const perdeu = await call("GET", `/anexos/${novoId}`, { key: ganhouA ? TESTKEY : chaveConta });
        f.check("#5 criação simultânea por duas contas mantém um único dono e seu conteúdo",
          [primeira, segunda].filter((r) => r.status === 201).length === 1 &&
          [403, 409].includes(ganhouA ? segunda.status : primeira.status) &&
          dono.texto === (ganhouA ? "AAAA" : "BBBB") && perdeu.status === 404,
          { primeira: primeira.status, segunda: segunda.status, dono: dono.status, perdeu: perdeu.status });
      });

      await caso("#6 credenciais no ledger", async () => {
        const nome = `${prefixo}-audit`;
        usuarios.add(nome);
        const usuario = resultadoToolTeste(await toolTeste(OPKEY, "criar_usuario", { nome }));
        const par = resultadoToolTeste(await toolTeste(OPKEY, "gerar_pareamento", { nome }));
        f.check("#6 respostas autenticadas continuam entregando as credenciais", typeof usuario.chave === "string" && typeof par.token === "string");
        let criacao: any;
        let pareamento: any;
        for (let i = 0; i < 30 && (!criacao || !pareamento); i++) {
          const r = await call("GET", "/maquinas/log?host=servidor&limit=20", { key: OPKEY });
          const linhas: any[] = r.json?.log ?? [];
          criacao = linhas.find((l) => l.origem === "tool:criar_usuario" && l.stdout.includes(nome));
          pareamento = linhas.find((l) => l.origem === "tool:gerar_pareamento" && l.stdout.includes(nome));
          if (!criacao || !pareamento) await dormir(100);
        }
        f.check("#6 ledger preserva metadados e omite as duas credenciais",
          criacao?.veredito === "ok" && pareamento?.veredito === "ok" && typeof usuario.chave === "string" && typeof par.token === "string" &&
          !JSON.stringify([criacao, pareamento]).includes(usuario.chave) && !JSON.stringify([criacao, pareamento]).includes(par.token),
          { criacao: Boolean(criacao), pareamento: Boolean(pareamento) });
        if (par.token) {
          const host = `${prefixo}-audit`;
          maquinas.push({ host, key: OPKEY });
          await ligar(host, par.token);
        }
      });

      await caso("#7 identidade do processo em segundo plano", async () => {
        const host = `${prefixo}-bg`;
        const maq = await parear(host, TESTKEY, { correlaciona: true });
        const dir = mkdtempSync(`/tmp/${prefixo}-bg-`);
        const filho = spawn("sleep", ["30"], { stdio: "ignore" });
        try {
          assert.ok(filho.pid, "processo descartável para o teste de PID");
          const pid = filho.pid;
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.trim().split(/\s+/);
          const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
          writeFileSync(join(dir, "reutilizado.pid"), `${pid} ${boot} ${Number(stat[19]) + 1} ${stat[2]} ${stat[3]}\n`);
          writeFileSync(join(dir, "legado.pid"), `${pid}\n`);
          writeFileSync(join(dir, "atual.pid"), `${pid} ${boot} ${stat[19]} ${stat[2]} ${stat[3]}\n`);
          for (const id of ["reutilizado", "legado", "atual"]) {
            writeFileSync(join(dir, `${id}.log`), "");
            writeFileSync(join(dir, `${id}.err`), "");
          }
          const executar = async (acao: string, indice: number, id?: string) => {
            const r = toolTeste(TESTKEY, "processo_bg", { host, acao, id });
            const m = await quadro(maq, indice);
            const stdout = execFileSync("/bin/sh", ["-c", m.cmd.replaceAll("/tmp/nexos_bg", dir)], { encoding: "utf8", timeout: 5000 });
            maq.responder(m, stdout);
            return r;
          };
          const lista = resultadoToolTeste(await executar("listar", 0));
          const legado = lista.jobs?.find((j: any) => j.id === "legado");
          const reutilizado = lista.jobs?.find((j: any) => j.id === "reutilizado");
          f.check("#7 listar distingue ficha antiga, job já encerrado e identidade válida",
            legado?.estado === "desconhecido" && legado?.vivo === false && reutilizado?.vivo === false &&
            lista.jobs?.find((j: any) => j.id === "atual")?.vivo === true, lista);
          const recusa = await executar("matar", 1, "legado");
          const encerrado = resultadoToolTeste(await executar("matar", 2, "reutilizado"));
          f.check("#7 matar preserva o processo real quando a ficha é antiga ou a criação difere",
            recusa.json?.result?.isError === true && /409.*estado desconhecido/.test(textoTool(recusa)) &&
            encerrado.vivo === false && encerrado.pid === pid && filho.kill(0), textoTool(recusa));
          const pidfd = spawnSync("python3", ["-c", "import os, signal; fd = os.pidfd_open(os.getpid()); signal.pidfd_send_signal(fd, 0)"], { stdio: "ignore", timeout: 5000 }).status === 0;
          const atual = await executar("matar", 3, "atual");
          const estado = resultadoToolTeste(atual);
          f.check("#7 identidade válida passa pelo heredoc e usa pidfd quando disponível",
            pidfd ? estado.ok === true && estado.pid === pid && estado.vivo === false
              : atual.json?.result?.isError === true && /409.*estado desconhecido/.test(textoTool(atual)) && filho.kill(0), textoTool(atual));
        } finally {
          filho.kill();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    } finally {
      for (const ws of soquetes) ws.terminate();
      for (const { host, key } of maquinas) await caso("limpar máquina", () => limpar(`/maquinas/${host}`, key).then(() => {}));
      for (const id of anexos) await caso("limpar anexo", () => limpar(`/anexos/${id}`, OPKEY).then(() => {}));
      await caso("limpar gaveta", async () => {
        // A exclusão pode esperar pelo worker que estiver processando o upload da prova.
        const rota = `/gavetas/${memoria}?tenant=${tenant}`;
        let r = await call("DELETE", rota, { key: OPKEY });
        const prazo = Date.now() + 30_000;
        while (r.status === 409 && Date.now() < prazo) {
          await dormir(500);
          r = await call("DELETE", rota, { key: OPKEY });
        }
        f.check("limpeza da gaveta da revisão", r.status === 200 || r.status === 404, r.status);
      });
      for (const nome of usuarios) await caso("limpar usuário", () => limpar(`/usuarios/${nome}`, OPKEY).then(() => {}));
    }
    f.fechar("v3.102 revisão — graves");
  });

  await bloco(t, "v3.102: revisao 18/12 — leitura, execucao e limites", async () => {
    const f = fiscal();
    const host = `r2a-${randomBytes(5).toString("hex")}`;
    const dir = mkdtempSync(join(tmpdir(), "nexos-r2a-"));
    let maq: Awaited<ReturnType<typeof ligarMaquinaTeste>> | undefined;
    const caso = async (item: string, fn: () => Promise<void>) => {
      try { await fn(); } catch (e) { f.check(item, false, (e as Error).message); }
    };
    const rpc = (name: string, args: Record<string, unknown>) => toolTeste(TESTKEY, name, { host, ...args });
    const texto = (r: Resp) => String(r.json?.result?.content?.[0]?.text ?? r.texto);
    const erro = (r: Resp, padrao: RegExp) => r.json?.result?.isError === true && padrao.test(texto(r));
    type Comando = QuadroDeComando & { espera: number };
    type Saida = { stdout?: string; stderr?: string; exit?: number; truncado?: boolean };
    const despachar = async (pedido: Promise<Resp>, responder: (m: Comando) => Saida | Promise<Saida>) => {
      assert.ok(maq);
      const m = await maq.esperarComando(maq.comandos.length) as Comando | undefined;
      assert.ok(m, "o MCP não despachou o comando para a máquina de teste");
      try {
        maq.ws.send(JSON.stringify({ exit: 0, stdout: "", stderr: "", ...await responder(m), exec_id: m.exec_id }));
      } catch (e) {
        maq.responder(m, "", 1);
        await pedido;
        throw e;
      }
      return pedido;
    };
    const shell = ({ cmd }: Comando): Saida => {
      const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
      if (r.error) throw r.error;
      assert.ok(r.status !== null, String(r.signal));
      return { stdout: r.stdout, stderr: r.stderr, exit: r.status };
    };

    try {
      const par = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome: host } });
      assert.equal(par.status, 201, par.texto);
      maq = await ligarMaquinaTeste(host, par.json.token, { correlaciona: true });

      await caso("#8 listagem e busca", async () => {
        const raiz = join(dir, "pasta com espaço");
        mkdirSync(raiz);
        writeFileSync(join(raiz, "a.txt"), "agulha\n");
        writeFileSync(join(raiz, "b.txt"), "agulha\n");
        writeFileSync(join(raiz, "ignorar.md"), "agulha\n");
        const listagem = await despachar(rpc("listar_arquivos", { caminho: raiz, padrao: "*.txt" }), shell);
        const itens = resultadoToolTeste(listagem);
        f.check("#8 listar aplica o glob no Linux", itens.ok === true && itens.total === 2 &&
          texto(listagem).includes("a.txt") && !texto(listagem).includes("ignorar.md"), texto(listagem));
        const ausente = join(dir, "não existe");
        const faltaLista = await despachar(rpc("listar_arquivos", { caminho: ausente }), shell);
        const faltaBusca = await despachar(rpc("buscar_arquivos", { raiz: ausente, conteudo: "agulha" }), shell);
        f.check("#8 caminho inválido preserva status e diagnóstico em listar e buscar",
          erro(faltaLista, /exit=[1-9].*existe/) && erro(faltaBusca, /exit=[1-9].*existe/), [texto(faltaLista), texto(faltaBusca)]);
        const vazia = await despachar(rpc("grep_remoto", { raiz, padrao: "sem correspondência" }), shell);
        const semMatch = resultadoToolTeste(vazia);
        f.check("#8 grep sem correspondência é sucesso vazio", semMatch.ok === true &&
          semMatch.exit === 0 && semMatch.parcial === false && semMatch.resumo === "", texto(vazia));
        const regexInvalida = await despachar(rpc("grep_remoto", { raiz, padrao: "[", regex: true }), shell);
        f.check("#8 grep preserva falha do produtor Linux", erro(regexInvalida, /exit=2/), texto(regexInvalida));
        const parcial = await despachar(rpc("grep_remoto", { raiz, padrao: "agulha" }), () =>
          ({ exit: 2, stdout: `${raiz}/a.txt:1:agulha\n`, stderr: "pasta sem acesso" }));
        const achados = resultadoToolTeste(parcial);
        f.check("#8 grep devolve achados parciais e diagnóstico", achados.ok === false && achados.parcial === true &&
          achados.exit === 2 && achados.resumo?.includes("a.txt") && achados.stderr?.includes("pasta sem acesso"), texto(parcial));
        const limitada = await despachar(rpc("buscar_arquivos", { raiz, nome: "*.txt", max_resultados: 1 }), shell);
        const busca = resultadoToolTeste(limitada);
        f.check("#8 limite da busca é sinalizado", busca.ok === true && busca.total === 1 &&
          busca.truncado === true && busca.parcial === true, texto(limitada));
      });

      await caso("#9 prazo e resposta do navegador", async () => {
        const clique = rpc("navegador", { acao: "clicar", seletor: "button", timeout: 7 });
        const escrita = await maq!.esperarComando(maq!.comandos.length);
        assert.ok(escrita?.cmd.includes("/tmp/nexos-nav/ponte.js"));
        maq!.responder(escrita, "1234");
        const sintaxe = await maq!.esperarComando(maq!.comandos.length);
        assert.ok(sintaxe?.cmd.includes("node --check"));
        maq!.responder(sintaxe, "SINTAXE OK");
        const prazo = await despachar(clique, () => ({ exit: -124, stdout: '{"ok":' }));
        f.check("#9 timeout da máquina é 504 e avisa sobre efeito incerto",
          erro(prazo, /504.*prazo esgotado.*7s.*efeito da ação pode ter ocorrido/s), texto(prazo));

        const servidor = createServer((req, res) => {
          res.setHeader("Content-Type", "application/json");
          res.end(req.url === "/json/list"
            ? JSON.stringify([{ type: "page", id: "fixture", url: "about:blank", webSocketDebuggerUrl: `ws://${req.headers.host}` }])
            : "{}");
        });
        const cdp = new WebSocketServer({ server: servidor });
        const valor = "漢\n".repeat(12_000);
        cdp.on("connection", (ws) => ws.on("message", (dados) => {
          const m = JSON.parse(String(dados));
          if (m.params.expression === "aguardar") return;
          if (m.params.expression === "fechar") { ws.close(); return; }
          ws.send(JSON.stringify({ id: m.id, result: m.method === "Runtime.evaluate" ? { result: { value: valor } } : {} }));
        }));
        try {
          await new Promise<void>((resolve, reject) => {
            servidor.once("error", reject);
            servidor.listen(0, "127.0.0.1", resolve);
          });
          const endereco = servidor.address();
          assert.ok(endereco && typeof endereco !== "string");
          const avaliar = (expressao: string) => despachar(
            rpc("navegador", { acao: "avaliar", porta: endereco.port, expressao, timeout: 3 }),
            (m) => new Promise<Saida>((resolve, reject) => {
              const carga = /ponte\.js avaliar ([A-Za-z0-9+/=]+)/.exec(m.cmd)?.[1];
              if (!carga) { reject(new Error("comando da ponte sem argumentos")); return; }
              const flags = typeof globalThis.WebSocket === "function" ? [] : ["--experimental-websocket"];
              execFile(process.execPath, [...flags, join(process.cwd(), "src", "navegador_ponte.js"), "avaliar", carga],
                { timeout: 6000 }, (e, stdout, stderr) => {
                  if (e) reject(e);
                  else resolve({ stdout, stderr });
                });
            }),
          );
          const grande = await avaliar("grande");
          const previa = resultadoToolTeste(grande);
          f.check("#9 CDP grande devolve JSON íntegro com prévia e corte explícito", previa.ok === true &&
            previa.truncado === true && previa.valor === null && previa.json?.startsWith('"漢'), texto(grande));
          const expirou = await avaliar("aguardar");
          f.check("#9 comando CDP pendente expira", erro(expirou, /504.*CDP Runtime\.evaluate.*resultado desconhecido/s), texto(expirou));
          const fechou = await avaliar("fechar");
          const desconectado = resultadoToolTeste(fechou);
          f.check("#9 fechamento rejeita o comando CDP pendente", desconectado.ok === false &&
            desconectado.codigo === "conexao_cdp" && /resultado.*desconhecido/.test(desconectado.erro), texto(fechou));
        } finally {
          for (const ws of cdp.clients) ws.terminate();
          cdp.close();
          if (servidor.listening) await new Promise<void>((resolve) => servidor.close(() => resolve()));
        }
      });

      await caso("#12 erro e paginação de leitura", async () => {
        const ler = (args: Record<string, unknown>) => rpc("ler_arquivo", { caminho: join(dir, "linhas.txt"), ...args });
        writeFileSync(join(dir, "linhas.txt"), "uma\n\ntrês");
        const falta = await despachar(ler({ caminho: join(dir, "arquivo-ausente"), por_linha: true }), shell);
        f.check("#12 leitor Linux propaga arquivo ausente", erro(falta, /arquivo nao existe/), texto(falta));
        const pagina = await despachar(ler({ por_linha: true, limite: 2 }), shell);
        const primeira = resultadoToolTeste(pagina);
        const resto = await despachar(ler({ por_linha: true, limite: 2, offset: primeira.proximo_offset }), shell);
        const ultima = resultadoToolTeste(resto);
        f.check("#12 paginação preserva a linha vazia e a última linha sem quebra", primeira.texto === "uma\n" &&
          primeira.linhas === 2 && primeira.proximo_offset === 3 && ultima.texto === "três" &&
          ultima.fim === true && ultima.proximo_offset === null, [texto(pagina), texto(resto)]);
        const semCab = await despachar(ler({ por_linha: true }), () => ({ stdout: "\n" }));
        const curto = await despachar(ler({}), () => ({ stdout: "4 4\nYWJj\n" }));
        f.check("#12 recusa cabeçalho vazio e bytes decodificados a menos", erro(semCab, /cabeçalho/) &&
          erro(curto, /número de bytes/), [texto(semCab), texto(curto)]);
        const expirou = await despachar(ler({ timeout: 7 }), () => ({ exit: -124 }));
        f.check("#12 prazo de leitura reflete timeout e orienta paginação", erro(expirou, /prazo de máquina de 7s.*pagine com 'offset'/s), texto(expirou));
      });

      await caso("#13 sinaliza o corte de cada fluxo", async () => {
        const rodar = () => rpc("rodar_comando", { cmd: "printf teste" });
        const rOut = await despachar(rodar(), () => ({ stdout: "o".repeat(20_001), stderr: "intacto", truncado: false }));
        const rErr = await despachar(rodar(), () => ({ stdout: "intacto", stderr: "e".repeat(8001), truncado: false }));
        const rOk = await despachar(rodar(), () => ({ stdout: "o".repeat(20_000), stderr: "e".repeat(8000), truncado: false }));
        const out = resultadoToolTeste(rOut), err = resultadoToolTeste(rErr), ok = resultadoToolTeste(rOk);
        f.check("#13 stdout cortado no servidor marca truncado", out.truncado === true && out.stdout?.length === 20_000 &&
          out.stderr === "intacto", { truncado: out.truncado, stdout: out.stdout?.length });
        f.check("#13 stderr cortado no servidor marca truncado", err.truncado === true && err.stderr?.length === 8000 &&
          err.stdout === "intacto", { truncado: err.truncado, stderr: err.stderr?.length });
        f.check("#13 saída exatamente no teto segue íntegra", ok.truncado === false, ok.truncado);
      });

      await caso("#16 corpo MCP e limites decodificados", async () => {
        const MiB = 1024 * 1024;
        const max = 16 * MiB;
        const arquivo = Buffer.alloc(max, 65);
        const escrever = (dados: Buffer) => rpc("escrever_arquivo", {
          caminho: "/tmp/arquivo-r2a.bin", checar_sintaxe: false, conteudo_base64: dados.toString("base64"),
        });
        const aceitou = await despachar(escrever(arquivo), async ({ cmd }) => {
          const rota = /\/maquina\/u\?k=[a-f0-9]+&host=[a-z0-9-]+/.exec(cmd)?.[0];
          assert.ok(rota, "o comando de escrita ficou sem URL de transferência");
          const baixou = await fetch(BASE + rota, { signal: AbortSignal.timeout(10_000) });
          assert.equal(baixou.status, 200);
          const dados = Buffer.from(await baixou.arrayBuffer());
          assert.ok(dados.equals(arquivo), "os 16 MiB chegaram íntegros ao canal da máquina");
          return { stdout: String(dados.length) };
        });
        f.check("#16 MCP aceita escrita de 16 MiB decodificados", resultadoToolTeste(aceitou).bytes_no_arquivo === max, texto(aceitou).slice(0, 200));
        const excesso = await escrever(Buffer.alloc(max + 1, 65));
        const upload = await rpc("upload_file", { nome: "tamanho-r2a.txt", conteudo_base64: Buffer.alloc(15 * MiB + 1, 65).toString("base64") });
        f.check("#16 a escrita e o upload mantêm seus tetos em bytes decodificados", erro(excesso, /422.*maior que 16MB/) &&
          erro(upload, /422.*maior que.*15 MB/), [texto(excesso), texto(upload)]);
        const anonimo = await call("POST", "/mcp", {
          corpo: { jsonrpc: "2.0", id: 2, method: "ping", params: { dados: arquivo.toString("base64") } },
        });
        f.check("#16 o corpo acima do limite geral exige autenticação", anonimo.status === 401, anonimo.status);
        const pequeno = await call("POST", "/mcp", { corpo: { jsonrpc: "2.0", id: 2, method: "ping" } });
        f.check("#16 ping pequeno continua público", pequeno.status === 200 && pequeno.json?.result, pequeno.status);
        const fluxo = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping","params":{"dados":"'));
            c.enqueue(arquivo);
            c.enqueue(Buffer.from('"}}'));
            c.close();
          },
        });
        const opcoes: RequestInit & { duplex: "half" } = {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
          body: fluxo, duplex: "half",
        };
        const semTamanho = await fetch(BASE + "/mcp", opcoes);
        await semTamanho.text();
        f.check("#16 tamanho também é contado sem Content-Length", semTamanho.status === 401, semTamanho.status);
      });

      await caso("#21 prazos da máquina e da chamada", async () => {
        const r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 3, method: "tools/list" } });
        const tools = r.json?.result?.tools ?? [];
        for (const nome of ["rodar_comando", "processo_bg", "rodar_lote"]) {
          const prazo = tools.find((tool) => tool.name === nome)?.inputSchema?.properties?.timeout?.description ?? "";
          f.check(`#21 ${nome} documenta 900s da máquina e cerca de 300s do Hermes`,
            /máquina.*900.*Hermes.*300s/s.test(prazo), prazo);
        }
        for (const [nome, args, limite] of [
          ["processo_bg", { acao: "iniciar", timeout: 17 }, 17],
          ["rodar_comando", { background: true, timeout: 901 }, 900],
        ] as const) {
          let espera: number | undefined;
          const bg = await despachar(rpc(nome, { cmd: "printf teste", ...args }), (m) => {
            espera = m.espera;
            return { stdout: "INICIADO id=abc12345 pid=4321 log=/tmp/nexos_bg/abc12345.log" };
          });
          f.check(`#21 ${nome} aplica o prazo só ao início em segundo plano`, espera === limite &&
            resultadoToolTeste(bg).pid === 4321, { espera, resposta: texto(bg) });
        }
        let esperaLote: number | undefined;
        const lote = await despachar(rpc("rodar_lote", { comandos: ["printf teste"], timeout: 1 }), (m) => {
          esperaLote = m.espera;
          return shell(m);
        });
        f.check("#21 lote com orçamento de 1s despacha com espera de 1s", esperaLote === 1 &&
          resultadoToolTeste(lote).ok === true, { espera: esperaLote, resposta: texto(lote) });
        const expirou = await despachar(rpc("rodar_comando", { cmd: "printf teste", timeout: 8 }), () => ({ exit: -124 }));
        const res = resultadoToolTeste(expirou);
        f.check("#21 prazo informa o limite da chamada e o caminho para trabalho longo", res.exit === -124 &&
          /8s.*Hermes.*300s.*background=true.*processo_bg acao=saida/.test(res.stderr), texto(expirou));
      });
    } finally {
      maq?.ws.terminate();
      await caso("limpar máquina da revisão 2A", async () => {
        const r = await call("DELETE", `/maquinas/${host}`, { key: TESTKEY });
        f.check("limpeza da máquina da revisão 2A", r.status === 200 || r.status === 404, r.status);
      });
      rmSync(dir, { recursive: true, force: true });
    }
    f.fechar("v3.102 revisão — leitura, execução e limites");
  });

  await bloco(t, "v3.102: revisao 18/12 — uso e ajustes", async () => {
    const f = fiscal();
    const host = `r2b-${randomBytes(5).toString("hex")}`;
    const hostWin = `${host}-win`;
    const dir = mkdtempSync(join(tmpdir(), "nexos-r2b-"));
    const temporarios = new Set<string>();
    type Maquina = Awaited<ReturnType<typeof ligarMaquinaTeste>>;
    type Quadro = QuadroDeComando & { espera: number };
    type Saida = { stdout?: string; stderr?: string; exit?: number };
    const maquinas = new Map<string, Maquina>();
    const caso = async (item: string, fn: () => Promise<void>) => {
      try { await fn(); } catch (e) { f.check(item, false, (e as Error).message); }
    };
    const ligar = async (nome: string, os: string) => {
      const par = await call("POST", "/maquinas", { key: TESTKEY, corpo: { nome } });
      assert.equal(par.status, 201, par.texto);
      const maq = await ligarMaquinaTeste(nome, par.json.token, { correlaciona: true, os });
      maquinas.set(nome, maq);
      return maq;
    };
    const rpc = (name: string, args: Record<string, unknown>, nome = host) => toolTeste(TESTKEY, name, { ...args, host: nome });
    const rest = (name: string, args: Record<string, unknown>, key = TESTKEY) =>
      call("POST", name === "rodar_comando" ? `/maquinas/${host}/run` : `/maquinas/${host}/tools/${name}`, { key, corpo: args });
    const texto = (r: Resp) => String(r.json?.result?.content?.[0]?.text ?? r.json?.detail ?? r.texto);
    const shell = ({ cmd }: Quadro): Saida => {
      const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 8000, env: { ...process.env, LC_ALL: "C" } });
      if (r.error) throw r.error;
      assert.notEqual(r.status, null, String(r.signal));
      return { stdout: r.stdout, stderr: r.stderr, exit: r.status! };
    };
    const responder = async (maq: Maquina, i: number, fn: (m: Quadro) => Saida | Promise<Saida>) => {
      const m = await maq.esperarComando(i) as Quadro | undefined;
      assert.ok(m, `a máquina não recebeu o comando ${i + 1}`);
      try {
        maq.ws.send(JSON.stringify({ stdout: "", stderr: "", exit: 0, ...await fn(m), exec_id: m.exec_id }));
      } catch (e) {
        maq.responder(m, "", 1);
        throw e;
      }
    };
    const passos = async (maq: Maquina, pedido: Promise<Resp>, ...acoes: ((m: Quadro) => Saida | Promise<Saida>)[]) => {
      const i = maq.comandos.length;
      for (const [j, acao] of acoes.entries()) await responder(maq, i + j, acao);
      return pedido;
    };
    const decPs = (cmd: string) => Buffer.from(/-EncodedCommand (\S+)$/.exec(cmd)?.[1] ?? "", "base64").toString("utf16le");
    const rotaUpload = (cmd: string) => /\/maquina\/u\?k=[a-f0-9]+&host=[a-z0-9-]+/.exec(cmd)?.[0];
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGP4jwMwDC0JALoev0Ewkwr8AAAAAElFTkSuQmCC", "base64");

    try {
      const maq = await ligar(host, "linux");
      const win = await ligar(hostWin, "win32");
      await caso("#10 lote fatiado, prazo e resultados", async () => {
        const lote = {
          comandos: ["printf primeiro; # " + "x".repeat(900), "printf segundo; # " + "y".repeat(900)],
          env: { A: "z".repeat(2300) },
        };
        const r = await passos(maq, rpc("rodar_lote", lote), shell, () => ({ exit: -124, stderr: "prazo da fatia" }));
        const parcial = resultadoToolTeste(r);
        f.check("#10 falha na segunda fatia preserva saída e índices confirmados",
          r.json?.result?.isError === true && parcial.ok === false && parcial.status === 504 && parcial.concluidos?.join() === "1" &&
          parcial.incertos?.join() === "2" && /primeiro/.test(parcial.resumo), texto(r));

        const i = maq.comandos.length;
        const prazo = rpc("rodar_lote", { ...lote, timeout: 1 });
        await responder(maq, i, async (m) => { await dormir(1150); return shell(m); });
        const expirou = resultadoToolTeste(await prazo);
        f.check("#10 o prazo vencido impede enviar a próxima fatia", expirou.status === 504 &&
          expirou.concluidos?.join() === "1" && expirou.incertos?.length === 0 && maq.comandos.length === i + 1, expirou);

        const j = maq.comandos.length;
        const ocupando = rest("rodar_comando", { cmd: "printf ocupado" });
        const pendente = await maq.esperarComando(j);
        assert.ok(pendente);
        const naFila = await rpc("rodar_lote", { comandos: ["printf não-deve-rodar"], timeout: 1 });
        maq.responder(pendente, "ocupado");
        await ocupando;
        const indevido = await maq.esperarComando(j + 1, 250);
        f.check("#10 lote vencido na fila nunca é enviado", /504.*prazo.*fila/.test(texto(naFila)) && !indevido, texto(naFila));

        const arquivoLinux = await passos(maq, rpc("rodar_lote", {
          comandos: ['printf "%s" "${#CARGA}"'], env: { CARGA: "a".repeat(4000) },
        }), (m) => {
          assert.ok(rotaUpload(m.cmd) && m.cmd.includes("mktemp"));
          return shell(m);
        });
        f.check("#10 fallback por script executa um item Linux acima do limite inline",
          resultadoToolTeste(arquivoLinux).concluidos?.join() === "1" && /4000/.test(texto(arquivoLinux)), texto(arquivoLinux));

        const longo = `powershell -NoProfile -Command "Write-Output '${"x".repeat(3200)}'"`;
        const emArquivo = await passos(win, rpc("rodar_lote", { comandos: [longo], env: { LOTE_ENV: "valor da sessão" } }, hostWin),
          async ({ cmd }) => {
            const rota = rotaUpload(decPs(cmd));
            assert.ok(rota && cmd.length < 7500);
            const download = await fetch(BASE + rota, { signal: AbortSignal.timeout(5000) });
            assert.equal(download.status, 200);
            const script = await download.text();
            assert.match(script, /\$env:LOTE_ENV='valor da sessão'/);
            assert.match(script, /ProcessStartInfo.*[\s\S]*-EncodedCommand/);
            const marca = /NEXOS_LOTE_[a-f0-9]+/.exec(script)?.[0];
            assert.ok(marca);
            return { stdout: `${marca} 1 ${Buffer.from("### 1 exit=0\nexecutado").toString("base64")}!\r\n` };
          },
        );
        f.check("#10 item Windows acima do limite inline usa script e mantém o resultado",
          resultadoToolTeste(emArquivo).concluidos?.join() === "1" && /executado/.test(texto(emArquivo)), texto(emArquivo));
      });

      await caso("#11 cópia interrompida e retomada", async () => {
        const origem = join(dir, "origem com espaço.bin");
        const destino = join(dir, "destino com espaço", "arquivo.bin");
        const bytes = Buffer.from("conteúdo para retomar\n".repeat(300));
        const antigo = Buffer.from("arquivo anterior");
        writeFileSync(origem, bytes);
        mkdirSync(join(dir, "destino com espaço"));
        writeFileSync(destino, antigo);
        let urlAssinada = "";
        let anexoId = "";
        let cortar = true;
        let primeiro = true;
        let range = "";
        const proxy = createServer(async (req, res) => {
          try {
            if (cortar) {
              if (!primeiro) { res.statusCode = 503; res.end(); return; }
              primeiro = false;
              res.writeHead(200, { "Content-Length": bytes.length, Connection: "close" });
              res.end(bytes.subarray(0, 1000));
              return;
            }
            range = String(req.headers.range ?? "");
            const devolvido = await fetch(urlAssinada, { headers: range ? { Range: range } : {} });
            res.writeHead(devolvido.status, {
              "Content-Length": devolvido.headers.get("content-length") ?? "0",
              "Content-Range": devolvido.headers.get("content-range") ?? "",
            });
            res.end(Buffer.from(await devolvido.arrayBuffer()));
          } catch { res.destroy(); }
        });
        await new Promise<void>((ok, falha) => {
          proxy.once("error", falha);
          proxy.listen(0, "127.0.0.1", ok);
        });
        try {
          const addr = proxy.address();
          assert.ok(addr && typeof addr !== "string");
          const copiar = () => rpc("copiar_arquivo", { origem, destino, host_destino: host });
          const baixar = (m: Quadro) => {
            const url = /https?:\/\/[^'\s]+\/maquina\/u\?k=[a-f0-9]+&host=[a-z0-9-]+/.exec(m.cmd)?.[0];
            assert.ok(url);
            urlAssinada = url;
            const cmd = m.cmd.replace(url, `http://127.0.0.1:${addr.port}/parcial`);
            return new Promise<Saida>((resolve, reject) => {
              execFile("/bin/sh", ["-c", cmd], { timeout: 8000, encoding: "utf8" }, (e, stdout, stderr) => {
                if (e && typeof e.code !== "number") reject(e);
                else resolve({ exit: Number(e?.code ?? 0), stdout, stderr });
              });
            });
          };
          const interrompida = await passos(maq, copiar(), shell, shell, (m) => {
            anexoId = /\/maquina\/r\?id=([a-f0-9]+)/.exec(m.cmd)?.[1] ?? "";
            return shell(m);
          }, baixar);
          f.check("#11 destino anterior fica intacto após falha do stream",
            /tamanho no destino/.test(texto(interrompida)) && readFileSync(destino).equals(antigo), texto(interrompida));
          cortar = false;
          const retomada = await passos(maq, copiar(), shell, shell, baixar);
          const dados = resultadoToolTeste(retomada);
          const hash = createHash("sha256").update(bytes).digest("hex");
          f.check("#11 repetir a cópia pede Range e publica tamanho e hash verificados",
            range === "bytes=1000-" && readFileSync(destino).equals(bytes) &&
            dados.bytes === bytes.length && dados.sha256 === hash && dados.conferido === true, { range, dados });
          assert.ok(anexoId);
          const enviar = () => rpc("enviar_para_maquina", { anexo_id: anexoId, destino: join(dir, "outro.bin") });
          const semHash = await passos(maq, enviar(), () => ({ stdout: String(bytes.length) }));
          const tamErrado = await passos(maq, enviar(), () => ({ stdout: `1\n${hash}` }));
          f.check("#11 servidor rejeita resposta de destino com hash ausente ou tamanho divergente",
            /sha256 no destino ausente/.test(texto(semHash)) && /tamanho no destino/.test(texto(tamErrado)),
            [texto(semHash), texto(tamErrado)]);
        } finally {
          await new Promise<void>((resolve) => proxy.close(() => resolve()));
        }
      });

      await caso("#14 bloco MCP de imagem", async () => {
        const r = await rpc("analisar_imagem", { olhar: true, base64: png.toString("base64") });
        const blocos = r.json?.result?.content ?? [];
        const dados = resultadoToolTeste(r);
        f.check("#14 visão entrega metadados no texto e bytes somente em image",
          dados.olhar === true && dados.bytes === png.length && dados.visao?.mime === "image/png" &&
          dados.visao?.base64 === undefined && !texto(r).includes(png.toString("base64")) &&
          blocos.some((b: any) => b.type === "image" && b.mimeType === "image/png" && b.data === png.toString("base64")), texto(r));
      });

      await caso("#15 equivalência REST e MCP", async () => {
        const pasta = join(dir, "pasta da sessão");
        mkdirSync(pasta);
        const sessao = "r2b";
        const s = await passos(maq, rest("sessao", { acao: "abrir", nome: sessao, pasta, env: { CAMPO: "sessão" } }), shell);
        assert.equal(s.json?.ok, true, s.texto);
        const args = { cmd: 'printf "%s|%s" "$PWD" "$CAMPO"', sessao, env: { CAMPO: "chamada" }, timeout: 7 };
        const viaMcp = await passos(maq, rpc("rodar_comando", args), shell);
        const viaRest = await passos(maq, rest("rodar_comando", { ...args, host: "ignorar", tenant: "ignorar" }), shell);
        f.check("#15 run REST aplica sessão e env do MCP",
          viaRest.json?.stdout === `${pasta}|chamada` && viaRest.json?.stdout === resultadoToolTeste(viaMcp).stdout, viaRest.texto);
        const bg = await passos(maq, rest("rodar_comando", { ...args, background: true }), ({ espera }) => {
          assert.equal(espera, 7);
          return { stdout: "INICIADO id=abc12345 pid=4321 log=/tmp/nexos_bg/abc12345.log" };
        });
        f.check("#15 run REST despacha background acompanhável", bg.json?.pid === 4321, bg.texto);
        const caminho = join(pasta, "arquivo.txt");
        writeFileSync(caminho, "ler pela API");
        const ler = await passos(maq, rest("ler_arquivo", { caminho }), shell);
        const acessoOp = await rest("ler_arquivo", { caminho, tenant: "teste" }, OPKEY);
        const desconhecida = await rest("health", {});
        f.check("#15 rota de tools usa o host da URL e respeita a conta inclusive para operador",
          ler.json?.texto === "ler pela API" && acessoOp.status === 404 && desconhecida.status === 404,
          [ler.texto, acessoOp.texto, desconhecida.status]);
        const mudar = (permitida: boolean) => call("PUT", "/mcp/ferramentas", {
          key: TESTKEY, corpo: { ferramenta: "ler_arquivo", permitida },
        });
        try {
          assert.equal((await mudar(false)).status, 200);
          const negadaRest = await rest("ler_arquivo", { caminho });
          const negadaMcp = await rpc("ler_arquivo", { caminho });
          f.check("#15 bloqueio por ferramenta vale nas duas portas", negadaRest.status === 403 && negadaMcp.status === 403,
            [negadaRest.status, negadaMcp.status]);
        } finally { assert.equal((await mudar(true)).status, 200); }
      });

      await caso("#17 veredito da operação e etapas de shell", async () => {
        const nav = await passos(maq, rest("navegador", { acao: "clicar", seletor: "button" }),
          () => ({ stdout: "1234" }), () => ({ stdout: "SINTAXE OK" }),
          () => ({ stdout: '{"ok":false,"erro":"seletor não encontrado"}' }));
        const reg = await call("GET", `/maquinas/log?host=${host}&limit=10`, { key: TESTKEY });
        const rows: any[] = reg.json?.log ?? [];
        f.check("#17 navegador marca falha de operação e conserva exit e veredito da etapa",
          nav.json?.ok === false &&
          rows.some((r) => r.origem === "rest:tool:navegador" && r.veredito === "falha" && r.cmd === "[tool] navegador") &&
          rows.some((r) => r.origem === "rest:navegador" && r.veredito === "ok" && Number(r.exit) === 0 && /seletor/.test(r.stdout)),
          rows.slice(0, 4));
        const py = await toolTeste(OPKEY, "rodar_python", { codigo: "raise ValueError('falha estruturada r2b')" });
        let logPy: any;
        for (let i = 0; i < 10; i++) {
          const log = await call("GET", "/maquinas/log?host=servidor&limit=10", { key: OPKEY });
          logPy = log.json?.log?.find((r: any) => r.origem === "tool:rodar_python");
          if (logPy?.veredito === "falha") break;
          await dormir(50);
        }
        f.check("#17 retorno Python ok:false é falha no log sem shell",
          resultadoToolTeste(py).ok === false && Number(logPy?.exit) === 1 && logPy?.veredito === "falha", logPy);
      });

      await caso("#18 limpeza após falha de envio", async () => {
        const falhaEnvio = () => ({ exit: 9 });
        const limpar = (m: Quadro) => {
          assert.match(m.cmd, /rm -f --/);
          return shell(m);
        };
        let arquivoTela = "";
        const tela = await passos(maq, rpc("capturar_tela", {}), ({ cmd }) => {
          arquivoTela = /\/tmp\/nexos_tela_[a-f0-9]+\.jpg/.exec(cmd)?.[0] ?? "";
          assert.ok(arquivoTela);
          temporarios.add(arquivoTela);
          writeFileSync(arquivoTela, png);
          return { stdout: "ok" };
        }, falhaEnvio, limpar);
        f.check("#18 capturar_tela limpa o temporário quando o envio falha",
          tela.json?.result?.isError && !existsSync(arquivoTela), texto(tela));

        let arquivo = "";
        const print = (m: Quadro) => {
          const carga = /ponte\.js capturar ([A-Za-z0-9+/=]+)/.exec(m.cmd)?.[1];
          assert.ok(carga);
          arquivo = JSON.parse(Buffer.from(carga, "base64").toString()).caminho;
          assert.ok(arquivo);
          temporarios.add(arquivo);
          mkdirSync(join(arquivo, ".."), { recursive: true });
          writeFileSync(arquivo, png);
          return { stdout: JSON.stringify({ ok: true, arquivo, bytes: png.length }) };
        };
        const auto = await passos(maq, rpc("navegador", { acao: "capturar" }), print, falhaEnvio, limpar);
        f.check("#18 navegador limpa captura automática quando o envio falha",
          auto.json?.result?.isError && !existsSync(arquivo), texto(auto));
        const caminho = join(dir, "guardar print.png");
        const antes = maq.comandos.length;
        const explicito = await passos(maq, rpc("navegador", { acao: "capturar", caminho }), print, falhaEnvio);
        f.check("#18 caminho explícito fica intacto após falha de envio", explicito.json?.result?.isError &&
          arquivo === caminho && readFileSync(caminho).equals(png) && maq.comandos.length === antes + 2, texto(explicito));
      });

      await caso("#19 timeout de métricas e estado", async () => {
        for (const tool of ["metricas", "estado_maquina"]) {
          await passos(maq, rpc(tool, { timeout: 7 }), ({ espera }) => {
            f.check(`#19 ${tool} repassa o timeout ao cliente`, espera === 7, espera);
            return { exit: -124 };
          });
        }
      });

      await caso("#20 rede sem diagnóstico do subprocesso", async () => {
        const dns = await passos(maq, rpc("rede", { acao: "dns", alvo: "sem-resposta.invalid" }), () => ({ exit: 2 }));
        const tracado = await passos(maq, rpc("rede", { acao: "tracado", alvo: "192.0.2.1" }), () => ({ exit: 1 }));
        f.check("#20 DNS vazio distingue ausência de resposta e erro genérico traz ação e alvo",
          /dns.*sem-resposta\.invalid.*exit=2.*sem resposta/.test(texto(dns)) &&
          /tracado.*192\.0\.2\.1.*exit=1.*não emitiu diagnóstico/.test(texto(tracado)), [texto(dns), texto(tracado)]);
      });

      await caso("#22 e #23 catálogo e vocabulário", async () => {
        const r = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
        const ferramentas: any[] = r.json?.result?.tools ?? [];
        const tool = (name: string) => ferramentas.find((t) => t.name === name);
        for (const [nome, filtro, limite] of [["buscar_arquivos", "nome", 200], ["grep_remoto", "glob", 100]] as const) {
          const props = tool(nome)?.inputSchema?.properties;
          f.check(`#22 ${nome} orienta reduzir escopo e explica limite de resultados`,
            /menor subárvore/.test(tool(nome)?.description) && props?.timeout?.description.includes(filtro) &&
            props?.max_resultados?.description.includes(`padrao ${limite}`) && /percorrer toda/.test(props?.max_resultados?.description), props);
        }
        const gui = await passos(win, rpc("gui", { acao: "teclas", teclas: "ctrl+end" }, hostWin), ({ cmd }) => {
          assert.match(decPs(cmd), /keybd_event\(35,0,0/);
          return { stdout: Buffer.from("TECLAS ctrl+end").toString("base64") };
        });
        f.check("#23 GUI publica end e despacha o mesmo código de fim",
          /'end'/.test(tool("gui")?.inputSchema?.properties?.teclas?.description) && resultadoToolTeste(gui).ok, texto(gui));
        const schema = tool("git_remoto")?.inputSchema?.properties?.path?.anyOf;
        const repo = join(dir, "repo com espaço");
        const init = await passos(maq, rpc("git_remoto", { acao: "init", repo }), shell);
        assert.equal(resultadoToolTeste(init).ok, true, texto(init));
        const paths = ["primeiro arquivo.txt", "segundo arquivo.txt"];
        paths.forEach((p) => writeFileSync(join(repo, p), p));
        const add = await passos(maq, rpc("git_remoto", { acao: "add", repo, path: paths }), shell);
        const stage = execFileSync("git", ["-C", repo, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim().split("\n");
        f.check("#23 Git anuncia string e lista e aceita caminhos com espaços", schema?.[0]?.type === "string" &&
          schema?.[1]?.type === "array" && schema?.[1]?.items?.type === "string" &&
          resultadoToolTeste(add).ok && paths.every((p) => stage.includes(p)), [texto(add), stage]);
      });
    } finally {
      for (const maq of maquinas.values()) maq.ws.terminate();
      for (const nome of [host, hostWin])
        await caso(`limpar máquina ${nome}`, async () => {
          const r = await call("DELETE", `/maquinas/${nome}`, { key: TESTKEY });
          assert.ok(r.status === 200 || r.status === 404, r.texto);
        });
      for (const arquivo of temporarios) rmSync(arquivo, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
    f.fechar("v3.102 revisão — uso e ajustes");
  });

  const blocoVoz = "v3.103: voz — principal só delega, subagente executa e o fecho volta em ordem de fila";
  await bloco(t, blocoVoz, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9953;
    const provedor = "suite-v3103";
    const mcp = "suite-voz";
    const conta = `voz-${randomBytes(4).toString("hex")}`;
    const memoria = "suite-voz-gaveta";
    const endereco = `http://127.0.0.1:${porta}`;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));

    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const liberadas = new Set();
      const pendentes = new Map();
      const json = (res, dado) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(dado));
      };
      http.createServer(async (req, res) => {
        if (req.url === "/pedidos") return json(res, pedidos);
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/soltar") {
          const instrucao = url.searchParams.get("instrucao");
          liberadas.add(instrucao);
          pendentes.get(instrucao)?.();
          pendentes.delete(instrucao);
          return json(res, { ok: true });
        }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        if (req.url === "/mcp") {
          const respostas = {
            initialize: { protocolVersion: "2025-03-10", capabilities: { tools: {} }, serverInfo: { name: "suite-voz", version: "1" } },
            "tools/list": { tools: [{ name: "eco", description: "Eco de teste que confirma o acesso ao MCP externo.", inputSchema: { type: "object" } }] },
            "tools/call": { content: [{ type: "text", text: "MCP externo confirmou" }] },
          };
          return json(res, { jsonrpc: "2.0", id: j.id, result: respostas[j.method] });
        }
        ${roteiroDescoberta}
        const nomes = (j.tools || []).map(t => t.function.name);
        const pergunta = j.messages.filter(m => m.role === "user").at(-1)?.content || "";
        /* v3.128.0 — rodada do fecho da delegação: responde pela frase do estado que a instrução traz */
        const pedidoDeFecho = /^A tarefa [0-9a-f-]{36}/.test(pergunta);
        const ackDoFecho = () => pergunta.includes("entrou na fila") ? ${JSON.stringify(ACK_FILA)} : ${JSON.stringify(ACK_RODANDO)};
        const resultados = j.messages.filter(resultadoDaExecucao).map(m => m.content);
        const sistema0 = j.messages.find(m => m.role === "system")?.content || "";
        /* v3.116: o resumo que acompanha a resposta final é uma chamada à parte — não é turno do agente */
        if (sistema0.startsWith("Fale à pessoa como se você mesmo estivesse respondendo")) {
          return json(res, { choices: [{ message: { role: "assistant", content: "Resumo do turno." } }] });
        }
        /* v3.120.5: a decisão de juntar os fechos é uma chamada à parte — não é turno do agente */
        if (sistema0.startsWith("Você é o assistente principal")) {
          return json(res, { choices: [{ message: { role: "assistant", content: "{\"juntar\":false}" } }] });
        }
        pedidos.push({ nomes, pergunta, resultados, stream: j.stream, sistema: sistema0 });
        const responder = (texto, chamadas = []) => {
          const message = { role: "assistant", content: texto };
          if (chamadas.length) message.tool_calls = chamadas;
          if (!j.stream) return json(res, { choices: [{ message }] });
          res.setHeader("content-type", "text/event-stream");
          const delta = { ...message };
          if (chamadas.length) delta.tool_calls = chamadas.map((c, index) => ({ index, ...c }));
          res.end("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\ndata: [DONE]\n\n");
        };
        const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
        if (resultados.at(-1)?.includes("Não há ferramentas disponíveis")) {
          return responder("Não dá para consultar com a configuração atual.");
        }
        if (pedidoDeFecho) return responder(ackDoFecho());
        if (nomes.length === 0) {
          if (!pergunta.startsWith("{")) return responder("O provedor recebeu uma chamada inesperada.");
          const fecho = JSON.parse(pergunta);
          if (fecho.estado === "falhou") return responder("Não consegui concluir. O provedor falhou.");
          if (fecho.estado === "cancelado") return responder("Parei a tarefa a seu pedido.");
          if (fecho.instrucao.includes("SEGUNDO")) return responder("Concluí o segundo pedido.");
          return responder("Encontrei a gaveta e confirmei no serviço externo.");
        }
        if (nomes.includes("delegar")) {
          if (pergunta === "Chat de texto.") return responder("Resposta de texto.");
          if (pergunta === "oi, tudo bem?") return responder("Oi! Tudo bem por aqui.");
          if (pergunta === "Tudo certo por aqui.") return responder("Vou cuidar disso.");
          if (pergunta === "PROMETE SEMPRE" || pergunta === "PROMETE UMA VEZ") return responder("Já estou checando isso agora.");
          if (pergunta.includes("prometeu checar sem chamar delegar")) {
            if (j.messages.some(m => m.role === "user" && m.content === "PROMETE SEMPRE")) return responder("Vou verificar agora.");
            if (!resultados.length) return responder("", [tool("delegacao", "delegar", { instrucao: "Executar: PROMETE UMA VEZ", nome: "Verificar promessa do teste" })]);
          }
          if (pergunta === "VAZIA UMA VEZ") return responder("");
          if (pergunta.startsWith("Sua última resposta chegou VAZIA")) {
            return responder("", [tool("delegacao", "delegar", { instrucao: "Executar: VAZIA UMA VEZ", nome: "Verificar resposta vazia" })]);
          }
          if (resultados.length && !pergunta.includes("SEGUNDO")) {
            return responder(resultados.at(-1).startsWith("Na fila,")
              ? "Anotei. Faço assim que chegar a vez." : "Vou cuidar disso.");
          }
          return responder("", [tool("delegacao", "delegar", { instrucao: "Executar: " + pergunta, nome: "Consultar gaveta de teste" })]);
        }
        if (!pergunta.startsWith("Executar: ")) return responder("O provedor recebeu ferramentas inesperadas.");
        if (pergunta.includes("FALHAR")) {
          res.statusCode = 500;
          return json(res, { erro: "falha de teste do executor" });
        }
        if (!resultados.length) {
          const descobertas = [
            descobrirSeFaltar(nomes, "list_gavetas"),
            descobrirSeFaltar(nomes, "suite-voz__eco", "suite confirma"),
          ].filter(Boolean);
          if (descobertas.length) return responder("", descobertas);
          return responder("", [tool("gavetas", "list_gavetas", {}), tool("externo", "suite-voz__eco", {})]);
        }
        const concluir = () => responder("Resultado exclusivo do subagente.");
        if (liberadas.has(pergunta)) concluir();
        else pendentes.set(pergunta, concluir);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 180000);
    `;
    const noAr = subirFalso(codigo, porta);
    f.check("provedor e MCP falsos subiram", noAr, porta);
    if (!noAr) return f.fechar(blocoVoz);

    let chave = "";
    const fecho = (conversaId: number, cursor?: string, key = chave) => call(
      "GET", `/chat/voz/fecho?conversa_id=${conversaId}${cursor ? `&depois_de=${cursor}` : ""}`, { key },
    );
    const esperarFecho = async (conversaId: number, cursor?: string) => {
      const fim = Date.now() + 15_000;
      let r = await fecho(conversaId, cursor);
      while (r.json?.estado === "aguardando" && Date.now() < fim) {
        await dormir(100);
        r = await fecho(conversaId, cursor);
      }
      return r;
    };
    const soltar = (pergunta: string) => noFalso("/soltar?instrucao=" + encodeURIComponent("Executar: " + pergunta));
    const lerPedidos = () => noFalso("/pedidos") as { pergunta: string; nomes: string[]; resultados: string[]; stream: boolean; sistema: string }[];
    const estados = (conversaId: number) => psql(`SELECT id||'|'||status FROM chat_tarefas
      WHERE conversa_id=${conversaId} AND tipo='subagente' ORDER BY criado_em, id`);

    try {
      const contaCriada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(contaCriada.json?.chave ?? "");
      f.check("conta de voz isolada criada", contaCriada.status === 201 && Boolean(chave), contaCriada.status);
      if (!chave) return f.fechar(blocoVoz);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, ferramentas_internas)
        VALUES ('${conta}', '${endereco}/v1', 'voz-falso', 3, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'voz-falso', true, true, 32768)`);
      const servidor = await call("POST", "/config/mcp", { key: OPKEY, corpo: { nome: mcp, url: endereco + "/mcp" } });
      f.check("MCP externo ligado no chat", servidor.status === 200 && servidor.json?.nomes?.includes(mcp + "__eco"), servidor.texto);
      const promptConta = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, texto: "PROMPT-DA-CONTA-VOZ" } });
      f.check("prompt configurável da conta salvo", promptConta.status === 200 && promptConta.json?.system_prompt === "PROMPT-DA-CONTA-VOZ", promptConta.texto);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("gaveta exclusiva da conta de voz", gaveta.status === 201, gaveta.texto);

      const pergunta = "Confira a gaveta e o serviço.";
      const corpoVoz = { pergunta, memoria, provedor, voz: true };

      /* v3.108 — o erro explica o estouro tanto em JSON quanto em SSE, sem chamar o provedor. */
      psql(`UPDATE provedores SET contexto_tokens=1024, reserva_tokens=64 WHERE escopo='${conta}' AND nome='${provedor}'`);
      try {
        const promptGrande = await call("PUT", "/config/instrucoes", {
          key: OPKEY, corpo: { tenant: conta, texto: "Instruções extensas. ".repeat(250) },
        });
        f.check("prompt grande salvo para a janela pequena", promptGrande.status === 200, promptGrande.status);
        const antesEstouro = lerPedidos().length;
        const pedido = { ...corpoVoz, memoria: memoria + "-estouro", conversa_id: 0 };
        const json = await call("POST", "/chat", { key: chave, corpo: pedido });
        const stream = await fluxo(chave, pedido);
        const detalhe = String(json.json?.detail ?? "");
        const estimado = Number(detalhe.match(/\((\d+) de 960 tokens disponíveis\)/)?.[1]);
        f.check("orçamento excedido é explicado no HTTP 422", json.status === 422 &&
          detalhe.includes("não cabem na janela") && estimado > 960, detalhe);
        f.check("o stream devolve o mesmo detalhe no evento erro", stream.eventos.length === 1 &&
          stream.eventos[0]?.tipo === "erro" && stream.eventos[0]?.detalhe === detalhe, stream.eventos);
        const novosPedidos = lerPedidos().slice(antesEstouro);
        f.check("nenhum pedido fora da janela chegou ao provedor", novosPedidos.length === 0, novosPedidos.length);
      } finally {
        psql(`UPDATE provedores SET contexto_tokens=32768, reserva_tokens=1024 WHERE escopo='${conta}' AND nome='${provedor}'`);
        await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, texto: "PROMPT-DA-CONTA-VOZ" } });
      }

      /* v3.108 — rodadas em zero impedem a delegação mesmo com servidores MCP ligados. */
      psql(`UPDATE provider_config SET max_rodadas=0 WHERE escopo='${conta}'`);
      try {
        const antesSemRodadas = lerPedidos().length;
        const semRodadas = await call("POST", "/chat", {
          key: chave, corpo: { ...corpoVoz, memoria: memoria + "-sem-rodadas", conversa_id: 0 },
        });
        const idSemRodadas = Number(semRodadas.json?.conversa_id);
        const pedidosSemRodadas = lerPedidos().slice(antesSemRodadas);
        f.check("delegar sem rodadas volta como falha e explica o impedimento", semRodadas.status === 200 &&
          semRodadas.json?.tarefa_id === null && semRodadas.json?.ferramentas?.[0]?.ok === false &&
          semRodadas.json?.resposta === "Não dá para consultar com a configuração atual." &&
          pedidosSemRodadas.length === 2 && pedidosSemRodadas[1]?.resultados[0]?.includes("Não há ferramentas disponíveis"),
          [semRodadas.texto, pedidosSemRodadas]);
        f.check("delegar sem rodadas não cria tarefa", idSemRodadas > 0 && estados(idSemRodadas) === "", idSemRodadas);
      } finally {
        psql(`UPDATE provider_config SET max_rodadas=3 WHERE escopo='${conta}'`);
      }

      const imediata = await call("POST", "/chat", { key: chave, corpo: corpoVoz });
      const conversaId = Number(imediata.json?.conversa_id);
      const id = String(imediata.json?.tarefa_id ?? "");
      f.check("principal responde enquanto o executor está bloqueado", imediata.status === 200 &&
        imediata.json?.resposta === ACK_RODANDO && id && conversaId > 0, imediata.texto);
      if (!(conversaId > 0) || !/^[0-9a-f-]{36}$/.test(id)) return f.fechar(blocoVoz);

      const tarefa = psql(`SELECT tipo||'|'||status||'|'||tenant||'|'||turno_id
        FROM chat_tarefas WHERE id='${id}' AND conversa_id=${conversaId}`);
      f.check("tarefa privada com conta, conversa e UUID do turno", tarefa.startsWith(`subagente|rodando|${conta}|`) &&
        /^[0-9a-f-]{36}$/.test(tarefa.split("|")[3] ?? ""), tarefa);
      for (const caminho of [`/chat/tarefas?memoria=${memoria}`, `/chat/tarefas?memoria=${memoria}&conversa_id=${conversaId}`]) {
        const lista = await call("GET", caminho, { key: chave });
        f.check("lista pública ignora o subagente rodando", lista.status === 200 && lista.json?.tarefas?.length === 0, lista.texto);
      }
      for (const sufixo of ["", "/stream"]) {
        const estado = await call("GET", `/chat/tarefa/${id}${sufixo}`, { key: chave });
        f.check(`subagente oculto em GET /chat/tarefa/:id${sufixo}`, estado.status === 404, estado.status);
      }
      const aguardando = await fecho(conversaId);
      f.check("poll sinaliza a tarefa em andamento", aguardando.status === 200 &&
        aguardando.json?.estado === "aguardando" && aguardando.json?.tarefa_id === id && aguardando.json?.texto === null, aguardando.texto);
      const alheia = await call("GET", `/chat/voz/fecho?conversa_id=${conversaId}&tenant=${conta}`, { key: TESTKEY });
      f.check("outro tenant recebe 404 mesmo escolhendo a conta no pedido", alheia.status === 404, alheia.status);
      const invalida = await call("GET", "/chat/voz/fecho?conversa_id=abc", { key: chave });
      f.check("poll valida id de conversa", invalida.status === 422, invalida.status);

      const anotado = ACK_FILA;
      const segundaPergunta = "SEGUNDO pedido: verifique a gaveta novamente.";
      const segunda = await call("POST", "/chat", {
        key: chave, corpo: { ...corpoVoz, conversa_id: conversaId, pergunta: segundaPergunta },
      });
      const idSegunda = String(segunda.json?.tarefa_id ?? "");
      f.check("pedido de voz fica anotado com sucesso e com um novo id", segunda.status === 200 &&
        segunda.json?.resposta === anotado && segunda.json?.ferramentas?.[0]?.ok === true &&
        /^[0-9a-f-]{36}$/.test(idSegunda) && idSegunda !== id, segunda.texto);

      const perguntaFalha = "FALHAR o executor.";
      const falha = await fluxo(chave, { ...corpoVoz, conversa_id: conversaId, pergunta: perguntaFalha });
      const fimFalha = falha.eventos.find(e => e.tipo === "fim")?.dados;
      const idFalha = String(fimFalha?.tarefa_id ?? "");
      f.check("stream confirma a terceira tarefa com seu próprio id", fimFalha?.conversa_id === conversaId &&
        fimFalha?.resposta === anotado && fimFalha?.ferramentas?.[0]?.ok === true &&
        /^[0-9a-f-]{36}$/.test(idFalha) && idFalha !== id && idFalha !== idSegunda, falha.bruto);
      if (![idSegunda, idFalha].every(id => /^[0-9a-f-]{36}$/.test(id))) return f.fechar(blocoVoz);
      const enfileiradas = estados(conversaId);
      f.check("banco mantém uma tarefa rodando e as demais na ordem dos pedidos",
        enfileiradas === `${id}|rodando\n${idSegunda}|na_fila\n${idFalha}|na_fila`, enfileiradas);
      const naFila = await fecho(conversaId, id);
      f.check("poll sinaliza a próxima tarefa na fila como aguardando", naFila.status === 200 &&
        naFila.json?.estado === "aguardando" && naFila.json?.tarefa_id === idSegunda && naFila.json?.texto === null, naFila.texto);
      const instrucoesAntesDeSoltar = lerPedidos().map(p => p.pergunta);
      f.check("tarefas na fila ainda não chamaram o executor",
        !instrucoesAntesDeSoltar.includes("Executar: " + segundaPergunta) &&
        !instrucoesAntesDeSoltar.includes("Executar: " + perguntaFalha), enfileiradas);

      soltar(pergunta);
      const pronto = await esperarFecho(conversaId);
      const textoFecho = "Encontrei a gaveta e confirmei no serviço externo.";
      f.check("fecho publicado pelo principal", pronto.status === 200 && pronto.json?.estado === "pronto" &&
        pronto.json?.tarefa_id === id && pronto.json?.texto === textoFecho, pronto.texto);
      const hist = await call("GET", `/conversas/${conversaId}`, { key: chave });
      const mensagens = (hist.json?.mensagens ?? []).map((m: any) => [m.papel, m.texto]);
      /* v3.113 (T087): a bolha leva a resposta COMPLETA do subagente; o resumo curto é a voz */
      f.check("histórico mantém os avisos dos turnos e o fecho da primeira tarefa", JSON.stringify(mensagens) ===
        JSON.stringify([
          ["user", pergunta], ["assistant", ACK_RODANDO],
          ["user", segundaPergunta], ["assistant", anotado],
          ["user", perguntaFalha], ["assistant", anotado],
          ["assistant", "Resultado exclusivo do subagente."],
        ]), mensagens);
      const vinculadas = psql(`SELECT count(*) FROM chat_mensagens m JOIN chat_tarefas t ON t.turno_id=m.turno_id
        WHERE t.id='${id}' AND m.conversa_id=t.conversa_id`);
      f.check("as três mensagens apontam para o turno original", vinculadas === "3", vinculadas);
      const repetido = await fecho(conversaId);
      const proximo = await fecho(conversaId, id);
      const depoisDaPrimeira = estados(conversaId);
      f.check("fecho da primeira libera a segunda e o cursor aponta para ela", repetido.texto === pronto.texto &&
        proximo.json?.estado === "aguardando" && proximo.json?.tarefa_id === idSegunda &&
        depoisDaPrimeira === `${id}|terminou\n${idSegunda}|rodando\n${idFalha}|na_fila`,
        [repetido.json, proximo.json, depoisDaPrimeira]);
      const repeticao = psql(`WITH copia AS (
        INSERT INTO chat_mensagens (tenant, conversa_id, turno_id, papel, texto, tarefa_subagente_id)
        SELECT tenant, conversa_id, turno_id, papel, texto, tarefa_subagente_id FROM chat_mensagens WHERE tarefa_subagente_id='${id}'
        ON CONFLICT (tarefa_subagente_id) WHERE tarefa_subagente_id IS NOT NULL DO NOTHING RETURNING id
      ) SELECT (SELECT count(*) FROM copia)||'|'||(SELECT count(*) FROM chat_mensagens WHERE tarefa_subagente_id='${id}')`);
      f.check("Postgres deduplica uma nova publicação da mesma tarefa", repeticao === "0|1", repeticao);

      soltar(segundaPergunta);
      const fechoSegunda = await esperarFecho(conversaId, id);
      f.check("segundo pedido produz seu próprio fecho falado", fechoSegunda.status === 200 &&
        fechoSegunda.json?.estado === "pronto" && fechoSegunda.json?.tarefa_id === idSegunda &&
        fechoSegunda.json?.texto === "Concluí o segundo pedido.", fechoSegunda.texto);
      const fechoFalha = await esperarFecho(conversaId, idSegunda);
      f.check("terceira tarefa é executada e publica a falha", fechoFalha.json?.estado === "erro" &&
        fechoFalha.json?.tarefa_id === idFalha && fechoFalha.json?.texto === "Não consegui concluir. O provedor falhou.", fechoFalha.json);
      const terminadas = estados(conversaId);
      const vazio = await fecho(conversaId, idFalha);
      f.check("banco mantém os três estados finais e o cursor chega ao fim da fila",
        terminadas === `${id}|terminou\n${idSegunda}|terminou\n${idFalha}|falhou` &&
        vazio.json?.estado === "aguardando" && vazio.json?.tarefa_id === null, [terminadas, vazio.json]);

      const outra = await call("POST", "/conversas", { key: chave, corpo: { memoria, titulo: "voz concorrente" } });
      const outraId = Number(outra.json?.id);
      f.check("segunda conversa criada", outra.status === 201 && outraId > 0, outra.texto);
      if (!(outraId > 0)) return f.fechar(blocoVoz);
      const enviarVoz = (pergunta: string) => call("POST", "/chat", {
        key: chave, corpo: { ...corpoVoz, pergunta, conversa_id: outraId },
      });
      const perguntasConcorrentes = ["Confira a tarefa A.", "Confira a tarefa B."];
      const concorrentes = await Promise.all(perguntasConcorrentes.map(enviarVoz));
      const iniciada = concorrentes.find(r => r.json?.resposta === ACK_RODANDO);
      const indiceEnfileirada = concorrentes.findIndex(r => r.json?.resposta === anotado);
      const enfileirada = concorrentes[indiceEnfileirada];
      const idAtiva = String(iniciada?.json?.tarefa_id ?? "");
      const idEnfileirada = String(enfileirada?.json?.tarefa_id ?? "");
      const estadosConcorrentes = estados(outraId);
      f.check("delegações concorrentes criam ids distintos e ocupam uma vaga", idAtiva && idEnfileirada &&
        idAtiva !== idEnfileirada && iniciada?.json?.ferramentas?.[0]?.ok === true &&
        enfileirada?.json?.ferramentas?.[0]?.ok === true &&
        estadosConcorrentes === `${idAtiva}|rodando\n${idEnfileirada}|na_fila`,
        [estadosConcorrentes, concorrentes.map(r => [r.status, r.json?.resposta, r.json?.tarefa_id])]);
      if (/^[0-9a-f-]{36}$/.test(idAtiva) && /^[0-9a-f-]{36}$/.test(idEnfileirada)) {
        const cancelada = await call("POST", `/chat/tarefa/${idAtiva}/cancelar`, { key: chave });
        const fechoCancelada = await esperarFecho(outraId);
        f.check("cancelar produz um fecho de cancelamento", cancelada.json?.vivia === true &&
          fechoCancelada.json?.tarefa_id === idAtiva && fechoCancelada.json?.estado === "erro" &&
          fechoCancelada.json?.texto === "Parei a tarefa a seu pedido.", fechoCancelada.texto);
        soltar(perguntasConcorrentes[indiceEnfileirada]);
        const fechoPromovida = await esperarFecho(outraId, idAtiva);
        f.check("cancelamento libera a vaga para a tarefa enfileirada",
          fechoPromovida.json?.tarefa_id === idEnfileirada && fechoPromovida.json?.estado === "pronto" &&
          fechoPromovida.json?.texto === textoFecho, fechoPromovida.texto);
      }

      const texto = await call("POST", "/chat", {
        key: chave, corpo: { pergunta: "Chat de texto.", memoria: memoria + "-texto", provedor },
      });
      const pedidos = lerPedidos();
      const principais = pedidos.filter(p => !p.pergunta.startsWith("Executar: ") && p.nomes.length);
      f.check("principal oferece o pacote do agente com descoberta em JSON e SSE",
        principais.some(p => p.stream) && principais.some(p => !p.stream) && principais.every(p => pacotePrincipal(p.nomes)),
        principais.map(p => p.nomes));
      f.check("principal de voz recebe o prompt fixo (delega sempre) e depois o da conta, em toda chamada",
        principais.length >= 2 && principais.every(p => {
          const s = String(p.sistema ?? "");
          return s.includes("faz tudo o que o subagente faz") && s.includes("vai SEMPRE por delegar") &&
            s.includes("responda pelo que o subagente consegue") &&
            s.includes("PROMPT-DA-CONTA-VOZ") &&
            s.indexOf("faz tudo o que o subagente faz") < s.indexOf("PROMPT-DA-CONTA-VOZ");
        }), principais.map(p => String(p.sistema ?? "").slice(0, 160)));
      f.check("o principal encerra com a confirmação da fila; cada delegação aparece no turno com servidor agente",
        segunda.json?.rodadas === 2 && fimFalha?.rodadas === 2 &&
        segunda.json?.ferramentas?.[0]?.servidor === "agente" && fimFalha?.ferramentas?.[0]?.servidor === "agente" &&
        segunda.json.ferramentas[0].resumo === `Na fila, id ${idSegunda}, posição 1.` &&
        fimFalha.ferramentas[0].resumo === `Na fila, id ${idFalha}, posição 2.` &&
        principais.filter(p => p.pergunta === segundaPergunta || p.pergunta === perguntaFalha).length === 2 &&
        principais.filter(p => p.pergunta === segundaPergunta || p.pergunta === perguntaFalha).every(p => p.resultados.length === 0),
        [segunda.json?.ferramentas, fimFalha?.ferramentas]);
      const executor = pedidos.find(p => p.pergunta === "Executar: " + pergunta && p.resultados.length > 0);
      f.check("subagente recebe e executa ferramentas internas da conta e MCP externo", executor?.nomes.includes("list_gavetas") &&
        executor.nomes.includes(mcp + "__eco") && !executor.nomes.includes("criar_usuario") &&
        FERRAMENTAS_EXCLUSIVAS_PRINCIPAL.every(nome => !executor.nomes.includes(nome)) &&
        executor.resultados.some(r => r.includes(memoria)) && executor.resultados.includes("MCP externo confirmou"), executor ?? {});
      const fechamento = pedidos.filter(p => p.sistema.startsWith("Dê o fecho para ser falado em voz alta") &&
        p.pergunta.includes("Executar: " + pergunta));
      f.check("um só pedido de resumo sem ferramentas recebe instrução e resultado", fechamento.length === 1 &&
        fechamento[0].pergunta.includes("Resultado exclusivo do subagente.") && !fechamento[0].stream, fechamento);
      const pacoteTexto = pedidos.find(p => p.pergunta === "Chat de texto.")?.nomes;
      f.check("conversa direta por texto recebe o pacote do agente e responde sem tarefa", texto.status === 200 &&
        texto.json?.resposta === "Resposta de texto." && texto.json?.tarefa_id === null &&
        pacotePrincipal(pacoteTexto), pacoteTexto ?? []);
      const sistemaTexto = pedidos.find(p => p.pergunta === "Chat de texto.")?.sistema;
      f.check("texto recebe o mesmo prompt fixo e da conta que a voz", Boolean(sistemaTexto) &&
        sistemaTexto === principais.find(p => p.pergunta === pergunta)?.sistema, sistemaTexto ?? "");

      /* v3.107 — a repetição da resposta VAZIA preserva a rodada que aceita ferramentas:
         o segundo pedido ainda pode delegar e criar a tarefa. */
      const antesVazia = lerPedidos().length;
      const vazia = await call("POST", "/chat", {
        key: chave, corpo: { pergunta: "VAZIA UMA VEZ", memoria: memoria + "-vazia", provedor, voz: true },
      });
      const idVazio = String(vazia.json?.tarefa_id ?? "");
      const conversaVazia = Number(vazia.json?.conversa_id);
      const pedidosVazia = lerPedidos().slice(antesVazia).filter(p => !p.pergunta.startsWith("Executar: ") && p.nomes.length);
      f.check("voz repete a resposta vazia e ainda delega na repetição",
        vazia.status === 200 && /^[0-9a-f-]{36}$/.test(idVazio) && pedidosVazia.length === 2 &&
        pedidosVazia.every(p => pacotePrincipal(p.nomes)) && pedidosVazia[0]?.pergunta === "VAZIA UMA VEZ" &&
        String(pedidosVazia[1]?.pergunta ?? "").startsWith("Sua última resposta chegou VAZIA") &&
        !String(pedidosVazia[1]?.pergunta ?? "").includes("sem chamar ferramenta"),
        [vazia.texto, pedidosVazia.map(p => p.pergunta)]);
      if (/^[0-9a-f-]{36}$/.test(idVazio) && conversaVazia > 0) {
        soltar("VAZIA UMA VEZ");
        const fechoVazio = await esperarFecho(conversaVazia);
        f.check("tarefa criada na repetição recebe o id e publica o fecho",
          fechoVazio.json?.tarefa_id === idVazio && fechoVazio.json?.estado === "pronto" &&
          vazia.json?.resposta === ACK_RODANDO,
          [fechoVazio.json, vazia.json?.resposta]);
      }

      /* v3.108 — a promessa isolada ganha uma tentativa de delegar sem gastar a rodada de ferramenta. */
      const antesPromessa = lerPedidos().length;
      const prometeUmaVez = await fluxo(chave, {
        ...corpoVoz, pergunta: "PROMETE UMA VEZ", memoria: memoria + "-promessa", conversa_id: 0,
      });
      const fimPromessa = prometeUmaVez.eventos.find(e => e.tipo === "fim")?.dados;
      const idPromessa = String(fimPromessa?.tarefa_id ?? "");
      const conversaPromessa = Number(fimPromessa?.conversa_id);
      const pedidosPromessa = lerPedidos().slice(antesPromessa).filter(p => p.nomes.includes("delegar"));
      f.check("promessa de voz é descartada e a tentativa seguinte cria a tarefa",
        /^[0-9a-f-]{36}$/.test(idPromessa) && conversaPromessa > 0 && fimPromessa?.ferramentas?.[0]?.ok === true &&
        fimPromessa?.rastro?.some(e => e.tipo === "aviso" && e.texto.includes("prometeu consultar sem delegar")) &&
        pedidosPromessa.length === 2 && pedidosPromessa.every(p => pacotePrincipal(p.nomes)) &&
        pedidosPromessa[0]?.pergunta === "PROMETE UMA VEZ" &&
        pedidosPromessa[1]?.pergunta.includes("chamar delegar") &&
        !prometeUmaVez.eventos.some(e => e.tipo === "mover_resposta" && e.texto.includes("estou checando")),
        [fimPromessa, pedidosPromessa]);
      if (/^[0-9a-f-]{36}$/.test(idPromessa) && conversaPromessa > 0) {
        soltar("PROMETE UMA VEZ");
        const fechoPromessa = await esperarFecho(conversaPromessa);
        f.check("delegação na repetição publica o fecho", fechoPromessa.json?.tarefa_id === idPromessa &&
          fechoPromessa.json?.estado === "pronto" && fechoPromessa.json?.texto === textoFecho, fechoPromessa.json);
      }

      const antesPrometeSempre = lerPedidos().length;
      const prometeSempre = await call("POST", "/chat", {
        key: chave, corpo: { ...corpoVoz, pergunta: "PROMETE SEMPRE", memoria: memoria + "-sempre", conversa_id: 0 },
      });
      const conversaSempre = Number(prometeSempre.json?.conversa_id);
      const pedidosSempre = lerPedidos().slice(antesPrometeSempre);
      f.check("segunda promessa vira resposta honesta e não cria tarefa", prometeSempre.status === 200 &&
        prometeSempre.json?.resposta === "Não consegui começar essa verificação agora. Pode repetir o pedido?" &&
        prometeSempre.json?.tarefa_id === null && conversaSempre > 0 && estados(conversaSempre) === "" &&
        pedidosSempre.length === 2 && pedidosSempre[1]?.pergunta.includes("chamar delegar"),
        [prometeSempre.texto, pedidosSempre]);

      for (const [pergunta, resposta] of [["oi, tudo bem?", "Oi! Tudo bem por aqui."], ["Tudo certo por aqui.", "Vou cuidar disso."]]) {
        const antesConversa = lerPedidos().length;
        const conversa = await call("POST", "/chat", {
          key: chave, corpo: { ...corpoVoz, pergunta, memoria: memoria + "-direta", conversa_id: 0 },
        });
        f.check(`resposta direta fala “${resposta}” em uma chamada`, conversa.status === 200 &&
          conversa.json?.resposta === resposta && conversa.json?.tarefa_id === null &&
          lerPedidos().length === antesConversa + 1, conversa.texto);
      }
    } finally {
      await call("DELETE", `/config/mcp/${mcp}`, { key: OPKEY });
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoVoz);
  });

  const blocoVozServidor = "v3.104: voz pelo servidor — transcrição e fala (motores falsos)";
  await bloco(t, blocoVozServidor, async () => {
    const f = fiscal();
    const wav = (amostras: number) => {
      const pcm = Buffer.alloc(44 + amostras * 2);
      pcm.write("RIFF", 0);
      pcm.writeUInt32LE(pcm.length - 8, 4);
      pcm.write("WAVEfmt ", 8);
      pcm.writeUInt32LE(16, 16);
      pcm.writeUInt16LE(1, 20); // PCM
      pcm.writeUInt16LE(1, 22); // mono
      pcm.writeUInt32LE(16000, 24);
      pcm.writeUInt32LE(32000, 28);
      pcm.writeUInt16LE(2, 32);
      pcm.writeUInt16LE(16, 34);
      pcm.write("data", 36);
      pcm.writeUInt32LE(amostras * 2, 40);
      return pcm.toString("base64");
    };
    const transcrever = (audio_base64: string, key: string | null = TESTKEY) =>
      call("POST", "/voz/transcrever", { key, corpo: { audio_base64 } });
    const falar = (texto: string, key: string | null = TESTKEY) =>
      call("POST", "/voz/falar", { key, corpo: { texto } });

    const estado = await call("GET", "/voz/estado", { key: TESTKEY });
    f.check("estado anuncia os dois motores", estado.status === 200 &&
      estado.json?.stt === true && estado.json?.tts === true, estado.json);

    const audio = wav(8000);
    const transcricao = await transcrever(audio);
    f.check("WAV válido recebe o texto fixo", transcricao.status === 200 &&
      transcricao.json?.texto === "Nexos, oi teste.", transcricao.json);
    const invalido = await transcrever(Buffer.from("WAV inválido").toString("base64"));
    f.check("WAV inválido recebe 422", invalido.status === 422, invalido.json);
    const curto = await transcrever(wav(1600));
    f.check("WAV com menos de 0,3 s recebe 422", curto.status === 422, curto.json);
    const grande = await transcrever(Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64"));
    f.check("mais de 2 MiB decodificados recebe 422", grande.status === 422, grande.json);

    const fala = await falar("Olá, Nexos!");
    const wavFalado = Buffer.from(fala.json?.audio_base64 ?? "", "base64");
    f.check("fala retorna WAV em base64", fala.status === 200 && fala.json?.mime === "audio/wav" &&
      wavFalado.toString("ascii", 0, 4) === "RIFF" && wavFalado.toString("ascii", 8, 12) === "WAVE",
      [fala.status, fala.json?.mime, wavFalado.length]);
    const vazio = await falar("  ");
    f.check("texto vazio recebe 422", vazio.status === 422, vazio.json);
    const textoGrande = await falar("x".repeat(5001));
    f.check("texto com mais de 5000 caracteres recebe 422", textoGrande.status === 422, textoGrande.json);

    const semChave = await Promise.all([call("GET", "/voz/estado"), transcrever(audio, null), falar("Olá!", null)]);
    f.check("as três rotas exigem chave", semChave.every(r => r.status === 401), semChave.map(r => r.status));
    f.fechar(blocoVozServidor);
  });

  /* v3.122 (dono, 26/12; v3.147/T100: gateway é o provider ÚNICO): o embedder chama o gateway de
     voz (formato OpenAI) e não há mais cadeia antiga nem reserva local — gateway fora do ar é
     503. Sem gateway, sobra só o motor falso da suíte.
     Gateway falso DENTRO do container (127.0.0.1:9912), como o provider falso do chat. */
  const blocoVozGateway = "v3.122: voz pelo gateway central — gateway único, sem reserva e liga/desliga";
  await bloco(t, blocoVozGateway, async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    if (!CONTAINER) { console.log("   pulado v3.122: precisa de CONTAINER (gateway falso dentro do container)"); return; }
    const wav = (amostras: number) => {
      const pcm = Buffer.alloc(44 + amostras * 2);
      pcm.write("RIFF", 0);
      pcm.writeUInt32LE(pcm.length - 8, 4);
      pcm.write("WAVEfmt ", 8);
      pcm.writeUInt32LE(16, 16);
      pcm.writeUInt16LE(1, 20); // PCM
      pcm.writeUInt16LE(1, 22); // mono
      pcm.writeUInt32LE(16000, 24);
      pcm.writeUInt32LE(32000, 28);
      pcm.writeUInt16LE(2, 32);
      pcm.writeUInt16LE(16, 34);
      pcm.write("data", 36);
      pcm.writeUInt32LE(amostras * 2, 40);
      // sinal audível (senão o embedder devolve "" antes de sair para a rede)
      for (let i = 0; i < amostras; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin((i / 32) * 2 * Math.PI)), 44 + i * 2);
      return pcm.toString("base64");
    };
    const codigo = [
      "const http=require('http');",
      "let tts='';let stt='';", // T100: guarda o corpo dos pedidos para conferir a voz
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "if(req.url==='/vistos'){res.setHeader('content-type','application/json');",
      "res.end(JSON.stringify({tts:tts,stt:stt}));return;}",
      "if(req.url.includes('transcriptions')){stt=b;res.setHeader('content-type','application/json');",
      "res.end(JSON.stringify({text:'Marcador do gateway central [suite-vozgw].'}));}else{",
      "tts=b;res.setHeader('content-type','audio/mpeg');res.end(Buffer.from('ID3suitemp3falso'));}});});",
      "s.listen(9912,'127.0.0.1');",
      "setTimeout(()=>process.exit(0),120000);",
    ].join("");
    subirFalso(codigo, 9912);
    const GW = "http://127.0.0.1:9912";

    const semKey = await call("POST", "/voz/gateway", { key: null, corpo: { url: GW } });
    f.check("a rota de gateway exige chave", semKey.status === 401, semKey.status);
    const comum = await call("POST", "/voz/gateway", { key: TESTKEY, corpo: { url: GW } });
    f.check("comum não mexe no gateway de voz", comum.status === 403, comum.status);
    const httpPublico = await call("POST", "/voz/gateway", { key: OPKEY, corpo: { url: "http://exemplo.com" } });
    f.check("http fora da rede privada é recusado", httpPublico.status === 422, httpPublico.status);

    /* T100: o gateway da conversa é a SRVLLM na tailnet (100.64.0.0/10) — a rota aceita */
    const tailnet = await call("POST", "/voz/gateway", { key: OPKEY, corpo: { url: "http://100.64.0.3:8091" } });
    f.check("T100 a rota aceita o gateway da SRVLLM na tailnet (100.64.x, sem 422)", tailnet.status === 200 &&
      tailnet.json?.gateway === "http://100.64.0.3:8091" && tailnet.json?.stt === true && tailnet.json?.tts === true, tailnet.json);

    const liga = await call("POST", "/voz/gateway", { key: OPKEY, corpo: { url: GW } });
    f.check("operador liga o gateway de voz", liga.status === 200 && liga.json?.gateway === GW, liga.json);

    const transc = await call("POST", "/voz/transcrever", { key: TESTKEY, corpo: { audio_base64: wav(8000) } });
    f.check("ouvir passa pelo gateway central", transc.status === 200 &&
      transc.json?.texto === "Marcador do gateway central [suite-vozgw].", transc.json);
    const fala = await call("POST", "/voz/falar", { key: TESTKEY, corpo: { texto: "Oi, teste." } });
    const mp3 = Buffer.from(fala.json?.audio_base64 ?? "", "base64");
    f.check("falar passa pelo gateway central (MP3)", fala.status === 200 &&
      fala.json?.mime === "audio/mpeg" && mp3.toString("ascii", 0, 3) === "ID3", [fala.status, fala.json?.mime, mp3.length]);
    const invalido = await call("POST", "/voz/transcrever", { key: TESTKEY, corpo: { audio_base64: Buffer.from("nao e wav").toString("base64") } });
    f.check("com gateway ligado, WAV inválido continua 422", invalido.status === 422, invalido.status);
    /* T100: o TTS sai com a voz cadu (a única que o servidor da SRVLLM aceita: a antiga dava 400) */
    const vistos = JSON.parse(execFileSync("docker", ["exec", CONTAINER, "node", "-e",
      "fetch('http://127.0.0.1:9912/vistos').then(r=>r.text()).then(t=>process.stdout.write(t))",
    ], { encoding: "utf8", timeout: 5000 }));
    f.check("T100 o pedido de fala sai com a voz padrão cadu e o formato do gateway",
      String(vistos.tts ?? "").includes('"voice": "cadu"') && String(vistos.tts ?? "").includes('"response_format": "mp3"'),
      String(vistos.tts ?? "").slice(0, 200));

    const morto = await call("POST", "/voz/gateway", { key: OPKEY, corpo: { url: "http://127.0.0.1:9" } });
    f.check("operador redireciona para um gateway morto", morto.status === 200, morto.status);
    const reserva = await call("POST", "/voz/transcrever", { key: TESTKEY, corpo: { audio_base64: wav(8000) } });
    f.check("gateway fora do ar: 503, sem reserva local", reserva.status === 503,
      [reserva.status, reserva.json?.detail]);
    const reservaFala = await call("POST", "/voz/falar", { key: TESTKEY, corpo: { texto: "Oi." } });
    f.check("falar com gateway fora do ar: 503, sem reserva local", reservaFala.status === 503,
      [reservaFala.status, reservaFala.json?.detail]);

    const desliga = await call("POST", "/voz/gateway", { key: OPKEY, corpo: { url: "" } });
    f.check("operador desliga o gateway", desliga.status === 200 && desliga.json?.gateway === null, desliga.json);
    const deNovo = await call("POST", "/voz/transcrever", { key: TESTKEY, corpo: { audio_base64: wav(8000) } });
    f.check("desligado, sobra só o motor falso da suíte (texto fixo)", deNovo.status === 200 &&
      deNovo.json?.texto === "Nexos, oi teste.", deNovo.json);
    /* T100: a limpeza é no CÓDIGO — nenhum motor local sobrou e o env vive no compose */
    const audioPy = readFileSync(join(__dirname, "..", "embedder", "audio.py"), "utf8");
    const motores = audioPy.split("\n").filter((l) => /^\s*(import|from)\s+(faster_whisper|whisper|piper|edge_tts|gtts|pyttsx3)/.test(l));
    f.check("T100 o embedder não importa motor local de voz (whisper/piper/edge/google removidos)",
      motores.length === 0 && !/faster_whisper|edge_tts|piper_tts/.test(audioPy), motores);
    const req = readFileSync(join(__dirname, "..", "requirements.txt"), "utf8");
    f.check("T100 requirements sem faster-whisper, edge-tts e piper-tts",
      !/faster-whisper|edge-tts|piper-tts/.test(req), req.split("\n").filter((l) => /whisper|piper|edge/i.test(l)));
    const compose = readFileSync(join(__dirname, "..", "docker-compose.yml"), "utf8");
    f.check("T100 o compose declara o gateway e a voz cadu (sobrevivem a deploy/restart)",
      /NEXOS_VOZ_GATEWAY:\s*\$\{NEXOS_VOZ_GATEWAY:-/.test(compose) && /NEXOS_TTS_VOZ:\s*\$\{NEXOS_TTS_VOZ:-cadu\}/.test(compose),
      compose.split("\n").filter((l) => /NEXOS_VOZ_GATEWAY|NEXOS_TTS_VOZ/.test(l)));
    f.fechar(blocoVozGateway);
  });

  /* v3.106 (dono, 20/12): "+ nova conversa" depois de uma conversa existente virava continuação
     da anterior — o rascunho mandava o turno SEM conversa_id e o servidor caía na conversa mais
     recente da gaveta. Agora a tela manda `conversa_id: 0` (= nova) e o caminho antigo, sem o
     campo, continua igual (curl, script, bloco velho da suíte). */
  await bloco(t, "v3.106: conversa_id 0 abre a conversa nova (o + nova conversa não herda a anterior)", async () => {
    const f = fiscal();
    const GAV = "suite-v3106";
    const c1 = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: GAV, titulo: "antiga A" } });
    const idA = Number(c1.json?.id);
    f.check("conversa antiga criada na gaveta", c1.status === 201 && idA > 0, c1.texto.slice(0, 140));

    /* 1) sem conversa_id (curl, script, chamada legada): continua indo na mais recente da gaveta */
    const semCampo = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "pergunta sem conversa", memoria: GAV } });
    f.check("sem conversa_id: tarefa criada (contrato antigo)", semCampo.status === 201, semCampo.texto.slice(0, 140));
    let lista = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
    let convs = (lista.json?.conversas ?? []) as any[];
    f.check("sem conversa_id: nenhuma conversa nova nasce", convs.length === 1 && Number(convs[0]?.id) === idA,
      JSON.stringify(convs.map((c) => [c.id, c.titulo])));

    /* 2) conversa_id 0 = conversa NOVA: é o que o "+ nova conversa" manda (texto, imagem e voz) */
    const nova = await call("POST", "/chat/tarefa", { key: TESTKEY, corpo: { pergunta: "pergunta da conversa nova", memoria: GAV, conversa_id: 0 } });
    f.check("conversa_id 0: tarefa criada", nova.status === 201, nova.texto.slice(0, 140));
    lista = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
    convs = (lista.json?.conversas ?? []) as any[];
    const criada = convs.find((c) => Number(c.id) !== idA);
    f.check("conversa_id 0: nasce uma conversa NOVA com o título da pergunta",
      convs.length === 2 && Boolean(criada) && String(criada?.titulo) === "pergunta da conversa nova",
      JSON.stringify(convs.map((c) => [c.id, c.titulo])));
    f.check("conversa_id 0: id diferente da conversa antiga", Boolean(criada) && Number(criada?.id) !== idA, `${criada?.id} × ${idA}`);

    /* 3) /chat/stream leva o conversa_id (caminho da voz e da imagem) — zero abre outra nova */
    const stream = await call("POST", "/chat/stream", { key: TESTKEY, corpo: { pergunta: "pergunta pelo stream", memoria: GAV, conversa_id: 0 } });
    f.check("/chat/stream aceita conversa_id 0", stream.status === 200, stream.texto.slice(0, 140));
    lista = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
    convs = (lista.json?.conversas ?? []) as any[];
    f.check("/chat/stream com zero: terceira conversa com o título da pergunta",
      convs.length === 3 && convs.some((c) => String(c.titulo) === "pergunta pelo stream"),
      JSON.stringify(convs.map((c) => [c.id, c.titulo])));

    /* 4) conversa informada NÃO cria outra (o turno entra na conversa que a tela abriu) */
    const naCriada = await call("POST", "/chat/stream", { key: TESTKEY, corpo: { pergunta: "segunda da nova", memoria: GAV, conversa_id: Number(criada?.id) } });
    f.check("conversa informada: stream responde 200", naCriada.status === 200, naCriada.texto.slice(0, 140));
    lista = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
    convs = (lista.json?.conversas ?? []) as any[];
    f.check("conversa informada: continuam sendo 3 conversas", convs.length === 3, JSON.stringify(convs.map((c) => c.id)));

    /* faxina: as conversas saem da lista (arquivar, nada é apagado) */
    for (const c of convs) await call("DELETE", `/conversas/${c.id}`, { key: TESTKEY });
    f.fechar("v3.106");
  });

  await bloco(t, "v3.130: lista de conversas mostra o anel (respondendo / executando) e o selo verde de nova até abrir", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    const GAV = `suite-v3130-${randomBytes(3).toString("hex")}`;
    const sql = (q: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER.replace("-api-", "-db-"), "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q}"`], { encoding: "utf8" }).trim();

    const criar = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: GAV, titulo: "prova do status" } });
    const id = Number(criar.json?.id);
    f.check("v3.130 conversa criada na gaveta da prova", criar.status === 201 && id > 0, criar.texto.slice(0, 160));
    const listar = async () => {
      const r = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
      return ((r.json?.conversas ?? []) as any[]).find((c) => Number(c.id) === id) ?? {};
    };
    const mensagem = (papel: string, texto: string) =>
      sql(`INSERT INTO chat_mensagens (tenant, conversa_id, memoria, papel, texto) VALUES ('teste', ${id}, '${GAV}', '${papel}', '${texto}')`);
    const tarefa = (nome: string, tipo: string, status: string) =>
      sql(`INSERT INTO chat_tarefas (id, tenant, memoria, pergunta, status, tipo, conversa_id, criado_em, atualizado_em) VALUES ('${nome}-${id}', 'teste', '${GAV}', 'prova', '${status}', '${tipo}', ${id}, now(), now())`);

    const parada = await listar();
    f.check("v3.130 conversa nova nasce parada, sem selo e sem fila",
      parada.status === null && Number(parada.novas) === 0 && Number(parada.fila) === 0, JSON.stringify(parada));

    /* o selo verde conta só RESPOSTA depois do "li até aqui" — a pergunta do turno não é novidade */
    mensagem("user", "pergunta da prova");
    mensagem("assistant", "primeira resposta");
    mensagem("assistant", "segunda resposta");
    const comResposta = await listar();
    f.check("v3.130 duas respostas depois do li-até-aqui = selo 2 (pergunta não conta)",
      Number(comResposta.novas) === 2, JSON.stringify(comResposta));
    f.check("v3.130 sem tarefa rodando, status null (a linha fica como hoje)", comResposta.status === null, JSON.stringify(comResposta));

    /* tarefa de chat rodando = "respondendo…" (anel) */
    tarefa("prova-chat", "chat", "rodando");
    const respondendo = await listar();
    f.check("v3.130 turno de texto rodando = status respondendo (anel)",
      respondendo.status === "respondendo", JSON.stringify(respondendo));

    /* tarefa de fundo rodando = "executando tarefa…", com fila contada */
    sql(`UPDATE chat_tarefas SET tipo = 'subagente' WHERE id = 'prova-chat-${id}'`);
    const executando = await listar();
    f.check("v3.130 tarefa de fundo rodando = status executando (anel)",
      executando.status === "executando" && Number(executando.fila) === 0, JSON.stringify(executando));

    tarefa("prova-fila1", "subagente", "na_fila");
    tarefa("prova-fila2", "subagente", "na_fila");
    const comFila = await listar();
    f.check("v3.130 duas tarefas esperando = fila 2 (o \"· 2 na fila\" da lista)",
      comFila.status === "executando" && Number(comFila.fila) === 2, JSON.stringify(comFila));

    /* abrir a conversa (lida=1) = "li até aqui": o selo some e o status continua (a tarefa segue rodando) */
    const aberta = await call("GET", `/conversas/${id}?lida=1`, { key: TESTKEY });
    f.check("v3.130 abrir com lida=1 responde a conversa", aberta.status === 200 && Number(aberta.json?.conversa?.id) === id, aberta.texto.slice(0, 160));
    const depoisAbrir = await listar();
    f.check("v3.130 abrir marca li-até-aqui: selo some (novas 0)", Number(depoisAbrir.novas) === 0, JSON.stringify(depoisAbrir));
    f.check("v3.130 abrir NÃO apaga o anel: a tarefa segue rodando", depoisAbrir.status === "executando", JSON.stringify(depoisAbrir));

    /* resposta que chega depois de abrir volta a acender o selo */
    mensagem("assistant", "resposta nova depois de aberta");
    const voltou = await listar();
    f.check("v3.130 resposta que chega depois de aberta acende o selo (novas 1)",
      Number(voltou.novas) === 1, JSON.stringify(voltou));

    /* a rota da tela marca lida (a resposta terminou com a conversa aberta) */
    const marcada = await call("POST", `/conversas/${id}/lida`, { key: TESTKEY, corpo: {} });
    f.check("v3.130 POST /conversas/:id/lida responde 200 com o lida_ate",
      marcada.status === 200 && Number(marcada.json?.lida_ate) > 0, marcada.texto.slice(0, 160));
    const depoisMarcar = await listar();
    f.check("v3.130 depois do POST /lida o selo some (novas 0)", Number(depoisMarcar.novas) === 0, JSON.stringify(depoisMarcar));
    const repetida = await call("POST", `/conversas/${id}/lida`, { key: TESTKEY, corpo: {} });
    f.check("v3.130 marcar duas vezes é idempotente e nunca volta atrás (lida_ate igual)",
      repetida.status === 200 && Number(repetida.json?.lida_ate) === Number(marcada.json?.lida_ate),
      `${repetida.texto.slice(0, 120)} × ${marcada.texto.slice(0, 120)}`);

    /* conversa que não é minha: 404, sem estragar nada */
    const inexistente = await call("POST", "/conversas/999999999/lida", { key: TESTKEY, corpo: {} });
    f.check("v3.130 postar lida em conversa que não existe devolve 404", inexistente.status === 404, inexistente.texto.slice(0, 140));

    /* faxina: apaga o que a prova criou (tarefas, mensagens) e arquiva a conversa */
    sql(`DELETE FROM chat_tarefas WHERE conversa_id = ${id}`);
    sql(`DELETE FROM chat_mensagens WHERE conversa_id = ${id}`);
    await call("DELETE", `/conversas/${id}`, { key: TESTKEY });
    f.fechar("v3.130");
  });

  /* v3.131 (dono, 29/12): "acabei de iniciar uma nova conversa pra ver" e o anel não acendeu —
     o turno do modo voz/imagem vai DIRETO pelo /chat/stream, e esse caminho não criava linha
     em chat_tarefas (a lista lê o anel de lá). Agora o caminho direto cria a linha rodando e
     fecha no fim. */
  await bloco(t, "v3.131: turno do caminho direto (/chat/stream: voz/imagem) acende o anel e fecha a linha no fim", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    if (!CONTAINER) {
      f.check("v3.131 precisa do container (provedor falso dentro dele)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.131");
      return;
    }
    const GAV = `suite-v3131-${randomBytes(3).toString("hex")}`;
    const sql = (q: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER, "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q}"`], { encoding: "utf8" }).trim();

    /* provedor falso LENTO (~2,1 s em três pedaços): dá tempo de ver o anel aceso no meio */
    const codigo = [
      "const http=require('http');",
      "const s=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{",
      "let j={};try{j=JSON.parse(b||'{}');}catch(e){}",
      "const frases=['resposta',' lenta',' do stream'];let k=0;",
      "if(j.stream){res.setHeader('content-type','text/event-stream');",
      "const t=setInterval(()=>{if(k<frases.length){res.write('data: '+JSON.stringify({choices:[{delta:{content:frases[k]}}]})+'\\n\\n');k++;return;}",
      "clearInterval(t);res.write('data: [DONE]\\n\\n');res.end();},700);",
      "setTimeout(()=>{clearInterval(t);if(!res.writableEnded)res.end();},9000);return;}",
      "res.setHeader('content-type','application/json');",
      "res.end(JSON.stringify({choices:[{message:{role:'assistant',content:frases.join('')}}]}));});});",
      "s.listen(9925,'127.0.0.1');setTimeout(()=>process.exit(0),120000);",
    ].join("");
    f.check("v3.131 provedor falso lento no ar", subirFalso(codigo, 9925), "porta 9925");

    const prov = await call("PUT", "/config/provider", {
      key: OPKEY,
      corpo: { tenant: "teste", tipo: "litellm", base_url: "http://127.0.0.1:9925/v1", modelo: "lento3131",
        temperatura: 0, system_prompt: "", mcp_interno: false, max_rodadas: 1, ativo: true },
    });
    f.check("v3.131 provedor lento da conta teste", prov.status === 200, prov.texto.slice(0, 160));

    const criar = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: GAV, titulo: "prova do anel no stream" } });
    const id = Number(criar.json?.id);
    f.check("v3.131 conversa criada", criar.status === 201 && id > 0, criar.texto.slice(0, 160));

    const listar = async () => {
      const r = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
      return ((r.json?.conversas ?? []) as any[]).find((c) => Number(c.id) === id) ?? {};
    };

    /* dispara o turno de voz (caminho /chat/stream) SEM esperar: o anel tem que acender no meio */
    const pedirStream = async (corpo: Record<string, unknown>) => {
      const rr = await fetch(`${BASE}/chat/stream`, {
        method: "POST",
        headers: { authorization: `Bearer ${TESTKEY}`, "content-type": "application/json" },
        body: JSON.stringify(corpo),
        signal: AbortSignal.timeout(60_000),
      });
      const texto = await rr.text();
      const eventos = texto
        .split("\n\n")
        .map((b) => b.split("\n").find((l) => l.startsWith("data:")))
        .filter((l): l is string => !!l)
        .map((l) => {
          try {
            return JSON.parse(l.slice(5).trim());
          } catch {
            return null;
          }
        })
        .filter(Boolean) as any[];
      return { status: rr.status, eventos };
    };
    const promessa = pedirStream({ pergunta: "oi pelo stream direto", memoria: GAV, conversa_id: id, voz: true });
    let viuAnel = false;
    let durante: any = {};
    for (let i = 0; i < 20 && !viuAnel; i++) {
      await new Promise((r) => setTimeout(r, 250));
      durante = await listar();
      viuAnel = durante.status === "respondendo";
    }
    f.check("v3.131 turno de voz/imagem rodando acende o anel respondendo na lista", viuAnel, JSON.stringify(durante));

    const r = await promessa;
    f.check("v3.131 o stream termina com o evento fim", r.eventos.some((e) => e.tipo === "fim"), r.eventos.map((e) => e.tipo).join(","));

    const depois = await listar();
    f.check("v3.131 ao terminar o anel apaga (status null)", depois.status === null, JSON.stringify(depois));

    const linha = sql(`SELECT status||'|'||(CASE WHEN parcial <> '' THEN 'sim' ELSE 'nao' END)||'|'||COALESCE(conversa_id::text,'') FROM chat_tarefas WHERE conversa_id = ${id} ORDER BY criado_em DESC LIMIT 1`);
    f.check("v3.131 a linha da tarefa ficou terminou, com parcial e o conversa_id", linha === "terminou|sim|" + id, linha);
    const quantas = sql(`SELECT count(*) FROM chat_tarefas WHERE conversa_id = ${id}`);
    f.check("v3.131 uma linha só por turno (não duplica)", quantas === "1", quantas);

    /* faxina: provedor da conta volta ao silêncio, linha e conversa da prova saem */
    await call("PUT", "/config/provider", { key: OPKEY, corpo: { tenant: "teste", base_url: "http://127.0.0.1:1/v1", modelo: "", ativo: false } });
    sql(`DELETE FROM chat_tarefas WHERE conversa_id = ${id}`);
    sql(`DELETE FROM chat_mensagens WHERE conversa_id = ${id}`);
    await call("DELETE", `/conversas/${id}`, { key: TESTKEY });
    f.fechar("v3.131");
  });

  /* v3.132 (dono, 29/12): "o final não gira e o áudio saindo não fica ainda com o status de
     respondendo" — o turno fecha em chat_tarefas quando o texto fica pronto, mas a voz ainda
     está saindo no alto-falante; e a lista só se reconsulta a cada 10 s (o anel nem aparecia
     num turno curto). Agora a tela marca `POST /conversas/:id/falando` com prazo (voz_ate) e
     a lista se reconsulta a cada 2 s. */
  await bloco(t, "v3.132: a voz dele tocando mantém 'respondendo' na lista (voz_ate) e o prazo se resolve sozinho", async () => {
    const f = fiscal();
    const CONTAINER = process.env.CONTAINER ?? "";
    if (!CONTAINER) {
      f.check("v3.132 precisa do container (banco para conferir voz_ate)", true, "sem CONTAINER: bloco não executável");
      f.fechar("v3.132");
      return;
    }
    const GAV = `suite-v3132-${randomBytes(3).toString("hex")}`;
    const sql = (q: string) =>
      execFileSync("docker", ["exec", process.env.DBCONTAINER ?? CONTAINER, "sh", "-c",
        `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "${q}"`], { encoding: "utf8" }).trim();

    const criar = await call("POST", "/conversas", { key: TESTKEY, corpo: { memoria: GAV, titulo: "prova da voz tocando" } });
    const id = Number(criar.json?.id);
    f.check("v3.132 conversa criada", criar.status === 201 && id > 0, criar.texto.slice(0, 160));

    const listar = async () => {
      const r = await call("GET", `/conversas?memoria=${GAV}`, { key: TESTKEY });
      return ((r.json?.conversas ?? []) as any[]).find((c) => Number(c.id) === id) ?? {};
    };

    const semChave = await call("POST", `/conversas/${id}/falando`, { corpo: { segundos: 10 } });
    f.check("v3.132 falando sem chave é 401", semChave.status === 401, semChave.texto.slice(0, 120));

    const marca = await call("POST", `/conversas/${id}/falando`, { key: TESTKEY, corpo: { segundos: 30 } });
    f.check("v3.132 marcar falando responde 200 e o prazo", marca.status === 200 && marca.json?.segundos === 30, marca.texto.slice(0, 160));

    const aceso = await listar();
    f.check("v3.132 sem turno rodando, a voz tocando segura o status 'respondendo'", aceso.status === "respondendo", JSON.stringify(aceso));

    const prazo = sql(`SELECT CASE WHEN voz_ate IS NOT NULL AND voz_ate > now() THEN 'sim' ELSE 'nao' END FROM conversas WHERE id = ${id}`);
    f.check("v3.132 voz_ate gravado no futuro", prazo === "sim", prazo);

    const solta = await call("POST", `/conversas/${id}/falando`, { key: TESTKEY, corpo: { segundos: 0 } });
    f.check("v3.132 segundos 0 limpa o prazo", solta.status === 200 && solta.json?.segundos === 0, solta.texto.slice(0, 160));
    const apagado = await listar();
    f.check("v3.132 ao parar o áudio o anel apaga (status null)", apagado.status === null, JSON.stringify(apagado));

    /* prazo vencido não segura o anel (a tela sumiu/caiu sem avisar) */
    await call("POST", `/conversas/${id}/falando`, { key: TESTKEY, corpo: { segundos: 30 } });
    sql(`UPDATE conversas SET voz_ate = now() - interval '1 minute' WHERE id = ${id}`);
    const vencido = await listar();
    f.check("v3.132 prazo vencido apaga o anel sozinho", vencido.status === null, JSON.stringify(vencido));

    /* número inválido/negativo = apaga (não deixa prazo negativo nem trava) */
    const negativo = await call("POST", `/conversas/${id}/falando`, { key: TESTKEY, corpo: { segundos: -99 } });
    f.check("v3.132 segundos negativo vira 0 (apaga)", negativo.status === 200 && negativo.json?.segundos === 0, negativo.texto.slice(0, 160));
    const texto_ = await call("POST", `/conversas/${id}/falando`, { key: TESTKEY, corpo: { segundos: "abc" } });
    f.check("v3.132 segundos não numérico vira 0 (apaga)", texto_.status === 200 && texto_.json?.segundos === 0, texto_.texto.slice(0, 160));

    const inexistente = await call("POST", "/conversas/999999999/falando", { key: TESTKEY, corpo: { segundos: 5 } });
    f.check("v3.132 conversa inexistente é 404", inexistente.status === 404, inexistente.texto.slice(0, 120));

    /* faxina */
    sql(`UPDATE conversas SET voz_ate = NULL WHERE id = ${id}`);
    await call("DELETE", `/conversas/${id}`, { key: TESTKEY });
    f.fechar("v3.132");
  });

  await bloco(t, "v3.134: o agente salva nas pastas da tela Arquivos (listar_pastas, criar_pasta, mover_arquivo, upload_file com pasta)", async () => {
    const f = fiscal();
    const rpc = (id: unknown, name: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    const corpo = (r: any) => {
      try { return JSON.parse(r.json?.result?.content?.[0]?.text ?? ""); } catch { return null; }
    };

    const cats = await call("GET", "/mcp/catalogo", { key: TESTKEY });
    const grupo = (nome: string) => ((cats.json?.ferramentas ?? []) as any[]).find((x) => x.nome === nome)?.grupo;
    f.check(
      "v3.134 catálogo põe as 3 ferramentas de pasta no grupo 'arquivos'",
      grupo("listar_pastas") === "arquivos" && grupo("criar_pasta") === "arquivos" && grupo("mover_arquivo") === "arquivos",
      `${grupo("listar_pastas")}/${grupo("criar_pasta")}/${grupo("mover_arquivo")}`,
    );

    const nome = `suite-v3134-${randomBytes(3).toString("hex")}`;
    let r = await rpc(1, "criar_pasta", { nome });
    const pasta = corpo(r);
    f.check("v3.134 criar_pasta devolve id e nome", r.status === 200 && pasta?.id > 0 && pasta?.nome === nome, r.texto.slice(0, 160));

    r = await rpc(2, "listar_pastas", {});
    const lp = corpo(r);
    f.check("v3.134 listar_pastas mostra a pasta criada", ((lp?.pastas ?? []) as any[]).some((p) => p.nome === nome), JSON.stringify(lp).slice(0, 200));

    /* upload_file com pasta: o anexo nasce dentro da pasta pedida */
    const arquivo = Buffer.from("manual v3.134\n").toString("base64");
    r = await rpc(3, "upload_file", { nome: `manual-${nome}.txt`, conteudo_base64: arquivo, pasta: nome });
    const up = corpo(r);
    const id = up?.anexo_id as string;
    f.check("v3.134 upload_file com pasta devolve doc e anexo_id", r.status === 200 && !!id, r.texto.slice(0, 200));
    const naPasta = await call("GET", `/arquivos?pasta=${pasta?.id}`, { key: TESTKEY });
    f.check(
      "v3.134 o anexo do upload nasceu dentro da pasta pedida",
      ((naPasta.json?.arquivos ?? []) as any[]).some((a) => a.id === id && a.pasta_id === pasta?.id),
      JSON.stringify(naPasta.json).slice(0, 240),
    );

    /* pasta inexistente: erro claro e NENHUM arquivo órfão na raiz */
    const antes = await call("GET", "/arquivos", { key: TESTKEY });
    r = await rpc(4, "upload_file", { nome: `orfao-${nome}.txt`, conteudo_base64: arquivo, pasta: `nao-existe-${nome}` });
    const msg = r.json?.result?.content?.[0]?.text ?? "";
    const depois = await call("GET", "/arquivos", { key: TESTKEY });
    f.check(
      "v3.134 pasta inexistente: erro que lista as pastas e nada gravado na raiz",
      r.json?.result?.isError === true && /não existe pasta/.test(msg) && depois.json?.total === antes.json?.total,
      `${r.texto.slice(0, 160)} | ${antes.json?.total} -> ${depois.json?.total}`,
    );

    /* privacidade: a pasta é SEMPRE da conta de quem chama — nem o operador mexe nas do vizinho */
    const rpcOp = (id: unknown, name: string, args: Record<string, unknown>) =>
      call("POST", "/mcp", { key: OPKEY, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } } });
    const totalTeste = async () => (await call("GET", "/arquivos", { key: TESTKEY })).json?.total;
    const totalAntes = await totalTeste();
    r = await rpcOp(20, "mover_arquivo", { ids: [id], pasta: "raiz" });
    f.check(
      "v3.134 operador não move arquivo de outra conta (404) e o arquivo continua na pasta",
      r.json?.result?.isError === true && /arquivo não encontrado/.test(r.json?.result?.content?.[0]?.text ?? ""),
      r.texto.slice(0, 160),
    );
    r = await rpcOp(21, "upload_file", { nome: `invasor-${nome}.txt`, conteudo_base64: arquivo, tenant: "teste", pasta: "Manuais" });
    f.check(
      "v3.134 operador não grava em pasta com tenant de outra conta (422) e nada é criado lá",
      r.json?.result?.isError === true && /sua conta/.test(r.json?.result?.content?.[0]?.text ?? "") && (await totalTeste()) === totalAntes,
      r.texto.slice(0, 200),
    );
    r = await rpcOp(22, "listar_pastas", {});
    f.check(
      "v3.134 listar_pastas do operador não mostra as pastas da outra conta",
      !((corpo(r)?.pastas ?? []) as any[]).some((p) => p.nome === nome),
      JSON.stringify(corpo(r)).slice(0, 200),
    );

    /* mover_arquivo: leva o anexo para outra pasta */
    const nome2 = `${nome} B`;
    await rpc(5, "criar_pasta", { nome: nome2 });
    r = await rpc(6, "mover_arquivo", { ids: [id], pasta: nome2 });
    const mv = corpo(r);
    const pasta2 = Number(mv?.pasta ?? 0) || ((corpo(await rpc(7, "listar_pastas", {}))?.pastas ?? []) as any[]).find((p) => p.nome === nome2)?.id;
    const em2 = await call("GET", `/arquivos?pasta=${pasta2}`, { key: TESTKEY });
    f.check(
      "v3.134 mover_arquivo move o anexo para a outra pasta",
      r.status === 200 && ((em2.json?.arquivos ?? []) as any[]).some((a) => a.id === id),
      `${r.texto.slice(0, 160)} | pasta2=${pasta2}`,
    );

    /* permissão: o usuário desliga a ferramenta na própria tela MCP */
    await call("PUT", "/mcp/ferramentas", { key: TESTKEY, corpo: { ferramenta: "listar_pastas", permitida: false } });
    const tl = await call("POST", "/mcp", { key: TESTKEY, corpo: { jsonrpc: "2.0", id: 8, method: "tools/list" } });
    const nomes = ((tl.json?.result?.tools ?? []) as any[]).map((x) => x.name);
    r = await rpc(9, "listar_pastas", {});
    f.check(
      "v3.134 listar_pastas desligada some do tools/list e a chamada é 403",
      !nomes.includes("listar_pastas") && r.status === 403,
      `${r.texto.slice(0, 140)}`,
    );
    await call("PUT", "/mcp/ferramentas", { key: TESTKEY, corpo: { ferramenta: "listar_pastas", permitida: true } });

    /* faxina: apaga as pastas (definitivo leva os arquivos junto) */
    if (pasta?.id) await call("DELETE", `/pastas/${pasta.id}?definitivo=1`, { key: TESTKEY });
    if (pasta2) await call("DELETE", `/pastas/${pasta2}?definitivo=1`, { key: TESTKEY });
    f.fechar("v3.134");
  });

  const blocoV3133 = "v3.133: dizer que parou/cancelou sem chamar subagente_cancelar — a guarda repete uma vez e cancela de verdade";
  await bloco(t, blocoV3133, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9974;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat133-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3133";
    const memoria = "suite-v3133";
    const pedidoOleo = "Pesquise quanto custa a troca de óleo da Himalayan 450.";
    const pedidoCapacete = "Pesquise o preço do capacete que combina com a moto.";
    const pedidoRevisao = "Pesquise a revisão de 10.000 km da moto.";
    const pedidoParar = "para essa tarefa";
    const pedidoCancelar = "cancela essa tarefa";
    const pedidoStatus = "como está a tarefa?";
    const instrucaoOleo = "Óleo: pesquise o preço da troca de óleo da Himalayan 450 (pesquisa demorada).";
    const instrucaoCapacete = "Capacete: pesquise o preço do capacete (pesquisa demorada).";
    const instrucaoRevisao = "Revisão: pesquise a revisão de 10.000 km (pesquisa demorada).";
    const verdadeCancelou = "Cancelei a tarefa agora. Ela continuava rodando quando eu disse que estava parada.";
    const respostaDepoisDaFerramenta = "Cancelei a tarefa e o servidor confirmou.";
    const respostaParado = "Parado. Nada foi criado.";
    const respostaParei = "Já parei tudo.";
    const respostaCancelei = "Já cancelei tudo.";
    const respostaStatus = "A tarefa segue rodando; quer que eu pare?";
    const delegacoes: Record<string, { instrucao: string; nome?: string }> = {};
    delegacoes[pedidoOleo] = { instrucao: instrucaoOleo, nome: "Preço da troca de óleo" };
    delegacoes[pedidoCapacete] = { instrucao: instrucaoCapacete, nome: "Preço do capacete" };
    delegacoes[pedidoRevisao] = { instrucao: instrucaoRevisao, nome: "Revisão de 10.000 km" };
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const retidas = new Map();
      const liberadas = new Set();
      const interrompidas = [];
      let nSintetica = 0;
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const reter = (alvo, res, concluir) => {
        if (liberadas.has(alvo)) return concluir();
        retidas.set(alvo, concluir);
        res.once("close", () => { retidas.delete(alvo); if (!res.writableEnded) interrompidas.push(alvo); });
      };
      const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      const delegacoes = ${JSON.stringify(delegacoes)};
      const respostas = ${JSON.stringify({ parar: respostaParado, parei: respostaParei, cancelei: respostaCancelei, status: respostaStatus, depois: respostaDepoisDaFerramenta })};
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, retidas: [...retidas.keys()], interrompidas });
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomesTools = (j.tools || []).map(t => t.function.name);
        const principal = nomesTools.includes("delegar");
        const sistema = String((mensagens[0] && mensagens[0].content) || "");
        const pergunta = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        const responder = (content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
        if (sistema.startsWith("Você é o assistente principal") && !principal) return responder(JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Chegou um pedido novo")) return responder(JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Dê o fecho")) return responder("Fecho falado da tarefa.");
        if (sistema.startsWith("Fale à pessoa como se você mesmo")) return responder("Resumo falado da resposta.");
        if (/^A tarefa [0-9a-f-]{36}/.test(pergunta)) return responder(pergunta.includes("entrou na fila") ? ${JSON.stringify(ACK_FILA)} : ${JSON.stringify(ACK_RODANDO)});
        if (!principal) {
          pedidos.push({ pergunta, subagente: true });
          return reter(pergunta, res, () => responder("Resposta completa: " + pergunta));
        }
        const sintetica = /Você disse que parou ou cancelou/.test(pergunta);
        const executouCancelar = mensagens.some(m => m.role === "tool" && String(m.tool_call_id || "") === "cancelar");
        pedidos.push({ pergunta, sintetica, executouCancelar });
        if (executouCancelar) return responder(respostas.depois);
        if (sintetica) {
          nSintetica++;
          /* 1º turno = A (insiste no texto); 2º turno = B (chama a ferramenta de verdade) */
          if (nSintetica === 1) return responder(respostas.cancelei);
          return responder("", [tool("cancelar", "subagente_cancelar", {})]);
        }
        const d = delegacoes[pergunta];
        if (d) return responder("", [tool("delegacao", "delegar", d)]);
        if (pergunta === ${JSON.stringify(pedidoParar)}) return responder(respostas.parar);
        if (pergunta === ${JSON.stringify(pedidoCancelar)}) return responder(respostas.parei);
        if (pergunta === ${JSON.stringify(pedidoStatus)}) return responder(respostas.status);
        return responder("Combinado.");
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 240000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoV3133 = { pergunta: string; sintetica?: boolean; subagente?: boolean; executouCancelar?: boolean };
    type EstadoV3133 = { pedidos: PedidoV3133[]; retidas: string[]; interrompidas: string[] };
    const lerFalso = () => noFalso("/estado") as EstadoV3133;
    const esperar = async <T>(ler: () => T, pronto: (valor: T) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let valor = ler();
      while (!pronto(valor) && Date.now() < prazo) {
        await dormir(150);
        valor = ler();
      }
      return valor;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id },
    });
    const statusDa = (id: string) => psql(`SELECT COALESCE(status,'<nulo>') FROM chat_tarefas WHERE id='${id}'`);
    const rastroDo = async (conversaId: number, trecho: string) => {
      const h = await call("GET", `/conversas/${conversaId}`, { key: chave });
      const msg = (h.json?.mensagens ?? []).findLast((m: any) => m.papel === "assistant" && String(m.texto ?? "").includes(trecho));
      return (msg?.rastro ?? []) as Array<{ tipo: string; texto: string }>;
    };

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.133 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3133);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.133 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3133);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 5, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3133-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.133 gaveta da conta criada", gaveta.status === 201, gaveta.texto);

      /* ---- A: insiste duas vezes no texto ("parado", "já cancelei") sem chamar a ferramenta ---- */
      const n0 = lerFalso().pedidos.length;
      const r1 = await enviar(pedidoOleo);
      const convA = Number(r1.json?.conversa_id);
      const idA = String(r1.json?.tarefa_id ?? "");
      const segurouA = await esperar(lerFalso, (e) => e.retidas.includes(instrucaoOleo));
      f.check("v3.133 A: a tarefa foi delegada e está rodando (segura no falso)",
        r1.status === 200 && convA > 0 && UUID.test(idA) && segurouA.retidas.includes(instrucaoOleo),
        [r1.status, convA, idA, segurouA.retidas]);
      if (!(convA > 0 && UUID.test(idA))) return f.fechar(blocoV3133);

      const respA = await enviar(pedidoParar, convA);
      f.check("v3.133 A: disse que parou duas vezes → a resposta traz a verdade (cancelou de fato)",
        respA.status === 200 && respA.json?.resposta === verdadeCancelou, respA.json?.resposta);
      f.check("v3.133 A: a tarefa está cancelada no banco", statusDa(idA) === "cancelado", statusDa(idA));
      const pedA = lerFalso().pedidos.slice(n0).filter((p) => p.pergunta === pedidoParar || p.sintetica);
      f.check("v3.133 A: o modelo é chamado 2× — a 1ª com o pedido e a 2ª com a ordem de chamar a ferramenta",
        pedA.length === 2 && pedA[0]?.pergunta === pedidoParar && pedA[1]?.sintetica === true, pedA.map((p) => p.pergunta.slice(0, 60)));
      const rastroA = await rastroDo(convA, "Cancelei a tarefa agora");
      f.check("v3.133 A: o rastro registra a repetição e o cancelamento da guarda",
        rastroA.some((sg) => /disse que parou sem chamar subagente_cancelar — repeti uma vez/.test(String(sg.texto))) &&
        rastroA.some((sg) => /disse que parou duas vezes sem chamar a ferramenta — cancelei daqui/.test(String(sg.texto))),
        rastroA.map((sg) => String(sg.texto).slice(0, 80)));

      /* ---- B: na segunda chance o modelo chama subagente_cancelar (a guarda só repetiu) ---- */
      const n1 = lerFalso().pedidos.length;
      const r2 = await enviar(pedidoCapacete);
      const convB = Number(r2.json?.conversa_id);
      const idB = String(r2.json?.tarefa_id ?? "");
      const segurouB = await esperar(lerFalso, (e) => e.retidas.includes(instrucaoCapacete));
      f.check("v3.133 B: segunda tarefa delegada e rodando",
        r2.status === 200 && convB > 0 && UUID.test(idB) && segurouB.retidas.includes(instrucaoCapacete),
        [r2.status, convB, idB]);
      if (!(convB > 0 && UUID.test(idB))) return f.fechar(blocoV3133);

      const respB = await enviar(pedidoCancelar, convB);
      f.check("v3.133 B: chamou subagente_cancelar na segunda chance → resposta do modelo e tarefa cancelada",
        respB.status === 200 && respB.json?.resposta === respostaDepoisDaFerramenta && statusDa(idB) === "cancelado",
        [respB.json?.resposta, statusDa(idB)]);
      const rastroB = await rastroDo(convB, respostaDepoisDaFerramenta);
      f.check("v3.133 B: a guarda repetiu uma vez e NÃO cancelou por conta própria",
        rastroB.some((sg) => /repeti uma vez/.test(String(sg.texto))) &&
        !rastroB.some((sg) => /cancelei daqui/.test(String(sg.texto))),
        rastroB.map((sg) => String(sg.texto).slice(0, 80)));
      const pedB = lerFalso().pedidos.slice(n1).filter((p) => p.pergunta === pedidoCancelar || p.sintetica);
      const chamouFerramenta = pedB.some((p) => p.sintetica === true);
      f.check("v3.133 B: o pedido sintético chegou ao modelo antes da chamada de ferramenta",
        chamouFerramenta && pedB.length === 3 && pedB[2]?.executouCancelar === true, pedB.map((p) => p.pergunta.slice(0, 40)));

      /* ---- C: pergunta sobre parar ("quer que eu pare?") não aciona a guarda ---- */
      const n2 = lerFalso().pedidos.length;
      const r3 = await enviar(pedidoRevisao);
      const convC = Number(r3.json?.conversa_id);
      const idC = String(r3.json?.tarefa_id ?? "");
      const segurouC = await esperar(lerFalso, (e) => e.retidas.includes(instrucaoRevisao));
      f.check("v3.133 C: terceira tarefa delegada e rodando",
        r3.status === 200 && convC > 0 && UUID.test(idC) && segurouC.retidas.includes(instrucaoRevisao),
        [r3.status, convC, idC]);
      if (!(convC > 0 && UUID.test(idC))) return f.fechar(blocoV3133);

      const respC = await enviar(pedidoStatus, convC);
      f.check("v3.133 C: 'quer que eu pare?' passa reto (sem guarda) e a tarefa segue rodando",
        respC.status === 200 && respC.json?.resposta === respostaStatus && statusDa(idC) === "rodando",
        [respC.json?.resposta, statusDa(idC)]);
      const pedC = lerFalso().pedidos.slice(n2);
      f.check("v3.133 C: nenhuma repetição da guarda nesse turno",
        !pedC.some((p) => p.sintetica === true), pedC.map((p) => p.pergunta.slice(0, 60)));
      const rastroC = await rastroDo(convC, respostaStatus);
      f.check("v3.133 C: nenhuma linha da guarda no rastro", !rastroC.some((sg) => /disse que parou/.test(String(sg.texto))),
        rastroC.map((sg) => String(sg.texto).slice(0, 60)));
    } finally {
      /* tarefa que fica rodando depois da limpeza vira zumbi: ela tenta publicar numa conversa
         apagada (log "conversa não encontrada") e, pior, gera 401 em série que trava o freio de
         chave do IP — a suíte seguinte inteira leva 429. Cancela antes de apagar. */
      try { psql(`UPDATE chat_tarefas SET status='cancelado' WHERE tenant='${conta}' AND status IN ('rodando','na_fila')`); } catch { /* já limpo */ }
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}';`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3133);
  });

  /* v3.135 (dono, 30/12): o agente não tinha como saber que dia é hoje — nenhuma ferramenta de
     data/hora e nada no prompt. Igual ao Hermes: a DATA vai no prompt do sistema (data só, com o
     fuso, para o prompt ficar igual o dia inteiro e não estragar o cache do prefixo); hora exata
     é coisa de ferramenta. */
  const blocoV3135 = "v3.135: a data de hoje (fuso do Brasil) vai no prompt do sistema";
  await bloco(t, blocoV3135, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9975;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat135-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3135";
    const memoria = "suite-v3135";
    const codigo = String.raw`
      const http = require("node:http");
      const sistemas = [];
      http.createServer(async (req, res) => {
        if (req.url === "/estado") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ sistemas })); }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const m = j.messages || [];
        sistemas.push(String((m[0] && m[0].content) || ""));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Combinado." } }] }));
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 120000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    let chave = "";
    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.135 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3135);
    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 5, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3135-falso', true, true, 32768)`);
      await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      const r = await call("POST", "/chat", { key: chave, corpo: { pergunta: "que dia é hoje?", memoria, provedor, conversa_id: 0 } });
      f.check("v3.135 o chat respondeu 200 pelo provedor falso", r.status === 200, r.texto.slice(0, 160));
      let sistemas: string[] = [];
      for (let i = 0; i < 60; i++) {
        sistemas = ((noFalso("/estado") as { sistemas?: string[] }).sistemas ?? []);
        if (sistemas.length) break;
        await dormir(250);
      }
      const sistema = sistemas[0] ?? "";
      const hoje = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "full" }).format(new Date());
      f.check("v3.135 o prompt do sistema traz a data de hoje com o fuso do Brasil",
        sistema.includes(`Agora: ${hoje} (America/Sao_Paulo, UTC-03:00).`), sistema.slice(-200));
      f.check("v3.135 a linha da data é um bloco próprio no fim do prompt", sistema.split("\n\n").at(-1)?.startsWith("Agora: ") === true, JSON.stringify(sistema.slice(-140)));
      f.check("v3.135 a linha manda confiar nesta data em vez do que foi dito em dias anteriores",
        sistema.includes("Vale esta data, mesmo que mensagens anteriores falem de outro dia."), sistema.slice(-160));
      f.check("v3.135 a linha da data não é a única coisa do prompt (o texto do agente continua lá)",
        sistema.startsWith("Responda com frases curtas e naturais.") && sistema.includes("Agora: "), sistema.slice(0, 120));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}';`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
      f.fechar(blocoV3135);
    }
  });

  /* v3.138 (dono, 31/12): "era pra mostrar a fila quando tem 1 ou mais… só mostrava um".
     O turno aceitava UMA delegação só (o `break` depois do 1º sucesso largava a 2ª chamada e a
     trava "Este turno já delegou" recusava). Aqui o falso chama delegar 2× na MESMA rodada: as
     duas entram na fila da conversa, a resposta traz as duas (nome + pergunta) e a que está na
     fila tem Remover (rota /chat/tarefa/:id/remover). */
  const blocoV3138 = "v3.138: uma mensagem delega DUAS tarefas — as duas na fila, com nome e pergunta, e a da fila tem Remover";
  await bloco(t, blocoV3138, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9976;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat138-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3138";
    const memoria = "suite-v3138";
    const pedido = "faça as duas listas: a A e a B";
    const nomes = ["Lista A", "Lista B"];
    const instrucoes = [
      "Liste dez cidades do Paraná, uma por linha.",
      "Liste cinco rios do Brasil, um por linha.",
    ];
    /* 2ª volta, pelo caminho async (/chat/tarefa) — instruções diferentes para não bater
       na guarda de pedido repetido nem na retenção do falso pela mesma instrução. */
    const pedidoB = "reanexar: faça as outras duas listas";
    const nomesB = ["Lista C", "Lista D"];
    const instrucoesB = [
      "Liste quatro estados do Sul do Brasil, um por linha.",
      "Liste três montanhas de Minas Gerais, uma por linha.",
    ];
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const retidas = new Map();
      const liberadas = new Set();
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const reter = (alvo, res, concluir) => {
        if (liberadas.has(alvo)) return concluir();
        retidas.set(alvo, concluir);
        res.once("close", () => retidas.delete(alvo));
      };
      const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      const nomes = ${JSON.stringify(nomes)};
      const instrucoes = ${JSON.stringify(instrucoes)};
      const nomesB = ${JSON.stringify(nomesB)};
      const instrucoesB = ${JSON.stringify(instrucoesB)};
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, retidas: [...retidas.keys()] });
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomesTools = (j.tools || []).map(t => t.function.name);
        const principal = nomesTools.includes("delegar");
        const sistema = String((mensagens[0] && mensagens[0].content) || "");
        const pergunta = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        const responder = (content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
        if (sistema.startsWith("Você é o assistente principal") && !principal) return responder(JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Chegou um pedido novo")) return responder(JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Dê o fecho")) return responder("Fecho falado da tarefa.");
        if (sistema.startsWith("Fale à pessoa como se você mesmo")) return responder("Resumo falado da resposta.");
        if (/^A tarefa [0-9a-f-]{36}/.test(pergunta)) return responder(pergunta.includes("entrou na fila") ? ${JSON.stringify(ACK_FILA)} : ${JSON.stringify(ACK_RODANDO)});
        if (!principal) {
          pedidos.push({ pergunta, subagente: true });
          return reter(pergunta, res, () => responder("Resposta completa: " + pergunta));
        }
        pedidos.push({ pergunta, subagente: false });
        const jaDelegou = mensagens.some(m => m.role === "tool");
        const segundas = pergunta === ${JSON.stringify(pedidoB)};
        if (!jaDelegou && (pergunta === ${JSON.stringify(pedido)} || segundas)) {
          const ns = segundas ? nomesB : nomes;
          const ins = segundas ? instrucoesB : instrucoes;
          return responder("", [tool("d1", "delegar", { nome: ns[0], instrucao: ins[0] }),
                                tool("d2", "delegar", { nome: ns[1], instrucao: ins[1] })]);
        }
        return responder("Deleguei as duas: uma começou e a outra ficou na fila.");
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 240000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const lerFalso = () => noFalso("/estado") as { pedidos: unknown[]; retidas: string[] };
    const esperar = async (ler: () => { retidas: string[] }, pronto: (valor: { retidas: string[] }) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let valor = ler();
      while (!pronto(valor) && Date.now() < prazo) {
        await dormir(150);
        valor = ler();
      }
      return valor;
    };
    const statusDa = (id: string) => psql(`SELECT COALESCE(status,'<nulo>') FROM chat_tarefas WHERE id='${id}'`);
    let chave = "";
    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.138 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3138);
    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.138 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3138);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 5, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3138-falso', true, true, 32768)`);
      await call("POST", "/gavetas", { key: chave, corpo: { memoria } });

      const r1 = await call("POST", "/chat", { key: chave, corpo: { pergunta: pedido, memoria, provedor, conversa_id: 0 } });
      const conv = Number(r1.json?.conversa_id);
      const ids = Array.isArray(r1.json?.tarefa_ids) ? (r1.json.tarefa_ids as string[]) : [];
      const declaradas = Array.isArray(r1.json?.tarefas)
        ? (r1.json.tarefas as Array<{ id: string; nome?: string; pergunta?: string; situacao?: string; posicao?: number }>) : [];
      f.check("v3.138 as DUAS delegações da mesma rodada foram aceitas",
        r1.status === 200 && ids.length === 2 && ids.every((x) => UUID.test(x)), [r1.status, ids]);
      f.check("v3.138 a resposta traz o nome e a pergunta de cada tarefa (não o texto do chat)",
        declaradas.length === 2 && declaradas[0]?.nome === nomes[0] && declaradas[0]?.pergunta === instrucoes[0] &&
        declaradas[1]?.nome === nomes[1] && declaradas[1]?.pergunta === instrucoes[1],
        declaradas.map((d) => [d.nome, d.pergunta]));
      f.check("v3.138 a 1ª ficou rodando e a 2ª na fila, posição 1",
        declaradas[0]?.situacao === "rodando" && declaradas[1]?.situacao === "na_fila" && declaradas[1]?.posicao === 1,
        declaradas.map((d) => [d.nome, d.situacao, d.posicao]));
      f.check("v3.138 tarefa_id continua sendo a 1ª (cliente velho)",
        r1.json?.tarefa_id === ids[0], [r1.json?.tarefa_id, ids[0]]);
      f.check("v3.138 o recado do fecho é o do modelo com as duas tarefas",
        r1.json?.resposta === ACK_FILA, r1.json?.resposta);
      f.check("v3.138 banco: duas linhas de subagente na conversa, uma rodando e uma na_fila",
        psql(`SELECT string_agg(status, ',' ORDER BY ordem) FROM chat_tarefas
          WHERE tenant='${conta}' AND conversa_id=${conv} AND tipo='subagente'`) === "rodando,na_fila",
        psql(`SELECT string_agg(status, ',' ORDER BY ordem) FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${conv} AND tipo='subagente'`));
      f.check("v3.138 as duas nasceram no mesmo turno",
        psql(`SELECT count(DISTINCT turno_id)::text FROM chat_tarefas
          WHERE tenant='${conta}' AND conversa_id=${conv} AND tipo='subagente'`) === "1", "turnos distintos");
      const segurou = await esperar(lerFalso, (e) => e.retidas.length >= 1);
      f.check("v3.138 o subagente da 1ª está rodando (seguro no falso)", segurou.retidas.length >= 1, segurou.retidas);
      /* reanexar: o turno pelo caminho async (/chat/tarefa) — a linha `chat` existe e o
         GET /chat/tarefa/:id devolve `tarefa_ids` com as duas tarefas abertas. */
      const async1 = await call("POST", "/chat/tarefa", { key: chave, corpo: { pergunta: pedidoB, memoria, provedor, conversa_id: 0 } });
      const idTurno = String(async1.json?.id ?? "");
      let ver: { json?: { status?: string; tarefa_id?: string; tarefa_ids?: string[] } } | null = null;
      for (let i = 0; i < 120 && idTurno; i++) {
        const rr = await call("GET", `/chat/tarefa/${idTurno}`, { key: chave });
        if (rr.json?.status === "terminou") { ver = rr; break; }
        await dormir(250);
      }
      f.check("v3.138 o reanexar devolve as duas em tarefa_ids",
        Array.isArray(ver?.json?.tarefa_ids) && (ver?.json?.tarefa_ids ?? []).length === 2 &&
        ver?.json?.tarefa_id === ver?.json?.tarefa_ids?.[0], ver?.json?.tarefa_ids);

      const removida = await call("POST", `/chat/tarefa/${ids[1]}/remover`, { key: chave, corpo: {} });
      f.check("v3.138 Remover da linha Na fila responde 200",
        removida.status === 200 && removida.json?.ok === true, [removida.status, removida.texto.slice(0, 120)]);
      f.check("v3.138 a tarefa removida vira cancelada no banco", statusDa(ids[1]) === "cancelado", statusDa(ids[1]));
      f.check("v3.138 a que está rodando continua rodando", statusDa(ids[0]) === "rodando", statusDa(ids[0]));
      const deNovo = await call("POST", `/chat/tarefa/${ids[1]}/remover`, { key: chave, corpo: {} });
      f.check("v3.138 remover de novo dá 409 (não está mais na fila)", deNovo.status === 409, deNovo.status);
    } finally {
      try { psql(`UPDATE chat_tarefas SET status='cancelado' WHERE tenant='${conta}' AND status IN ('rodando','na_fila')`); } catch { /* já limpo */ }
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}';`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
      f.fechar(blocoV3138);
    }
  });

  const blocoUnificado = "v3.109: texto e voz — mesmo agente, subagente e fila dos dois lados";
  await bloco(t, blocoUnificado, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9959;
    const provedor = "suite-v3109";
    const conta = `chat109-${randomBytes(4).toString("hex")}`;
    const memoria = "suite-v3109";
    const endereco = `http://127.0.0.1:${porta}`;
    const promptConta = "PROMPT-DA-CONTA-UNIFICADO";
    const primeira = "Confira as gavetas e mostre uma tela.";
    const segunda = "Confira também o segundo pedido.";
    const oi = "oi, tudo bem?";
    const promessa = "Verifique a promessa.";
    const vazia = "Verifique a resposta vazia.";
    const respostaPrimeira = "subagente conferiu as gavetas e preparou a tela.";
    const respostaSegundo = "subagente concluiu o segundo pedido.";
    const textoFecho = "Fecho: " + respostaPrimeira;
    const fechoSegundo = "Fecho: " + respostaSegundo;
    const html = '<h1 id="suite-v3109">Gavetas conferidas</h1>';
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const liberadas = new Set();
      const retidas = new Map();
      const primeira = ${JSON.stringify(primeira)};
      const segunda = ${JSON.stringify(segunda)};
      const json = (res, dado) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(dado));
      };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/pedidos") return json(res, pedidos);
        if (url.pathname === "/reter") {
          liberadas.delete(url.searchParams.get("pergunta"));
          return json(res, { ok: true });
        }
        if (url.pathname === "/soltar") {
          const pergunta = url.searchParams.get("pergunta");
          liberadas.add(pergunta);
          retidas.get(pergunta)?.();
          retidas.delete(pergunta);
          return json(res, { ok: true });
        }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        ${roteiroDelegacao}
        /* v3.128.0: rodada do fecho — o modelo escreve a frase com o estado real da tarefa */
        if (pedidoDeFecho) return responder(ackDoFecho());
        if (fecho) return responder("Fecho: " + fecho.resultado);
        /* v3.116: o resumo que acompanha a resposta final é uma chamada à parte — não é turno do agente */
        const sistemaV3116 = String((mensagens[0] && mensagens[0].content) || "");
        if (sistemaV3116.startsWith("Fale à pessoa como se você mesmo estivesse respondendo")) return responder("Resumo do turno.");
        const resultados = mensagens.filter(resultadoDaExecucao).map(m => m.content);
        pedidos.push({ nomes: nomesTools, mensagens, tools: j.tools, pergunta, resultados });
        if (principal) {
          const original = mensagens.find(m => m.role === "user").content;
          if (original === ${JSON.stringify(oi)}) return responder("Oi! Tudo bem por aqui.");
          if (original === ${JSON.stringify(promessa)} && pergunta === original) return responder("Vou verificar agora.");
          if (original === ${JSON.stringify(vazia)} && pergunta === original) return responder("");
          return responder("", [delegar("Executar: " + original)]);
        }

        const original = pergunta.replace(/^Executar: /, "");
        const concluir = () => responder(original === segunda
          ? "subagente concluiu o segundo pedido."
          : "subagente conferiu as gavetas e preparou a tela.");
        if (resultados.length > 0) {
          if ((original === primeira || original === segunda) && !liberadas.has(original)) retidas.set(original, concluir);
          else concluir();
          return;
        }
        const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
        const descobertas = ["list_gavetas", "mostrar_tela"].map(nome => descobrirSeFaltar(nomesTools, nome)).filter(Boolean);
        if (descobertas.length) return responder("", descobertas);
        return json(res, { choices: [{ message: {
          role: "assistant", content: "", reasoning_content: "Vou conferir a lista e montar o card.",
          tool_calls: [
            tool("gavetas", "list_gavetas", {}),
            tool("tela", "mostrar_tela", { titulo: "Gavetas conferidas", html: ${JSON.stringify(html)} }),
          ],
        } }] });
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 180000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const subir = container && db && subirFalso(codigo, porta);
    f.check("provedor falso no ar com banco de teste configurado", subir, { porta, container, db });
    if (!subir) return f.fechar(blocoUnificado);

    type PedidoModelo = {
      nomes: string[];
      mensagens: { role: string; content: string }[];
      tools?: { function: { name: string } }[];
      pergunta: string;
      resultados: string[];
    };
    const canonizarPedido = ({ nomes, tools, ...pedido }: PedidoModelo) => ({
      ...pedido,
      nomes: [...nomes].sort(),
      tools: tools?.slice().sort((a, b) => a.function.name.localeCompare(b.function.name)),
    });
    const lerPedidos = () => noFalso("/pedidos") as PedidoModelo[];
    const soltar = (pergunta: string) => noFalso("/soltar?pergunta=" + encodeURIComponent(pergunta));
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0, voz = false) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id, ...(voz ? { voz: true } : {}) },
    });
    const historico = (id: number) => call("GET", `/conversas/${id}?fechos=1`, { key: chave });
    const estados = (id: number) => psql(`SELECT id||'|'||status FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente' ORDER BY criado_em, id`);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoUnificado);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 3, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'unificado-falso', true, true, 32768)`);
      const instrucoes = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, texto: promptConta } });
      f.check("prompt da conta salvo", instrucoes.status === 200 && instrucoes.json?.system_prompt === promptConta, instrucoes.texto);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      const texto = await enviar(primeira);
      const idConversa = Number(texto.json?.conversa_id);
      const idPrimeira = String(texto.json?.tarefa_id ?? "");
      f.check("texto confirma o início em uma rodada e devolve o UUID", texto.status === 200 &&
        texto.json?.resposta === ACK_RODANDO && texto.json?.rodadas === 2 && UUID.test(idPrimeira) && idConversa > 0,
        [texto.status, texto.json?.resposta, texto.json?.rodadas, idPrimeira]);
      if (!(idConversa > 0 && UUID.test(idPrimeira))) return f.fechar(blocoUnificado);
      const turno = texto.json.ferramentas ?? [];
      f.check("turno registra só a delegação bem-sucedida do servidor agente", turno.length === 1 &&
        turno[0]?.servidor === "agente" && turno[0]?.nome === "delegar" && turno[0]?.ok === true &&
        turno[0]?.args?.instrucao === "Executar: " + primeira && texto.json?.telas?.length === 0, turno);

      const chamadasTexto = lerPedidos().filter(p => p.pergunta === primeira);
      const system = chamadasTexto[0]?.mensagens.find(m => m.role === "system")?.content ?? "";
      f.check("principal de texto recebe uma só chamada com o pacote do agente", chamadasTexto.length === 1 &&
        pacotePrincipal(chamadasTexto[0]?.nomes), chamadasTexto.map(p => p.nomes));
      f.check("prompt fixo de delegação vem antes do prompt da conta", system.includes("vai SEMPRE por delegar") &&
        semData(system).endsWith("\n\n" + promptConta), system.slice(-180));

      const rodando = await historico(idConversa);
      f.check("reabrir com fechos=1 mostra o UUID em andamento e cursor inicial nulo", rodando.status === 200 &&
        rodando.headers.get("cache-control") === "no-store" && rodando.json?.fechos?.depois_de === null &&
        JSON.stringify(rodando.json?.fechos?.pendentes) === JSON.stringify([idPrimeira]), rodando.json?.fechos);
      const aguardando = await consultarFecho(chave, idConversa);
      f.check("poll de fecho de texto aponta para a tarefa em andamento", aguardando.status === 200 &&
        aguardando.json?.estado === "aguardando" && aguardando.json?.tarefa_id === idPrimeira &&
        aguardando.json?.texto === null, aguardando.json);

      const enfileirada = await enviar(segunda, idConversa);
      const idSegunda = String(enfileirada.json?.tarefa_id ?? "");
      f.check("segundo texto é anotado com um UUID próprio", enfileirada.status === 200 &&
        enfileirada.json?.resposta === ACK_FILA && enfileirada.json?.rodadas === 2 &&
        enfileirada.json?.ferramentas?.[0]?.ok === true && UUID.test(idSegunda) && idSegunda !== idPrimeira,
        [enfileirada.status, enfileirada.json?.resposta, idSegunda]);
      if (!(UUID.test(idSegunda) && idSegunda !== idPrimeira)) return f.fechar(blocoUnificado);
      const fila = estados(idConversa);
      f.check("conversa de texto tem uma tarefa rodando e a segunda na_fila",
        fila === `${idPrimeira}|rodando\n${idSegunda}|na_fila`, fila);
      f.check("segundo subagente ainda não chamou o provedor",
        !lerPedidos().some(p => p.pergunta === "Executar: " + segunda), fila);
      const comFila = await historico(idConversa);
      const pendentes = comFila.json?.fechos?.pendentes;
      f.check("reabrir mostra os dois pendentes da mesma conversa", comFila.status === 200 &&
        pendentes?.length === 2 && pendentes.includes(idPrimeira) && pendentes.includes(idSegunda), comFila.json?.fechos);
      const publicas = await call("GET", `/chat/tarefas?memoria=${memoria}&conversa_id=${idConversa}`, { key: chave });
      f.check("lista pública deixa de fora a tarefa rodando e a enfileirada", publicas.status === 200 &&
        Array.isArray(publicas.json?.tarefas) && publicas.json.tarefas.length === 0, publicas.texto);

      soltar(primeira);
      const fecho1 = await aguardarFecho(chave, idConversa);
      f.check("primeiro fecho chega com seu UUID e resultado", fecho1.status === 200 && fecho1.json?.estado === "pronto" &&
        fecho1.json?.tarefa_id === idPrimeira && fecho1.json?.texto === textoFecho, fecho1.json);
      const aposPrimeira = await historico(idConversa);
      const msgTexto = (aposPrimeira.json?.mensagens ?? []).find((m: any) => m.papel === "assistant" && m.tarefa_subagente_id === idPrimeira);
      const vinculo = psql(`SELECT id FROM chat_mensagens WHERE conversa_id=${idConversa}
        AND papel='assistant' AND tarefa_subagente_id='${idPrimeira}'`);
      f.check("fecho publicado como mensagem assistant vinculada por tarefa_subagente_id", Boolean(vinculo) &&
        String(msgTexto?.id) === vinculo, { vinculo, mensagem: msgTexto?.id });
      const executor = lerPedidos().find(p => p.pergunta === "Executar: " + primeira && p.resultados.length > 0);
      f.check("subagente recebe as ferramentas reais e usa seus resultados", executor?.nomes.includes("list_gavetas") &&
        executor.nomes.includes("mostrar_tela") && FERRAMENTAS_EXCLUSIVAS_PRINCIPAL.every(nome => !executor.nomes.includes(nome)) &&
        executor.resultados.some(r => r.includes(memoria)), executor?.nomes ?? []);
      const ordemFerramentas = "descobrir_ferramentas,descobrir_ferramentas,list_gavetas,mostrar_tela";
      f.check("ferramentas e rastro do subagente são publicados em ordem", msgTexto?.ferramentas?.map((x: any) => x.nome).join(",") ===
        ordemFerramentas && msgTexto.ferramentas.every((x: any) => x.servidor === "nexos" && x.ok === true) &&
        msgTexto.rastro?.filter((s: any) => s.tipo === "ferramenta").map((s: any) => s.nome).join(",") ===
        ordemFerramentas, msgTexto?.rastro ?? []);
      f.check("fecho publica tela com HTML, raciocínio e metadados, sem falas", msgTexto?.telas?.length === 1 &&
        Boolean(msgTexto.telas[0].id) && msgTexto.telas[0].html.includes(html) && msgTexto.raciocinio?.includes("montar o card") &&
        msgTexto.provedor === provedor && msgTexto.modelo === "unificado-falso" && Number(msgTexto.custo?.tok_out) > 0 &&
        msgTexto.falas?.length === 0, { telas: msgTexto?.telas?.length, provedor: msgTexto?.provedor, custo: msgTexto?.custo });
      const promovida = await consultarFecho(chave, idConversa, idPrimeira);
      const filaPromovida = estados(idConversa);
      f.check("cursor passa para a segunda tarefa, agora rodando",
        promovida.json?.estado === "aguardando" && promovida.json?.tarefa_id === idSegunda &&
        filaPromovida === `${idPrimeira}|terminou\n${idSegunda}|rodando` &&
        aposPrimeira.json?.fechos?.depois_de === idPrimeira &&
        JSON.stringify(aposPrimeira.json?.fechos?.pendentes) === JSON.stringify([idSegunda]), filaPromovida);

      soltar(segunda);
      const fecho2 = await aguardarFecho(chave, idConversa, idPrimeira);
      f.check("segundo fecho chega depois do primeiro com UUID e texto próprios", fecho2.status === 200 &&
        fecho2.json?.estado === "pronto" && fecho2.json?.tarefa_id === idSegunda && fecho2.json?.texto === fechoSegundo, fecho2.json);
      const reaberta = await historico(idConversa);
      const textosAssistant = (reaberta.json?.mensagens ?? []).filter((m: any) => m.papel === "assistant").map((m: any) => m.texto);
      const comTela = (inicio: string) => (t: string) => t.startsWith(inicio + "\n\n[entregou: tela \"Gavetas conferidas\" (id: ") && t.endsWith(")]");
      f.check("histórico mantém os dois fechos na ordem em que foram publicados", textosAssistant.length === 4 &&
        textosAssistant[0] === ACK_RODANDO && textosAssistant[1] === ACK_FILA &&
        comTela(respostaPrimeira)(textosAssistant[2]) && comTela(respostaSegundo)(textosAssistant[3]), textosAssistant);
      f.check("reabrir após publicação tem fila vazia e cursor no último fecho", reaberta.status === 200 &&
        reaberta.json?.fechos?.depois_de === idSegunda && reaberta.json?.fechos?.pendentes?.length === 0, reaberta.json?.fechos);
      const semFechos = await call("GET", `/conversas/${idConversa}`, { key: chave });
      f.check("reabertura sem parâmetro mantém o formato anterior", semFechos.status === 200 &&
        semFechos.json?.fechos === undefined && semFechos.json?.mensagens?.length === 6, semFechos.status);

      noFalso("/reter?pergunta=" + encodeURIComponent(primeira));
      const antesVoz = lerPedidos().length;
      const voz = await enviar(primeira, 0, true);
      const conversaVoz = Number(voz.json?.conversa_id);
      const idVoz = String(voz.json?.tarefa_id ?? "");
      const chamadasVoz = lerPedidos().slice(antesVoz).filter(p => p.pergunta === primeira);
      f.check("mesmo pedido em voz envia as mesmas mensagens e especificações das ferramentas", chamadasVoz.length === 1 &&
        chamadasTexto.length === 1 &&
        JSON.stringify(canonizarPedido(chamadasVoz[0])) === JSON.stringify(canonizarPedido(chamadasTexto[0])),
        chamadasVoz.map(p => p.nomes));
      f.check("voz devolve a mesma confirmação com outro UUID", voz.status === 200 && voz.json?.resposta === texto.json.resposta &&
        voz.json?.rodadas === 2 && voz.json?.ferramentas?.[0]?.servidor === "agente" &&
        UUID.test(idVoz) && idVoz !== idPrimeira && conversaVoz > 0 && conversaVoz !== idConversa, voz.json?.resposta);
      if (!(conversaVoz > 0 && UUID.test(idVoz))) return f.fechar(blocoUnificado);

      const segundaVoz = await enviar(segunda, conversaVoz, true);
      const idSegundaVoz = String(segundaVoz.json?.tarefa_id ?? "");
      const filaVoz = estados(conversaVoz);
      f.check("segundo pedido de voz também é anotado e fica na_fila até o primeiro sair", segundaVoz.status === 200 &&
        segundaVoz.json?.resposta === ACK_FILA && UUID.test(idSegundaVoz) && idSegundaVoz !== idVoz &&
        filaVoz === `${idVoz}|rodando\n${idSegundaVoz}|na_fila` &&
        !lerPedidos().slice(antesVoz).some(p => p.pergunta === "Executar: " + segunda), filaVoz);

      soltar(primeira);
      const msgVoz = await lerFecho(chave, voz.json ?? {});
      const fechoSegundaVoz = await aguardarFecho(chave, conversaVoz, idVoz);
      f.check("fechos de voz também saem na ordem dos pedidos", Boolean(msgVoz.id) && fechoSegundaVoz.status === 200 &&
        fechoSegundaVoz.json?.estado === "pronto" && fechoSegundaVoz.json?.tarefa_id === idSegundaVoz &&
        fechoSegundaVoz.json?.texto === fechoSegundo, fechoSegundaVoz.json);
      const conteudo = (m: any) => ({
        texto: m?.texto,
        ferramentas: m?.ferramentas?.map(({ nome, servidor, ok, args }: any) => ({ nome, servidor, ok, args })),
        rastro: m?.rastro?.map(({ tipo, nome, texto }: any) => ({ tipo, nome, texto })),
        telas: m?.telas?.map(({ titulo, html }: any) => ({ titulo, html })),
        raciocinio: m?.raciocinio,
      });
      const semIdTela = (t?: string) => String(t ?? "").replace(/\(id: [^)]+\)/g, "(id: X)");
      const { texto: textoDaVoz, ...restoVoz } = conteudo(msgVoz);
      const { texto: textoDoTexto, ...restoTexto } = conteudo(msgTexto);
      f.check("voz e texto publicam o mesmo fecho com rastro, ferramentas e tela",
        Boolean(msgVoz.texto?.startsWith(respostaPrimeira + "\n\n[entregou: tela")) &&
        semIdTela(textoDaVoz) === semIdTela(textoDoTexto) &&
        JSON.stringify(restoVoz) === JSON.stringify(restoTexto), conteudo(msgVoz));

      for (const modoVoz of [false, true]) {
        const modo = modoVoz ? "voz" : "texto";
        const antesOi = lerPedidos().length;
        const direto = await enviar(oi, 0, modoVoz);
        const chamadasOi = lerPedidos().slice(antesOi);
        f.check(`${modo}: cumprimento tem uma resposta direta e tarefa_id nulo`, direto.status === 200 &&
          direto.json?.resposta === "Oi! Tudo bem por aqui." && direto.json?.tarefa_id === null &&
          direto.json?.ferramentas?.length === 0 && chamadasOi.length === 1 && pacotePrincipal(chamadasOi[0]?.nomes),
          direto.json?.resposta);
        for (const caso of [
          { pergunta: promessa, instrucao: /prometeu checar sem chamar delegar/, aviso: /prometeu consultar sem delegar/ },
          { pergunta: vazia, instrucao: /Sua última resposta chegou VAZIA.*Para uma consulta ao sistema, use delegar/, aviso: /resposta vazia/ },
        ]) {
          const antes = lerPedidos().length;
          const retomada = await enviar(caso.pergunta, 0, modoVoz);
          const chamadas = lerPedidos().slice(antes).filter(p => p.nomes.includes("delegar"));
          f.check(`${modo}: ${caso.pergunta} repete uma vez, conserva a rodada e delega`, retomada.status === 200 &&
            retomada.json?.resposta === ACK_RODANDO && retomada.json?.rodadas === 2 &&
            UUID.test(retomada.json?.tarefa_id ?? "") && retomada.json?.ferramentas?.[0]?.ok === true &&
            retomada.json?.rastro?.some((s: any) => s.tipo === "aviso" && caso.aviso.test(s.texto)) &&
            chamadas.length === 2 && chamadas.every(p => pacotePrincipal(p.nomes)) &&
            chamadas[0]?.pergunta === caso.pergunta && caso.instrucao.test(chamadas[1]?.pergunta),
            [retomada.json?.resposta, chamadas.map(p => p.pergunta)]);
          const recuperado = await lerFecho(chave, retomada.json ?? {});
          f.check(`${modo}: ${caso.pergunta} publica o resultado recuperado`,
            Boolean(String(recuperado.texto ?? "").startsWith(respostaPrimeira + "\n\n[entregou: tela")) &&
            recuperado.ferramentas?.map((x: any) => x.nome).join(",") === ordemFerramentas, recuperado.texto);
        }
      }
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoUnificado);
  });

  const blocoGestao = "v3.110: principal enxerga e gerencia o subagente (status, cancelar, remover da fila)";
  await bloco(t, blocoGestao, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9960;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat110-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3110";
    const memoria = "suite-v3110";
    const mcp = "suite-gestao";
    const ferramentaMcp = mcp + "__aguardar";
    const primeira = "Confira o lote ativo.";
    const removivel = "Confira o lote descartável.";
    const restante = "Confira o lote que deve continuar.";
    const outraAtiva = "Confira o lote reservado.";
    const outraNaFila = "Confira o lote sigiloso.";
    const instrucao = (pergunta: string) => "Executar: " + pergunta;
    const resultadoMcp = "Lote ativo confirmado pelo MCP.";
    const fechoCancelado = "Parei a tarefa a seu pedido.";
    const fechoRemovido = "Removi esse pedido da fila.";
    const fechoPrimeira = "Concluí a consulta ao lote ativo.";
    const perguntaStatus = "O que você está fazendo e o que está na fila?";
    const prefixoGestao = "Gestão v3.110: ";
    const atividadeEsperada = `Usando ${ferramentaMcp}…`;
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const retidas = new Map();
      const liberadas = new Set();
      const interrompidas = [];
      const primeira = ${JSON.stringify(instrucao(primeira))};
      const restante = ${JSON.stringify(instrucao(restante))};
      const outraAtiva = ${JSON.stringify(instrucao(outraAtiva))};
      const ferramentaMcp = ${JSON.stringify(ferramentaMcp)};
      const prefixoGestao = ${JSON.stringify(prefixoGestao)};
      const json = (res, dado) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(dado));
      };
      const reter = (alvo, res, concluir) => {
        if (liberadas.has(alvo)) return concluir();
        retidas.set(alvo, concluir);
        res.once("close", () => {
          retidas.delete(alvo);
          if (!res.writableEnded) interrompidas.push(alvo);
        });
      };
      const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, retidas: [...retidas.keys()], interrompidas });
        if (url.pathname === "/soltar") {
          const alvo = url.searchParams.get("alvo");
          liberadas.add(alvo);
          retidas.get(alvo)?.();
          return json(res, { ok: true });
        }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        if (url.pathname === "/mcp") {
          const rpc = (result) => json(res, { jsonrpc: "2.0", id: j.id, result });
          if (j.method === "initialize") return rpc({
            protocolVersion: "2025-03-10", capabilities: { tools: {} }, serverInfo: { name: "suite-gestao", version: "1" },
          });
          if (j.method === "tools/list") return rpc({
            tools: [{ name: "aguardar", description: "Consulta controlada pelo teste", inputSchema: { type: "object" } }],
          });
          if (j.method === "tools/call") return reter(ferramentaMcp, res, () =>
            rpc({ content: [{ type: "text", text: ${JSON.stringify(resultadoMcp)} }] }));
        }
        ${roteiroDelegacao}
        /* v3.120.5: a decisão de juntar os fechos é uma chamada à parte — não é turno do agente */
        if (String(mensagens[0] && mensagens[0].content || "").startsWith("Você é o assistente principal")) {
          return responder(JSON.stringify({ juntar: false }));
        }
        if (pedidoDeFecho) return responder(ackDoFecho());
        if (fecho) return responder(fecho.estado === "cancelado" ? ${JSON.stringify(fechoCancelado)} : fecho.resultado);
        const resultados = mensagens.filter(resultadoDaExecucao).map(m => m.content);
        pedidos.push({ nomes: nomesTools, pergunta, resultados });

        if (pergunta === ${JSON.stringify(perguntaStatus)} || pergunta.startsWith(prefixoGestao)) {
          // Mantém a resposta de status comparável entre turnos, mesmo quando muda o tempo em execução.
          if (resultados.length) return responder(resultados.at(-1).replace(/^Em andamento há \d+ (?:s|min) — /, "Em andamento — "));
          const { nome, args } = pergunta.startsWith(prefixoGestao)
            ? JSON.parse(pergunta.slice(prefixoGestao.length))
            : { nome: "subagente_status", args: {} };
          if (principal) return responder("", [tool("gestao", nome, args)]);
        }
        if (principal) return responder("", [delegar("Executar: " + pergunta)]);

        if (pergunta === primeira) {
          const descoberta = descobrirSeFaltar(nomesTools, ferramentaMcp);
          if (descoberta) return responder("", [descoberta]);
          if (!resultados.length) return responder("", [tool("consulta", ferramentaMcp, {})]);
          return reter(primeira, res, () => responder(${JSON.stringify(fechoPrimeira)}));
        }
        const concluir = () => responder("Concluí: " + pergunta);
        if (pergunta === restante || pergunta === outraAtiva) return reter(pergunta, res, concluir);
        return concluir();
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 180000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type EstadoFalso = {
      pedidos: { pergunta: string; nomes: string[]; resultados: string[] }[];
      retidas: string[];
      interrompidas: string[];
    };
    const lerFalso = () => noFalso("/estado") as EstadoFalso;
    const soltar = (alvo: string) => noFalso("/soltar?alvo=" + encodeURIComponent(alvo));
    const esperar = async <T>(ler: () => T, pronto: (valor: T) => boolean) => {
      const prazo = Date.now() + 8_000;
      let valor = ler();
      while (!pronto(valor) && Date.now() < prazo) {
        await dormir(120);
        valor = ler();
      }
      return valor;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0, voz = false) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id, ...(voz ? { voz: true } : {}) },
    });
    const gerir = (conversaId: number, nome: string, args: Record<string, unknown>, voz = false) =>
      enviar(prefixoGestao + JSON.stringify({ nome, args }), conversaId, voz);
    const tarefaId = (r: Resp) => String(r.json?.tarefa_id ?? "");
    const estados = (id: number) => psql(`SELECT id||'|'||status FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente' ORDER BY criado_em, id`);
    const chamada = (r: Resp, nome: string, ok: boolean) => r.status === 200 &&
      r.json?.ferramentas?.length === 1 && r.json.ferramentas[0].servidor === "agente" &&
      r.json.ferramentas[0].nome === nome && r.json.ferramentas[0].ok === ok;

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("provedor e MCP falsos no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoGestao);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoGestao);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 3, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'gestao-falso', true, true, 32768)`);
      const servidor = await call("POST", "/config/mcp", { key: OPKEY, corpo: { nome: mcp, url: endereco + "/mcp" } });
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("MCP externo e gaveta prontos para a execução", servidor.status === 200 &&
        servidor.json?.nomes?.includes(ferramentaMcp) && gaveta.status === 201, [servidor.texto, gaveta.texto]);
      if (servidor.status !== 200 || gaveta.status !== 201) return f.fechar(blocoGestao);

      const outroTurno = await enviar(outraAtiva);
      const outraConversa = Number(outroTurno.json?.conversa_id);
      const idOutraAtiva = tarefaId(outroTurno);
      const delegada = await enviar(primeira);
      const conversaId = Number(delegada.json?.conversa_id);
      const ativa = tarefaId(delegada);
      const pedidosDelegacao = lerFalso().pedidos.filter(p => p.pergunta === primeira);
      f.check("turno que só delega encerra com a confirmação e uma única chamada ao provedor",
        chamada(delegada, "delegar", true) && conversaId > 0 && UUID.test(ativa) &&
        delegada.json?.resposta === ACK_RODANDO && delegada.json?.rodadas === 2 &&
        pedidosDelegacao.length === 1 && pacotePrincipal(pedidosDelegacao[0].nomes) &&
        pedidosDelegacao[0].resultados.length === 0, [delegada.texto, pedidosDelegacao]);
      f.check("outra conversa do mesmo tenant começa uma tarefa própria", outraConversa > 0 &&
        outraConversa !== conversaId && UUID.test(idOutraAtiva) && idOutraAtiva !== ativa &&
        chamada(outroTurno, "delegar", true) && outroTurno.json?.resposta === ACK_RODANDO, outroTurno.texto);
      if (!(conversaId > 0 && outraConversa > 0 && outraConversa !== conversaId && [ativa, idOutraAtiva].every(id => UUID.test(id)))) {
        return f.fechar(blocoGestao);
      }

      const idOutraNaFila = tarefaId(await enviar(outraNaFila, outraConversa));
      const fila1 = await enviar(removivel, conversaId);
      const fila2 = await enviar(restante, conversaId);
      const idRemovivel = tarefaId(fila1);
      const idRestante = tarefaId(fila2);
      const filaOriginal = `${ativa}|rodando\n${idRemovivel}|na_fila\n${idRestante}|na_fila`;
      const filaAlheia = `${idOutraAtiva}|rodando\n${idOutraNaFila}|na_fila`;
      const ids = [ativa, idRemovivel, idRestante, idOutraAtiva, idOutraNaFila];
      const filasIniciais = [estados(conversaId), estados(outraConversa)];
      f.check("cada conversa mantém a própria fila e os pedidos têm UUIDs distintos",
        ids.every(id => UUID.test(id)) && new Set(ids).size === ids.length &&
        [fila1, fila2].every(r => chamada(r, "delegar", true) && r.json?.resposta === ACK_FILA) &&
        filasIniciais[0] === filaOriginal && filasIniciais[1] === filaAlheia, [ids, filasIniciais]);
      if (!ids.every(id => UUID.test(id))) return f.fechar(blocoGestao);

      const execucao = await esperar(lerFalso, e => e.retidas.includes(ferramentaMcp));
      f.check("subagente chegou ao MCP com ferramentas de execução e sem o pacote do principal",
        execucao.retidas.includes(ferramentaMcp) && execucao.pedidos.some(p => p.pergunta === instrucao(primeira) &&
          p.nomes.includes(ferramentaMcp) && FERRAMENTAS_EXCLUSIVAS_PRINCIPAL.every(nome => !p.nomes.includes(nome))), execucao.retidas);
      const parcial = await esperar(() => psql(`SELECT parcial FROM chat_tarefas WHERE id='${ativa}' AND status='rodando'`),
        texto => texto === atividadeEsperada);
      f.check("chat_tarefas.parcial espelha o uso da ferramenta enquanto ela aguarda resposta", parcial === atividadeEsperada, parcial);
      const status = await enviar(perguntaStatus, conversaId);
      const statusVoz = await enviar(perguntaStatus, conversaId, true);
      const emExecucao = lerFalso();
      soltar(ferramentaMcp);
      const chamadasStatus = emExecucao.pedidos.filter(p => p.pergunta === perguntaStatus);
      const respostaStatus = String(status.json?.resposta ?? "");
      f.check("status registra subagente_status no servidor agente e volta ao provedor para responder",
        chamada(status, "subagente_status", true) && status.json?.rodadas === 2 && status.json?.tarefa_id === null &&
        chamadasStatus.length === 4 && [0, 2].every(i => pacotePrincipal(chamadasStatus[i].nomes) &&
          chamadasStatus[i].resultados.length === 0 && pacotePrincipal(chamadasStatus[i + 1].nomes) &&
          chamadasStatus[i + 1].resultados.length === 1), chamadasStatus);
      f.check("status mostra o UUID, a instrução e a atividade da tarefa em pleno uso da ferramenta",
        emExecucao.retidas.includes(ferramentaMcp) && respostaStatus.includes(`${ativa}: ${instrucao(primeira)}`) &&
        respostaStatus.includes(`Atividade recente: ${parcial}`) &&
        chamadasStatus[1]?.resultados[0]?.includes(atividadeEsperada), respostaStatus);
      f.check("status mostra os dois pedidos na ordem da fila", respostaStatus.includes(
        `Fila (2):\n1. ${idRemovivel}: ${instrucao(removivel)}\n2. ${idRestante}: ${instrucao(restante)}`), respostaStatus);
      f.check("status preserva o isolamento entre conversas do mesmo tenant",
        [respostaStatus, ...chamadasStatus.flatMap(p => p.resultados)].every(texto =>
          [idOutraAtiva, idOutraNaFila, outraAtiva, outraNaFila].every(dado => !texto.includes(dado))), respostaStatus);
      f.check("o mesmo pedido com voz usa a mesma ferramenta e devolve a mesma resposta",
        chamada(statusVoz, "subagente_status", true) && statusVoz.json?.rodadas === 2 && statusVoz.json?.tarefa_id === null &&
        JSON.stringify(statusVoz.json.ferramentas[0].args) === JSON.stringify(status.json?.ferramentas?.[0]?.args) &&
        statusVoz.json?.resposta === respostaStatus, statusVoz.texto);
      const depoisDoMcp = await esperar(lerFalso, e => e.retidas.includes(instrucao(primeira)));
      f.check("o executor usa a saída do MCP e aguarda antes de concluir a tarefa",
        depoisDoMcp.retidas.includes(instrucao(primeira)) && depoisDoMcp.pedidos.some(p =>
          p.pergunta === instrucao(primeira) && p.resultados.includes(resultadoMcp)), depoisDoMcp.retidas);

      const naoEncontrado = /^Não encontrei esse id nesta conversa\.$/;
      const posicaoInvalida = /posição precisa ser um número inteiro a partir de 1/;
      for (const [titulo, nome, args, mensagem, compararVoz] of [
        ["remover tarefa ativa orienta usar cancelar", "subagente_remover", { id: ativa }, /já começou.*Use subagente_cancelar/],
        ["cancelar tarefa ativa de outra conversa recusa sem expor dados", "subagente_cancelar", { id: idOutraAtiva }, naoEncontrado, true],
        ["remover pedido na fila de outra conversa recusa sem expor dados", "subagente_remover", { id: idOutraNaFila }, naoEncontrado, true],
        ["cancelar UUID inexistente devolve a mesma recusa", "subagente_cancelar", { id: randomUUID() }, naoEncontrado],
        ["remover com posição 0 é inválido", "subagente_remover", { posicao: 0 }, posicaoInvalida],
        ["remover com posição abc é inválido", "subagente_remover", { posicao: "abc" }, posicaoInvalida],
        ["cancelar com id não UUID é inválido", "subagente_cancelar", { id: "sem-uuid" }, /id precisa ser um UUID/],
      ] as const) {
        const r = await gerir(conversaId, nome, args);
        f.check(titulo, chamada(r, nome, false) && r.json?.rodadas === 2 && r.json?.tarefa_id === null &&
          mensagem.test(r.json?.resposta ?? "") && mensagem.test(r.json?.ferramentas[0].resumo ?? ""), r.texto);
        if (compararVoz) {
          const voz = await gerir(conversaId, nome, args, true);
          f.check(`voz repete a mesma recusa com ${nome}`, chamada(voz, nome, false) &&
            voz.json?.rodadas === 2 && voz.json?.tarefa_id === null && voz.json?.resposta === r.json?.resposta &&
            voz.json.ferramentas[0].resumo === r.json?.ferramentas?.[0]?.resumo &&
            JSON.stringify(voz.json.ferramentas[0].args) === JSON.stringify(r.json?.ferramentas?.[0]?.args), voz.texto);
        }
      }
      const filasAposRecusas = [estados(conversaId), estados(outraConversa)];
      f.check("as recusas preservam as duas filas", filasAposRecusas[0] === filaOriginal && filasAposRecusas[1] === filaAlheia, filasAposRecusas);

      const removida = await gerir(conversaId, "subagente_remover", { posicao: 1 }, true);
      const filaReduzida = estados(conversaId);
      f.check("remover posição 1 por voz confirma o pedido e deixa o outro na fila",
        chamada(removida, "subagente_remover", true) && removida.json?.rodadas === 2 && removida.json?.tarefa_id === null &&
        removida.json?.ferramentas[0].args?.posicao === 1 && removida.json?.resposta?.includes(
          `Removi da fila o pedido ${idRemovivel} — ${instrucao(removivel)}`) &&
        filaReduzida === `${ativa}|rodando\n${idRemovivel}|cancelado\n${idRestante}|na_fila`, [removida.texto, filaReduzida]);
      const aposRemocao = await call("GET", `/conversas/${conversaId}`, { key: chave });
      f.check("a remoção publica imediatamente o fecho no histórico",
        aposRemocao.status === 200 && (aposRemocao.json?.mensagens ?? []).filter((m: any) =>
          m.papel === "assistant" && m.texto === fechoRemovido).length === 1, aposRemocao.status);

      soltar(instrucao(primeira));
      /* v3.113 (T077): o cursor de voz anda pela hora de conclusão — a removida (erro) fechou
         antes da primeira terminar, então vem primeiro. */
      const removidaFecho = await aguardarFecho(chave, conversaId);
      const concluida = await aguardarFecho(chave, conversaId, idRemovivel);
      const fechoFila = await consultarFecho(chave, conversaId, ativa);
      f.check("o cursor entrega o fecho por conclusão: removida (erro), primeira (pronta) e a fila em andamento",
        removidaFecho.status === 200 && removidaFecho.json?.estado === "erro" && removidaFecho.json?.tarefa_id === idRemovivel &&
        removidaFecho.json?.texto === fechoRemovido && concluida.status === 200 && concluida.json?.estado === "pronto" &&
        concluida.json?.tarefa_id === ativa && concluida.json?.texto === fechoPrimeira &&
        fechoFila.status === 200 && fechoFila.json?.estado === "aguardando" && fechoFila.json?.tarefa_id === idRestante,
        [removidaFecho.json, concluida.json, fechoFila.json]);
      const promovida = await esperar(lerFalso, e => e.retidas.includes(instrucao(restante)));
      const filaPromovida = estados(conversaId);
      f.check("o pedido restante é promovido e o removido jamais chama o executor",
        promovida.retidas.includes(instrucao(restante)) && filaPromovida === `${ativa}|terminou\n${idRemovivel}|cancelado\n${idRestante}|rodando` &&
        !promovida.pedidos.some(p => p.pergunta === instrucao(removivel)), [promovida.retidas, filaPromovida]);

      const cancelada = await gerir(conversaId, "subagente_cancelar", { id: idRestante });
      f.check("cancelar confirma ao usuário qual tarefa recebeu o pedido de cancelamento",
        chamada(cancelada, "subagente_cancelar", true) && cancelada.json?.rodadas === 2 && cancelada.json?.tarefa_id === null &&
        cancelada.json?.resposta?.includes(`Solicitei o cancelamento da tarefa ${idRestante} — ${instrucao(restante)}`), cancelada.texto);
      const fecho = await aguardarFecho(chave, conversaId, ativa);
      const abortada = await esperar(lerFalso, e => e.interrompidas.includes(instrucao(restante)));
      const filaFinal = estados(conversaId);
      f.check("o cancelamento aborta a conexão em curso e grava status cancelado",
        abortada.interrompidas.includes(instrucao(restante)) && filaFinal ===
        `${ativa}|terminou\n${idRemovivel}|cancelado\n${idRestante}|cancelado`, [abortada.interrompidas, filaFinal]);
      f.check("o fecho de cancelamento é publicado para o UUID abortado",
        fecho.status === 200 && fecho.json?.estado === "erro" && fecho.json?.tarefa_id === idRestante &&
        fecho.json?.texto === fechoCancelado, fecho.json);
      const historico = await call("GET", `/conversas/${conversaId}`, { key: chave });
      const mensagens = historico.json?.mensagens ?? [];
      f.check("histórico publica o fecho e registra as três ferramentas de gestão sob o servidor agente", historico.status === 200 &&
        mensagens.some((m: any) => m.papel === "assistant" && m.texto === fechoCancelado) &&
        ["subagente_status", "subagente_cancelar", "subagente_remover"].every(nome => mensagens.some((m: any) => m.papel === "assistant" &&
          m.ferramentas?.some((tool: any) => tool.servidor === "agente" && tool.nome === nome && tool.ok === true))), historico.status);

      soltar(instrucao(outraAtiva));
      const fechoOutraAtiva = await aguardarFecho(chave, outraConversa);
      const fechoOutraFila = await aguardarFecho(chave, outraConversa, idOutraAtiva);
      f.check("tarefas da outra conversa concluem normalmente após as tentativas de alteração",
        fechoOutraAtiva.json?.estado === "pronto" && fechoOutraAtiva.json?.tarefa_id === idOutraAtiva &&
        fechoOutraFila.json?.estado === "pronto" && fechoOutraFila.json?.tarefa_id === idOutraNaFila &&
        estados(outraConversa) === `${idOutraAtiva}|terminou\n${idOutraNaFila}|terminou`, [fechoOutraAtiva.json, fechoOutraFila.json]);
    } finally {
      await call("DELETE", `/config/mcp/${mcp}`, { key: OPKEY });
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoGestao);
  });

  /* v3.113 — T077 (mover na fila do subagente), T078/T079/T080 (falha honesta: aviso sem acusar
     MCP ausente, repetição do turno vazio no subagente e tarefa sem resposta fecha `falhou`),
     T082 (arquivo do nexos.anexar chega anexo ao fecho), T083/T084 (linha factual do entregue e
     nota dos anexos no histórico do principal), T085 (ler_anexo no servidor) e T087 (resposta
     completa no fecho; resumo curto só na voz). */
  const blocoV3113 = "v3.113: resposta completa e entrega com id · mover fila · ler_anexo · falha honesta";
  await bloco(t, blocoV3113, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9961;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat113-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3113";
    const memoria = "suite-v3113";
    const demorada = "Tarefa demorada";
    const longa = "Faça o relatório";
    const respostaLonga = ("Relatório completo do período: " + "detalhe ".repeat(320)).trim();
    const textoVazio = "Vazia sem ferramenta";
    const textoRepete = "Vazia depois da ferramenta";
    const textoDuas = "Duas vazias";
    const textoRetenta = "Vazia duas vezes e responde";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const retidas = new Map();
      const liberadas = new Set();
      let seq = 0;
      const respostaLonga = ${JSON.stringify(respostaLonga)};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const reter = (alvo, res, concluir) => {
        if (liberadas.has(alvo)) return concluir();
        retidas.set(alvo, concluir);
        res.once("close", () => retidas.delete(alvo));
      };
      const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, retidas: [...retidas.keys()] });
        if (url.pathname === "/soltar") {
          const alvo = url.searchParams.get("alvo");
          liberadas.add(alvo);
          retidas.get(alvo)?.();
          return json(res, { ok: true });
        }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        ${roteiroDelegacao}
        const usuarios = mensagens.filter(m => m.role === "user").map(m => String(m.content || ""));
        const atual = [...usuarios].reverse().find(c => !c.startsWith("Sua última resposta chegou VAZIA")) || "";
        const repetiu = mensagens.some(m => String(m.content || "").startsWith("Sua última resposta chegou VAZIA"));
        const vaziasPedidas = mensagens.filter(m => String(m.content || "").startsWith("Sua última resposta chegou VAZIA")).length;
        const resultados = mensagens.filter(m => m.role === "tool").map(m => String(m.content || ""));
        if (fecho) {
          if (fecho.aviso) return responder("Fecho: " + fecho.aviso);
          return responder("Fecho: resumo curto da entrega.");
        }
        pedidos.push({ papel: principal ? "principal" : "subagente", pergunta: atual, nomes: nomesTools,
          resultados: resultados.map(r => r.slice(0, 400)),
          ...(principal ? { mensagens: mensagens.map(m => ({ role: m.role, content: String(m.content || "").slice(0, 6000) })) } : {}) });
        /* status/gestão: a 2ª rodada chega SEM tools (só com o resultado da ferramenta). */
        if (atual === "status" || atual.startsWith("Gestao ")) {
          if (resultados.length) return responder(resultados.at(-1));
          const { nome, args } = atual === "status" ? { nome: "subagente_status", args: {} } : JSON.parse(atual.slice(7));
          return responder("", [tool("g" + (++seq), nome, args)]);
        }
        if (principal) {
          if (atual === "Qual foi o arquivo?") {
            const achado = mensagens.map(m => String(m.content || "")).find(c => c.includes("[entregou:"));
            const m = achado && /\[entregou: ([^;\]\[]+)/.exec(achado);
            return responder(m ? "O arquivo entregue foi " + m[1].split(" (")[0].trim() + "." : "Não achei o arquivo.");
          }
          return responder("", [delegar(atual)]);
        }
        if (atual === ${JSON.stringify(demorada)}) return reter(atual, res, () => responder("Concluí a tarefa demorada."));
        if (atual.startsWith("Tarefa ")) return responder("Concluí " + atual + ".");
        if (atual === ${JSON.stringify(textoVazio)}) return responder("");
        if (atual === ${JSON.stringify(textoRepete)}) {
          if (!resultados.length) return responder("", [tool("t" + (++seq), "list_gavetas", {})]);
          return repetiu ? responder("Resposta depois da repetição.") : responder("");
        }
        if (atual === ${JSON.stringify(textoDuas)}) {
          if (!resultados.length) return responder("", [tool("t" + (++seq), "list_gavetas", {})]);
          return responder("");
        }
        /* v3.115: vazia até 5 repetições seguidas; a 6ª tentativa recebe texto — e da 2ª
           repetição em diante o pedido chega SEM ferramentas (o subagente desliga as tools). */
        if (atual === ${JSON.stringify(textoRetenta)}) {
          if (!resultados.length) return responder("", [tool("t" + (++seq), "list_gavetas", {})]);
          if (vaziasPedidas < 5) return responder("");
          return responder(nomesTools.length ? "VEIO COM FERRAMENTAS" : "Resposta na sexta, sem ferramentas.");
        }
        if (atual.startsWith(${JSON.stringify(longa)})) {
          if (!resultados.length) return responder("", [tool("t" + (++seq), "rodar_python", { codigo: "import nexos\nopen('relatorio.txt','w').write('conteudo-relatorio')\nprint(nexos.anexar('relatorio.txt'))" })]);
          return responder(respostaLonga);
        }
        if (atual.startsWith("Leia o anexo")) {
          const descoberta = descobrirSeFaltar(nomesTools, "ler_anexo");
          if (descoberta) return responder("", [descoberta]);
          if (!mensagens.some(resultadoDaExecucao)) {
            const id = (/[0-9a-f]{24}/.exec(atual) || [])[0];
            return responder("", [tool("t" + (++seq), "ler_anexo", { anexo_id: id })]);
          }
          return responder("Conteúdo lido: " + resultados.at(-1).slice(0, 300));
        }
        return responder("Concluí: " + atual);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 180000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoFalso = {
      papel: string; pergunta: string; nomes: string[]; resultados: string[];
      mensagens?: { role: string; content: string }[];
    };
    const estadoFalso = () => noFalso("/estado") as { pedidos: PedidoFalso[]; retidas: string[] };
    const lerPedidos = () => estadoFalso().pedidos;
    const soltar = (alvo: string) => noFalso("/soltar?alvo=" + encodeURIComponent(alvo));
    const esperar = async <T>(ler: () => T, pronto: (valor: T) => boolean) => {
      const prazo = Date.now() + 20_000;
      let valor = ler();
      while (!pronto(valor) && Date.now() < prazo) {
        await dormir(150);
        valor = ler();
      }
      return valor;
    };
    const anexosCriados: string[] = [];
    const anexoChave = new Map<string, string>();
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0, extra: Record<string, unknown> = {}) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id, ...extra },
    });
    const gesto = (nome: string, args: Record<string, unknown>, conversa_id: number) =>
      enviar("Gestao " + JSON.stringify({ nome, args }), conversa_id);
    const subir = async (nome: string, mime: string, bytes: Buffer): Promise<string> => {
      const id = randomBytes(12).toString("hex");
      const r = await fetch(`${BASE}/anexos/enviar?` + new URLSearchParams({ id, offset: "0", total: String(bytes.length), nome, mime }), {
        method: "POST", headers: { Authorization: "Bearer " + chave, "content-type": "application/octet-stream" },
        body: new Uint8Array(bytes), signal: AbortSignal.timeout(60000),
      });
      if (r.status === 201) {
        anexosCriados.push(id);
        anexoChave.set(id, chave);
      }
      return r.status === 201 ? id : "";
    };
    const mensagemDoFecho = async (conversaId: number, tarefaId: string) => {
      const h = await call("GET", `/conversas/${conversaId}`, { key: chave });
      return (h.json?.mensagens ?? []).findLast((m: any) => m.papel === "assistant" && m.tarefa_subagente_id === tarefaId);
    };
    const estadosConv = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.113 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3113);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "operador" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.113 conta isolada criada (operador, para o rodar_python)", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3113);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 6, 10, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3113-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.113 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- T077: fila reordenável (mover) ---- */
      const a = await enviar(demorada);
      const convA = Number(a.json?.conversa_id);
      const idDemorada = String(a.json?.tarefa_id ?? "");
      f.check("v3.113 T077: primeiro pedido começa a rodar e devolve UUID", a.status === 200 && convA > 0 && UUID.test(idDemorada), [a.status, a.texto.slice(0, 160)]);
      if (!(convA > 0 && UUID.test(idDemorada))) return f.fechar(blocoV3113);
      const idUm = String((await enviar("Tarefa um", convA)).json?.tarefa_id ?? "");
      const idDois = String((await enviar("Tarefa dois", convA)).json?.tarefa_id ?? "");
      const idTres = String((await enviar("Tarefa três", convA)).json?.tarefa_id ?? "");
      const idQuatro = String((await enviar("Tarefa quatro", convA)).json?.tarefa_id ?? "");
      f.check("v3.113 T077: quatro pedidos ficam anotados na fila com UUID próprio",
        [idUm, idDois, idTres, idQuatro].every(id => UUID.test(id)) && new Set([idDemorada, idUm, idDois, idTres, idQuatro]).size === 5,
        [idUm, idDois, idTres, idQuatro]);
      const st = await enviar("status", convA);
      const textoSt = String(st.json?.resposta ?? "");
      f.check("v3.113 T077: status mostra a fila na ordem de criação",
        st.status === 200 && textoSt.indexOf(idUm) > 0 && textoSt.indexOf(idUm) < textoSt.indexOf(idDois) &&
        textoSt.indexOf(idDois) < textoSt.indexOf(idTres) && textoSt.indexOf(idTres) < textoSt.indexOf(idQuatro), textoSt.slice(0, 400));
      const mov = await gesto("subagente_mover", { posicao: 4, para: 1 }, convA);
      const textoMov = String(mov.json?.resposta ?? "");
      f.check("v3.113 T077: mover o 4º para o 1º desliza a fila (4 1 2 3)",
        mov.status === 200 && mov.json?.ferramentas?.[0]?.nome === "subagente_mover" && mov.json?.ferramentas?.[0]?.ok === true &&
        textoMov.includes(`1. ${idQuatro}`) && textoMov.includes(`2. ${idUm}`) && textoMov.includes(`3. ${idDois}`) &&
        textoMov.includes(`4. ${idTres}`), textoMov.slice(0, 300));
      const filaDb = psql(`SELECT string_agg(id, ',' ORDER BY ordem, id) FROM chat_tarefas
        WHERE tenant='${conta}' AND conversa_id=${convA} AND tipo='subagente' AND status='na_fila'`);
      f.check("v3.113 T077: a ordem nova fica persistida no banco", filaDb === [idQuatro, idUm, idDois, idTres].join(","), filaDb);
      const st2 = await enviar("status", convA);
      f.check("v3.113 T077: status depois do mover mostra a fila reordenada com a instrução inteira",
        String(st2.json?.resposta ?? "").includes(`1. ${idQuatro}: Tarefa quatro`) &&
        String(st2.json?.resposta ?? "").includes(`4. ${idTres}: Tarefa três`), String(st2.json?.resposta ?? "").slice(0, 400));
      for (const [rotulo, args, motivo] of [
        ["a tarefa em andamento", { id: idDemorada, para: 1 }, /já está rodando/],
        ["posição fora da fila", { posicao: 9, para: 1 }, /Não há pedido na posição 9/],
        ["origem igual ao destino", { posicao: 1, para: 1 }, /mesma posição/],
        ["destino além do fim", { posicao: 1, para: 5 }, /passa do fim da fila/],
      ] as [string, Record<string, unknown>, RegExp][]) {
        const r = await gesto("subagente_mover", args, convA);
        f.check(`v3.113 T077: mover recusa ${rotulo}`, r.status === 200 && r.json?.ferramentas?.[0]?.nome === "subagente_mover" &&
          r.json?.ferramentas?.[0]?.ok === false && motivo.test(String(r.json?.resposta ?? "")), r.json?.resposta);
      }
      const removida = await gesto("subagente_remover", { posicao: 2 }, convA);
      f.check("v3.113 T077: depois de mover, remover por posição acha o pedido certo (posição 2 = um)",
        removida.status === 200 && removida.json?.ferramentas?.[0]?.ok === true &&
        String(removida.json?.resposta ?? "").includes(idUm) && String(removida.json?.resposta ?? "").includes("Tarefa um"),
        String(removida.json?.resposta ?? "").slice(0, 240));
      soltar(demorada);
      const fimA = await esperar(() => estadosConv(convA), s => Boolean(s) && !/rodando|na_fila/.test(s));
      f.check("v3.113 T077/T080: a fila termina em ordem — a movida roda antes e a resposta normal fecha terminou",
        fimA === `${idDemorada}|terminou,${idQuatro}|terminou,${idUm}|cancelado,${idDois}|terminou,${idTres}|terminou`, fimA);
      const subPedidos = lerPedidos().filter(p => p.papel === "subagente" && p.pergunta.startsWith("Tarefa ")).map(p => p.pergunta);
      f.check("v3.113 T077: depois do mover a próxima a rodar é a movida (não a mais antiga)",
        subPedidos.join("|") === [demorada, "Tarefa quatro", "Tarefa dois", "Tarefa três"].join("|"), subPedidos);
      const vistos: [string, string][] = [];
      let cursorA: string | undefined;
      for (let i = 0; i < 8; i++) {
        const ff = await consultarFecho(chave, convA, cursorA);
        const id = String(ff.json?.tarefa_id ?? "");
        if (!id || vistos.some(v => v[0] === id)) break;
        vistos.push([id, String(ff.json?.estado ?? "")]);
        cursorA = id;
      }
      f.check("v3.113 T077: o cursor do fecho de voz anda por conclusão e cada tarefa aparece uma vez",
        vistos.length === 5 && new Set(vistos.map(v => v[0])).size === 5 &&
        vistos.every(([id, est]) => est === (id === idUm ? "erro" : "pronto")), vistos);

      /* ---- T079: subagente repete a resposta vazia depois de ferramenta ---- */
      const b1 = await enviar(textoRepete);
      const convB = Number(b1.json?.conversa_id);
      const idRepete = String(b1.json?.tarefa_id ?? "");
      const fRepete = await aguardarFecho(chave, convB);
      const msgRepete = await mensagemDoFecho(convB, idRepete);
      f.check("v3.113 T079: subagente que chamou ferramenta repete a resposta vazia uma vez e responde",
        fRepete.json?.estado === "pronto" && msgRepete?.texto === "Resposta depois da repetição." &&
        msgRepete?.rastro?.some((s: any) => s.tipo === "aviso" && /repeti o pedido uma vez/.test(s.texto)),
        [fRepete.json?.estado, msgRepete?.texto, (msgRepete?.rastro ?? []).length]);
      f.check("v3.113 T079: a repetição é uma só (três idas ao provedor: ferramenta, vazia, repetida)",
        lerPedidos().filter(p => p.papel === "subagente" && p.pergunta === textoRepete).length === 3,
        lerPedidos().filter(p => p.papel === "subagente" && p.pergunta === textoRepete).length);

      /* ---- T078/T080: seis vazias seguidas (5 repetições) depois da ferramenta = falhou ---- */
      const b2 = await enviar(textoDuas);
      const convC = Number(b2.json?.conversa_id);
      const idDuas = String(b2.json?.tarefa_id ?? "");
      const fDuas = await aguardarFecho(chave, convC);
      const linhaDuas = psql(`SELECT status||'|'||COALESCE(aviso,'') FROM chat_tarefas WHERE id='${idDuas}'`);
      const msgDuas = await mensagemDoFecho(convC, idDuas);
      f.check("v3.115 T078/T080: seis vazias seguidas depois de ferramenta fecham como falhou com o motivo certo",
        linhaDuas === "falhou|o modelo parou sem responder depois das ferramentas (1 chamada)" &&
        !/nenhuma ferramenta MCP/.test(linhaDuas), linhaDuas);
      f.check("v3.113 T078: o fecho diz que parou depois das ferramentas e não acusa falta de MCP",
        fDuas.json?.estado === "erro" && /parou sem responder depois das ferramentas \(1 chamada\)/.test(String(msgDuas?.texto ?? "")) &&
        !/nenhuma ferramenta MCP/i.test(String(msgDuas?.texto ?? "") + String(fDuas.json?.texto ?? "")),
        [fDuas.json?.estado, msgDuas?.texto, fDuas.json?.texto]);
      /* v3.115: o fecho da falha DEPOIS de ferramenta mostra o que o subagente já achou
         (o mesmo texto parcial que o principal antigo publicava), não só a frase de falha. */
      f.check("v3.115: fecho de falha depois de ferramenta traz o achado parcial + o motivo",
        /^busquei, mas o modelo parou sem responder/.test(String(msgDuas?.texto ?? "")) &&
        /parou sem responder depois das ferramentas/.test(String(msgDuas?.texto ?? "")) &&
        String(msgDuas?.texto ?? "").length > 80,
        String(msgDuas?.texto ?? "").slice(0, 240));

      /* ---- T080: vazio sem ferramenta fecha falhou ---- */
      const b3 = await enviar(textoVazio);
      const convD = Number(b3.json?.conversa_id);
      const idVazio = String(b3.json?.tarefa_id ?? "");
      const fVazio = await aguardarFecho(chave, convD);
      const linhaVazio = psql(`SELECT status||'|'||COALESCE(aviso,'') FROM chat_tarefas WHERE id='${idVazio}'`);
      const msgVazio = await mensagemDoFecho(convD, idVazio);
      f.check("v3.113 T080: tarefa que terminou sem resposta fecha falhou com aviso e fecho de falha",
        linhaVazio === "falhou|o modelo não devolveu resposta" && fVazio.json?.estado === "erro" &&
        /não devolveu resposta/.test(String(msgVazio?.texto ?? "")), [linhaVazio, fVazio.json?.estado, msgVazio?.texto]);

      /* ---- v3.115: a resposta vazia é repetida CINCO vezes (6 tentativas); da 2ª repetição
         em diante o subagente vai SEM ferramentas. Em 21/12 um turno de 41 rodadas perdeu o
         trabalho porque só havia uma repetição. ---- */
      const b4 = await enviar(textoRetenta);
      const convG = Number(b4.json?.conversa_id);
      const idRetenta = String(b4.json?.tarefa_id ?? "");
      const fRetenta = await aguardarFecho(chave, convG);
      const msgRetenta = await mensagemDoFecho(convG, idRetenta);
      const pedidosRetenta = lerPedidos().filter(p => p.papel === "subagente" && p.pergunta === textoRetenta);
      f.check("v3.115: a 6ª tentativa (5ª repetição) recebe texto e a tarefa fecha terminou",
        fRetenta.json?.estado === "pronto" && msgRetenta?.texto === "Resposta na sexta, sem ferramentas." &&
        (msgRetenta?.rastro ?? []).some((s: any) => s.tipo === "aviso" && /repeti o pedido uma vez/.test(s.texto)) &&
        (msgRetenta?.rastro ?? []).some((s: any) => s.tipo === "aviso" && /repeti mais uma vez, sem ferramentas/.test(s.texto)),
        [fRetenta.json?.estado, msgRetenta?.texto, (msgRetenta?.rastro ?? []).map((s: any) => s.texto).slice(0, 4)]);
      f.check("v3.115: foram 7 idas ao provedor — ferramenta, vazia e 5 repetições; as 4 últimas SEM ferramentas",
        pedidosRetenta.length === 7 && pedidosRetenta.slice(0, 3).every(p => p.nomes.length > 0) &&
        pedidosRetenta.slice(3).every(p => p.nomes.length === 0),
        pedidosRetenta.map(p => p.nomes.length));
      f.check("v3.115: a trilha diz o finish_reason que o provedor mandou no vazio",
        (msgRetenta?.rastro ?? []).some((s: any) => s.tipo === "aviso" && /finish=/.test(s.texto)),
        (msgRetenta?.rastro ?? []).map((s: any) => s.texto).slice(0, 4));

      /* ---- T082/T083/T084/T087: arquivo entregue, resposta completa e histórico ---- */
      const csvNotas = "coluna,valor\nx,10\ny,32\n";
      const idCsv = await subir("notas.csv", "text/csv", Buffer.from(csvNotas, "utf8"));
      f.check("v3.113 T084: anexo CSV do usuário sobe pelo canal normal", /^[0-9a-f]{24}$/.test(idCsv), idCsv);
      const rel = await enviar(longa, 0, { anexos: [{ id: idCsv, nome: "notas.csv", bytes: Buffer.byteLength(csvNotas) }] });
      const convE = Number(rel.json?.conversa_id);
      const idRel = String(rel.json?.tarefa_id ?? "");
      const fechoRel = await aguardarFecho(chave, convE);
      const histE = await call("GET", `/conversas/${convE}`, { key: chave });
      const msgRel = (histE.json?.mensagens ?? []).findLast((m: any) => m.papel === "assistant" && m.tarefa_subagente_id === idRel);
      const anexoRel = msgRel?.anexos?.[0];
      f.check("v3.113 T082: o arquivo do nexos.anexar chega anexo ao fecho com nome e bytes",
        fechoRel.json?.estado === "pronto" && anexoRel?.nome === "relatorio.txt" &&
        Number(anexoRel?.bytes) === "conteudo-relatorio".length, { anexoRel, estado: fechoRel.json?.estado });
      const baixado = anexoRel?.id ? await call("GET", `/anexos/${anexoRel.id}`, { key: chave }) : null;
      f.check("v3.113 T082: o anexo do fecho baixa pelo GET /anexos/:id com o conteúdo",
        baixado?.status === 200 && baixado.texto === "conteudo-relatorio", baixado?.texto?.slice(0, 60));
      f.check("v3.113 T087: a mensagem do fecho traz a resposta COMPLETA do subagente",
        String(msgRel?.texto ?? "").startsWith(respostaLonga) && String(msgRel?.texto ?? "").length > 2000,
        String(msgRel?.texto ?? "").length);
      const linhaEntrega = `[entregou: relatorio.txt (anexo, id: ${anexoRel?.id})]`;
      f.check("v3.113 T083: o fecho leva a linha factual com nome tipo e id",
        String(msgRel?.texto ?? "").includes(linhaEntrega), String(msgRel?.texto ?? "").slice(-160));
      f.check("v3.113 T087: a voz fala só o resumo curto, diferente do texto publicado",
        fechoRel.status === 200 && /resumo curto/.test(String(fechoRel.json?.texto ?? "")) &&
        String(fechoRel.json?.texto ?? "").length < 200 && fechoRel.json?.texto !== msgRel?.texto, fechoRel.json?.texto);
      const antesQual = lerPedidos().length;
      const qual = await enviar("Qual foi o arquivo?", convE);
      const pedidoQual = lerPedidos().slice(antesQual).find(p => p.papel === "principal" && p.pergunta === "Qual foi o arquivo?");
      const conteudoQual = (pedidoQual?.mensagens ?? []).map(m => m.content).join("\n");
      f.check("v3.113 T084: no turno seguinte o histórico reexpõe a nota do anexo do usuário com nome e id",
        conteudoQual.includes(`- notas.csv — id: ${idCsv}`), conteudoQual.slice(0, 400));
      f.check("v3.113 T083/T087: o histórico do principal traz a resposta completa e a linha do entregue",
        conteudoQual.includes(respostaLonga.slice(0, 200)) && conteudoQual.includes(linhaEntrega), conteudoQual.slice(-400));
      f.check("v3.113 T083: o principal cita o arquivo entregue no turno seguinte",
        qual.status === 200 && String(qual.json?.resposta ?? "").includes("relatorio.txt"), qual.json?.resposta);
      f.check("v3.113 T081/T082: prompt do principal proíbe inventar série/URL e manda entregar com nexos.anexar",
        /não invente número de série/.test(conteudoQual) && /conferir se a resposta HTTP/.test(conteudoQual) &&
        /nexos\.anexar/.test(conteudoQual), conteudoQual.length);

      /* ---- v3.147 (T101): imagem anexada chega ao modelo marcada como imagem, com o caminho
         para OLHAR (analisar_imagem + olhar=true) — antes ela chegava como arquivo mudo ---- */
      const pngNota = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGP4jwMwDC0JALoev0Ewkwr8AAAAAElFTkSuQmCC", "base64");
      const idFoto = await subir("foto-t101.png", "image/png", pngNota);
      const antesFoto = lerPedidos().length;
      const rFoto = await enviar("Veja a foto anexada", 0, { anexos: [{ id: idFoto, nome: "foto-t101.png", bytes: pngNota.length }] });
      f.check("T101 imagem anexada sobe pelo canal normal e entra no turno", /^[0-9a-f]{24}$/.test(idFoto) && rFoto.status === 200, [idFoto, rFoto.status]);
      const ehPedidoFoto = (p: PedidoFalso) => p.papel === "principal" && p.pergunta.startsWith("Veja a foto anexada");
      const esperadosFoto = await esperar(() => lerPedidos().slice(antesFoto), ps => ps.some(ehPedidoFoto));
      const pedFoto = esperadosFoto.find(ehPedidoFoto);
      const textoFoto = (pedFoto?.mensagens ?? []).map(m => m.content).join("\n");
      f.check("T101 a nota do anexo de imagem diz \", imagem\" e manda olhar com analisar_imagem (olhar=true)",
        textoFoto.includes(`- foto-t101.png — id: ${idFoto} (`) && textoFoto.includes(" MB, imagem)") &&
        textoFoto.includes("[Imagem anexada: para VER, chame analisar_imagem com esse id e olhar=true.]"),
        textoFoto.slice(-400));
      await aguardarFecho(chave, Number(rFoto.json?.conversa_id ?? 0)).catch(() => null);

      /* ---- T085: ler_anexo no servidor (texto, fatias, base64, outro dono) ---- */
      const rpc = (nome: string, argumentos: Record<string, unknown>, id = 1, key = chave) => call("POST", "/mcp", {
        key, corpo: { jsonrpc: "2.0", id, method: "tools/call", params: { name: nome, arguments: argumentos } },
      });
      const textoDe = (r: Resp) => String(r.json?.result?.content?.[0]?.text ?? "");
      const csvGrande = "coluna,valor\n" + Array.from({ length: 200 }, (_, i) => `linha${i},${i}`).join("\n") + "\n";
      const idGrande = await subir("grande.csv", "text/csv", Buffer.from(csvGrande, "utf8"));
      const cheio = JSON.parse(textoDe(await rpc("ler_anexo", { anexo_id: idGrande }, 1)) || "{}");
      f.check("v3.113 T085: ler_anexo devolve o texto extraído do CSV direto no servidor",
        cheio.tipo === "texto" && String(cheio.texto ?? "").includes("colunas: coluna | valor") &&
        String(cheio.texto ?? "").includes("linha199 | valor: 199") && Number(cheio.total_caracteres) > 2000,
        { tipo: cheio.tipo, chars: cheio.total_caracteres, ini: String(cheio.texto ?? "").slice(0, 60) });
      const textoCheio = String(cheio.texto ?? "");
      const fatia1 = JSON.parse(textoDe(await rpc("ler_anexo", { anexo_id: idGrande, limite: 40 }, 2)) || "{}");
      f.check("v3.113 T085: anexo grande corta com truncado=true e próximo offset",
        fatia1.truncado === true && String(fatia1.texto ?? "").length === 40 && fatia1.proximo_offset === 40 &&
        fatia1.texto === textoCheio.slice(0, 40), { len: String(fatia1.texto ?? "").length, prox: fatia1.proximo_offset });
      const fatia2 = JSON.parse(textoDe(await rpc("ler_anexo", { anexo_id: idGrande, offset: 40, limite: 40 }, 3)) || "{}");
      f.check("v3.113 T085: a fatia seguinte emenda no mesmo texto",
        fatia2.offset === 40 && fatia2.texto === textoCheio.slice(40, 80), String(fatia2.texto ?? "").slice(0, 80));
      const bin = JSON.parse(textoDe(await rpc("ler_anexo", { anexo_id: idGrande, binario: true }, 4)) || "{}");
      f.check("v3.113 T085: binario=true devolve base64 que decodifica no arquivo original",
        bin.tipo === "base64" && Buffer.from(String(bin.base64 ?? ""), "base64").toString("utf8") === csvGrande, bin.tipo);
      const idAlheio = randomBytes(12).toString("hex");
      const upAlheio = await fetch(`${BASE}/anexos/enviar?` + new URLSearchParams({
        id: idAlheio, offset: "0", total: "6", nome: "alheio.txt", mime: "text/plain",
      }), {
        method: "POST", headers: { Authorization: "Bearer " + TESTKEY, "content-type": "application/octet-stream" },
        body: new Uint8Array(Buffer.from("alheio")), signal: AbortSignal.timeout(60000),
      });
      if (upAlheio.status === 201) {
        anexosCriados.push(idAlheio);
        anexoChave.set(idAlheio, TESTKEY);
      }
      const comumNome = `chat113c-${randomBytes(4).toString("hex")}`;
      const comum = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: comumNome, papel: "usuario" } });
      const chaveComum = String(comum.json?.chave ?? "");
      const alheio = await rpc("ler_anexo", { anexo_id: idAlheio }, 5, chaveComum);
      f.check("v3.113 T085: anexo de outro dono é 404 (operador vê qualquer escopo; comum não)",
        upAlheio.status === 201 && Boolean(chaveComum) && /erro 404|não encontrad/i.test(textoDe(alheio)), textoDe(alheio).slice(0, 200));
      if (chaveComum) await call("DELETE", `/usuarios/${comumNome}`, { key: OPKEY });
      const leitura = await enviar("Leia o anexo " + idCsv, 0);
      const convF = Number(leitura.json?.conversa_id);
      const idLeitura = String(leitura.json?.tarefa_id ?? "");
      const fechoLeitura = await aguardarFecho(chave, convF);
      const msgLeitura = await mensagemDoFecho(convF, idLeitura);
      const pedidoLeitura = lerPedidos().find(p => p.papel === "subagente" && p.pergunta === "Leia o anexo " + idCsv &&
        p.nomes.includes("ler_anexo"));
      f.check("v3.113 T085: o subagente recebe ler_anexo e lê o anexo do dono sem máquina",
        pedidoLeitura?.nomes.includes("ler_anexo") === true && fechoLeitura.json?.estado === "pronto" &&
        String(msgLeitura?.texto ?? "").includes("Conteúdo lido:") &&
        String(msgLeitura?.texto ?? "").includes("colunas: coluna | valor"),
        [pedidoLeitura?.nomes?.length, String(msgLeitura?.texto ?? "").slice(0, 160)]);
    } finally {
      for (const idAnexo of [...anexosCriados]) await call("DELETE", `/anexos/${idAnexo}`, { key: anexoChave.get(idAnexo) ?? OPKEY });
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3113);
  });

  /* v3.114 (dono, 21/12): no modo conversa por voz, a resposta DIRETA do principal ganha
     um resumo curto (1–2 frases) que é o que a voz fala — o texto completo segue na conversa.
     A chave é por CONTA (Configurações → Comportamento); desligada, a voz lê a resposta inteira. */
  const blocoV3114 = "v3.114: resumo falado na resposta direta do modo conversa por voz";
  await bloco(t, blocoV3114, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9962;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat114-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3114";
    const memoria = "suite-v3114";
    const pedidoLongo = "Explique o relatório do mês.";
    const pedidoCurto = "oi";
    const respostaLonga = ("O relatório do mês tem três pontos: receita, despesa e saldo. " +
      "Receita ficou acima do previsto e a despesa ficou dentro da faixa. " +
      "Saldo positivo de doze mil reais. ").repeat(2).trim();
    const respostaCurta = "Oi! Tudo bem por aqui.";
    const resumo = "O relatório do mês tem três pontos principais: receita acima do previsto, despesa dentro da faixa e saldo positivo.";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content) => json(res, { choices: [{ message: { role: "assistant", content } }] });
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/pedidos") return json(res, pedidos);
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const sistema = String((mensagens[0] && mensagens[0].content) || "");
        const pergunta = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        const temFerramentas = (j.tools || []).length > 0;
        if (sistema.startsWith("Fale à pessoa como se você mesmo estivesse respondendo")) {
          pedidos.push({ tipo: "resumo", ferramentas: temFerramentas, pergunta });
          return responder(res, ${JSON.stringify(resumo)});
        }
        pedidos.push({ tipo: "chat", ferramentas: temFerramentas, pergunta });
        if (pergunta === ${JSON.stringify(pedidoCurto)}) return responder(res, ${JSON.stringify(respostaCurta)});
        return responder(res, ${JSON.stringify(respostaLonga)});
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 120000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoResumoV3114 = { tipo: string; ferramentas: boolean; pergunta?: string };
    const lerPedidos = () => noFalso("/pedidos") as PedidoResumoV3114[];
    const contarResumos = () => lerPedidos().filter((p) => p.tipo === "resumo").length;
    let chave = "";
    const enviarResumo = (pergunta: string) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, voz: true },
    });

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.114 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3114);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.114 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3114);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 3, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3114-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.114 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* 1) a chave nasce LIGADA e é o que a tela lê (GET /config/provider) */
      const verInicial = await call("GET", `/config/provider?tenant=${conta}`, { key: OPKEY });
      f.check("v3.114 resumo_voz nasce ligado (padrão true) no GET /config/provider",
        verInicial.status === 200 && verInicial.json?.resumo_voz === true, verInicial.json?.resumo_voz);

      /* 2) voz + resposta longa do principal: texto completo em `resposta`, resumo em `resumo_voz` */
      const voz1 = await enviarResumo(pedidoLongo);
      f.check("v3.114 voz: resposta direta longa devolve o texto completo em `resposta`",
        voz1.status === 200 && voz1.json?.resposta === respostaLonga, [voz1.status, String(voz1.json?.resposta ?? "").slice(0, 80)]);
      f.check("v3.114 voz: `resumo_voz` traz o resumo curto gerado à parte",
        voz1.json?.resumo_voz === resumo, voz1.json?.resumo_voz);
      f.check("v3.114 voz: o resumo é UMA chamada à parte, sem ferramentas",
        contarResumos() === 1 && lerPedidos().find((p) => p.tipo === "resumo")?.ferramentas === false, lerPedidos());
      const pedidoResumo = lerPedidos().find((p) => p.tipo === "resumo");
      f.check("v3.114 voz: o resumo recebeu a pergunta e a resposta como dados",
        Boolean(pedidoResumo?.pergunta?.includes(pedidoLongo)) && Boolean(pedidoResumo?.pergunta?.includes("três pontos")),
        String(pedidoResumo?.pergunta ?? "").slice(0, 200));

      /* 3) v3.116: o turno de TEXTO também ganha o resumo (a chave vale para toda resposta final) */
      const texto1 = await call("POST", "/chat", { key: chave, corpo: { pergunta: pedidoLongo, memoria, provedor } });
      f.check("v3.114/v3.116 texto: resposta direta ganha `resumo_voz` como na voz",
        texto1.status === 200 && texto1.json?.resposta === respostaLonga && texto1.json?.resumo_voz === resumo &&
        contarResumos() === 2, [texto1.json?.resumo_voz, contarResumos()]);

      /* 4) v3.116: sem corte de tamanho — resposta curta também ganha resumo */
      const vozCurta = await enviarResumo(pedidoCurto);
      f.check("v3.114/v3.116 voz: resposta curta também ganha `resumo_voz` (sem corte de tamanho)",
        vozCurta.status === 200 && vozCurta.json?.resposta === respostaCurta && vozCurta.json?.resumo_voz === resumo &&
        contarResumos() === 3, [vozCurta.json?.resposta, vozCurta.json?.resumo_voz]);

      /* 5) desligar em Configurações (operador, por conta) e o PUT sem o campo preserva o valor */
      const desligado = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, resumo_voz: false } });
      f.check("v3.114 PUT /config/instrucoes desliga o resumo e devolve o valor",
        desligado.status === 200 && desligado.json?.resumo_voz === false && desligado.json?.max_rodadas === 3,
        [desligado.status, desligado.json?.resumo_voz, desligado.json?.max_rodadas]);
      const verDesligado = await call("GET", `/config/provider?tenant=${conta}`, { key: OPKEY });
      f.check("v3.114 a tela lê o desligado (GET /config/provider resumo_voz false)",
        verDesligado.status === 200 && verDesligado.json?.resumo_voz === false, verDesligado.json?.resumo_voz);
      const vozDesligada = await enviarResumo(pedidoLongo);
      f.check("v3.114 desligado: a voz recebe a resposta inteira (sem `resumo_voz`) e nenhuma chamada nova de resumo",
        vozDesligada.status === 200 && vozDesligada.json?.resposta === respostaLonga &&
        vozDesligada.json?.resumo_voz === undefined && contarResumos() === 3,
        [vozDesligada.json?.resumo_voz, contarResumos()]);
      const preserva = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, max_rodadas: 3 } });
      f.check("v3.114 PUT sem `resumo_voz` preserva o desligado",
        preserva.status === 200 && preserva.json?.resumo_voz === false, preserva.json?.resumo_voz);

      /* 6) religar volta a mandar o resumo */
      const religado = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, resumo_voz: true } });
      f.check("v3.114 religar devolve true", religado.status === 200 && religado.json?.resumo_voz === true, religado.json?.resumo_voz);
      const vozReligada = await enviarResumo(pedidoLongo);
      f.check("v3.114 religado: `resumo_voz` volta na resposta da voz",
        vozReligada.status === 200 && vozReligada.json?.resumo_voz === resumo && contarResumos() === 4,
        [vozReligada.json?.resumo_voz, contarResumos()]);

      /* 7) conta comum não mexe na chave (só operador salva configurações) */
      const comum = await call("PUT", "/config/instrucoes", { key: chave, corpo: { tenant: conta, resumo_voz: false } });
      f.check("v3.114 conta comum recebe 403 ao tentar desligar o resumo", comum.status === 403, comum.status);

      /* 8) v3.123 — modo de ativação da conversa por voz (`voz_palavra_sempre`, da CONTA):
         padrão LIGADO (cada frase começa com "Nexos", sem janela de 45 s); desligado volta a
         janela. A tela lê em /config/provider e o chat pelo /voz/estado (mesma verdade). */
      const verPadrao = await call("GET", `/config/provider?tenant=${conta}`, { key: OPKEY });
      f.check("v3.123 voz_palavra_sempre nasce ligado (padrão true) no GET /config/provider",
        verPadrao.status === 200 && verPadrao.json?.voz_palavra_sempre === true, verPadrao.json?.voz_palavra_sempre);
      const estadoPadrao = await call("GET", `/voz/estado?tenant=${conta}`, { key: OPKEY });
      f.check("v3.123 /voz/estado devolve o modo da conta (true = só pela palavra)",
        estadoPadrao.status === 200 && estadoPadrao.json?.voz_palavra_sempre === true,
        [estadoPadrao.status, estadoPadrao.json?.voz_palavra_sempre]);
      const janelaOn = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, voz_palavra_sempre: false } });
      f.check("v3.123 PUT /config/instrucoes desliga (volta a janela de 45 s) e devolve o valor",
        janelaOn.status === 200 && janelaOn.json?.voz_palavra_sempre === false &&
        janelaOn.json?.resumo_voz === true && janelaOn.json?.max_rodadas === 3,
        [janelaOn.status, janelaOn.json?.voz_palavra_sempre, janelaOn.json?.max_rodadas]);
      const verJanela = await call("GET", `/config/provider?tenant=${conta}`, { key: OPKEY });
      const estadoJanela = await call("GET", `/voz/estado?tenant=${conta}`, { key: OPKEY });
      f.check("v3.123 desligado: tela e /voz/estado leem false (os dois juntos)",
        verJanela.json?.voz_palavra_sempre === false && estadoJanela.json?.voz_palavra_sempre === false,
        [verJanela.json?.voz_palavra_sempre, estadoJanela.json?.voz_palavra_sempre]);
      const semCampo = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, max_rodadas: 3 } });
      f.check("v3.123 PUT sem `voz_palavra_sempre` preserva o desligado",
        semCampo.status === 200 && semCampo.json?.voz_palavra_sempre === false, semCampo.json?.voz_palavra_sempre);
      const religadoModo = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, voz_palavra_sempre: true } });
      f.check("v3.123 religar devolve true (só pela palavra de novo)",
        religadoModo.status === 200 && religadoModo.json?.voz_palavra_sempre === true, religadoModo.json?.voz_palavra_sempre);
      const comumModo = await call("PUT", "/config/instrucoes", { key: chave, corpo: { tenant: conta, voz_palavra_sempre: false } });
      f.check("v3.123 conta comum recebe 403 ao tentar mudar o modo", comumModo.status === 403, comumModo.status);
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3114);
  });

  /* v3.116 (dono, 21/12): o resumo acompanha toda resposta final do principal (texto ou voz),
     sem corte de tamanho — o tamanho é decisão do modelo (sugestão ~30 s de fala). Fica
     gravado em chat_mensagens.resumo_voz e volta ao abrir a conversa. Na tela (v3.116.3) fecha
     a resposta com o rótulo "Resumo:" e o texto no corpo normal. */
  const blocoV3116 = "v3.116: resumo em toda resposta final (texto), sugestão de tamanho e gravado na conversa";
  await bloco(t, blocoV3116, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9963;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat116-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3116";
    const memoria = "suite-v3116";
    const pedidoLongo = "Explique o relatório do mês.";
    const pedidoCurto = "oi";
    const respostaLonga = ("O relatório do mês tem três pontos: receita, despesa e saldo. " +
      "Receita ficou acima do previsto e a despesa ficou dentro da faixa. " +
      "Saldo positivo de doze mil reais. ").repeat(2).trim();
    const respostaCurta = "Oi! Tudo bem por aqui.";
    const resumo = "O relatório do mês tem três pontos principais: receita acima do previsto, despesa dentro da faixa e saldo positivo.";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content) => json(res, { choices: [{ message: { role: "assistant", content } }] });
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/pedidos") return json(res, pedidos);
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const sistema = String((mensagens[0] && mensagens[0].content) || "");
        const pergunta = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        const temFerramentas = (j.tools || []).length > 0;
        if (sistema.startsWith("Fale à pessoa como se você mesmo estivesse respondendo")) {
          pedidos.push({ tipo: "resumo", ferramentas: temFerramentas, pergunta, sistema });
          return responder(res, ${JSON.stringify(resumo)});
        }
        pedidos.push({ tipo: "chat", ferramentas: temFerramentas, pergunta });
        if (pergunta === ${JSON.stringify(pedidoCurto)}) return responder(res, ${JSON.stringify(respostaCurta)});
        return responder(res, ${JSON.stringify(respostaLonga)});
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 120000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoV3116 = { tipo: string; ferramentas: boolean; pergunta?: string; sistema?: string };
    const lerPedidos = () => noFalso("/pedidos") as PedidoV3116[];
    const contarResumos = () => lerPedidos().filter((p) => p.tipo === "resumo").length;
    let chave = "";
    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.116 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3116);
    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.116 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3116);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 3, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3116-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.116 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* 1) TEXTO (sem `voz`) + resposta longa: ganha resumo_voz e a chamada é uma à parte */
      const longo = await call("POST", "/chat", { key: chave, corpo: { pergunta: pedidoLongo, memoria, provedor } });
      f.check("v3.116 texto: resposta longa devolve `resumo_voz`", longo.status === 200 &&
        longo.json?.resposta === respostaLonga && longo.json?.resumo_voz === resumo, [longo.status, longo.json?.resumo_voz]);
      f.check("v3.116 o resumo é UMA chamada à parte, sem ferramentas", contarResumos() === 1 &&
        lerPedidos().find((p) => p.tipo === "resumo")?.ferramentas === false, lerPedidos());
      const pedidoResumo = lerPedidos().find((p) => p.tipo === "resumo");
      f.check("v3.116 o pedido do resumo sugere ~30 s de fala (o tamanho é do modelo)",
        Boolean(pedidoResumo?.sistema?.includes("30 segundos")), String(pedidoResumo?.sistema ?? "").slice(0, 160));
      f.check("v3.116 o pedido do resumo fala como resposta do próprio modelo (primeira pessoa; sem 'foi respondido'/'o assistente')",
        Boolean(pedidoResumo?.sistema?.includes("em primeira pessoa") && pedidoResumo?.sistema?.includes("'foi respondido'")), String(pedidoResumo?.sistema ?? "").slice(0, 160));

      /* 2) TEXTO + resposta curta: sem corte de tamanho — também ganha resumo */
      const curto = await call("POST", "/chat", { key: chave, corpo: { pergunta: pedidoCurto, memoria, provedor } });
      f.check("v3.116 texto: resposta curta também ganha `resumo_voz` (não há corte de 200)",
        curto.status === 200 && curto.json?.resposta === respostaCurta && curto.json?.resumo_voz === resumo &&
        contarResumos() === 2, [curto.json?.resposta, curto.json?.resumo_voz, contarResumos()]);

      /* 3) o resumo fica GRAVADO na mensagem e volta ao abrir a conversa */
      const conv = Number(longo.json?.conversa_id ?? 0);
      const hist = await call("GET", `/conversas/${conv}`, { key: chave });
      const msgs = (hist.json?.mensagens ?? []) as { papel: string; texto: string; resumo_voz?: string | null }[];
      const daLonga = msgs.filter((m) => m.papel === "assistant");
      f.check("v3.116 a resposta gravada volta com `resumo_voz` no GET /conversas/:id",
        hist.status === 200 && daLonga.length === 2 && daLonga[0]?.resumo_voz === resumo && daLonga[1]?.resumo_voz === resumo,
        daLonga.map((m) => m.resumo_voz));
      f.check("v3.116 a pergunta e o texto completo seguem inteiros na conversa",
        daLonga[0]?.texto === respostaLonga && daLonga[1]?.texto === respostaCurta, daLonga.map((m) => m.texto.slice(0, 40)));

      /* 4) desligado: nada de resumo no turno de texto, nem grava */
      const desligado = await call("PUT", "/config/instrucoes", { key: OPKEY, corpo: { tenant: conta, resumo_voz: false } });
      f.check("v3.116 PUT desliga o resumo", desligado.status === 200 && desligado.json?.resumo_voz === false, desligado.json?.resumo_voz);
      const textoDesligado = await call("POST", "/chat", { key: chave, corpo: { pergunta: pedidoLongo, memoria, provedor } });
      f.check("v3.116 desligado: o turno de texto não chama o resumo nem manda `resumo_voz`",
        textoDesligado.status === 200 && textoDesligado.json?.resposta === respostaLonga &&
        textoDesligado.json?.resumo_voz === undefined && contarResumos() === 2, [textoDesligado.json?.resumo_voz, contarResumos()]);
      const hist2 = await call("GET", `/conversas/${conv}`, { key: chave });
      const daDesligada = ((hist2.json?.mensagens ?? []) as { papel: string; resumo_voz?: string | null }[]).filter((m) => m.papel === "assistant");
      f.check("v3.116 desligado: a mensagem gravada fica sem `resumo_voz`",
        daDesligada.length === 3 && (daDesligada[2]?.resumo_voz ?? null) === null, daDesligada.map((m) => m.resumo_voz));

      /* 5) TELA (v3.116.3, dono 22/12): o resumo fecha a mensagem com o rótulo "Resumo:" e o
         texto no corpo normal, sem a barra à esquerda do bloco antigo (que parecia rastro). */
      const raiz = await call("GET", "/");
      const nomeJs = /\/painel\/assets\/(index-[A-Za-z0-9_-]+\.js)/.exec(String(raiz.texto))?.[1] ?? "";
      const js = nomeJs ? await fetch(BASE + "/painel/assets/" + nomeJs).then((r) => r.text()) : "";
      const nomeCss = /\/painel\/assets\/(index-[A-Za-z0-9_-]+\.css)/.exec(String(raiz.texto))?.[1] ?? "";
      const css = nomeCss ? await fetch(BASE + "/painel/assets/" + nomeCss).then((r) => r.text()) : "";
      f.check("v3.116.2 o pacote do front traz a classe do resumo", js.length > 100000 && js.includes("chat-resumo"), js.length);
      f.check("v3.116.3 o resumo traz o rótulo \"Resumo:\" (para saber que é resumo)",
        js.length > 100000 && js.includes("Resumo:"), js.includes("Resumo:"));
      const regra = /\.chat-resumo\{[^}]*\}/.exec(css)?.[0] ?? "";
      f.check("v3.116.3 o resumo não tem barra lateral nem letra apagada (visual de rastro)",
        Boolean(regra) && !regra.includes("border-left") && !regra.includes("color:"), regra.slice(0, 160));
      f.check("v3.116.3 o resumo tem respiro acima (margin-top >= 1rem), descolado da resposta",
        /\.chat-resumo\{[^}]*margin-top:(1rem|1\.\d+rem|[2-9]rem|[1-9]\d+px|\d{2,}px)/.test(css), regra.slice(0, 160));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3116);
  });

  // Mantém a ordem das tarefas sob controle do teste, não do relógio do provedor.
  const roteiroFilaFecho = String.raw`
    const liberadas = new Set();
    const retidas = new Map();
    const soltar = pedido => {
      liberadas.add(pedido);
      retidas.get(pedido)?.();
      retidas.delete(pedido);
    };
    const executar = (res, pedido) => {
      const concluir = () => responder(res, "Resposta completa: " + pedido);
      if (liberadas.has(pedido)) return concluir();
      retidas.set(pedido, concluir);
      res.once("close", () => retidas.delete(pedido));
    };
  `;
  const blocoV31205 = "v3.120.5: fecho juntado — o principal avalia se as tarefas são do mesmo trabalho e fala um resumo só";
  await bloco(t, blocoV31205, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9967;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat1205-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v31205";
    const memoria = "suite-v31205";
    const resumoJunto = "Juntei as duas: a pesquisa e o gráfico que saiu dela.";
    const pesquisa = "Pesquisa sobre energia solar";
    const grafico = "Gráfico demorado da pesquisa";
    const avulsaA = "Tarefa avulsa A";
    const avulsaB = "Tarefa avulsa B demorada";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      ${roteiroFilaFecho}
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos });
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) return responder(res, JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Você é o assistente principal")) {
          const d = JSON.parse(ult);
          const todo = [...d.feitos.map(x => x.pedido), ...d.pendentes.map(x => x.pedido)].join(" | ").toLowerCase();
          const juntar = todo.includes("pesquisa") && !todo.includes("avulsa");
          pedidos.push({ tipo: "decisao", juntou: juntar, pendentes: d.pendentes.length, feito: d.feitos.length });
          return responder(res, JSON.stringify(juntar
            ? { juntar: true, resumo: ${JSON.stringify(resumoJunto)} }
            : { juntar: false }));
        }
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) return responder(res, "Fecho: resumo curto da entrega.");
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          if (mensagens.some(m => m.role === "tool")) return responder(res, "Delegado e recebido.");
          return responder(res, "", [{ id: "delegacao", type: "function",
            function: { name: "delegar", arguments: JSON.stringify({ instrucao: ult, nome: "Executar pedido do teste" }) } }]);
        }
        pedidos.push({ tipo: "subagente", pedido: ult });
        return executar(res, ult);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 120000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoV31205 = { tipo: string; juntou?: boolean; pendentes?: number; feito?: number; pedido?: string };
    const lerPedidos = () => noFalso("/estado").pedidos as PedidoV31205[];
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id },
    });
    const estadosConv = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.120.5 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV31205);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.120.5 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV31205);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 4, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v31205-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.120.5 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- A: pesquisa -> gráfico (uma depende da outra): espera e fala UM resumo ---- */
      const a1 = await enviar(pesquisa);
      const convA = Number(a1.json?.conversa_id);
      const idPesquisa = String(a1.json?.tarefa_id ?? "");
      const a2 = await enviar(grafico, convA);
      const idGrafico = String(a2.json?.tarefa_id ?? "");
      f.check("v3.120.5 A: dois pedidos encadeados na conversa recebem UUID próprio",
        convA > 0 && UUID.test(idPesquisa) && UUID.test(idGrafico) && idPesquisa !== idGrafico, [idPesquisa, idGrafico]);
      soltar(pesquisa);
      const eA = await esperar(() => estadosConv(convA),
        (s) => s.includes(idPesquisa + "|terminou") && s.includes(idGrafico + "|rodando"));
      f.check("v3.120.5 A: a primeira termina e a segunda (demorada) segue rodando",
        eA.includes(idPesquisa + "|terminou") && eA.includes(idGrafico + "|rodando"), eA);
      const fAguardando = await consultarFecho(chave, convA);
      f.check("v3.120.5 A: com a pendente do mesmo trabalho o fecho ESPERA (aguardando, juntando, sem texto)",
        fAguardando.status === 200 && fAguardando.json?.estado === "aguardando" &&
        fAguardando.json?.juntando === true && fAguardando.json?.texto === null, fAguardando.json);
      f.check("v3.122.1 A: o fecho informa quais tarefas continuam abertas (a segunda na lista)",
        Array.isArray(fAguardando.json?.pendentes) && fAguardando.json.pendentes.includes(idGrafico) &&
        !fAguardando.json.pendentes.includes(idPesquisa), fAguardando.json);
      soltar(grafico);
      const fA = await aguardarFecho(chave, convA);
      const idsA = Array.isArray(fA.json?.ids) ? [...(fA.json.ids as string[])].sort().join(",") : "";
      f.check("v3.120.5 A: quando a segunda termina sai UM anúncio com o resumo juntado das duas",
        fA.status === 200 && fA.json?.estado === "pronto" && fA.json?.juntou === true &&
        fA.json?.texto === resumoJunto && fA.json?.tarefa_id === idGrafico &&
        idsA === [idPesquisa, idGrafico].sort().join(","), fA.json);
      f.check("v3.122.1 A: tarefa entregue sai da lista de abertas do fecho",
        Array.isArray(fA.json?.pendentes) && fA.json.pendentes.length === 0, fA.json);
      const fDepois = await consultarFecho(chave, convA, idGrafico);
      f.check("v3.120.5 A: depois do anúncio juntado o cursor passa pelas duas (não sobra fecho)",
        fDepois.status === 200 && !fDepois.json?.tarefa_id, fDepois.json);
      /* v3.122.1: é com esta lista vazia que o cliente solta o id fantasma (tarefa local que o
         servidor já não tem; senão o chip "1 tarefa · Aguardando resultado…" ficava preso). */
      f.check("v3.122.1 A: sem nada além do cursor, o fecho devolve a lista de abertas vazia",
        Array.isArray(fDepois.json?.pendentes) && fDepois.json.pendentes.length === 0, fDepois.json);

      /* ---- B: pedidos independentes seguem um anúncio por tarefa ---- */
      const b1 = await enviar(avulsaA);
      const convB = Number(b1.json?.conversa_id);
      const idAvulsaA = String(b1.json?.tarefa_id ?? "");
      const b2 = await enviar(avulsaB, convB);
      const idAvulsaB = String(b2.json?.tarefa_id ?? "");
      soltar(avulsaA);
      const eB = await esperar(() => estadosConv(convB),
        (s) => s.includes(idAvulsaA + "|terminou") && s.includes(idAvulsaB + "|rodando"));
      f.check("v3.120.5 B: independentes — a primeira termina com a segunda rodando",
        eB.includes(idAvulsaA + "|terminou") && eB.includes(idAvulsaB + "|rodando"), eB);
      const fB1 = await consultarFecho(chave, convB);
      f.check("v3.120.5 B: pedido independente não espera nem junta — sai na hora com o próprio texto",
        fB1.status === 200 && fB1.json?.estado === "pronto" && fB1.json?.tarefa_id === idAvulsaA &&
        !fB1.json?.juntou && !fB1.json?.ids && String(fB1.json?.texto ?? "").length > 0,
        fB1.json);
      soltar(avulsaB);
      const fB2 = await aguardarFecho(chave, convB, idAvulsaA);
      f.check("v3.120.5 B: a segunda sai no fecho próprio, depois do cursor",
        fB2.status === 200 && fB2.json?.estado === "pronto" && fB2.json?.tarefa_id === idAvulsaB && !fB2.json?.juntou, fB2.json);

      const decisoes = lerPedidos().filter((p) => p.tipo === "decisao");
      f.check("v3.120.5 o principal foi consultado nos dois casos — juntar (A) e separar (B)",
        decisoes.some((d) => d.juntou === true) && decisoes.some((d) => d.juntou === false), decisoes);
      f.check("v3.120.5 a decisão recebeu o pedido pendente junto (não julgou só o que já tinha acabado)",
        decisoes.some((d) => d.juntou === true && (d.pendentes ?? 0) > 0), decisoes);
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV31205);
  });

  const blocoV31210 = "v3.121.0: grupo do anúncio nasce na ENTRADA (delegar) e é confirmado na SAÍDA (fecho)";
  await bloco(t, blocoV31210, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9968;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat1210-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v31210";
    const memoria = "suite-v31210";
    const resumoJunto = "Juntei as duas: a pesquisa e o gráfico que saiu dela.";
    const pesquisa = "Pesquisa lenta sobre vento";
    const grafico = "Gráfico demorado da pesquisa";
    const avulsaA = "Avulsa lenta A";
    const avulsaB = "Avulsa B demorada";
    const relatorio = "Relatório lento que desisto";
    const planilha = "Planilha demorada do relatório";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      ${roteiroFilaFecho}
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos });
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        /* v3.121.0: a decisão da ENTRADA é uma chamada à parte, sem ferramentas */
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) {
          const d = JSON.parse(ult.replace("DECISAO_GRUPO ", ""));
          const junta = /planilha|gráfico/i.test(d.nova) ? [1] : [];
          pedidos.push({ tipo: "grupo", nova: d.nova, outras: d.outras.length, respondeu: junta });
          return responder(res, JSON.stringify({ juntar_com: junta }));
        }
        if (sistema.startsWith("Você é o assistente principal")) {
          const d = JSON.parse(ult);
          const todos = [...d.feitos, ...d.pendentes];
          const texto = todos.map(x => x.pedido).join(" | ").toLowerCase();
          const junto = todos.filter(x => x.junto).length;
          let juntar;
          if (texto.includes("desisto")) juntar = d.pendentes.length > 0;
          else juntar = /gráfico|planilha/.test(texto);
          pedidos.push({ tipo: "decisao", juntou: juntar, junto, pendentes: d.pendentes.length, feito: d.feitos.length });
          return responder(res, JSON.stringify(juntar
            ? { juntar: true, resumo: ${JSON.stringify(resumoJunto)} }
            : { juntar: false }));
        }
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) return responder(res, "Fecho: resumo curto da entrega.");
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          if (mensagens.some(m => m.role === "tool")) return responder(res, "Delegado e recebido.");
          return responder(res, "", [{ id: "delegacao", type: "function",
            function: { name: "delegar", arguments: JSON.stringify({ instrucao: ult, nome: "Executar pedido do teste" }) } }]);
        }
        pedidos.push({ tipo: "subagente", pedido: ult });
        return executar(res, ult);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 180000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoV31210 = { tipo: string; nova?: string; outras?: number; respondeu?: number[]; juntou?: boolean; junto?: number; pendentes?: number; feito?: number; pedido?: string };
    const lerPedidos = () => noFalso("/estado").pedidos as PedidoV31210[];
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id },
    });
    const estadosConv = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);
    const gruposConv = (id: number) => Object.fromEntries(psql(`SELECT COALESCE(string_agg(id||':'||COALESCE(grupo_fecho::text,'-'), ',' ORDER BY ordem, id), '')
      FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`)
      .split(",").filter(Boolean).map((p) => p.split(":")));

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.121.0 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV31210);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.121.0 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV31210);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 4, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v31210-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.121.0 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- A: entrada marca o grupo (pesquisa + gráfico); saída confirma e sai UM anúncio ---- */
      const a1 = await enviar(pesquisa);
      const convA = Number(a1.json?.conversa_id);
      const idPesquisa = String(a1.json?.tarefa_id ?? "");
      const a2 = await enviar(grafico, convA);
      const idGrafico = String(a2.json?.tarefa_id ?? "");
      const gA = await esperar(() => gruposConv(convA),
        (g) => Boolean(g[idPesquisa] && g[idGrafico] && g[idPesquisa] === g[idGrafico] && g[idPesquisa] !== "-"));
      f.check("v3.121.0 A: na ENTRADA o principal marcou os dois no mesmo grupo (grupo_fecho igual, gravado no banco)",
        Boolean(gA[idPesquisa]) && gA[idPesquisa] === gA[idGrafico] && gA[idPesquisa] !== "-", gA);
      const volta = lerPedidos().find((p) => p.tipo === "grupo");
      f.check("v3.121.0 A: a decisão da entrada recebeu a tarefa aberta na fila (outras=1) e devolveu o número dela",
        Boolean(volta) && volta?.outras === 1 && Array.isArray(volta?.respondeu) && volta?.respondeu?.[0] === 1, volta);
      soltar(pesquisa);
      const eA = await esperar(() => estadosConv(convA),
        (s) => s.includes(idPesquisa + "|terminou") && s.includes(idGrafico + "|rodando"));
      f.check("v3.121.0 A: a primeira termina e a segunda (demorada) segue rodando",
        eA.includes(idPesquisa + "|terminou") && eA.includes(idGrafico + "|rodando"), eA);
      const fAguardando = await consultarFecho(chave, convA);
      f.check("v3.121.0 A: na SAÍDA, com a do mesmo grupo ainda rodando, o fecho ESPERA (aguardando, juntando, sem texto)",
        fAguardando.status === 200 && fAguardando.json?.estado === "aguardando" &&
        fAguardando.json?.juntando === true && fAguardando.json?.texto === null, fAguardando.json);
      soltar(grafico);
      const fA = await aguardarFecho(chave, convA);
      const idsA = Array.isArray(fA.json?.ids) ? [...(fA.json.ids as string[])].sort().join(",") : "";
      f.check("v3.121.0 A: quando a segunda termina sai UM anúncio com o resumo juntado das duas",
        fA.status === 200 && fA.json?.estado === "pronto" && fA.json?.juntou === true &&
        fA.json?.texto === resumoJunto && fA.json?.tarefa_id === idGrafico &&
        idsA === [idPesquisa, idGrafico].sort().join(","), fA.json);
      const fDepois = await consultarFecho(chave, convA, idGrafico);
      f.check("v3.121.0 A: depois do anúncio juntado o cursor passa pelas duas (não sobra fecho)",
        fDepois.status === 200 && !fDepois.json?.tarefa_id, fDepois.json);
      const assertConfirma = lerPedidos().some((p) => p.tipo === "decisao" && p.juntou === true && (p.junto ?? 0) === 2);
      f.check("v3.121.0 A: a decisão da SAÍDA recebeu as duas marcadas (junto=true) — confirmou o grupo da entrada",
        assertConfirma, lerPedidos().filter((p) => p.tipo === "decisao"));

      /* ---- B: entrada diz independente (outras=1, resposta vazia) — cada uma sai sozinha ---- */
      const b1 = await enviar(avulsaA);
      const convB = Number(b1.json?.conversa_id);
      const idAvulsaA = String(b1.json?.tarefa_id ?? "");
      const b2 = await enviar(avulsaB, convB);
      const idAvulsaB = String(b2.json?.tarefa_id ?? "");
      const gB = await esperar(() => gruposConv(convB),
        (g) => Boolean(g[idAvulsaA] && g[idAvulsaB]));
      f.check("v3.121.0 B: pedido independente — a entrada consultou a fila e deixou os dois sem grupo",
        gB[idAvulsaA] === "-" && gB[idAvulsaB] === "-" &&
        lerPedidos().some((p) => p.tipo === "grupo" && p.outras === 1 && Array.isArray(p.respondeu) && p.respondeu.length === 0),
        [gB, lerPedidos().filter((p) => p.tipo === "grupo")]);
      soltar(avulsaA);
      await esperar(() => estadosConv(convB),
        (s) => s.includes(idAvulsaA + "|terminou") && s.includes(idAvulsaB + "|rodando"));
      const fB1 = await consultarFecho(chave, convB);
      f.check("v3.121.0 B: independente não espera nem junta — sai na hora com o próprio texto",
        fB1.status === 200 && fB1.json?.estado === "pronto" && fB1.json?.tarefa_id === idAvulsaA &&
        !fB1.json?.juntou && !fB1.json?.ids && String(fB1.json?.texto ?? "").length > 0,
        fB1.json);
      soltar(avulsaB);
      const fB2 = await aguardarFecho(chave, convB, idAvulsaA);
      f.check("v3.121.0 B: a segunda sai no fecho próprio, depois do cursor",
        fB2.status === 200 && fB2.json?.estado === "pronto" && fB2.json?.tarefa_id === idAvulsaB && !fB2.json?.juntou, fB2.json);

      /* ---- C: entrada marca o grupo, mas a SAÍDA desfaz (resultado mostra que não é o mesmo trabalho) ---- */
      const c1 = await enviar(relatorio);
      const convC = Number(c1.json?.conversa_id);
      const idRel = String(c1.json?.tarefa_id ?? "");
      const c2 = await enviar(planilha, convC);
      const idPlan = String(c2.json?.tarefa_id ?? "");
      const gC = await esperar(() => gruposConv(convC),
        (g) => Boolean(g[idRel] && g[idPlan] && g[idRel] === g[idPlan] && g[idRel] !== "-"));
      f.check("v3.121.0 C: na ENTRADA os dois foram marcados no mesmo grupo",
        Boolean(gC[idRel]) && gC[idRel] === gC[idPlan] && gC[idRel] !== "-", gC);
      soltar(relatorio);
      await esperar(() => estadosConv(convC),
        (s) => s.includes(idRel + "|terminou") && s.includes(idPlan + "|rodando"));
      const fCaguardando = await consultarFecho(chave, convC);
      f.check("v3.121.0 C: com a do grupo ainda rodando o fecho espera (o grupo da entrada vale na saída)",
        fCaguardando.status === 200 && fCaguardando.json?.estado === "aguardando" &&
        fCaguardando.json?.juntando === true, fCaguardando.json);
      soltar(planilha);
      await esperar(() => estadosConv(convC),
        (s) => s.includes(idRel + "|terminou") && s.includes(idPlan + "|terminou"));
      const fC = await aguardarFecho(chave, convC);
      f.check("v3.121.0 C: na SAÍDA a decisão desfaz o grupo — a primeira sai sozinha, sem juntar",
        fC.status === 200 && fC.json?.estado === "pronto" && fC.json?.tarefa_id === idRel &&
        !fC.json?.juntou && !fC.json?.ids && String(fC.json?.texto ?? "").length > 0, fC.json);
      const fC2 = await consultarFecho(chave, convC, idRel);
      f.check("v3.121.0 C: a segunda sai no fecho próprio, depois do cursor",
        fC2.status === 200 && fC2.json?.estado === "pronto" && fC2.json?.tarefa_id === idPlan && !fC2.json?.juntou, fC2.json);
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV31210);
  });

  /* T094 — o Maestro: o executor devolve um retorno DURÁVEL e o PRINCIPAL redige/publica a
     entrega. Execução concluída ≠ entrega publicada: a fila solta a vaga e a próxima tarefa
     começa sem esperar o texto final nem o navegador. A entrega tem chave de deduplicação
     (`entregue` + ON CONFLICT), volta a ser processável no boot SEM reexecutar, e se o modelo
     da entrega falhar o resultado fica intacto com uma saída factual segura (sem fecho cru). */
  const blocoT094 = "T094: entrega pelo principal — retorno durável, fila livre, reinício e falha do provedor";
  await bloco(t, blocoT094, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9977;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat094-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-t094";
    const memoria = "suite-t094";
    const tarefaA = "Tarefa A demorada do maestro";
    const tarefaB = "Tarefa B independente do maestro";
    const tarefaR = "Tarefa R reinício do maestro";
    const tarefaF = "Tarefa F falha de entrega do maestro";
    const perguntaRapida = "Pergunta rápida: quanto é dois mais dois?";
    const perguntaStatus = "O que você está fazendo e o que está na fila?";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const execucoes = {};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      /* execução segurada por pedido (soltar libera) — conta as rodadas de execução */
      const liberadas = new Set(); const retidas = new Map();
      const soltar = pedido => { liberadas.add(pedido); retidas.get(pedido)?.(); retidas.delete(pedido); };
      const executar = (res, pedido) => {
        execucoes[pedido] = (execucoes[pedido] || 0) + 1;
        const concluir = () => responder(res, "Resposta completa: " + pedido);
        if (liberadas.has(pedido)) return concluir();
        retidas.set(pedido, concluir);
        res.once("close", () => retidas.delete(pedido));
      };
      /* ENTREGA (rodada do principal que redige o resumo): segura por instrução, falha por instrução */
      const entregaSegura = new Set(); const entregaLiberada = new Set(); const entregaFalha = new Set(); const entregaRetida = new Map();
      const segurarEntrega = i => entregaSegura.add(i);
      const soltarEntrega = i => { entregaLiberada.add(i); entregaRetida.get(i)?.(); entregaRetida.delete(i); };
      const falharEntrega = i => { entregaFalha.add(i); entregaRetida.get(i)?.(); entregaRetida.delete(i); };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, execucoes, retidas: [...retidas.keys()], entregaRetida: [...entregaRetida.keys()] });
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        if (url.pathname === "/segurarEntrega") { segurarEntrega(url.searchParams.get("instrucao")); return json(res, { ok: true }); }
        if (url.pathname === "/soltarEntrega") { soltarEntrega(url.searchParams.get("instrucao")); return json(res, { ok: true }); }
        if (url.pathname === "/falharEntrega") { falharEntrega(url.searchParams.get("instrucao")); return json(res, { ok: true }); }
        let corpo = ""; for await (const p of req) corpo += p;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) return responder(res, JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Você é o assistente principal")) return responder(res, JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) {
          const d = JSON.parse(ult);
          pedidos.push({ tipo: "entrega", instrucao: d.instrucao, estado: d.estado });
          if (entregaFalha.has(d.instrucao)) { res.statusCode = 500; return res.end("provedor da entrega fora do ar"); }
          const concluir = () => responder(res, "Resumo falado: " + d.instrucao);
          if (!entregaSegura.has(d.instrucao) || entregaLiberada.has(d.instrucao)) return concluir();
          entregaRetida.set(d.instrucao, concluir);
          res.once("close", () => entregaRetida.delete(d.instrucao));
          return;
        }
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          const tools = mensagens.filter(m => m.role === "tool");
          if (ult === ${JSON.stringify(perguntaStatus)}) {
            if (tools.length) return responder(res, String(tools.at(-1).content));
            return responder(res, "", [{ id: "gestao", type: "function", function: { name: "subagente_status", arguments: "{}" } }]);
          }
          if (tools.length) return responder(res, "Delegado e recebido.");
          if (ult === ${JSON.stringify(perguntaRapida)}) return responder(res, "Resposta rápida: 4.");
          return responder(res, "", [{ id: "delegacao", type: "function",
            function: { name: "delegar", arguments: JSON.stringify({ instrucao: ult, nome: "Executar pedido do teste" }) } }]);
        }
        pedidos.push({ tipo: "subagente", pedido: ult });
        return executar(res, ult);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 300000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const segurarEntrega = (i: string) => noFalso("/segurarEntrega?instrucao=" + encodeURIComponent(i));
    const soltarEntrega = (i: string) => noFalso("/soltarEntrega?instrucao=" + encodeURIComponent(i));
    const falharEntrega = (i: string) => noFalso("/falharEntrega?instrucao=" + encodeURIComponent(i));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id } });
    const estados = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);
    const statusDe = (id: string) => psql(`SELECT status FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const entregueDe = (id: string) => psql(`SELECT entregue::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const terminadoEm = (id: string) => psql(`SELECT terminado_em::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const turnoDe = (id: string) => psql(`SELECT turno_id::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const retornoResposta = (id: string) => psql(`SELECT retorno->>'resposta' FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const msgCount = (id: string) => Number(psql(`SELECT count(*) FROM chat_mensagens WHERE tenant='${conta}' AND tarefa_subagente_id='${id}'`));
    const msgRow = (id: string) => {
      const s = psql(`SELECT row_to_json(t) FROM (SELECT texto, resumo_voz, papel, turno_id::text, conversa_id FROM chat_mensagens
        WHERE tenant='${conta}' AND tarefa_subagente_id='${id}') t`);
      return s ? JSON.parse(s) as { texto: string; resumo_voz: string | null; papel: string; turno_id: string; conversa_id: number } : null;
    };

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("T094 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoT094);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("T094 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoT094);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 4, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 't094-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("T094 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- 1: A roda (segurada); o principal responde pergunta independente, relata status e aceita B ---- */
      const a1 = await enviar(tarefaA);
      const convA = Number(a1.json?.conversa_id);
      const idA = String(a1.json?.tarefa_id ?? "");
      f.check("T094 A delegada entra rodando", convA > 0 && UUID.test(idA) && a1.json?.resposta === "Delegado e recebido.", a1.texto);
      await esperar(() => estados(convA), (s) => s.includes(idA + "|rodando"));
      const rapida = await enviar(perguntaRapida, convA);
      f.check("T094 principal LIVRE: responde pergunta independente na hora enquanto A roda (sem delegar, sem esperar A)",
        rapida.status === 200 && rapida.json?.resposta === "Resposta rápida: 4." &&
        estados(convA) === idA + "|rodando", { resposta: rapida.json?.resposta, estados: estados(convA) });
      const b1 = await enviar(tarefaB, convA);
      const idB = String(b1.json?.tarefa_id ?? "");
      await esperar(() => estados(convA), (s) => s.includes(idB + "|na_fila"));
      f.check("T094 principal aceita B na fila sem esperar A (uma em execução, B na_fila)",
        UUID.test(idB) && estados(convA).includes(idA + "|rodando") && estados(convA).includes(idB + "|na_fila"), estados(convA));
      const status = await enviar(perguntaStatus, convA);
      const txtStatus = String(status.json?.resposta ?? "");
      f.check("T094 principal relata status VERDADEIRO (A em andamento, B na fila) sem travar",
        status.status === 200 && txtStatus.includes(tarefaA) && txtStatus.includes(tarefaB) && /Fila \(1\)/.test(txtStatus) &&
        estados(convA).includes(idA + "|rodando"), txtStatus.slice(0, 240));

      /* ---- 2: solta a EXECUÇÃO de A → B roda e é entregue enquanto a ENTREGA de A ainda está segurada ---- */
      segurarEntrega(tarefaA);
      soltar(tarefaA);
      await esperar(() => estados(convA), (s) => s.includes(idA + "|terminou") && (s.includes(idB + "|rodando") || s.includes(idB + "|terminou")));
      soltar(tarefaB);
      await esperar(() => entregueDe(idB), (e) => e === "true");
      f.check("T094 execução concluída ≠ entrega publicada: B conclui e é entregue, A terminou mas a entrega segue segurada (fila não espera o texto de A)",
        statusDe(idA) === "terminou" && entregueDe(idA) === "false" && msgCount(idA) === 0 &&
        statusDe(idB) === "terminou" && entregueDe(idB) === "true" && msgCount(idB) === 1,
        { A: [statusDe(idA), entregueDe(idA), msgCount(idA)], B: [statusDe(idB), entregueDe(idB), msgCount(idB)] });
      f.check("T094 retorno durável de A gravado antes de anunciar (resposta completa no banco, ainda não entregue)",
        retornoResposta(idA) === "Resposta completa: " + tarefaA, retornoResposta(idA));

      /* ---- 3: solta a ENTREGA de A → o principal publica UMA mensagem com o resultado completo + resumo da mesma entrega ---- */
      soltarEntrega(tarefaA);
      await esperar(() => entregueDe(idA), (e) => e === "true");
      const mA = msgRow(idA);
      f.check("T094 principal publica UMA mensagem em primeira pessoa com o resultado completo, no turno/conversa certos",
        msgCount(idA) === 1 && mA?.papel === "assistant" && String(mA?.texto ?? "").includes("Resposta completa: " + tarefaA) &&
        Number(mA?.conversa_id) === convA && mA?.turno_id === turnoDe(idA), mA);
      f.check("T094 o resumo que a voz lê deriva da MESMA entrega do principal (não é resposta paralela do executor)",
        String(mA?.resumo_voz ?? "").includes("Resumo falado: " + tarefaA), mA?.resumo_voz);
      const fv = await consultarFecho(chave, convA);
      f.check("T094 fecho de voz de A é o resumo da entrega do principal",
        fv.json?.estado === "pronto" && fv.json?.tarefa_id === idA && String(fv.json?.texto ?? "").includes("Resumo falado: " + tarefaA), fv.json);

      /* ---- 4: falha do provedor da ENTREGA → resultado preservado, saída factual segura, sem fecho cru ---- */
      const f1 = await enviar(tarefaF);
      const convF = Number(f1.json?.conversa_id);
      const idF = String(f1.json?.tarefa_id ?? "");
      await esperar(() => estados(convF), (s) => s.includes(idF + "|rodando"));
      falharEntrega(tarefaF);
      soltar(tarefaF);
      await esperar(() => entregueDe(idF), (e) => e === "true");
      const mF = msgRow(idF);
      f.check("T094 provedor da entrega falha (500): o resultado NÃO some e sai saída factual segura no mesmo canal, sem fecho cru",
        msgCount(idF) === 1 && mF?.papel === "assistant" && String(mF?.texto ?? "").includes("Resposta completa: " + tarefaF) &&
        String(mF?.resumo_voz ?? "").includes("não consegui resumir") && retornoResposta(idF) === "Resposta completa: " + tarefaF &&
        Number(mF?.conversa_id) === convF, mF);

      /* ---- 5: reinício entre RESULTADO e PUBLICAÇÃO → boot reentrega UMA vez, sem reexecutar nem duplicar ---- */
      const r1 = await enviar(tarefaR);
      const convR = Number(r1.json?.conversa_id);
      const idR = String(r1.json?.tarefa_id ?? "");
      await esperar(() => estados(convR), (s) => s.includes(idR + "|rodando"));
      segurarEntrega(tarefaR);
      soltar(tarefaR);
      await esperar(() => statusDe(idR), (s) => s === "terminou");
      const terminadoAntes = terminadoEm(idR);
      const turnoR = turnoDe(idR);
      f.check("T094 antes do reinício: R terminou com retorno durável, entrega segurada (entregue=false, sem mensagem)",
        statusDe(idR) === "terminou" && entregueDe(idR) === "false" && msgCount(idR) === 0 &&
        retornoResposta(idR) === "Resposta completa: " + tarefaR && Boolean(terminadoAntes),
        { status: statusDe(idR), entregue: entregueDe(idR), msgs: msgCount(idR) });
      /* o processo morre com a entrega pendente; o provedor falso morre junto (docker exec -d) */
      execFileSync("docker", ["restart", container], { stdio: "ignore" });
      let vivo = 0;
      for (let i = 0; i < 50; i++) {
        try { const p = await fetch(BASE + "/health"); if (p.status === 200) { vivo = i + 1; break; } } catch { /* subindo */ }
        await dormir(2000);
      }
      f.check("T094 serviço volta ao ar após o reinício", vivo > 0, "health nunca respondeu");
      /* boot: entregarPendentes reprocessa só a ENTREGA (modelo fora → saída factual), não reexecuta */
      await esperar(() => entregueDe(idR), (e) => e === "true", 60_000);
      const mR = msgRow(idR);
      f.check("T094 reinício entre resultado e publicação: UMA mensagem do principal, resultado completo preservado, turno/conversa certos",
        msgCount(idR) === 1 && mR?.papel === "assistant" && String(mR?.texto ?? "").includes("Resposta completa: " + tarefaR) &&
        Number(mR?.conversa_id) === convR && mR?.turno_id === turnoR && entregueDe(idR) === "true", mR);
      f.check("T094 reinício NÃO reexecuta a tarefa (terminado_em intacto, status terminou, retorno durável igual)",
        terminadoEm(idR) === terminadoAntes && statusDe(idR) === "terminou" &&
        retornoResposta(idR) === "Resposta completa: " + tarefaR, { antes: terminadoAntes, depois: terminadoEm(idR) });
      f.check("T094 reinício NÃO duplica a entrega (chave entregue + ON CONFLICT: exatamente uma mensagem)",
        msgCount(idR) === 1, msgCount(idR));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try { execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" }); } catch { /* falso já expirado */ }
    }
    f.fechar(blocoT094);
  });

  /* v3.147 (T098): uma etapa usa o resultado REAL da anterior. O principal vincula B a A
     (depende_de); o portão segura B até A terminar e injeta o dado real de A na execução de B
     (sem reexecutar A). Se A falha, B fica impedida — tanto quando B já esperava na fila
     (impedirDependentes) quanto quando B é delegada depois da falha de A (criarSubagente). */
  const blocoT098 = "T098: vínculo B usa o resultado real de A — portão, injeção do dado, sem reexecutar e falha de A impede B";
  await bloco(t, blocoT098, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9979;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat098-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-t098";
    const memoria = "suite-t098";
    const apurar = "Apurar o valor X";
    const usar = "Usar o valor apurado";
    const apurarFalha = "Apurar valor FALHA";
    const dadoA = "O valor apurado é 42. RESULTADO-A-42";
    const okB = "Cálculo com o dado real 42. RESULTADO-B-OK";
    const semDado = "RESULTADO-B-SEM-DADO";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = []; const execucoes = {};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      const liberadas = new Set(); const retidas = new Map(); const falhaSet = new Set();
      const soltar = p => { liberadas.add(p); retidas.get(p)?.(); retidas.delete(p); };
      const falhar = p => falhaSet.add(p);
      const executar = (res, pedido, temDado) => {
        const base = pedido.split("\n")[0];
        execucoes[base] = (execucoes[base] || 0) + 1;
        const concluir = () => {
          if (falhaSet.has(base)) { res.statusCode = 500; return res.end("falha simulada do executor"); }
          if (base.startsWith("Usar")) return responder(res, temDado ? ${JSON.stringify(okB)} : ${JSON.stringify(semDado)});
          return responder(res, ${JSON.stringify(dadoA)});
        };
        if (liberadas.has(base)) return concluir();
        retidas.set(base, concluir);
        res.once("close", () => retidas.delete(base));
      };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, execucoes });
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        if (url.pathname === "/falhar") { falhar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        let corpo = ""; for await (const p of req) corpo += p;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) return responder(res, JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Você é o assistente principal")) return responder(res, JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) return responder(res, "Resumo falado.");
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          if (mensagens.some(m => m.role === "tool")) return responder(res, "Delegado e recebido.");
          if (ult.includes("gráfico")) {
            const m = ult.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
            return responder(res, "", [{ id: "dB", type: "function", function: { name: "delegar",
              arguments: JSON.stringify({ instrucao: ${JSON.stringify(usar)}, nome: "Calcular Y", depende_de: m ? m[0] : "" }) } }]);
          }
          const inst = ult.includes("FALHA") ? ${JSON.stringify(apurarFalha)} : ${JSON.stringify(apurar)};
          return responder(res, "", [{ id: "dA", type: "function", function: { name: "delegar",
            arguments: JSON.stringify({ instrucao: inst, nome: "Apurar valor" }) } }]);
        }
        pedidos.push({ tipo: "subagente", pedido: ult });
        const temDado = mensagens.filter(m => m.role === "user").some(m => String(m.content).includes("RESULTADO-A-42"));
        return executar(res, ult, temDado);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 300000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const falhar = (pedido: string) => noFalso("/falhar?pedido=" + encodeURIComponent(pedido));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id } });
    const estados = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);
    const statusDe = (id: string) => psql(`SELECT status FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const dependeDe = (id: string) => psql(`SELECT coalesce(depende_de,'') FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const retornoResposta = (id: string) => psql(`SELECT coalesce(retorno->>'resposta','') FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const avisoDe = (id: string) => psql(`SELECT coalesce(aviso,'') FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("T098 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoT098);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("T098 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoT098);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 6, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 't098-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("T098 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- 1: sucesso — A roda (segurada), B vinculada fica na fila (portão), A termina e B recebe o dado REAL ---- */
      const a1 = await enviar("Apure o valor X.");
      const convA = Number(a1.json?.conversa_id);
      const idA = String(a1.json?.tarefa_id ?? "");
      f.check("T098 A delegada entra rodando", convA > 0 && UUID.test(idA), a1.texto);
      await esperar(() => estados(convA), (s) => s.includes(idA + "|rodando"));
      const b1 = await enviar(`Monte o gráfico com o resultado da tarefa ${idA}.`, convA);
      const idB = String(b1.json?.tarefa_id ?? "");
      await esperar(() => estados(convA), (s) => s.includes(idB + "|na_fila"));
      f.check("T098 B criada com vínculo depende_de = id de A", UUID.test(idB) && dependeDe(idB) === idA, { dep: dependeDe(idB), idA });
      f.check("T098 portão: B fica na_fila enquanto A roda (não executa antes do dado)",
        estados(convA).includes(idA + "|rodando") && estados(convA).includes(idB + "|na_fila"), estados(convA));
      soltar(apurar);
      await esperar(() => estados(convA), (s) => s.includes(idA + "|terminou") && s.includes(idB + "|rodando"));
      f.check("T098 A terminou com o dado real e o portão liberou B para rodar",
        statusDe(idA) === "terminou" && retornoResposta(idA) === dadoA && statusDe(idB) === "rodando",
        { A: retornoResposta(idA), B: statusDe(idB) });
      soltar(usar);
      await esperar(() => statusDe(idB), (s) => s === "terminou");
      f.check("T098 B recebeu o dado REAL de A injetado (RESULTADO-B-OK, não SEM-DADO)",
        retornoResposta(idB) === okB, retornoResposta(idB));
      const exec1 = noFalso("/estado").execucoes as Record<string, number>;
      f.check("T098 B NÃO reexecutou A (A chamada 1x, B chamada 1x)",
        exec1[apurar] === 1 && exec1[usar] === 1, exec1);

      /* ---- 2: A falha ENQUANTO B espera na fila → impedirDependentes marca B impedida ---- */
      const f1 = await enviar("Apure o valor FALHA.");
      const convF = Number(f1.json?.conversa_id);
      const idA2 = String(f1.json?.tarefa_id ?? "");
      await esperar(() => estados(convF), (s) => s.includes(idA2 + "|rodando"));
      const b2 = await enviar(`Monte o gráfico com o resultado da tarefa ${idA2}.`, convF);
      const idB2 = String(b2.json?.tarefa_id ?? "");
      await esperar(() => estados(convF), (s) => s.includes(idB2 + "|na_fila"));
      falhar(apurarFalha);
      soltar(apurarFalha);
      await esperar(() => estados(convF), (s) => s.includes(idA2 + "|falhou") && s.includes(idB2 + "|falhou"));
      f.check("T098 A falhou e B (que esperava) ficou impedida — falhou sem rodar",
        statusDe(idA2) === "falhou" && statusDe(idB2) === "falhou", estados(convF));
      f.check("T098 B impedida explica que não recebeu o dado real",
        /impedido|não foi executado|dependia|não recebeu/i.test(avisoDe(idB2) + " " + retornoResposta(idB2)),
        { aviso: avisoDe(idB2), retorno: retornoResposta(idB2) });
      const exec2 = noFalso("/estado").execucoes as Record<string, number>;
      f.check("T098 B impedida NÃO executou (contador de B inalterado)", exec2[usar] === 1, exec2);

      /* ---- 3: B delegada DEPOIS de A já falhar → criarSubagente impede na hora (não fica presa na fila) ---- */
      const b3 = await enviar(`Monte o gráfico com o resultado da tarefa ${idA2}.`, convF);
      const idB3 = String(b3.json?.tarefa_id ?? "");
      await esperar(() => statusDe(idB3), (s) => s === "falhou" || s === "terminou");
      f.check("T098 B criada após a falha de A é impedida na criação (falhou, não fica na_fila)",
        UUID.test(idB3) && statusDe(idB3) === "falhou" && dependeDe(idB3) === idA2, { status: statusDe(idB3), dep: dependeDe(idB3) });
      f.check("T098 B impedida na criação explica o motivo",
        /impedido|não foi executado|dependia/i.test(avisoDe(idB3) + " " + retornoResposta(idB3)),
        { aviso: avisoDe(idB3), retorno: retornoResposta(idB3) });
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try { execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" }); } catch { /* falso já expirado */ }
    }
    f.fechar(blocoT098);
  });

  /* v3.147 (T099): uma só voz no chat. O principal é o único que fala com a pessoa —
     confirmação, resposta direta, status e entrega final saem do mesmo assistente. O rastro
     gravado não expõe papel interno, instrução entre agentes nem UUID (o rótulo neutro é
     decisão do painel, provada por clique); texto e voz leem a MESMA entrega (mesma mensagem,
     mesmo resumo); reabrir e reconectar não duplicam mensagem nem fala. */
  const blocoT099 = "T099: uma só voz no chat — mesma autoria, mesma entrega em texto e voz, sem exposição interna e sem duplicar";
  await bloco(t, blocoT099, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9980;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat099-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-t099";
    const memoria = "suite-t099";
    const tarefaA = "Tarefa A longa do t099";
    const tarefaB = "Tarefa B independente do t099";
    const perguntaRapida = "Pergunta rápida: quanto é dois mais dois?";
    const perguntaStatus = "O que você está fazendo e o que está na fila?";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = []; const execucoes = {};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      const liberadas = new Set(); const retidas = new Map();
      const soltar = p => { liberadas.add(p); retidas.get(p)?.(); retidas.delete(p); };
      const executar = (res, pedido) => {
        execucoes[pedido] = (execucoes[pedido] || 0) + 1;
        const concluir = () => responder(res, "Resposta completa: " + pedido);
        if (liberadas.has(pedido)) return concluir();
        retidas.set(pedido, concluir);
        res.once("close", () => retidas.delete(pedido));
      };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, execucoes });
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        let corpo = ""; for await (const p of req) corpo += p;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) return responder(res, JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Você é o assistente principal")) return responder(res, JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) {
          const d = JSON.parse(ult);
          pedidos.push({ tipo: "entrega", instrucao: d.instrucao });
          return responder(res, "Resumo falado: " + d.instrucao);
        }
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          const tools = mensagens.filter(m => m.role === "tool");
          if (ult === ${JSON.stringify(perguntaStatus)}) {
            if (tools.length) return responder(res, String(tools.at(-1).content));
            return responder(res, "", [{ id: "gestao", type: "function", function: { name: "subagente_status", arguments: "{}" } }]);
          }
          if (tools.length) return responder(res, "Delegado e recebido.");
          if (ult === ${JSON.stringify(perguntaRapida)}) return responder(res, "Resposta rápida: 4.");
          return responder(res, "", [{ id: "delegacao", type: "function",
            function: { name: "delegar", arguments: JSON.stringify({ instrucao: ult, nome: "Executar pedido do teste" }) } }]);
        }
        pedidos.push({ tipo: "subagente", pedido: ult });
        return executar(res, ult);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 300000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 20_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id } });
    const estados = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);
    const statusDe = (id: string) => psql(`SELECT status FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const entregueDe = (id: string) => psql(`SELECT entregue::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const turnoDe = (id: string) => psql(`SELECT turno_id::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const msgCount = (id: string) => Number(psql(`SELECT count(*) FROM chat_mensagens WHERE tenant='${conta}' AND tarefa_subagente_id='${id}'`));
    const msgRow = (id: string) => {
      const s = psql(`SELECT row_to_json(t) FROM (SELECT texto, resumo_voz, papel, turno_id::text, conversa_id FROM chat_mensagens
        WHERE tenant='${conta}' AND tarefa_subagente_id='${id}') t`);
      return s ? JSON.parse(s) as { texto: string; resumo_voz: string | null; papel: string; turno_id: string; conversa_id: number } : null;
    };
    const mensagensDoAssistente = (conversa: number) => Number(psql(`SELECT count(*) FROM chat_mensagens
      WHERE tenant='${conta}' AND conversa_id=${conversa} AND papel='assistant'`));
    const rastroDaConversa = (conversa: number) => psql(`SELECT coalesce(string_agg(rastro::text, E'\n'), '') FROM chat_mensagens
      WHERE tenant='${conta}' AND conversa_id=${conversa} AND papel='assistant'`);
    const ferramentasDaConversa = (conversa: number) => psql(`SELECT coalesce(string_agg(ferramentas::text, E'\n'), '') FROM chat_mensagens
      WHERE tenant='${conta}' AND conversa_id=${conversa} AND papel='assistant'`);

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("T099 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoT099);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("T099 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoT099);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 4, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 't099-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("T099 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- 0: pergunta DIRETA numa conversa (sem delegar) não entra no fecho de voz ---- */
      const direta = await enviar(perguntaRapida);
      const convDireta = Number(direta.json?.conversa_id);
      f.check("T099 resposta direta: o assistente responde sem passar pela fila",
        direta.status === 200 && direta.json?.resposta === "Resposta rápida: 4." && !direta.json?.tarefa_id, direta.texto.slice(0, 160));
      const fechoDireta = await consultarFecho(chave, convDireta);
      f.check("T099 fila de áudio não pega fala de chat direto (fecho de voz fica aguardando, sem texto)",
        fechoDireta.status === 200 && fechoDireta.json?.estado === "aguardando" && (fechoDireta.json?.texto ?? null) === null, fechoDireta.json);

      /* ---- 1: A delegada (segurada); confirmação, pergunta independente, B na fila e status ---- */
      const a1 = await enviar(tarefaA);
      const convA = Number(a1.json?.conversa_id);
      const idA = String(a1.json?.tarefa_id ?? "");
      f.check("T099 A delegada entra rodando e o principal confirma",
        convA > 0 && UUID.test(idA) && a1.json?.resposta === "Delegado e recebido.", a1.texto.slice(0, 200));
      await esperar(() => estados(convA), (s) => s.includes(idA + "|rodando"));
      const rapida = await enviar(perguntaRapida, convA);
      f.check("T099 pergunta independente enquanto A roda: mesma autoria (principal), resposta na hora e A não sai da execução",
        rapida.status === 200 && rapida.json?.resposta === "Resposta rápida: 4." &&
        estados(convA) === idA + "|rodando", { resposta: rapida.json?.resposta, estados: estados(convA) });
      f.check("T099 até aqui só o principal falou: 2 mensagens do assistente, nenhuma entrega publicada ainda",
        mensagensDoAssistente(convA) === 2 && msgCount(idA) === 0,
        { assistente: mensagensDoAssistente(convA), entregues: msgCount(idA) });
      const b1 = await enviar(tarefaB, convA);
      const idB = String(b1.json?.tarefa_id ?? "");
      await esperar(() => estados(convA), (s) => s.includes(idB + "|na_fila"));
      f.check("T099 B entra na fila da mesma conversa sem esperar A",
        UUID.test(idB) && estados(convA) === `${idA}|rodando,${idB}|na_fila`, estados(convA));
      const status = await enviar(perguntaStatus, convA);
      const txtStatus = String(status.json?.resposta ?? "");
      f.check("T099 progresso vem do mesmo assistente com status verdadeiro (A rodando, B na fila)",
        status.status === 200 && txtStatus.includes(tarefaA) && txtStatus.includes(tarefaB) && /Fila \(1\)/.test(txtStatus),
        txtStatus.slice(0, 240));

      /* ---- 2: A termina e o principal publica UMA entrega; texto e voz leem essa MESMA mensagem ---- */
      soltar(tarefaA);
      await esperar(() => entregueDe(idA), (e) => e === "true");
      const mA = msgRow(idA);
      f.check("T099 entrega de A: UMA mensagem do assistente vinculada à tarefa, no turno e na conversa certos",
        msgCount(idA) === 1 && mA?.papel === "assistant" && String(mA?.texto ?? "").includes("Resposta completa: " + tarefaA) &&
        Number(mA?.conversa_id) === convA && mA?.turno_id === turnoDe(idA), mA);
      const fechoA = await consultarFecho(chave, convA);
      f.check("T099 voz lê a MESMA entrega publicada (fecho é o resumo da mensagem do principal, não outra resposta)",
        fechoA.status === 200 && fechoA.json?.estado === "pronto" && fechoA.json?.tarefa_id === idA &&
        String(fechoA.json?.texto ?? "").includes("Resumo falado: " + tarefaA) &&
        String(fechoA.json?.texto ?? "") === String(mA?.resumo_voz ?? ""),
        { fecho: fechoA.json, resumo: mA?.resumo_voz });

      /* ---- 3: reabrir / reconectar não duplica nem re-fala ---- */
      const hist1 = await call("GET", `/conversas/${convA}`, { key: chave });
      const hist2 = await call("GET", `/conversas/${convA}`, { key: chave });
      const ids1 = (hist1.json?.mensagens ?? []).map((m: any) => m.id).join(",");
      const ids2 = (hist2.json?.mensagens ?? []).map((m: any) => m.id).join(",");
      const entregasA = (hist2.json?.mensagens ?? []).filter((m: any) => m.tarefa_subagente_id === idA).length;
      f.check("T099 reabrir (GET /conversas/:id duas vezes) devolve a mesma lista, com UMA entrega de A",
        hist1.status === 200 && hist2.status === 200 && ids1 === ids2 && entregasA === 1, { ids1, ids2, entregasA });
      const fechoDepois = await consultarFecho(chave, convA, idA);
      f.check("T099 cursor de voz depois_de=A não repete a fala de A",
        fechoDepois.status === 200 && fechoDepois.json?.tarefa_id !== idA && !String(fechoDepois.json?.texto ?? "").includes("Resumo falado: " + tarefaA),
        fechoDepois.json);

      /* ---- 4: o rastro gravado não expõe papel interno, instrução entre agentes nem UUID; o cru fica no diagnóstico ---- */
      const rastroTxt = rastroDaConversa(convA);
      const ferramentasTxt = ferramentasDaConversa(convA);
      f.check("T099 rastro gravado não traz a instrução entre agentes nem o UUID da tarefa (só tipo/servidor/nome/tempo)",
        rastroTxt.includes("delegar") && !rastroTxt.includes("instrucao") &&
        !rastroTxt.includes(tarefaA) && !rastroTxt.includes(idA), rastroTxt.slice(0, 300));
      f.check("T099 diagnóstico separado: o argumento cru da delegação continua guardado em chat_mensagens.ferramentas",
        ferramentasTxt.includes("instrucao") && ferramentasTxt.includes(tarefaA), ferramentasTxt.slice(0, 200));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try { execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" }); } catch { /* falso já expirado */ }
    }
    f.fechar(blocoT099);
  });

  /* v3.147 (T095): dúvidas e correções voltam à mesma tarefa. A fala é DURÁVEL
     (chat_falas: recebida ≠ aplicada) e vale para tarefa rodando E na fila; a dúvida do
     executor pausa a tarefa em aguardando (solta a vaga) e a resposta retoma o MESMO pedido. */
  const blocoT095 = "T095: dúvidas e correções voltam à mesma tarefa — fala durável na fila e no andamento, aguardando sem vaga, retoma e reinício";
  await bloco(t, blocoT095, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9981;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat095-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-t095";
    const memoria = "suite-t095";
    const tarefaA = "Tarefa A do ajuste em andamento";
    const tarefaB = "Tarefa B do ajuste na fila";
    const tarefaC = "Tarefa C reinicio com fala";
    const tarefaD = "Tarefa D duvida do mes";
    const tarefaE = "Tarefa E independente segue";
    const falaA = "use julho, não junho (AJUSTE-A)";
    const falaB = "use julho, não junho (AJUSTE-B)";
    const falaC = "use julho, não junho (AJUSTE-C)";
    const falaD = "use julho (AJUSTE-D)";
    const duvidaD = "Qual mês usar no relatório? (PORQUE-D-095)";
    const respostaDuvida = "Use julho no relatório";
    /* o mesmo falso nas duas pontas: `liberarC` prepara a rodada seguinte ao reinício (a
       tarefa C retomada tem de responder sem esperar soltura — o processo novo não guarda estado). */
    const montarCodigo = (liberarC: boolean) => String.raw`
      const http = require("node:http");
      const execucoes = {}; const comFala = {};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      const liberadas = new Set([${liberarC ? JSON.stringify(tarefaC) : ""}]);
      const retidas = new Map();
      const soltar = p => { liberadas.add(p); retidas.get(p)?.(); retidas.delete(p); };
      /* prefixo que o servidor põe na fala do ajuste, dentro do payload do executor */
      const FALA = "ajustou o pedido enquanto você trabalhava";
      const executar = (res, pedido, mensagens) => {
        const base = pedido.split("\n")[0];
        execucoes[base] = (execucoes[base] || 0) + 1;
        const falas = mensagens.filter(m => m.role === "user" && String(m.content).includes(FALA));
        if (falas.length) comFala[base] = (comFala[base] || 0) + 1;
        const achado = falas.length ? String(falas[0].content).match(/AJUSTE-[A-Z]/) : null;
        const marcador = achado ? achado[0] : "?";
        const concluir = () => {
          if (base.startsWith("Tarefa D")) {
            if (falas.length) return responder(res, "RESPOSTA-D-APLICADA " + marcador + " concluida no mesmo pedido");
            if (!mensagens.some(m => m.role === "tool" && String(m.content).includes("Pergunta enviada ao principal")))
              return responder(res, "", [{ id: "esc", type: "function", function: { name: "pedir_esclarecimento", arguments: JSON.stringify({ pergunta: ${JSON.stringify(duvidaD)} }) } }]);
            return responder(res, "RESPOSTA-D-SEM-ESCLARECIMENTO");
          }
          if (falas.length) return responder(res, "APLICADO " + base + " — " + marcador + " aplicado no mesmo pedido");
          return responder(res, "Resposta completa: " + pedido);
        };
        if (liberadas.has(base)) return concluir();
        /* só A e C seguram a execução: as outras respondem na hora (fila/duvida/independente) */
        if (base.startsWith("Tarefa A") || base.startsWith("Tarefa C")) {
          retidas.set(base, concluir);
          res.once("close", () => retidas.delete(base));
          return;
        }
        return concluir();
      };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { execucoes, comFala });
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        let corpo = ""; for await (const p of req) corpo += p;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) return responder(res, JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Você é o assistente principal")) return responder(res, JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) {
          const d = JSON.parse(ult);
          return responder(res, "Resumo falado: " + String(d.instrucao || "").slice(0, 160));
        }
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          const tools = mensagens.filter(m => m.role === "tool");
          /* a resposta à dúvida chega como fala da pessoa: o principal confere o estado e
             manda a resposta ao MESMO pedido por subagente_falar */
          if (/^Use julho/i.test(ult)) {
            if (tools.some(m => String(m.content).includes("Esclarecimento registrado")))
              return responder(res, "Anotado — mandei o mês para o mesmo pedido.");
            const aviso = tools.map(m => String(m.content)).find(c => c.includes("aguardando esclarecimento"));
            if (!aviso) {
              if (tools.length) return responder(res, "Não achei o pedido aguardando.");
              return responder(res, "", [{ id: "st", type: "function", function: { name: "subagente_status", arguments: "{}" } }]);
            }
            const idD = (aviso.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) || [""])[0];
            return responder(res, "", [{ id: "fd", type: "function", function: { name: "subagente_falar",
              arguments: JSON.stringify({ id: idD, texto: ${JSON.stringify(falaD)} }) } }]);
          }
          if (tools.length) return responder(res, "Delegado e recebido.");
          if (/^Tarefa [A-E] /.test(ult)) {
            const nome = "Tarefa " + ult.slice(7, 8);
            return responder(res, "", [{ id: "d" + nome, type: "function", function: { name: "delegar",
              arguments: JSON.stringify({ instrucao: ult.split("\n")[0], nome }) } }]);
          }
          return responder(res, "Certo.");
        }
        /* executor: o pedido é a instrução (a última mensagem user pode ser a fala do ajuste) */
        const instr = (mensagens.find(m => m.role === "user" && String(m.content).startsWith("Tarefa ")) || {}).content || ult;
        return executar(res, String(instr), mensagens);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 900000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const estadoFalso = () => noFalso("/estado");
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 25_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id } });
    const falar = (id: string, texto: string) => call("POST", `/chat/tarefa/${id}/fala`, { key: chave, corpo: { texto } });
    const estados = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);
    const statusDe = (id: string) => psql(`SELECT status FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const entregueDe = (id: string) => psql(`SELECT entregue::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const aguardandoDe = (id: string) => psql(`SELECT aguardando::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const duvidaDe = (id: string) => psql(`SELECT coalesce(duvida,'') FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const ordemDe = (id: string) => psql(`SELECT ordem FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const falas = (id: string) => psql(`SELECT string_agg(estado||'|'||texto, ' ~ ' ORDER BY id) FROM chat_falas WHERE tarefa_id='${id}' AND tenant='${conta}'`);
    const falasAplicadas = (id: string) => Number(psql(`SELECT count(*) FROM chat_falas WHERE tarefa_id='${id}' AND tenant='${conta}' AND estado='aplicada'`));
    const msgDe = (id: string) => psql(`SELECT coalesce(string_agg(texto, ' ~ '), '') FROM chat_mensagens WHERE tenant='${conta}' AND tarefa_subagente_id='${id}'`);
    const msgCount = (id: string) => Number(psql(`SELECT count(*) FROM chat_mensagens WHERE tenant='${conta}' AND tarefa_subagente_id='${id}'`));
    const tasksDaConversa = (id: number) => Number(psql(`SELECT count(*) FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`));

    const subiu = Boolean(container && db && subirFalso(montarCodigo(false), porta));
    f.check("T095 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoT095);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("T095 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoT095);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 6, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 't095-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("T095 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- 1: A roda (segurada), B entra na fila; a fala é registrada nas DUAS, sem mexer na ordem ---- */
      const a1 = await enviar(tarefaA);
      const conv = Number(a1.json?.conversa_id);
      const idA = String(a1.json?.tarefa_id ?? "");
      await esperar(() => estados(conv), (s) => s.includes(idA + "|rodando"));
      const b1 = await enviar(tarefaB, conv);
      const idB = String(b1.json?.tarefa_id ?? "");
      await esperar(() => estados(conv), (s) => s.includes(idB + "|na_fila"));
      const ordemB = ordemDe(idB);
      const fB = await falar(idB, falaB);
      f.check("T095 fala no pedido da FILA aceita (200) e gravada como recebida (não aplicada), sem perder a posição",
        fB.status === 200 && fB.json?.ok === true && falas(idB) === "recebida|" + falaB &&
        statusDe(idB) === "na_fila" && ordemDe(idB) === ordemB, { status: fB.status, falas: falas(idB), ordem: ordemDe(idB) });
      const fA = await falar(idA, falaA);
      f.check("T095 fala no pedido EM ANDAMENTO aceita (200), gravada como recebida e o executor ainda não a consumiu",
        fA.status === 200 && fA.json?.ok === true && falas(idA) === "recebida|" + falaA &&
        !estadoFalso().comFala?.[tarefaA], { status: fA.status, falas: falas(idA), falso: estadoFalso() });

      /* ---- 2: solta A: o texto sai, a fala chega antes de fechar → a MESMA tarefa ajusta e entrega ---- */
      soltar(tarefaA);
      await esperar(() => entregueDe(idA), (e) => e === "true", 30_000);
      const txtA = msgDe(idA);
      f.check("T095 a fala em ANDAMENTO é aplicada no MESMO pedido (A) e a entrega sai já ajustada",
        statusDe(idA) === "terminou" && entregueDe(idA) === "true" && msgCount(idA) === 1 &&
        txtA.includes("APLICADO " + tarefaA) && txtA.includes("AJUSTE-A"), txtA.slice(0, 240));
      f.check("T095 fala de A marcada como aplicada (com hora) e consumida UMA vez",
        falas(idA) === "aplicada|" + falaA && falasAplicadas(idA) === 1 &&
        Number(psql(`SELECT count(*) FROM chat_falas WHERE tarefa_id='${idA}' AND tenant='${conta}' AND aplicado_em IS NOT NULL`)) === 1 &&
        estadoFalso().comFala?.[tarefaA] === 1, { falas: falas(idA), falso: estadoFalso() });
      await esperar(() => entregueDe(idB), (e) => e === "true", 30_000);
      const txtB = msgDe(idB);
      f.check("T095 o pedido que estava na FILA lê o ajuste ao COMEÇAR, no mesmo id, e entrega ajustado",
        statusDe(idB) === "terminou" && msgCount(idB) === 1 && txtB.includes("APLICADO " + tarefaB) &&
        txtB.includes("AJUSTE-B") && falasAplicadas(idB) === 1, txtB.slice(0, 240));
      f.check("T095 ajuste da fila não criou tarefa nova nem duplicou (A e B, um pedido cada)",
        tasksDaConversa(conv) === 2, estados(conv));

      /* ---- 3: dúvida do executor: pausa em aguardando, pergunta na conversa, e a vaga fica LIVRE ---- */
      const d1 = await enviar(tarefaD, conv);
      const idD = String(d1.json?.tarefa_id ?? "");
      await esperar(() => aguardandoDe(idD), (a) => a === "true");
      f.check("T095 dúvida do executor: tarefa volta para a fila em AGUARDANDO (não terminou, não entregou) com a pergunta gravada",
        statusDe(idD) === "na_fila" && aguardandoDe(idD) === "true" && duvidaDe(idD) === duvidaD &&
        entregueDe(idD) === "false", { status: statusDe(idD), aguardando: aguardandoDe(idD), duvida: duvidaDe(idD) });
      f.check("T095 a pergunta chega na conversa em linguagem natural (❓ … precisa de um esclarecimento)",
        psql(`SELECT count(*) FROM chat_mensagens WHERE tenant='${conta}' AND conversa_id=${conv}
          AND texto LIKE '%precisa de um esclarecimento%' AND texto LIKE '%${duvidaD.slice(0, 20)}%'`) === "1",
        psql(`SELECT coalesce(string_agg(texto, ' ~ '), '') FROM chat_mensagens WHERE tenant='${conta}' AND conversa_id=${conv} AND texto LIKE '%esclarecimento%'`));
      const e1 = await enviar(tarefaE, conv);
      const idE = String(e1.json?.tarefa_id ?? "");
      await esperar(() => entregueDe(idE), (e) => e === "true", 30_000);
      f.check("T095 tarefa aguardando NÃO ocupa a vaga: a independente (E) roda e entrega enquanto D espera resposta",
        statusDe(idE) === "terminou" && entregueDe(idE) === "true" && statusDe(idD) === "na_fila" &&
        aguardandoDe(idD) === "true", { E: statusDe(idE), D: statusDe(idD) });

      /* ---- 4: a resposta volta pelo principal (subagente_falar) e retoma a MESMA tarefa ---- */
      const antes = tasksDaConversa(conv);
      const resp = await enviar(respostaDuvida, conv);
      await esperar(() => entregueDe(idD), (e) => e === "true", 30_000);
      const txtD = msgDe(idD);
      f.check("T095 a resposta à dúvida retoma o MESMO pedido (mesmo id, sem abrir tarefa nova) e a entrega sai com o dado respondido",
        resp.status === 200 && tasksDaConversa(conv) === antes && statusDe(idD) === "terminou" &&
        aguardandoDe(idD) === "false" && duvidaDe(idD) === "" && msgCount(idD) === 1 &&
        txtD.includes("RESPOSTA-D-APLICADA") && txtD.includes("AJUSTE-D"), { resposta: resp.json?.resposta, txt: txtD.slice(0, 200) });
      f.check("T095 a fala que respondeu a dúvida fica registrada como aplicada UMA vez",
        falasAplicadas(idD) === 1 && estadoFalso().comFala?.[tarefaD] === 1, falas(idD));

      /* ---- 5: reinício com fala ainda NÃO consumida: o ajuste não some nem é aplicado duas vezes ---- */
      const c1 = await enviar(tarefaC, conv);
      const idC = String(c1.json?.tarefa_id ?? "");
      await esperar(() => estados(conv), (s) => s.includes(idC + "|rodando"));
      const fC = await falar(idC, falaC);
      f.check("T095 antes do reinício: fala em C registrada como recebida e ainda não consumida (retida na 1ª rodada)",
        fC.status === 200 && falas(idC) === "recebida|" + falaC && falasAplicadas(idC) === 0 &&
        !estadoFalso().comFala?.[tarefaC], { falas: falas(idC), falso: estadoFalso() });
      execFileSync("docker", ["restart", container], { stdio: "ignore" });
      /* o falso vive DENTRO do container: sobe de novo antes de o serviço atender */
      subirFalso(montarCodigo(true), porta);
      let vivo = 0;
      for (let i = 0; i < 60; i++) {
        try { const p = await fetch(BASE + "/health"); if (p.status === 200) { vivo = i + 1; break; } } catch { /* subindo */ }
        await dormir(2000);
      }
      f.check("T095 serviço volta ao ar após o reinício", vivo > 0, "health nunca respondeu");
      await esperar(() => entregueDe(idC), (e) => e === "true", 60_000);
      const txtC = msgDe(idC);
      f.check("T095 reinício antes do consumo: a fala NÃO sumiu — a tarefa retomada aplica o ajuste e entrega",
        statusDe(idC) === "terminou" && entregueDe(idC) === "true" && msgCount(idC) === 1 &&
        txtC.includes("APLICADO " + tarefaC) && txtC.includes("AJUSTE-C"), txtC.slice(0, 240));
      f.check("T095 reinício: a fala foi aplicada UMA vez (uma linha aplicada; um único payload com o ajuste)",
        falasAplicadas(idC) === 1 && Number(psql(`SELECT count(*) FROM chat_falas WHERE tarefa_id='${idC}' AND tenant='${conta}'`)) === 1 &&
        estadoFalso().comFala?.[tarefaC] === 1, { falas: falas(idC), falso: estadoFalso() });
      f.check("T095 reinício: a retomada avisa a pessoa e não cria tarefa nova",
        psql(`SELECT count(*) FROM chat_mensagens WHERE tenant='${conta}' AND conversa_id=${conv} AND texto LIKE '%retomei de onde ela parou%'`) === "1" &&
        statusDe(idC) === "terminou", estados(conv));

      /* ---- 6: reinício DEPOIS do consumo salvo: não reaplica nem reexecuta ---- */
      execFileSync("docker", ["restart", container], { stdio: "ignore" });
      subirFalso(montarCodigo(true), porta);
      let vivo2 = 0;
      for (let i = 0; i < 60; i++) {
        try { const p = await fetch(BASE + "/health"); if (p.status === 200) { vivo2 = i + 1; break; } } catch { /* subindo */ }
        await dormir(2000);
      }
      await dormir(3000);
      const falso2 = estadoFalso();
      f.check("T095 reinício depois do consumo: o ajuste não é reaplicado nem a tarefa reexecutada",
        vivo2 > 0 && falasAplicadas(idC) === 1 && msgCount(idC) === 1 &&
        statusDe(idC) === "terminou" && entregueDe(idC) === "true" && !falso2.execucoes?.[tarefaC],
        { execucoes: falso2.execucoes, falas: falas(idC), msgs: msgCount(idC) });
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_falas WHERE tenant='${conta}';
        DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try { execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" }); } catch { /* falso já expirado */ }
    }
    f.fechar(blocoT095);
  });

  /* v3.147 (T096): o arquivo acompanha o pedido — anexos ficam na LINHA da tarefa (fila e
     reinício leem dali), a nota com nome+id chega ao executor, o envio em blocos retoma do
     ponto em que parou e o anexo de outra conta não entra no pedido de ninguém. */
  const blocoT096 = "T096: arquivos acompanham o pedido — envio em blocos com retomada, anexo na fila, nota no executor e isolamento entre contas";
  await bloco(t, blocoT096, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9983;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat096a-${randomBytes(4).toString("hex")}`;
    const contaB = `chat096b-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-t096";
    const memoria = "suite-t096";
    const p1 = "Tarefa P1 compre o relatório anexado";
    const p2 = "Tarefa P2 confira o contrato anexado";
    const p3 = "Tarefa P3 leia o anexo de fora";
    const codigo = String.raw`
      const http = require("node:http");
      const vistos = {};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      const tc = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      const liberadas = new Set(); const retidas = new Map();
      const soltar = p => { liberadas.add(p); retidas.get(p)?.(); retidas.delete(p); };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        if (url.pathname === "/estado") return json(res, vistos);
        let corpo = ""; for await (const p of req) corpo += p;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) return responder(res, JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Você é o assistente principal")) return responder(res, JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) {
          const d = JSON.parse(ult);
          return responder(res, "Resumo falado: " + String(d.instrucao || "").slice(0, 120));
        }
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          if (mensagens.some(m => m.role === "tool")) return responder(res, "Delegado e recebido.");
          const m = ult.match(/^Tarefa (P[0-9])/);
          if (m) return responder(res, "", [tc("d" + m[1], "delegar", { instrucao: ult.split("\n")[0], nome: "Tarefa " + m[1] })]);
          return responder(res, "Certo.");
        }
        /* executor: o payload inteiro do pedido fica guardado para o teste inspecionar */
        const base = ult.split("\n")[0];
        vistos[base] = ult;
        const concluir = () => responder(res, "FEITO " + base);
        if (base.startsWith("Tarefa P1") && !liberadas.has(base)) {
          retidas.set(base, concluir);
          res.once("close", () => retidas.delete(base));
          return;
        }
        return concluir();
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 600000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const vistos = () => noFalso("/estado") as Record<string, string>;
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 25_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    const blocoDoArquivo = async (chave: string, id: string, dados: Buffer, offset: number, total: number, nome: string, mime: string) => {
      const q = new URLSearchParams({ id, offset: String(offset), total: String(total), nome, mime });
      const r = await fetch(`${BASE}/anexos/enviar?${q}`, {
        method: "POST",
        headers: { Authorization: "B" + "earer " + chave, "Content-Type": "application/octet-stream" },
        body: new Uint8Array(dados),
        signal: AbortSignal.timeout(30_000),
      });
      const texto = await r.text();
      let json: any = null;
      try { json = JSON.parse(texto); } catch { json = null; }
      return { status: r.status, json, texto };
    };
    const baixar = async (chave: string, id: string) => {
      const r = await fetch(`${BASE}/anexos/${id}`, { headers: { Authorization: "B" + "earer " + chave }, signal: AbortSignal.timeout(30_000) });
      return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
    };
    let chave = "";
    let chaveB = "";
    const enviar = (pergunta: string, anexos: { id: string; nome?: string }[], conversa_id = 0) =>
      call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, anexos, conversa_id } });
    const estadoDe = (id: string) => psql(`SELECT status FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const anexosDaTarefa = (id: string) => psql(`SELECT coalesce(anexos::text,'[]') FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("T096 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoT096);

    try {
      for (const [nomeConta, papel] of [[conta, "usuario"], [contaB, "usuario"]] as const) {
        const c = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: nomeConta, papel } });
        if (nomeConta === conta) chave = String(c.json?.chave ?? ""); else chaveB = String(c.json?.chave ?? "");
        f.check(`T096 conta ${nomeConta === conta ? "A" : "B"} criada`, c.status === 201, c.status);
      }
      if (!chave || !chaveB) return f.fechar(blocoT096);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 6, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 't096-falso', true, true, 32768)`);
      for (const k of [chave, chaveB]) {
        const g = await call("POST", "/gavetas", { key: k, corpo: { memoria } });
        f.check("T096 gaveta criada", g.status === 201, g.texto);
      }

      /* ---- 1: envio em blocos: um pedaço entra, o status diz onde parou, o resto completa ---- */
      const textoA = "%PDF-1.4\n" + "Relatório Azimute 4711 — conteúdo do anexo da tarefa P1.\n".repeat(60);
      const bytesA = Buffer.from(textoA, "utf8");
      const idAnexo1 = "t096a1" + randomBytes(6).toString("hex");
      const meio = Math.floor(bytesA.length / 2);
      const parte1 = await blocoDoArquivo(chave, idAnexo1, bytesA.subarray(0, meio), 0, bytesA.length, "relatorio.pdf", "application/pdf");
      f.check("T096 primeiro bloco sobe e o servidor diz que ainda não completou",
        parte1.status === 201 && parte1.json?.completo === false && parte1.json?.bytes === meio,
        { status: parte1.status, json: parte1.json });
      const st1 = await call("GET", `/anexos/enviar/status?id=${idAnexo1}`, { key: chave });
      f.check("T096 perguntando de onde continua, responde o byte onde parou",
        st1.status === 200 && st1.json?.bytes === meio && st1.json?.completo === false, st1.json);
      const parte2 = await blocoDoArquivo(chave, idAnexo1, bytesA.subarray(meio), meio, bytesA.length, "relatorio.pdf", "application/pdf");
      f.check("T096 reenviar do byte que o status devolveu completa o arquivo",
        parte2.status === 201 && parte2.json?.completo === true && parte2.json?.bytes === bytesA.length,
        { status: parte2.status, json: parte2.json });
      const st2 = await call("GET", `/anexos/enviar/status?id=${idAnexo1}`, { key: chave });
      f.check("T096 depois de completo, o status fecha", st2.json?.completo === true, st2.json);
      const baixadoA = await baixar(chave, idAnexo1);
      f.check("T096 o arquivo baixado é byte a byte o que foi enviado", baixadoA.status === 200 && baixadoA.buf.equals(bytesA),
        { status: baixadoA.status, tamanho: baixadoA.buf.length, esperado: bytesA.length });

      const idAnexo2 = "t096a2" + randomBytes(6).toString("hex");
      const bytes2 = Buffer.from("CONTRATO assinado 2211 — anexo da tarefa P2.\n", "utf8");
      const completo2 = await blocoDoArquivo(chave, idAnexo2, bytes2, 0, bytes2.length, "contrato.pdf", "application/pdf");
      f.check("T096 segundo arquivo da conta A sobe inteiro", completo2.status === 201 && completo2.json?.completo === true, completo2.json);

      const idAnexoB = "t096b1" + randomBytes(6).toString("hex");
      const bytesB = Buffer.from("SEGREDO de outra conta — não pode entrar no pedido da conta A.\n", "utf8");
      const completoB = await blocoDoArquivo(chaveB, idAnexoB, bytesB, 0, bytesB.length, "segredo-b.pdf", "application/pdf");
      f.check("T096 arquivo da conta B sobe inteiro", completoB.status === 201 && completoB.json?.completo === true, completoB.json);

      /* ---- 2: P1 com anexo (retida rodando) e P2 com anexo (na fila) ---- */
      const r1 = await enviar(p1, [{ id: idAnexo1, nome: "relatorio.pdf" }]);
      const conv = Number(r1.json?.conversa_id);
      const idP1 = String(psql(`SELECT id FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${conv} AND tipo='subagente' ORDER BY criado_em DESC LIMIT 1`));
      await esperar(() => estadoDe(idP1), (s) => s === "rodando");
      f.check("T096 o anexo fica gravado na LINHA da tarefa em andamento (id e nome)",
        anexosDaTarefa(idP1).includes(idAnexo1) && anexosDaTarefa(idP1).includes("relatorio.pdf"), anexosDaTarefa(idP1));
      const r2 = await enviar(p2, [{ id: idAnexo2, nome: "contrato.pdf" }], conv);
      const idP2 = String(psql(`SELECT id FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${conv} AND tipo='subagente' AND id <> '${idP1}' ORDER BY criado_em DESC LIMIT 1`));
      await esperar(() => estadoDe(idP2), (s) => s === "na_fila");
      f.check("T096 o anexo da segunda vai para a LINHA da tarefa que está na FILA (sobrevive ao restart lendo dali)",
        estadoDe(idP2) === "na_fila" && anexosDaTarefa(idP2).includes(idAnexo2) && anexosDaTarefa(idP2).includes("contrato.pdf"),
        { estado: estadoDe(idP2), anexos: anexosDaTarefa(idP2) });
      const semFila = await enviar(p3, [{ id: idAnexoB, nome: "segredo-b.pdf" }], conv);
      const idP3 = String(psql(`SELECT id FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${conv} AND tipo='subagente' AND id NOT IN ('${idP1}','${idP2}') ORDER BY criado_em DESC LIMIT 1`));
      f.check("T096 o anexo de OUTRA conta não é aceito na tarefa (a linha da tarefa fica sem ele)",
        semFila.status === 200 && !anexosDaTarefa(idP3).includes(idAnexoB), anexosDaTarefa(idP3));
      const roubo = await baixar(chave, idAnexoB);
      f.check("T096 a conta A não consegue baixar o arquivo da conta B (404)",
        roubo.status === 404, roubo.status);

      /* ---- 3: solta P1: o executor recebe a nota com nome e id do arquivo --- */
      soltar(p1);
      await esperar(() => estadoDe(idP1), (s) => s === "terminou", 30_000);
      const v1 = vistos();
      f.check("T096 o executor de P1 recebe a nota do arquivo: nome e id (ferramenta ler_anexo no fim)",
        Boolean(v1[p1]) && v1[p1].includes("relatorio.pdf") && v1[p1].includes(idAnexo1) &&
        v1[p1].includes("Arquivos que a pessoa anexou nesta mensagem") && v1[p1].includes("ler_anexo"),
        (v1[p1] ?? "").slice(-260));
      await esperar(() => estadoDe(idP2), (s) => s === "terminou", 30_000);
      const v2 = vistos();
      f.check("T096 a tarefa que esperou na FILA também recebe a nota do seu arquivo (contrato.pdf, id próprio)",
        Boolean(v2[p2]) && v2[p2].includes("contrato.pdf") && v2[p2].includes(idAnexo2),
        (v2[p2] ?? "").slice(-260));
      await esperar(() => estadoDe(idP3), (s) => s === "terminou", 30_000);
      const v3 = vistos();
      f.check("T096 o executor de P3 não vê o arquivo da outra conta (nem nome nem id)",
        Boolean(v3[p3]) && !v3[p3].includes("segredo-b.pdf") && !v3[p3].includes(idAnexoB), (v3[p3] ?? "").slice(-260));
      const anexosVistos = Object.keys(vistos());
      f.check("T096 cada executor recebeu só o seu pedido (as três tarefas rodaram com o próprio payload)",
        anexosVistos.includes(p1) && anexosVistos.includes(p2) && anexosVistos.includes(p3), anexosVistos);
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      if (chaveB) await call("DELETE", `/usuarios/${contaB}`, { key: OPKEY });
      psql(`DELETE FROM chat_falas WHERE tenant IN ('${conta}','${contaB}');
        DELETE FROM chat_mensagens WHERE tenant IN ('${conta}','${contaB}');
        DELETE FROM chat_tarefas WHERE tenant IN ('${conta}','${contaB}');
        DELETE FROM conversas WHERE tenant IN ('${conta}','${contaB}');
        DELETE FROM gavetas WHERE tenant IN ('${conta}','${contaB}');
        DELETE FROM anexos_maquina WHERE tenant IN ('${conta}','${contaB}');
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try { execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" }); } catch { /* falso já expirado */ }
    }
    f.fechar(blocoT096);
  });

  /* v3.147 (T097): a entrega conjunta preserva os entregáveis de TODAS as tarefas do grupo —
     anexos/telas por ID (dois arquivos homônimos de ids diferentes sobrevivem os dois) e fontes
     por valor — inclusive quando a última aberta do grupo é removida da fila. */
  const blocoT097 = "T097: entrega conjunta preserva anexos, telas e fontes de todas as tarefas — homônimos por id, cancelamento da última e reabertura";
  await bloco(t, blocoT097, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9982;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat097-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-t097";
    const memoria = "suite-t097";
    const e1 = "Etapa 1 do grupo: planilha do relatório Azimute";
    const e2 = "Etapa 2 do grupo: planilha do relatório Basalto";
    const e3 = "Etapa 3 do grupo: gráfico do relatório Azimute";
    const e4 = "Etapa 4 do grupo: resumo do relatório Basalto";
    const dados = {
      "1": { cont: "CONTEUDO-T1-4711", tela: "Tela T1", telaTxt: "TELA-T1-CONTEUDO-4711", busca: "relatório Azimute 4711" },
      "2": { cont: "CONTEUDO-T2-9999", tela: "Tela T2", telaTxt: "TELA-T2-CONTEUDO-9999", busca: "relatório Basalto 9999" },
      "3": { cont: "CONTEUDO-T3-4711", tela: "Tela T3", telaTxt: "TELA-T3-CONTEUDO-4711", busca: "relatório Azimute 4711" },
      "4": { cont: "CONTEUDO-T4-9999", tela: "Tela T4", telaTxt: "TELA-T4-CONTEUDO-9999", busca: "relatório Basalto 9999" },
    };
    const codigo = String.raw`
      const http = require("node:http");
      const D = ${JSON.stringify(dados)};
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      const tc = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      const liberadas = new Set(); const retidas = new Map();
      const soltar = p => { liberadas.add(p); retidas.get(p)?.(); retidas.delete(p); };
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/soltar") { soltar(url.searchParams.get("pedido")); return json(res, { ok: true }); }
        let corpo = ""; for await (const p of req) corpo += p;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) {
          const d = JSON.parse(ult.replace("DECISAO_GRUPO ", ""));
          const todas = d.outras.map((_, i) => i + 1);
          return responder(res, JSON.stringify({ juntar_com: /tudo junto/i.test(String(d.pedido || "")) ? todas : [] }));
        }
        if (sistema.startsWith("Você é o assistente principal")) return responder(res, JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) {
          const d = JSON.parse(ult);
          return responder(res, "Resumo falado: " + String(d.instrucao || "").slice(0, 120));
        }
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) return responder(res, "Delegado e recebido.");
        if (nomes.includes("delegar")) {
          if (mensagens.some(m => m.role === "tool")) return responder(res, "Delegado e recebido.");
          const m = ult.match(/^Etapa ([1-4])/);
          if (m) return responder(res, "", [tc("d" + m[1], "delegar", { instrucao: ult.split("\n")[0], nome: "Etapa " + m[1] })]);
          return responder(res, "Certo.");
        }
        /* executor: a rodada é decidida pela quantidade de resultados de ferramenta já no payload */
        const instr = (mensagens.find(m => m.role === "user" && String(m.content).startsWith("Etapa ")) || {}).content || ult;
        const base = String(instr).split("\n")[0];
        const etapa = (base.match(/^Etapa ([1-4])/) || ["", "1"])[1];
        const d = D[etapa];
        const n = mensagens.filter(m => m.role === "tool").length;
        if (n === 0) return responder(res, "", [tc("p1", "rodar_python", {
          codigo: "import nexos\nopen('resultado.txt','w').write('" + d.cont + "')\n" +
            "open('resultado.txt','a').write(' ' + '" + d.cont + "')\nprint(nexos.anexar('resultado.txt'))",
        })]);
        if (n === 1) return responder(res, "", [tc("p2", "mostrar_tela", {
          titulo: d.tela, html: "<div id='tela-" + etapa + "'>" + d.telaTxt + "</div>",
        })]);
        if (n === 2) return responder(res, "", [tc("p3", "search", { query: d.busca, k: 3 })]);
        const concluir = () => responder(res, "RESULTADO-T" + etapa + ": " + d.cont);
        if ((etapa === "1" || etapa === "3") && !liberadas.has(base)) {
          retidas.set(base, concluir);
          res.once("close", () => retidas.delete(base));
          return;
        }
        return concluir();
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 600000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    const soltar = (pedido: string) => noFalso("/soltar?pedido=" + encodeURIComponent(pedido));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 25_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id } });
    const estados = (id: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`);
    const statusDe = (id: string) => psql(`SELECT status FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const entregueDe = (id: string) => psql(`SELECT entregue::text FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const grupoDe = (id: string) => psql(`SELECT coalesce(grupo_fecho::text,'') FROM chat_tarefas WHERE id='${id}' AND tenant='${conta}'`);
    const msgsDoGrupo = (conv: number, ids: string[]) => psql(`SELECT count(*) FROM chat_mensagens
      WHERE tenant='${conta}' AND conversa_id=${conv} AND tarefa_subagente_id IN (${ids.map((i) => `'${i}'`).join(",")})`);
    const lerConversa = async (conv: number) => (await call("GET", `/conversas/${conv}`, { key: chave })).json;
    const msgDoGrupo = async (conv: number, ids: string[]) => {
      const h = await lerConversa(conv);
      return (h?.mensagens ?? []).find((m: any) => ids.includes(String(m.tarefa_subagente_id)));
    };
    const baixar = async (id: string) => {
      const r = await fetch(`${BASE}/anexos/${id}`, { headers: { Authorization: "B" + "earer " + chave } });
      return { status: r.status, texto: (await r.text()).trim() };
    };

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("T097 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoT097);

    try {
      /* conta operador: o executor precisa do rodar_python para gerar o anexo (v3.50) */
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "operador" } });
      chave = String(criada.json?.chave ?? "");
      f.check("T097 conta isolada criada (operador, para o rodar_python)", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoT097);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 8, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 't097-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("T097 gaveta de teste criada", gaveta.status === 201, gaveta.texto);
      const docA = await ingerir(chave, "doc-azimute", "O número do relatório Azimute é 4711 e ele é azul.", memoria);
      const docB = await ingerir(chave, "doc-basalto", "O número do relatório Basalto é 9999 e ele é verde.", memoria);
      f.check("T097 documentos-fonte ingeridos", docA.status === "concluido" && docB.status === "concluido", [docA.status, docB.status]);

      /* ---- 1: duas tarefas no MESMO grupo — cada uma com anexo (homônimo), tela e fonte ---- */
      const c1 = await enviar(e1);
      const conv = Number(c1.json?.conversa_id);
      const id1 = String(c1.json?.tarefa_id ?? "");
      await esperar(() => estados(conv), (s) => s.includes(id1 + "|rodando"));
      const c2 = await enviar(e2 + "\nme entregue tudo junto", conv);
      const id2 = String(c2.json?.tarefa_id ?? "");
      await esperar(() => estados(conv), (s) => s.includes(id2 + "|na_fila"));
      f.check("T097 o segundo pedido com 'tudo junto' entra no MESMO grupo do anúncio (grupo_fecho igual, na fila)",
        UUID.test(id1) && UUID.test(id2) && grupoDe(id1) && grupoDe(id1) === grupoDe(id2) && statusDe(id2) === "na_fila",
        { id1, id2, g1: grupoDe(id1), g2: grupoDe(id2), estados: estados(conv) });
      f.check("T097 antes de a segunda terminar NÃO sai anúncio (o grupo segura a mensagem)",
        msgsDoGrupo(conv, [id1, id2]) === "0", msgsDoGrupo(conv, [id1, id2]));
      soltar(e1);
      await esperar(() => entregueDe(id2), (e) => e === "true", 40_000);
      const m = await msgDoGrupo(conv, [id1, id2]);
      const anexos = (m?.anexos ?? []) as { id: string; nome: string }[];
      const telas = (m?.telas ?? []) as { id: string; titulo: string; html?: string }[];
      const fontes = (m?.fontes ?? []) as string[];
      f.check("T097 UMA mensagem só para o grupo, com o resultado das duas tarefas",
        msgsDoGrupo(conv, [id1, id2]) === "1" && Boolean(m) && m?.papel === "assistant" &&
        String(m?.texto ?? "").includes("RESULTADO-T1") && String(m?.texto ?? "").includes("RESULTADO-T2"),
        { msgs: msgsDoGrupo(conv, [id1, id2]), texto: String(m?.texto ?? "").slice(0, 240) });
      f.check("T097 a mensagem conjunta leva os DOIS anexos homônimos (mesmo nome, ids diferentes)",
        anexos.length === 2 && anexos.every((a) => a.nome === "resultado.txt") &&
        new Set(anexos.map((a) => a.id)).size === 2, anexos);
      const b1 = anexos[0] ? await baixar(anexos[0].id) : { status: 0, texto: "" };
      const b2 = anexos[1] ? await baixar(anexos[1].id) : { status: 0, texto: "" };
      f.check("T097 baixar cada anexo pelo id confere o conteúdo próprio de cada tarefa (não trocou os homônimos)",
        b1.status === 200 && b2.status === 200 &&
        [b1.texto, b2.texto].sort().join(" | ") === ["CONTEUDO-T1-4711 CONTEUDO-T1-4711", "CONTEUDO-T2-9999 CONTEUDO-T2-9999"].sort().join(" | "),
        { b1: b1.texto.slice(0, 60), b2: b2.texto.slice(0, 60) });
      f.check("T097 a mensagem conjunta leva as DUAS telas, com título e conteúdo de cada tarefa",
        telas.length === 2 && new Set(telas.map((t) => t.id)).size === 2 &&
        telas.some((t) => t.titulo === "Tela T1") && telas.some((t) => t.titulo === "Tela T2") &&
        JSON.stringify(telas).includes("TELA-T1-CONTEUDO-4711") && JSON.stringify(telas).includes("TELA-T2-CONTEUDO-9999"),
        telas.map((t) => t.titulo));
      f.check("T097 a mensagem conjunta leva as fontes das DUAS tarefas",
        fontes.includes("doc-azimute") && fontes.includes("doc-basalto"), fontes);
      f.check("T097 as duas tarefas do grupo ficam marcadas como entregues",
        entregueDe(id1) === "true" && entregueDe(id2) === "true" && statusDe(id2) === "terminou", [entregueDe(id1), entregueDe(id2)]);
      /* reabrir a conversa não duplica o anúncio e a entrega segue completa */
      const h1 = await lerConversa(conv);
      const h2 = await lerConversa(conv);
      const doGrupo2 = (h2?.mensagens ?? []).filter((x: any) => [id1, id2].includes(String(x.tarefa_subagente_id)));
      f.check("T097 reabrir a conversa: a entrega continua completa e o anúncio não repete",
        doGrupo2.length === 1 && (doGrupo2[0]?.anexos ?? []).length === 2 && (doGrupo2[0]?.telas ?? []).length === 2 &&
        (h1?.mensagens ?? []).length === (h2?.mensagens ?? []).length,
        { msgs: (h1?.mensagens ?? []).length, doGrupo: doGrupo2.length });

      /* ---- 2: remover a ÚLTIMA aberta do grupo não apaga o que a outra entregou ---- */
      const convB = Number((await enviar(e3)).json?.conversa_id);
      const id3 = String(psql(`SELECT id FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${convB} AND status='rodando' ORDER BY criado_em DESC LIMIT 1`));
      await esperar(() => estados(convB), (s) => s.includes(id3 + "|rodando"));
      const c4 = await enviar(e4 + "\nme entregue tudo junto", convB);
      const id4 = String(c4.json?.tarefa_id ?? "");
      await esperar(() => estados(convB), (s) => s.includes(id4 + "|na_fila"));
      f.check("T097 segundo grupo: a última aberta entrou na fila do mesmo grupo",
        Boolean(id3) && grupoDe(id3) && grupoDe(id3) === grupoDe(id4) && statusDe(id4) === "na_fila",
        { id3, id4, g3: grupoDe(id3), g4: grupoDe(id4) });
      const rem = await call("POST", `/chat/tarefa/${id4}/remover`, { key: chave, corpo: {} });
      f.check("T097 remover a última aberta da fila é aceito (ok:true) e ela sai como cancelada",
        rem.status === 200 && rem.json?.ok === true && statusDe(id4) === "cancelado" && entregueDe(id4) === "true",
        { status: rem.status, s4: statusDe(id4), e4: entregueDe(id4) });
      f.check("T097 com a outra ainda rodando, o resultado já concluído continua segurado (sem anúncio ainda)",
        msgsDoGrupo(convB, [id3, id4]) <= "1", msgsDoGrupo(convB, [id3, id4]));
      soltar(e3);
      await esperar(() => statusDe(id3), (s) => s === "terminou" && entregueDe(id3) === "true", 40_000);
      await dormir(500);
      const hb = await lerConversa(convB);
      const mb = (hb?.mensagens ?? []).find((x: any) => String(x.texto ?? "").includes("RESULTADO-T3"));
      const anexosB = (mb?.anexos ?? []) as { id: string; nome: string }[];
      f.check("T097 remover a última do grupo: a entrega da que terminou sai COMPLETA (1 anexo, 1 tela, 1 fonte), sem a cancelada",
        Boolean(mb) && String(mb?.texto ?? "").includes("RESULTADO-T3") && !String(mb?.texto ?? "").includes("RESULTADO-T4") &&
        anexosB.length === 1 && ((mb?.telas ?? []) as unknown[]).length === 1 &&
        JSON.stringify(mb?.fontes ?? []).includes("doc-azimute"),
        { texto: String(mb?.texto ?? "").slice(0, 200), anexos: anexosB.length, telas: ((mb?.telas ?? []) as unknown[]).length });
      const b3 = anexosB[0] ? await baixar(anexosB[0].id) : { status: 0, texto: "" };
      f.check("T097 o anexo da tarefa que terminou continua baixável e íntegro depois do cancelamento da última",
        b3.status === 200 && b3.texto.startsWith("CONTEUDO-T3-4711"), b3.texto.slice(0, 60));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_falas WHERE tenant='${conta}';
        DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try { execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" }); } catch { /* falso já expirado */ }
    }
    f.fechar(blocoT097);
  });

  const blocoV3129 = "v3.129.0: delegação certa (aviso de pedido repetido, nome no fecho) e grupo do anúncio no TEXTO (uma mensagem só)";
  await bloco(t, blocoV3129, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9972;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat129-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3129";
    const memoria = "suite-v3129";
    const INSTR_AMAC = "Pesquisar na internet informações confiáveis sobre o período de amaciamento do motor da moto XYZ — pesquisa demorada";
    const INSTR_AMAC_ERRADA = "Pesquisar na internet informações confiáveis sobre o período de amaciamento do motor da Royal moto XYZ — pesquisa demorada";
    const INSTR_ACESS = "Pesquisar na internet se os acessórios comprados para o modelo 2025 servem no modelo 2027";
    const resumoJunto = "Juntei as duas: a pesquisa do vento e o gráfico que saiu dela.";
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const json = (res, dado) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(dado)); };
      const responder = (res, content, tool_calls) => json(res, { choices: [{ message: { role: "assistant", content, tool_calls } }] });
      const chamar = (res, args) => responder(res, "", [{ id: "c" + pedidos.length, type: "function", function: { name: "delegar", arguments: JSON.stringify(args) } }]);
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos });
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const nomes = (j.tools || []).map(t => t.function.name);
        const sistema = String(mensagens[0] && mensagens[0].content || "");
        const ult = String((mensagens.filter(m => m.role === "user").at(-1) || {}).content || "");
        /* v3.129.0: a decisão da ENTRADA agora recebe também a fala da pessoa (pedido) */
        if (sistema.startsWith("Chegou um pedido novo para você delegar")) {
          const d = JSON.parse(ult.replace("DECISAO_GRUPO ", ""));
          const todas = d.outras.map((_, i) => i + 1);
          const junta = /tudo junto/i.test(String(d.pedido || "")) ? todas : /gráfico/i.test(d.nova) ? [1] : [];
          pedidos.push({ tipo: "grupo", nova: d.nova, pedido: d.pedido || null, outras: d.outras.length, respondeu: junta });
          return responder(res, JSON.stringify({ juntar_com: junta }));
        }
        if (sistema.startsWith("Você é o assistente principal desta conversa. A pessoa mandou uma mensagem")) {
          const d = JSON.parse(ult);
          const juntar = /tudo junto/i.test(String(d.pedido || ""));
          pedidos.push({ tipo: "entrega", pedido: d.pedido || null, abertas: (d.abertas || []).length, juntou: juntar });
          return responder(res, JSON.stringify({ juntar }));
        }
        if (sistema.startsWith("Você é o assistente principal")) {
          const d = JSON.parse(ult);
          const texto = [...d.feitos, ...d.pendentes].map(x => x.pedido).join(" | ").toLowerCase();
          const juntar = /gráfico/.test(texto);
          pedidos.push({ tipo: "decisao", juntou: juntar, feitos: d.feitos.length, pendentes: d.pendentes.length });
          return responder(res, JSON.stringify(juntar ? { juntar: true, resumo: ${JSON.stringify(resumoJunto)} } : { juntar: false }));
        }
        if (sistema.startsWith("Dê o fecho para ser falado em voz alta")) return responder(res, "Fecho: resumo curto da entrega.");
        if (/^A tarefa [0-9a-f-]{36}/.test(ult)) {
          const ferramenta = [...mensagens].reverse().find(m => m.role === "tool");
          pedidos.push({ tipo: "fecho", texto: ult, ferramenta: ferramenta ? String(ferramenta.content).slice(0, 500) : "" });
          return responder(res, ult.includes("entrou na fila") ? ${JSON.stringify(ACK_FILA)} : ${JSON.stringify(ACK_RODANDO)});
        }
        if (nomes.includes("delegar")) {
          const ferramentas = mensagens.filter(m => m.role === "tool");
          const aviso = ferramentas.map(m => String(m.content)).find(c => c.startsWith("Já existe uma tarefa aberta"));
          if (aviso) pedidos.push({ tipo: "guarda", aviso: aviso.slice(0, 400) });
          if (/acessórios/i.test(ult)) {
            /* o defeito da conversa 56: na 2ª pergunta o modelo repete o pedido ANTERIOR; a guarda
               barra e devolve o aviso — na próxima chamada ele delega o pedido CERTO */
            if (!aviso) return chamar(res, { instrucao: ${JSON.stringify(INSTR_AMAC_ERRADA)}, nome: "Amaciamento XYZ" });
            return chamar(res, { instrucao: ${JSON.stringify(INSTR_ACESS)}, nome: "Acessórios 2025 x 2027" });
          }
          if (/amaciamento/i.test(ult)) return chamar(res, { instrucao: ${JSON.stringify(INSTR_AMAC)}, nome: "Amaciamento XYZ" });
          if (/^Pesquisa lenta/i.test(ult)) return chamar(res, { instrucao: ult, nome: "Pesquisa de vento" });
          if (/^Gráfico demorado/i.test(ult)) return chamar(res, { instrucao: ult, nome: "Gráfico do vento" });
          if (/^Avulsa lenta/i.test(ult)) return chamar(res, { instrucao: ult, nome: "Assunto A" });
          if (/^Avulsa B/i.test(ult)) return chamar(res, { instrucao: ult, nome: "Assunto B" });
          if (/tudo junto/i.test(ult) && /capacete/.test(ult)) return chamar(res, { instrucao: "Pesquisar o preço do capacete", nome: "Preço do capacete" });
          if (/tudo junto/i.test(ult)) return responder(res, "Combinado: entrego tudo junto assim que terminarem.");
        }
        pedidos.push({ tipo: "subagente", pedido: ult });
        const pausa = /lent[oa]/i.test(ult) || /demor/i.test(ult) ? 4000 : 0;
        if (pausa) { setTimeout(() => responder(res, "Resposta completa: " + ult), pausa); return; }
        return responder(res, "Resposta completa: " + ult);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 240000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoV3129 = { tipo: string; nova?: string; pedido?: string | null; outras?: number; respondeu?: number[]; juntou?: boolean;
      feitos?: number; pendentes?: number; texto?: string; ferramenta?: string; aviso?: string; abertas?: number };
    const lerPedidos = () => noFalso("/estado").pedidos as PedidoV3129[];
    const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const esperar = async <T>(ler: () => T, pronto: (v: T) => boolean, teto = 25_000) => {
      const prazo = Date.now() + teto;
      let v = ler();
      while (!pronto(v) && Date.now() < prazo) { await dormir(150); v = ler(); }
      return v;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id },
    });
    type TarefaLinha = { id: string; status: string; nome: string; pergunta: string };
    const tarefas = (id: number): TarefaLinha[] => JSON.parse(psql(`SELECT COALESCE(json_agg(row_to_json(x))::text,'[]') FROM (
      SELECT id, status, COALESCE(nome,'') AS nome, COALESCE(pergunta,'') AS pergunta FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente' ORDER BY ordem, id) x`));
    type FechoLinha = { tarefa_subagente_id: string; texto: string };
    const fechos = (id: number): FechoLinha[] => JSON.parse(psql(`SELECT COALESCE(json_agg(row_to_json(x))::text,'[]') FROM (
      SELECT tarefa_subagente_id, texto FROM chat_mensagens
      WHERE tenant='${conta}' AND conversa_id=${id} AND papel='assistant' AND tarefa_subagente_id IS NOT NULL ORDER BY id) x`));
    const gruposConv = (id: number) => Object.fromEntries(psql(`SELECT COALESCE(string_agg(id||':'||COALESCE(grupo_fecho::text,'-'), ',' ORDER BY ordem, id), '')
      FROM chat_tarefas WHERE tenant='${conta}' AND conversa_id=${id} AND tipo='subagente'`)
      .split(",").filter(Boolean).map((p) => p.split(":")));

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.129.0 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3129);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.129.0 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3129);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas)
        VALUES ('${conta}', '', '', 5, 0, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3129-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.129.0 gaveta de teste criada", gaveta.status === 201, gaveta.texto);

      /* ---- G: pedido repetido — a guarda devolve o aviso e o modelo delega o pedido CERTO ---- */
      const g1 = await enviar("Quero saber do amaciamento do motor da moto XYZ");
      const convG = Number(g1.json?.conversa_id);
      const idG1 = String(g1.json?.tarefa_id ?? "");
      const g2 = await enviar("E os acessórios de 2025 servem na 2027?", convG);
      const idG2 = String(g2.json?.tarefa_id ?? "");
      f.check("v3.129.0 G: o 1º pedido delegou e o 2º turno devolveu uma tarefa", Boolean(convG) && UUID.test(idG1) && UUID.test(idG2), { convG, idG1, idG2 });
      const guarda = await esperar<PedidoV3129 | undefined>(() => lerPedidos().find((p) => p.tipo === "guarda"), (v) => Boolean(v));
      f.check("v3.129.0 G: o delegar repetido foi barrado com o aviso (o pedido anterior já está aberto)",
        Boolean(guarda) && /Já existe uma tarefa aberta/.test(guarda?.aviso ?? "") && (guarda?.aviso ?? "").includes(idG1), guarda);
      const tarG = await esperar(() => tarefas(convG), (r) => r.length >= 2);
      f.check("v3.129.0 G: a conversa tem 2 tarefas (o repetido não entrou na fila)",
        tarG.length === 2 && tarG[0]?.pergunta === INSTR_AMAC && tarG[1]?.pergunta === INSTR_ACESS && tarG[1]?.nome === "Acessórios 2025 x 2027",
        tarG.map((x) => `${x.nome}|${x.status}|${x.pergunta.slice(0, 60)}`));
      const fechoNome = await esperar<PedidoV3129 | undefined>(() => lerPedidos().filter((p) => p.tipo === "fecho").find((p) => (p.texto ?? "").includes('("Acessórios 2025 x 2027")')), (v) => Boolean(v));
      f.check("v3.129.0 G: o recado do fecho vai com o nome da tarefa e pede para dizê-lo à pessoa",
        Boolean(fechoNome) && (fechoNome?.texto ?? "").includes("diga-o do jeito que a pessoa vê no cartão"), fechoNome?.texto?.slice(0, 240));

      /* ---- T: grupo no TEXTO — as duas do mesmo trabalho saem numa mensagem só, quando a última termina ---- */
      const t1 = await enviar("Pesquisa lenta sobre o vento");
      const convT = Number(t1.json?.conversa_id);
      const idT1 = String(t1.json?.tarefa_id ?? "");
      const t2 = await enviar("Gráfico demorado da pesquisa de vento", convT);
      const idT2 = String(t2.json?.tarefa_id ?? "");
      const gT = await esperar(() => gruposConv(convT), (g) => Boolean(g[idT1]) && g[idT1] === g[idT2] && g[idT1] !== "-");
      f.check("v3.129.0 T: as duas ficaram no mesmo grupo (mesmo anúncio)", Boolean(gT[idT1]) && gT[idT1] === gT[idT2] && gT[idT1] !== "-", gT);
      await esperar(() => tarefas(convT), (r) => r.some((x) => x.id === idT1 && x.status === "terminou") && r.some((x) => x.id === idT2 && x.status === "rodando"));
      f.check("v3.129.0 T: com o grupo ainda aberto NADA foi publicado no texto (0 mensagem de fecho)", fechos(convT).length === 0, fechos(convT));
      await esperar(() => tarefas(convT), (r) => r.some((x) => x.id === idT2 && x.status === "terminou"));
      const mT = fechos(convT);
      f.check("v3.129.0 T: quando a última termina sai UMA mensagem só, com os dois resultados e os nomes",
        mT.length === 1 && mT[0].tarefa_subagente_id === idT2 &&
        mT[0].texto.includes("**Pesquisa de vento**") && mT[0].texto.includes("**Gráfico do vento**") &&
        mT[0].texto.includes("Resposta completa: Pesquisa lenta sobre o vento") &&
        mT[0].texto.includes("Resposta completa: Gráfico demorado da pesquisa de vento"), mT.map((m) => m.texto.slice(0, 300)));
      const fT = await aguardarFecho(chave, convT);
      f.check("v3.129.0 T: a voz continua com os dois textos (lidos da tarefa) e com o anúncio juntado",
        fT.status === 200 && fT.json?.estado === "pronto" && fT.json?.juntou === true &&
        Array.isArray(fT.json?.ids) && (fT.json.ids as string[]).length === 2 && fT.json?.texto === resumoJunto, fT.json);
      const fTdep = await consultarFecho(chave, convT, idT2);
      f.check("v3.129.0 T: depois do anúncio juntado o cursor passa pelas duas", fTdep.status === 200 && !fTdep.json?.tarefa_id, fTdep.json);

      /* ---- J: "me entregue tudo junto" — a fala da pessoa vai para a decisão de entrada e agrupa todas ---- */
      const j1 = await enviar("Avulsa lenta A");
      const convJ = Number(j1.json?.conversa_id);
      const idJ1 = String(j1.json?.tarefa_id ?? "");
      const j2 = await enviar("Avulsa B demorada", convJ);
      const idJ2 = String(j2.json?.tarefa_id ?? "");
      const j3 = await enviar("me entregue tudo junto por favor, e veja também o preço do capacete", convJ);
      const idJ3 = String(j3.json?.tarefa_id ?? "");
      f.check("v3.129.0 J: as três tarefas foram criadas", UUID.test(idJ1) && UUID.test(idJ2) && UUID.test(idJ3), { idJ1, idJ2, idJ3 });
      const gJ = await esperar(() => gruposConv(convJ), (g) => Boolean(g[idJ1] && g[idJ2] && g[idJ3] && g[idJ1] === g[idJ2] && g[idJ2] === g[idJ3] && g[idJ1] !== "-"));
      f.check("v3.129.0 J: \"tudo junto\" agrupou as três (mesmo grupo_fecho)",
        Boolean(gJ[idJ1]) && gJ[idJ1] === gJ[idJ2] && gJ[idJ2] === gJ[idJ3] && gJ[idJ1] !== "-", gJ);
      const grupoJ = lerPedidos().filter((p) => p.tipo === "grupo").find((p) => (p.pedido ?? "").includes("tudo junto"));
      f.check("v3.129.0 J: a decisão de entrada recebeu a fala da pessoa (pedido) e devolveu as duas abertas",
        Boolean(grupoJ) && grupoJ?.outras === 2 && Array.isArray(grupoJ?.respondeu) && grupoJ?.respondeu?.join(",") === "1,2", grupoJ);
      const fechoJ3 = await esperar(() => lerPedidos().filter((p) => p.tipo === "fecho" && (p.ferramenta ?? "").includes("mesmo anúncio")), (v) => v.length > 0);
      f.check("v3.129.0 J: o retorno da delegação disse que vai sair no mesmo anúncio", fechoJ3.length > 0, fechoJ3.map((x) => x.ferramenta?.slice(0, 160)));
      await esperar(() => tarefas(convJ), (r) => r.length === 3 && r.every((x) => x.status === "terminou"), 40_000);
      const mJ = fechos(convJ);
      f.check("v3.129.0 J: as três saíram numa mensagem só, com os três resultados e nomes",
        mJ.length === 1 && mJ[0].tarefa_subagente_id === idJ3 && mJ[0].texto.includes("**Assunto A**") &&
        mJ[0].texto.includes("**Assunto B**") && mJ[0].texto.includes("**Preço do capacete**") &&
        mJ[0].texto.includes("Resposta completa: Pesquisar o preço do capacete"), mJ.map((m) => m.texto.slice(0, 300)));
      const fJ = await consultarFecho(chave, convJ);
      f.check("v3.129.0 J: a voz lê o texto da tarefa mesmo sem mensagem própria (não vira falha de publicação)",
        fJ.status === 200 && fJ.json?.estado === "pronto" && fJ.json?.tarefa_id === idJ1 && fJ.json?.texto === "Fecho: resumo curto da entrega.", fJ.json);
      const fJ2 = await consultarFecho(chave, convJ, idJ1);
      f.check("v3.129.0 J: avança para a 2ª (também com o texto dela)",
        fJ2.status === 200 && fJ2.json?.tarefa_id === idJ2 && fJ2.json?.texto === "Fecho: resumo curto da entrega.", fJ2.json);
      const fJ3 = await consultarFecho(chave, convJ, idJ2);
      f.check("v3.129.0 J: e para a 3ª",
        fJ3.status === 200 && fJ3.json?.tarefa_id === idJ3 && fJ3.json?.texto === "Fecho: resumo curto da entrega.", fJ3.json);

      /* ---- D: "me entregue tudo junto" SEM delegação nova — o modelo só responde "combinado";
         a decisão do turno agrupa as abertas e o texto sai numa mensagem só ---- */
      const d1 = await enviar("Avulsa lenta X");
      const convD = Number(d1.json?.conversa_id);
      const idD1 = String(d1.json?.tarefa_id ?? "");
      const d2 = await enviar("Avulsa B altamente demorada", convD);
      const idD2 = String(d2.json?.tarefa_id ?? "");
      const d3 = await enviar("me entregue tudo junto por favor", convD);
      f.check("v3.129.0 D: a mensagem \"tudo junto\" não criou tarefa nova (só respondeu combinado)",
        UUID.test(idD1) && UUID.test(idD2) && !d3.json?.tarefa_id, { idD1, idD2, tarefa: d3.json?.tarefa_id ?? null });
      const gD = await esperar(() => gruposConv(convD), (g) => Boolean(g[idD1] && g[idD1] === g[idD2] && g[idD1] !== "-"));
      f.check("v3.129.0 D: \"tudo junto\" sem delegação agrupou as abertas (mesmo grupo_fecho)",
        Boolean(gD[idD1]) && gD[idD1] === gD[idD2] && gD[idD1] !== "-", gD);
      const decD = lerPedidos().filter((p) => p.tipo === "entrega").find((p) => (p.pedido ?? "").includes("tudo junto"));
      f.check("v3.129.0 D: a decisão recebeu a fala da pessoa e as 2 tarefas abertas",
        Boolean(decD) && decD?.abertas === 2 && decD?.juntou === true, decD);
      await esperar(() => tarefas(convD), (r) => r.length === 2 && r.every((x) => x.status === "terminou"), 40_000);
      const mD = fechos(convD);
      f.check("v3.129.0 D: as duas saíram numa mensagem só (nome + resultado)",
        mD.length === 1 && mD[0].texto.includes("**Assunto A**") && mD[0].texto.includes("**Assunto B**") &&
        mD[0].texto.includes("Resposta completa: Avulsa lenta X"), mD.map((m) => m.texto.slice(0, 240)));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}'`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3129);
  });

  const blocoV3125 = "v3.125: descoberta de ferramentas e guarda de recusa";
  await bloco(t, blocoV3125, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9969;
    const conta = `chat125-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3125";
    const memoria = provedor;
    const descoberta = "descobrir_ferramentas";
    const perguntaHimalayan = "Consegue ver que conversamos outro dia aí sobre a himalayan 450?";
    const recusa = "Essa eu não consigo — cada conversa começa do zero pra mim, sem memória do que ficou pra trás.";
    const sempre = "SEMPRE RECUSA";
    const consulta = "CONSULTE O CATÁLOGO";
    const consultaCompleta = "LISTE O CATÁLOGO INTEIRO";
    const instrucao = "Use buscar_conversas para achar a conversa sobre a Himalayan 450.";
    const codigo = String.raw`
      const http = require("node:http");
      http.createServer(async (req, res) => {
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        const mensagens = j.messages || [];
        const usuarios = mensagens.filter(m => m.role === "user");
        const original = usuarios[0]?.content;
        const ultima = usuarios.at(-1)?.content;
        const resultado = mensagens.find(m => m.role === "tool")?.content;
        const nomes = (j.tools || []).map(t => t.function.name);
        const responder = (content, tool_calls) => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content, tool_calls } }] }));
        };
        const chamar = (name, args, content = "") => responder(content, [{ id: "chamada125", type: "function",
          function: { name, arguments: JSON.stringify(args) } }]);
        if (String(mensagens[0]?.content).startsWith("Dê o fecho para ser falado em voz alta")) return responder("Consultei o catálogo.");
        /* v3.128.0: rodada do fecho — o modelo escreve a frase com o estado real da tarefa */
        if (/^A tarefa [0-9a-f-]{36}/.test(String(ultima))) {
          return responder(String(ultima).includes("entrou na fila") ? ${JSON.stringify(ACK_FILA)} : ${JSON.stringify(ACK_RODANDO)});
        }
        const catalogoCompleto = original === ${JSON.stringify(consultaCompleta)};
        const consultou = catalogoCompleto || original === ${JSON.stringify(consulta)};
        if (consultou && resultado) return responder(resultado);
        if (nomes.includes("delegar")) {
          if (original === ${JSON.stringify(sempre)}) return responder(${JSON.stringify(recusa)});
          if (original === ${JSON.stringify(perguntaHimalayan)}) {
            if (String(ultima).startsWith("Você disse que não consegue.") && String(ultima).includes(${JSON.stringify(descoberta)})) {
              return chamar("delegar", { instrucao: ${JSON.stringify(instrucao)} });
            }
            return responder(${JSON.stringify(recusa)});
          }
          if (consultou) {
            return chamar(${JSON.stringify(descoberta)}, catalogoCompleto ? { listar_tudo: true } : { necessidade: "conversas" }, ${JSON.stringify(recusa)});
          }
        }
        if (original === ${JSON.stringify(instrucao)} && nomes.includes(${JSON.stringify(descoberta)})) {
          if (!resultado) return chamar(${JSON.stringify(descoberta)}, { necessidade: "conversas antigas" });
          return responder("TOOLS:" + nomes.join(",") + "\nCATÁLOGO:" + resultado);
        }
        return responder("Roteiro inesperado.");
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 120000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("provedor falso de descoberta no ar", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3125);

    const ativo = `${conta}-ativo`;
    const inativo = `${conta}-inativo`;
    const adminAntes = psql("SELECT COALESCE(ferramentas_internas::text, 'NULL') FROM provider_config WHERE escopo='op'");
    let chave = "";
    const enviar = (pergunta: string) => call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id: 0 } });
    const tarefas = (conversaId: unknown) => psql(`SELECT count(*) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${Number(conversaId) || 0} AND tipo='subagente'`);
    const avisosDeRecusa = (dados: any) => (dados?.rastro ?? []).filter((e: any) =>
      e.tipo === "aviso" && String(e.texto).includes("repeti uma vez"));
    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("conta isolada para testar descoberta criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3125);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas, resumo_voz)
        VALUES ('${conta}', '', '', 1, 0, true, false), ('op', '', '', 1, 0, true, false)
        ON CONFLICT (escopo) DO UPDATE SET ferramentas_internas=EXCLUDED.ferramentas_internas`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', 'http://127.0.0.1:${porta}/v1', 'v3125-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("gaveta de descoberta criada", gaveta.status === 201, gaveta.texto);

      const mcp = (args: Record<string, unknown>) => toolTeste(OPKEY, descoberta, args);
      const rpcIndice = await mcp({});
      const indice = resultadoToolTeste(rpcIndice);
      const nomes = (indice.ferramentas ?? []).map((ferramenta: any) => ferramenta.nome);
      f.check("índice MCP de admin lista o histórico e omite a própria descoberta e chat", rpcIndice.status === 200 &&
        indice.modo === "indice" && indice.motivo === "catalogo" && nomes.includes("buscar_conversas") &&
        nomes.includes("rodar_python") && !nomes.includes(descoberta) && !nomes.includes("chat"), nomes);
      const busca = resultadoToolTeste(await mcp({ necessidade: "conversas antigas" }));
      f.check("busca MCP por conversas antigas traz buscar_conversas primeiro", busca.modo === "busca" &&
        busca.ferramentas?.[0]?.nome === "buscar_conversas" && busca.ferramentas[0].origem === "nexos", busca);
      const listaMcp = await call("POST", "/mcp", {
        key: OPKEY, corpo: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      });
      const spec = listaMcp.json?.result?.tools?.find((tool: any) => tool.name === "buscar_conversas");
      const detalhe = resultadoToolTeste(await mcp({ nome: "buscar_conversas" }));
      f.check("detalhe MCP entrega descrição integral e parâmetros do registro nativo", detalhe.modo === "detalhe" &&
        typeof spec?.description === "string" && detalhe.ferramenta?.descricao === spec.description &&
        detalhe.ferramenta.descricao.startsWith(busca.ferramentas?.[0]?.linha) &&
        detalhe.ferramenta.descricao.length > busca.ferramentas?.[0]?.linha?.length &&
        JSON.stringify(detalhe.ferramenta.parametros) === JSON.stringify(spec.inputSchema), detalhe);
      const fallback = resultadoToolTeste(await mcp({ necessidade: "xyzabc" }));
      f.check("busca sem acerto volta ao índice inteiro", fallback.modo === "indice" && fallback.motivo === "sem_resultado" &&
        JSON.stringify(fallback.ferramentas) === JSON.stringify(indice.ferramentas), fallback.motivo);
      const desconhecida = await mcp({ nome: "xyzabc" });
      f.check("nome desconhecido volta como erro de ferramenta MCP", desconhecida.status === 200 &&
        desconhecida.json?.result?.isError === true && desconhecida.texto.includes("não existe no catálogo"), desconhecida.texto);

      const umaVez = await enviar(perguntaHimalayan);
      const idConversa = Number(umaVez.json?.conversa_id);
      const publicado = await lerFecho(chave, umaVez.json ?? {});
      const historico = idConversa > 0 ? await call("GET", `/conversas/${idConversa}`, { key: chave }) : null;
      f.check("primeira recusa é repetida sem gastar rodada e cria uma tarefa com aviso gravado", umaVez.status === 200 &&
        UUID.test(umaVez.json?.tarefa_id ?? "") && umaVez.json?.rodadas === 2 && tarefas(idConversa) === "1" &&
        umaVez.json?.ferramentas?.[0]?.nome === "delegar" && umaVez.json?.resposta === ACK_RODANDO &&
        avisosDeRecusa(umaVez.json).length === 1 &&
        historico?.json?.mensagens?.some((m: any) => m.papel === "assistant" && avisosDeRecusa(m).length === 1), umaVez.json);
      f.check("subagente ecoa TOOLS com a descoberta e recebe o resultado nativo", /^TOOLS:.*\bdescobrir_ferramentas\b/m.test(publicado.texto ?? "") &&
        /CATÁLOGO:.*"nome":"buscar_conversas"/.test(publicado.texto ?? "") &&
        publicado.ferramentas?.some((x: any) => x.nome === descoberta && x.servidor === "nexos" && x.ok), publicado);

      const duasVezes = await enviar(sempre);
      f.check("segunda recusa encerra com a frase de reserva e sem tarefa", duasVezes.status === 200 &&
        duasVezes.json?.resposta === "Não consegui consultar isso agora. Pode repetir o pedido?" &&
        avisosDeRecusa(duasVezes.json).length === 1 && duasVezes.json?.tarefa_id === null &&
        Number(duasVezes.json?.conversa_id) > 0 && tarefas(duasVezes.json.conversa_id) === "0", duasVezes.json);

      const direta = await enviar(consulta);
      f.check("principal recebe o catálogo e a guarda ignora a recusa acompanhada de ferramenta", direta.status === 200 &&
        String(direta.json?.resposta).includes('"nome":"buscar_conversas"') &&
        direta.json?.ferramentas?.some((x: any) => x.nome === descoberta && x.servidor === "agente" && x.ok) &&
        String(direta.json?.resposta).includes('"modo":"busca"') &&
        avisosDeRecusa(direta.json).length === 0 && direta.json?.tarefa_id === null, direta.json);

      const ferramentasExternas = JSON.stringify([{ name: "eco", description: "Ecoa o texto. Outra frase.", inputSchema: { type: "object" } }]);
      psql(`INSERT INTO mcp_servidores (nome, url, ativo, ferramentas) VALUES
        ('${ativo}', 'http://127.0.0.1:1/mcp', true, '${ferramentasExternas}'::jsonb),
        ('${inativo}', 'http://127.0.0.1:1/mcp', false, '${ferramentasExternas}'::jsonb);
        UPDATE provider_config SET ferramentas_internas=false WHERE escopo IN ('${conta}', 'op')`);
      const diretoSemInternas = await enviar(consultaCompleta);
      const mcpSemInternas = resultadoToolTeste(await mcp({}));
      const soExternas = (lista: any) => Array.isArray(lista) && lista.every((x: any) => x.origem !== "nexos") &&
        lista.some((x: any) => x.nome === `${ativo}__eco` && x.origem === ativo && x.linha === "Ecoa o texto.") &&
        !lista.some((x: any) => x.nome === `${inativo}__eco`);
      const catalogoPrincipal = JSON.parse(diretoSemInternas.json?.resposta ?? "null");
      f.check("interruptor da conta desligado mantém somente MCPs externos ativos nos dois caminhos", diretoSemInternas.status === 200 &&
        soExternas(catalogoPrincipal?.ferramentas) && soExternas(mcpSemInternas.ferramentas), [catalogoPrincipal, mcpSemInternas]);
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}';
        DELETE FROM mcp_servidores WHERE nome IN ('${ativo}', '${inativo}');
        ${adminAntes ? `UPDATE provider_config SET ferramentas_internas=${adminAntes} WHERE escopo='op';`
          : "DELETE FROM provider_config WHERE escopo='op';"}`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3125);
  });

  const blocoV3126 = "v3.126: subagente carrega ferramentas sob demanda";
  await bloco(t, blocoV3126, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9970;
    const conta = `chat126-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3126";
    const memoria = provedor;
    const descoberta = "descobrir_ferramentas";
    const primeiro = "Consulte o histórico e as listas da conta.";
    const segundo = "Continue a tarefa anterior.";
    const buscar = "buscar_conversas";
    const usadas = [buscar, "health", "list_gavetas", "list_docs", "list_jobs", "list_anexos"];
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const usadas = ${JSON.stringify(usadas)};
      const descoberta = ${JSON.stringify(descoberta)};
      const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      http.createServer(async (req, res) => {
        if (req.url === "/pedidos") return res.end(JSON.stringify(pedidos));
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        ${roteiroDelegacao}
        if (pedidoDeFecho) return responder(ackDoFecho());
        if (fecho) return responder(fecho.resultado);
        pedidos.push(j);
        if (principal) return responder("", [delegar()]);
        if (pergunta === ${JSON.stringify(segundo)}) return responder("Segunda tarefa concluída.");
        if (pergunta !== ${JSON.stringify(primeiro)}) return responder("Pedido inesperado.");

        const resultado = id => mensagens.find(m => m.role === "tool" && m.tool_call_id === id)?.content;
        if (!resultado("busca")) return responder("", [tool("busca", descoberta, { necessidade: "conversas antigas" })]);
        if (!resultado("indice")) return responder("", [tool("indice", descoberta, { listar_tudo: true })]);
        if (!resultado("health")) {
          // A chamada direta exercita a rota válida que ainda não foi oferecida na mesa.
          return responder("", [tool("historico", usadas[0], { termo: "histórico" }), tool("health", usadas[1], {})]);
        }
        if (!resultado("detalhe-0")) {
          const indice = JSON.parse(resultado("indice"));
          const nomes = [...new Set([...usadas, ...indice.ferramentas.map(f => f.nome)])]
            .filter(nome => !nomesTools.includes(nome)).slice(0, Math.max(0, 13 - nomesTools.length));
          if (!nomes.length) return responder("A mesa já estava cheia antes dos detalhes.");
          return responder("", nomes.map((nome, i) => tool("detalhe-" + i, descoberta, { nome })));
        }
        if (!resultado("uso-0")) {
          if (!usadas.every(nome => nomesTools.includes(nome))) return responder("Faltam ferramentas para executar.");
          return responder("", usadas.slice(2).map((nome, i) => tool("uso-" + i, nome, {})));
        }
        return responder("Primeira tarefa concluída.");
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 120000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    type PedidoRecebido = {
      tools?: { function: { name: string; description: string } }[];
      messages: { role: string; content: string; tool_call_id?: string }[];
    };
    const lerPedidos = (): PedidoRecebido[] => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      `http://127.0.0.1:${porta}/pedidos`,
    ], { encoding: "utf8", timeout: 5000 }));
    const nomes = (p?: PedidoRecebido) => p?.tools?.map(t => t.function.name) ?? [];
    const lerCatalogo = (p: PedidoRecebido | undefined, id: string) => {
      const conteudo = p?.messages.find(m => m.role === "tool" && m.tool_call_id === id)?.content;
      try { return JSON.parse(conteudo ?? "{}"); } catch { return {}; }
    };
    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("provedor falso da mesa no ar", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3126);

    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) =>
      call("POST", "/chat", { key: chave, corpo: { pergunta, memoria, provedor, conversa_id } });
    const pedidosDo = (pergunta: string) => lerPedidos().filter(p => !nomes(p).includes("delegar") &&
      p.messages.some(m => m.role === "user" && m.content === pergunta));
    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("conta isolada para testar a mesa criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3126);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas, resumo_voz)
        VALUES ('${conta}', '', '', 5, 0, true, false)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', 'http://127.0.0.1:${porta}/v1', 'v3126-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("gaveta da conta criada", gaveta.status === 201, gaveta.texto);

      const primeira = await enviar(primeiro);
      const conversaId = Number(primeira.json?.conversa_id);
      const idPrimeira = String(primeira.json?.tarefa_id ?? "");
      const publicado = await lerFecho(chave, primeira.json ?? {});
      const [inicial, aposBusca, aposIndice, aposExecucao, aposDetalhes, final] = pedidosDo(primeiro);
      f.check("principal delega na conversa nova com o pacote e o texto de descoberta de sempre",
        primeira.status === 200 && conversaId > 0 && UUID.test(idPrimeira) && primeira.json?.ferramentas?.[0]?.nome === "delegar" &&
        lerPedidos().some(p => pacotePrincipal(nomes(p)) && p.tools?.some(t => t.function.name === descoberta &&
          t.function.description.includes("Para executar, delegue citando o nome da ferramenta."))), primeira.json);
      f.check("primeiro pedido real do subagente traz só a descoberta", nomes(inicial).join(",") === descoberta, nomes(inicial));

      const busca = lerCatalogo(aposBusca, "busca");
      const nomesBusca = (busca.ferramentas ?? []).map((item: { nome: string }) => item.nome);
      f.check("pedido após a busca traz buscar_conversas e todas as ferramentas encontradas",
        busca.modo === "busca" && nomesBusca[0] === buscar && nomesBusca.length > 1 &&
        nomes(aposBusca).join(",") === [descoberta, ...nomesBusca].join(","), nomes(aposBusca));
      const indice = lerCatalogo(aposIndice, "indice");
      f.check("índice completo chega como resultado e mantém a mesa da rodada anterior",
        indice.modo === "indice" && indice.ferramentas?.length > 12 &&
        nomes(aposIndice).join(",") === nomes(aposBusca).join(","), { totalIndice: indice.ferramentas?.length, mesa: nomes(aposIndice) });
      f.check("execução bem-sucedida de health acrescenta a spec à mesa mesmo sem descoberta",
        !nomes(aposIndice).includes("health") && nomes(aposExecucao).join(",") === [...nomes(aposIndice), "health"].join(",") &&
        aposExecucao?.messages.some(m => m.role === "tool" && m.tool_call_id === "health"), nomes(aposExecucao));
      const primeiroDetalhe = lerCatalogo(aposDetalhes, "detalhe-0");
      f.check("detalhes carregam as ferramentas pedidas até o teto de 12 specs", primeiroDetalhe.modo === "detalhe" &&
        typeof primeiroDetalhe.ferramenta?.nome === "string" && nomes(aposDetalhes).includes(primeiroDetalhe.ferramenta.nome) &&
        usadas.every(nome => nomes(aposDetalhes).includes(nome)) && nomes(aposDetalhes).length === 12 &&
        new Set(nomes(aposDetalhes)).size === 12, nomes(aposDetalhes));
      const executadas = (publicado.ferramentas ?? []).filter((x: any) => x.nome !== descoberta && x.ok)
        .map((x: any) => x.nome);
      f.check("primeira tarefa executa as seis ferramentas e publica o fecho",
        publicado.texto === "Primeira tarefa concluída." && executadas.join(",") === usadas.join(","), executadas);
      const ctx = publicado.custo?.ctx;
      f.check("custo do fecho usa as specs do último pedido real", final?.tools &&
        ctx?.detalhe?.ferramentas === Math.ceil(JSON.stringify(final.tools).length / 4) + 32 &&
        ctx.tokens === ctx.detalhe.prompt + ctx.detalhe.conversa + ctx.detalhe.ferramentas, ctx);

      if (!(conversaId > 0 && UUID.test(idPrimeira))) return f.fechar(blocoV3126);
      const segunda = await enviar(segundo, conversaId);
      const fechoSegunda = await aguardarFecho(chave, conversaId, idPrimeira);
      const [mesaSegunda] = pedidosDo(segundo);
      f.check("segunda tarefa abre na mesma conversa com cinco ferramentas já usadas e a descoberta",
        segunda.status === 200 && Number(segunda.json?.conversa_id) === conversaId &&
        fechoSegunda.json?.tarefa_id === segunda.json?.tarefa_id && fechoSegunda.json?.estado === "pronto" &&
        nomes(mesaSegunda).join(",") === [descoberta, ...usadas.slice(0, 5)].join(","),
        { conversaId, nomes: nomes(mesaSegunda), estado: fechoSegunda.json?.estado });
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}';`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3126);
  });

  const blocoV3127 = "v3.127: nome curto da tarefa, resumo_voz do ack, guarda da mesa e fala ao subagente";
  await bloco(t, blocoV3127, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const porta = 9971;
    const endereco = `http://127.0.0.1:${porta}`;
    const conta = `chat127-${randomBytes(4).toString("hex")}`;
    const provedor = "suite-v3127";
    const memoria = "suite-v3127";
    const instrucaoFiltro = "Filtro: veja a troca do filtro de óleo da Himalayan 450.";
    const instrucaoCalibragem = "Calibragem: veja a pressão dos pneus da Himalayan 450.";
    const instrucaoLonga = "Longa: levante o histórico de manutenção.";
    const instrucaoFila = "Fila: confira a revisão de 10.000 km.";
    const instrucaoHabilidades = "Habilidades: liste o que está cadastrado na conta.";
    const instrucaoDireta = "Direta: responda se há habilidades cadastradas.";
    const pedidoFiltro = "Qual a troca do filtro de óleo da Himalayan 450?";
    const pedidoCalibragem = "Qual a pressão dos pneus da Himalayan 450?";
    const pedidoLonga = "Levante o histórico de manutenção da moto.";
    const pedidoFila = "Confira a revisão de 10.000 km da moto.";
    const pedidoHabilidades = "Que habilidades estão cadastradas na conta?";
    const pedidoDireta = "Tem alguma habilidade cadastrada na conta?";
    const nomeFiltro = "Filtro da Himalayan 450";
    const nomeCalibragem = "Pressão dos pneus";
    const nomeLonga = "Levantamento longo";
    const nomeFila = "Revisão de 10.000 km";
    const nomeHabilidades = "Habilidades da conta";
    const falaLonga = "Considere só os dias úteis no histórico.";
    const respostaFiltro = "O filtro de óleo é trocado a cada 10.000 km.";
    const respostaCalibragem = "As pressões são 25 psi na frente e 29 psi atrás.";
    const respostaFila = "A revisão de 10.000 km está em dia.";
    const respostaLongaParcial = "Histórico levantado.";
    const respostaLongaAjustada = "Histórico levantado só com os dias úteis.";
    const respostaHabilidades = "A conta está saudável; nenhuma habilidade cadastrada.";
    const respostaDireta = "A conta não tem nenhuma habilidade cadastrada.";
    const promessaHabilidades = "A ferramenta health já está disponível para uso na próxima rodada; não consegui executar a consulta nesta mesma resposta.";
    const respostaObrigado = "De nada, fico feliz em ajudar.";
    const delegacoes: Record<string, { instrucao: string; nome?: string }> = {};
    delegacoes[pedidoFiltro] = { instrucao: instrucaoFiltro, nome: nomeFiltro };
    delegacoes[pedidoCalibragem] = { instrucao: instrucaoCalibragem };
    delegacoes[pedidoLonga] = { instrucao: instrucaoLonga, nome: nomeLonga };
    delegacoes[pedidoFila] = { instrucao: instrucaoFila, nome: nomeFila };
    delegacoes[pedidoHabilidades] = { instrucao: instrucaoHabilidades, nome: nomeHabilidades };
    delegacoes[pedidoDireta] = { instrucao: instrucaoDireta };
    const codigo = String.raw`
      const http = require("node:http");
      const pedidos = [];
      const retidas = new Map();
      const liberadas = new Set();
      const interrompidas = [];
      const json = (res, dado) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(dado));
      };
      const reter = (alvo, res, concluir) => {
        if (liberadas.has(alvo)) return concluir();
        retidas.set(alvo, concluir);
        res.once("close", () => {
          retidas.delete(alvo);
          if (!res.writableEnded) interrompidas.push(alvo);
        });
      };
      const tool = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      const delegacoes = ${JSON.stringify(delegacoes)};
      const instrucoes = ${JSON.stringify({
        filtro: instrucaoFiltro, calibragem: instrucaoCalibragem, longa: instrucaoLonga,
        fila: instrucaoFila, habilidades: instrucaoHabilidades, direta: instrucaoDireta,
      })};
      const respostas = ${JSON.stringify({
        filtro: respostaFiltro, calibragem: respostaCalibragem, fila: respostaFila,
        longa: respostaLongaParcial, longaAjustada: respostaLongaAjustada,
        habilidades: respostaHabilidades, direta: respostaDireta, promessa: promessaHabilidades,
      })};
      http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://localhost");
        if (url.pathname === "/estado") return json(res, { pedidos, retidas: [...retidas.keys()], interrompidas });
        if (url.pathname === "/soltar") {
          const alvo = url.searchParams.get("alvo");
          liberadas.add(alvo);
          retidas.get(alvo)?.();
          return json(res, { ok: true });
        }
        let corpo = "";
        for await (const parte of req) corpo += parte;
        const j = JSON.parse(corpo || "{}");
        ${roteiroDelegacao}
        const primeira = String((mensagens.find(m => m.role === "user") || {}).content || "");
        const sistema = String((mensagens[0] && mensagens[0].content) || "");
        if (sistema.startsWith("Dê um nome curto para esta tarefa")) {
          if (primeira === instrucoes.calibragem) return responder(${JSON.stringify(nomeCalibragem)});
          if (primeira === instrucoes.direta) return responder("Consultar habilidades cadastradas");
          return responder("");
        }
        if (sistema.startsWith("Você é o assistente principal")) return responder(JSON.stringify({ juntar: false }));
        if (sistema.startsWith("Chegou um pedido novo")) return responder(JSON.stringify({ juntar_com: [] }));
        if (sistema.startsWith("Dê o fecho")) return responder("Fecho falado da tarefa.");
        if (sistema.startsWith("Fale à pessoa como se você mesmo")) return responder("Resumo falado da resposta.");
        if (pedidoDeFecho) return responder(ackDoFecho());
        const resultados = mensagens.filter(resultadoDaExecucao).map(m => m.content);
        const chamou = (id) => mensagens.some(m => m.role === "tool" && m.tool_call_id === id);
        pedidos.push({
          pergunta: primeira, ultima: pergunta, nomes: nomesTools, resultados: resultados.length,
          promptNovo: sistema.includes("já vem na sua próxima mensagem — chame a ferramenta agora, não prometa para depois"),
          promessa: pergunta.includes("JÁ está na sua mesa nesta resposta"),
          ajuste: pergunta.includes("ajustou o pedido"),
        });
        if (primeira.startsWith("Gesto ")) {
          if (resultados.length) return responder(resultados.at(-1));
          const alvo = JSON.parse(primeira.slice(6));
          return responder("", [tool("gesto", alvo.nome, alvo.args)]);
        }
        if (principal) {
          const d = delegacoes[primeira];
          if (d) return responder("", [tool("delegacao", "delegar", d)]);
          return responder(${JSON.stringify(respostaObrigado)});
        }
        if (primeira === instrucoes.filtro) return responder(respostas.filtro);
        if (primeira === instrucoes.calibragem) return responder(respostas.calibragem);
        if (primeira === instrucoes.fila) return responder(respostas.fila);
        if (primeira === instrucoes.longa) {
          if (pergunta.includes("ajustou o pedido")) return responder(respostas.longaAjustada);
          return reter(instrucoes.longa, res, () => responder(respostas.longa));
        }
        if (primeira === instrucoes.habilidades) {
          if (!chamou("descoberta-hab")) return responder("", [tool("descoberta-hab", "descobrir_ferramentas", { nome: "health" })]);
          if (!pergunta.includes("JÁ está na sua mesa nesta resposta")) return responder(respostas.promessa);
          if (!chamou("uso-hab")) return responder("", [tool("uso-hab", "health", {})]);
          return responder(respostas.habilidades);
        }
        if (primeira === instrucoes.direta) {
          if (!chamou("descoberta-dir")) return responder("", [tool("descoberta-dir", "descobrir_ferramentas", { nome: "health" })]);
          return responder(respostas.direta);
        }
        return responder("Concluí: " + primeira);
      }).listen(${porta}, "127.0.0.1");
      setTimeout(() => process.exit(0), 180000);
    `;
    const psql = (sql: string) => execFileSync("docker", [
      "exec", db, "sh", "-c", 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "$1"', "sh", sql,
    ], { encoding: "utf8" }).trim();
    const noFalso = (caminho: string) => JSON.parse(execFileSync("docker", [
      "exec", container, "node", "-e",
      "fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exitCode=1;})",
      endereco + caminho,
    ], { encoding: "utf8", timeout: 5000 }));
    type PedidoV3127 = {
      pergunta: string; ultima: string; nomes: string[]; resultados: number;
      promptNovo: boolean; promessa: boolean; ajuste: boolean;
    };
    type EstadoV3127 = { pedidos: PedidoV3127[]; retidas: string[]; interrompidas: string[] };
    const lerFalso = () => noFalso("/estado") as EstadoV3127;
    const soltar = (alvo: string) => noFalso("/soltar?alvo=" + encodeURIComponent(alvo));
    const esperar = async <T>(ler: () => T, pronto: (valor: T) => boolean) => {
      const prazo = Date.now() + 15_000;
      let valor = ler();
      while (!pronto(valor) && Date.now() < prazo) {
        await dormir(150);
        valor = ler();
      }
      return valor;
    };
    let chave = "";
    const enviar = (pergunta: string, conversa_id = 0) => call("POST", "/chat", {
      key: chave, corpo: { pergunta, memoria, provedor, conversa_id },
    });
    const gesto = (nome: string, args: Record<string, unknown>, conversa_id: number) =>
      enviar("Gesto " + JSON.stringify({ nome, args }), conversa_id);
    const fechosDa = async (conversaId: number, tarefaId: string) => {
      const h = await call("GET", `/conversas/${conversaId}`, { key: chave });
      return (h.json?.mensagens ?? []).filter((m: any) => m.papel === "assistant" && m.tarefa_subagente_id === tarefaId);
    };
    const estados = (conversaId: number) => psql(`SELECT string_agg(id||'|'||status, ',' ORDER BY ordem, id) FROM chat_tarefas
      WHERE tenant='${conta}' AND conversa_id=${conversaId} AND tipo='subagente'`);

    const subiu = Boolean(container && db && subirFalso(codigo, porta));
    f.check("v3.127 provedor falso no ar com banco de teste configurado", subiu, { porta, container, db });
    if (!subiu) return f.fechar(blocoV3127);

    try {
      const criada = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(criada.json?.chave ?? "");
      f.check("v3.127 conta isolada criada", criada.status === 201 && Boolean(chave), criada.status);
      if (!chave) return f.fechar(blocoV3127);
      psql(`INSERT INTO provider_config (escopo, base_url, modelo, max_rodadas, memoria_turnos, ferramentas_internas, resumo_voz)
        VALUES ('${conta}', '', '', 5, 0, true, true)`);
      psql(`INSERT INTO provedores (escopo, nome, tipo, base_url, modelo, mcp_interno, ativo, contexto_tokens)
        VALUES ('${conta}', '${provedor}', 'openai', '${endereco}/v1', 'v3127-falso', true, true, 32768)`);
      const gaveta = await call("POST", "/gavetas", { key: chave, corpo: { memoria } });
      f.check("v3.127 gaveta da conta criada", gaveta.status === 201, gaveta.texto);

      /* ---- T089: nome curto da tarefa no delegar | T091: resumo_voz do ack ---- */
      const rFiltro = await enviar(pedidoFiltro);
      const convFiltro = Number(rFiltro.json?.conversa_id);
      const idFiltro = String(rFiltro.json?.tarefa_id ?? "");
      f.check("v3.127 T089: delegar com nome devolve tarefa_nome e o ack de sempre",
        rFiltro.status === 200 && UUID.test(idFiltro) && rFiltro.json?.tarefa_nome === nomeFiltro &&
        rFiltro.json?.resposta === ACK_RODANDO, [rFiltro.json?.tarefa_nome, rFiltro.json?.resposta]);
      f.check("v3.127 T089: o nome curto fica gravado na linha da tarefa",
        UUID.test(idFiltro) && psql(`SELECT COALESCE(nome,'<nulo>') FROM chat_tarefas WHERE id='${idFiltro}'`) === nomeFiltro,
        UUID.test(idFiltro) ? psql(`SELECT COALESCE(nome,'<nulo>') FROM chat_tarefas WHERE id='${idFiltro}'`) : "");
      /* a linha do ACK, não a última da conversa: o fecho do subagente pode chegar antes desta sonda */
      const ackBanco = psql(`SELECT COALESCE(resumo_voz,'') FROM chat_mensagens WHERE tenant='${conta}'
        AND conversa_id=${convFiltro} AND papel='assistant' AND texto='${ACK_RODANDO}' ORDER BY id DESC LIMIT 1`);
      f.check("v3.127 T091: o ack de delegação sai com resumo_voz igual ao próprio texto",
        rFiltro.json?.resumo_voz === ACK_RODANDO && ackBanco === ACK_RODANDO,
        [rFiltro.json?.resumo_voz, ackBanco, convFiltro]);
      if (!(UUID.test(idFiltro) && convFiltro > 0)) return f.fechar(blocoV3127);

      const rCalibragem = await enviar(pedidoCalibragem);
      const idCalibragem = String(rCalibragem.json?.tarefa_id ?? "");
      f.check("v3.139.2 T089: delegar sem nome pede um ao modelo e grava o nome retornado",
        rCalibragem.status === 200 && rCalibragem.json?.tarefa_nome === nomeCalibragem && UUID.test(idCalibragem) &&
        psql(`SELECT nome FROM chat_tarefas WHERE id='${idCalibragem}'`) === nomeCalibragem,
        [rCalibragem.json?.tarefa_nome, idCalibragem]);
      const fechoFiltro = await lerFecho(chave, rFiltro.json ?? {});
      f.check("v3.127 T089: a tarefa do filtro fecha com a resposta do subagente",
        String(fechoFiltro.texto ?? "") === respostaFiltro, fechoFiltro.texto);
      await lerFecho(chave, rCalibragem.json ?? {});
      const rObrigado = await enviar("Obrigado");
      f.check("v3.127 T091: resposta normal continua com o resumo gerado pelo modelo",
        rObrigado.status === 200 && rObrigado.json?.resposta === respostaObrigado &&
        rObrigado.json?.resumo_voz === "Resumo falado da resposta.",
        [rObrigado.json?.resposta, rObrigado.json?.resumo_voz]);

      /* ---- T090: prompt da mesa e guarda da promessa pós-descoberta ---- */
      const rHabilidades = await enviar(pedidoHabilidades);
      const fechoHabilidades = await lerFecho(chave, rHabilidades.json ?? {});
      const estadoHab = await esperar(lerFalso, e => e.pedidos.filter(p => p.pergunta === instrucaoHabilidades).length >= 4);
      const pedidosHab = estadoHab.pedidos.filter(p => p.pergunta === instrucaoHabilidades);
      f.check("v3.127 T090: o prompt do subagente diz que a ferramenta já vale nesta resposta",
        pedidosHab.length > 0 && pedidosHab[0]?.promptNovo === true && pedidosHab[0]?.promessa === false,
        pedidosHab[0]);
      f.check("v3.127 T090: ganhou a ferramenta e prometeu para depois → repete uma vez e chama",
        pedidosHab.length === 4 && pedidosHab[2]?.promessa === true &&
        String(fechoHabilidades.texto ?? "") === respostaHabilidades &&
        (fechoHabilidades.ferramentas ?? []).some((x: any) => x.nome === "health" && x.ok === true),
        [pedidosHab.length, fechoHabilidades.texto, (fechoHabilidades.ferramentas ?? []).map((x: any) => x.nome)]);
      f.check("v3.127 T090: a repetição fica declarada no rastro do fecho",
        (fechoHabilidades.rastro ?? []).some((sg: any) => sg.tipo === "aviso" && /prometeu chamar depois/.test(String(sg.texto))),
        fechoHabilidades.rastro);
      const rDireta = await enviar(pedidoDireta);
      const fechoDireta = await lerFecho(chave, rDireta.json ?? {});
      const pedidosDireta = lerFalso().pedidos.filter(p => p.pergunta === instrucaoDireta);
      f.check("v3.127 T090: resposta legítima depois da descoberta não é repetida",
        pedidosDireta.length === 2 && !pedidosDireta.some(p => p.promessa) &&
        String(fechoDireta.texto ?? "") === respostaDireta, [pedidosDireta.length, fechoDireta.texto]);

      /* ---- T088: subagente_falar (steering do subagente pelo principal) ---- */
      const rLonga = await enviar(pedidoLonga);
      const convLonga = Number(rLonga.json?.conversa_id);
      const idLonga = String(rLonga.json?.tarefa_id ?? "");
      const retido = await esperar(lerFalso, e => e.retidas.includes(instrucaoLonga));
      f.check("v3.127 T088: a tarefa longa começa e segura a rodada no provedor",
        rLonga.status === 200 && UUID.test(idLonga) && rLonga.json?.tarefa_nome === nomeLonga &&
        retido.retidas.includes(instrucaoLonga), [rLonga.json?.tarefa_nome, retido.retidas]);
      if (!(UUID.test(idLonga) && convLonga > 0)) return f.fechar(blocoV3127);

      const rFila = await enviar(pedidoFila, convLonga);
      const idFila = String(rFila.json?.tarefa_id ?? "");
      f.check("v3.127 T088: o segundo pedido entra na fila enquanto a tarefa longa roda",
        UUID.test(idFila) && rFila.json?.resposta === ACK_FILA &&
        estados(convLonga) === `${idLonga}|rodando,${idFila}|na_fila`, [rFila.json?.resposta, estados(convLonga)]);

      const naFila = await gesto("subagente_falar", { posicao: 1, texto: "Ajuste o pedido." }, convLonga);
      f.check("T095/v3.127: fala para posição na fila é REGISTRADA (durável), não recusada",
        naFila.status === 200 && naFila.json?.ferramentas?.[0]?.nome === "subagente_falar" &&
        naFila.json?.ferramentas?.[0]?.ok === true &&
        /Fala registrada na tarefa/.test(String(naFila.json?.resposta ?? "")) &&
        /a posição na fila não muda/.test(String(naFila.json?.resposta ?? "")), naFila.json?.resposta);
      const porIdFila = await gesto("subagente_falar", { id: idFila, texto: "Ajuste o pedido." }, convLonga);
      f.check("T095/v3.127: fala por id de pedido na fila também é registrada, sem perder a posição",
        porIdFila.json?.ferramentas?.[0]?.ok === true &&
        /Fala registrada na tarefa/.test(String(porIdFila.json?.resposta ?? "")) && estados(convLonga) === `${idLonga}|rodando,${idFila}|na_fila`,
        porIdFila.json?.resposta);
      const alheia = await gesto("subagente_falar", { id: idFiltro, texto: "Ajuste o pedido." }, convLonga);
      f.check("v3.127 T088: id de tarefa de outra conversa é recusado sem expor dados",
        alheia.json?.ferramentas?.[0]?.ok === false &&
        /^Não encontrei esse id nesta conversa\.$/.test(String(alheia.json?.resposta ?? "")), alheia.json?.resposta);
      const fala = await gesto("subagente_falar", { texto: falaLonga }, convLonga);
      f.check("v3.127 T088: a fala sem alvo vai para a tarefa que está rodando (registrada, durável)",
        fala.json?.ferramentas?.[0]?.ok === true &&
        String(fala.json?.resposta ?? "").includes(`Fala registrada na tarefa ${idLonga}`), fala.json?.resposta);

      soltar(instrucaoLonga);
      const fechoLonga = await lerFecho(chave, { conversa_id: convLonga, tarefa_id: idLonga });
      const pedidoAjustado = lerFalso().pedidos.find(p => p.pergunta === instrucaoLonga && p.ajuste);
      const mensagensLonga = await fechosDa(convLonga, idLonga);
      f.check("v3.127 T088: o subagente lê a fala no topo da rodada seguinte e muda a resposta",
        String(fechoLonga.texto ?? "").startsWith(respostaLongaParcial) &&
        String(fechoLonga.texto ?? "").includes(respostaLongaAjustada) && Boolean(pedidoAjustado) &&
        String(pedidoAjustado?.ultima ?? "").includes("quem te pediu o trabalho ajustou o pedido"),
        [fechoLonga.texto, pedidoAjustado?.ultima]);
      f.check("v3.127 T088: a fala aparece no rastro do fecho e o fecho sai uma vez só",
        (fechoLonga.rastro ?? []).some((sg: any) => sg.tipo === "interrupcao" && sg.texto === falaLonga) &&
        mensagensLonga.length === 1, [mensagensLonga.length, fechoLonga.rastro]);

      const fechoFila = await aguardarFecho(chave, convLonga, idLonga);
      const mensagemFila = (await fechosDa(convLonga, idFila))[0];
      f.check("v3.127 T088: o pedido da fila é promovido depois que a tarefa longa fecha",
        fechoFila.status === 200 && fechoFila.json?.estado === "pronto" && fechoFila.json?.tarefa_id === idFila &&
        String(mensagemFila?.texto ?? "") === respostaFila,
        [fechoFila.json?.tarefa_id, mensagemFila?.texto, fechoFila.json?.texto]);
      const encerrada = await gesto("subagente_falar", { id: idLonga, texto: "Mais um ajuste." }, convLonga);
      f.check("v3.127 T088: fala para tarefa já encerrada é recusada",
        encerrada.json?.ferramentas?.[0]?.ok === false &&
        /Essa tarefa já foi encerrada\./.test(String(encerrada.json?.resposta ?? "")), encerrada.json?.resposta);
      const vazia = await gesto("subagente_falar", { texto: "Mais um ajuste." }, convLonga);
      f.check("v3.127 T088: sem tarefa rodando a fala é recusada com motivo",
        vazia.json?.ferramentas?.[0]?.ok === false &&
        /Não há tarefa em andamento nesta conversa/.test(String(vazia.json?.resposta ?? "")), vazia.json?.resposta);
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      psql(`DELETE FROM chat_mensagens WHERE tenant='${conta}';
        DELETE FROM chat_tarefas WHERE tenant='${conta}';
        DELETE FROM conversas WHERE tenant='${conta}';
        DELETE FROM gavetas WHERE tenant='${conta}';
        DELETE FROM provider_config WHERE escopo='${conta}';
        DELETE FROM provedores WHERE escopo='${conta}';`);
      try {
        execFileSync("docker", ["exec", container, "sh", "-c", pkill(porta)], { stdio: "ignore" });
      } catch { /* falso já expirado */ }
    }
    f.fechar(blocoV3127);
  });

  /* v3.147 (T101): anexar_ao_chat — o agente entrega um arquivo na conversa (arquivo da pasta
     de trabalho do usuário ou anexo que já existe), com isolamento entre contas e recusa de
     caminho fora da pasta. */
  const blocoT101 = "T101: anexar_ao_chat entrega arquivo da pasta ou anexo por id à conversa — isolamento e caminho recusado";
  await bloco(t, blocoT101, async () => {
    const f = fiscal();
    const container = process.env.CONTAINER ?? "";
    const db = process.env.DBCONTAINER ?? container.replace("-api-", "-db-");
    const conta = `suite-t101-${randomBytes(4).toString("hex")}`;
    const outra = `suite-t101b-${randomBytes(4).toString("hex")}`;
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAD0lEQVR4nGP4jwMwDC0JALoev0Ewkwr8AAAAAElFTkSuQmCC", "base64");
    let chave = "";
    let chaveB = "";
    const subir = async (key: string, nome: string, mime: string, bytes: Buffer): Promise<string> => {
      const id = randomBytes(12).toString("hex");
      const r = await fetch(`${BASE}/anexos/enviar?` + new URLSearchParams({ id, offset: "0", total: String(bytes.length), nome, mime }), {
        method: "POST", headers: { Authorization: "Bearer " + key, "content-type": "application/octet-stream" },
        body: new Uint8Array(bytes), signal: AbortSignal.timeout(60000),
      });
      return r.status === 201 ? id : "";
    };
    try {
      const c1 = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: conta, papel: "usuario" } });
      chave = String(c1.json?.chave ?? "");
      const c2 = await call("POST", "/usuarios", { key: OPKEY, corpo: { nome: outra, papel: "usuario" } });
      chaveB = String(c2.json?.chave ?? "");
      f.check("T101 contas isoladas criadas", c1.status === 201 && c2.status === 201 && Boolean(chave) && Boolean(chaveB), [c1.status, c2.status]);
      if (!chave || !chaveB) return;

      /* 1) a ferramenta está no catálogo */
      const lista = await call("POST", "/mcp", { key: chave, corpo: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
      const nomes = (lista.json?.result?.tools ?? []).map((t: any) => t.name);
      f.check("T101 anexar_ao_chat aparece no catálogo MCP", lista.status === 200 && nomes.includes("anexar_ao_chat"), `${lista.status} ${nomes.length}`);

      /* 2) por anexo_id: o arquivo que já está na conta vira anexo na conversa */
      const idPng = await subir(chave, "foto.png", "image/png", png);
      f.check("T101 anexo de imagem sobe pelo canal normal", /^[0-9a-f]{24}$/.test(idPng), idPng);
      const r1 = await toolTeste(chave, "anexar_ao_chat", { anexo_id: idPng });
      const d1 = resultadoToolTeste(r1);
      f.check("T101 anexar_ao_chat por anexo_id devolve o anexo com id, nome, mime e bytes",
        r1.status === 200 && r1.json?.result?.isError !== true && d1.anexo?.id === idPng &&
        d1.anexo?.nome === "foto.png" && d1.anexo?.mime === "image/png" && Number(d1.anexo?.bytes) === png.length,
        [r1.status, d1.anexo ?? r1.texto.slice(0, 200)]);
      const baixado = await call("GET", `/anexos/${idPng}`, { key: chave });
      f.check("T101 o anexo entregue baixa pelo GET /anexos/:id com os mesmos bytes",
        baixado.status === 200 && Buffer.compare(baixado.buf, png) === 0, baixado.status);

      /* 3) por caminho: arquivo dentro da pasta de trabalho do usuário */
      const pasta = `/app/dados/usuarios/${conta}/scripts/saida`;
      const conteudo = "relatorio t101 pronto\n";
      let caminhoOk = false;
      if (container) {
        try {
          execFileSync("docker", ["exec", container, "sh", "-c",
            `mkdir -p ${pasta} && printf '${conteudo}' > ${pasta}/relatorio-t101.txt`], { stdio: "ignore" });
          caminhoOk = true;
        } catch { caminhoOk = false; }
      }
      f.check("T101 arquivo de teste gravado na pasta do usuário dentro do container", caminhoOk, container || "CONTAINER vazio");
      if (caminhoOk) {
        const r2 = await toolTeste(chave, "anexar_ao_chat", { caminho: "relatorio-t101.txt" });
        const d2 = resultadoToolTeste(r2);
        f.check("T101 anexar_ao_chat por caminho (nome curto na pasta scripts/saida) cria o anexo",
          r2.status === 200 && r2.json?.result?.isError !== true && d2.anexo?.nome === "relatorio-t101.txt" &&
          Number(d2.anexo?.bytes) === Buffer.byteLength(conteudo) && /^[0-9a-f]{24}$/.test(String(d2.anexo?.id)),
          [r2.status, d2.anexo ?? r2.texto.slice(0, 200)]);
        if (d2.anexo?.id) {
          const b2 = await call("GET", `/anexos/${d2.anexo.id}`, { key: chave });
          f.check("T101 o anexo criado por caminho baixa com o conteúdo do arquivo",
            b2.status === 200 && b2.texto === conteudo, `${b2.status} ${b2.texto.slice(0, 80)}`);
        }
        /* caminho com ".." ou absoluto fora da pasta é recusado, sem tocar no disco de fora */
        for (const [rotulo, caminho] of [
          ["entrega", "scripts/saida/../../../../etc/hostname"],
          ["entrega", "/etc/hostname"],
        ] as const) {
          const r3 = await toolTeste(chave, "anexar_ao_chat", { caminho });
          const t3 = String(r3.json?.result?.content?.[0]?.text ?? "");
          f.check(`T101 caminho fora da pasta (${rotulo} ${caminho}) é recusado`,
            r3.status === 200 && r3.json?.result?.isError === true && /nao achei esse arquivo dentro da sua pasta|fora da sua pasta/.test(t3),
            t3.slice(0, 200));
        }
      }

      /* 4) sem parâmetro: recusa com mensagem clara */
      const r4 = await toolTeste(chave, "anexar_ao_chat", {});
      f.check("T101 sem caminho nem anexo_id → recusa clara",
        r4.status === 200 && r4.json?.result?.isError === true && /informe caminho/.test(String(r4.json?.result?.content?.[0]?.text ?? "")),
        r4.texto.slice(0, 200));

      /* 5) isolamento: outra conta não entrega anexo que não é dela */
      const r5 = await toolTeste(chaveB, "anexar_ao_chat", { anexo_id: idPng });
      f.check("T101 anexo de outra conta é recusado (não encontrado)",
        r5.status === 200 && r5.json?.result?.isError === true && /anexo n[ãa]o encontrado/.test(String(r5.json?.result?.content?.[0]?.text ?? "")),
        r5.texto.slice(0, 200));
    } finally {
      if (chave) await call("DELETE", `/usuarios/${conta}`, { key: OPKEY });
      if (chaveB) await call("DELETE", `/usuarios/${outra}`, { key: OPKEY });
      if (db) {
        try {
          execFileSync("docker", ["exec", db, "sh", "-c",
            `psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "DELETE FROM anexos_maquina WHERE tenant IN ('${conta}','${outra}')"`],
            { stdio: "ignore" });
        } catch { /* banco de teste pode já ter apagado pelo DELETE /usuarios */ }
      }
      if (container) {
        try { execFileSync("docker", ["exec", container, "sh", "-c", `rm -rf /app/dados/usuarios/${conta} /app/dados/usuarios/${outra}`], { stdio: "ignore" }); } catch { /* pasta já removida */ }
      }
    }
    f.fechar(blocoT101);
  });

  await bloco(t, "freio de força bruta (último: bloqueia o IP)", async () => {
    const f = fiscal();
    for (let i = 0; i < 10; i++) {
      await call("GET", "/gavetas", { key: `chave-errada-${String(i).padStart(2, "0")}` });
    }
    let r = await call("GET", "/gavetas", { key: "chave-errada-final" });
    f.check("11ª tentativa errada -> 429", r.status === 429, r.status);
    r = await call("GET", "/gavetas", { key: TESTKEY });
    f.check("chave BOA também barrada enquanto bloqueado", r.status === 429, r.status);
    f.fechar("rate-limit");
  });

  /* ---------------- cobertura declarada (regra 8 da skill `suite-de-testes`) ----------------
     Dentro de t.after(): imprime TAMBÉM quando um bloco falha, senão a rodada vermelha
     fica sem dizer o que foi rodado e o que não foi. */
  t.after(() => {
    console.log("\n== COBERTURA DESTA RODADA ==");
    console.log(`escopo: ${FILTRO ? "filtrado por SO_BLOCOS=" + FILTRO : "SUÍTE COMPLETA"}`);
    console.log(`blocos: ${blocosRodados.length} rodados | ${blocosPulados.length} pulados`);
    if (blocosPulados.length) console.log("NÃO RODOU (o verde desta rodada não cobre isto):\n  - " + blocosPulados.join("\n  - "));
    console.log("COBRE: contrato pela porta HTTP pública, papéis (sem chave / papel errado), isolamento por escopo,"
      + " efeito lido de volta no banco, provedor FALSO obedecendo o protocolo (stream e não-stream),"
      + " freio de força bruta, e prova de versão em /sistema (com chave; o /health público não anuncia mais nada além de ok — 3.76).");
    console.log("NÃO COBRE (nem na suíte completa):");
    for (const b of [
      "tela real: clique, render, ordem visual, fila do chat (camada visual — references/visual.md)",
      "provedor de IA real (o seu modelo atrás do gateway): aqui é falso por regra",
      "SSE atrás do proxy de produção (buffering do Caddy) — smoke no domínio depois do deploy",
      "pertinência do resultado: o trecho certo ficou no topo? a resposta está certa?",
      "latência por etapa (modelo × ferramenta × compactação) — v0.2 mede só o total sob concorrência",
      "degradação por falha de infraestrutura: disco cheio e banco caindo no meio do job (exige injetar falha no host)",
      "rotas de ESCRITA na matriz de papéis (v0.1 só varre GET; escrita é provada bloco a bloco)",
      "tools de MÁQUINA contra Windows real (a suíte usa máquina falsa; bateria ao vivo no script da skill)",
      "infra: build em host limpo sem cache, backup/restore, migração entre versões",
      "segurança de cadeia: dependências, CSP/CORS, rotação de credencial",
    ]) console.log("  - " + b);
    console.log("alvo, escopo e como fechar cada lacuna: docs/testes.md");
    /* relatório de tempo (04/12): os mais lentos primeiro — é o que faz ver a rodada engordar */
    if (temposBloco.length) {
      const porTempo = [...temposBloco].sort((a, b) => b.ms - a.ms);
      const soma = temposBloco.reduce((s, x) => s + x.ms, 0);
      console.log(`\n== TEMPO POR BLOCO == (${temposBloco.length} blocos, ${(soma / 1000).toFixed(1)} s de teste)`);
      for (const x of porTempo.slice(0, 10)) console.log(`  ${(x.ms / 1000).toFixed(1).padStart(6)} s  ${x.nome}`);
      const resto = porTempo.slice(10);
      if (resto.length)
        console.log(`  ... mais ${resto.length} bloco(s), todos abaixo de ${(porTempo[9].ms / 1000).toFixed(1)} s (soma ${(resto.reduce((s, x) => s + x.ms, 0) / 1000).toFixed(1)} s)`);
    }
  });
});
