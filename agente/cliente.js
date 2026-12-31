#!/usr/bin/env node
/*
 * Cliente de máquina — nexos v3.6 (túnel absorvido)
 *
 * Um arquivo, sem instalação: conecta no hub do nexos, recebe comandos e
 * executa NA MÁQUINA onde roda. Wire herdado do agent-tunel, tags intactas:
 *   cliente → servidor: {"token","host","os","user"}  (oi)
 *   servidor → cliente: {"cmd","rotulo","espera","bg"?}   (bg ausente = comportamento antigo)
 *   cliente → servidor: {"exit","stdout","stderr"}
 *   servidor → cliente: {"ack":"ok","token":<maquina>} | {"ack":"negado","motivo":...}
 *
 * Cores do longo prazo (decisão do dono 22/10):
 *  - o token de pareamento é de uso único: ao receber o token de máquina no
 *    ack, o cliente ADOTA, persiste (~/.nexos-maquina.json) e reconecta com
 *    ele — a suíte pegou exatamente esse defeito no cliente falso da primeira vez;
 *  - reconexão com backoff (400ms → 30s), heartbeat por ping do protocolo
 *    (o WebSocket nativo do Node responde pong sozinho), kill de ÁRVORE em timeout;
 *  - auto-update: compara a versão embutida com o /maquina/atualizacao e reconsulta
 *    em TODA conexão; se o servidor fala versão maior, mostra o progresso na TELA,
 *    baixa, troca e reabre em janela própria minimizada (no Windows o exe velho vira
 *    .old porque não se apaga arquivo em execução);
 *  - UM log só (nexos-cliente.log), memória de 30 dias: faxina no boot apaga linhas
 *    mais velhas e corta o topo se estourar 2 MB — sem arquivo .old de log.
 *
 * Uso:
 *   nexos-cliente-win.exe --token <token-da-tela>
 *   nexos-cliente-linux   --token ... [--host nome] [--url nexos.techupsistemas.com]
 *   MINIRAG_MAQUINA_URL / MINIRAG_MAQUINA_CONF sobrepõem os padrões.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream");
const { spawn, spawnSync } = require("node:child_process");

const EH_WIN = process.platform === "win32";
const VERSAO_CLIENTE = process.env.NEXOS_CLIENTE_VERSAO || process.env.MINIRAG_CLIENTE_VERSAO || "dev";
/* v3.100: versão do CLIENTE, separada da versão do PRODUTO (que é a acima, assada no build por
 * tabela). O auto-update obedece a este número — o servidor responde `versao_cliente` e
 * `agente/cliente.js` é o único lugar que o justifica. O carimbo do produto continua no aperto
 * de mão e na tela porque é o que o dono lê no painel. Sem este número embutido (rodar
 * `node cliente.js` no repo, ou binário mais velho que a própria mudança) o cliente cai no
 * comportamento antigo e compara a versão do produto, como sempre fez. */
const VERSAO_BUILD = process.env.NEXOS_CLIENTE_VERSAO_BUILD || "build-dev";

const argv = process.argv.slice(2);
function flag(nome, padrao) {
  const i = argv.indexOf("--" + nome);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : padrao;
}

/* ---------------- alvo ---------------- */
/* v3.47.2: a config oficial agora é .nexos-maquina.json. Quem já roda em campo tem
   .minirag-maquina.json com host/token — renomear sem migrar faria o cliente pedir
   pareamento de novo. Migra uma vez, no boot, antes de qualquer leitura. */
const CONF_NOVO = path.join(os.homedir(), ".nexos-maquina.json");
const CONF_ANTIGO = path.join(os.homedir(), ".minirag-maquina.json");
let confPath = flag("conf", process.env.NEXOS_MAQUINA_CONF || process.env.MINIRAG_MAQUINA_CONF || "");
if (!confPath) {
  if (!fs.existsSync(CONF_NOVO) && fs.existsSync(CONF_ANTIGO)) {
    try { fs.renameSync(CONF_ANTIGO, CONF_NOVO); } catch { try { fs.copyFileSync(CONF_ANTIGO, CONF_NOVO); } catch { /* segue com o antigo */ } }
  }
  confPath = CONF_NOVO;
}

/* v3.47.1: produção mora em nexos.techupsistemas.com. Quem já tem conf salva com o
   endereço antigo é migrado no boot — sem isso a máquina reconecta num host que não
   existe mais e fica offline sem dizer por quê. */
const URL_PADRAO = "https://nexos.techupsistemas.com";
const URL_ANTIGA = "minirag.techupsistemas.com";
const migrarUrl = (u) =>
  typeof u === "string" && u.includes(URL_ANTIGA) ? u.replace(URL_ANTIGA, "nexos.techupsistemas.com") : u;
const confSalva = lerConf();
let base = flag("url", process.env.NEXOS_MAQUINA_URL || process.env.MINIRAG_MAQUINA_URL || migrarUrl(confSalva.url) || URL_PADRAO);
if (!/^https?:/i.test(base)) base = "https://" + base;
if (confSalva.url && migrarUrl(confSalva.url) !== confSalva.url) {
  gravarConf({ ...confSalva, url: migrarUrl(confSalva.url) });
  log("conf: endereço antigo migrado para " + migrarUrl(confSalva.url));
}

const URL_WS = (() => {
  const u = new URL(base);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/maquina/ws";
  return u.toString();
})();
const host = flag("host", process.env.NEXOS_MAQUINA_HOST || process.env.MINIRAG_MAQUINA_HOST || os.hostname());

function lerConf() {
  try {
    return JSON.parse(fs.readFileSync(confPath, "utf8"));
  } catch {
    return {};
  }
}
function gravarConf(o) {
  try {
    fs.writeFileSync(confPath, JSON.stringify(o, null, 2));
  } catch (e) {
    log("aviso: não consegui guardar o token em " + confPath + " (" + e.message + ")");
  }
}

/* chave assada no proprio arquivo (v3.7): o painel cola {v:1,k:...}+len+MRQK no fim do exe */
function lerChaveEmbutida() {
  try {
    const fd = fs.openSync(process.execPath, "r");
    const st = fs.fstatSync(fd);
    const corte = Math.min(8192, st.size);
    const b = Buffer.alloc(corte);
    fs.readSync(fd, b, 0, corte, st.size - corte);
    fs.closeSync(fd);
    if (b.slice(-4).toString("ascii") !== "MRQK") return "";
    const len = b.readUInt32BE(b.length - 8);
    if (len <= 0 || len > corte - 8) return "";
    const o = JSON.parse(b.slice(b.length - 8 - len, b.length - 8).toString("utf8"));
    return o && o.v === 1 && typeof o.k === "string" ? o.k : "";
  } catch {
    return "";
  }
}

/* v3.99.0: cola a chave do cliente no fim de um ARQUIVO BAIXADO (o .novo do auto-update).
   O binário servido por /maquina/cliente/ é genérico — sem rodapé —, então quem atualizava
   perdia a chave em disco e a cópia para outra máquina deixava de ativar. Nunca escreve no
   exe EM EXECUÇÃO (o Windows não deixa): só no temporário, antes da troca. Se o arquivo já
   vier com rodapé, ele é removido antes de colar o novo. */
function assarChave(arquivo, chave) {
  if (!chave) return false;
  try {
    const fd = fs.openSync(arquivo, "r");
    const st = fs.fstatSync(fd);
    const corte = Math.min(8192, st.size);
    const b = Buffer.alloc(corte);
    fs.readSync(fd, b, 0, corte, st.size - corte);
    fs.closeSync(fd);
    let util = st.size;
    if (b.slice(-4).toString("ascii") === "MRQK") {
      const len = b.readUInt32BE(b.length - 8);
      if (len > 0 && len <= corte - 8) util = st.size - 8 - len;
    }
    const payload = Buffer.from(JSON.stringify({ v: 1, k: chave }), "utf8");
    const rodape = Buffer.alloc(8);
    rodape.writeUInt32BE(payload.length, 0);
    rodape.write("MRQK", 4, "ascii");
    fs.truncateSync(arquivo, util);
    fs.appendFileSync(arquivo, Buffer.concat([payload, rodape]));
    return true;
  } catch (e) {
    log("aviso: não consegui recolocar a chave no exe novo (" + e.message + ") — a cópia deste arquivo vai precisar de download");
    return false;
  }
}

let chaveEmbutida = "";
let tokenDoConf = false;
let token = flag("token", "");
if (!token) {
  const doConf = lerConf().token || "";
  if (doConf) { token = doConf; tokenDoConf = true; } // token adotado numa conexão anterior
}
/* v3.99.0: a chave do cliente (a colada no fim do exe baixado — vale 1 ano e serve para
   VÁRIAS máquinas) passa a morar TAMBÉM no conf. O motivo é o defeito medido em 08/12:
   o auto-update baixava o exe genérico, sem chave, e o arquivo em disco perdia a chave;
   a partir daí copiar o exe para outra máquina nunca mais ativava. Com a chave no conf,
   ela é recolada no arquivo novo antes da troca e o exe continua copiável. */
function chaveDoCliente() {
  return String(lerConf().chave || "") || lerChaveEmbutida();
}
if (!token) { chaveEmbutida = chaveDoCliente(); token = chaveEmbutida; }
let tentouChaveDepoisDoErro = false;
let negadoPermanente = false;

/* ---------------- console + arquivo de log (ao lado do exe, como o túnel) ---- */
let LOG_DIR = path.dirname(process.execPath); // SEA: o log nasce do lado do .exe
try {
  const sea = require("node:sea");
  if (!sea.isSea()) LOG_DIR = __dirname;     // desenvolvimento (node cliente.js): no repo
} catch {
  LOG_DIR = __dirname;
}
const LOG_PATH = path.join(LOG_DIR, "nexos-cliente.log");
/* v3.47.2: herda o log antigo na primeira subida — o histórico de reconexão do dono
   não pode sumir só porque o arquivo trocou de nome. */
try {
  const LOG_ANTIGO = path.join(LOG_DIR, "minirag-cliente.log");
  if (!fs.existsSync(LOG_PATH) && fs.existsSync(LOG_ANTIGO)) fs.renameSync(LOG_ANTIGO, LOG_PATH);
} catch { /* log é acessório: nunca derruba o boot */ }
let nivelBackoff = 0;
let escritasLog = 0;
/* v3.12: o log gira por TAMANHO também. Um laço de recusa do servidor enchia o
 * arquivo em minutos ("log gigante"), e o dono acabou apagando para trabalhar. */
function girarLogSeGrande() {
  if (++escritasLog % 200 !== 0) return;
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size < 2 * 1024 * 1024) return;
    try { fs.unlinkSync(LOG_PATH + ".1"); } catch { /* não existe */ }
    fs.renameSync(LOG_PATH, LOG_PATH + ".1");
  } catch { /* sem arquivo ainda */ }
}

function log(msg) {
  const linha = new Date().toISOString().slice(0, 19).replace("T", " ") + "  " + msg;
  console.log(linha);
  try {
    fs.appendFileSync(LOG_PATH, linha + "\n");
    girarLogSeGrande();
  } catch { /* sem disco de escrita? o console ainda salva a sessão */ }
  try { if (typeof ouvintes !== "undefined" && ouvintes.size) evocar({ tipo: "log", linha }); } catch { /* painel ainda nascendo */ }
}
function logTela(msg) {
  // só a tela: o log do arquivo é para o essencial (um arquivo só, cobrado 23/10)
  console.log(new Date().toISOString().slice(0, 19).replace("T", " ") + "  " + msg);
}
function faxinaLog() {
  // UM log apenas, 30 dias de memória: linhas mais velhas morrem no boot e, se o
  // arquivo estourar 2 MB, corta-se pelo começo (nunca renomeia para .old — o dono
  // vetou o segundo arquivo: "um log só para tomar conta de tudo"). Sem atalho por
  // tamanho: arquivo pequeno ainda pode guardar linha de 45 dias (pego pela sonda).
  try {
    try { fs.unlinkSync(LOG_PATH + ".old"); } catch { /* fósforo antigo sumiu do mapa */ }
    const corte = Date.now() - 30 * 864e5;
    const vivas = fs.readFileSync(LOG_PATH, "utf8").split("\n").filter((l) => {
      if (!l.trim()) return false;
      const t = Date.parse(l.slice(0, 19).replace(" ", "T") + "Z");
      return Number.isNaN(t) ? true : t >= corte; // linha sem data legível: fica
    });
    let texto = vivas.join("\n") + (vivas.length ? "\n" : "");
    if (Buffer.byteLength(texto) > 2_000_000) {
      const buf = Buffer.from(texto);
      let inicio = buf.length - 1_900_000;
      const nl = buf.indexOf(0x0a, inicio);
      if (nl > 0) inicio = nl + 1;
      texto = buf.subarray(inicio).toString("utf8");
    }
    fs.writeFileSync(LOG_PATH, texto);
  } catch { /* sem permissão: o log segue gravando sem faxina */ }
}

/* v3.54: saida de comando no Windows chega em cp850 (cmd.exe), nao UTF-8 — sem
   converter, "nao" vira "n\uFFFDo" e o texto mente. Tenta UTF-8 estrito primeiro
   (PowerShell moderno emite UTF-8) e so cai para cp850 quando os bytes nao formam
   UTF-8 valido. A tabela cobre 0x80..0xFF; 0x00..0x7F e ASCII. */
const TABELA_CP850 = [
  '\u00c7', '\u00fc', '\u00e9', '\u00e2', '\u00e4', '\u00e0', '\u00e5', '\u00e7', '\u00ea', '\u00eb', '\u00e8', '\u00ef', '\u00ee', '\u00ec', '\u00c4', '\u00c5',
  '\u00c9', '\u00e6', '\u00c6', '\u00f4', '\u00f6', '\u00f2', '\u00fb', '\u00f9', '\u00ff', '\u00d6', '\u00dc', '\u00f8', '\u00a3', '\u00d8', '\u00d7', '\u0192',
  '\u00e1', '\u00ed', '\u00f3', '\u00fa', '\u00f1', '\u00d1', '\u00aa', '\u00ba', '\u00bf', '\u00ae', '\u00ac', '\u00bd', '\u00bc', '\u00a1', '\u00ab', '\u00bb',
  '\u2591', '\u2592', '\u2593', '\u2502', '\u2524', '\u00c1', '\u00c2', '\u00c0', '\u00a9', '\u2563', '\u2551', '\u2557', '\u255d', '\u00a2', '\u00a5', '\u2510',
  '\u2514', '\u2534', '\u252c', '\u251c', '\u2500', '\u253c', '\u00e3', '\u00c3', '\u255a', '\u2554', '\u2569', '\u2566', '\u2560', '\u2550', '\u256c', '\u00a4',
  '\u00f0', '\u00d0', '\u00ca', '\u00cb', '\u00c8', '\u0131', '\u00cd', '\u00ce', '\u00cf', '\u2518', '\u250c', '\u2588', '\u2584', '\u00a6', '\u00cc', '\u2580',
  '\u00d3', '\u00df', '\u00d4', '\u00d2', '\u00f5', '\u00d5', '\u00b5', '\u00fe', '\u00de', '\u00da', '\u00db', '\u00d9', '\u00fd', '\u00dd', '\u00af', '\u00b4',
  '\u00ad', '\u00b1', '\u2017', '\u00be', '\u00b6', '\u00a7', '\u00f7', '\u00b8', '\u00b0', '\u00a8', '\u00b7', '\u00b9', '\u00b3', '\u00b2', '\u25a0', '\u00a0',
];
function textoWindows(buf) {
  if (!EH_WIN) return buf.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    let s = "";
    for (const byte of buf) s += byte < 0x80 ? String.fromCharCode(byte) : TABELA_CP850[byte - 0x80];
    return s;
  }
}

/* ---------------- execução de comando com kill de árvore ---------------- */
/* v3.39: `bg` — o processo nasce em grupo próprio com stdio ignorado e o cliente
   responde na hora com o PID. É o que permite subir servidor/modelo e o comando
   do servidor terminar sem matar o que estava rodando. */
function rodar(cmd, esperaSeg, bg) {
  if (bg) {
    return new Promise((resolve) => {
      try {
        const b = EH_WIN
          ? spawn("cmd.exe", ["/d", "/c", cmd], {
              detached: true,
              stdio: "ignore",
              windowsHide: true,
              windowsVerbatimArguments: true,
            })
          : spawn("/bin/sh", ["-c", cmd], { detached: true, stdio: "ignore" });
        b.unref();
        resolve({
          exit: 0,
          stdout: "INICIADO_PID=" + b.pid + "\n[background: solto do servidor, sem teto de tempo; a saida nao volta por aqui]",
          stderr: "",
        });
      } catch (e) {
        resolve({ exit: -1, stdout: "", stderr: "background: " + String((e && e.message) || e) });
      }
    });
  }
  return new Promise((resolve) => {
    /* Windows: `windowsVerbatimArguments` impede o Node de reescrever a linha.
       Sem ele o argumento com espaço era embrulhado em aspas e as aspas internas
       viravam \" — o cmd tratava `"echo oi"` como nome de programa (v3.39.1). */
    const filho = EH_WIN
      ? spawn("cmd.exe", ["/d", "/c", cmd], { windowsHide: true, windowsVerbatimArguments: true })
      : spawn("/bin/sh", ["-c", cmd], { detached: true }); // detached = grupo próprio; matamos o grupo
    /* v3.54: guarda BYTES e decodifica no fim (cp850 no Windows) — concatenar
       direto em string fazia o Buffer virar UTF-8 e "não" sair como "n\uFFFDo". */
    const partesOut = [];
    const partesErr = [];
    let bytesOut = 0;
    let bytesErr = 0;
    let stderr = "";
    let morto = false;
    let truncado = false;
    /* v3.43: teto de COLETA do cliente. Antes era 40.000 e matava a árvore sem
       resolver a Promise — o servidor via silêncio e culpava o timeout (leitura
       binária do print do dono morria em 53 s). Base64 de 6 MB cabe aqui. */
    const TETO_STDOUT = 8 * 1024 * 1024;
    const TETO_STDERR = 64 * 1024;
    const matarArvore = () => {
      morto = true;
      try {
        if (EH_WIN) spawn("taskkill", ["/T", "/F", "/PID", String(filho.pid)], { windowsHide: true });
        else process.kill(-filho.pid, "SIGKILL");
      } catch {
        try { filho.kill("SIGKILL"); } catch { /* já morreu */ }
      }
    };
    const teto = Math.max(1, Math.min(3600, Number(esperaSeg) || 30)) + 2; // servidor dá -124 em espera+8; aqui é a última barreira
    const rel = setTimeout(() => {
      matarArvore();
      stderr += "\n[cliente: mata-árvore após " + teto + "s]";
      resolve({
        exit: -124,
        stdout: textoWindows(Buffer.concat(partesOut)).slice(0, TETO_STDOUT),
        stderr: (textoWindows(Buffer.concat(partesErr)) + stderr).slice(0, TETO_STDERR),
        truncado,
      });
    }, teto * 1000);
    /* v3.43: o teto de coleta TRUNCA, não mata. Até a 3.42.1 passar de 40.000 chars
       chamava matarArvore(), que marcava morto=true e fazia o `close` retornar SEM
       resolver a Promise: o servidor esperava até estourar (-124) e lia como máquina
       muda. Era esse o "teto de ~39 KB do túnel" — nada a ver com o WebSocket.
       Agora coleta até 8 MB (base64 de ~6 MB), marca truncado=true e responde. */
    filho.stdout && filho.stdout.on("data", (b) => {
      const espaco = TETO_STDOUT - bytesOut;
      if (b.length > espaco) truncado = true;
      if (espaco === 0) return;
      const pedaco = b.subarray(0, espaco);
      partesOut.push(pedaco);
      bytesOut += pedaco.length;
    });
    filho.stderr && filho.stderr.on("data", (b) => {
      const espaco = TETO_STDERR - bytesErr;
      if (b.length > espaco) truncado = true;
      if (espaco === 0) return;
      const pedaco = b.subarray(0, espaco);
      partesErr.push(pedaco);
      bytesErr += pedaco.length;
    });
    filho.on("error", (e) => {
      clearTimeout(rel);
      resolve({ exit: -1, stdout: "", stderr: String(e.message || e) });
    });
    filho.on("close", (code) => {
      clearTimeout(rel);
      if (morto) return; // o timeout já resolveu com -124
      resolve({
        exit: code == null ? -9 : code,
        stdout: textoWindows(Buffer.concat(partesOut)).slice(0, TETO_STDOUT),
        stderr: (textoWindows(Buffer.concat(partesErr)) + stderr).slice(0, TETO_STDERR),
        truncado,
      });
    });
  });
}

/* ---------------- painel local do dono (só 127.0.0.1) ----------------
 * Interface amigável no navegador do próprio computador (pedido 23/10: "parece um
 * terminal; queria ver status e logs"). Nada de segredo na tela: o token nunca aparece. */
const PAINEL_PORTA = 48123;
const SEM_JANELA = argv.includes("--sem-janela"); // testes/uso sem tela: não abre janela e não sai com ela
let painelPorta = 0;
/* v3.138: presença da página do painel. A janela é um navegador à parte (`--app`): fechar
 * o X só derruba a página, e o agente seguia vivo e online (o "cliente travado" de 31/12).
 * Agora a página é a única testemunha: sem nenhuma aberta por 8 s, o cliente sai. */
let paginaAbriuEm = 0;   // epoch em que a última página do painel abriu (0 = nenhuma ainda)
let semPaginaDesde = 0;  // epoch em que o painel ficou sem nenhuma página aberta
let comandosEmCurso = 0; // comandos recebidos que ainda não responderam
const estado = {
  host,
  usuario: (() => { try { return os.userInfo().username; } catch { return "?"; } })(),
  so: process.platform + " " + os.release(),
  servidor: base,
  versao: VERSAO_CLIENTE,
  online: false,
  conectou_em: null,
  ultima_tentativa: null, // v3.13.1: quando o laço tentou por último (a tela mostra)
  negado: null,
  negado_local: false,
  atualizacao: null,
  /* v3.100: última vez que o auto-update CONFERIU (não quando baixou). A tela usa isto para
     dizer "conferido há Xs" em vez de mostrar barra de progresso de um download que não veio. */
  conferido_em: null,
  conferido_para: null,
  /* v3.100: resultado da última conferência de update, em campo próprio — a tela mostra
     "conferido, nada a baixar" sem ter que interpretar texto de log. */
  conferencia: null,
  comandos: [],
};
const ouvintes = new Set();
function evocar(ev) {
  const t = "data: " + JSON.stringify(ev) + "\n\n";
  for (const r of ouvintes) { try { r.write(t); } catch { ouvintes.delete(r); } }
}
function setOnline(v) {
  estado.online = v;
  estado.conectou_em = v ? new Date().toISOString() : null;
  if (!v) { estado.negado = null; estado.negado_local = false; }
  evocar({ tipo: "status", online: v, conectou_em: estado.conectou_em, negado: estado.negado, negado_local: estado.negado_local === true });
}
function setAtualizacao(patch) {
  estado.atualizacao = { de: VERSAO_CLIENTE, ...(estado.atualizacao || {}), ...patch };
  evocar({ tipo: "atualizacao", atualizacao: estado.atualizacao });
}
function registrarComando(rotulo, exit, bytes) {
  estado.comandos.unshift({ ts: new Date().toISOString(), rotulo, exit, bytes });
  if (estado.comandos.length > 50) estado.comandos.length = 50;
  evocar({ tipo: "comando", comando: estado.comandos[0] });
}
function tailLog(n) {
  try {
    return fs.readFileSync(LOG_PATH, "utf8").split("\n").filter(Boolean).slice(-n).join("\n");
  } catch { return ""; }
}
/* v3.138 — UMA porta de saída para o botão do painel, para o /api/sair de outro cliente e
 * para o vigia da janela. Se há comando rodando, espera a resposta sair antes de desligar
 * (sair no meio marcaria "sem resposta" no servidor). */
function sairAgora(motivo) {
  if (morrendo) return;
  morrendo = true;
  log(motivo);
  const fim = () => {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    fecharJanelasNexos();
    process.exit(0);
  };
  if (comandosEmCurso > 0) {
    log("esperando " + comandosEmCurso + " comando(s) em curso terminar antes de sair");
    const t = setInterval(() => { if (comandosEmCurso === 0) { clearInterval(t); fim(); } }, 200);
    setTimeout(() => { clearInterval(t); log("comando não terminou em 3 min — saindo assim mesmo"); fim(); }, 180000).unref?.();
    return;
  }
  setTimeout(fim, 250);
}

/* Fechou a janela (o X)? A página do painel é a única ligação — o SSE /evento cai e não
 * volta. Espera 8 s (um F5 não mata a máquina) e encerra. Só vale com janela: em
 * `--sem-janela` (teste, servidor sem tela) não há página nenhuma para vigiar. */
function vigiarJanela() {
  if (SEM_JANELA) return;
  setInterval(() => {
    if (morrendo || atualizando) return;
    if (!paginaAbriuEm) return; // nenhuma página abriu (navegador ausente / sem porta livre): nada a vigiar
    if (ouvintes.size > 0) { semPaginaDesde = 0; return; }
    if (!semPaginaDesde) { semPaginaDesde = Date.now(); return; }
    if (Date.now() - semPaginaDesde < 8000) return;
    sairAgora("a janela do painel foi fechada — encerrando o cliente; adeus");
  }, 1000).unref?.();
}

function iniciarPainel() {
  const semJanela = SEM_JANELA;
  const servidor = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/estado") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ ...estado, porta: painelPorta, conf: confPath, log: tailLog(80) }));
      return;
    }
    if (u.pathname === "/api/sair" && req.method === "POST") {
      // v3.13.1: porta de assunto. Só a própria máquina reacha isto (o painel escuta
      // em 127.0.0.1); é o cliente novo pedindo ao velho travado que desocupe a porta.
      // v3.138: `?tela=1` é o botão "Sair" do painel — o dono encerrando o cliente.
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ saindo: true }));
      sairAgora(u.searchParams.get("tela") === "1"
        ? "sair pedido no botão do painel — adeus"
        : "outro cliente desta máquina pediu para eu sair — ele vai assumir; adeus");
      return;
    }
    if (u.pathname === "/evento") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write("data: " + JSON.stringify({ tipo: "oi", estado: { ...estado, log: undefined } }) + "\n\n");
      paginaAbriuEm = Date.now();
      semPaginaDesde = 0;
      ouvintes.add(res);
      const ka = setInterval(() => { try { res.write(":ka\n\n"); } catch { /* fecha junto */ } }, 25000);
      res.on("close", () => { clearInterval(ka); ouvintes.delete(res); if (ouvintes.size === 0) semPaginaDesde = Date.now(); });
      return;
    }
    if (u.pathname === "/") {
      // v3.12.1: sem cache — o navegador abriu a página ANTIGA e ela ficava em "carregando…"
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
        pragma: "no-cache",
        expires: "0",
      });
      res.end(PAINEL_HTML);
      return;
    }
    res.writeHead(404); res.end("nao tem isso aqui");
  });
  const estadoNaPorta = (porta) => new Promise((ok) => {
    // v3.12: se já existe um cliente nesta porta, abrir OUTRA instância só confunde.
    // v3.13.1: mas "existe" ≠ "está vivo" — o zumbi do bug segurava a porta e fazia
    // o cliente novo se matar. Aqui eu PERGUNTO se aquele aí está conectado.
    const t = http.get({ host: "127.0.0.1", port: porta, path: "/api/estado", timeout: 1500 }, (r) => {
      let d = "";
      r.on("data", (c) => { d += c; });
      r.on("end", () => {
        /* só é "a mesma instalação" se o painel de lá usa o MESMO arquivo de config —
         * dois clientes apontando para configs diferentes são instâncias legítimas */
        try {
          const j = JSON.parse(d);
          ok(Boolean(j && j.versao && "online" in j && j.conf === confPath) ? j : null);
        } catch { ok(null); }
      });
    });
    t.on("timeout", () => { t.destroy(); ok(null); });
    t.on("error", () => ok(null));
  });
  // pede educadamente ao outro cliente (vivo, mas sem conexão) para ele sair e
  // liberar a porta. Nada de taskkill: é o próprio programa se desligando.
  const pedirParaSair = (porta) => new Promise((ok) => {
    const req = http.request({ host: "127.0.0.1", port: porta, path: "/api/sair", method: "POST", timeout: 1500 }, (r) => {
      r.resume(); r.on("end", () => ok(true));
    });
    req.on("timeout", () => { req.destroy(); ok(false); });
    req.on("error", () => ok(false));
    req.end();
  });
  const tenta = (porta, podeAssumir) => {
    servidor.once("error", async (e) => {
      if (e.code !== "EADDRINUSE") { log("painel local: " + e.code); return; }
      const vizinho = await estadoNaPorta(porta);
      if (vizinho && vizinho.online) {
        const url = "http://127.0.0.1:" + porta + "/?v=" + Date.now();
        log("já existe um cliente CONECTADO nesta máquina — abro a janela dele (http://127.0.0.1:" + porta + "/) e saio");
        if (!semJanela) { abrirJanela(url); setTimeout(() => process.exit(0), 1500); } else { setTimeout(() => process.exit(0), 200); }
        return;
      }
      if (vizinho && podeAssumir) {
        log("o cliente desta porta está VIVO, mas sem conexão (v" + vizinho.versao + ") — peço que ele saia e eu assumo");
        await pedirParaSair(porta);
        await new Promise((r) => setTimeout(r, 1200));
        servidor.removeAllListeners("error");
        tenta(porta, false); // uma vez só: se não liberar, sigo na próxima porta
        return;
      }
      if (porta < PAINEL_PORTA + 6) { log("painel: porta " + porta + " ocupada, tentando a próxima"); tenta(porta + 1, podeAssumir); }
      else log("painel: sem porta livre (até " + porta + ") — sigo só com a conexão, sem janela local");
    });
    servidor.listen(porta, "127.0.0.1", () => {
      painelPorta = porta;
      const url = "http://127.0.0.1:" + porta + "/?v=" + Date.now(); // endereço novo: o navegador não reaproveita a página velha
      log("painel local em http://127.0.0.1:" + porta + "/");
      if (!semJanela) abrirJanela(url);
    });
  };
  tenta(PAINEL_PORTA, true);
  vigiarJanela();
}
/* v3.11: UMA janela só. O programa deixou de ser "console + aba de navegador":
 * no Windows ele abre a página em MODO APLICATIVO (janela própria, sem abas, sem
 * barra de endereço) e o executável é compilado sem console. */
function acharNavegadorApp() {
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const la = process.env.LOCALAPPDATA || "";
  return [
    path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    la ? path.join(la, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean).find((c) => { try { return fs.existsSync(c); } catch { return false; } }) || "";
}

function abrirJanela(url) {
  if (!EH_WIN) {
    try { spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref(); } catch { /* sem navegador */ }
    return;
  }
  const navegador = acharNavegadorApp();
  if (navegador) {
    try {
      const perfil = path.join(path.dirname(confPath), ".nexos-janela");
      if (EH_WIN) fecharJanelasNexosSync();
      // v3.16.5: --disable-gpu — seguro e de graça para esta tela de texto/botões.
      // v3.16.6: windowsHide FORA daqui — A/B medido 24/10 na Noot: janela nascida com
      // SW_HIDE (windowsHide) fica preta (compositor sem primeiro paint); o MESMO
      // browser, nascido visível, vive. O exe é GUI (subsistema 2), não há console a esconder.
      const f = spawn(navegador, ["--app=" + url, "--window-size=700,560", "--disable-gpu", "--user-data-dir=" + perfil], { detached: true, stdio: "ignore" });
      f.on("error", () => abrirNavegadorPadrao(url));
      if (f.unref) f.unref();
      return;
    } catch { /* cai no padrão */ }
  }
  abrirNavegadorPadrao(url);
}

function abrirNavegadorPadrao(url) {
  // última alternativa: navegador do sistema (a página é a mesma)
  try {
    const f = EH_WIN
      ? spawn("cmd.exe", ["/d", "/c", "start", "", url], { windowsHide: true })
      : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    f.on("error", () => log("não consegui abrir a janela sozinho — abra " + url));
    if (!EH_WIN) f.unref();
  } catch { /* silencioso: o log já diz tudo */ }
}
/* v3.16.3: quando EU (cliente velho) saio — troca de update ou assumir de um novo —
 * fecho as janelas do painel que abre. A janela do Edge/Chrome --app é processo SEPARADO
 * de mim: se ficar viva, o dono vê DUAS telas depois da troca (a página congelada do
 * processo morto + a nova) — medido 24/10 na Noot. Mato só os processos com o MEU perfil
 * (.nexos-janela) na linha de comando; janelas normais do dono não são tocadas.
 * Fire-and-forget detached: o powershell termina o serviço mesmo depois do meu exit. */
function fecharJanelasNexosSync() {
  // v3.16.4: abrir janela SEMPRE em browser novo. Medido 24/10 na Noot: reabrir o exe
  // entrava no browser órfão do perfil (mesmo user-data-dir = um browser só) e herdava
  // o compositor quebrado dele — tela preta que reboot nenhum curava, porque a janela
  // nova nascia dentro do doente. Mato os browsers do MEU perfil e só então abro.
  // v3.16.9: guarda de idade — só mato processos com mais de 5 s de vida. O expurgo
  // atrasado do cliente VELHO (kill assíncrono na saída) alcançava o browser RECÉM-nascido
  // do cliente novo e matava só os render dele: quadro de janela vivo, corpo preto
  // (print np13 da Noot, 24/10). Browser recém-nascido é intocável; fantasma velho morre.
  try {
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" | Where-Object { $_.CommandLine -match 'nexos-janela' -and $_.CreationDate -lt (Get-Date).AddSeconds(-5) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
    spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true, timeout: 5000, stdio: "ignore" });
  } catch { /* mudo: abrir sem expurgo > nao abrir */ }
}
function fecharJanelasNexos() {
  if (!EH_WIN) return;
  // v3.16.9: era fire-and-forget — o powershell continuava vivo DEPOIS do meu exit e o
  // CIM lento mordia o browser novo do sucessor (tela preta intermitente na troca e no
  // dois-cliques). Agora é SYNC: ninguém sai daqui com matador solto na praça.
  try {
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" | Where-Object { $_.CommandLine -match 'nexos-janela' -and $_.CreationDate -lt (Get-Date).AddSeconds(-5) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
    spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true, timeout: 5000, stdio: "ignore" });
  } catch { /* mudo: melhor janela sobrando do que cliente travado */ }
}
/* A página é estática de propósito: os dados chegam por /api/estado e /evento.
 * Sem segredo algum na tela — o token nunca é exibido. */
const PAINEL_HTML = "<!doctype html><html lang=pt-br><head><meta charset=utf-8>" +
"<meta name=viewport content='width=device-width,initial-scale=1'>" +
"<title>nexos · cliente</title><style>" +
":root{color-scheme:dark;--fundo:#0e131b;--cartao:#161e2a;--borda:#2b384b;--texto:#e4ebf6;--suave:#a3b2c7;--azul:#8cb9ff;--verde:#64dca5;--vermelho:#ffa0a6}" +
"*{box-sizing:border-box}body{margin:0;font:13px/1.4 system-ui,Segoe UI,Roboto,sans-serif;background:var(--fundo);color:var(--texto)}" +
"header{background:#121923;border-bottom:1px solid var(--borda)}.cabecalho,main,footer{max-width:1100px;margin:0 auto}" +
".cabecalho{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px;padding:10px 18px}" +
".logo{width:28px;height:28px;flex:none;padding:4px;background:#1e2d43;border-radius:8px}" +
"h1{font-size:16px;margin:0;font-weight:650}h1 span{margin-left:8px;color:var(--suave);font-size:12px;font-weight:400}" +
".dir{margin-left:auto;color:var(--suave);font-size:12px;font-variant-numeric:tabular-nums}" +
".btn-sair{flex:none;font:inherit;font-size:12px;font-weight:600;color:var(--suave);background:transparent;border:1px solid var(--borda);border-radius:8px;padding:5px 12px;cursor:pointer}" +
".btn-sair:hover{color:var(--vermelho);border-color:var(--vermelho)}.btn-sair:focus-visible{outline:2px solid var(--azul);outline-offset:2px}" +
".btn-sair[disabled]{opacity:.6;cursor:default}" +
"main{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,1fr);gap:12px;padding:14px 18px 10px}" +
"section{min-width:0;background:var(--cartao);border:1px solid var(--borda);border-radius:12px;padding:12px 14px}" +
"h2{margin:0 0 8px;font-size:12px;font-weight:650;color:var(--suave)}" +
".linha{display:flex;align-items:center;gap:8px;font-size:15px;overflow-wrap:anywhere}" +
".dot{width:8px;height:8px;flex:none;border-radius:50%;background:var(--suave)}" +
".dot.on{background:var(--verde);box-shadow:0 0 0 3px #64dca520}.dot.off{background:var(--vermelho);box-shadow:0 0 0 3px #ffa0a620}" +
".sub{color:var(--suave);font-size:12px;margin-top:3px;overflow-wrap:anywhere}.sub:empty{display:none}#negado{color:var(--vermelho)}" +
".atualizacao{margin-top:10px;padding-top:8px;border-top:1px solid var(--borda);font-size:12px;overflow-wrap:anywhere}" +
".atualizacao strong{margin-right:8px;font-weight:600}#up{color:var(--suave);font-variant-numeric:tabular-nums}" +
".bar{height:5px;margin-top:7px;background:var(--borda);border-radius:8px;overflow:hidden}" +
".bar i{display:block;height:100%;width:0;background:var(--azul);border-radius:inherit}" +
"@media(prefers-reduced-motion:no-preference){.bar i{transition:width .3s}}" +
".grade{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 14px}.k{color:var(--suave)}.v{font-weight:550;overflow-wrap:anywhere}" +
".atv{grid-column:1/-1}.atv-h{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}.atv-h h2{margin:0}" +
".tabs{display:flex;gap:2px;background:var(--fundo);border:1px solid var(--borda);border-radius:8px;padding:2px}" +
".tab{font:inherit;font-size:12px;font-weight:600;color:var(--suave);background:transparent;border:0;border-radius:5px;padding:4px 10px;cursor:pointer}" +
".tab:hover{color:var(--texto)}.tab[aria-selected=true]{background:#243853;color:#dceaff}.tab:focus-visible{outline:2px solid var(--azul);outline-offset:-2px}" +
".atv-box{height:168px;overflow:auto;overscroll-behavior:contain;background:var(--fundo);border:1px solid var(--borda);border-radius:8px}.atv-box[hidden]{display:none}" +
"table{width:100%;border-spacing:0;font-size:12px}td,th{padding:5px 10px;text-align:left;border-bottom:1px solid var(--borda)}" +
"th{position:sticky;top:0;background:#1c2635;color:var(--suave);font-weight:600}td{overflow-wrap:anywhere}tbody tr:last-child td{border-bottom:0}" +
"th:first-child,th:nth-child(n+3){width:1%;white-space:nowrap}td:first-child,td:nth-child(n+3){font-variant-numeric:tabular-nums;white-space:nowrap}" +
"th:nth-child(n+3),td:nth-child(n+3){text-align:right}.vazio{color:var(--suave);text-align:left}" +
".ok{color:var(--verde)}.ruim{color:var(--vermelho)}pre{margin:0;padding:8px 10px;font:12px/1.45 ui-monospace,Consolas,monospace;color:#c2cfe1;white-space:pre-wrap;overflow-wrap:anywhere}" +
"footer{padding:0 18px 12px;font-size:12px;color:var(--suave);text-align:center}" +
"@media(max-width:599px){main{grid-template-columns:minmax(0,1fr)}.cabecalho,main,footer{padding-left:12px;padding-right:12px}}" +
"</style></head><body>" +
"<header><div class=cabecalho><svg class=logo viewBox='0 0 20 20' aria-hidden='true'><circle cx='10' cy='10' r='3' fill='#8cb9ff'/><circle cx='10' cy='10' r='7.5' fill='none' stroke='#64dca5' stroke-width='1.2'/></svg><h1>nexos <span>Cliente da máquina</span></h1><div class=dir id=dir></div><button class=btn-sair id=sair type=button title='Encerra o cliente nesta máquina'>Sair</button></div></header>" +
"<main>" +
"<section><h2>Conexão</h2><div class=linha><i class=dot id=dot aria-hidden=true></i><b id=ctxt>carregando…</b></div><div class=sub id=quando></div><div class=sub id=negado></div>" +
"<div class=atualizacao><strong>Atualização</strong><span id=up>—</span><div class=bar id=wrapbar hidden><i id=fill></i></div></div></section>" +
"<section><h2>Máquina</h2><div class=grade id=mach></div></section>" +
"<section class=atv><div class=atv-h><h2>Atividade</h2><div class=tabs role=tablist aria-label='Atividade'>" +
"<button class=tab role=tab aria-selected=true aria-controls=pane-comandos id=tb-comandos>Comandos</button>" +
"<button class=tab role=tab aria-selected=false aria-controls=pane-log id=tb-log>Log</button></div></div>" +
"<div class=atv-box id=pane-comandos role=tabpanel aria-labelledby=tb-comandos><table><thead><tr><th>Hora</th><th>Rótulo</th><th>Exit</th><th>Bytes</th></tr></thead><tbody id=cms><tr><td class=vazio colspan=4>Nenhum comando recebido</td></tr></tbody></table></div>" +
"<div class=atv-box id=pane-log role=tabpanel aria-labelledby=tb-log hidden><pre id=lg></pre></div>" +
"</section>" +
"</main><footer>Painel local · Disponível apenas neste computador</footer>" +
"<script>" +
"function hora(s){return s? new Date(s).toLocaleTimeString('pt-BR'):''}" +
"function tempoDaUltima(e){if(!ultimo.host||!e.ultima_tentativa)return'';var s=Math.max(0,Math.round((Date.now()-new Date(e.ultima_tentativa))/1000));return 'última tentativa há '+s+'s — o programa continua tentando sozinho'}" +
"function aba(q){var c=document.getElementById('tb-comandos'),l=document.getElementById('tb-log'),pc=document.getElementById('pane-comandos'),pl=document.getElementById('pane-log');" +
"c.setAttribute('aria-selected',q==='comandos');l.setAttribute('aria-selected',q==='log');pc.hidden=q!=='comandos';pl.hidden=q!=='log';if(q==='log'){pl.scrollTop=pl.scrollHeight;}}" +
"document.getElementById('tb-comandos').onclick=function(){aba('comandos');};document.getElementById('tb-log').onclick=function(){aba('log');};" +
/* v3.138: botão Sair — pede ao programa para encerrar (mesmo caminho do X na janela). */
"document.getElementById('sair').onclick=function(){var b=this;if(b.disabled)return;b.disabled=true;b.textContent='Saindo…';document.getElementById('ctxt').textContent='encerrando o cliente…';fetch('/api/sair?tela=1',{method:'POST'}).catch(function(){});};" +
"function apply(e){" +
"var d=document.getElementById('dot');d.className='dot '+(e.online?'on':'off');" +
"document.getElementById('ctxt').textContent=e.online?'ONLINE no nexos':'desconectado — reconecta sozinho';" +
"document.getElementById('quando').textContent=e.online?'conectado desde '+new Date(e.conectou_em).toLocaleString('pt-BR'):tempoDaUltima(e);" +
"document.getElementById('negado').textContent=e.negado?(e.negado_local?'':'servidor negou: ')+e.negado:'';" +
"document.getElementById('dir').textContent='v'+e.versao+(e.porta?' · porta '+e.porta:'');" +
"var m='';m+='<span class=k>nome da máquina</span><span class=v>'+e.host+'</span>';" +
"m+='<span class=k>usuário</span><span class=v>'+e.usuario+'</span>';" +
"m+='<span class=k>sistema</span><span class=v>'+e.so+'</span>';" +
"m+='<span class=k>servidor</span><span class=v>'+e.servidor+'</span>';" +
"document.getElementById('mach').innerHTML=m;" +
"var a=e.atualizacao,u=document.getElementById('up'),w=document.getElementById('wrapbar'),f=document.getElementById('fill');" +
"w.hidden=!(a&&(a.fase==='baixando'||a.fase==='trocando'));" +
"if(a&&a.fase==='baixando'){u.textContent=a.de+' → '+a.para+' · Baixando '+a.mb+' MB de '+a.total_mb+' MB ('+a.pct+'%) · '+a.velocidade+' MB/s';f.style.width=a.pct+'%';}" +
"else if(a&&a.fase==='fila'){u.textContent=a.de+' → '+a.para+' · Aguardando a vez na fila para baixar…';}" +
"else if(a&&a.fase==='trocando'){u.textContent=a.de+' → '+a.para+' · Download concluído, trocando o programa';f.style.width='100%';}" +
"else if(a&&a.fase==='reiniciando'){u.textContent='Reabrindo na versão '+a.para;}" +
"else u.textContent='Versão em uso: '+e.versao+' · Atualização automática';" +
"var t=document.getElementById('cms'),L=(e.comandos||[]).slice(0,15);" +
"if(L.length){t.innerHTML='';for(var i=0;i<L.length;i++){var c=L[i],tr=document.createElement('tr');" +
"tr.innerHTML='<td>'+hora(c.ts)+'</td><td>'+c.rotulo+'</td><td class=\"'+(c.exit===0?'ok':'ruim')+'\">'+c.exit+'</td><td>'+c.bytes+'</td>';t.appendChild(tr);}}}" +
"function logAppend(l){var lg=document.getElementById('lg');var e=lg.textContent?lg.textContent.split(String.fromCharCode(10)):[];e.push(l);if(e.length>200)e.splice(0,e.length-200);lg.textContent=e.join(String.fromCharCode(10));var b=document.getElementById('pane-log');b.scrollTop=b.scrollHeight;}" +
"var es,ultimo={};" +
"setInterval(function(){if(!ultimo.host||ultimo.online)return;document.getElementById('quando').textContent=tempoDaUltima(ultimo);},1000);" +
"function liga(){es=new EventSource('/evento');es.onmessage=function(x){try{var o=JSON.parse(x.data);" +
"if(o.estado){ultimo=o.estado;apply(ultimo);}" +
"else if(o.tipo==='status'&&ultimo.host){ultimo.online=o.online;ultimo.conectou_em=o.conectou_em;ultimo.negado=o.negado;ultimo.negado_local=o.negado_local;apply(ultimo);}" +
"else if(o.tipo==='tentativa'&&ultimo.host){ultimo.ultima_tentativa=o.ultima_tentativa;if(!ultimo.online)document.getElementById('quando').textContent=tempoDaUltima(ultimo);}" +
"else if(o.tipo==='atualizacao'&&ultimo.host){ultimo.atualizacao=o.atualizacao;apply(ultimo);}" +
"else if(o.tipo==='comando'&&o.comando&&ultimo.host){ultimo.comandos=[o.comando].concat(ultimo.comandos||[]).slice(0,15);apply(ultimo);}" +
"if(o.tipo==='log')logAppend(o.linha);}catch(e3){}};es.onerror=function(){try{es.close();}catch(e2){};setTimeout(liga,3000);};}liga();" +
"var lg0=document.getElementById('lg'),tent=0;" +
"function puxar(){fetch('/api/estado',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){tent=0;apply(j);lg0.textContent=j.log||'';var pb=document.getElementById('pane-log');pb.scrollTop=pb.scrollHeight;}).catch(function(){tent++;if(tent>2)document.getElementById('ctxt').textContent='sem resposta do programa local — tentando de novo…';setTimeout(puxar,2000);});}puxar();" +
"</script></body></html>";
/* ---------------- websocket (nativo do Node — SEA sem dependência) ---------------- */
let ws = null;
let morrendo = false;
let atualizando = false;
let destinoVersao = null;
let tmpArq = null; // arquivo .novo da tentativa em curso (apagado se falhar)
let falhouPara = null; // versão cujo update já falhou neste processo (não rebaixa em loop)
let ignoradoPara = null; // v3.100: versão cujo binário é byte a byte o meu (não repito a leitura)
let ultimaTentativa = 0; // epoch do último "conectando" (medida do vigia)
let proximaJanela = 0; // epoch em que o backoff marcou a próxima tentativa
let vigiaSoquete = () => null; // devolve o soquete ABERTO atual, ou null

/* v3.13.1 — O BURACO QUE PAROU A MÁQUINA DO DONO (23/10, medido no log dele).
 * O laço de reconexão estava pendurado SÓ no evento 'close'. No Node 22 (o node
 * assado dentro do .exe), fechar um soquete que ainda está em CONNECTING — o caso
 * do deploy, quando o servidor reinicia no meio do handshake — dispara 'error' e
 * NUNCA dispara 'close'. Prova medida aqui: node 22 fechando soquete em CONNECTING
 * dá "ERROR EVENT" e o readyState fica 2 (CLOSING) para sempre; no node 26 o close
 * chega, e por isso o ambiente de desenvolvimento nunca pegou o defeito.
 * Consequência: o programa ficava vivo, de janela aberta, SEM jamais tentar de novo,
 * e ainda segurava a porta do painel, bloqueando o cliente seguinte.
 * De hoje NENHUMA saída do laço depende de evento: quem decide reconectar é o
 * reagendar(), chamado por close, por error, pelo relogio dos 15 s e pelo vigia.
 * A trava jaReagendou garante um unico agendamento por soquete. */
function conectar() {
  if (morrendo) return;
  /* v3.99.0: exe copiado para outra máquina sem chave e sem token guardado. Antes ele
     mandava "oi" vazio, o servidor respondia "oi sem host/token" e a tela ficava em
     "servidor negou" tentando a cada 30 s — parecia defeito de rede. Agora a tela diz o
     que fazer, e a tentativa é rara (5 min) para não encher o log. */
  if (!token) {
    setOnline(false);
    estado.negado = "sem chave — este arquivo foi copiado sem a chave do cliente; baixe um novo no painel";
    estado.negado_local = true;
    evocar({ tipo: "status", online: false, conectou_em: null, negado: estado.negado, negado_local: true });
    log("SEM CHAVE: nem chave no arquivo, nem token guardado (" + confPath + ") — baixe um cliente novo no painel");
    setTimeout(conectar, 300000);
    return;
  }
  ultimaTentativa = Date.now();
  proximaJanela = 0; // até o soquete morrer de novo, não há janela marcada
  estado.ultima_tentativa = new Date(ultimaTentativa).toISOString();
  evocar({ tipo: "tentativa", ultima_tentativa: estado.ultima_tentativa });
  log("conectando em " + URL_WS + " como " + host + " (v" + VERSAO_CLIENTE + ")");
  ws = new WebSocket(URL_WS);
  const meuWs = ws;
  let jaReagendou = false;
  // programar: ÚNICA porta de saída do laço. A trava é por soquete, então close,
  // error, relógio e negado não podem gerar duas reconexões paralelas; e um soquete
  // que já foi substituído por outro (vigia forçou tentativa nova) não marca mais.
  const programar = (ms, deOnde) => {
    if (jaReagendou || morrendo || atualizando || meuWs !== ws) return;
    jaReagendou = true;
    setOnline(false);
    log("desconectado (" + deOnde + ") — reconecto em " + ms + "ms");
    proximaJanela = Date.now() + ms; // o vigia respeita esta hora: só acorda se ela falhar
    setTimeout(conectar, ms);
  };
  const reagendar = (deOnde) => {
    const atrasos = negadoPermanente ? [300000] : [400, 800, 1500, 3000, 8000, 15000, 30000];
    const ms = atrasos[Math.min(nivelBackoff++, atrasos.length - 1)];
    programar(ms, deOnde);
  };
  /* v3.12.2: no deploy o pedido de conexão pode ficar pendurado — antes o programa
   * esperava para sempre e a janela ficava "desconectado" até reiniciar à mão.
   * v3.13.1: o relógio não confia mais no close que ele mesmo provoca. */
  const relogioConexao = setTimeout(() => {
    if (meuWs.readyState === WebSocket.OPEN || jaReagendou || meuWs !== ws) return;
    log("conexão sem resposta em 15 s — largo este soquete e tento de novo");
    try { meuWs.close(); } catch { /* ignored */ }
    reagendar("relógio dos 15 s");
  }, 15000);
  meuWs.addEventListener("open", () => {
    clearTimeout(relogioConexao);
    if (meuWs !== ws) return; // outro soquete já assumiu esta conexão
    nivelBackoff = 0;
    meuWs.send(JSON.stringify({ token, host, os: process.platform + " " + os.release(), user: os.userInfo().username, v: VERSAO_CLIENTE, exec_id: true }));
    // herança do Go v1.11: a novidade é reconsultada em TODA conexão (primeira e reconexões)
    verificarAtualizacao().catch(() => {});
  });
  meuWs.addEventListener("message", async (ev) => {
    let m;
    try {
      m = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (m.ack) {
      if (m.ack === "ok") {
        negadoPermanente = false;
        log("ONLINE no nexos");
        setOnline(true);
        /* v3.99.0: guarda a chave do cliente no conf (mesmo quando o token veio de lá) —
         * é o que permite recolá-la no exe depois de cada atualização. */
        const confAgora = lerConf();
        const chaveAtual = chaveEmbutida || String(confAgora.chave || "");
        if (m.token && m.token !== token) {
          token = m.token; // PAREAMENTO → token de máquina: adota e persiste (reconexão não pode usar o pareamento queimado)
          gravarConf({ ...confAgora, token, host, url: base, desde: new Date().toISOString(), ...(chaveAtual ? { chave: chaveAtual } : {}) });
          log("token de máquina adotado e guardado em " + confPath);
        } else if (chaveAtual && confAgora.chave !== chaveAtual) {
          gravarConf({ ...confAgora, chave: chaveAtual, host, url: base });
          log("chave do cliente guardada em " + confPath + " — o exe continua copiável para outras máquinas");
        }
      } else if (m.ack === "negado") {
        const motivo = m.motivo || "?";
        setOnline(false); estado.negado = motivo;
        evocar({ tipo: "status", online: false, conectou_em: null, negado: estado.negado });
        /* v3.12: o token guardado pode ter morrido (máquina apagada). Nesse caso o
         * cliente esquece o token e tenta a chave embutida UMA vez — antes ficava
         * repetindo "token desconhecido" a cada 15s para sempre. */
        if (/desconhec/i.test(motivo) && tokenDoConf && !tentouChaveDepoisDoErro) {
          tentouChaveDepoisDoErro = true;
          chaveEmbutida = chaveEmbutida || chaveDoCliente();
          if (chaveEmbutida) {
            gravarConf({ ...lerConf(), token: "", host, url: base });
            token = chaveEmbutida;
            tokenDoConf = false;
            nivelBackoff = 0;
            log("o token guardado não existe mais no servidor — tentando de novo com a chave do arquivo");
            programar(1500, "chave do arquivo"); // único agendamento deste soquete
            try { meuWs.close(); } catch { /* ignore */ }
            return;
          }
        }
        negadoPermanente = /desconhec|removid|expirad/i.test(motivo);
        nivelBackoff = 5; // 30s
        log("NEGADO pelo servidor: " + motivo + (negadoPermanente ? " — vou insistir a cada 5 min, sem te incomodar" : " — tentando de novo em 30s"));
        try { meuWs.close(); } catch { /* ignore */ }
        reagendar("recusa do servidor");
      }
      return;
    }
    if (typeof m.cmd === "string") {
      log("cmd (" + (m.rotulo || "?") + "): " + m.cmd.slice(0, 120));
      estado.ultimo_rotulo = m.rotulo || "?";
      comandosEmCurso++; // v3.138: o "sair" espera estes terminarem antes de desligar
      let r;
      try {
        r = await rodar(m.cmd, m.espera, m.bg === true);
      } catch (e) {
        /* responder SEMPRE: comando que morre sem resposta trava a fila da máquina inteira */
        r = { exit: -1, stdout: "", stderr: "erro interno: " + String((e && e.message) || e) };
      }
      if (typeof m.exec_id === "string") r.exec_id = m.exec_id;
      registrarComando(m.rotulo || "?", r.exit, r.stdout.length + r.stderr.length);
      log("resposta: exit " + r.exit + " (" + r.stdout.length + "+" + r.stderr.length + " bytes)");
      try {
        meuWs.send(JSON.stringify(r));
      } catch {
        log("caiu antes de responder — o servidor vai marcar sem resposta");
      }
      comandosEmCurso--; // depois de responder: o "sair" só desliga com a resposta na rua
    }
  });
  // v3.13.1: 'error' trata sozinho. Confiar no close que "vem em seguida" foi o
  // defeito que deixou a máquina do dono muda depois do deploy de 23/10.
  meuWs.addEventListener("error", () => { clearTimeout(relogioConexao); reagendar("erro de rede"); });
  meuWs.addEventListener("close", () => { clearTimeout(relogioConexao); reagendar("fechou"); });

  // Ajusta a mira do relógio: este soquete é o "atual" enquanto for o último criado.
  vigiaSoquete = () => (meuWs.readyState === WebSocket.OPEN ? meuWs : null);
}

/* ---------------- auto-update ---------------- */
function baixar(para, urlBaixa) {
  let avisoFila;
  return new Promise((res, rej) => {
    const mod = urlBaixa.startsWith("http:") ? http : https;
    // v3.101: o servidor segura a conexão em silêncio até liberar uma vaga para baixar.
    avisoFila = setTimeout(() => {
      setAtualizacao({ fase: "fila" });
      log("aguardando a vez na fila do download");
    }, 6000);
    mod
      .get(urlBaixa, (r) => {
        clearTimeout(avisoFila);
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          r.resume();
          return baixar(para, new URL(r.headers.location, urlBaixa).toString()).then(res, rej);
        }
        if (r.statusCode !== 200) {
          r.resume();
          return rej(new Error("http " + r.statusCode));
        }
        const arq = fs.createWriteStream(para);
        // progresso visível (janela do duplo clique + log): % a cada 5%, MB e velocidade
        const total = Number(r.headers["content-length"] || 0);
        const t0 = Date.now();
        let feito = 0;
        let ultimo = 0; // último valor publicado (pct, ou bytes se não houver total)
        r.once("data", () => {
          if (estado.atualizacao && estado.atualizacao.fase === "fila") {
            setAtualizacao({ fase: "baixando", total_mb: total ? (total / 1048576).toFixed(1) : "?" });
          }
        });
        r.on("data", (chunk) => {
          feito += chunk.length;
          const passo = total ? Math.floor((feito * 100) / total) >= ultimo + 5 : feito - ultimo >= 2_000_000;
          if (!passo) return;
          ultimo = total ? Math.floor((feito * 100) / total) : feito;
          const s = Math.max(0.5, (Date.now() - t0) / 1000);
          const mb = (feito / 1048576).toFixed(1);
          const de = total ? " de " + (total / 1048576).toFixed(1) + " MB (" + ultimo + "%)" : "";
          logTela("download: " + mb + " MB" + de + " · " + (feito / 1048576 / s).toFixed(1) + " MB/s");
          setAtualizacao({ para: destinoVersao || "?", fase: "baixando", pct: ultimo, mb, total_mb: total ? (total / 1048576).toFixed(1) : "?", velocidade: (feito / 1048576 / s).toFixed(1) });
        });
        pipeline(r, arq, (erro) => {
          if (erro) return rej(erro);
          log("download concluído: " + (feito / 1048576).toFixed(1) + " MB em " + ((Date.now() - t0) / 1000).toFixed(1) + " s — trocando arquivo");
          res();
        });
      })
      .on("error", rej);
  }).finally(() => clearTimeout(avisoFila));
}

/* carência de update: versão que já falhou nesta máquina não é tentada de novo por
 * 30 min — sem isso, cada reconexão rebaixava 83 MB (loop visto em campo 23/10). */
const CARENCIA_MS = 30 * 60 * 1000;
function podeTentar(versao) {
  if (falhouPara === versao) return false;
  if (ignoradoPara === versao) return false; // já conferi: os bytes são os meus
  const t = lerConf().tentou;
  return !(t && t.para === versao && Date.now() - Number(t.ts || 0) < CARENCIA_MS);
}
function registrarFalha(versao) {
  falhouPara = versao;
  gravarConf({ ...lerConf(), tentou: { para: versao, ts: Date.now() } });
}

/* trocaExe: põe o exe novo no lugar devolvendo o caminho que deve ser reaberto.
 * Windows não deixa SOBRESCREVER o exe em uso: o jeito limpo é renomear o vivo
 * (para .old, com o fóssil da tentativa anterior removido antes) e mover o .novo
 * para o nome canônico. Se o sistema travar mesmo a renomeada (antivírus/Explorer
 * segurando o handle), NADA é sobrescrito: a versão nova roda com nome versionado
 * ao lado — o cliente atualiza de qualquer jeito e o nome velho fica intacto. */
function trocarExe(eu, tmp, para) {
  const velho = eu + ".old";
  try {
    try { fs.unlinkSync(velho); } catch { /* não existia */ }
    fs.renameSync(eu, velho);
    try {
      fs.renameSync(tmp, eu);
      if (!EH_WIN) fs.chmodSync(eu, 0o755);
      return eu;
    } catch (e) {
      try { fs.renameSync(velho, eu); } catch { /* devolveu o nome ao vivo */ }
      throw e;
    }
  } catch (e) {
    const alt = eu.replace(/\.exe$/i, "") + "-v" + para + (EH_WIN ? ".exe" : "");
    fs.renameSync(tmp, alt);
    if (!EH_WIN) fs.chmodSync(alt, 0o755);
    log("troca no mesmo nome negada pelo sistema (" + (e.code || e.message) + ") — a versão nova roda como " + alt.split(/[\\/]/).pop());
    return alt;
  }
}

/* v3.100: sha256 do MEU executável SEM o rodapé de chave. O servidor publica o binário
 * genérico e a rota de auto-update serve exatamente esses bytes; a chave é o único acréscimo,
 * colado por mim no temporário antes da troca (v3.99). Comparado com `binario[<plat>].sha256`
 * do /maquina/atualizacao, isto responde "o arquivo que eu já tenho É o publicado" — e nenhuma
 * máquina baixa ~100 MB porque um número de versão subiu sem o arquivo mudar. */
function minhaAssinatura() {
  return new Promise((res) => {
    let fd;
    try {
      fd = fs.openSync(process.execPath, "r");
      const st = fs.fstatSync(fd);
      let util = st.size;
      const cauda = Math.min(8192, st.size);
      const b = Buffer.alloc(cauda);
      fs.readSync(fd, b, 0, cauda, st.size - cauda);
      if (b.slice(-4).toString("ascii") === "MRQK") {
        const len = b.readUInt32BE(b.length - 8);
        if (len > 0 && len <= cauda - 8) util = st.size - 8 - len; // desconta a chave colada
      }
      const h = crypto.createHash("sha256");
      const bloco = Buffer.alloc(4 * 1024 * 1024);
      let andou = 0;
      while (andou < util) {
        const n = fs.readSync(fd, bloco, 0, Math.min(bloco.length, util - andou), andou);
        if (!n) break;
        h.update(bloco.subarray(0, n));
        andou += n;
      }
      res(h.digest("hex"));
    } catch {
      res(null); // sem assinatura o cliente decide só pela versão, como antes
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* já fechado */ } }
    }
  });
}

/* v3.100: evita repetir a mesma linha de "conferido" no log a cada minuto. Muda quando o alvo
 * muda OU quando a conferência termina sem baixar nada — assim um servidor que publicar uma
 * versão nova volta a anunciar, e o teste não fica preso numa linha de boot anterior. */
let conferidoAnunciado = null;

async function verificarAtualizacao() {
  if (VERSAO_CLIENTE === "dev" || atualizando) return; // dev não se auto-atualiza; sem reentrância
  atualizando = true;
  try {
    const r = await fetch(new URL("/maquina/atualizacao", base).toString(), { signal: AbortSignal.timeout(10000) });
    let j = null;
    try { j = await r.json(); } catch { /* resposta que não é JSON: o carimbo abaixo registra a tentativa */ }
    /* O carimbo entra antes do `if (!r.ok)`: uma resposta 500 é uma conferência que aconteceu,
     * e é exatamente ela que a tela do dono precisa ver (em vez de "conferido: nunca"). */
    estado.conferido_em = new Date().toISOString();
    /* v3.100: `||` aqui era um bug de leitura: servidor velho responde `versao_cliente:""`
       (campo existe, vazio) e a tela mostraria a versão do produto como se o servidor já
       tivesse migrado. Só usa o fallback quando o campo não existe de todo. */
    estado.conferido_para = j?.versao_cliente ?? j?.versao ?? null;
    estado.conferencia = { para: estado.conferido_para, resultado: "conferindo" };
    /* v3.100: cada saída daqui deixa um resultado legível no estado. Antes, um `return` mudo
       deixava a tela em "conferindo" para sempre — e foi assim que a checagem de
       compatibilidade parecia travada sem dizer por quê. */
    if (!r.ok) { estado.conferencia = { para: estado.conferido_para, resultado: "servidor-recusou", http: r.status }; return; }
    const meuPlat = EH_WIN ? "win" : "linux";
    if (!j.cliente || !j.cliente[meuPlat] || !j.versao) {
      estado.conferencia = { para: estado.conferido_para, resultado: "servidor-sem-binario" };
      return;
    }
    const maisNovo = (a, b) => {
      const pa = String(a).split(".").map(Number);
      const pb = String(b).split(".").map(Number);
      for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
      return false;
    };
    /* v3.100: a régua é a VERSÃO DO CLIENTE, não a do produto. O exe guardava só a do produto,
       então qualquer release — painel, banco, uma linha de doc — mandava cada máquina baixá-lo:
       das 168 releases da casa, 141 não tocaram uma linha deste arquivo. `j.versao_cliente` e
       `VERSAO_BUILD` entram juntos no jogo; servidor sem o campo, ou cliente sem build embutido,
       seguem comparando a versão do produto como sempre fizeram. */
    const porBuild = VERSAO_BUILD !== "build-dev" && !!j.versao_cliente;
    const alvo = porBuild ? j.versao_cliente : j.versao;
    const minha = porBuild ? VERSAO_BUILD : VERSAO_CLIENTE;
    if (!maisNovo(alvo, minha)) {
      /* v3.100: "estou em dia" também é notícia — sem esta linha a tela fica muda e ninguém
         sabe se o auto-update está vivo ou quebrado (foi às cegas que a checagem de
         compatibilidade falhou na primeira vez). `conferido` só sai quando a conferência
         TERMINOU; loga no máximo uma vez por alvo, para não escrever a cada minuto. */
      estado.conferencia = { para: alvo, resultado: "em-dia", minha };
      if (conferidoAnunciado !== alvo) {
        log(`auto-update: conferido — servidor pede cliente ${alvo}, eu tenho ${minha}; nada a baixar`);
        conferidoAnunciado = alvo;
      }
      if (estado.atualizacao && estado.atualizacao.fase !== "reiniciando") estado.atualizacao = null;
      return;
    }
    if (!podeTentar(alvo)) {
      /* Segunda conferência seguida: `ignoradoPara` já provou que os bytes são meus, então o
         resultado continua "mesmos-bytes" — não pode voltar para "conferindo". */
      estado.conferencia = ignoradoPara === alvo
        ? { para: alvo, resultado: "mesmos-bytes", minha }
        : { para: alvo, resultado: "adiado", minha };
      log("atualização para " + alvo + " já falhou há pouco — não repito o download por 30 min");
      return;
    }
    /* A versão anunciou novidade; os bytes dizem se a novidade é PARA MIM. Leio o meu exe sem o
       rodapé de chave e comparo com o publicado — se são os mesmos, não há download de 100 MB. */
    const publicado = j.binario && j.binario[meuPlat];
    if (publicado && publicado.sha256) {
      /* A leitura do MEU exe (120 MB) acontece com `atualizando = true`, que segura o laço de
       * conexão (linha 709) e o vigia (linha 1066). Sem entregar o resto do tick, o open do
       * WebSocket fica preso no mesmo round e a máquina só aparece online quando a leitura
       * acaba — foi o que o teste mediu no caminho de compatibilidade (27 s de tela offline). */
      await new Promise((res) => setImmediate(res));
      const meu = await minhaAssinatura();
      if (meu && meu === publicado.sha256) {
        ignoradoPara = alvo;
        estado.conferencia = { para: alvo, resultado: "mesmos-bytes", minha };
        /* v3.100: bytes iguais não é motivo para baixar 119 MB — mas se este arquivo perdeu o
           rodapé da chave (cópia feita sem ela, update antigo), recoloco a chave do conf AQUI,
           sem rede. É o que mantém o exe copiável sem pagar download por isso. */
        const chaveGuardada = chaveDoCliente();
        if (chaveGuardada && lerChaveEmbutida() !== chaveGuardada) {
          /* Linux não deixa abrir para escrita o executável EM EXECUÇÃO (ETXTBSY). Então a chave
             vai numa CÓPIA, e a cópia toma o lugar do arquivo (renomear um exe rodando é
             permitido) — mesmo caminho que o update usa, só que sem baixar 119 MB. */
          const copia = process.execPath + ".chave";
          try {
            fs.copyFileSync(process.execPath, copia);
            fs.chmodSync(copia, 0o755);
            if (assarChave(copia, chaveGuardada)) {
              const posto = trocarExe(process.execPath, copia, VERSAO_CLIENTE);
              log("a chave do cliente não estava no meu exe — recolei numa cópia e troquei o arquivo, sem baixar nada (" + posto.split(/[\\/]/).pop() + ")");
            } else { try { fs.unlinkSync(copia); } catch { /* já foi */ } }
          } catch (e) {
            try { fs.unlinkSync(copia); } catch { /* já foi */ }
            log("aviso: não consegui recolar a chave sem baixar (" + e.message + ") — a cópia deste exe vai precisar de download");
          }
        }
        log("auto-update: o binário que o servidor publica (" + Math.round(publicado.bytes / 1048576) + " MB) são os MESMOS bytes que eu já tenho — não baixo (versão do cliente " + minha + " → " + alvo + ")");
        conferidoAnunciado = null; // a conferência terminou: se o servidor publicar outro alvo, anuncio de novo
        return;
      }
    }
    destinoVersao = alvo; // o que entra na carência de 30 min se o download estourar
    setAtualizacao({ para: j.versao, fase: "baixando", pct: 0, mb: "0", total_mb: "?", velocidade: "0" });
    log("atualizando cliente: produto " + VERSAO_CLIENTE + " (cliente " + minha + ") → produto " + j.versao + " (cliente " + (j.versao_cliente || "antigo") + ")");
    const eu = process.execPath;
    const tmp = eu + ".novo";
    tmpArq = tmp;
    await baixar(tmp, new URL("/maquina/cliente/" + meuPlat, base).toString());
    /* v3.99.0: o binário servido é GENÉRICO (sem rodapé de chave). Recolar a chave aqui é o
     * que mantém o exe em disco copiável: sem isto, cada atualização apagava a chave. */
    const chaveParaAssar = chaveDoCliente();
    if (chaveParaAssar) {
      if (assarChave(tmp, chaveParaAssar)) log("chave do cliente recolada no exe novo antes da troca");
    } else {
      log("aviso: atualizei SEM chave (este cliente não guarda chave) — copiar este exe exigirá download novo");
    }
    setAtualizacao({ fase: "trocando", pct: 100 });
    const novoExe = trocarExe(eu, tmp, j.versao); // o nome do arquivo guarda a versão do produto, que é o que a tela mostra
    log("exe novo no lugar (" + novoExe.split(/[\\/]/).pop() + ") — reabrindo em janela própria (minimizada, sem roubar tua tela)");
    fecharJanelasNexos(); // v3.16.3: não deixo minha janela velha viva atrás de mim (duas telas na Noot, 24/10)
    const semToken = (() => { const i = argv.indexOf("--token"); return i < 0 ? argv : [...argv.slice(0, i), ...argv.slice(i + 2)]; })();
    const err = await relancar(novoExe, semToken);
    if (err) log("update aplicado mas relancar falhou: " + err.message + " (reabra o exe; esta janela segue funcionando)");
    morrendo = true;
    process.exit(0);
  } catch (e) {
    if (tmpArq) { try { fs.unlinkSync(tmpArq); } catch { /* já foi */ } }
    if (destinoVersao) registrarFalha(destinoVersao);
    if (estado.atualizacao && estado.atualizacao.fase === "fila") setAtualizacao({ fase: null });
    log("atualização: " + e.message + (destinoVersao ? " — não repito por 30 min" : "") + " (sigo na versão atual)");
  } finally {
    atualizando = false;
  }
}

/* relancar: herança exata do agente Go (regra do dono 15/10): o sucessor nasce em
 * janela NOVA, já minimizada (start /min = não rouba o foreground), e sobrevive à
 * saída deste processo. O wrapper cmd fica invisível (windowsHide = CREATE_NO_WINDOW).
 * Antes: spawn com stdio inherit — o filho morava NO console do pai; o pai saía e a
 * janela fechava com o agente vivo por trás ("fechou e não reabriu", cobrado 23/10). */
function relancar(caminho, args) {
  /* v3.99.0: a versão do sucessor vem do ARQUIVO novo. Herdar NEXOS_CLIENTE_VERSAO
     (usada em teste/promoção manual) fazia o filho se ver velho de novo e rebaixar
     120 MB em loop a cada volta. */
  const envLimpo = { ...process.env };
  delete envLimpo.NEXOS_CLIENTE_VERSAO;
  delete envLimpo.MINIRAG_CLIENTE_VERSAO;
  if (EH_WIN) {
    const w = spawn("cmd.exe", ["/d", "/c", "start", "", "/min", caminho, ...args], { windowsHide: true, env: envLimpo });
    return new Promise((res) => {
      w.on("error", res);
      w.on("exit", (code) => res(code ? new Error("start saiu com código " + code) : null));
    });
  }
  try {
    const filho = spawn(caminho, args, { detached: true, stdio: "ignore", env: envLimpo });
    filho.unref();
    return Promise.resolve(null);
  } catch (e) {
    return Promise.resolve(e);
  }
}

/* ---------------- entrada ---------------- */
process.on("uncaughtException", (e) => log("erro interno (sigo vivo): " + (e && e.stack ? e.stack.split("\n")[0] : e)));
process.on("unhandledRejection", (e) => log("promessa rejeitada (sigo vivo): " + e));
process.on("SIGINT", () => {
  morrendo = true;
  try { ws && ws.close(); } catch { /* ignore */ }
  process.exit(0);
});

(async function principal() {
  faxinaLog();
  if (!token) {
    /* v3.99.0: o arquivo copiado sem a chave cai aqui. Antes o programa só imprimia
       instruções e saía (exit 2) — sem janela, sem motivo claro. Agora mostra o estado
       no painel local e fica tentando de 5 em 5 minutos: se a chave aparecer (conf
       corrigido ou arquivo trocado), ele entra sozinho. */
    const motivo = "sem chave — este arquivo foi copiado sem a chave do cliente; baixe um novo no painel (um cliente novo serve em várias máquinas)";
    log("SEM CHAVE: nem chave no arquivo, nem token em " + confPath);
    log("  → " + motivo);
    estado.negado = motivo;
    estado.negado_local = true;
    iniciarPainel();
    evocar({ tipo: "status", online: false, conectou_em: null, negado: motivo, negado_local: true });
    conectar(); // o guarda do conectar() segura o laço com espera longa
    return;
  }
  log("log do cliente em " + LOG_PATH);
  iniciarPainel();
  /* v3.13.1 — VIGIA: a última linha de defesa, e a que faltava. Cada volta do laço
   * marca a hora da próxima tentativa; se essa hora passou, não há soquete aberto e
   * ninguém agendou nada, o laço morreu por um caminho que eu não previ — acorda e
   * recomeça. É o fim da era "janela aberta, máquina muda" (23/10, produção). */
  setInterval(() => {
    if (morrendo || atualizando) return;
    if (vigiaSoquete()) return; // há soquete ABERTO: nada a fazer
    const deveTerAcordado = Math.max(ultimaTentativa, proximaJanela);
    if (Date.now() - deveTerAcordado < 90_000) return; // a janela ainda não venceu
    log("vigia: " + Math.round((Date.now() - deveTerAcordado) / 1000) + " s sem conexão e sem tentativa marcada — recomeçando o laço");
    ws = null; // solta o soquete pendurado (os callbacks dele se reconhecem e não marcam mais)
    conectar();
  }, 30_000).unref?.();
  await verificarAtualizacao();
  gravarConf({ ...lerConf(), token, host, url: base, desde: lerConf().desde || new Date().toISOString() });
  conectar();
})();
