/**
 * v3.6 (dono, 22/10) — MÁQUINAS: o túnel absorvido pelo nexos.
 *
 * Cada usuário pode parear as SUAS máquinas com o nexos. Um cliente leve
 * (mesma linguagem do servidor) abre WebSocket de SAÍDA para `/maquina/ws` e
 * obedece comandos — só quem tem a chave do usuário manda nas máquinas dele.
 *
 * Wire herdado do agent-tunel, tags intocadas (cliente velho não pode quebrar):
 *   1ª frame do cliente: {"token","host","os","user"}  →  {"ack":"ok"|"negado", token?}
 *   servidor → cliente:  {"cmd","rotulo","espera","exec_id"}
 *   cliente → servidor:  {"exit","stdout","stderr","exec_id"}
 * Clientes que anunciam exec_id: true no oi devolvem o ID recebido.
 *
 * Pareamento (a adaptação multi-tenant que o túnel nunca teve):
 *   POST /maquinas cria um token de UMA vez (expira em ~15min); o primeiro `oi`
 *   com ele grava a máquina e devolve um token de máquina de longa duração, que o
 *   cliente guarda num arquivo-irmão e usa em toda reconexão. Máquinas ficam
 *   presas ao tenant do usuário que as criou.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { q } from "./db";
import { HttpError } from "./errors";
import { log, type Usuario } from "./config";
import { hashChave, validarNome } from "./usuarios";

const PAREAMENTO_SEG = Math.min(3600, Math.max(60, Number(process.env.NEXOS_PAREAMENTO_SEG ?? 900) || 900));
const TIMEOUT_PADRAO = 30;
/* v3.39: era 120 e cortava comando legítimo (carga de modelo, build, varredura).
   O teto agora é 900s (15 min); acima disso o certo é background=true. */
const TIMEOUT_MAX = 900;
export const PRAZO_HERMES = "O Hermes pode encerrar a chamada inteira por volta de 300s, contando a fila e outras etapas.";
const DICA_PRAZO_COMANDO = " Para comandos longos, use background=true e leia com processo_bg acao=saida.";
export const CONTROLE_MAQUINAS_DESLIGADO =
  "controle das maquinas DESLIGADO (Configuracoes > Ferramentas (MCP)) — nenhuma execucao aceita: chat, MCP ou REST";
export const SAIDA_COMANDO_MAX = 20_000;
export const ERRO_COMANDO_MAX = 8_000;
const TIMEOUT_BG = 30; // bg responde o PID na hora; a espera é só o envio

type Ligacao = {
  ws: WebSocket;
  tenant: string;
  host: string;
  nome: string;
  so: string;
  user: string;
  httpBase: string; // host do upgrade que abriu o cano (canal de upload p/ ferramentas)
  desde: string; // ISO
  correlaciona: boolean;
  pendente: { id: string; terminar: (r: ResultadoFila) => void } | null;
  cauda: Promise<unknown>;
};

/** o que o cliente devolve por comando; `truncado` avisa que a coleta bateu o teto */
export type RespostaMaquina = { exit: number; stdout: string; stderr: string; truncado?: boolean };
type ResultadoFila = RespostaMaquina & { transporte?: "antes_do_envio" | "queda" | "prazo" | "prazo_na_fila" };

const ligacoes = new Map<string, Ligacao>();
export const chaveDaMaquina = (tenant: string, host: string) => JSON.stringify([tenant, host]);

function retirarLigacao(l: Ligacao, resultado: ResultadoFila): void {
  const chave = chaveDaMaquina(l.tenant, l.host);
  if (ligacoes.get(chave) === l) ligacoes.delete(chave);
  l.pendente?.terminar(resultado);
}

function invalidarLigacao(l: Ligacao, resultado: ResultadoFila): void {
  retirarLigacao(l, resultado);
  l.ws.terminate();
}

const queda = (stderr: string): ResultadoFila => ({ exit: -1, stdout: "", stderr, transporte: "queda" });

export async function initMaquinas(): Promise<void> {
  await q(
    `CREATE TABLE IF NOT EXISTS maquinas (
       tenant      VARCHAR(64) NOT NULL,
       host        VARCHAR(128) NOT NULL,
       nome        VARCHAR(64) NOT NULL DEFAULT '',
       so          TEXT NOT NULL DEFAULT '',
       usuario_win TEXT NOT NULL DEFAULT '',
       token_hash  CHAR(64) NOT NULL UNIQUE,
       ativo       BOOLEAN NOT NULL DEFAULT true,
       visto_em    TIMESTAMPTZ NOT NULL DEFAULT now(),
       criado_em   TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (tenant, host)
     )`,
  );
  /* v3.75: `visto_em` é o APERTO DE MÃO — só a conexão grava (linha abaixo, no `oi`).
     Uma máquina que mantém o cano aberto por dias fica com `visto_em` velho enquanto
     executa centenas de comandos, e o painel parecia dizer "vista há 6 dias" para uma
     máquina trabalhando agora. `ultimo_comando_em` é a atividade real, carimbada por
     todo comando despachado. ALTER no boot: as máquinas criadas antes da 3.75 não têm
     a coluna, e sem ela o SELECT da lista quebra. */
  await q(`ALTER TABLE maquinas ADD COLUMN IF NOT EXISTS ultimo_comando_em TIMESTAMPTZ`);
  /* v3.12: apagar a máquina é definitivo — o cliente que já está instalado só volta
   * com um cliente baixado DEPOIS da remoção (regra do dono: apagar exige chave nova).
   * A marca fica registrada aqui para o servidor conferir na ativação. */
  await q(
    `CREATE TABLE IF NOT EXISTS maquinas_revogadas (
       tenant      VARCHAR(64) NOT NULL,
       host        VARCHAR(128) NOT NULL,
       revogado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
       PRIMARY KEY (tenant, host)
     )`,
  );
  await q(
    `CREATE TABLE IF NOT EXISTS pareamentos (
       id         SERIAL PRIMARY KEY,
       tenant     VARCHAR(64) NOT NULL,
       nome       VARCHAR(64) NOT NULL,
       token_hash CHAR(64) NOT NULL UNIQUE,
       expira_em  TIMESTAMPTZ NOT NULL,
       usado      BOOLEAN NOT NULL DEFAULT false,
       criado_em  TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );
  await q(
    `CREATE TABLE IF NOT EXISTS comandos_log (
       id        SERIAL PRIMARY KEY,
       tenant    VARCHAR(64) NOT NULL,
       host      VARCHAR(128) NOT NULL,
       cmd       TEXT NOT NULL,
       exit      BIGINT,
       stdout    TEXT NOT NULL DEFAULT '',
       stderr    TEXT NOT NULL DEFAULT '',
       ms        INT NOT NULL DEFAULT 0,
       origem    VARCHAR(16) NOT NULL DEFAULT 'rest',
       veredito  VARCHAR(16),
       criado_em TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );
  await q(`ALTER TABLE comandos_log ALTER COLUMN origem TYPE VARCHAR(64)`);
  /* T071 (3.88.0): o `exit` é do COMANDO na máquina, não o veredito da ferramenta — foi o que
     fez `buscar_arquivos` parecer 64% quebrada quando o certo era "nenhum resultado" (exit 1
     sem stderr é o jeito do Select-String/findstr dizer que não achou nada). A coluna guarda o
     veredito já classificado; o backfill abaixo só toca linha antiga (idempotente). */
  await q(`ALTER TABLE comandos_log ADD COLUMN IF NOT EXISTS veredito VARCHAR(16)`);
  await q(
    `UPDATE comandos_log SET veredito = CASE
       WHEN exit = 0 THEN 'ok'
       WHEN exit = -124 THEN 'timeout'
       WHEN exit = -1 THEN 'queda'
       WHEN coalesce(btrim(stdout), '') = '' AND coalesce(btrim(stderr), '') = '' THEN 'sem-resultado'
       ELSE 'falha' END
     WHERE veredito IS NULL`,
  );
  /* v3.43: exit de processo nativo do Windows pode vir sem sinal (0x8004100C =
     2147749900) e não cabe em INT — a auditoria inteira era perdida com
     "value ... is out of range for type integer". BIGINT cobre qualquer exit. */
  await q(`ALTER TABLE comandos_log ALTER COLUMN exit TYPE BIGINT`);
  await q(
    `CREATE TABLE IF NOT EXISTS chaves_cliente (
       token_hash   CHAR(64) PRIMARY KEY,
       tenant       VARCHAR(64) NOT NULL,
       nome         VARCHAR(64) NOT NULL DEFAULT '',
       expira_em    TIMESTAMPTZ NOT NULL,
       usada        BOOLEAN NOT NULL DEFAULT false,
       host_ativado VARCHAR(128),
       criado_em    TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );
  /* v3.10: uma chave pode ativar VÁRIAS máquinas — o contador alimenta a tela */
  await q(`ALTER TABLE chaves_cliente ADD COLUMN IF NOT EXISTS ativacoes INTEGER NOT NULL DEFAULT 0`);
  await q(
    `CREATE TABLE IF NOT EXISTS maquinas_cfg (
       chave         TEXT PRIMARY KEY,
       valor         TEXT NOT NULL,
       atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );
  const cfg = await q<{ valor: string }>(`SELECT valor FROM maquinas_cfg WHERE chave = 'controle_ativo'`);
  controleCache = cfg.rows[0]?.valor !== "0";
}

/* Interruptor GLOBAL de controle (Configurações → Ferramentas (MCP)): desligado,
   NINGUÉM executa — nem chat, nem MCP externo, nem REST — porque o gate mora no
   `rodar`, que é o funil único dos três. A cache é lida em boot e toda escrita;
   o tools/list e o pacote do chat filtram a tool `rodar_comando` para o modelo
   nem sonhar que ela existe. */
let controleCache = true;

export function controleDeMaquinaAtivo(): boolean {
  return controleCache;
}

export async function gravarControleDeMaquina(v: boolean): Promise<void> {
  await q(
    `INSERT INTO maquinas_cfg (chave, valor, atualizado_em) VALUES ('controle_ativo', $1, now())
     ON CONFLICT (chave) DO UPDATE SET valor = $1, atualizado_em = now()`,
    [v ? "1" : "0"],
  );
  controleCache = v;
}

/* ------------------------------------------------------------------ REST ---- */

export function criarPareamento(u: Usuario, alvo: string, nomeBruto: string) {
  const nome = validarNome(nomeBruto);
  const token = randomBytes(20).toString("hex"); // mesmo formato de chave: sem segredo em log
  return q(
    `INSERT INTO pareamentos (tenant, nome, token_hash, expira_em)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [alvo, nome, hashChave(token), PAREAMENTO_SEG],
  ).then(() => ({
    tenant: alvo,
    nome,
    token,
    expira_em: new Date(Date.now() + PAREAMENTO_SEG * 1000).toISOString(),
    segundos: PAREAMENTO_SEG,
  }));
}

/* v3.79: alvo é SEMPRE a conta do usuário (inclusive admin) — não existe mais a listagem
   global, que era o caminho pelo qual o admin via a máquina de outra conta. */
export async function listarMaquinas(alvo: string) {
  const r = await q<any>(
    `SELECT tenant, host, nome, so, usuario_win, ativo, visto_em, ultimo_comando_em, criado_em
     FROM maquinas WHERE tenant = $1 ORDER BY host`,
    [alvo],
  );
  return {
    maquinas: r.rows.map((m: any) => ({
      ...m,
      online: ligacoes.has(chaveDaMaquina(m.tenant, m.host)),
      desde: ligacoes.get(chaveDaMaquina(m.tenant, m.host))?.desde ?? null,
    })),
    chaves: await listarChaves(alvo),
  };
}

export async function mudarMaquina(u: Usuario, alvo: string, host: string, corpo: Record<string, any>) {
  if (typeof corpo.ativo !== "boolean") throw new HttpError(422, "ativo deve ser booleano");
  const r = await q(
    `UPDATE maquinas SET ativo = $3 WHERE tenant = $1 AND host = $2 RETURNING tenant, host, nome, ativo`,
    [alvo, host, corpo.ativo],
  );
  if (!r.rowCount) throw new HttpError(404, "máquina não encontrada");
  if (!corpo.ativo) {
    const l = ligacoes.get(chaveDaMaquina(alvo, host));
    if (l) {
      invalidarLigacao(l, queda("resultado desconhecido: máquina desativada após o despacho"));
      log(`maquinas: ${alvo}|${host} DESATIVADA → conexão derrubada`);
    }
  }
  void u;
  return r.rows[0];
}

export async function apagarMaquina(alvo: string, host: string) {
  const r = await q(`DELETE FROM maquinas WHERE tenant = $1 AND host = $2 RETURNING tenant, host`, [alvo, host]);
  const l = ligacoes.get(chaveDaMaquina(alvo, host));
  if (l) invalidarLigacao(l, queda("resultado desconhecido: máquina removida após o despacho"));
  if (!r.rowCount) throw new HttpError(404, "máquina não encontrada");
  await q(
    `INSERT INTO maquinas_revogadas (tenant, host, revogado_em) VALUES ($1, $2, now())
     ON CONFLICT (tenant, host) DO UPDATE SET revogado_em = now()`,
    [alvo, host],
  );
  return { removida: r.rows[0] };
}

/* T071 (3.88.0): traduz o exit do comando em veredito. `sem-resultado` é o caso que mais
   enganava: busca que não acha nada volta exit 1 SEM texto (Select-String/findstr) e entrava
   na conta como falha da ferramenta. */
/* T071 (3.89.0): a busca que ACHOU também era contada como falha — `buscar_arquivos` e
   `grep_remoto` devolvem os arquivos no stdout e saem com exit ≠ 0 (o `ls`/`dir` de trás
   fecha diferente). Medido: 3 das 9 "falhas" traziam a lista inteira no stdout. Regra nova:
   saída com conteúdo + stderr vazio, em tool de BUSCA, é `ok` — não há erro para relatar. */
const TOOLS_DE_BUSCA = /(^|:)(buscar_arquivos|grep_remoto)$/;

function vereditoDoComando(exit: number, stdout: string, stderr: string, origem = ""): string {
  if (exit === 0) return "ok";
  if (exit === -124) return "timeout";
  const temTexto = !!(stdout ?? "").trim();
  if (TOOLS_DE_BUSCA.test(origem) && temTexto && !(stderr ?? "").trim()) return "ok";
  if (!temTexto && !(stderr ?? "").trim()) return "sem-resultado";
  return "falha";
}

/* T071 (3.89.0): o PowerShell -EncodedCommand embrulha throw/erro em CLIXML
   (`#< CLIXML><Objs…<S S="Error">texto</S>`). O ledger guardava o XML cru — 42 linhas nos
   últimos 30 dias — e quem lê o log via lixo em volta do erro. Aqui o stderr é decodificado
   ANTES de ir para o banco e para a resposta da tool. */
function limparStderr(bruto: string): string {
  const s = String(bruto ?? "");
  if (!s.includes("#< CLIXML")) return s;
  const blocos = s.match(/<S S="Error">([\s\S]*?)<\/S>/g) ?? [];
  if (!blocos.length) return s.replace(/#< CLIXML[\s\S]*?<\/Objs>/, "").trim();
  const texto = blocos
    .map((b) => b.replace(/<[^>]*>/g, ""))
    .join(" ")
    .replaceAll("_x000D__x000A_", " ")
    .replaceAll("_x000A_", " ")
    .replace(/\s+/g, " ")
    .trim();
  return texto || s;
}

/* Prazo sinalizado pelo cliente. A falta de resposta tem tratamento próprio na fila. */
function stderrDePrazo(stderr: string, espera: number, dica: string): string {
  const s = String(stderr ?? "");
  const cliente = s.includes("mata-árvore");
  const quem = cliente
    ? `o cliente da máquina matou o comando no limite de ${espera}s`
    : `o cliente informou que o comando atingiu o prazo de ${espera}s`;
  return `PRAZO ESGOTADO: ${quem}. ${PRAZO_HERMES}${dica}` + (s.trim() ? ` [saída parcial] ${s.trim()}` : "");
}

/* T071 (3.89.0): descobre o sistema quando o cliente não declara (cliente antigo) e guarda
   no cadastro — o palpite anterior mandava comando Linux para máquina Windows. */
async function descobrirSo(l: Ligacao, alvo: string, host: string): Promise<void> {
  try {
    const r = await fila(l, 15, "uname -s || ver", false);
    const t = `${r.stdout}\n${r.stderr}`.toLowerCase();
    const so = t.includes("windows") || t.includes("microsoft") ? "windows" : t.includes("linux") ? "linux" : "";
    if (!so) return;
    l.so = so;
    await q(`UPDATE maquinas SET so = $3 WHERE tenant = $1 AND host = $2`, [alvo, host, so]);
    log(`maquinas: SO descoberto ${alvo}|${host} -> ${so}`);
  } catch {
    /* sem SO: as tools avisam em vez de mandar o comando da família errada */
  }
}

/** T071 (3.89.0): corrige o SO cadastrado quando a saída prova o contrário (marca de Windows). */
export async function corrigirSo(alvo: string, host: string, so: string): Promise<void> {
  const l = ligacoes.get(chaveDaMaquina(alvo, host));
  if (l) l.so = so;
  await q(`UPDATE maquinas SET so = $3 WHERE tenant = $1 AND host = $2`, [alvo, host, so]).catch(() => undefined);
  log(`maquinas: SO CORRIGIDO ${alvo}|${host} -> ${so}`);
}

/* T071 (3.89.0): registro por chamada das tools que NÃO passam por shell (search, ingest,
   chat, painel, rodar_python). Antes elas não deixavam linha nenhuma no ledger — 0 linhas em
   30 dias — e metade das ferramentas ficava invisível para qualquer revisão de uso. */
export async function registrarTool(
  alvo: string,
  host: string,
  tool: string,
  ms: number,
  ok: boolean,
  resumo: string,
  origem?: string,
): Promise<void> {
  await q(
    `INSERT INTO comandos_log (tenant, host, cmd, exit, stdout, stderr, ms, origem, veredito)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [alvo, host, `[tool] ${tool}`, ok ? 0 : 1, resumo.slice(0, 4000), ok ? "" : resumo.slice(0, 4000), ms, origem ?? `tool:${tool}`, ok ? "ok" : "falha"],
  ).catch((e) => log(`maquinas: registro da tool falhou: ${(e as Error).message}`));
}

export function resultadoToolFalhou(r: unknown): boolean {
  return !!r && typeof r === "object" && "ok" in r && r.ok === false;
}

/* T071 (3.92.0): o PAINEL também deixa linha por chamada. Antes só o MCP registrava:
   186 mensagens em 23 conversas do chat do painel e ZERO linhas no ledger (medido em
   produção em 03/12) — a revisão de uso não enxergava por onde o dono mais usa. */
export async function registrarPainel(
  alvo: string,
  rota: string,
  ms: number,
  ok: boolean,
  resumo: string,
): Promise<void> {
  await registrarTool(alvo, "servidor", rota, ms, ok, resumo, `painel:${rota}`);
}

/* T071 (3.92.0): recusa ANTES de executar também deixa linha. O 422 do teto, o
   interruptor desligado e a máquina fora do ar não chegavam ao ledger (medido: a
   chamada recusada em 03/12 não deixou linha nenhuma) — a revisão ficava cega
   justo para o que o servidor recusou. */
async function registrarRecusa(
  alvo: string,
  host: string,
  cmd: string,
  origem: string,
  motivo: string,
): Promise<void> {
  await q(
    `INSERT INTO comandos_log (tenant, host, cmd, exit, stdout, stderr, ms, origem, veredito)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [alvo, host, cmd.slice(0, 2000), 1, "", motivo.slice(0, 4000), 0, origem, "falha"],
  ).catch((e) => log(`maquinas: registro da recusa falhou: ${(e as Error).message}`));
}

export async function listarLog(alvo: string | null, host: string | null, limite: number) {
  const r = await q<any>(
    `SELECT tenant, host, cmd, exit, veredito, stdout, stderr, ms, origem, criado_em
     FROM comandos_log WHERE ($1::text IS NULL OR tenant = $1) AND ($2::text IS NULL OR host = $2)
     ORDER BY id DESC LIMIT $3`,
    [alvo, host, Math.min(500, Math.max(1, limite))],
  );
  return { log: r.rows };
}

/* ----------------------------------------------------------------- RUN ------ */

export async function rodar(
  u: Usuario,
  alvo: string,
  host: string,
  cmd: string,
  timeoutSeg: number | undefined,
  origem: string,
  stdoutMax = SAIDA_COMANDO_MAX,
  background = false,
  prazo?: number,
): Promise<{ exit: number; stdout: string; stderr: string; truncado: boolean; ms: number; host: string }> {
  if (typeof cmd !== "string" || !cmd.trim()) {
    await registrarRecusa(alvo, host, String(cmd ?? ""), origem, "cmd é obrigatório");
    throw new HttpError(422, "cmd é obrigatório");
  }
  /* T044: comandos montados pelo servidor (lote/sessão/env) chegam codificados em base64
     UTF-16LE e inflam ~11x — o teto tem de ser o do envelope, não o do texto do usuário. */
  /* v3.49.3 — o teto de 4000 é para o TEXTO do usuário; todo comando montado por uma tool
     (origem no formato `<origem>:<tool>`) já vem em base64 UTF-16 e infla ~11x. Antes só
     três tools eram reconhecidas: capturar_tela (script grande) batia em "cmd longo demais:
     4022 chars" e a ferramenta parava de funcionar. */
  const envelope = origem.startsWith("tool ") || origem.includes(":");
  const teto = envelope ? 60000 : 4000;
  if (cmd.length > teto) {
    const motivo = `cmd longo demais: ${cmd.length} chars (teto ${teto})`;
    await registrarRecusa(alvo, host, cmd, origem, motivo);
    throw new HttpError(422, motivo);
  }
  if (!controleCache) {
    await registrarRecusa(alvo, host, cmd, origem, CONTROLE_MAQUINAS_DESLIGADO);
    throw new HttpError(409, CONTROLE_MAQUINAS_DESLIGADO);
  }
  const espera = background
    ? TIMEOUT_BG
    : Math.min(TIMEOUT_MAX, Math.max(1, Number(timeoutSeg ?? TIMEOUT_PADRAO) || TIMEOUT_PADRAO));
  const chave = chaveDaMaquina(alvo, host);
  const l = ligacoes.get(chave);
  if (!l) {
    const motivo = "máquina fora do ar (nenhum cliente conectado com esse nome)";
    await registrarRecusa(alvo, host, cmd, origem, motivo);
    throw new HttpError(404, motivo);
  }

  const t0 = Date.now();
  const resultado = await fila(l, espera, cmd, background, prazo);
  if (resultado.transporte === "prazo_na_fila") {
    await registrarRecusa(alvo, host, cmd, origem, resultado.stderr);
    throw new HttpError(504, resultado.stderr);
  }
  if (resultado.transporte === "antes_do_envio") {
    await registrarRecusa(alvo, host, cmd, origem, resultado.stderr);
    throw new HttpError(503, resultado.stderr);
  }
  const ms = Date.now() - t0;
  const stdoutBruto = resultado.stdout ?? "";
  const stdout = stdoutBruto.slice(0, stdoutMax);
  /* T071 (3.89.0): CLIXML decodificado e prazo com dono nomeado — antes os dois chegavam
     crus na tool e no ledger (42 linhas de XML e 37 "mata-árvore" em 30 dias). */
  const stderrOriginal = limparStderr(resultado.stderr ?? "");
  let stderrLimpo = stderrOriginal;
  if (resultado.exit === -124) {
    const dica = origem === "rest" || origem.endsWith(":rodar_comando") ? DICA_PRAZO_COMANDO : "";
    stderrLimpo = resultado.transporte ? stderrOriginal + dica : stderrDePrazo(stderrOriginal, espera, dica);
  }
  const stderr = stderrLimpo.slice(0, ERRO_COMANDO_MAX);
  const truncado = resultado.truncado === true || stdout.length < stdoutBruto.length || stderr.length < stderrLimpo.length;
  await q(
    `INSERT INTO comandos_log (tenant, host, cmd, exit, stdout, stderr, ms, origem, veredito)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [alvo, host, cmd, resultado.exit, stdout.slice(0, 20000), stderr, ms, origem, resultado.transporte === "queda" ? "queda" : vereditoDoComando(resultado.exit, stdout, stderr, origem)],
  ).catch((e) => log(`maquinas: auditoria falhou: ${(e as Error).message}`));
  /* Todo comando despachado registra atividade, inclusive quando a resposta se perde. */
  await q(`UPDATE maquinas SET ultimo_comando_em = now() WHERE tenant = $1 AND host = $2`, [
    alvo,
    host,
  ]).catch((e) => log(`maquinas: ultimo_comando_em falhou: ${(e as Error).message}`));
  if (resultado.transporte === "queda") throw new HttpError(503, stderr);
  void u;
  return { exit: resultado.exit, stdout, stderr, truncado, ms, host };
}

/** Serial por máquina (regra herdada do túnel: fila no mesmo host) + teto de tempo. */
function fila(l: Ligacao, espera: number, cmd: string, bg = false, prazo?: number) {
  const expirado: ResultadoFila = {
    exit: -124, stdout: "", stderr: "prazo do lote esgotado na fila; comando não enviado", transporte: "prazo_na_fila",
  };
  let relFila: ReturnType<typeof setTimeout> | undefined;
  const proximo = l.cauda.then(
    () =>
      new Promise<ResultadoFila>((resolve) => {
        clearTimeout(relFila);
        const restante = prazo === undefined ? undefined : prazo - performance.now();
        if (restante !== undefined && restante <= 0) {
          resolve(expirado);
          return;
        }
        const esperaDespacho = restante === undefined ? espera : Math.min(espera, Math.ceil(restante / 1000));
        if (ligacoes.get(chaveDaMaquina(l.tenant, l.host)) !== l || l.ws.readyState !== WebSocket.OPEN) {
          resolve({ exit: -1, stdout: "", stderr: "conexão indisponível antes do despacho; comando não enviado", transporte: "antes_do_envio" });
          return;
        }
        const id = randomBytes(16).toString("hex");
        const terminar = (r: ResultadoFila) => {
          if (l.pendente?.id !== id) return;
          l.pendente = null;
          clearTimeout(religio);
          resolve(r);
        };
        l.pendente = { id, terminar };
        const religio = setTimeout(() => {
          const resultado: ResultadoFila = {
            exit: -124, stdout: "", transporte: "prazo",
            stderr: `PRAZO ESGOTADO no servidor: resultado desconhecido; sem resposta em ${esperaDespacho + 8}s após o despacho. ${PRAZO_HERMES}`,
          };
          if (l.correlaciona) terminar(resultado);
          else invalidarLigacao(l, resultado);
        }, (esperaDespacho + 8) * 1000);
        const falhaEnvio = () => {
          if (l.pendente?.id === id)
            invalidarLigacao(l, queda("resultado desconhecido: falha no transporte durante o despacho"));
        };
        try {
          const quadro = { cmd, rotulo: cmd.slice(0, 60), espera: esperaDespacho, bg, ...(l.correlaciona ? { exec_id: id } : {}) };
          l.ws.send(JSON.stringify(quadro), (erro) => {
            if (erro) falhaEnvio();
          });
        } catch {
          falhaEnvio();
        }
      }),
  );
  l.cauda = proximo.catch(() => undefined);
  if (prazo === undefined) return proximo;
  const aguardando = new Promise<ResultadoFila>((resolve) => {
    relFila = setTimeout(() => resolve(expirado), Math.max(0, Math.ceil(prazo - performance.now())));
  });
  return Promise.race([proximo, aguardando]);
}

/* ------------------------------------------- chave assada no cliente (v3.7) --
   O painel gera um exe com a chave colada no fim do arquivo (trailer
   JSON + tamanho + magic). A chave: (a) pertence ao usuario que gerou;
   (b) so abre o cano de maquina — jamais REST/chat/painel; (c) desde a v3.10
   serve para VARIAS maquinas: cada uma ativa e recebe o token definitivo dela
   (bloquear/apagar continua sendo por maquina); (d) vence em 1 ano, e cada
   ativacao empurra o vencimento para +1 ano (T073, v3.99.0) — o cliente recoloca
   a chave no exe a cada auto-update, entao o arquivo baixado continua copiavel;
   (e) remover no painel corta na hora, ativada ou nao (depois de ativada =
   apaga a maquina inteira). NADA de autostart no boot: conecta quando o
   dono roda, reconecta enquanto aberto. */

const MAGIC_CLIENTE = "MRQK";
const CHAVE_CLIENTE_SEG = 365 * 24 * 3600; // v3.10.2: sem tela de chave, o arquivo baixado vale por um ano
const BIN_CLI = process.env.NEXOS_CLIENTE_DIR ?? path.join(process.cwd(), "agente", "bin");

export async function gerarClienteBinario(alvo: string, plataforma: "win" | "linux", nomeBruto: string) {
  const token = randomBytes(20).toString("hex");
  const nome = String(nomeBruto ?? "").trim().slice(0, 64);
  await q(
    `INSERT INTO chaves_cliente (tenant, nome, token_hash, expira_em) VALUES ($1, $2, $3, now() + make_interval(secs => $4))`,
    [alvo, nome, hashChave(token), CHAVE_CLIENTE_SEG],
  );
  const arqBase = plataforma === "win" ? "nexos-cliente-win.exe" : "nexos-cliente-linux";
  const bin = fs.readFileSync(path.join(BIN_CLI, arqBase));
  const payload = Buffer.from(JSON.stringify({ v: 1, k: token }), "utf8");
  const rodape = Buffer.alloc(8);
  rodape.writeUInt32BE(payload.length, 0);
  rodape.write(MAGIC_CLIENTE, 4, "ascii");
  const arquivo = plataforma === "win" ? `nexos-cliente-${alvo}.exe` : `nexos-cliente-${alvo}`;
  log(`maquinas: CLIENTE GERADO para ${alvo} (${plataforma}, nome="${nome}")`);
  return { buf: Buffer.concat([bin, payload, rodape]), arquivo };
}

/* v3.10.1: a tela baixava por fetch+blob e o Edge/Chrome passou a bloquear os
 * downloads seguintes ("Precisa de autorização para transferir"). O bilhete é a
 * autorização de UM download por navegação comum: curto (2 min), uso único e
 * preso ao tenant — o endereço não carrega a chave do painel. */
const bilhetes = new Map<string, { tenant: string; plat: string; exp: number }>();
const BILHETE_MS = 120_000;

export function emitirBilheteCliente(alvo: string, plataforma: string) {
  const agora = Date.now();
  for (const [k, v] of bilhetes) if (v.exp < agora) bilhetes.delete(k);
  const t = randomBytes(18).toString("hex");
  bilhetes.set(t, { tenant: alvo, plat: plataforma, exp: agora + BILHETE_MS });
  return { bilhete: t, segundos: Math.floor(BILHETE_MS / 1000) };
}

export function resgatarBilheteCliente(t: string): { tenant: string; plat: string } | null {
  const v = bilhetes.get(String(t ?? ""));
  if (!v) return null;
  bilhetes.delete(String(t)); // uso único, mesmo se o download falhar depois
  if (v.exp < Date.now()) return null;
  return { tenant: v.tenant, plat: v.plat };
}

export async function listarChaves(alvo: string | null) {
  const r = alvo
    ? await q<any>(
        `SELECT token_hash, tenant, nome, usada, host_ativado, ativacoes, criado_em, expira_em
         FROM chaves_cliente WHERE tenant = $1 ORDER BY criado_em DESC`,
        [alvo],
      )
    : await q<any>(
        `SELECT token_hash, tenant, nome, usada, host_ativado, ativacoes, criado_em, expira_em
         FROM chaves_cliente ORDER BY criado_em DESC`,
      );
  return r.rows.map((c: any) => ({ ...c, id: String(c.token_hash).slice(0, 16) }));
}

export async function revogarChaveCliente(u: Usuario, id: string) {
  const r = await q<any>(
    `SELECT token_hash, tenant, usada, host_ativado FROM chaves_cliente WHERE token_hash LIKE $1 || '%'`,
    [id],
  );
  if (!r.rowCount) throw new HttpError(404, "chave nao encontrada");
  const ch = r.rows[0];
  if (!u.operador && ch.tenant !== u.tenant) throw new HttpError(404, "chave nao encontrada");
  /* v3.10: cortar a chave para NOVAS ativações; as máquinas já ativadas ficam com o
     token próprio delas — bloquear ou apagar continua sendo ação POR MÁQUINA. */
  const rCont = await q<any>(`SELECT ativacoes FROM chaves_cliente WHERE token_hash = $1`, [ch.token_hash]);
  const mantidas = Number(rCont.rows[0]?.ativacoes ?? 0);
  await q(`DELETE FROM chaves_cliente WHERE token_hash = $1`, [ch.token_hash]);
  log(`maquinas: CHAVE REVOGADA ${ch.tenant} (ativacoes=${mantidas} — máquinas mantidas)`);
  return { cortada: true, maquinas_mantidas: mantidas };
}

/* ------------------------------------------------------------------ HUB ----- */

type OiFrame = { token?: string; host?: string; os?: string; user?: string; v?: string; exec_id?: boolean };

async function receberOi(ws: WebSocket, oi: OiFrame, httpBase = ""): Promise<void> {
  const host = String(oi.host ?? "").trim().slice(0, 128);
  const token = String(oi.token ?? "").trim();
  if (!host || !token) {
    ws.send(JSON.stringify({ ack: "negado", motivo: "oi sem host/token" }));
    log(`maquinas: RECUSA oi incompleto (host="${host}" token=${token ? "sim" : "nao"})`);
    ws.close();
    return;
  }
  const hash = hashChave(token);

  // 1) token de máquina (reconexão) — o host declarado DEVE bater com o dono do token
  const m = await q<any>(
    `SELECT tenant, host, nome, ativo FROM maquinas WHERE token_hash = $1 AND host = $2`,
    [hash, host],
  );
  let registro: { tenant: string; host: string; nome: string } | null = null;
  let tokenNovo: string | null = null;
  if (m.rowCount) {
    if (!m.rows[0].ativo) {
      ws.send(JSON.stringify({ ack: "negado", motivo: "máquina desativada" }));
      log(`maquinas: REJEITADO ${m.rows[0].tenant}|${host} (desativada)`);
      ws.close();
      return;
    }
    const lin = m.rows[0] as { tenant: string; host: string; nome: string };
    registro = lin;
    await q(`UPDATE maquinas SET visto_em = now(), so = $3, usuario_win = $4 WHERE tenant = $1 AND host = $2`, [
      lin.tenant, lin.host, String(oi.os ?? "").slice(0, 40), String(oi.user ?? "").slice(0, 64),
    ]);
  } else {
    const c = await q<any>(`SELECT tenant, nome, usada, expira_em, criado_em FROM chaves_cliente WHERE token_hash = $1`, [hash]);
    if (c.rowCount) {
      // 1b) chave assada no cliente baixado do painel: ativa na primeira maquina e queima
      const ch = c.rows[0];
      /* v3.10: o cliente baixado serve para VÁRIAS máquinas. A validade da chave é a
       * janela de ATIVAÇÃO; cada máquina recebe token próprio na primeira conexão,
       * então bloquear/apagar uma não mexe nas outras. Cortar a chave só impede
       * ativações novas — quem já ativou continua com o token dele. */
      if (new Date(ch.expira_em).getTime() < Date.now()) {
        ws.send(JSON.stringify({ ack: "negado", motivo: "chave do cliente expirada — gere um cliente novo" }));
        log(`maquinas: TENTATIVA com chave vencida host=${host}`);
        ws.close();
        return;
      }
      /* v3.12: máquina apagada no painel não volta com o MESMO cliente baixado */
      const rev = await q<any>(
        `SELECT revogado_em FROM maquinas_revogadas WHERE tenant = $1 AND host = $2`,
        [ch.tenant, host],
      );
      if (rev.rowCount && new Date(ch.criado_em).getTime() <= new Date(rev.rows[0].revogado_em).getTime()) {
        ws.send(JSON.stringify({ ack: "negado", motivo: "máquina removida do painel — baixe um cliente novo" }));
        log(`maquinas: REJEITADO ${ch.tenant}|${host} (máquina revogada; chave anterior à remoção)`);
        ws.close();
        return;
      }
      tokenNovo = randomBytes(20).toString("hex");
      const rMaq = await q<any>(
        `INSERT INTO maquinas (tenant, host, nome, so, usuario_win, token_hash)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant, host) DO UPDATE SET so = EXCLUDED.so,
           usuario_win = EXCLUDED.usuario_win, token_hash = EXCLUDED.token_hash, visto_em = now()
         RETURNING (xmax = 0) AS nova`,
        [ch.tenant, host, host, String(oi.os ?? "").slice(0, 40), String(oi.user ?? "").slice(0, 64), hashChave(tokenNovo)],
      );
      const nova = rMaq.rows[0]?.nova === true;
      /* T073 (3.99.0): a chave do cliente é MULTI-máquina e não vence enquanto for usada.
         Cada ativação empurra o vencimento para +1 ano — a mesma chave baixada hoje
         continua servindo para copiar o exe em 2027/2028, desde que alguma máquina a use
         uma vez por ano. Só a revogação no painel corta. */
      await q(
        `UPDATE chaves_cliente SET usada = true, host_ativado = COALESCE(host_ativado, $2),
           ativacoes = ativacoes + $3, expira_em = now() + make_interval(secs => $4)
         WHERE token_hash = $1`,
        [hash, host, nova ? 1 : 0, CHAVE_CLIENTE_SEG],
      );
      registro = { tenant: ch.tenant, host, nome: host };
      log(`maquinas: CLIENTE ATIVADO ${ch.tenant}|${host}${nova ? "" : " (reinstalação da mesma máquina)"}`);
    } else {
    // 2) token de pareamento (primeira vez): usa e cria a máquina
    const p = await q<any>(
      `SELECT tenant, nome, expira_em, usado FROM pareamentos WHERE token_hash = $1`,
      [hash],
    );
    if (!p.rowCount) {
      ws.send(JSON.stringify({ ack: "negado", motivo: "token desconhecido" }));
      log(`maquinas: REJEITADO host=${host} token invalido`);
      ws.close();
      return;
    }
    const par = p.rows[0];
    if (par.usado || new Date(par.expira_em).getTime() < Date.now()) {
      ws.send(JSON.stringify({ ack: "negado", motivo: "pareamento vencido ou já usado" }));
      log(`maquinas: REJEITADO host=${host} pareamento velho`);
      ws.close();
      return;
    }
    tokenNovo = randomBytes(20).toString("hex");
    await q(
      `INSERT INTO maquinas (tenant, host, nome, so, usuario_win, token_hash)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant, host) DO UPDATE SET nome = EXCLUDED.nome, so = EXCLUDED.so,
         usuario_win = EXCLUDED.usuario_win, token_hash = EXCLUDED.token_hash, visto_em = now()`,
      [par.tenant, host, par.nome, String(oi.os ?? "").slice(0, 40), String(oi.user ?? "").slice(0, 64), hashChave(tokenNovo)],
    );
    await q(`UPDATE pareamentos SET usado = true WHERE token_hash = $1`, [hash]);
    registro = { tenant: par.tenant, host, nome: par.nome };
    log(`maquinas: PAREADA ${par.tenant}|${host}`);
    }
  }

  const reg = registro; // estreitamento final (todos os caminhos acima já garantem; TS não prova com await no meio)
  if (!reg) {
    ws.send(JSON.stringify({ ack: "negado", motivo: "interno" }));
    ws.close();
    return;
  }
  if (ws.readyState !== WebSocket.OPEN) return;
  const chave = chaveDaMaquina(reg.tenant, reg.host);
  const rotulo = `${reg.tenant}|${reg.host}`;
  const antiga = ligacoes.get(chave);
  if (antiga && antiga.ws !== ws) {
    invalidarLigacao(antiga, queda("resultado desconhecido: conexão substituída após o despacho"));
    log(`maquinas: SUBSTITUIDO ${rotulo}`);
  }
  const lig: Ligacao = {
    httpBase,
    ws,
    tenant: reg.tenant,
    host: reg.host,
    nome: reg.nome,
    so: String(oi.os ?? ""),
    user: String(oi.user ?? ""),
    desde: new Date().toISOString(),
    correlaciona: oi.exec_id === true,
    pendente: null,
    cauda: Promise.resolve(),
  };
  ligacoes.set(chave, lig);
  ws.send(JSON.stringify(tokenNovo ? { ack: "ok", token: tokenNovo } : { ack: "ok" }));
  log(`maquinas: ONLINE ${rotulo} (so=${lig.so || "?"} user=${lig.user || "?"} vers=${String(oi.v ?? "?")})`);
  /* T071 (3.89.0): cliente antigo não manda `os` no aperto de mão, e o servidor caía no
     palpite — mandou comando Linux (`/bin/sh`, `ls`, `ps`) para máquina Windows: 69 comandos,
     todos vermelhos, até 28/10. Sem `os`, agora o servidor PERGUNTA e guarda a resposta. */
  if (!lig.so) void descobrirSo(lig, reg.tenant, reg.host);

  ws.on("message", (bytes) => {
    let r: any;
    try {
      r = JSON.parse(String(bytes));
    } catch {
      return;
    }
    const pendente = lig.pendente;
    if (r && Number.isInteger(r.exit) && pendente &&
        (lig.correlaciona ? r.exec_id === pendente.id : r.exec_id === undefined)) {
      pendente.terminar({ exit: r.exit, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? ""), truncado: r.truncado === true });
    }
  });
  ws.on("close", (codigo, motivoDaRede) => {
    const eraAtual = ligacoes.get(chave) === lig;
    retirarLigacao(lig, queda("resultado desconhecido: conexão caiu após o despacho"));
    if (eraAtual) {
      /* v3.13.1: o código do fechamento é o que faltava para distinguir "o cliente
       * saiu por fora" (1006/sem código = processo morto) de recusa de protocolo
       * (1002/1008) ou cano parado no meio (1001). Sem isto o log ficava mudo. */
      const porque = String(motivoDaRede || "").slice(0, 80);
      log(`maquinas: OFFLINE ${rotulo} (código ${codigo || "?"}${porque ? ` — ${porque}` : ""}, vivo ${Math.round((Date.now() - new Date(lig.desde).getTime()) / 1000)}s)`);
    }
  });
  ws.on("error", () => { /* close cuida da limpeza */ });
}

export function anexarHubMaquinas(server: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    let path = "";
    try {
      path = new URL(req.url ?? "", "http://int").pathname;
    } catch {
      path = "";
    }
    if (path !== "/maquina/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let aguardandoOi = true;
      ws.once("message", (bytes) => {
        aguardandoOi = false;
        let oi: OiFrame = {};
        try {
          oi = JSON.parse(String(bytes));
        } catch {
          /* nega embaixo */
        }
        void receberOi(ws, oi, (() => {
          const proto = String(req.headers["x-forwarded-proto"] ?? (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http");
          const h = String(req.headers.host ?? "");
          return h ? `${proto}://${h}` : "";
        })());
      });
      setTimeout(() => {
        if (aguardandoOi) {
          try { ws.close(); } catch { /* ignore */ }
        }
      }, 10_000).unref?.();
    });
  });
  // heartbeat: Traefik fecha cano ocioso; Ping 25s é a receita provada no túnel
  setInterval(() => {
    for (const [, l] of ligacoes) {
      try { l.ws.ping(); } catch { /* ignore */ }
    }
  }, 25_000).unref?.();
}

/** Alvo de escopo: comum = sempre o próprio; operador = ?tenant ou o próprio. */
/** plataforma da máquina ENQUANTO conectada (as ferramentas precisam para escolher o builder PS/sh) */
export function soConectado(alvo: string, host: string): string | null {
  return ligacoes.get(chaveDaMaquina(alvo, host))?.so ?? null;
}

/** URL de retorno que a máquina viu no handshake (canal one-time p/ escrever_arquivo) */
export function httpBaseDaMaquina(alvo: string, host: string): string | null {
  return ligacoes.get(chaveDaMaquina(alvo, host))?.httpBase || null;
}

/** v3.79 (dono, 26/11): máquina é PRIVADA de quem a pareou — admin incluído.
 *  Antes o papel de operador mirava qualquer dono; agora o alvo é sempre a própria
 *  conta, e é este ponto único que todas as tools de máquina consultam. */
export function alvoMaquina(u: Usuario): string {
  return u.tenant;
}

/* ------------------------------- canal de VOLTA (máquina -> servidor) -------
   O upload de ida (`criarUpload` + `GET /maquina/u`) leva arquivo do servidor
   para a máquina. Este é o sentido contrário: a máquina faz POST do arquivo e
   o servidor guarda como ANEXO (print, imagem, log) — sem base64 no WebSocket
   e sem o teto de resposta. Chave one-time, presa à máquina, TTL de 5 min. */

export type Recebimento = { tenant: string; host: string; nome: string; mime: string; expira: number };
const recebimentos = new Map<string, Recebimento>();

export function criarRecebimento(tenant: string, host: string, nome: string, mime: string): string {
  const chave = randomBytes(16).toString("hex");
  recebimentos.set(chave, { tenant, host, nome, mime, expira: Date.now() + 5 * 60_000 });
  if (recebimentos.size > 64) {
    const agora = Date.now();
    for (const [k, r] of recebimentos) if (r.expira < agora || recebimentos.size > 64) recebimentos.delete(k);
  }
  return chave;
}

export function consumirRecebimento(chave: string, host: string): Recebimento | null {
  const r = recebimentos.get(chave);
  if (!r || r.expira < Date.now() || r.host !== host) return null;
  recebimentos.delete(chave);
  return r;
}
