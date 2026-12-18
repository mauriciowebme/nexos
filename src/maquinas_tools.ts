/**
 * Ferramentas de máquina PORTADAS do túnel (servidor_py/mcp.py) — mesma cara, mesmos
 * builders de comando comprovados em rua (JPPC/JNOOT/SrvIAGO). Nada roda aqui: cada
 * tool monta UM script (PowerShell -EncodedCommand no Windows; /bin/sh na Linux) e
 * passa pelo funil único `rodar()` (interruptor geral, dono da máquina, fila, timeout,
 * auditoria). Nomes idênticos aos do túnel: quem usava o túnel usa igual.
 *
 * Fase 2 concluída em 3.91.0: capturar_tela, baixar_arquivo, gui e gui_uia foram portados do
 * túnel; fica de fora `processo_longo` (o rodar_comando com background cobre).
 *
 * 3.95.0 — `navegador` voltou, por outro caminho: o cliente Node não fala CDP, então o servidor
 * MANDA uma ponte (`src/navegador_ponte.js`, sem npm, usa fetch/WebSocket globais do node >= 21)
 * e chama `node ponte.js <acao> <args base64>` a cada ação. O navegador (Edge/Chrome) fica vivo
 * entre as chamadas num user-data-dir próprio — é o olho do modelo na máquina do dono, com DOM,
 * clique real e print, igual ao que o Hermes faz no servidor.
 */
import { randomBytes, createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HttpError } from "./errors";
import { GUI_UIA_PS } from "./gui_uia_ps";
import type { Usuario } from "./config";
import {
  rodar, alvoMaquina, chaveDaMaquina, soConectado, httpBaseDaMaquina, criarRecebimento, consumirRecebimento,
  corrigirSo, controleDeMaquinaAtivo, registrarTool, resultadoToolFalhou, PRAZO_HERMES, CONTROLE_MAQUINAS_DESLIGADO,
} from "./maquinas";
import { abrirAnexo, chaveDoEnvio, criarAnexo, idDoEnvio, mimePorNome, MAX_ANEXO, type AnexoMeta } from "./anexos";
import { q } from "./db";

/* ------------------------------------------------------------------ chassis */

/** aspas simples de literal PowerShell: ' -> '' */
const pq = (s: string): string => String(s).replaceAll("'", "''");

/** aspas simples de literal sh (shlex.quote): tudo entre ', com ' -> '\''  */
const sq = (s: string): string => {
  const t = String(s);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(t) && t.length > 0) return t;
  return `'${t.replaceAll("'", `'\\''`)}'`;
};

const b64 = (buf: Buffer): string => buf.toString("base64");

/** powershell -NoProfile -EncodedCommand <b64 utf-16le> (roundtrip garantido: utf16le nunca falha) */
export function psEncoded(script: string): string {
  /* v3.49.2 — o Add-Type escreve progresso em stderr (CLIXML) na primeira execução de cada
     processo, e isso sujava a leitura do resultado (o upload "parava em 0%"). Progresso
     silenciado em TODO script: stdout volta limpo. */
  const corpo = "$ProgressPreference='SilentlyContinue'\n" + script;
  const enc = Buffer.from(corpo, "utf16le").toString("base64");
  return `powershell -NoProfile -EncodedCommand ${enc}`;
}

/** corpo PS define $out; stdout volta base64-UTF8 (cmd cp850 corromperia acento) */
function psOut(corpo: string): string {
  return psEncoded(
    "$ErrorActionPreference='Stop'\n" + corpo +
      "\n$texto = ($out | Out-String).TrimEnd()\n" +
      "Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($texto)))\n",
  );
}

/** linha crua para /bin/sh -c (máquina Linux) */
const shCmd = (corpo: string): string => `/bin/sh -c ${sq(corpo)}`;

/** decodifica stdout que o script PS envolveu em base64; texto cru passa intacto */
function b64Out(saida: string): string {
  const bruto = String(saida ?? "");
  const limpo = bruto.replace(/\s+/g, "");
  if (!limpo || limpo.length % 4 !== 0 || !/^[A-Za-z0-9+/=]+$/.test(limpo)) return bruto.trim();
  try {
    const txt = Buffer.from(limpo, "base64").toString("utf8").trim();
    return !txt.includes("\uFFFD") && txt ? txt : bruto.trim();
  } catch {
    return bruto.trim();
  }
}

const saida = (so: string, res: { stdout: string }): string => {
  const txt = so === "windows" ? b64Out(res.stdout) : String(res.stdout ?? "").trim();
  /* T043: o PowerShell devolve CRLF (e `Out-String` às vezes CR solto). Sem normalizar,
     `listar_arquivos` entregava "C:\Windows\r" — valor quebrado para quem fosse abrir. */
  return txt.replace(/\r\n/g, "\n").replace(/\r/g, "");
};

/** T043: o PS 5.1 despeja a moldura do erro nativo (No linha:/CategoryInfo) no stderr.
 *  Ele vem colado numa linha só quando o erro atravessa o `2>&1` — então corta no marcador
 *  antes de filtrar linha a linha, senão o ruído sobrevive inteiro. */
function semRuidoPs(txt: string): string {
  let s = String(txt).replace(/\r/g, "");
  const corte = s.search(/(No linha:|At line:|CategoryInfo|FullyQualifiedErrorId)/i);
  if (corte > 0) s = s.slice(0, corte);
  return s
    .split("\n")
    .filter((l) => !/^\s*(\+|No linha:|At line:|CategoryInfo|FullyQualifiedErrorId|RemoteException)/i.test(l))
    .filter((l) => !/^\s*[~^]+\s*$/.test(l))
    .join("\n")
    .trim();
}

/** PowerShell -EncodedCommand cospe throw em CLIXML no stderr: fica só o texto do erro */
function stderrLimpo(res: { stderr?: string }, limite = 300): string {
  const s = semRuidoPs(String(res.stderr ?? ""));
  if (s.includes("#< CLIXML")) {
    const msgs = s.match(/<S S="Error">([\s\S]*?)<\/S>/g) ?? [];
    if (msgs.length) {
      let txt = msgs.map((m) => m.replace(/<[^>]*>/g, "")).join(" ");
      txt = txt.replaceAll("_x000D__x000A_", " ").replaceAll("_x000A_", " ");
      txt = txt.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (txt) return txt.slice(0, limite);
    }
  }
  return s.trim().slice(0, limite);
}

/** `powershell -Command "..."` vira -EncodedCommand (aspas do cmd.exe destruíam o script) */
export function psAutoencode(c: string): string {
  const baixo = c.toLowerCase();
  if (baixo.includes("encodedcommand") || !baixo.includes("-command")) return c;
  const t = baixo.replace(/^\s+/, "");
  if (!t.startsWith("powershell") && !t.startsWith("pwsh")) return c;
  const i = baixo.indexOf("-command");
  const resto = c.slice(i + "-command".length).replace(/^\s+/, "");
  if (resto.length < 2 || (resto[0] !== '"' && resto[0] !== "'") || !resto.endsWith(resto[0])) return c;
  let interior = resto.slice(1, -1);
  if (!interior) return c;
  interior = interior.replaceAll('\\"', '"').replaceAll("\\'", "'");
  return c.slice(0, i).replace(/\s+$/, "") + " -EncodedCommand " + Buffer.from(interior, "utf16le").toString("base64");
}

const NOME_ENV = /^[A-Za-z_][A-Za-z0-9_]*$/;
function validaEnv(env: unknown): Record<string, string> {
  if (!env) return {};
  if (typeof env !== "object" || Array.isArray(env)) throw new HttpError(422, "env deve ser objeto {CHAVE: valor}");
  const limpo: Record<string, string> = {};
  for (const [k0, v0] of Object.entries(env as Record<string, unknown>)) {
    const k = String(k0);
    const v = String(v0 ?? "");
    if (!NOME_ENV.test(k)) throw new HttpError(422, `nome de variavel invalido: ${k}`);
    if (/[\n\r]/.test(v)) throw new HttpError(422, `valor de ${k} nao pode conter nova-linha`);
    limpo[k] = v;
  }
  return limpo;
}
const envPsLinhas = (env: Record<string, string>): string =>
  Object.entries(env).map(([k, v]) => `$env:${k}='${pq(v)}'\n`).join("");
const envDentro = (env: Record<string, string>): string =>
  Object.entries(env).map(([k, v]) => `export ${k}=${sq(v)} && `).join("");

/* ------------------------------------------------------- uploads (canal HTTP p/ escrita) */

interface Upload {
  dados: Buffer;
  host: string;
  expira: number;
}
const uploads = new Map<string, Upload>();
/** v3.45: upload de arquivo GRANDE — a chave aponta para o arquivo no disco */
type UploadDisco = { caminho: string; nome: string; bytes: number; host: string; expira: number };
const uploadsDisco = new Map<string, UploadDisco>();

export function criarUploadDeArquivo(caminho: string, nome: string, bytes: number, host: string): string {
  const chave = randomBytes(16).toString("hex");
  uploadsDisco.set(chave, { caminho, nome, bytes, host, expira: Date.now() + 30 * 60_000 });
  if (uploadsDisco.size > 32) {
    const agora = Date.now();
    for (const [k, u] of uploadsDisco) if (u.expira < agora || uploadsDisco.size > 32) uploadsDisco.delete(k);
  }
  return chave;
}

/** v3.46: NÃO consome no primeiro GET — o destino pode ter caído no meio e pedir
 *  `Range` de novo. Cada chave vale até 5 acessos e expira em 30 min. */
export function consumirUploadDeArquivo(chave: string, host: string): UploadDisco | null {
  const u = uploadsDisco.get(chave) as (UploadDisco & { usos?: number }) | undefined;
  if (!u || u.expira < Date.now() || u.host !== host) return null;
  u.usos = (u.usos ?? 0) + 1;
  if (u.usos >= 5) uploadsDisco.delete(chave);
  return u;
}

/** o servidor guarda os bytes; a máquina-alvo BAIXA por curl com chave one-time (TTL 5min) */
export function criarUpload(dados: Buffer, host: string): string {
  const chave = randomBytes(16).toString("hex");
  uploads.set(chave, { dados, host, expira: Date.now() + 5 * 60_000 });
  if (uploads.size > 64) {
    const agora = Date.now();
    for (const [k, u] of uploads) if (u.expira < agora || uploads.size > 64) uploads.delete(k);
  }
  return chave;
}

export function consumirUpload(chave: string, host: string): Buffer | null {
  const u = uploads.get(chave);
  if (!u || u.expira < Date.now() || u.host !== host) return null;
  return u.dados;
}

/* ------------------------------------------------------------- sessões de pasta */

/* 3.91.7: a sessão guarda a pasta E as variáveis de ambiente. Antes era só a pasta:
   quem ativava um ambiente (venv, NODE_ENV, PORTA) perdia tudo na chamada seguinte. */
type Sessao = { pasta: string; env: Record<string, string> };
const sessoes = new Map<string, Map<string, Sessao>>();
const sessaoDe = (maquina: string, nome: string): Sessao | undefined => sessoes.get(maquina)?.get(nome);
const nomeSeguro = (n: string): boolean => /^[A-Za-z0-9._-]{1,40}$/.test(n);

/* ------------------------------------------------------------------ execução */

type Ctx = {
  u: Usuario; alvo: string; host: string; maquina: string; so: string; origem: string; tool: string;
  httpBase: () => string | null; tenantAnexo?: string;
};

/** T071 (3.89.0): marcas que provam que a máquina é Windows mesmo quando o cadastro diz outra
 *  coisa (o cliente antigo não declarava o SO e o servidor mandava `ls`/`ps`/`/bin/sh`). */
const MARCA_WINDOWS =
  /n[aã]o [eé] reconhecido como um comando|n[aã]o pode encontrar o caminho especificado|is not recognized as an internal|cannot find the path specified/i;

async function exec(
  ctx: Ctx,
  cmd: string,
  espera: number,
  stdoutMax = 20000,
  bg = false,
  prazo?: number,
): Promise<{ exit: number; stdout: string; stderr: string; truncado: boolean }> {
  const r = await rodar(ctx.u, ctx.alvo, ctx.host, cmd, espera, `${ctx.origem}:${ctx.tool}`, stdoutMax, bg, prazo);
  /* T071 (3.89.0): saída com cara de Windows debaixo de cadastro não-Windows = cadastro
     errado. Corrige no banco e diz para repetir, em vez de devolver erro confuso da máquina. */
  if (ctx.so !== "windows" && r.exit !== 0 && MARCA_WINDOWS.test(r.stderr)) {
    await corrigirSo(ctx.alvo, ctx.host, "windows");
    throw new HttpError(
      409,
      `a máquina ${ctx.host} respondeu como WINDOWS, mas estava cadastrada como '${ctx.so}' — corrigi o cadastro; repita a chamada`,
    );
  }
  return r;
}

/* ------------------------------------------------------------------ as tools */

const A = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const S = (v: unknown): string => String(v ?? "");

/** T071 (3.88.0): espera por chamada — o número agora é o de cada tool (1..900 s) e a
 *  descrição diz o padrão; antes era fixo no código e o modelo batia no teto sem saber
 *  que podia subir (60 timeouts em 30 dias, todos com "aumente timeout" e sem a tool aceitar). */
function esperaDe(args: Record<string, unknown>, padrao: number): number {
  return Math.max(1, Math.min(900, Number(args.timeout ?? padrao) || padrao));
}

/** find interpreta alguns caminhos relativos como expressão; grep lê "-" pelo stdin. */
const raizShell = (caminho: string): string => sq(/^[-!()]/.test(caminho) ? `./${caminho}` : caminho);

/** Drena o produtor até o fim para preservar seu exit e detectar erros após o limite. */
function limitarBusca(produtor: string, limite: number): string {
  return `bash -o pipefail -c ${sq(`${produtor} | awk 'NR <= ${limite + 1}'`)}`;
}

/** grep sai com 1 quando a busca termina sem nenhuma correspondência. */
const grepSemErroSeVazio = (comando: string): string => `{ ${comando}; status=$?; [ "$status" -eq 1 ] || exit "$status"; }`;

function estadoDaBusca(
  tool: string,
  res: Awaited<ReturnType<typeof exec>>,
  temResultados: boolean,
  excedeuLimite = false,
) {
  const stderr = stderrLimpo(res, 8000);
  if (res.exit !== 0 && !temResultados)
    throw new HttpError(res.exit === -124 ? 504 : 502, `${tool} falhou (exit=${res.exit})${stderr ? `: ${stderr}` : ""}`);
  const truncado = res.truncado || excedeuLimite;
  return {
    ok: res.exit === 0, parcial: res.exit !== 0 || truncado, truncado,
    exit: res.exit, ...(stderr ? { stderr } : {}),
  };
}

async function listarArquivos(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const caminho = S(args.caminho);
  const padrao = S(args.padrao) || "*";
  if (!caminho) throw new HttpError(422, "caminho obrigatório");
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psEncoded(
      "$ErrorActionPreference='Continue'\n" +
        `Get-ChildItem -LiteralPath '${pq(caminho)}' -Filter '${pq(padrao)}' -Force -ErrorVariable falhas | ` +
        "Sort-Object Name | ForEach-Object {\n" +
        "  $t = if ($_.PSIsContainer) { 'D' } else { 'F' }\n" +
        "  $s = if ($_.PSIsContainer) { '-' } else { $_.Length }\n" +
        "  \"$t`t$s`t$($_.LastWriteTime.ToString('dd/MM/yyyy HH:mm:ss'))`t$($_.FullName)\"\n" +
        "}\nif ($falhas) { exit 2 }\n",
    );
  } else {
    cmd = shCmd(
      `p=${raizShell(caminho)}; ` +
        '[ ! -d "$p" ] || set -- -mindepth 1; ' +
        `find -H "$p" "$@" -maxdepth 1 -name ${sq(padrao)} ` +
        "-exec ls -ld --time-style='+%d/%m/%Y %H:%M:%S' -- {} +",
    );
  }
  const res = await exec(ctx, cmd, esperaDe(args, 30));
  const itens: unknown[] = [];
  for (const linha of saida(ctx.so, res).split("\n")) {
    if (!linha.trim()) continue;
    if (ctx.so === "windows") {
      const partes = linha.split("\t");
      if (partes.length === 4)
        itens.push({ tipo: partes[0], tamanho: partes[1], modificado: partes[2], caminho: partes[3] });
    } else itens.push({ linha });
  }
  return { ...estadoDaBusca("listar_arquivos", res, itens.length > 0), host: ctx.host, caminho, total: itens.length, itens };
}

async function executarLeitura(ctx: Ctx, args: Record<string, unknown>, caminho: string, cmd: string) {
  const espera = esperaDe(args, 45);
  const res = await exec(ctx, cmd, espera, 3_200_000);
  if (res.exit === -124)
    throw new HttpError(504, `ler_arquivo: prazo de máquina de ${espera}s esgotado. ${stderrLimpo(res)} Reduza 'limite' e pagine com 'offset'.`);
  if (res.exit !== 0) {
    const txt = stderrLimpo(res) || saida(ctx.so, res);
    if (arquivoAusente(txt)) throw new HttpError(422, `ler_arquivo: arquivo nao existe nesta maquina: ${caminho}`);
    throw new HttpError(502, `leitura falhou (exit=${res.exit}): ${txt}`);
  }
  if (res.truncado) throw new HttpError(502, "saída de leitura truncada — reduza 'limite' e pagine com 'offset'");
  const [cab, ...linhas] = res.stdout.split("\n");
  const b64 = linhas.join("").replace(/\s+/g, "");
  const dados = Buffer.from(b64, "base64");
  if (dados.toString("base64") !== b64) throw new HttpError(502, "saída de leitura com base64 inválido");
  return { cab: cab.trim(), b64, dados };
}

/** offset e limite contam linhas, a partir de 1. `proximo_offset` permite continuar. */
async function lerPorLinha(ctx: Ctx, args: Record<string, unknown>, caminho: string): Promise<unknown> {
  const ini = Math.trunc(Math.max(1, Number(args.offset ?? 1) || 1));
  const max = Math.trunc(Math.max(1, Math.min(5000, Number(args.limite ?? 200) || 200)));
  if (!Number.isSafeInteger(ini + max)) throw new HttpError(422, "offset de linha fora do intervalo");
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psEncoded(
      "$ErrorActionPreference='Stop'\n" +
        `$ini = ${ini}\n$max = ${max}\n` +
        "$sb = New-Object System.Collections.Generic.List[string]\n" +
        "$n = 0\n" +
        `foreach ($l in [System.IO.File]::ReadLines('${pq(caminho)}')) {\n` +
        "  $n++\n" +
        "  if ($n -lt $ini) { continue }\n" +
        "  if ($sb.Count -ge $max) { break }\n" +
        "  $sb.Add($l)\n" +
        "}\n" +
        "$mais = if ($n -ge ($ini + $max)) { 1 } else { 0 }\n" +
        'Write-Output "$($sb.Count) $mais"\n' +
        "Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($sb -join \"`n\"))))\n",
    );
  } else {
    /* A última linha pedida a sed serve para descobrir se ainda há conteúdo. */
    cmd = shCmd(
      `f=${raizShell(caminho)}; t=$(mktemp) || exit 9; ` +
        `trap 'rm -f -- "$t"' EXIT; ` +
        `sed -n '${ini},${ini + max}p;${ini + max}q' -- "$f" > "$t" || exit 8; ` +
        `n=$(grep -ac '' "$t") || [ "$?" -eq 1 ] || exit 8; printf '%s\\n' "$n"; ` +
        `base64 -w 0 "$t"`,
    );
  }
  const { cab, dados } = await executarLeitura(ctx, args, caminho, cmd);
  const win = ctx.so === "windows";
  const campos = (win ? /^(\d+)\s+([01])$/ : /^(\d+)$/).exec(cab);
  const bruto = Number(campos?.[1]);
  const conteudo = dados.toString("utf8");
  const linhas = conteudo.split("\n");
  if (linhas.at(-1) === "" && (!win || bruto === 0)) linhas.pop();
  const mais = win ? campos?.[2] === "1" : bruto > max;
  if (!campos || bruto > max + (win ? 0 : 1) || bruto !== linhas.length || (mais && bruto < max))
    throw new HttpError(502, "saída de leitura inesperada: cabeçalho ou número de linhas inválido");
  const lidas = Math.min(bruto, max);
  return {
    ok: true, host: ctx.host, caminho, por_linha: true,
    linha_inicio: ini, linhas: lidas, fim: !mais,
    proximo_offset: mais ? ini + lidas : null,
    texto: linhas.slice(0, max).join("\n"),
  };
}

async function lerArquivo(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const caminho = S(args.caminho);
  if (!caminho) throw new HttpError(422, "caminho obrigatório");
  if (args.por_linha === true) return lerPorLinha(ctx, args, caminho);
  const offset = Math.trunc(Math.max(0, Number(args.offset ?? 0) || 0));
  const limite = Math.trunc(Math.max(1, Math.min(800000, Number(args.limite ?? 200000) || 200000)));
  if (!Number.isSafeInteger(offset + limite)) throw new HttpError(422, "offset em bytes fora do intervalo");
  const binario = Boolean(args.binario);
  let cmd: string;
  if (ctx.so === "windows") {
    // valores EMBUTIDOS como literal (medido no túnel: $limite indefinida = 0 bytes lidos com ok)
    cmd = psEncoded(
      "$ErrorActionPreference='Stop'\n" +
        `$fs = [System.IO.File]::OpenRead('${pq(caminho)}')\n` +
        "$tamanho = $fs.Length\n" +
        `[void]$fs.Seek(${offset}, [System.IO.SeekOrigin]::Begin)\n` +
        `$buf = New-Object byte[] ${limite}\n` +
        "$n = 0\n" +
        `while ($n -lt ${limite}) { $r = $fs.Read($buf, $n, ${limite} - $n); if ($r -le 0) { break }; $n += $r }\n` +
        "$fs.Close()\n" +
        "$rec = New-Object byte[] $n\n" +
        "[Array]::Copy($buf, $rec, $n)\n" +
        'Write-Output "$tamanho $n"\n' +
        "Write-Output ([Convert]::ToBase64String($rec))\n",
    );
  } else {
    cmd = shCmd(
      `f=${sq(caminho)}; t=$(mktemp) || exit 9; ` +
        `trap 'rm -f -- "$t"' EXIT; ` +
        `dd status=none if="$f" iflag=fullblock,skip_bytes,count_bytes skip=${offset} count=${limite} > "$t" || exit 8; ` +
        `tam=$(wc -c < "$f") && n=$(wc -c < "$t") || exit 8; printf '%s %s\\n' "$tam" "$n"; ` +
        `base64 -w 0 "$t"`,
    );
  }
  const { cab, b64, dados } = await executarLeitura(ctx, args, caminho, cmd);
  const campos = /^(\d+)\s+(\d+)$/.exec(cab);
  const tamanho = Number(campos?.[1]);
  const lidos = Number(campos?.[2]);
  if (!Number.isSafeInteger(tamanho) || lidos > limite || lidos !== dados.length || (lidos === 0 && offset < tamanho))
    throw new HttpError(502, "saída de leitura inesperada: cabeçalho ou número de bytes inválido");
  const out: Record<string, unknown> = {
    ok: true, host: ctx.host, caminho, tamanho_total: tamanho, offset, lidos,
    fim: offset + lidos >= tamanho,
    /* 3.91.7: onde continuar a leitura — antes era preciso somar offset+lidos na mão */
    proximo_offset: offset + lidos >= tamanho ? null : offset + lidos,
  };
  if (binario) out.base64 = b64;
  else out.texto = dados.toString("utf8");
  return out;
}

/** Script node (vai em base64, sem drama de aspas) que confere SÓ A SINTAXE de .ts/.tsx
 *  com o `typescript` do próprio projeto — transpileModule não checa tipos, só o que
 *  quebraria o parser, que é o mesmo serviço do `node --check` para .js. */
const JS_CHECA_TS = `
const fs = require('fs'), path = require('path'), { createRequire } = require('module');
const p = process.argv[1];
let ts = null;
try { ts = createRequire(path.join(path.dirname(p), '__nexos__'))('typescript'); } catch (e) {}
if (!ts) { try { ts = require('typescript'); } catch (e) {} }
if (!ts) { console.log('SINTAXE SEM_TYPESCRIPT'); process.exit(0); }
const src = fs.readFileSync(p, 'utf8');
const r = ts.transpileModule(src, { reportDiagnostics: true, compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve, isolatedModules: true } });
const ds = (r.diagnostics || []).filter((d) => d.category === 1);
if (!ds.length) { console.log('SINTAXE OK'); process.exit(0); }
const m = ds.slice(0, 3).map((d) => {
  let onde = '';
  try { const pos = d.file.getLineAndCharacterOfPosition(d.start); onde = 'linha ' + (pos.line + 1) + ': '; } catch (e) {}
  return onde + ts.flattenDiagnosticMessageText(d.messageText, ' ');
}).join(' | ');
console.log('SINTAXE ERRO: ' + m);
`;

/** Comando que roda o conferidor de TypeScript na máquina (node + typescript do projeto). */
function cmdChecarTs(ctx: Ctx, caminho: string): string {
  const codigo = b64(Buffer.from(JS_CHECA_TS, "utf8"));
  const executa = `eval(Buffer.from('${codigo}','base64').toString('utf8'))`;
  return ctx.so === "windows"
    ? psEncoded(`$ErrorActionPreference='Continue'\n& node -e "${executa}" '${pq(caminho)}'\n`)
    : shCmd(`node -e "${executa}" ${sq(caminho)}`);
}

/** 3.91.7 — depois de gravar, dizer se o arquivo está sintaticamente válido.
 *  É AVISO na resposta, nunca bloqueio: a escrita já aconteceu. Cobre .json, .js/.mjs/.cjs
 *  (node --check), .py (ast.parse) e .ts/.tsx/.mts/.cts (3.95: transpileModule do typescript
 *  DO PROJETO — só sintaxe, sem tipos). Sem node/python/typescript na máquina, diz o motivo
 *  em vez de fingir que checou. `checar_sintaxe:false` desliga (uma ida a menos na máquina). */
async function checarSintaxe(ctx: Ctx, caminho: string): Promise<Record<string, unknown>> {
  const ext = (caminho.split(".").pop() ?? "").toLowerCase();
  const TIPOS = ["ts", "tsx", "mts", "cts"];
  if (!["json", "js", "mjs", "cjs", "py", ...TIPOS].includes(ext))
    return { checada: false, motivo: `.${ext || "sem extensao"} nao tem checagem automatica` };
  let cmd: string;
  if (TIPOS.includes(ext)) cmd = cmdChecarTs(ctx, caminho);
  else if (ctx.so === "windows") {
    cmd = psEncoded(
      "$ErrorActionPreference='Continue'\n" +
        `$p = '${pq(caminho)}'\n$ext = '${ext}'\n` +
        "if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { Write-Output 'SINTAXE SEM_ARQUIVO'; exit 0 }\n" +
        "if ($ext -eq 'json') {\n" +
        "  try { Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json | Out-Null; Write-Output 'SINTAXE OK' }\n" +
        "  catch { Write-Output ('SINTAXE ERRO: ' + $_.Exception.Message) }\n" +
        "} elseif ($ext -eq 'py') {\n" +
        "  $py = Get-Command python -ErrorAction SilentlyContinue\n" +
        "  if (-not $py) { $py = Get-Command py -ErrorAction SilentlyContinue }\n" +
        "  if (-not $py) { Write-Output 'SINTAXE SEM_PYTHON' }\n" +
        "  else {\n" +
        "    $r = & $py.Source -c \"import ast,sys;ast.parse(open(sys.argv[1],encoding='utf-8').read())\" $p 2>&1\n" +
        "    if ($LASTEXITCODE -eq 0) { Write-Output 'SINTAXE OK' } else { Write-Output ('SINTAXE ERRO: ' + (($r | Out-String).Trim())) }\n" +
        "  }\n" +
        "} else {\n" +
        "  $n = Get-Command node -ErrorAction SilentlyContinue\n" +
        "  if (-not $n) { Write-Output 'SINTAXE SEM_NODE' }\n" +
        "  else {\n" +
        "    $r = & node --check $p 2>&1\n" +
        "    if ($LASTEXITCODE -eq 0) { Write-Output 'SINTAXE OK' } else { Write-Output ('SINTAXE ERRO: ' + (($r | Out-String).Trim())) }\n" +
        "  }\n" +
        "}\n",
    );
  } else {
    cmd = shCmd(
      `p=${sq(caminho)}; ext=${ext}\n` +
        `if [ ! -f "$p" ]; then echo 'SINTAXE SEM_ARQUIVO'; exit 0; fi\n` +
        `case "$ext" in\n` +
        `  json)\n` +
        `    if command -v python3 >/dev/null 2>&1; then r=$(python3 -c 'import json,sys;json.load(open(sys.argv[1],encoding="utf-8"))' "$p" 2>&1); ec=$?;\n` +
        `    elif command -v node >/dev/null 2>&1; then r=$(node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$p" 2>&1); ec=$?;\n` +
        `    else echo 'SINTAXE SEM_NODE'; exit 0; fi ;;\n` +
        `  py)\n` +
        `    if command -v python3 >/dev/null 2>&1; then r=$(python3 -c 'import ast,sys;ast.parse(open(sys.argv[1],encoding="utf-8").read())' "$p" 2>&1); ec=$?;\n` +
        `    else echo 'SINTAXE SEM_PYTHON'; exit 0; fi ;;\n` +
        `  *)\n` +
        `    if command -v node >/dev/null 2>&1; then r=$(node --check "$p" 2>&1); ec=$?;\n` +
        `    else echo 'SINTAXE SEM_NODE'; exit 0; fi ;;\n` +
        `esac\n` +
        `if [ "$ec" = 0 ]; then echo 'SINTAXE OK'; else printf 'SINTAXE ERRO: %s\\n' "$(printf '%s' "$r" | head -c 300)"; fi`,
    );
  }
  let res;
  try {
    res = await exec(ctx, cmd, 30, 4000);
  } catch (e) {
    return { checada: false, motivo: `checagem nao rodou: ${(e as Error).message}`.slice(0, 200) };
  }
  const txt = saida(ctx.so, res).trim();
  if (txt.startsWith("SINTAXE OK")) return { checada: true, ok: true };
  if (txt.startsWith("SINTAXE ERRO:")) return { checada: true, ok: false, erro: txt.slice(13).trim().slice(0, 300) };
  if (txt.includes("SEM_NODE")) return { checada: false, motivo: "node nao instalado na maquina" };
  if (txt.includes("SEM_PYTHON")) return { checada: false, motivo: "python nao instalado na maquina" };
  if (txt.includes("SEM_TYPESCRIPT"))
    return { checada: false, motivo: "typescript nao instalado neste projeto/maquina (rode tsc na mao)" };
  return { checada: false, motivo: (txt.slice(0, 120) || "sem resposta da checagem") };
}

const sintaxeDaEscrita = (ctx: Ctx, args: Record<string, unknown>, caminho: string): Promise<Record<string, unknown>> =>
  args.checar_sintaxe === false
    ? Promise.resolve({ checada: false, motivo: "desligado na chamada (checar_sintaxe=false)" })
    : checarSintaxe(ctx, caminho);

async function escreverArquivo(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const caminho = S(args.caminho);
  const append = Boolean(args.append);
  if (!caminho) throw new HttpError(422, "caminho obrigatório");
  let dados: Buffer;
  if (S(args.conteudo_base64).trim()) {
    const b = String(args.conteudo_base64).replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/=]+$/.test(b)) throw new HttpError(422, "conteudo_base64 inválido");
    dados = Buffer.from(b, "base64");
  } else if (args.conteudo !== undefined) {
    dados = Buffer.from(String(args.conteudo), "utf8");
  } else throw new HttpError(422, "passe conteudo (texto cru utf-8) ou conteudo_base64 (bytes)");
  if (dados.length > 16 * 1024 * 1024) throw new HttpError(422, `conteúdo maior que 16MB (${dados.length} bytes)`);
  const base = ctx.httpBase();
  if (!base) throw new HttpError(500, "máquina conectou sem Host de retorno — sem canal de upload");
  const chave = criarUpload(dados, ctx.host);
  const url = `${base}/maquina/u?k=${chave}&host=${encodeURIComponent(ctx.host)}`;
  let cmd: string;
  if (ctx.so === "windows") {
    const i = caminho.lastIndexOf("\\");
    const pai = i > 0 ? caminho.slice(0, i) : "";
    const mkdir = pai
      ? `$d = '${pq(pai)}'; if ($d -and -not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }\n`
      : "";
    const entrega = append
      ? `$fs=[System.IO.File]::Open('${pq(caminho)}',[System.IO.FileMode]::Append,[System.IO.FileAccess]::Write); ` +
        "$b=[System.IO.File]::ReadAllBytes($tmp); $fs.Write($b,0,$b.Length); $fs.Close()\n"
      : `[System.IO.File]::WriteAllBytes('${pq(caminho)}', [System.IO.File]::ReadAllBytes($tmp))\n`;
    cmd = psEncoded(
      "$ErrorActionPreference='Stop'\n" + mkdir +
        "$tmp = Join-Path $env:TEMP ('nexos_dl_' + [guid]::NewGuid().ToString('N') + '.bin')\n" +
        `curl.exe -sS --fail --retry 2 -o $tmp '${pq(url)}'\n` +
        "if ($LASTEXITCODE -ne 0) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue; exit 7 }\n" +
        entrega + "Remove-Item $tmp -Force\n" +
        `Write-Output ((Get-Item -LiteralPath '${pq(caminho)}').Length)\n`,
    );
  } else {
    const i = caminho.lastIndexOf("/");
    const d = sq(i > 0 ? caminho.slice(0, i) : ".");
    const f = sq(caminho);
    cmd = shCmd(
      `tmp=$(mktemp) || exit 9; mkdir -p ${d}; ` +
        `curl -sSf --retry 2 -o "$tmp" ${sq(url)} || { rm -f "$tmp"; exit 7; }; ` +
        `cat "$tmp" ${append ? ">>" : ">"} ${f} || { rm -f "$tmp"; exit 6; }; ` +
        `rm -f "$tmp"; wc -c < ${f} | tr -dc 0-9`,
    );
  }
  let res;
  try {
    res = await exec(ctx, cmd, esperaDe(args, 90));
  } finally {
    uploads.delete(chave); // a chave da viagem morreu junto com a escrita
  }
  if (res.exit !== 0) throw new HttpError(502, `escrita falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  /* 3.91.4: quando o shell devolvia uma linha em branco no fim, o "último pedaço"
     não era o tamanho e a tool respondia bytes_no_arquivo=null mesmo tendo gravado. */
  const linhas = saida(ctx.so, res).split("\n").map((l) => l.trim()).filter(Boolean);
  const ultimo = [...linhas].reverse().find((l) => /^\d+$/.test(l)) ?? "";
  /* 3.91.6: a linha do tamanho vem da máquina e falha de vez em quando (medido ~1 em 5
     escritas na JPPC: stdout voltava sem o número e a tool respondia null mesmo tendo
     gravado). Sem `append` a gravação é WriteAllBytes do conteúdo que o servidor mandou
     — o tamanho certo é o que ele mesmo enviou. Com `append` só a máquina sabe o total. */
  const tamRemoto = /^\d+$/.test(ultimo) ? Number(ultimo) : null;
  return {
    ok: true, host: ctx.host, caminho,
    bytes_no_arquivo: tamRemoto ?? (append ? null : dados.length),
    append,
    sintaxe: await sintaxeDaEscrita(ctx, args, caminho),
  };
}

async function buscarArquivos(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const raiz = S(args.raiz);
  const nome = S(args.nome) || "*";
  const conteudo = S(args.conteudo);
  const mx = Math.trunc(Math.max(1, Math.min(1000, Number(args.max_resultados ?? 200) || 200)));
  if (!raiz) throw new HttpError(422, "raiz obrigatória");
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psEncoded(
      "$ErrorActionPreference='Continue'\n" +
        `$conteudo = '${pq(conteudo)}'\n` +
        `Get-ChildItem -LiteralPath '${pq(raiz)}' -Recurse -File -Force -Filter '${pq(nome)}' -ErrorVariable +falhas | ` +
        "Where-Object -ErrorVariable +falhas -FilterScript {\n" +
        "  if (-not $conteudo) { return $true }\n" +
        "  if ($_.Length -ge 20MB) { return $false }\n" +
        "  return [bool](Select-String -LiteralPath $_.FullName -SimpleMatch -Pattern $conteudo -Quiet)\n" +
        `} | Select-Object -First ${mx + 1} -Wait | ForEach-Object { "$($_.Length)\`t$($_.FullName)" }\n` +
        "if ($falhas) { exit 2 }\n",
    );
  } else {
    const busk = conteudo
      ? grepSemErroSeVazio(`grep -rl --include=${sq(nome)} -F -- ${sq(conteudo)} ${raizShell(raiz)}`)
      : `find ${raizShell(raiz)} -type f -name ${sq(nome)}`;
    cmd = limitarBusca(busk, mx);
  }
  const res = await exec(ctx, cmd, esperaDe(args, 120));
  const arquivos: unknown[] = [];
  for (const linha of saida(ctx.so, res).split("\n")) {
    if (!linha.trim()) continue;
    if (ctx.so === "windows" && linha.includes("\t")) {
      const [tam, ...rest] = linha.split("\t");
      arquivos.push({ caminho: rest.join("\t"), tamanho: /^\d+$/.test(tam) ? Number(tam) : null });
    } else arquivos.push({ caminho: linha });
  }
  const estado = estadoDaBusca("buscar_arquivos", res, arquivos.length > 0, arquivos.length > mx);
  return { ...estado, host: ctx.host, raiz, nome, conteudo: conteudo || null, total: Math.min(arquivos.length, mx), arquivos: arquivos.slice(0, mx) };
}

/** 3.91.4 — a resposta do grep vinha com ruído que atrapalha quem lê:
 *  linha de contexto vazia (numerada e sem texto) e a MESMA linha duas vezes
 *  quando dois achados são vizinhos (a linha do segundo é contexto do primeiro).
 *  Aqui some o vazio e a repetição; o achado em si nunca é descartado. */
export function limparSaidaGrep(txt: string): string {
  const vistas = new Set<string>();
  const saida: string[] = [];
  for (const linha of txt.split("\n")) {
    if (!linha.trim()) continue;
    const m = /^(.+?):(\d+)([:-])/.exec(linha);
    if (m) {
      const resto = linha.slice(m[0].length).replace(/^\|\s?/, "").trim();
      if (m[3] === "-" && !resto) continue;
      const chave = `${m[1]}:${m[2]}`;
      if (vistas.has(chave)) continue;
      vistas.add(chave);
    }
    saida.push(linha);
  }
  return saida.join("\n");
}

async function grepRemoto(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const raiz = S(args.raiz);
  const padrao = S(args.padrao);
  const glob = S(args.glob) || "*";
  const ctxn = Math.trunc(Math.max(0, Math.min(10, Number(args.contexto ?? 0) || 0)));
  const mx = Math.trunc(Math.max(1, Math.min(1000, Number(args.max_resultados ?? 100) || 100)));
  const rx = Boolean(args.regex);
  const ic = args.ignore_case === undefined ? true : Boolean(args.ignore_case);
  if (!raiz || !padrao) throw new HttpError(422, "raiz e padrao obrigatórios");
  if (padrao.includes("\n")) throw new HttpError(422, "grep_remoto busca UMA linha; use buscar_arquivos/editar p/ multiline");
  const limiteLinhas = ctxn ? mx * 3 : mx;
  let cmd: string;
  if (ctx.so === "windows") {
    const flags = (rx ? "" : " -SimpleMatch") + (ctxn ? ` -Context ${ctxn},${ctxn}` : "");
    const sens = ic ? "" :
      " | Where-Object { if ($hregex) { $_.Line -cmatch $hpat } else { $_.Line.Contains($hpat) } }";
    cmd = psEncoded(
      "$ErrorActionPreference='Continue'\n" +
      `$hpat = '${pq(padrao)}'\n` +
      `$hregex = ${rx ? "$true" : "$false"}\n` +
      `$hits = @(Get-ChildItem -LiteralPath '${pq(raiz)}' -Recurse -File -Force -Filter '${pq(glob)}' -ErrorVariable +falhas | ` +
      "Where-Object { $_.Length -lt 20MB } | Select-String -Pattern $hpat" + flags +
      " -ErrorVariable +falhas" + sens + ` | Select-Object -First ${mx + 1} -Wait)\n` +
      "$sb = New-Object System.Collections.Generic.List[string]\n" +
      `foreach ($h in ($hits | Select-Object -First ${mx})) {\n` +
      /* 3.91.2: a linha de contexto vinha só com "| texto" — em busca de vários
         arquivos não dava para saber de QUAL arquivo era. Agora leva arquivo:linha. */
      /* 3.91.4: sem -Context o PreContext é $null e @($null) vira 1 item vazio —
         saía uma linha "arquivo:linha-| " fantasma antes de cada achado. */
      "  $pre = @($h.Context.PreContext) | Where-Object { $null -ne $_ }\n" +
      "  for ($i=0; $i -lt $pre.Count; $i++) { $ln = $h.LineNumber - $pre.Count + $i; $sb.Add(('{0}:{1}-| {2}' -f $h.Path, [Math]::Max(1, $ln), $pre[$i])) }\n" +
      '  $sb.Add("$($h.Path):$($h.LineNumber): $($h.Line)")\n' +
      "  $pos = @($h.Context.PostContext) | Where-Object { $null -ne $_ }\n" +
      "  for ($i=0; $i -lt $pos.Count; $i++) { $ln = $h.LineNumber + 1 + $i; $sb.Add(('{0}:{1}-| {2}' -f $h.Path, $ln, $pos[$i])) }\n" +
      "}\n" +
      '$out = $sb -join "`n"\n' +
      `$cortou = $hits.Count -gt ${mx} -or $out.Length -gt 60000\n` +
      '$out = $out.Substring(0, [Math]::Min(60000, $out.Length)) + "`nTOTAL=$([Math]::Min(' + mx + ', $hits.Count))"\n' +
      'if ($cortou) { $out += "`nTRUNCADO=1" }\n' +
      "Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($out)))\n" +
      "if ($falhas) { exit 2 }\n",
    );
  } else {
    cmd = limitarBusca(grepSemErroSeVazio(
      "grep -rn " + (rx ? "-E " : "-F ") + (ic ? "-i " : "") + `--include=${sq(glob)} ` +
      (ctxn ? `-C ${ctxn} ` : "") + `-- ${sq(padrao)} ${raizShell(raiz)}`,
    ), limiteLinhas);
  }
  const res = await exec(ctx, cmd, esperaDe(args, 120), ctx.so === "windows" ? 320_000 : 60_000);
  const bruto = saida(ctx.so, res);
  const linhas = bruto.split("\n");
  const excedeuLimite = ctx.so === "windows" ? linhas.pop() === "TRUNCADO=1" : linhas.length > limiteLinhas;
  const achados = limparSaidaGrep(ctx.so === "windows"
    ? (excedeuLimite ? linhas.join("\n") : bruto)
    : linhas.slice(0, limiteLinhas).join("\n"));
  const estado = estadoDaBusca("grep_remoto", res, Boolean(achados.replace(/(?:^|\n)TOTAL=0$/, "").trim()),
    excedeuLimite || achados.length > 60000);
  return { ...estado, host: ctx.host, raiz, padrao, resumo: achados.slice(0, 60000) };
}

async function editarNoLocal(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const caminho = S(args.caminho);
  const busca = args.busca;
  const subs = args.substituicao;
  if (!caminho || typeof busca !== "string" || !busca) throw new HttpError(422, "caminho e busca (texto nao-vazio) obrigatorios");
  if (typeof subs !== "string") throw new HttpError(422, "substituicao deve ser texto (vazio = apagar a busca)");
  const ra = Boolean(args.replace_all);
  const seca = Boolean(args.seca);
  /* v3.40 — busca/substituição NÃO viajam mais dentro do comando. Antes eram embutidas no
     PowerShell/Python montados aqui e esbarravam no teto de 4000 chars do transporte
     (`origem` de tool de máquina não era "envelope"), o que empurrava o modelo a improvisar
     com rodar_comando. Agora vão num pacote JSON pelo canal de upload — o mesmo do
     escrever_arquivo, com teto de 16MB — e o comando remoto fica curto e fixo: baixa o
     pacote e aplica. A API da tool continua igual (busca/substituicao como texto cru). */
  const base = ctx.httpBase();
  if (!base) throw new HttpError(500, "máquina conectou sem Host de retorno — sem canal de edição");
  const pacote = Buffer.from(
    JSON.stringify({ p: caminho, b: busca, s: subs, ra, seca }),
    "utf8",
  );
  if (pacote.length > 16 * 1024 * 1024)
    throw new HttpError(422, `texto de edição maior que 16MB (${pacote.length} bytes)`);
  const chave = criarUpload(pacote, ctx.host);
  const url = `${base}/maquina/u?k=${chave}&host=${encodeURIComponent(ctx.host)}`;
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psEncoded(
      "$ErrorActionPreference='Stop'\n" +
        "$tmp = Join-Path $env:TEMP ('nexos_ed_' + [guid]::NewGuid().ToString('N') + '.json')\n" +
        `curl.exe -sS --fail --retry 2 -o $tmp '${pq(url)}'\n` +
        "if ($LASTEXITCODE -ne 0) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue; throw 'download do pacote de edicao falhou' }\n" +
        "$d = Get-Content -LiteralPath $tmp -Raw -Encoding UTF8 | ConvertFrom-Json\n" +
        "Remove-Item $tmp -Force\n" +
        "$p = [string]$d.p; $busca = [string]$d.b; $subs = [string]$d.s\n" +
        "$RA = [bool]$d.ra; $SECA = [bool]$d.seca\n" +
        "function Count-Of([string]$t, [string]$b) {\n" +
        "  $n = 0; $i = 0\n" +
        "  while (($i = $t.IndexOf($b, $i, [System.StringComparison]::Ordinal)) -ge 0) { $n = $n + 1; $i += $b.Length }\n" +
        "  return $n }\n" +
        "if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw 'arquivo nao existe' }\n" +
        "$fi = Get-Item -LiteralPath $p\n" +
        "if ($fi.Length -gt 16MB) { throw ('grande demais p/ edicao local: ' + $fi.Length + ' bytes (teto 16MB)') }\n" +
        "$txt = [System.IO.File]::ReadAllText($p)\n" +
        "if ($txt.Contains([char]0)) { throw 'parece binario (NUL no conteudo) — use escrever_arquivo' }\n" +
        "$n = Count-Of $txt $busca\n" +
        "$eol = ''\n" +
        "if ($n -eq 0 -and $busca.Contains(\"`n\")) {\n" +
        "  $busca = $busca.Replace(\"`n\", \"`r`n\"); $subs = $subs.Replace(\"`n\", \"`r`n\")\n" +
        "  $n = Count-Of $txt $busca\n" +
        "  if ($n -gt 0) { $eol = 'lf->crlf' }\n" +
        "}\n" +
        "if ($n -eq 0) { throw 'NAO ENCONTRADO: busca com 0 ocorrencias' }\n" +
        "if ($n -gt 1 -and -not $RA) { throw ('MULTIPLOS: ' + $n + ' ocorrencias — use replace_all') }\n" +
        "$novo = $txt.Replace($busca, $subs)\n" +
        "if (-not $SECA) {\n" +
        "  $enc = New-Object System.Text.UTF8Encoding($false)\n" +
        "  [System.IO.File]::WriteAllText($p, $novo, $enc)\n" +
        "}\n" +
        "$d2 = (Get-Item -LiteralPath $p).Length\n" +
        "$tag = if ($SECA) { 'SECA local' } else { 'EDITADO local' }\n" +
        "Write-Output ($tag + ' ocorrencias=' + $n + ' bytes=' + $d2 + ' eol=' + $eol)\n",
    );
  } else {
    const code =
      "import io,json,sys,urllib.request\n" +
      `d=json.loads(urllib.request.urlopen('${url}').read().decode('utf-8'))\n` +
      "p,b,s,ra,seca=d['p'],d['b'],d['s'],d['ra'],d['seca']\n" +
      "t=io.open(p,encoding='utf-8',errors='strict').read()\n" +
      "n=t.count(b)\n" +
      "if n==0: sys.exit('NAO ENCONTRADO: busca com 0 ocorrencias')\n" +
      "if n>1 and not ra: sys.exit('MULTIPLOS: '+str(n)+' ocorrencias - use replace_all')\n" +
      "if seca:\n" +
      "    print('SECA local ocorrencias='+str(n))\n" +
      "else:\n" +
      "    t=t.replace(b,s)\n" +
      "    io.open(p,'w',encoding='utf-8').write(t)\n" +
      "    print('EDITADO local ocorrencias='+str(n)+' bytes='+str(len(t.encode('utf-8'))))\n";
    cmd = shCmd("python3 -c " + sq(code));
  }
  const res = await exec(ctx, cmd, esperaDe(args, 60));
  if (res.exit !== 0) {
    const txt = (saida(ctx.so, res) || stderrLimpo(res)).slice(0, 200);
    /* 3.91.2: "0 ocorrencias" e "MULTIPLOS" são erro de uso, não servidor — 422 */
    throw new HttpError(statusEdicaoLocal(txt), `editar_no_local: ${txt}`);
  }
  return {
    ok: true, host: ctx.host, caminho, resumo: saida(ctx.so, res).slice(0, 2000),
    ...(seca ? {} : { sintaxe: await sintaxeDaEscrita(ctx, args, caminho) }),
  };
}

async function estadoMaquina(ctx: Ctx, args: Record<string, unknown> = {}): Promise<unknown> {
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psOut(
      "$os = Get-CimInstance Win32_OperatingSystem\n" +
      "$cs = Get-CimInstance Win32_ComputerSystem\n" +
      "$cpu = @(Get-CimInstance Win32_Processor)[0]\n" +
      "$lin = @()\n" +
      '$lin += "HOST=$($cs.Name) SO=$($os.Caption)"\n' +
      '$lin += "UP=$([int](([DateTime]::Now - $os.LastBootUpTime).TotalHours))h (boot $($os.LastBootUpTime))"\n' +
      '$lin += "RAM=$([int]($os.FreePhysicalMemory/1024))MB livres de $([int]($os.TotalVisibleMemorySize/1024))MB"\n' +
      '$lin += "CPU=$($cpu.LoadPercentage)% $($($cpu.Name))"\n' +
      "foreach ($d in Get-PSDrive -PSProvider FileSystem) {\n" +
      "  $tot = [int](($d.Used + $d.Free) / 1GB)\n" +
      '  if ($tot -gt 0) { $lin += "DISCO $($d.Name): $([int]($d.Free/1GB))GB livres de ${tot}GB" }\n' +
      "}\n" +
      '$out = $lin -join "`n"\n',
    );
  } else {
    cmd = shCmd("hostname; uptime; free -m | sed -n 2p; df -B1G 2>/dev/null | tail -n +2");
  }
  const res = await exec(ctx, cmd, esperaDe(args, 45));
  if (res.exit !== 0) throw new HttpError(502, `estado falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, resumo: saida(ctx.so, res) };
}

async function processos(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao) || "listar";
  let cmd: string;
  if (acao === "listar") {
    const top = Math.max(1, Math.min(100, Number(args.top ?? 15) || 15));
    cmd = ctx.so === "windows"
      ? psOut(
          '$lin = Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First ' + top +
          ' | ForEach-Object { "PID=$($_.Id) MEM=$([int]($_.WorkingSet64/1MB))MB CPU=$([int]($_.CPU))s APP=$($_.ProcessName) TITULO=$($_.MainWindowTitle)" }\n' +
          '$out = $lin -join "`n"\n',
        )
      : shCmd(`ps -eo pid,rss,pcpu,comm --sort=-rss | head -n ${top + 1}`);
  } else if (acao === "matar") {
    /* v3.39: além do nome, aceita PID e PORTA — antes só nome, e achar o PID de quem
       ocupava a 8080 custava uma tool `rede portas` + uma `processos listar`. */
    const nome = S(args.nome).trim();
    const pid = Number(args.pid ?? 0) || 0;
    const porta = Number(args.porta ?? 0) || 0;
    const quantos = [nome, pid, porta].filter(Boolean).length;
    if (quantos === 0) throw new HttpError(422, "matar exige nome, pid ou porta");
    if (quantos > 1) throw new HttpError(422, "matar aceita UM alvo por vez: nome OU pid OU porta");
    if (pid && (!Number.isInteger(pid) || pid < 1)) throw new HttpError(422, "pid invalido");
    if (porta && (porta < 1 || porta > 65535)) throw new HttpError(422, "porta invalida (1-65535)");
    if (ctx.so === "windows") {
      if (porta) {
        cmd = psOut(
          `$l = @(Get-NetTCPConnection -LocalPort ${porta} -State Listen -ErrorAction SilentlyContinue)\n` +
          `if ($l.Count -eq 0) { throw 'nenhum processo escutando na porta ${porta}' }\n` +
          "$ids = @($l | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique)\n" +
          "Stop-Process -Id $ids -Force\n" +
          `$out = "MATOU porta=${porta} PIDs=$($ids -join ',')"\n`,
        );
      } else if (pid) {
        cmd = psOut(
          `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue\n` +
          `if (-not $p) { throw 'nenhum processo com PID ${pid}' }\n` +
          `Stop-Process -Id ${pid} -Force\n$out = "MATOU PID=${pid} APP=$($p.ProcessName)"\n`,
        );
      } else {
        cmd = psOut(`$ids = @(Get-Process -Name '${pq(nome)}' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })\nif ($ids.Count -eq 0) { throw 'nenhum processo com nome ${pq(nome)}' }\nStop-Process -Id $ids -Force\n$out = "MATOU $($ids.Count): $($ids -join ',')"\n`);
      }
    } else {
      if (porta) {
        cmd = shCmd(
          `pid=$(ss -tlnp 2>/dev/null | awk '$4 ~ /:${porta}$/ {print $6}' | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p' | head -1)\n` +
          `[ -n "$pid" ] || { echo "nenhum processo escutando na porta ${porta}"; exit 9; }\n` +
          `kill -9 "$pid" && echo "MATOU porta=${porta} PID=$pid"`,
        );
      } else if (pid) {
        cmd = shCmd(`kill -9 ${pid} 2>/dev/null && echo "MATOU PID=${pid}" || { echo "nenhum processo com PID ${pid}"; exit 9; }`);
      } else {
        cmd = shCmd(`pkill -x ${sq(nome)} && echo MATOU || { echo NAO_ENCONTRADO; exit 9; }`);
      }
    }
  } else throw new HttpError(422, "acao deve ser listar ou matar");
  const res = await exec(ctx, cmd, esperaDe(args, 45));
  if (res.exit !== 0) throw new HttpError(502, `processos falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, acao, resumo: saida(ctx.so, res).slice(0, 40000) };
}

/* v3.39: um comando só para o retrato da máquina — CPU, RAM, disco, GPU e top de
   memória. Antes eram três tools (estado_maquina + procesos + nvidia-smi na mão). */
async function metricas(ctx: Ctx, args: Record<string, unknown> = {}): Promise<unknown> {
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psOut(
      "$os = Get-CimInstance Win32_OperatingSystem\n" +
      "$cpu = @(Get-CimInstance Win32_Processor)[0]\n" +
      "$lin = @()\n" +
      '$lin += "CPU_PCT=$($cpu.LoadPercentage)"\n' +
      "$ramTot = [int]($os.TotalVisibleMemorySize/1024)\n" +
      "$ramLiv = [int]($os.FreePhysicalMemory/1024)\n" +
      '$lin += "RAM_MB usada=$($ramTot-$ramLiv) total=$ramTot livre=$ramLiv"\n' +
      "$lin += \"UPTIME_H=$([int](([DateTime]::Now - $os.LastBootUpTime).TotalHours))\"\n" +
      "foreach ($d in Get-PSDrive -PSProvider FileSystem) {\n" +
      "  $tot = [int](($d.Used + $d.Free) / 1GB)\n" +
      '  if ($tot -gt 0) { $lin += "DISCO $($d.Name): livre=$([int]($d.Free/1GB))GB de ${tot}GB" }\n' +
      "}\n" +
      "$lin += @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 5 | ForEach-Object { \"TOP PID=$($_.Id) MEM=$([int]($_.WorkingSet64/1MB))MB APP=$($_.ProcessName)\" })\n" +
      "try {\n" +
      "  $g = @(& nvidia-smi --query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu --format=csv,noheader 2>$null)\n" +
      "  if ($g.Count -gt 0) { $lin += @($g | ForEach-Object { \"GPU $_\" }) } else { $lin += 'GPU nenhuma (nvidia-smi sem resposta)' }\n" +
      "} catch { $lin += 'GPU nenhuma (nvidia-smi ausente)' }\n" +
      '$out = $lin -join "`n"\n',
    );
  } else {
    cmd = shCmd(
      "echo CPU_PCT=$(awk '{u=$2+$4; t=$2+$4+$5} END {if (t>0) printf \"%d\", u*100/t; else print 0}' /proc/stat)\n" +
      "free -m | awk '/^Mem:/ {print \"RAM_MB usada=\" $3 \" total=\" $2 \" livre=\" $7}'\n" +
      "echo UPTIME_H=$(awk '{print int($1/3600)}' /proc/uptime)\n" +
      "df -BG 2>/dev/null | tail -n +2 | awk '{print \"DISCO \" $6 \": livre=\" $4 \" de \" $2}'\n" +
      "ps -eo pid,rss,comm --sort=-rss | head -n 6 | tail -n +2 | awk '{print \"TOP PID=\" $1 \" MEM=\" int($2/1024) \"MB APP=\" $3}'\n" +
      "if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu --format=csv,noheader 2>/dev/null | sed 's/^/GPU /'; else echo 'GPU nenhuma (nvidia-smi ausente)'; fi",
    );
  }
  const res = await exec(ctx, cmd, esperaDe(args, 45));
  if (res.exit !== 0) throw new HttpError(502, `metricas falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, resumo: saida(ctx.so, res).slice(0, 20000) };
}

async function janelas(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  if (ctx.so !== "windows") throw new HttpError(422, `janelas so em Windows (host ${ctx.host} e ${ctx.so})`);
  const acao = S(args.acao) || "listar";
  let corpo: string;
  if (acao === "listar") {
    corpo = '$out = (Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { "PID=$($_.Id) APP=$($_.ProcessName) TITULO=$($_.MainWindowTitle)" }) -join "`n"\n';
  } else if (acao === "focar") {
    const t = S(args.titulo);
    if (!t) throw new HttpError(422, "focar exige titulo (substring)");
    corpo =
      'Add-Type -Namespace Win32 -Name FW -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);\'\n' +
      `$hpat = '*${pq(t)}*'\n` +
      "$alvo = Get-Process | Where-Object { $_.MainWindowTitle -like $hpat } | Select-Object -First 1\n" +
      "if (-not $alvo) { throw ('janela nao encontrada: ' + $hpat) }\n" +
      "[void][Win32.FW]::ShowWindowAsync($alvo.MainWindowHandle, 9)\n" +
      "[void][Win32.FW]::SetForegroundWindow($alvo.MainWindowHandle)\n" +
      '$out = "FOCOU PID=$($alvo.Id) TITULO=$($alvo.MainWindowTitle)"\n';
  } else throw new HttpError(422, "acao deve ser listar ou focar");
  const res = await exec(ctx, psOut(corpo), 45);
  if (res.exit !== 0) throw new HttpError(502, `janelas falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, janelas: saida(ctx.so, res).slice(0, 40000) };
}

async function areaTransferencia(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao) || "get";
  if (acao !== "get" && acao !== "set") throw new HttpError(422, "acao deve ser get ou set");
  const texto = args.texto;
  if (acao === "set") {
    if (typeof texto !== "string" || !texto) throw new HttpError(422, "set exige texto nao-vazio");
    if (texto.length > 200000) throw new HttpError(422, "texto grande demais p/ clipboard (200KB)");
  }
  let cmd: string;
  if (ctx.so === "windows") {
    /* T043: em sessão remota (RDP/RustDesk/AnyDesk) Get-Clipboard e Set-Clipboard estouram
       "Requested Clipboard operation did not succeed". Cai para o Win32 via Windows.Forms. */
    const nucleo = acao === "get"
      ? "$out = Get-Clipboard -Raw; if ($null -eq $out) { $out = '' }"
      : `Set-Clipboard -Value '${pq(String(texto))}'; $out = 'AREA_SET_OK'`;
    const reserva = acao === "get"
      ? "Add-Type -AssemblyName System.Windows.Forms\n$out = [System.Windows.Forms.Clipboard]::GetText()\nif ($null -eq $out) { $out = '' }"
      : `Add-Type -AssemblyName System.Windows.Forms\n[System.Windows.Forms.Clipboard]::SetText('${pq(String(texto))}')\n$out = 'AREA_SET_OK'`;
    cmd = psOut(
      "$erro = ''\n" +
        "for ($i = 0; $i -lt 3; $i++) {\n" +
        "  try { " + nucleo + "; $erro = ''; break } catch { $erro = $_.Exception.Message }\n" +
        "  try { " + reserva + "; $erro = ''; break } catch { $erro = $_.Exception.Message }\n" +
        "  Start-Sleep -Milliseconds 300\n" +
        "}\n" +
        "if ($erro) { $out = 'AREA_BLOQUEADA: ' + $erro }\n",
    );
  } else {
    cmd = acao === "get"
      ? shCmd("command -v xclip >/dev/null 2>&1 || { echo SEM_XCLIP; exit 9; }; xclip -o -selection clipboard 2>/dev/null")
      : shCmd(`command -v xclip >/dev/null 2>&1 || { echo SEM_XCLIP; exit 9; }; printf '%s' ${sq(String(texto))} | xclip -selection clipboard`);
  }
  const res = await exec(ctx, cmd, esperaDe(args, 45));
  const corpo = (saida(ctx.so, res) || stderrLimpo(res)).slice(0, 250);
  if (res.exit !== 0 || corpo.includes("AREA_BLOQUEADA")) {
    const bloqueado = corpo.includes("AREA_BLOQUEADA");
    throw new HttpError(
      bloqueado ? 422 : 502,
      bloqueado
        ? `area_transferencia: o Windows recusou o clipboard (${corpo.replace("AREA_BLOQUEADA:", "").trim().slice(0, 160)}) — sessao remota RDP/RustDesk/AnyDesk trava a area de transferencia; libere no app e tente de novo`
        : `area_transferencia falhou (exit=${res.exit}): ${corpo}`,
    );
  }
  return acao === "get"
    ? { ok: true, host: ctx.host, conteudo: saida(ctx.so, res).slice(0, 200000) }
    : { ok: true, host: ctx.host, set_chars: String(texto).length };
}

async function falar(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const texto = S(args.texto);
  if (!texto.trim()) throw new HttpError(422, "texto vazio");
  if (texto.length > 600) throw new HttpError(422, "maximo 600 chars");
  const cmd = ctx.so === "windows"
    ? psOut("Add-Type -AssemblyName System.Speech\n$s = New-Object System.Speech.Synthesis.SpeechSynthesizer\n$s.Volume = 70\n$s.Speak('" + pq(texto) + "')\n$out = 'FALOU " + texto.length + " chars'\n")
    : shCmd(`if command -v espeak-ng >/dev/null 2>&1; then espeak-ng -v pt -- ${sq(texto)}; elif command -v espeak >/dev/null 2>&1; then espeak -v pt+f2 -- ${sq(texto)}; else echo SEM_ESPEAK; exit 9; fi`);
  const res = await exec(ctx, cmd, esperaDe(args, 90));
  if (res.exit !== 0) throw new HttpError(502, `falar falhou (exit=${res.exit}): ${(saida(ctx.so, res).slice(0, 120) || stderrLimpo(res))}`);
  return { ok: true, host: ctx.host, resumo: saida(ctx.so, res).slice(0, 200) };
}

async function abrir(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const alvo = S(args.alvo).trim();
  if (!alvo || alvo.length > 500) throw new HttpError(422, "alvo invalido (vazio ou >500 chars)");
  const cmd = ctx.so === "windows"
    ? psOut("Start-Process -FilePath '" + pq(alvo) + "'\n$out = 'ABRIU'\n")
    : shCmd("command -v xdg-open >/dev/null 2>&1 || { echo SEM_XDG; exit 9; }; xdg-open " + sq(alvo));
  const res = await exec(ctx, cmd, esperaDe(args, 30));
  if (res.exit !== 0) throw new HttpError(502, `abrir falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, alvo };
}

async function servicos(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao) || "listar";
  let cmd: string;
  if (acao === "listar") {
    const mx = Math.max(1, Math.min(200, Number(args.max_resultados ?? 30) || 30));
    const filtro = S(args.filtro) || "*";
    cmd = ctx.so === "windows"
      ? psOut("$lin = Get-Service -Name '" + pq(filtro) + "' -ErrorAction SilentlyContinue | Select-Object -First " + mx + ' | ForEach-Object { "$($_.Status) $($_.Name) :: $($_.DisplayName)" }\n$out = ($lin -join "`n"); if (-not $out) { $out = \'NENHUM_SERVICO\' }\n')
      : shCmd(`systemctl list-units --type=service --no-pager 2>/dev/null | head -n ${mx}`);
  } else if (acao === "start" || acao === "stop" || acao === "restart") {
    const nome = S(args.nome).trim();
    if (!nome) throw new HttpError(422, "start/stop/restart exigem nome exato do servico");
    cmd = ctx.so === "windows"
      ? psOut(`${acao === "start" ? "Start-Service" : acao === "stop" ? "Stop-Service" : "Restart-Service"} -Name '${pq(nome)}' -ErrorAction Stop\n$out = "${pq(nome)} agora = $((Get-Service -Name '${pq(nome)}').Status)"\n`)
      : shCmd(`systemctl ${acao} -- ${sq(nome)} && systemctl is-active -- ${sq(nome)}`);
  } else throw new HttpError(422, "acao invalida");
  const res = await exec(ctx, cmd, esperaDe(args, 60));
  if (res.exit !== 0)
    throw new HttpError(502, `servicos falhou (exit=${res.exit} — precisa de admin?): ${(saida(ctx.so, res).slice(0, 120) || stderrLimpo(res))}`);
  return { ok: true, host: ctx.host, resumo: saida(ctx.so, res).slice(0, 40000) };
}

async function eventos(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const h = Math.max(1, Math.min(168, Number(args.horas ?? 24) || 24));
  const mx = Math.max(1, Math.min(100, Number(args.max_resultados ?? 15) || 15));
  const nivel = (S(args.nivel) || "erro").toLowerCase();
  let cmd: string;
  if (ctx.so === "windows") {
    let corpo = "$ini = (Get-Date).AddHours(-" + h + ")\n$fl = @{ LogName = 'Application','System'; StartTime = $ini }\n";
    if (nivel !== "qualquer") corpo += "$fl.Level = 1,2,3\n";
    corpo += "$ev = @(Get-WinEvent -FilterHashtable $fl -MaxEvents " + mx + " -ErrorAction SilentlyContinue)\n" +
      "$sb = New-Object System.Collections.Generic.List[string]\n" +
      "foreach ($e in $ev) {\n" +
      '  $m = (($e.Message -split "`n") | Where-Object { $_ } | Select-Object -First 1)\n' +
      "  if ($m -and $m.Length -gt 160) { $m = $m.Substring(0,160) }\n" +
      '  $sb.Add("$($e.TimeCreated) [$($e.LevelDisplayName)] $($e.ProviderName): $m")\n' +
      "}\n" +
      '$out = if ($sb.Count) { $sb -join "`n" } else { \'NENHUM_EVENTO\' }\n';
    cmd = psOut(corpo);
  } else {
    cmd = shCmd(`journalctl -p err --since '${h} hours ago' --no-pager 2>/dev/null | tail -n ${mx}`);
  }
  const res = await exec(ctx, cmd, esperaDe(args, 60));
  if (res.exit !== 0) throw new HttpError(502, `eventos falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, janela_horas: h, resumo: saida(ctx.so, res).slice(0, 40000) };
}

async function rede(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao);
  const alvo = S(args.alvo).trim();
  if ((acao === "ping" || acao === "dns" || acao === "tracado") && !alvo) throw new HttpError(422, `${acao} exige alvo`);
  let espera = 45;
  let timeoutEp = 30;
  if (acao === "espera_porta") {
    if (!/^\d+$/.test(alvo) || Number(alvo) < 1 || Number(alvo) > 65535)
      throw new HttpError(422, "espera_porta: alvo deve ser a porta numerica (ex.: 5173)");
    timeoutEp = Math.max(1, Math.min(900, Number(args.timeout ?? 30) || 30));
    espera = timeoutEp + 20;
  }
  let cmd: string;
  if (ctx.so === "windows") {
    let corpo: string;
    /* T071 (3.89.0): `Test-Connection -Count 4` não tem prazo por sonda — host mudo levava
       4×30s (p50 medido de 123 s em 40 chamadas). Agora é o `ping` nativo: 2 sondas de 1 s,
       resposta em ~2 s, e "sem resposta" volta como RESULTADO (exit 0), não como erro da tool. */
    if (acao === "ping")
      corpo =
        "$lin = & ping -n 2 -w 1000 '" + pq(alvo) + "' 2>&1 | ForEach-Object { ($_ -replace '\\s+', ' ').Trim() }\n" +
        "$ok = @($lin | Where-Object { $_ -match 'TTL=|ttl=' })\n" +
        "$out = if ($ok.Count) { $ok -join \"`n\" } else { 'SEM_RESPOSTA " + pq(alvo) + " em 2 tentativas de 1s' }\n";
    else if (acao === "dns")
      corpo = "$r = @(Resolve-DnsName '" + pq(alvo) + "' -ErrorAction SilentlyContinue | Select-Object -First 10)\nif ($r.Count -eq 0) { throw 'sem resposta dns para " + pq(alvo) + "' }\n$out = ($r | ForEach-Object { \"DNS $($_.Name) TIPO=$($_.Type) IP=$($_.IPAddress)\" }) -join \"`n\"\n";
    else if (acao === "tracado") corpo = '$out = (tracert -d -w 1000 -h 16 \'' + pq(alvo) + "') -join \"`n\"\n";
    else if (acao === "portas")
      corpo = "$lin = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess } | ForEach-Object {\n  $pr = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName\n  \"LISTEN $($_.LocalAddress):$($_.LocalPort) PID=$($_.OwningProcess) $pr\" } | Sort-Object -Unique)\n$out = if ($lin.Count) { $lin -join \"`n\" } else { 'NENHUMA' }\n";
    else if (acao === "espera_porta")
      corpo = `$porta = ${alvo}\n$limite = (Get-Date).AddSeconds(${timeoutEp})\nwhile ($true) {\n  $l = @(Get-NetTCPConnection -State Listen -LocalPort $porta -ErrorAction SilentlyContinue)\n  if ($l.Count -gt 0) { $out = ('ABERTA porta=' + $porta + ' PID=' + $l[0].OwningProcess); break }\n  if ((Get-Date) -gt $limite) { $out = ('TEMPO_ESGOTADO porta=' + $porta); break }\n  Start-Sleep -Milliseconds 700\n}\n`;
    else if (acao === "info")
      corpo = "$lin = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.PrefixOrigin -ne 'WellKnown' } | ForEach-Object { \"IP $($_.IPAddress)/$($_.PrefixLength) if=$($_.InterfaceAlias)\" })\n$lin += @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Select-Object -First 3 | ForEach-Object { \"GW $($_.NextHop)\" })\n$lin += @(Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.ServerAddresses } | Select-Object -First 4 | ForEach-Object { \"DNS $($_.InterfaceAlias): $($_.ServerAddresses -join ',')\" })\n$out = ($lin -join \"`n\")\n";
    else throw new HttpError(422, "acao deve ser ping, dns, tracado, portas, espera_porta ou info");
    if (acao === "tracado") espera = 90;
    cmd = psOut(corpo);
  } else {
    if (acao === "ping") cmd = shCmd(`ping -c 4 -W 2 ${sq(alvo)} 2>&1 | tail -n 3`);
    else if (acao === "dns") cmd = shCmd(`getent hosts ${sq(alvo)}`);
    else if (acao === "tracado") cmd = shCmd(`command -v traceroute >/dev/null || { echo SEM_TRACEROUTE; exit 9; }; traceroute -w 2 ${sq(alvo)} | head -20`);
    else if (acao === "info") cmd = shCmd("ip -brief addr 2>/dev/null || ifconfig | grep 'inet '; ip route 2>/dev/null | head -3");
    else if (acao === "portas") cmd = shCmd("ss -tlnp 2>/dev/null | tail -n +2 | head -60 || netstat -tlnp 2>/dev/null | tail -n +3 | head -60");
    else if (acao === "espera_porta")
      cmd = shCmd(`limite=$(( $(date +%s) + ${timeoutEp} ))\nwhile true; do\n  if command -v bash >/dev/null 2>&1 && bash -c 'exec 3<>/dev/tcp/127.0.0.1/${alvo}' 2>/dev/null; then echo ABERTA porta=${alvo}; break; fi\n  if command -v python3 >/dev/null 2>&1 && python3 -c 'import socket;socket.create_connection(("127.0.0.1",${alvo}),1)' 2>/dev/null; then echo ABERTA porta=${alvo}; break; fi\n  if [ $(date +%s) -gt $limite ]; then echo TEMPO_ESGOTADO porta=${alvo}; break; fi\n  sleep 0.7\ndone`);
    else throw new HttpError(422, "acao deve ser ping, dns, tracado, portas, espera_porta ou info");
  }
  const res = await exec(ctx, cmd, espera);
  const txt = saida(ctx.so, res);
  if (res.exit !== 0) {
    const semResposta = ctx.so !== "windows" && acao === "dns" && res.exit === 2;
    const detalhe = txt.slice(0, 120) || stderrLimpo(res) || "o comando de rede não emitiu diagnóstico";
    throw new HttpError(res.exit === -124 ? 504 : 502,
      `rede ${acao}${alvo ? ` para '${alvo}'` : ` em '${ctx.host}'`} falhou (exit=${res.exit}): ${semResposta ? "sem resposta" + (txt ? ` — ${txt.slice(0, 120)}` : "") : detalhe}`);
  }
  if (acao === "espera_porta" && txt.includes("TEMPO_ESGOTADO")) throw new HttpError(502, `porta ${alvo} nao abriu em ${timeoutEp}s`);
  /* T043: `info` aceitava `alvo` e ignorava — agora filtra as linhas (IP, interface, gateway
     ou DNS que contenham o valor). Sem casar nada, 422 em vez de devolver tudo como resposta. */
  let resumo = txt.slice(0, 20000);
  /* 3.91.5: `portas` aceitava `alvo` e ignorava — despejava TODAS as portas. Agora
     filtra as linhas por endereco ou numero da porta (quem procura a 8099 nao
     precisa ler outras 40). Sem casar nada, 422 em vez de devolver tudo. */
  if (acao === "portas" && alvo) {
    /* 3.91.7: alvo NUMÉRICO casa só com o campo da porta. Antes era substring na linha
       inteira: alvo=445 trazia também "PID=4452" (AnyDesk) — medido na JPPC em 03/12.
       Alvo de texto (nome de processo, endereço) continua casando por trecho. */
    const numerico = /^\d+$/.test(alvo);
    const filtradas = resumo.split("\n").filter((l) => {
      if (!numerico) return l.toLowerCase().includes(alvo.toLowerCase());
      const portas = [...l.matchAll(/(?:^|\s)[^\s]*:(\d+)(?=\s|$)/g)].map((m) => m[1]);
      return portas.includes(alvo);
    });
    if (!filtradas.length) throw new HttpError(422, `rede portas: nenhuma porta em escuta casa com '${alvo}'`);
    resumo = filtradas.join("\n");
  }
  if (acao === "info" && alvo) {
    const filtradas = resumo.split("\n").filter((l) => l.toLowerCase().includes(alvo.toLowerCase()));
    if (!filtradas.length) throw new HttpError(422, `rede info: nenhuma interface/rota/DNS casa com '${alvo}'`);
    resumo = filtradas.join("\n");
  }
  return { ok: true, host: ctx.host, acao, alvo: alvo || null, resumo };
}

async function esperarArquivo(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const pasta = S(args.pasta);
  const padrao = S(args.padrao) || "*";
  const t = Math.max(1, Math.min(900, Number(args.timeout ?? 60) || 60));
  if (!pasta) throw new HttpError(422, "pasta obrigatória");
  let cmd: string;
  if (ctx.so === "windows") {
    cmd = psOut(
      "$fim = (Get-Date).AddSeconds(" + t + ")\n$f = $null\n" +
      "while ((Get-Date) -lt $fim) {\n" +
      "  $f = Get-ChildItem -LiteralPath '" + pq(pasta) + "' -Filter '" + pq(padrao) + "' -File -Force -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1\n" +
      "  if ($f) { break }\n  Start-Sleep -Milliseconds 700\n}\n" +
      "if (-not $f) { throw 'TEMPO_ESGOTADO (" + t + "s) em " + pq(pasta) + "' }\n" +
      '$out = "ACHOU $($f.FullName)|$($f.Length) bytes|$($f.LastWriteTime)"\n',
    );
  } else {
    cmd = shCmd(
      `fim=$(( $(date +%s) + ${t} )); f=''\nwhile [ $(date +%s) -lt $fim ]; do\n  f=$(find ${sq(pasta)} -maxdepth 1 -type f -name ${sq(padrao)} 2>/dev/null | head -1)\n  [ -n "$f" ] && break; sleep 0.7\ndone\n[ -n "$f" ] || { echo TEMPO_ESGOTADO; exit 8; }\nls -l "$f"`,
    );
  }
  const res = await exec(ctx, cmd, t + 20);
  if (res.exit !== 0) throw new HttpError(502, `esperar_arquivo: ${(saida(ctx.so, res).slice(0, 120) || stderrLimpo(res))}`);
  return { ok: true, host: ctx.host, resumo: saida(ctx.so, res).slice(0, 2000) };
}

async function power(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao);
  if (!["lock", "logout", "restart", "shutdown"].includes(acao))
    throw new HttpError(422, "acao deve ser lock, logout, restart ou shutdown");
  if (!args.confirmar) throw new HttpError(409, `power ${acao} exige confirmar=true — NADA foi feito nesta chamada`);
  let cmd: string;
  if (ctx.so === "windows") {
    const corpo = acao === "lock"
      ? "Start-Process -FilePath rundll32.exe -ArgumentList 'user32.dll,LockWorkStation'\n$out = 'TELA BLOQUEADA'\n"
      : `$out = 'EXECUTADO ${acao} — maquina sem autostart: fica offline ate alguem reabrir o cliente'\nshutdown ${acao === "logout" ? "/l" : acao === "restart" ? "/r /t 10" : "/s /t 10"}\n`;
    cmd = psEncoded("$ErrorActionPreference='Stop'\n" + corpo);
  } else {
    cmd = shCmd(({ lock: "loginctl lock-session", logout: "loginctl terminate-user $(whoami)", restart: "systemctl reboot || shutdown -r now", shutdown: "systemctl poweroff || shutdown -h now" } as Record<string, string>)[acao]);
  }
  const res = await exec(ctx, cmd, 30);
  if (res.exit !== 0) throw new HttpError(502, `power ${acao} falhou (exit=${res.exit}): ${stderrLimpo(res)}`);
  return { ok: true, host: ctx.host, acao, resumo: (saida(ctx.so, res) || "EXECUTADO").slice(0, 300) };
}

type ItemLote = { n: number; comando: string };

function scriptDoLote(itens: ItemLote[], windows: boolean, pasta: string, env: Record<string, string>, marca: string): string {
  if (!windows) {
    const prefixo = envDentro(env) + (pasta ? `cd ${sq(pasta)} && ` : "");
    return itens.map(({ n, comando }) =>
      `echo '### ${n}'; ${prefixo}bash -c ${sq(psAutoencode(comando))} 2>&1; printf '\nexit=%s\n%s\n' "$?" '${marca} ${n}'`,
    ).join("\n");
  }
  const prefixo = pasta ? `cd /d ${pasta} && ` : "";
  return "$ErrorActionPreference='Continue'\n" + envPsLinhas(env) + itens.map(({ n, comando }) => {
    const c = psAutoencode(comando);
    const longo = c.length > 7500 && c !== comando
      ? /^\s*(powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+([^\r\n]+)$/i.exec(c) : null;
    // Um -EncodedCommand longo cabe no CreateProcess, mas não em outra chamada de cmd.exe.
    const executar = longo
      ? "$p = New-Object Diagnostics.ProcessStartInfo\n" +
        `$p.FileName = '${longo[1]}'\n$p.Arguments = '${pq(longo[2])}'\n` +
        (pasta ? `$p.WorkingDirectory = '${pq(pasta)}'\n` : "") +
        "$p.UseShellExecute = $false\n$p.CreateNoWindow = $true\n" +
        "$p.RedirectStandardOutput = $true\n$p.RedirectStandardError = $true\n" +
        "$filho = $null\ntry {\n  $filho = [Diagnostics.Process]::Start($p)\n" +
        "  $stdout = $filho.StandardOutput.ReadToEndAsync(); $stderr = $filho.StandardError.ReadToEndAsync()\n" +
        "  $r = $stdout.GetAwaiter().GetResult() + $stderr.GetAwaiter().GetResult()\n" +
        "  $filho.WaitForExit(); $exit = $filho.ExitCode\n" +
        "} catch { $r = $_.Exception.Message; $exit = 1 } finally { if ($filho) { $filho.Dispose() } }\n"
      : `$r = (cmd.exe /c '${pq(prefixo + c)}' 2>&1) | Out-String\n$exit = $LASTEXITCODE\n`;
    return executar +
      `$texto = ('### ${n} exit=' + $exit + [Environment]::NewLine + ([string]$r).TrimEnd())\n` +
      `Write-Output ('${marca} ${n} ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($texto)) + '!')\n`;
  }).join("");
}

function comandoParaScriptDoLote(ctx: Ctx, script: string): string {
  const base = ctx.httpBase();
  if (!base) throw new HttpError(500, "máquina conectou sem Host de retorno — sem canal de upload");
  const chave = criarUpload(Buffer.from(script, "utf8"), ctx.host);
  const url = `${base}/maquina/u?k=${chave}&host=${encodeURIComponent(ctx.host)}`;
  return ctx.so === "windows"
    ? psEncoded(
      "$ErrorActionPreference='Stop'\n$tmp = [IO.Path]::GetTempFileName()\ntry {\n" +
      `  curl.exe -sS --fail -o $tmp '${pq(url)}'\n` +
      "  if ($LASTEXITCODE -ne 0) { exit 7 }\n" +
      "  $script = [ScriptBlock]::Create([IO.File]::ReadAllText($tmp, [Text.Encoding]::UTF8))\n" +
      "} finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }\n& $script\n",
    )
    : shCmd(
      'tmp=$(mktemp) || exit 9\ntrap \'rm -f -- "$tmp"\' EXIT\n' +
      `curl -sS --fail -o "$tmp" ${sq(url)} && /bin/sh "$tmp"`,
    );
}

async function rodarLote(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const comandos = args.comandos;
  if (!Array.isArray(comandos) || comandos.length < 1 || comandos.length > 20)
    throw new HttpError(422, "comandos: lista de 1 a 20 strings");
  if (!comandos.every((c) => typeof c === "string" && c.trim()))
    throw new HttpError(422, "todo comando deve ser texto nao-vazio");
  const charsTexto = (comandos as string[]).reduce((s, c) => s + c.length, 0);
  if (charsTexto > 4000)
    throw new HttpError(422, `lote grande demais: ${charsTexto} chars de texto (teto 4000 por lote)`);

  const tetoSeg = esperaDe(args, 120);
  const prazo = performance.now() + tetoSeg * 1000;
  const sessNome = S(args.sessao).trim();
  const sess = sessNome ? sessaoDe(ctx.maquina, sessNome) : undefined;
  if (sessNome && !sess) throw new HttpError(422, `sessao '${sessNome}' nao existe — abra com a tool sessao`);
  const env = { ...sess?.env, ...validaEnv(args.env) };
  const windows = ctx.so === "windows";
  const marca = `NEXOS_LOTE_${randomBytes(8).toString("hex")}`;
  // O cliente Windows despacha por cmd.exe, que limita a linha completa a 8191 chars.
  const limite = windows ? 7500 : 4000;
  const scriptPara = (itens: ItemLote[]) => scriptDoLote(itens, windows, sess?.pasta ?? "", env, marca);
  const montar = (itens: ItemLote[]) => {
    const script = scriptPara(itens);
    if (script.length > limite) return { itens, inline: "" };
    const cmd = windows ? psEncoded(script) : shCmd(script);
    return { itens, inline: (windows ? cmd.length : Buffer.byteLength(cmd)) <= limite ? cmd : "" };
  };
  const fatias: ReturnType<typeof montar>[] = [];
  let atual = montar([]);
  for (const [i, comando] of (comandos as string[]).entries()) {
    const item = { n: i + 1, comando };
    const candidata = montar([...atual.itens, item]);
    if (atual.itens.length && !candidata.inline) {
      fatias.push(atual);
      atual = montar([item]);
    } else atual = candidata;
  }
  fatias.push(atual);

  const concluidos: number[] = [];
  const partes: string[] = [];
  let truncado = false;
  const resumo = () => partes.join("\n").trimEnd();
  for (const [i, fatia] of fatias.entries()) {
    const indices = fatia.itens.map(({ n }) => n);
    const confirmados = new Set<number>();
    const erroDePrazo = (detalhe: string) => new HttpError(504,
      `rodar_lote: prazo esgotado (fatia ${i + 1}/${fatias.length}, lote de ${tetoSeg}s). ${detalhe} ${PRAZO_HERMES} Para comandos longos use rodar_comando com background=true e acompanhe com processo_bg acao=saida.`);
    let enviado = false;
    try {
      if (performance.now() >= prazo) throw erroDePrazo("A fatia não foi enviada.");
      const cmd = fatia.inline || comandoParaScriptDoLote(ctx, scriptPara(fatia.itens));
      const restoMs = prazo - performance.now();
      if (restoMs <= 0) throw erroDePrazo("A fatia não foi enviada.");
      enviado = true;
      const res = await exec(ctx, cmd, Math.ceil(restoMs / 1000), 60000, false, prazo);
      const txt = res.stdout.replace(/\r\n/g, "\n");
      const padrao = new RegExp(`^${marca} (\\d+)${windows ? " ([A-Za-z0-9+/=]+)!" : ""}$`, "gm");
      let fim = 0;
      for (const m of txt.matchAll(padrao)) {
        const n = Number(m[1]);
        if (n !== indices[confirmados.size]) break;
        confirmados.add(n);
        partes.push(windows ? Buffer.from(m[2], "base64").toString("utf8") : txt.slice(fim, m.index).trimEnd());
        fim = m.index + m[0].length + 1;
      }
      truncado ||= res.truncado;
      if (res.exit === -124) throw erroDePrazo(stderrLimpo(res, 500));
      if (res.exit !== 0) throw new HttpError(502,
        `rodar_lote falhou (exit=${res.exit}, fatia ${i + 1}/${fatias.length}): ${stderrLimpo(res, 200) || saida(ctx.so, res).slice(0, 120) || "sem diagnóstico da máquina"}`);
      concluidos.push(...indices);
      if (confirmados.size < indices.length && (!windows || !txt.includes(marca)))
        partes.push(confirmados.size === 0 ? saida(ctx.so, res) : txt.slice(fim).trim());
    } catch (e) {
      concluidos.push(...confirmados);
      const status = e instanceof HttpError ? e.status : 502;
      const detalhe = (e as Error).message;
      const erro = status === 504 && !detalhe.startsWith("rodar_lote:")
        ? erroDePrazo(detalhe).detail : detalhe;
      const incertos = enviado && ![404, 409, 422].includes(status) && !/comando n[aã]o enviado/.test(detalhe)
        ? indices.filter((n) => !confirmados.has(n)) : [];
      if (concluidos.length === 0 && incertos.length === 0) throw new HttpError(status, erro);
      return {
        ok: false, host: ctx.host, status, erro, concluidos, incertos, fatias: fatias.length,
        parcial: true, truncado: truncado || resumo().length > 60000, resumo: resumo().slice(0, 60000),
      };
    }
  }
  const completo = resumo() + "\n### LOTE-FIM";
  return {
    ok: true, host: ctx.host, fatias: fatias.length, concluidos,
    truncado: truncado || completo.length > 60000, resumo: completo.slice(0, 60000),
  };
}

async function sessao(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao);
  const nome = (S(args.nome) || "padrao").trim();
  if (!["abrir", "listar", "fechar"].includes(acao)) throw new HttpError(422, "acao deve ser abrir, listar ou fechar");
  if (!nomeSeguro(nome)) throw new HttpError(422, "nome deve ser alfanumerico simples (letras/digitos/._-, ate 40)");
  const secs = sessoes.get(ctx.maquina) ?? new Map<string, Sessao>();
  sessoes.set(ctx.maquina, secs);
  if (acao === "listar")
    return { ok: true, host: ctx.host, sessoes: [...secs.entries()].map(([n, s]) => ({ nome: n, pasta: s.pasta, env: Object.keys(s.env) })) };
  if (acao === "fechar") {
    if (!secs.has(nome)) throw new HttpError(422, `sessao '${nome}' nao existe no servidor`);
    secs.delete(nome);
    return { ok: true, resumo: `SESSAO FECHADA: ${nome}` };
  }
  /* 3.91.5: metade das pessoas (eu incluso) chama de "diretorio" — aceita os dois
     nomes; "pasta" continua vencendo quando vem preenchido. */
  const pasta = S(args.pasta).trim() || S(args.diretorio).trim();
  /* 3.91.7: env da sessão — fica guardado e vale em todo rodar_comando/rodar_lote
     com sessao='nome'. Reabrir a mesma sessão soma as variáveis (a chamada vence). */
  const envNovo = validaEnv(args.env);
  const anterior = secs.get(nome);
  if (!pasta && !anterior) throw new HttpError(422, "abrir exige pasta (diretorio que ja existe na maquina)");
  const pastaPedida = pasta || anterior!.pasta;
  const cmd = ctx.so === "windows"
    ? psOut(`$p = '${pq(pastaPedida)}'\nif (-not (Test-Path -LiteralPath $p -PathType Container)) { throw ('pasta nao encontrada: ' + $p) }\ntry { $s = (New-Object -ComObject Scripting.FileSystemObject).GetFolder($p).ShortPath } catch { $s = $p }\nif (-not (Test-Path -LiteralPath $s -PathType Container)) { $s = $p }\n$out = 'EXISTE|' + $s\n`)
    : shCmd(`[ -d ${sq(pastaPedida)} ] && echo EXISTE || { echo NAO; exit 9; }`);
  const res = await exec(ctx, cmd, 30);
  if (res.exit !== 0) throw new HttpError(502, `pasta invalida: ${(saida(ctx.so, res).slice(0, 120) || stderrLimpo(res).slice(0, 160))}`);
  let pastaUsar = pastaPedida;
  if (ctx.so === "windows") {
    pastaUsar = saida(ctx.so, res).split("|").slice(1).join("|").trim();
    if (pastaUsar.includes(" "))
      throw new HttpError(502, "sessao: o caminho tem espacos e a maquina nao expoe nome curto 8.3; abra a sessao numa pasta sem espacos");
  }
  const env = { ...(anterior?.env ?? {}), ...envNovo };
  secs.set(nome, { pasta: pastaUsar, env });
  return {
    ok: true, host: ctx.host, sessao: nome, pasta: pastaUsar, env: Object.keys(env),
    resumo: `SESSAO ABERTA — use rodar_comando/rodar_lote com sessao="${nome}"${Object.keys(env).length ? ` (env: ${Object.keys(env).join(", ")})` : ""}`,
  };
}

/* 3.91.2: o que o git/edição responderam quer dizer — mora em git_veredito.ts
   (sem dependências) para ser testado direto. */
import { vereditoGit, statusEdicaoLocal, limparRuidoGit, arquivoAusente } from "./git_veredito.js";
export { vereditoGit, statusEdicaoLocal, limparRuidoGit, arquivoAusente };

async function gitRemoto(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const repo = S(args.repo);
  const acao = S(args.acao);
  if (!["init", "status", "diff", "log", "branches", "add", "commit", "push", "checkout"].includes(acao))
    throw new HttpError(422, "acao invalida");
  if ((acao === "commit" || acao === "push" || acao === "checkout") && !args.confirmar)
    throw new HttpError(409, `git ${acao} exige confirmar=true (governanca) — nada foi feito`);
  if (!repo) throw new HttpError(422, "repo obrigatorio");
  const path = S(args.path).trim();
  /* 3.91.4: `path` com dois arquivos ia como UM único caminho e o git respondia
     "pathspec ... did not match any files". Agora vira uma lista de caminhos
     (espaço, vírgula ou ponto e vírgula; trecho entre aspas continua inteiro). */
  const caminhos = (() => {
    if (Array.isArray(args.path)) return args.path.map((x) => String(x).trim()).filter(Boolean);
    if (!path) return [] as string[];
    const out: string[] = [];
    const re = /"([^"]+)"|'([^']+)'|([^\s,;]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(path))) out.push(m[1] ?? m[2] ?? m[3]);
    return out;
  })();
  const ref = S(args.ref).trim();
  const msg = S(args.mensagem);
  let ga: string[];
  if (acao === "status") ga = ["status", "--porcelain", "-b"];
  else if (acao === "diff") ga = ["diff", ...(caminhos.length ? ["--", ...caminhos] : [])];
  else if (acao === "log") ga = ["log", "--oneline", "-n", String(Math.max(1, Math.min(50, /^\d+$/.test(ref) ? Number(ref) : 15)))];
  else if (acao === "branches") ga = ["branch", "-a"];
  else if (acao === "add") {
    if (!caminhos.length) throw new HttpError(422, "add exige path (caminho relativo no repo)");
    ga = ["add", "--", ...caminhos];
  } else if (acao === "commit") {
    if (!msg.trim()) throw new HttpError(422, "commit exige mensagem");
    ga = ["commit", "-m", msg.slice(0, 500)];
  } else if (acao === "push") ga = ["push", ...(ref ? ["origin", ref] : [])];
  /* 3.91.5: comecar repositorio exigia `rodar_comando` so para o `git init` — a
     tool nao tinha a acao. `git init <pasta>` tambem cria a pasta que faltar. */
  else if (acao === "init") ga = ["init"];
  else {
    if (!ref) throw new HttpError(422, "checkout exige ref (branch)");
    ga = ["checkout", ref];
  }
  /* init: `git init <repo>` (cria a pasta se faltar); o resto roda dentro do repo */
  const base = acao === "init" ? ["init", repo] : ["-C", repo, ...ga];
  let cmd: string;
  if (ctx.so === "windows") {
    const arr = base.map((x) => `'${pq(x)}'`).join(",");
    /* 3.91.2: o psOut liga $ErrorActionPreference='Stop' e isso transformava QUALQUER
       escrita do git no stderr (aviso de LF/CRLF, "fatal" de repo sem commit) em
       NativeCommandError — `git diff` e `git log` voltavam 502 sem entregar o texto,
       mesmo com o git tendo respondido certo. Aqui o git roda com Continue, o código
       de saída é capturado logo depois e viaja no próprio texto. */
    cmd = psEncoded(
      "$ErrorActionPreference='Continue'\n" +
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" +
        "$gargs = @(" + arr + ")\n" +
        "$oi = & git @gargs 2>&1\n" +
        "$ec = $LASTEXITCODE\n" +
        /* PowerShell 5.1 embrulha o stderr de programa externo em ErrorRecord e o
           Out-String imprime a moldura ("No linha:5 caractere:7 ... CategoryInfo").
           O texto útil está em .Exception.Message — é ele que vai para a saída. */
        "$sb = New-Object System.Text.StringBuilder\n" +
        "foreach ($x in @($oi)) {\n" +
        "  if ($x -is [System.Management.Automation.ErrorRecord]) { [void]$sb.AppendLine([string]$x.Exception.Message) }\n" +
        "  else { [void]$sb.AppendLine([string]$x) }\n" +
        "}\n" +
        "$out = ($sb.ToString().TrimEnd() + \"`nEXIT=\" + $ec)\n" +
        "$texto = $out\n" +
        "Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($texto)))\n",
    );
  } else {
    cmd = shCmd(`{ git ${base.map(sq).join(" ")} 2>&1; echo "EXIT=$?"; } | tail -c 60000`);
  }
  const res = await exec(ctx, cmd, esperaDe(args, 60), 60000);
  /* T043: pasta que não é repositório virava 502 com o CLIXML cru do PowerShell na cara.
     É erro de uso, não de servidor: 422 curto, sem ruído. O PS sai != 0 por causa do
     NativeCommandError, então a detecção tem de vir ANTES do 502. */
  const brutoErro = semRuidoPs(`${saida(ctx.so, res)}\n${stderrLimpo(res, 800)}`);
  const veredito = vereditoGit(brutoErro);
  if (veredito === "sem-git")
    throw new HttpError(422, `git_remoto: git nao esta instalado nesta maquina — nada foi executado`);
  if (veredito === "nao-repo")
    throw new HttpError(422, `git_remoto: '${repo}' nao e repositorio git (nenhum .git encontrado) — nada foi executado`);
  if (res.exit !== 0) throw new HttpError(502, `git_remoto falhou (exit=${res.exit}): ${brutoErro.slice(0, 200)}`);
  let txt = saida(ctx.so, res);
  let exitCode = -1;
  const i = txt.lastIndexOf("EXIT=");
  if (i >= 0) {
    exitCode = Number(txt.slice(i + 5).trim());
    txt = txt.slice(0, i).replace(/\s+$/, "");
  }
  /* 3.91.2: o aviso de fim de linha do Windows entrava no meio do diff. É ruído do
     git, não resultado: sai da entrega (a edição preserva o EOL de qualquer forma). */
  txt = limparRuidoGit(txt);
  /* T043: pasta que não é repositório virava 502 com o CLIXML cru do PowerShell na cara.
     É erro de uso, não de servidor: 422 curto, sem ruído. */
  if (exitCode !== 0 && vereditoGit(txt) === "nao-repo")
    throw new HttpError(422, `git_remoto: '${repo}' nao e repositorio git (nenhum .git encontrado) — nada foi executado`);
  /* 3.91.2: repo recém-criado (git init sem primeiro commit) fazia o `log` estourar com
     o fatal cru do git na cara do usuário. Repo vazio é estado normal: devolve vazio. */
  if (exitCode !== 0 && acao === "log" && vereditoGit(txt) === "sem-commit")
    return { ok: true, host: ctx.host, acao, exit: 0, saida: "", aviso: "repositorio ainda sem commits (git init sem primeiro commit)" };
  return { ok: exitCode === 0, host: ctx.host, acao, exit: exitCode, saida: txt.slice(0, 60000) };
}


/* ------------------------------------------- arquivos que a MÁQUINA manda (v3.44)
   Antes só existia servidor -> máquina (`escrever_arquivo` + /maquina/u). Aqui é
   o sentido contrário, pelo canal binário: o cliente faz POST do arquivo e o
   servidor guarda como ANEXO (print, imagem, log) — sem base64 no WebSocket e
   sem o teto de resposta do túnel. */

/** tamanho + mtime do arquivo na máquina (o mtime entra no id determinístico) */
async function infoRemota(ctx: Ctx, caminho: string): Promise<{ tamanho: number; mtime: number }> {
  const cmd = ctx.so === "windows"
    ? psEncoded(
        `$f = Get-Item -LiteralPath '${pq(caminho)}' -ErrorAction Stop\n` +
          "if ($f.PSIsContainer) { exit 9 }\n" +
          'Write-Output ($f.Length.ToString() + " " + $f.LastWriteTimeUtc.Ticks.ToString())\n',
      )
    : shCmd(`[ -f ${sq(caminho)} ] || exit 9; printf '%s %s' "$(wc -c < ${sq(caminho)} | tr -dc 0-9)" "$(stat -c %Y ${sq(caminho)})"`);
  const res = await exec(ctx, cmd, 30, 300);
  const [tam, mt] = saida(ctx.so, res).trim().split(/\s+/);
  const tamanho = Number(tam);
  const mtime = Number(mt);
  if (res.exit !== 0 || !Number.isFinite(tamanho))
    throw new HttpError(422, `nao consegui ler '${caminho}' (existe? e arquivo?)`);
  return { tamanho, mtime: Number.isFinite(mtime) ? mtime : 0 };
}

async function tamanhoRemoto(ctx: Ctx, caminho: string): Promise<number> {
  return (await infoRemota(ctx, caminho)).tamanho;
}

/** pergunta ao servidor de onde continuar (0 = do começo) */
async function statusDoEnvio(ctx: Ctx, base: string, id: string, chave: string): Promise<number> {
  const url = `${base}/maquina/r/status?id=${id}&k=${encodeURIComponent(chave)}` +
    `&host=${encodeURIComponent(ctx.host)}&tenant=${encodeURIComponent(ctx.alvo)}`;
  const cmd = ctx.so === "windows"
    /* v3.49.2 — a URL tem & (id, k, host, tenant). Sem aspas o PowerShell lê o & como
       operador e o comando morre: o status voltava sempre 0 e o reenvio de um arquivo já
       completo batia em "offset fora de ordem". */
    ? psEncoded(`$r = curl.exe -sS --fail --max-time 60 '${pq(url)}'\nif ($LASTEXITCODE -ne 0) { exit 7 }\nWrite-Output $r\n`)
    : shCmd(`curl -sS --fail --max-time 60 ${sq(url)}`);
  const res = await exec(ctx, cmd, 90, 2000);
  if (res.exit !== 0) return 0; // servidor sem ficha: começa do zero
  try {
    const j = JSON.parse(saida(ctx.so, res)) as { bytes?: number };
    return Math.max(0, Number(j.bytes ?? 0) || 0);
  } catch {
    return 0;
  }
}

/** comando que envia UM bloco (32 MB) do arquivo, a partir de `off` */
function comandoDoBloco(ctx: Ctx, url: string, caminho: string, off: number, n: number): string {
  if (ctx.so === "windows") {
    /* v3.49.1 — no Windows PowerShell 5.1 o assembly System.Net.Http NÃO vem carregado,
       então `New-Object System.Net.Http.HttpClient` estourava com "não é possível localizar
       o tipo". Era o que derrubava capturar_tela, baixar_arquivo e copiar_arquivo em TODO
       Windows (o teste em Linux nunca passava por aqui). Carrega o assembly e, se ainda
       falhar, cai para o WebClient, que existe em qualquer .NET Framework. */
    const ps = [
      "$ErrorActionPreference='Stop'",
      `$fs=[System.IO.File]::OpenRead('${pq(caminho)}')`,
      `$fs.Position=${off}`,
      `$n=${n}`,
      "$buf=New-Object byte[] $n",
      "$lido=0",
      "while($lido -lt $n){ $r=$fs.Read($buf,$lido,$n-$lido); if($r -le 0){break}; $lido+=$r }",
      "$fs.Close()",
      "if($lido -le 0){ exit 8 }",
      "if($lido -lt $n){ $envio=New-Object byte[] $lido; [Array]::Copy($buf,$envio,$lido) } else { $envio=$buf }",
      `$alvo='${pq(url)}'`,
      "$txt=$null",
      "try {",
      "  Add-Type -AssemblyName System.Net.Http -ErrorAction Stop",
      "  $hc=New-Object System.Net.Http.HttpClient",
      "  $hc.Timeout=[TimeSpan]::FromMinutes(30)",
      "  $cont=New-Object System.Net.Http.ByteArrayContent(,$envio)",
      "  $cont.Headers.ContentType=[System.Net.Http.Headers.MediaTypeHeaderValue]::Parse('application/octet-stream')",
      "  $res=$hc.PostAsync($alvo,$cont).Result",
      "  $txt=$res.Content.ReadAsStringAsync().Result",
      "  if(-not $res.IsSuccessStatusCode){ Write-Output $txt; exit 7 }",
      "} catch {",
      "  if($null -ne $txt){ Write-Output $txt; exit 7 }",
      "  $wc=New-Object System.Net.WebClient",
      "  $wc.Headers.Add('Content-Type','application/octet-stream')",
      "  $bytes=$wc.UploadData($alvo,'POST',$envio)",
      "  $txt=[Text.Encoding]::UTF8.GetString($bytes)",
      "}",
      "Write-Output $txt",
    ].join("\n");
    return psEncoded(ps);
  }
  /* GNU dd com skip_bytes/count_bytes: recorta exatamente o bloco, sem carregar o arquivo */
  return shCmd(
    `dd if=${sq(caminho)} bs=1M iflag=skip_bytes,count_bytes skip=${off} count=${n} 2>/dev/null | ` +
      `curl -sS --fail --max-time 1800 -X POST -H 'content-type: application/octet-stream' --data-binary @- ${sq(url)}`,
  );
}

/** envia o arquivo em BLOCOS; se cair, continua do byte onde parou */
async function enviarParaServidor(ctx: Ctx, caminho: string, nome: string, mime?: string): Promise<AnexoMeta> {
  const base = ctx.httpBase();
  if (!base) throw new HttpError(500, "maquina conectou sem Host de retorno — sem canal de envio");
  const { tamanho, mtime } = await infoRemota(ctx, caminho);
  if (tamanho === 0) throw new HttpError(422, "arquivo vazio — nada foi guardado");
  if (tamanho > MAX_ANEXO)
    throw new HttpError(422, `arquivo de ${tamanho} bytes passa do teto de ${Math.round(MAX_ANEXO / 1048576)} MB`);

  const id = idDoEnvio(ctx.alvo, ctx.host, caminho, tamanho, mtime);
  const chave = await chaveDoEnvio(ctx.alvo, ctx.host, id);
  const nomeFinal = nomeLimpoEnvio(nome);
  const tipo = String(mime ?? mimePorNome(nomeFinal)).slice(0, 120);

  let off = await statusDoEnvio(ctx, base, id, chave);
  const BLOCO = 32 * 1024 * 1024;
  let falhas = 0;
  while (off < tamanho) {
    const n = Math.min(BLOCO, tamanho - off);
    const url = `${base}/maquina/r?id=${id}&k=${encodeURIComponent(chave)}` +
      `&host=${encodeURIComponent(ctx.host)}&tenant=${encodeURIComponent(ctx.alvo)}` +
      `&offset=${off}&total=${tamanho}&nome=${encodeURIComponent(nomeFinal)}&mime=${encodeURIComponent(tipo)}`;
    const res = await exec(ctx, comandoDoBloco(ctx, url, caminho, off, n), 900, 4000);
    const txt = saida(ctx.so, res).trim();
    let novo = off;
    try {
      novo = Number((JSON.parse(txt) as { bytes?: number })?.bytes ?? 0) || off;
    } catch {
      novo = off;
    }
    if (res.exit === 0 && novo > off) {
      off = novo;
      falhas = 0;
      continue;
    }
    /* o bloco pode ter chegado PARCIAL (queda no meio): o servidor diz quanto tem */
    const parcial = await statusDoEnvio(ctx, base, id, chave);
    if (parcial > off) {
      off = parcial;
      falhas = 0;
      continue;
    }
    if (++falhas >= 3)
      throw new HttpError(
        502,
        `envio parou em ${off} de ${tamanho} bytes (${Math.round((off / tamanho) * 100)}%) — ` +
          `chame de novo que ele RETOMA daqui: ${stderrLimpo(res, 180) || txt.slice(0, 160)}`,
      );
  }

  return {
    id, nome: nomeFinal, mime: tipo, bytes: tamanho, host: ctx.host, completo: true,
  };
}

/** nome de exibição (só o nome, nunca caminho) */
function nomeLimpoEnvio(n: string): string {
  const base = String(n ?? "").replace(/\\/g, "/").split("/").pop() ?? "arquivo";
  return (base.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[<>:"|?*]/g, "_").trim() || "arquivo").slice(0, 180);
}

async function removerTemporario(ctx: Ctx, cmd: string) {
  // A limpeza usa o mesmo túnel e sua falha fica no log da etapa.
  await exec({ ...ctx, tool: `${ctx.tool}:limpeza` }, cmd, 20, 200).catch(() => undefined);
}

async function capturarTela(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const tela = args.tela === undefined ? 1 : Math.max(1, Math.min(4, Number(args.tela) || 1));
  const arquivoTemp = `nexos_tela_${randomBytes(12).toString("hex")}.jpg`;
  if (ctx.so === "windows") {
    const tmp = `Join-Path $env:TEMP '${arquivoTemp}'`;
    const pegar = tela === 1
      ? "$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds\n"
      : `$ss=[System.Windows.Forms.Screen]::AllScreens\nif (${tela} -gt $ss.Count) { throw 'so existem ' + $ss.Count + ' telas' }\n$b=$ss[${tela} - 1].Bounds\n`;
    const cmd = psEncoded(
      "$ErrorActionPreference='Stop'\n" +
        "Add-Type -AssemblyName System.Windows.Forms\n" +
        "Add-Type -AssemblyName System.Drawing\n" +
        pegar +
        "$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height\n" +
        "$g = [System.Drawing.Graphics]::FromImage($bmp)\n" +
        "$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)\n" +
        /* v3.90.0 — com a estação na tela de login o CopyFromScreen devolve um quadro TODO
           preto e a tool respondia "TELA CAPTURADA": parecia sucesso e não mostrava nada.
           Agora o bloqueio (LogonUI) e o brilho (amostra 40×24) são medidos ANTES de salvar;
           bloqueada ou preta, o script devolve SEM_IMAGEM e a resposta vira ok:false com o
           motivo — nunca um anexo preto vendido como captura. */
        "$bloq = 0; if (Get-Process LogonUI -ErrorAction SilentlyContinue) { $bloq = 1 }\n" +
        "$max = 0\n" +
        "$px = [Math]::Max(1, [int]($b.Width / 40)); $py = [Math]::Max(1, [int]($b.Height / 24))\n" +
        "for ($x = 0; $x -lt $b.Width; $x += $px) { for ($y = 0; $y -lt $b.Height; $y += $py) {\n" +
        "  $c = $bmp.GetPixel($x, $y); $v = [Math]::Max($c.R, [Math]::Max($c.G, $c.B)); if ($v -gt $max) { $max = $v } } }\n" +
        "$preto = 0; if ($max -le 8) { $preto = 1 }\n" +
        "Write-Output ('BLOQ=' + $bloq + ' PRETO=' + $preto + ' MAX=' + $max)\n" +
        "Write-Output ('GEO=' + [int]$b.X + ',' + [int]$b.Y + ',' + [int]$b.Width + ',' + [int]$b.Height + ' PT=' + $bmp.Width + 'x' + $bmp.Height)\n" +
        "if ($bloq -eq 1 -or $preto -eq 1) { $g.Dispose(); $bmp.Dispose(); Write-Output 'SEM_IMAGEM' } else {\n" +
        `  $p = ${tmp}\n` +
        "  $bmp.Save($p, [System.Drawing.Imaging.ImageFormat]::Jpeg)\n" +
        "  $g.Dispose(); $bmp.Dispose()\n" +
        "  Write-Output $p\n" +
        "}\n",
    );
    try {
      const res = await exec(ctx, cmd, esperaDe(args, 60), 2000);
      const linhas = saida(ctx.so, res).split("\n").map((l) => l.trim()).filter(Boolean);
      const caminho = linhas[linhas.length - 1] ?? "";
      if (res.exit !== 0 || !caminho) throw new HttpError(422, `nao consegui capturar a tela: ${stderrLimpo(res, 160)}`);
      const flag = linhas.find((l) => l.startsWith("BLOQ=")) ?? "";
      const bloqueada = /BLOQ=1/.test(flag);
      const preto = /PRETO=1/.test(flag);
      if (caminho === "SEM_IMAGEM" || bloqueada || preto) {
        const brilho = Number((flag.match(/MAX=(\d+)/) ?? [])[1] ?? -1);
        return {
          ok: false, host: ctx.host, tela,
          motivo: bloqueada ? "tela_bloqueada" : "quadro_preto",
          tela_bloqueada: bloqueada, quadro_preto: preto, brilho_max: brilho,
          resumo: bloqueada
            ? "TELA BLOQUEADA — a maquina esta na tela de login (LogonUI) e a captura sai toda preta. Sem imagem util: destrave a maquina e tente de novo."
            : `QUADRO PRETO — nenhum pixel aceso (brilho maximo ${brilho}/255): monitor desligado, app em tela preta ou sessao sem desktop. Sem imagem util.`,
          dica: "Sem destravar a maquina: janelas (listar) mostra as janelas abertas e seus titulos; rodar_comando/processos mostram o que esta rodando.",
        };
      }
      const nome = `tela-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;
      const meta = await enviarParaServidor(ctx, caminho, nome, "image/jpeg");
      /* v3.91: guarda a malha do print — é o que deixa `gui` clicar em coordenada de print
         (origem='print') sem adivinhar escala. Só conta print BEM-SUCEDIDO e recente. */
      const geo = /GEO=(-?\d+),(-?\d+),(\d+),(\d+)\s+PT=(\d+)x(\d+)/.exec(saida(ctx.so, res));
      if (geo) {
        ultimoPrint.set(ctx.maquina, {
          ts: Date.now(), x: Number(geo[1]), y: Number(geo[2]), w: Number(geo[3]), h: Number(geo[4]),
          pw: Number(geo[5]), ph: Number(geo[6]),
        });
      }
      return {
        ok: true, host: ctx.host, tela, anexo: meta,
        resumo: `TELA CAPTURADA (${Math.round(meta.bytes / 1024)} KB) — a imagem vai na conversa`,
        coordenadas: "para clicar em cima do print use gui com origem='print' e x,y na imagem mostrada",
      };
    } finally {
      await removerTemporario(ctx, psEncoded(`Remove-Item -LiteralPath (${tmp}) -Force -ErrorAction SilentlyContinue`));
    }
  }
  /* Linux: precisa de X/Wayland com sessão gráfica */
  const tmp = `/tmp/${arquivoTemp}`;
  const cmd = shCmd(
    `if command -v import >/dev/null 2>&1; then import -window root -quality 80 ${sq(tmp)}; ` +
      `elif command -v gnome-screenshot >/dev/null 2>&1; then gnome-screenshot -f ${sq(tmp)}; ` +
      `elif command -v scrot >/dev/null 2>&1; then scrot -o ${sq(tmp)}; ` +
      `else echo SEM_CAPTURA >&2; exit 3; fi; [ -s ${sq(tmp)} ] || exit 4; echo ok`,
  );
  try {
    const res = await exec(ctx, cmd, esperaDe(args, 60), 2000);
    if (res.exit !== 0) {
      throw new HttpError(422, `capturar tela falhou (exit=${res.exit}): precisa de sessao grafica (import/gnome-screenshot/scrot). ${stderrLimpo(res, 140)}`);
    }
    const meta = await enviarParaServidor(ctx, tmp, `tela-${Date.now()}.jpg`, "image/jpeg");
    return { ok: true, host: ctx.host, tela, anexo: meta, resumo: `TELA CAPTURADA (${Math.round(meta.bytes / 1024)} KB) — a imagem vai na conversa` };
  } finally {
    await removerTemporario(ctx, shCmd(`rm -f -- ${sq(tmp)}`));
  }
}

async function baixarArquivo(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const caminho = S(args.caminho);
  if (!caminho) throw new HttpError(422, "caminho obrigatorio");
  const bytes = await tamanhoRemoto(ctx, caminho);
  if (bytes > MAX_ANEXO) throw new HttpError(422, `arquivo de ${bytes} bytes passa do teto de ${MAX_ANEXO / 1048576} MB — use a LAN entre as maquinas`);
  const nome = S(args.nome) || caminho.replace(/\\/g, "/").split("/").pop() || "arquivo";
  const meta = await enviarParaServidor(ctx, caminho, nome, S(args.mime) || undefined);
  return {
    ok: true, host: ctx.host, caminho, nome: meta.nome, bytes: meta.bytes, mime: meta.mime,
    anexo: meta, resumo: `ARQUIVO ENVIADO: ${meta.nome} (${Math.round(meta.bytes / 1024)} KB)`,
  };
}

/** Baixa pelo canal assinado, retoma por anexo e publica o arquivo validado no destino. */
async function receberArquivoNoDestino(
  ctx: Ctx, anexoId: string, host: string, destino: string, conferir: boolean, timeout: number,
) {
  const ficha = await abrirAnexo(anexoId, ctx.u, ctx.tenantAnexo ?? ctx.alvo);
  const so = await soDaMaquina(ctx.alvo, host);
  const nome = ficha.nome.replace(/['"`$\\]/g, "_");
  const alvo = destino || (so === "windows" ? `%USERPROFILE%\\Downloads\\${nome}` : `~/Downloads/${nome}`);
  const base = httpBaseDaMaquina(ctx.alvo, host);
  if (!base) throw new HttpError(404, "máquina destino fora do ar (sem canal de transferência)");
  const hashServidor = conferir ? await sha256DeArquivo(ficha.caminho) : "";
  const chave = criarUploadDeArquivo(ficha.caminho, ficha.nome, ficha.bytes, host);
  const url = `${base}/maquina/u?k=${chave}&host=${encodeURIComponent(host)}`;
  const etapa = ".nexos-" + createHash("sha256")
    .update(JSON.stringify([ctx.alvo, host, alvo, anexoId, ficha.bytes])).digest("hex").slice(0, 32);
  let cmd: string;
  if (so === "windows") {
    const caminho = destino ? `'${pq(destino)}'` : `(Join-Path (Join-Path $env:USERPROFILE 'Downloads') '${pq(nome)}')`;
    cmd = psEncoded(
      "$ErrorActionPreference='Stop'\n" +
      `$destino = [IO.Path]::GetFullPath(${caminho})\n` +
      "$pai = Split-Path -Parent $destino\n[void][IO.Directory]::CreateDirectory($pai)\n" +
      "if ([IO.Directory]::Exists($destino)) { throw 'destino é uma pasta' }\n" +
      `$etapa = Join-Path $pai '${etapa}'\n[void][IO.Directory]::CreateDirectory($etapa)\n` +
      "if ((Get-Item -LiteralPath $etapa -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'pasta parcial inválida' }\n" +
      "$parcial = Join-Path $etapa 'dados.part'\n" +
      "$item = Get-Item -LiteralPath $parcial -Force -ErrorAction SilentlyContinue\n" +
      "if ($item -and ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))) { throw 'arquivo parcial inválido' }\n" +
      `$total = ${ficha.bytes}\n` +
      "if ($item -and $item.Length -gt $total) { Remove-Item -LiteralPath $parcial -Force; $item = $null }\n" +
      "for ($i = 0; $i -lt 3 -and (!$item -or $item.Length -lt $total); $i++) {\n" +
      `  curl.exe -sS --fail -C - -o $parcial '${pq(url)}'\n` +
      "  $item = Get-Item -LiteralPath $parcial -Force -ErrorAction SilentlyContinue\n}\n" +
      "if (!$item -or $item.Length -ne $total) { throw 'tamanho no destino difere do anexo; repita para retomar o parcial' }\n" +
      (conferir
        ? "$hash = (Get-FileHash -LiteralPath $parcial -Algorithm SHA256).Hash.ToLowerInvariant()\n" +
          `if ($hash -ne '${hashServidor}') { Remove-Item -LiteralPath $parcial -Force; throw 'sha256 no destino não confere' }\n`
        : "") +
      "if ([IO.File]::Exists($destino)) { [IO.File]::Replace($parcial, $destino, [NullString]::Value) }\n" +
      "else { [IO.File]::Move($parcial, $destino) }\n" +
      "Remove-Item -LiteralPath $etapa -ErrorAction SilentlyContinue\n" +
      "Write-Output $item.Length\n" + (conferir ? "Write-Output $hash\n" : ""),
    );
  } else {
    const caminho = destino ? sq(destino.startsWith("/") ? destino : `./${destino}`) : `"$HOME"/Downloads/${sq(nome)}`;
    const mover = so === "macos" ? "mv -fh" : "mv -fT";
    cmd = shCmd(
      `destino=${caminho}\npai=$(dirname -- "$destino") || exit 6\n` +
      'mkdir -p -- "$pai" || exit 6\n[ ! -d "$destino" ] || { echo "destino é uma pasta" >&2; exit 6; }\n' +
      `etapa="$pai/${etapa}"\nmkdir -m 700 -- "$etapa" 2>/dev/null ||\n` +
      '  [ -n "$(find "$etapa" -prune -type d -user "$(id -u)" -perm 700 -print)" ] ||\n' +
      '  { echo "pasta parcial inválida" >&2; exit 6; }\n' +
      'parcial="$etapa/dados.part"\n[ ! -L "$parcial" ] && { [ ! -e "$parcial" ] || [ -f "$parcial" ]; } ||\n' +
      '  { echo "arquivo parcial inválido" >&2; exit 6; }\n' +
      'medir() { bytes=$(wc -c < "$parcial") && bytes=$((bytes + 0)); }\n' +
      `total=${ficha.bytes}\nbytes=-1\n[ ! -f "$parcial" ] || medir || exit 6\n` +
      'if [ "$bytes" -gt "$total" ]; then rm -f -- "$parcial" || exit 6; bytes=-1; fi\n' +
      'i=0\nwhile [ "$bytes" -lt "$total" ] && [ "$i" -lt 3 ]; do\n' +
      `  curl -sS --fail -C - -o "$parcial" ${sq(url)}\n` +
      '  [ ! -f "$parcial" ] || medir || exit 6\n  i=$((i + 1))\ndone\n' +
      '[ "$bytes" -eq "$total" ] || { echo "tamanho no destino difere do anexo; repita para retomar o parcial" >&2; exit 7; }\n' +
      (conferir
        ? (so === "macos" ? 'hash=$(shasum -a 256 < "$parcial") || exit 8\n' : 'hash=$(sha256sum < "$parcial") || exit 8\n') +
          'hash=${hash%% *}\n' +
          `[ "$hash" = '${hashServidor}' ] || { rm -f -- "$parcial"; echo "sha256 no destino não confere" >&2; exit 8; }\n`
        : "") +
      `${mover} -- "$parcial" "$destino" || exit 6\nrmdir -- "$etapa" 2>/dev/null\n` +
      'printf "%s\\n" "$bytes"\n' + (conferir ? 'printf "%s\\n" "$hash"\n' : ""),
    );
  }

  const res = await rodar(ctx.u, ctx.alvo, host, cmd, timeout, `${ctx.origem}:${ctx.tool}`, 4000, false);
  if (res.exit !== 0)
    throw new HttpError(res.exit === -124 ? 504 : 502, `envio falhou no destino (exit=${res.exit}): ${stderrLimpo(res, 200) || "sem diagnóstico da máquina"}`);
  const linhas = String(res.stdout ?? "").trim().split(/\r?\n/).map((l) => l.trim());
  const bytes = /^\d+$/.test(linhas[0]) ? Number(linhas[0]) : NaN;
  if (bytes !== ficha.bytes)
    throw new HttpError(502, `tamanho no destino (${Number.isNaN(bytes) ? "ausente ou inválido" : bytes}) difere do anexo (${ficha.bytes})`);
  const sha256 = linhas[1]?.toLowerCase();
  if (conferir && sha256 !== hashServidor)
    throw new HttpError(502, sha256 ? "sha256 no destino não confere" : "sha256 no destino ausente");
  return { destino: alvo, bytes, sha256: conferir ? sha256 : undefined, conferido: conferir, nome: ficha.nome };
}

async function enviarParaMaquina(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const anexoId = S(args.anexo_id);
  if (!anexoId) throw new HttpError(422, "anexo_id é obrigatório");
  const conferir = args.conferir === undefined || Boolean(args.conferir);
  const { nome, ...r } = await receberArquivoNoDestino(ctx, anexoId, ctx.host, S(args.destino), conferir, 1800);
  return {
    ok: true, anexo_id: anexoId, host: ctx.host, ...r,
    resumo: `ENVIADO: ${nome} (${Math.round(r.bytes / 1024)} KB) -> ${ctx.host}:${r.destino}`,
  };
}

async function copiarArquivo(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const origem = S(args.origem);
  const hostDestino = S(args.host_destino);
  const destino = S(args.destino) || origem;
  if (!origem || !hostDestino) throw new HttpError(422, "origem e host_destino são obrigatórios");
  const meta = await enviarParaServidor(ctx, origem, origem.replace(/\\/g, "/").split("/").pop() || "arquivo");
  const { nome: _nome, ...r } = await receberArquivoNoDestino(ctx, meta.id, hostDestino, destino, args.conferir !== false, 180);
  return {
    ok: true, host: ctx.host, origem, destino_host: hostDestino, ...r,
    resumo: `COPIADO: ${origem} -> ${hostDestino}:${r.destino} (${Math.round(r.bytes / 1024)} KB)`,
  };
}

/** sha256 lido do disco em streaming (não carrega o arquivo na memória) */
async function sha256DeArquivo(caminho: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  const { createReadStream } = await import("node:fs");
  const h = createHash("sha256");
  await new Promise<void>((ok, falha) => {
    createReadStream(caminho).on("data", (c) => h.update(c)).on("end", () => ok()).on("error", falha);
  });
  return h.digest("hex");
}

/* ------------------------------------------------------------------ dispatch */

/* ------------------------------------------------ GUI: clicar e digitar (v3.91)
 * Portado do tunel aposentado com o comportamento provado em rua:
 *  - `gui_uia` age por ELEMENTO (UI Automation): lista os controles da janela com indice,
 *    nome, estado e padroes, e clica/escreve pelo indice ou por nome unico. Nao depende de
 *    foco nem de DPI e funciona com a tela bloqueada (UIA nao precisa de desktop visivel).
 *  - `gui` injeta entrada por COORDENADA (user32): clicar/duplo/digitar/teclas. Com
 *    `origem: "print"` a coordenada vem do ultimo `capturar_tela` bem-sucedido da maquina.
 * Preferir `gui_uia`; `gui` e para o que nao expoe UIA (jogo, tela 3D, app legado).
 */

/** geometria do ultimo print BEM-SUCEDIDO por conta e host: clicar em coordenada de print sem
 *  adivinhar escala/DPI. Vence em 15 min (print velho engana). */
const ultimoPrint = new Map<
  string,
  { ts: number; x: number; y: number; w: number; h: number; pw: number; ph: number }
>();

/** versao do script de UIA ja instalada em cada máquina (uma instalacao por processo/versao) */
const guiUiaInstalado = new Map<string, string>();

/** instala o script de UIA na maquina pelo canal /maquina/u e devolve a expressao PS do caminho */
async function instalarGuiUia(ctx: Ctx): Promise<string> {
  const alvo = "(Join-Path $env:TEMP 'nexos_gui_uia.ps1')";
  const hash = createHash("sha256").update(GUI_UIA_PS).digest("hex").slice(0, 12);
  if (guiUiaInstalado.get(ctx.maquina) === hash) return alvo;
  const base = ctx.httpBase();
  if (!base) throw new HttpError(500, "maquina conectou sem Host de retorno — sem canal para instalar o script de GUI");
  const arquivo = join(tmpdir(), `nexos_gui_uia_${hash}.ps1`);
  if (!existsSync(arquivo)) writeFileSync(arquivo, GUI_UIA_PS, "utf8");
  const chave = criarUploadDeArquivo(arquivo, `nexos_gui_uia_${hash}.ps1`, Buffer.byteLength(GUI_UIA_PS), ctx.host);
  const url = `${base}/maquina/u?k=${chave}&host=${encodeURIComponent(ctx.host)}`;
  const cmd = psEncoded(
    "$ErrorActionPreference='Stop'\n" +
      "$arq = Join-Path $env:TEMP 'nexos_gui_uia.ps1'\n" +
      `curl.exe -sS --fail --retry 2 -o $arq '${pq(url)}'\n` +
      "if ($LASTEXITCODE -ne 0) { throw 'download do script de GUI falhou (curl ' + $LASTEXITCODE + ')' }\n" +
      "$sha = (Get-FileHash $arq -Algorithm SHA256).Hash.ToLower()\n" +
      "Write-Output ('SHA256=' + $sha + ' BYTES=' + (Get-Item $arq).Length)\n",
  );
  const res = await exec(ctx, cmd, 90, 4000);
  if (res.exit !== 0) throw new HttpError(422, `nao consegui instalar o script de GUI: ${stderrLimpo(res, 200)}`);
  const baixado = saida(ctx.so, res);
  if (!/^[0-9a-f]{64}$/i.test((/SHA256=([0-9a-f]+)/i.exec(baixado)?.[1] ?? ""))) {
    throw new HttpError(502, `script de GUI nao chegou inteiro: ${baixado.slice(0, 120) || "sem resposta do Get-FileHash"}`);
  }
  guiUiaInstalado.set(ctx.maquina, hash);
  return alvo;
}

async function guiUia(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao).toLowerCase();
  if (!["listar", "clicar", "escrever"].includes(acao)) {
    throw new HttpError(422, "acao deve ser listar, clicar ou escrever");
  }
  const janela = S(args.janela);
  if (!janela) throw new HttpError(422, "janela obrigatoria (trecho do titulo — janelas com acao=listar mostra os titulos)");
  const texto = S(args.texto);
  if (acao === "escrever" && !texto) throw new HttpError(422, "escrever exige texto");
  if (ctx.so !== "windows") throw new HttpError(422, `gui_uia so roda em Windows (host ${ctx.host} e ${ctx.so})`);
  const bruto = args.indice;
  const idx = bruto === undefined || bruto === null || bruto === "" ? -1 : Math.trunc(Number(bruto));
  const nome = S(args.nome);
  if (acao !== "listar" && !(Number.isFinite(idx) && idx >= 0) && !nome) {
    throw new HttpError(422, "clicar/escrever exigem indice (o de listar) ou nome do elemento");
  }
  const arq = await instalarGuiUia(ctx);
  const b64a = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const espera = Math.max(0, Math.min(30, Number(args.espera ?? 0) || 0));
  const partes = [
    `& ${arq} -acao '${pq(acao)}'`,
    `-janela64 '${pq(b64a(janela))}'`,
    `-espera ${espera}`,
    `-idx ${Number.isFinite(idx) ? idx : -1}`,
  ];
  if (nome) partes.push(`-nome64 '${pq(b64a(nome))}'`);
  if (texto) partes.push(`-texto64 '${pq(b64a(texto))}'`);
  if (args.incluir_texto) partes.push("-tx 1");
  const qtd = Math.max(1, Math.min(120, Math.trunc(Number(args.limite ?? 40)) || 40));
  const pagina = Math.max(1, Math.trunc(Number(args.pagina ?? 1)) || 1);
  if (acao === "listar") partes.push(`-ini ${(pagina - 1) * qtd} -qtd ${qtd}`);
  const res = await exec(ctx, psEncoded("$ErrorActionPreference='Stop'\n" + partes.join(" ") + "\n"), esperaDe(args, 90), 60000);
  if (res.exit !== 0) throw new HttpError(422, stderrLimpo(res, 400) || `script de GUI falhou (exit=${res.exit})`);
  const txt = saida(ctx.so, res);
  if (acao !== "listar") return { ok: true, host: ctx.host, acao, resumo: txt };
  const linhas = txt.split("\n").map((l) => l.trim()).filter(Boolean);
  const cab = linhas[0] ?? "";
  const elementos = linhas.slice(1).flatMap((ln) => {
    const m = /^\[(\d+)\]\s*(.*)$/.exec(ln);
    if (!m) return [];
    const c = m[2].split("|");
    return [{
      indice: Number(m[1]), tipo: c[0] ?? "", nome: c[1] ?? "",
      ativo: (c[2] ?? "") === "True", padroes: c[3] ?? "", retangulo: c[4] ?? "",
    }];
  });
  /* v3.91.1: a listagem vem paginada — a saida da maquina era cortada em 2000 chars e uma
     janela grande (Chrome: 183 controles) voltava pela metade, com o ultimo item quebrado. */
  const total = Number(/elementos:\s*(\d+)/.exec(cab)?.[1] ?? elementos.length);
  const mais = total > elementos.length;
  return {
    ok: true, host: ctx.host, acao, janela: cab, elementos,
    total,
    resumo:
      `${cab} — ${elementos.length} de ${total} elemento(s)` +
      (mais ? `; ha mais: use pagina=${Math.floor((elementos[0]?.indice ?? 0) / Math.max(1, elementos.length)) + 2} (limite=${elementos.length}) para ver o resto` : "") +
      `; clique/escreva por indice ou por nome`,
  };
}

/** teclas aceitas por `gui` (mesma tabela do tunel) */
const VK: Record<string, number> = {
  ctrl: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, enter: 0x0d, tab: 0x09, esc: 0x1b,
  espaco: 0x20, dir: 0x27, esq: 0x25, cima: 0x26, baixo: 0x28, home: 0x24, fim: 0x23, end: 0x23,
  del: 0x2e, backspace: 0x08,
};
for (let i = 1; i <= 12; i++) VK[`f${i}`] = 0x6f + i;

async function gui(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao).toLowerCase();
  if (!["clicar", "duplo", "digitar", "teclas"].includes(acao)) {
    throw new HttpError(422, "acao deve ser clicar, duplo, digitar ou teclas");
  }
  if (ctx.so !== "windows") throw new HttpError(422, `gui so roda em Windows (host ${ctx.host} e ${ctx.so})`);
  const cab =
    "Add-Type -Namespace Win32 -Name GU -MemberDefinition '" +
    '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); ' +
    '[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y); ' +
    '[DllImport("user32.dll")] public static extern void mouse_event(int f, int dx, int dy, int d, IntPtr e); ' +
    '[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte sc, int f, IntPtr e);\'\n' +
    "[void][Win32.GU]::SetProcessDPIAware()\n";
  let corpo = "";
  if (acao === "clicar" || acao === "duplo") {
    let x = Number(args.x);
    let y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw new HttpError(422, "clicar/duplo exigem x e y (coordenadas REAIS da tela, ou origem='print')");
    }
    let marca = "";
    if (S(args.origem).toLowerCase() === "print") {
      const cap = ultimoPrint.get(ctx.maquina);
      if (!cap || Date.now() - cap.ts > 15 * 60_000) {
        throw new HttpError(422, "origem='print' exige um capturar_tela desta maquina nos ultimos 15 min (o print define a malha) — capture antes, ou passe coordenadas reais");
      }
      const px = x;
      const py = y;
      x = Math.round(cap.x + (px * cap.w) / cap.pw);
      y = Math.round(cap.y + (py * cap.h) / cap.ph);
      marca = ` (do print ${px},${py})`;
    }
    const botao = S(args.botao).toLowerCase() === "direito" ? "direito" : "esquerda";
    const [down, up] = botao === "esquerda" ? [2, 4] : [8, 16];
    const vezes = acao === "duplo" ? 2 : 1;
    corpo += `[void][Win32.GU]::SetCursorPos(${Math.trunc(x)}, ${Math.trunc(y)})\n`;
    for (let i = 0; i < vezes; i++) {
      corpo +=
        `[Win32.GU]::mouse_event(${down},0,0,0,[IntPtr]::Zero)\n` +
        `[Win32.GU]::mouse_event(${up},0,0,0,[IntPtr]::Zero)\n` +
        "Start-Sleep -Milliseconds 60\n";
    }
    corpo += `$out = '${acao.toUpperCase()} ${Math.trunc(x)},${Math.trunc(y)} botao ${botao}${pq(marca)}'\n`;
  } else if (acao === "digitar") {
    const texto = S(args.texto);
    if (!texto) throw new HttpError(422, "digitar exige texto");
    corpo +=
      `Set-Clipboard -Value '${pq(texto)}'\n` +
      "[Win32.GU]::keybd_event(17,0,0,[IntPtr]::Zero)\n" +
      "[Win32.GU]::keybd_event(86,0,0,[IntPtr]::Zero)\n" +
      "[Win32.GU]::keybd_event(86,0,2,[IntPtr]::Zero)\n" +
      "[Win32.GU]::keybd_event(17,0,2,[IntPtr]::Zero)\n" +
      `$out = 'DIGITADO ${texto.length} chars (colado via Ctrl+V)'\n`;
  } else {
    const combo = S(args.teclas).toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
    const vks = combo.map((p) => {
      if (VK[p] !== undefined) return VK[p];
      if (p.length === 1 && /[a-z0-9]/.test(p)) return p.toUpperCase().charCodeAt(0);
      throw new HttpError(422, `tecla desconhecida: ${p} (ctrl/alt/shift/win/enter/tab/esc/espaco/dir/esq/cima/baixo/home/fim/end/del/backspace/f1-f12/letra/numero)`);
    });
    if (!vks.length) throw new HttpError(422, "teclas vazio (ex.: 'ctrl+s')");
    for (const vk of vks) corpo += `[Win32.GU]::keybd_event(${vk},0,0,[IntPtr]::Zero)\n`;
    for (const vk of [...vks].reverse()) corpo += `[Win32.GU]::keybd_event(${vk},0,2,[IntPtr]::Zero)\n`;
    corpo += `$out = 'TECLAS ${pq(S(args.teclas))}'\n`;
  }
  const res = await exec(ctx, psOut(cab + corpo), esperaDe(args, 45), 2000);
  if (res.exit !== 0) throw new HttpError(422, stderrLimpo(res, 300) || `gui falhou (exit=${res.exit})`);
  return { ok: true, host: ctx.host, acao, resumo: saida(ctx.so, res) };
}

/* ------------------------------------------- 3.91.7: segundo plano ACOMPANHÁVEL
   Antes, background=true subia o processo solto e devolvia só o PID: a saída se perdia
   (o cliente não guarda stdout de processo destacado) e não havia como listar nem matar.
   Agora o servidor deixa na máquina uma pasta (nexos_bg) com o comando, o log, o erro e o
   pid; a tool processo_bg lê a saída por offset, lista e mata por id. O estado vive na
   máquina — continua válido depois de reiniciar o servidor. */
const bgJobs = new Map<string, { host: string; pid: number; cmd: string; em: number }>();
const BG_TETO_LOG = 400_000;

/* A ficha nova guarda a identidade do processo que registrou o job.
 * VIVO=2 significa que a ficha ou o sistema não permite confirmar a identidade. */
const BG_JOB_PS = String.raw`
function Ler-JobBg([string]$f, [switch]$fixar) {
  $job = [pscustomobject]@{ Pid = 0; Vivo = 0; Proc = $null }
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $job }
  $job.Vivo = 2
  $partes = (([string](Get-Content -LiteralPath $f -Raw)).Trim() -split '\s+')
  if ($partes[0] -notmatch '^[1-9][0-9]*$') { return $job }
  $numero = 0
  if (-not [int]::TryParse($partes[0], [ref]$numero)) { return $job }
  $job.Pid = $numero
  if ($partes.Count -ne 2 -or $partes[1] -notmatch '^[1-9][0-9]*$') { return $job }
  $proc = $null
  try {
    $proc = [Diagnostics.Process]::GetProcessById($job.Pid)
    if ($fixar) { [void]$proc.Handle }
    if ($proc.StartTime.ToUniversalTime().Ticks.ToString() -ne $partes[1] -or $proc.HasExited) { $job.Vivo = 0 }
    else {
      $job.Vivo = 1
      if ($fixar) { $job.Proc = $proc }
    }
  } catch [ArgumentException] { $job.Vivo = 0 } catch { }
  finally { if ($proc -and -not $job.Proc) { $proc.Dispose() } }
  return $job
}
`;

const BG_IDENTIDADE_SH = String.raw`
identidade_bg() {
  boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null) || return 1
  st=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  # O nome do processo pode conter espaços e parênteses. O sufixo começa no campo 3.
  set -f
  set -- ${"$"}{st##*) }
  [ "$#" -ge 20 ] || return 1
  printf '%s %s %s %s %s\n' "$boot" "${"$"}{20}" "$3" "$4" "$1"
}
`;

const BG_JOB_SH = BG_IDENTIDADE_SH + String.raw`
ler_job_bg() {
  p=0; v=0
  [ -f "$1" ] || return
  v=2
  IFS=' ' read -r p boot inicio grupo sessao extra < "$1"
  case "$p" in ''|*[!0-9]*) p=0; return;; esac
  [ -n "$boot" ] && [ -n "$inicio" ] && [ -n "$grupo" ] && [ -n "$sessao" ] && [ -z "$extra" ] || return
  atual=$(identidade_bg "$p") || {
    if [ -r /proc/sys/kernel/random/boot_id ] && [ ! -d "/proc/$p" ]; then v=0; fi
    return
  }
  set -- $atual
  if [ "$1" != "$boot" ] || [ "$2" != "$inicio" ] || [ "$5" = Z ] || [ "$5" = X ]; then v=0
  elif [ "$3" = "$grupo" ] && [ "$4" = "$sessao" ]; then v=1
  fi
}
`;

const BG_INICIAR_SH = BG_IDENTIDADE_SH + String.raw`
identidade=$(identidade_bg "$$")
if [ -n "$identidade" ]; then
  set -- "$@" ${"$"}{identidade% *}
fi
printf '%s\n' "$$ ${"$"}{3:-} ${"$"}{4:-} ${"$"}{5:-} ${"$"}{6:-}" > "$2.tmp" && mv -f "$2.tmp" "$2" || exit 8
exec /bin/sh "$1"
`;

/* Mantém um pidfd por alvo até o último sinal. O grupo só é elegível se foi
 * criado pelo job e o líder ainda corresponde à ficha ao coletar seus membros. */
const BG_MATAR_LINUX = String.raw`
import os
import select
import signal
import sys
import time

pid, boot, inicio, grupo, sessao = sys.argv[1:]
pid, inicio, grupo, sessao = map(int, (pid, inicio, grupo, sessao))

def identidade(numero):
    with open(f"/proc/{numero}/stat", "rb") as arquivo:
        campos = arquivo.read().rsplit(b") ", 1)[1].split()
    if campos[0] in (b"Z", b"X"):
        raise ProcessLookupError()
    return int(campos[19]), int(campos[2]), int(campos[3])

def sinalizar(fd, sinal):
    try:
        signal.pidfd_send_signal(fd, sinal)
    except ProcessLookupError:
        pass

def matar():
    if pid <= 1 or not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        return "SEM_IDENTIDADE"
    with open("/proc/sys/kernel/random/boot_id") as arquivo:
        if arquivo.read().strip() != boot:
            return f"MORTO {pid} 0"
    try:
        lider = os.pidfd_open(pid)
        if identidade(pid) != (inicio, grupo, sessao):
            return "SEM_IDENTIDADE"
    except (FileNotFoundError, ProcessLookupError):
        return f"MORTO {pid} 0"

    alvos = [lider]
    if pid == grupo == sessao:
        for entrada in os.listdir("/proc"):
            if not entrada.isdecimal() or int(entrada) <= 1 or int(entrada) == pid:
                continue
            numero = int(entrada)
            try:
                if identidade(numero)[1:] != (grupo, sessao):
                    continue
                fd = os.pidfd_open(numero)
                try:
                    if identidade(numero)[1:] == (grupo, sessao):
                        alvos.append(fd)
                        continue
                finally:
                    if alvos[-1] != fd:
                        os.close(fd)
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
        if identidade(pid) != (inicio, grupo, sessao):
            return "SEM_IDENTIDADE"

    for fd in alvos:
        sinalizar(fd, signal.SIGTERM)
    time.sleep(0.4)
    for fd in alvos:
        sinalizar(fd, signal.SIGKILL)
    espera = select.poll()
    espera.register(lider, select.POLLIN)
    return f"MORTO {pid} {0 if espera.poll(300) else 1}"

try:
    print(matar())
except (OSError, ValueError, IndexError):
    print("SEM_IDENTIDADE")
`;

async function processoBg(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao) || "listar";
  if (!["iniciar", "listar", "saida", "matar"].includes(acao))
    throw new HttpError(422, "acao deve ser iniciar, listar, saida ou matar");
  const id = S(args.id).trim();
  if ((acao === "saida" || acao === "matar") && !/^[A-Za-z0-9_-]{1,40}$/.test(id))
    throw new HttpError(422, "id obrigatório (o que acao=iniciar devolveu)");
  const win = ctx.so === "windows";

  if (acao === "iniciar") {
    const espera = esperaDe(args, 60);
    const cmdBruto = S(args.cmd);
    if (!cmdBruto) throw new HttpError(422, "cmd obrigatório");
    if (cmdBruto.length > 4000)
      throw new HttpError(422, `comando grande demais: ${cmdBruto.length} chars de texto (teto 4000)`);
    const cmd = await wrapComando(ctx.u, args, cmdBruto);
    const novo = randomBytes(4).toString("hex");
    const base = ctx.httpBase();
    if (!base) throw new HttpError(500, "máquina conectou sem Host de retorno — sem canal de upload");
    const chave = criarUpload(Buffer.from(cmd + "\n", "utf8"), ctx.host);
    const url = `${base}/maquina/u?k=${chave}&host=${encodeURIComponent(ctx.host)}`;
    let res;
    try {
      res = win
        ? await exec(ctx, psOut(
            "$ErrorActionPreference='Stop'\n" +
              "$d = Join-Path $env:TEMP 'nexos_bg'\n" +
              "New-Item -ItemType Directory -Force -Path $d | Out-Null\n" +
              `$id = '${novo}'\n` +
              "$sc = Join-Path $d ($id + '.cmd')\n" +
              `curl.exe -sS --fail --retry 2 -o $sc '${url}'\n` +
              "if ($LASTEXITCODE -ne 0) { Remove-Item $sc -Force -ErrorAction SilentlyContinue; throw 'download do comando falhou' }\n" +
              "$log = Join-Path $d ($id + '.log')\n$err = Join-Path $d ($id + '.err')\n" +
              /* 3.91.8: a redireção mora num wrapper .cmd, NÃO no Start-Process. Com
                 -RedirectStandardOutput o filho herda o cano de stdout do cliente e o túnel
                 só responde quando o comando acaba (medido na JPPC: ping -n 20 segurou a
                 chamada 22 s; ping -n 45, 46 s). Sem -Redirect*, Start-Process devolve em
                 ~0,7 s e o cmd do wrapper grava o log/err sozinho. */
              "$run = Join-Path $d ($id + '.run.cmd')\n" +
              "Set-Content -LiteralPath $run -Value ('@\"' + $sc + '\" > \"' + $log + '\" 2> \"' + $err + '\"') -Encoding ASCII\n" +
              "$p = Start-Process -FilePath 'cmd.exe' -ArgumentList '/d','/c',$run -WindowStyle Hidden -PassThru\n" +
              "$inicio = try { [void]$p.Handle; $p.StartTime.ToUniversalTime().Ticks } catch { '' }\n" +
              "Set-Content -LiteralPath (Join-Path $d ($id + '.pid')) -Value ($p.Id.ToString() + ' ' + $inicio) -Encoding ASCII\n" +
              "$out = 'INICIADO id=' + $id + ' pid=' + $p.Id + ' log=' + $log\n",
          ), espera)
        : await exec(ctx, shCmd(
            'd=/tmp/nexos_bg; umask 077; mkdir -p "$d" || exit 9\n' +
              `curl -sSf --retry 2 -o "$d/${novo}.sh" '${url}' || exit 7\n` +
              "if command -v setsid >/dev/null 2>&1; then\n" +
              `  setsid /bin/sh -c ${sq(BG_INICIAR_SH)} nexos-bg "$d/${novo}.sh" "$d/${novo}.pid" > "$d/${novo}.log" 2> "$d/${novo}.err" < /dev/null &\n` +
              "else\n" +
              `  nohup /bin/sh -c ${sq(BG_INICIAR_SH)} nexos-bg "$d/${novo}.sh" "$d/${novo}.pid" > "$d/${novo}.log" 2> "$d/${novo}.err" < /dev/null &\n` +
              "fi\n" +
              "tentativas=0\n" +
              `while [ ! -s "$d/${novo}.pid" ] && [ "$tentativas" -lt 100 ]; do sleep 0.02; tentativas=$((tentativas + 1)); done\n` +
              `IFS=' ' read -r p resto < "$d/${novo}.pid" || exit 8\n` +
              `echo "INICIADO id=${novo} pid=$p log=$d/${novo}.log"\n`,
          ), espera);
    } finally {
      uploads.delete(chave);
    }
    if (res.exit === -124)
      throw new HttpError(504, `processo_bg iniciar: prazo de máquina de ${espera}s esgotado. A inicialização pode ter ocorrido; confira com processo_bg acao=listar antes de repetir. ${stderrLimpo(res, 500)}`);
    const txt = saida(ctx.so, res);
    const m = /INICIADO id=(\S+) pid=(\d+)(?: log=(\S+))?/.exec(txt);
    if (res.exit !== 0 || !m)
      throw new HttpError(502, `não consegui iniciar em segundo plano: ${(stderrLimpo(res) || txt).slice(0, 240)}`);
    const pid = Number(m[2]);
    bgJobs.set(`${ctx.maquina}:${novo}`, { host: ctx.host, pid, cmd: cmdBruto.slice(0, 200), em: Date.now() });
    return {
      ok: true, host: ctx.host, id: novo, pid, log: m[3] ?? null, cmd: cmdBruto.slice(0, 200),
      resumo: `INICIADO em segundo plano id=${novo} pid=${pid} — leia com processo_bg acao=saida id=${novo}`,
    };
  }

  if (acao === "listar") {
    const cmd = win
      ? psEncoded(
          "$ErrorActionPreference='Continue'\n" + BG_JOB_PS +
            "$d = Join-Path $env:TEMP 'nexos_bg'\n" +
            "$lin = @()\n" +
            "if (Test-Path -LiteralPath $d) {\n" +
            "  foreach ($f in Get-ChildItem -LiteralPath $d -Filter '*.pid' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 40) {\n" +
            "    $id2 = $f.BaseName\n" +
            "    $job = Ler-JobBg $f.FullName\n" +
            "    $log = Join-Path $d ($id2 + '.log'); $err = Join-Path $d ($id2 + '.err'); $sc = Join-Path $d ($id2 + '.cmd')\n" +
            "    $lb = if (Test-Path -LiteralPath $log) { (Get-Item -LiteralPath $log).Length } else { 0 }\n" +
            "    $eb = if (Test-Path -LiteralPath $err) { (Get-Item -LiteralPath $err).Length } else { 0 }\n" +
            "    $cm = if (Test-Path -LiteralPath $sc) { ((Get-Content -LiteralPath $sc -TotalCount 1 -ErrorAction SilentlyContinue) -join ' ') } else { '' }\n" +
            "    $lin += 'ID=' + $id2 + ' PID=' + $job.Pid + ' VIVO=' + $job.Vivo + ' LOG=' + $lb + ' ERR=' + $eb + ' EM=' + $f.LastWriteTime.ToString('dd/MM/yyyy HH:mm:ss') + ' CMD=' + $cm\n" +
            "  }\n" +
            "}\n" +
            "if ($lin.Count) { Write-Output ($lin -join \"`n\") } else { Write-Output 'NENHUM' }\n",
        )
      : shCmd(
          BG_JOB_SH + 'd=/tmp/nexos_bg\n' +
            'if [ ! -d "$d" ]; then echo NENHUM; exit 0; fi\n' +
            "n=0\n" +
            'for f in "$d"/*.pid; do\n' +
            '  [ -f "$f" ] || continue\n' +
            '  id=$(basename "$f" .pid); ler_job_bg "$f"\n' +
            '  lb=$(wc -c < "$d/$id.log" 2>/dev/null | tr -dc 0-9); eb=$(wc -c < "$d/$id.err" 2>/dev/null | tr -dc 0-9)\n' +
            '  em=$(date -r "$f" "+%d/%m/%Y %H:%M:%S" 2>/dev/null)\n' +
            '  cm=$(head -n 1 "$d/$id.sh" 2>/dev/null | head -c 160)\n' +
            '  echo "ID=$id PID=${p:-0} VIVO=$v LOG=${lb:-0} ERR=${eb:-0} EM=$em CMD=$cm"\n' +
            '  n=$((n+1)); [ "$n" -ge 40 ] && break\n' +
            "done\n" +
            '[ "$n" = 0 ] && echo NENHUM\n' +
            "exit 0\n",
        );
    const res = await exec(ctx, cmd, esperaDe(args, 30), 200_000);
    if (res.exit === -124) throw new HttpError(504, `processo_bg listar: ${stderrLimpo(res, 500)}`);
    const txt = saida(ctx.so, res).trim();
    if (!txt || txt === "NENHUM") return { ok: true, host: ctx.host, total: 0, jobs: [] };
    const jobs = txt.split("\n").map((l) => {
      const m = /^ID=(\S+) PID=(\d*) VIVO=(\d) LOG=(\d+) ERR=(\d+) EM=(.*?) CMD=(.*)$/.exec(l.trim());
      if (!m) return null;
      return {
        id: m[1], pid: Number(m[2]) || 0, vivo: m[3] === "1",
        ...(m[3] === "2" ? { estado: "desconhecido" } : {}),
        log_bytes: Number(m[4]), erro_bytes: Number(m[5]), iniciado: m[6],
        cmd: m[7] || bgJobs.get(`${ctx.maquina}:${m[1]}`)?.cmd || "",
      };
    }).filter((j) => j !== null);
    return { ok: true, host: ctx.host, total: jobs.length, jobs };
  }

  if (acao === "saida") {
    const off = Math.max(0, Number(args.offset ?? 0) || 0);
    const lim = Math.max(1, Math.min(BG_TETO_LOG, Number(args.limite ?? 20000) || 20000));
    /* três seções na mesma ida: LOG (a partir do offset), ERR (últimos 4 KB) e PID/vivo */
    const cmd = win
      ? psEncoded(
          "$ErrorActionPreference='Continue'\n" + BG_JOB_PS +
            "function Ler-Pedaco([string]$p, [int]$o, [int]$m) {\n" +
            "  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return @(0,0,'') }\n" +
            /* 3.91.8: FileShare.ReadWrite — o cmd.exe do job segura o log aberto sem
               compartilhar leitura; OpenRead estourava "está sendo usado por outro
               processo" e a tool devolvia log VAZIO justo enquanto o processo rodava
               (medido na JPPC). Com ReadWrite o pedaço sai na hora (200 de 347 bytes). */
            "  $fs = [System.IO.File]::Open($p,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::ReadWrite); $t = $fs.Length\n" +
            "  if ($o -ge $t) { $fs.Close(); return @($t,0,'') }\n" +
            "  [void]$fs.Seek($o,[System.IO.SeekOrigin]::Begin)\n" +
            "  $buf = New-Object byte[] $m; $n = 0\n" +
            "  while ($n -lt $m) { $r = $fs.Read($buf,$n,$m-$n); if ($r -le 0) { break }; $n += $r }\n" +
            "  $fs.Close(); $rec = New-Object byte[] $n; [Array]::Copy($buf,$rec,$n)\n" +
            "  return @($t,$n,[Convert]::ToBase64String($rec))\n" +
            "}\n" +
            "$d = Join-Path $env:TEMP 'nexos_bg'\n" +
            `$id2 = '${id}'\n` +
            `$a = Ler-Pedaco (Join-Path $d ($id2 + '.log')) ${off} ${lim}\n` +
            "Write-Output ('LOG ' + $a[0] + ' ' + $a[1]); Write-Output $a[2]\n" +
            "$ep = Join-Path $d ($id2 + '.err')\n" +
            "$te = if (Test-Path -LiteralPath $ep) { (Get-Item -LiteralPath $ep).Length } else { 0 }\n" +
            "$oe = [Math]::Max(0, $te - 4000)\n" +
            "$b = Ler-Pedaco $ep $oe 4000\n" +
            "Write-Output ('ERR ' + $b[0] + ' ' + $b[1]); Write-Output $b[2]\n" +
            "$job = Ler-JobBg (Join-Path $d ($id2 + '.pid'))\n" +
            "Write-Output ('PID ' + $job.Pid + ' ' + $job.Vivo)\n",
        )
      : shCmd(
          BG_JOB_SH +
          'pedaco() { tag=$1; f=$2; o=$3; m=$4\n' +
            '  if [ ! -f "$f" ]; then echo "$tag 0 0"; echo ""; return; fi\n' +
            '  t=$(wc -c < "$f" | tr -dc 0-9); tmp=$(mktemp)\n' +
            '  tail -c +$((o+1)) "$f" | head -c "$m" > "$tmp"\n' +
            '  n=$(wc -c < "$tmp" | tr -dc 0-9)\n' +
            '  echo "$tag $t $n"; base64 -w 0 "$tmp"; echo ""; rm -f "$tmp"\n' +
            "}\n" +
            "d=/tmp/nexos_bg\n" +
            `pedaco LOG "$d/${id}.log" ${off} ${lim}\n` +
            `te=$(wc -c < "$d/${id}.err" 2>/dev/null | tr -dc 0-9); te=\${te:-0}\n` +
            'oe=0; [ "$te" -gt 4000 ] && oe=$((te-4000))\n' +
            `pedaco ERR "$d/${id}.err" "$oe" 4000\n` +
            `ler_job_bg "$d/${id}.pid"\n` +
            'echo "PID ${p:-0} $v"\n',
        );
    const res = await exec(ctx, cmd, esperaDe(args, 30), 2_000_000);
    if (res.exit === -124) throw new HttpError(504, `processo_bg saida: ${stderrLimpo(res, 500)}`);
    if (res.exit !== 0)
      throw new HttpError(502, `leitura do log falhou: ${(stderrLimpo(res) || saida(ctx.so, res)).slice(0, 200)}`);
    const secoes: Record<string, { tamanho: number; lidos: number; b64: string }> = {};
    let atual = "";
    for (const l of saida(ctx.so, res).split("\n")) {
      const m = /^(LOG|ERR|PID) (\d+) (\d+)$/.exec(l.trim());
      if (m) { atual = m[1]; secoes[atual] = { tamanho: Number(m[2]), lidos: Number(m[3]), b64: "" }; continue; }
      if (atual && atual !== "PID" && l.trim()) secoes[atual].b64 += l.trim();
    }
    const vazia = { tamanho: 0, lidos: 0, b64: "" };
    const log = secoes.LOG ?? vazia;
    const err = secoes.ERR ?? vazia;
    const pidInfo = secoes.PID ?? vazia;
    const dec = (s: { b64: string }) => Buffer.from(s.b64, "base64").toString("utf8");
    /* 3.91.9: processo VIVO nunca "acabou" — o log continua crescendo. Com fim=true e
       proximo_offset=null o leitor tinha de voltar ao offset 0 e reler tudo (medido na
       JPPC: 143 bytes lidos com fim=true, e 4 s depois o log já tinha 398). Morto e sem
       bytes novos, aí sim é o fim. */
    const vivo = pidInfo.lidos === 1;
    const fim = pidInfo.lidos === 0 && off + log.lidos >= log.tamanho;
    return {
      ok: true, host: ctx.host, id,
      pid: pidInfo.tamanho, vivo,
      ...(pidInfo.lidos === 2 ? { estado: "desconhecido" } : {}),
      log: { tamanho: log.tamanho, offset: off, lidos: log.lidos, fim, proximo_offset: fim ? null : off + log.lidos, texto: dec(log) },
      erro: { tamanho: err.tamanho, texto: dec(err) },
    };
  }

  /* matar */
  const cmd = win
    ? psEncoded(
        "$ErrorActionPreference='Continue'\n" + BG_JOB_PS +
          "$d = Join-Path $env:TEMP 'nexos_bg'\n" +
          `$f = Join-Path $d ('${id}.pid')\n` +
          "if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { Write-Output 'SEM_ID'; exit 0 }\n" +
          "$job = Ler-JobBg $f -fixar\n" +
          "if ($job.Vivo -eq 2) { Write-Output 'SEM_IDENTIDADE'; exit 0 }\n" +
          "if ($job.Vivo -eq 0) { Write-Output ('MORTO ' + $job.Pid + ' 0'); exit 0 }\n" +
          "try {\n" +
          "  taskkill /T /F /PID $job.Pid 2>&1 | Out-Null\n" +
          "  $vivo = if ($job.Proc.WaitForExit(700)) { 0 } else { 1 }\n" +
          "  Write-Output ('MORTO ' + $job.Pid + ' ' + $vivo)\n" +
          "} finally { $job.Proc.Dispose() }\n",
      )
    : shCmd(
        BG_JOB_SH + `d=/tmp/nexos_bg; f="$d/${id}.pid"\n` +
          '[ -f "$f" ] || { echo SEM_ID; exit 0; }\n' +
          'ler_job_bg "$f"\n' +
          'if [ "$v" = 2 ]; then echo SEM_IDENTIDADE; exit 0; fi\n' +
          'if [ "$v" = 0 ]; then echo "MORTO $p 0"; exit 0; fi\n' +
          'command -v python3 >/dev/null 2>&1 || { echo SEM_IDENTIDADE; exit 0; }\n' +
          "python3 - \"$p\" \"$boot\" \"$inicio\" \"$grupo\" \"$sessao\" <<'NEXOS_BG_PY'\n" +
          BG_MATAR_LINUX +
          'NEXOS_BG_PY\n',
      );
  const res = await exec(ctx, cmd, 30);
  const txt = saida(ctx.so, res).trim();
  if (txt === "SEM_IDENTIDADE")
    throw new HttpError(409, `processo_bg: estado desconhecido para '${id}'; identidade do processo ou do grupo não confirmada para encerramento`);
  if (txt === "SEM_ID")
    throw new HttpError(422, `processo_bg: id '${id}' não existe nesta máquina (acao=listar mostra os que existem)`);
  const m = /^MORTO (\d+) (\d)$/.exec(txt);
  if (!m) throw new HttpError(502, `matar falhou: ${(txt || stderrLimpo(res)).slice(0, 200)}`);
  bgJobs.delete(`${ctx.maquina}:${id}`);
  return {
    ok: true, host: ctx.host, id, pid: Number(m[1]), vivo: m[2] === "1",
    resumo: m[2] === "1" ? `pid ${m[1]} ainda vivo — pode ter filho destacado da árvore` : `ENCERRADO pid=${m[1]}`,
  };
}

/* --------------------------------------------------- 3.95: navegador NA MAQUINA (CDP) */

/** Versão da ponte enviada à máquina. Mude quando src/navegador_ponte.js mudar: o servidor
 *  reescreve o arquivo na primeira chamada de cada máquina após o deploy. */
const PONTE_VERSAO = "3";
const ponteDir = new Map<string, string>();
const ponteAtual = new Map<string, string>();

const ACOES_NAVEGADOR = [
  "abrir", "ir", "texto", "html", "avaliar", "clicar", "preencher",
  "esperar", "capturar", "abas", "fechar", "estado",
] as const;

/** Caminho da ponte na máquina. O TEMP do Windows só se descobre perguntando a ela (uma vez). */
async function caminhoDaPonte(ctx: Ctx): Promise<string> {
  let dir = ponteDir.get(ctx.maquina);
  if (!dir) {
    if (ctx.so === "windows") {
      const r = await exec(ctx, psEncoded("Write-Output $env:TEMP"), 30, 2000);
      const t = saida(ctx.so, r).trim().replace(/[\\/]+$/, "");
      if (!t) throw new HttpError(422, "navegador: nao consegui descobrir a pasta temporaria da maquina");
      dir = `${t}\\nexos-nav`;
    } else dir = "/tmp/nexos-nav";
    ponteDir.set(ctx.maquina, dir);
  }
  return ctx.so === "windows" ? `${dir}\\ponte.js` : `${dir}/ponte.js`;
}

/** Garante a ponte na máquina (escreve de novo quando a versão muda ou quando alguém apagou). */
async function garantirPonte(ctx: Ctx, forcar = false): Promise<string> {
  const caminho = await caminhoDaPonte(ctx);
  if (!forcar && ponteAtual.get(ctx.maquina) === PONTE_VERSAO) return caminho;
  const script = readFileSync(join(__dirname, "navegador_ponte.js"), "utf8");
  await escreverArquivo(ctx, { host: ctx.host, caminho, conteudo: script });
  ponteAtual.set(ctx.maquina, PONTE_VERSAO);
  return caminho;
}

/** Navegador de verdade NA MÁQUINA DO DONO: abre Edge/Chrome com porta de depuração, mantém
 *  a sessão viva e executa uma ação por chamada (ver src/navegador_ponte.js). A saída da ponte
 *  já é o objeto que volta ao modelo; `capturar` vira anexo da conversa. */
async function navegador(ctx: Ctx, args: Record<string, unknown>): Promise<unknown> {
  const acao = S(args.acao).trim().toLowerCase();
  if (!(ACOES_NAVEGADOR as readonly string[]).includes(acao))
    throw new HttpError(422, `navegador: acao invalida '${acao}' — use ${ACOES_NAVEGADOR.join(", ")}`);
  const params: Record<string, unknown> = {};
  for (const k of [
    "url", "seletor", "texto", "valor", "expressao", "largura", "altura", "escala", "celular",
    "visivel", "timeout_ms", "espera_ms", "porta", "navegador", "caminho", "pagina_toda", "enter",
  ]) {
    const v = args[k];
    if (v !== undefined && v !== null && v !== "") params[k] = v;
  }
  const teto = esperaDe(args, acao === "abrir" || acao === "ir" ? 90 : 60);
  params.prazo_ponte_ms = Math.floor(teto * 1000) - 250;
  let caminho = await garantirPonte(ctx);
  const temporario = acao === "capturar" && !params.caminho
    ? caminho.replace(/ponte\.js$/, `pagina-${randomBytes(12).toString("hex")}.png`) : "";
  if (temporario) params.caminho = temporario;
  const carga = b64(Buffer.from(JSON.stringify(params), "utf8"));
  const prazo = (detalhe: string) => new HttpError(
    504,
    `navegador (${acao}): prazo esgotado (máquina: ${teto}s). ${detalhe} O efeito da ação pode ter ocorrido; confira o estado da página antes de repetir. ${PRAZO_HERMES}`,
  );
  const rodar = async (caminho: string) => {
    const res = await (ctx.so === "windows"
      ? exec(ctx, psEncoded(`& node '${pq(caminho)}' '${acao}' '${carga}'`), teto, 20000)
      : exec(ctx, shCmd(`node ${sq(caminho)} ${sq(acao)} ${sq(carga)}`), teto, 20000));
    if (res.exit === -124) throw prazo(stderrLimpo(res, 500));
    return res;
  };

  try {
    let res = await rodar(caminho);
    /* script apagado na máquina (faxina, antivírus) ou node sumiu do PATH: reescreve e repete 1x */
    if (res.exit !== 0 && /MODULE_NOT_FOUND|Cannot find module|ENOENT/i.test(`${res.stderr}${res.stdout}`)) {
      caminho = await garantirPonte(ctx, true);
      res = await rodar(caminho);
    }
    const txt = saida(ctx.so, res).trim();
    const linha = txt.split("\n").filter((l) => l.startsWith("{")).pop() ?? "";
    let j: Record<string, unknown> | null = null;
    try {
      j = linha ? (JSON.parse(linha) as Record<string, unknown>) : null;
    } catch {
      j = null;
    }
    if (!j)
      throw new HttpError(
        502,
        `navegador (${acao}) nao respondeu em JSON: ${(txt || res.stderr || "sem saida").slice(0, 300)}`,
      );
    if (j.codigo === "prazo_cdp") throw prazo(String(j.erro ?? ""));
    j.host = ctx.host;
    j.acao = acao;
    if (j.ok === false) j.resumo = `navegador (${acao}): ${String(j.erro ?? j.motivo ?? "falhou")}`;
    if (acao === "capturar" && j.ok && typeof j.arquivo === "string") {
      const nome = `pagina-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
      const meta = await enviarParaServidor(ctx, temporario || j.arquivo, nome, "image/png");
      if (temporario) delete j.arquivo;
      j.anexo = meta;
      j.resumo =
        `PAGINA CAPTURADA (${String(j.bytes ?? "?")} bytes). Para OLHAR a imagem, ` +
        `chame analisar_imagem com anexo_id=${meta.id} e olhar=true.`;
    }
    return j;
  } finally {
    if (temporario) {
      const limpar = ctx.so === "windows"
        ? psEncoded(`Remove-Item -LiteralPath '${pq(temporario)}' -Force -ErrorAction SilentlyContinue`)
        : shCmd(`rm -f -- ${sq(temporario)}`);
      await removerTemporario(ctx, limpar);
    }
  }
}

export const NOMES_MAQUINA_TOOLS = [
  "listar_arquivos", "ler_arquivo", "escrever_arquivo", "buscar_arquivos", "grep_remoto",
  "editar_no_local", "estado_maquina", "processos", "janelas", "area_transferencia",
  "falar", "abrir", "servicos", "eventos", "rede", "esperar_arquivo", "power",
  "rodar_lote", "sessao", "git_remoto", "metricas",
  "capturar_tela", "baixar_arquivo", "copiar_arquivo", "enviar_para_maquina",
  "gui", "gui_uia", "processo_bg", "navegador",
] as const;

type Fn = (ctx: Ctx, args: Record<string, unknown>) => Promise<unknown>;
const TABELA: Record<string, Fn> = {
  listar_arquivos: listarArquivos, ler_arquivo: lerArquivo, escrever_arquivo: escreverArquivo,
  buscar_arquivos: buscarArquivos, grep_remoto: grepRemoto, editar_no_local: editarNoLocal,
  estado_maquina: estadoMaquina, processos: processos, janelas: janelas,
  area_transferencia: areaTransferencia, falar, abrir, servicos, eventos, rede,
  esperar_arquivo: esperarArquivo, power, rodar_lote: rodarLote, sessao, git_remoto: gitRemoto,
  metricas,
  capturar_tela: capturarTela, baixar_arquivo: baixarArquivo, copiar_arquivo: copiarArquivo,
  enviar_para_maquina: enviarParaMaquina, gui, gui_uia: guiUia, processo_bg: processoBg,
  navegador,
};

/** plataforma: ao vivo (hub) > gravada (DB) > windows (nunca chutar sh num PC) */
/**
 * v3.37 (T042) — o cliente anuncia `process.platform + " " + os.release()` = "win32 10.0.26200",
 * e todas as 20 ferramentas decidem o ramo com `ctx.so === "windows"`. Sem normalizar, TODO PC
 * caía no ramo Unix: `ifconfig` no Windows, `janelas` devolvia 422 e `listar_arquivos` voltava
 * vazio com ok:true. Normaliza em UM lugar; o valor cru de `maquinas.so` continua para exibição.
 */
export function plataforma(so: string): string {
  const s = String(so ?? "").trim().toLowerCase();
  if (!s) return "windows";
  if (s.startsWith("win")) return "windows";
  if (s.startsWith("linux")) return "linux";
  if (s.startsWith("darwin") || s.startsWith("mac") || s.includes("mac os")) return "macos";
  return s.split(" ")[0];
}

async function soDaMaquina(alvo: string, host: string): Promise<string> {
  const vivo = soConectado(alvo, host);
  if (vivo) return plataforma(vivo);
  const r = await q<{ so: string }>(`SELECT so FROM maquinas WHERE tenant = $1 AND host = $2`, [alvo, host]);
  return plataforma(r.rows[0]?.so || "windows");
}

export async function toolMaquina(
  u: Usuario,
  nome: string,
  args: Record<string, unknown>,
  origem: string,
  tenantAnexo?: string,
): Promise<unknown> {
  const fn = Object.hasOwn(TABELA, nome) ? TABELA[nome] : undefined;
  if (!fn) throw new HttpError(404, `tool de maquina desconhecida: ${nome}`);
  const host = S(args.host);
  const alvo = alvoMaquina(u); // v3.79: sempre a própria conta
  const t0 = Date.now();
  const registrar = (ok: boolean, resumo: string) =>
    registrarTool(alvo, host, nome, Date.now() - t0, ok, resumo, `${origem}:tool:${nome}`);
  try {
    if (!host) throw new HttpError(422, "host obrigatório (veja maquinas_online)");
    if (!controleDeMaquinaAtivo()) throw new HttpError(409, CONTROLE_MAQUINAS_DESLIGADO);
    const ctx: Ctx = {
      u, alvo, host, maquina: chaveDaMaquina(alvo, host), tenantAnexo, so: await soDaMaquina(alvo, host), origem, tool: nome,
      httpBase: () => httpBaseDaMaquina(alvo, host),
    };
    const r = await fn(ctx, args);
    const falhou = resultadoToolFalhou(r);
    await registrar(!falhou, falhou ? "ok=false" : "");
    return r;
  } catch (e) {
    await registrar(false, e instanceof HttpError ? `http=${e.status}` : "erro");
    throw e;
  }
}

/** rodar_comando com sessao/env (portado do túnel): cd + variáveis só nesta chamada */
export async function wrapComando(
  u: Usuario, args: Record<string, unknown>, cmdBruto: string,
): Promise<string> {
  /* T044: aqui o limite é o texto do usuário; o envelope (sessão/env/base64) é nosso. */
  if (cmdBruto.length > 4000)
    throw new HttpError(422, `comando grande demais: ${cmdBruto.length} chars de texto (teto 4000)`);
  const host = S(args.host);
  const sessNome = S(args.sessao).trim();
  /* 3.91.7: a sessão traz pasta + env; o env da chamada vence o da sessão. */
  const alvo = alvoMaquina(u);
  const s = sessNome ? sessaoDe(chaveDaMaquina(alvo, host), sessNome) : undefined;
  if (sessNome && !s) throw new HttpError(422, `sessao '${sessNome}' não existe — abra com a tool sessao`);
  const env = { ...(s?.env ?? {}), ...validaEnv(args.env) };
  let cmd = psAutoencode(cmdBruto);
  if (!s && Object.keys(env).length === 0) return cmd;
  const so = await soDaMaquina(alvo, host);
  if (s) {
    cmd = so === "windows" ? `cd /d ${s.pasta} && (${cmd})` : `cd ${sq(s.pasta)} && ${cmd}`;
  }
  if (Object.keys(env).length)
    cmd = so === "windows" ? psEncoded(envPsLinhas(env) + `cmd.exe /c '${pq(cmd)}'\n`) : envDentro(env) + cmd;
  return cmd;
}
