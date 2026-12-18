/**
 * Arquivos que a MÁQUINA manda para o servidor e que o dono vê na conversa
 * (print de tela, imagem, log, vídeo, backup — de KB a dezenas de GB).
 *
 * v3.45: o arquivo saiu do Postgres e foi para o DISCO, em pasta por usuário:
 *
 *   <MINIRAG_ARQUIVOS_DIR>/<tenant>/<id>/<nome>
 *
 * O banco guarda só a ficha (nome, mime, bytes). Isso é o que permite 10 GB:
 * `bytea` obrigaria o banco a carregar o arquivo inteiro em memória, inchar o
 * WAL e o backup. Aqui a gravação é em BLOCOS com `offset` — se a conexão cair,
 * a próxima chamada continua exatamente do byte onde parou.
 *
 * O `id` do envio é determinístico (tenant + host + caminho + tamanho + mtime):
 * repetir o envio do MESMO arquivo retoma o que já estava em disco em vez de
 * recomeçar. Nome de arquivo nunca vira caminho — o `id` é a pasta, o nome
 * original é coluna (nome com `..\` não escapa daqui).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CONFIG, tenantFor } from "./config";
import type { Usuario } from "./config";
import { q } from "./db";
import { HttpError } from "./errors";

export type AnexoMeta = {
  id: string;
  nome: string;
  mime: string;
  bytes: number;
  host?: string;
  completo?: boolean;
};

/** cada subida é UM arquivo; o teto é espaço em disco, com este guarda-chuva */
export const MAX_ANEXO = CONFIG.maxArquivoBytes;

/** nome seguro para header/disco: sem barra, sem controle, tamanho limitado */
export function nomeLimpo(n: string): string {
  const base =
    String(n ?? "")
      .replace(/\\/g, "/")
      .split("/")
      .pop() ?? "";
  const limpo = base.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[<>:"|?*]/g, "_").trim();
  return (limpo || "arquivo").slice(0, 180);
}

/** tenant vira nome de pasta: só o alfabeto seguro (o resto é "_") */
function pastaDe(tenant: string): string {
  const t = String(tenant ?? "").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
  return t || "_";
}

export function mimePorNome(nome: string): string {
  const ext = (nome.split(".").pop() ?? "").toLowerCase();
  const mapa: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
    pdf: "application/pdf", json: "application/json", csv: "text/csv",
    txt: "text/plain; charset=utf-8", log: "text/plain; charset=utf-8",
    md: "text/markdown; charset=utf-8", html: "text/html; charset=utf-8",
    zip: "application/zip", xml: "application/xml",
    mp4: "video/mp4", mkv: "video/x-matroska", mp3: "audio/mpeg", wav: "audio/wav",
    iso: "application/octet-stream", bin: "application/octet-stream",
    sql: "application/sql", gz: "application/gzip", tar: "application/x-tar",
    "7z": "application/x-7z-compressed", rar: "application/vnd.rar",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return mapa[ext] ?? "application/octet-stream";
}

let RAIZ = path.resolve(CONFIG.arquivosDir);
const SEGREDO_ARQ = path.join(RAIZ, ".segredo");

/** segredo do canal de upload — mora no VOLUME (sobrevive a restart/redeploy) */
let segredoCache: Buffer | null = null;
async function lerSegredo(): Promise<Buffer> {
  if (segredoCache) return segredoCache;
  try {
    segredoCache = await fsp.readFile(SEGREDO_ARQ);
  } catch {
    const novo = randomBytes(32);
    await fsp.mkdir(RAIZ, { recursive: true });
    await fsp.writeFile(SEGREDO_ARQ, novo, { mode: 0o600 });
    segredoCache = novo;
  }
  return segredoCache;
}

/* ATENÇÃO: `arquivos` NÃO é tabela nova — desde a v1 ela guarda o ORIGINAL dos
   documentos enviados (pk tenant+memoria+doc_id, com `conteudo` bytea). A ficha
   dos arquivos que a máquina manda mora em `anexos_maquina`, sem risco de
   colidir com a tabela que o RAG usa. */
const TABELA = "anexos_maquina";

export async function iniciarAnexos(): Promise<void> {
  /* a imagem roda como root (sem USER no Dockerfile), então a raiz de um volume
     nomeado novo já nasce gravável. Esta sonda é rede de segurança para o dia em
     que a imagem passar a rodar sem root: se a raiz não for gravável, os arquivos
     vão para <home>/dados/anexos em vez de o serviço subir quebrado. */
  const raiz = await raizGravavel();
  await fsp.mkdir(raiz, { recursive: true });
  /* a raiz do volume chega do Docker com dono root; a gravação é por tenant
     (`<raiz>/<tenant>/<id>`), então cada tenant precisa da pasta dele criada
     por quem tem permissão (aqui, no boot). Falha aqui não derruba o serviço:
     o erro real aparece na hora de gravar, com o caminho na mensagem. */
  for (const t of await tenantsExistentes()) {
    await fsp.mkdir(path.join(RAIZ, pastaDe(t)), { recursive: true }).catch(() => undefined);
  }
  await lerSegredo();
  await q(
    `CREATE TABLE IF NOT EXISTS ${TABELA} (
       id              VARCHAR(64) PRIMARY KEY,
       tenant          VARCHAR(64) NOT NULL,
       host            VARCHAR(128) NOT NULL DEFAULT '',
       nome            VARCHAR(255) NOT NULL,
       mime            VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
       bytes           BIGINT NOT NULL DEFAULT 0,
       bytes_esperados BIGINT NOT NULL DEFAULT 0,
       completo        BOOLEAN NOT NULL DEFAULT FALSE,
       criado_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
       atualizado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
  );
  await q(`CREATE INDEX IF NOT EXISTS anexos_maquina_tenant ON ${TABELA} (tenant, criado_em DESC)`);
  await q(`ALTER TABLE ${TABELA} ADD COLUMN IF NOT EXISTS bytes_esperados BIGINT NOT NULL DEFAULT 0`);
  /* tabela criada por uma versão anterior (a 3.45 em teste) não tem `completo` */
  await q(`ALTER TABLE ${TABELA} ADD COLUMN IF NOT EXISTS completo BOOLEAN NOT NULL DEFAULT FALSE`);
  await q(`ALTER TABLE ${TABELA} ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()`);
  /* v3.85: as colunas do EXPLORADOR (pasta, lixeira, estrela) são criadas AQUI também, antes
     da faxina abaixo, porque a regra de retenção já consulta `excluido_em`. O boot chamava
     `iniciarAnexos()` antes de `iniciarArquivos()` e a primeira rodada morreria em column does
     not exist. Idempotente dos dois lados — quem chegar primeiro cria. */
  await q(`ALTER TABLE ${TABELA} ADD COLUMN IF NOT EXISTS pasta_id BIGINT`);
  await q(`ALTER TABLE ${TABELA} ADD COLUMN IF NOT EXISTS excluido_em TIMESTAMPTZ`);
  await q(`ALTER TABLE ${TABELA} ADD COLUMN IF NOT EXISTS favorita BOOLEAN NOT NULL DEFAULT FALSE`);

  /* anexos antigos (bytea) migram uma vez para o disco — a tabela velha fica como
     registro até o expurgo, mas ninguém mais escreve nela */
  const velhos = await q<{ id: string; tenant: string; host: string; nome: string; mime: string; dados: Buffer }>(
    `SELECT id, tenant, host, nome, mime, dados FROM anexos ORDER BY criado_em`,
  ).catch(() => null);
  for (const a of velhos?.rows ?? []) {
    const existe = await q(`SELECT 1 FROM ${TABELA} WHERE id = $1`, [a.id]);
    if (existe.rowCount) continue;
    await gravarBlocoCompleto(a.dados, { id: a.id, tenant: a.tenant, host: a.host, nome: a.nome, mime: a.mime });
  }
  if ((velhos?.rows.length ?? 0) > 0) await q(`DELETE FROM anexos`).catch(() => undefined);

  /* faxina: arquivo completo some depois dos dias configurados; pedaço órfão em 7 dias.
     v3.85: o relógio é o último contato (`GREATEST(criado_em, atualizado_em)`) para o
     arquivo que a pessoa RESTAURou da lixeira não morrer no minuto seguinte; e item NA
     LIXEIRA não obedece a esta regra — quem manda nele é `expurgarLixeira` (30 dias). */
  await q(
    `DELETE FROM ${TABELA}
      WHERE completo AND excluido_em IS NULL
        AND GREATEST(criado_em, atualizado_em) < now() - ($1 || ' days')::interval`,
    [String(CONFIG.arquivosDias)],
  );
  await q(`DELETE FROM ${TABELA} WHERE NOT completo AND atualizado_em < now() - interval '7 days'`);
}

/**
 * v3.99 (dono, 07/12) — LIXO DE DISCO: pasta de anexo que ficou SEM ficha.
 *
 * A retenção acima sempre apagou a ficha vencida (`DELETE FROM anexos_maquina`) e nunca o
 * byte: o registro morria em `arquivosDias` e a pasta continuava no volume para sempre. Na
 * produção de 07/12 eram 167 pastas no disco contra 81 fichas — 86 órfãs, ~15 MB, e o mesmo
 * buraco existia para conta apagada antes da correção da v3.85.
 *
 * Por que é lixo de verdade: **nada neste sistema lista o disco**. Todo acesso a anexo
 * (`abrirAnexo`, `estadoDoEnvio`, `copiarAnexo`, `trocarNomeArquivo`, download) parte da
 * ficha e usa o caminho que ela monta — sem linha na tabela, aquele byte é ilegível por
 * definição: não aparece na tela Arquivos, não baixa, não é citado em conversa. Só ocupa disco.
 *
 * Guarda da idade: a pasta tem que estar parada há mais que a janela de retenção (+1 dia).
 * Envio em andamento é seguro porque a ficha nasce ANTES do primeiro bloco (`abrirEnvio`
 * insere a linha, `gravarBloco` cria a pasta) — pasta sem ficha nunca é upload vivo.
 */
export async function varrerLixoDeDisco(
  alvo: string | null,
  dias = CONFIG.arquivosDias + 1,
): Promise<{ pastas: number; bytes: number }> {
  const saida = { pastas: 0, bytes: 0 };
  const limite = Date.now() - Math.max(1, dias) * 86_400_000;
  let tenants: string[];
  try {
    tenants = alvo
      ? [pastaDe(alvo)]
      : (await fsp.readdir(RAIZ, { withFileTypes: true }))
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
  } catch {
    return saida; // volume não montado / raiz ausente: nada a varrer
  }
  for (const t of tenants) {
    const dirTenant = path.join(RAIZ, t);
    let ids: string[];
    try {
      ids = (await fsp.readdir(dirTenant, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && /^[A-Za-z0-9_.-]{1,64}$/.test(e.name))
        .map((e) => e.name);
    } catch {
      continue; // conta sem pasta (ou sem permissão): pula, não aborta a faxina
    }
    if (!ids.length) continue;
    const r = await q<{ id: string }>(`SELECT id FROM ${TABELA} WHERE id = ANY($1::text[])`, [ids]).catch(() => null);
    if (!r) continue; // banco indisponível: SEM fichas lidas, apagar seria às cegas
    const fichas = new Set(r.rows.map((x) => String(x.id)));
    for (const id of ids) {
      if (fichas.has(id)) continue;
      const dir = path.join(dirTenant, id);
      let idade = await fsp.stat(dir).then((s) => s.mtimeMs).catch(() => Number.POSITIVE_INFINITY);
      let bytes = 0;
      for (const nome of await fsp.readdir(dir).catch(() => [] as string[])) {
        const s = await fsp.stat(path.join(dir, nome)).catch(() => null);
        if (!s) continue;
        bytes += s.size;
        if (s.mtimeMs > idade) idade = s.mtimeMs;
      }
      if (idade > limite) continue;
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      saida.pastas += 1;
      saida.bytes += bytes;
    }
  }
  return saida;
}

async function raizGravavel(): Promise<string> {
  const tentar = async (dir: string): Promise<boolean> => {
    try {
      await fsp.mkdir(dir, { recursive: true });
      const sonda = path.join(dir, `.sonda-${process.pid}`);
      await fsp.writeFile(sonda, "ok");
      await fsp.rm(sonda, { force: true });
      return true;
    } catch {
      return false;
    }
  };
  if (await tentar(RAIZ)) return RAIZ;
  const alt = path.join(process.env.HOME || "/tmp", "dados", "anexos");
  if (await tentar(alt)) {
    console.warn(`[nexos] ${RAIZ} nao e gravavel — usando ${alt} (volume nao montado com dono certo?)`);
    return alt;
  }
  throw new Error(`nenhuma pasta gravavel para os arquivos (${RAIZ} e ${alt} falharam)`);
}

/** tenants com arquivo — e os que já existem como usuário (o boot não conhece todos) */
async function tenantsExistentes(): Promise<string[]> {
  const r = await q<{ tenant: string }>(`SELECT DISTINCT tenant FROM ${TABELA}`).catch(() => null);
  const u = await q<{ tenant: string }>(`SELECT DISTINCT tenant FROM usuarios`).catch(() => null);
  const nomes = new Set<string>([...(r?.rows ?? []), ...(u?.rows ?? [])].map((x) => String(x.tenant)));
  return [...nomes];
}

/** id determinístico do envio: o mesmo arquivo, reenviado, retoma o que já foi */
export function idDoEnvio(tenant: string, host: string, caminho: string, tamanho: number, mtime: number): string {
  return createHash("sha256")
    .update(`${tenant}\u0000${host}\u0000${caminho}\u0000${tamanho}\u0000${mtime}`)
    .digest("hex")
    .slice(0, 32);
}

/** chave do canal (stateless, sobrevive a restart): "<exp>.<hmac>" */
export async function chaveDoEnvio(tenant: string, host: string, id: string, horas = 24): Promise<string> {
  const exp = Date.now() + horas * 3600_000;
  const s = await lerSegredo();
  const mac = createHmac("sha256", s).update(`${tenant}|${host}|${id}|${exp}`).digest("base64url");
  return `${exp}.${mac}`;
}

/** valida a chave e devolve o id (401 curto, sem dica para adivinhar) */
export async function conferirChave(tenant: string, host: string, id: string, k: string): Promise<void> {
  const [expTxt, mac] = String(k ?? "").split(".");
  const exp = Number(expTxt);
  if (!mac || !Number.isFinite(exp) || exp < Date.now())
    throw new HttpError(401, "chave do envio expirada — a maquina pede outra");
  const s = await lerSegredo();
  const esperado = createHmac("sha256", s).update(`${tenant}|${host}|${id}|${exp}`).digest("base64url");
  const a = Buffer.from(mac);
  const b = Buffer.from(esperado);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new HttpError(401, "chave do envio nao confere com este arquivo");
}

function caminhoDoArquivo(tenant: string, id: string, nome: string): string {
  return path.join(RAIZ, pastaDe(tenant), id, nome);
}

type Envio = {
  id: string;
  tenant: string;
  host: string;
  nome: string;
  mime?: string;
  bytesEsperados: number;
};

/** Registra o dono no mesmo comando que aceita a criação ou a retomada do ID. */
async function abrirEnvio(envio: Envio) {
  const { id, tenant, host, bytesEsperados } = envio;
  const nome = nomeLimpo(envio.nome);
  const mime = String(envio.mime ?? mimePorNome(nome)).slice(0, 120);
  const r = await q<{ nome: string; bytes: string; bytes_esperados: string; completo: boolean }>(
    `INSERT INTO ${TABELA} (id, tenant, host, nome, mime, bytes_esperados)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (id) DO UPDATE SET atualizado_em = now(),
       bytes_esperados = CASE
         WHEN NOT ${TABELA}.completo AND ${TABELA}.bytes_esperados = 0 AND ${TABELA}.bytes <= $6 THEN $6
         ELSE ${TABELA}.bytes_esperados
       END
     WHERE ${TABELA}.tenant = EXCLUDED.tenant AND ${TABELA}.host = EXCLUDED.host
     RETURNING nome, bytes, bytes_esperados, completo`,
    [id, tenant, host, nome, mime, bytesEsperados],
  );
  const a = r.rows[0];
  if (!a) throw new HttpError(403, "este envio pertence a outro dono");
  if (Number(a.bytes_esperados) !== bytesEsperados)
    throw new HttpError(409, "o tamanho declarado mudou desde o início do envio");
  return a;
}

/* Um processo atende o volume local de anexos. Recusar blocos concorrentes evita
   manter um corpo pendurado e deixa livres as conexões do Postgres durante o stream. */
const enviosEmUso = new Set<string>();

/** Valida o offset e grava o bloco enquanto detém a exclusividade do ID. */
export async function gravarBloco(
  envio: Envio,
  offset: number,
  corpo: Readable,
): Promise<{ bytes: number; completo: boolean }> {
  const { id, tenant, host, bytesEsperados: esperado } = envio;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(esperado) || esperado < 0)
    throw new HttpError(422, "offset e total devem ser inteiros não negativos");
  if (esperado > MAX_ANEXO)
    throw new HttpError(422, `arquivo maior que o teto de ${Math.round(MAX_ANEXO / 1048576)} MB`);
  if (enviosEmUso.has(id)) throw new HttpError(409, "já existe uma operação em andamento para este envio");
  enviosEmUso.add(id);
  try {
    const a = await abrirEnvio(envio);
    if (a.completo) throw new HttpError(409, "este envio já está completo");
    const atual = Number(a.bytes);
    if (offset !== atual || offset > esperado)
      throw new HttpError(409, `offset fora de ordem: o servidor tem ${atual} bytes, veio ${offset}`);

    const destino = caminhoDoArquivo(tenant, id, a.nome);
    await fsp.mkdir(path.dirname(destino), { recursive: true });
    if (offset > 0) {
      // Descarta bytes que ficaram no disco se o processo caiu antes de confirmar o bloco.
      const tamanho = (await fsp.stat(destino)).size;
      if (tamanho < offset) throw new HttpError(409, "o arquivo parcial no disco perdeu bytes");
      if (tamanho > offset) await fsp.truncate(destino, offset);
    }
    const atualizar = async (bytes: number, completo: boolean) => {
      const r = await q(
        `UPDATE ${TABELA} SET bytes = $4, completo = $5, atualizado_em = now()
          WHERE id = $1 AND tenant = $2 AND host = $3`,
        [id, tenant, host, bytes, completo],
      );
      if (!r.rowCount) throw new HttpError(409, "a ficha do envio mudou durante a gravação");
    };
    async function* limitarCorpo() {
      let recebidos = 0;
      for await (const bloco of corpo.iterator({ destroyOnReturn: false })) {
        recebidos += bloco.length;
        if (offset + recebidos > esperado) throw new HttpError(413, "bloco excede o tamanho declarado do arquivo");
        yield bloco;
      }
    }
    const fluxo = fs.createWriteStream(destino, offset === 0 ? { flags: "w" } : { flags: "r+", start: offset });
    try {
      await pipeline(limitarCorpo, fluxo);
    } catch (e) {
      corpo.resume();
      const parcial = offset + fluxo.bytesWritten;
      if (e instanceof HttpError && e.status === 413) {
        if (parcial > offset) await fsp.truncate(destino, offset);
        throw e;
      }
      /* Se o último bloco foi interrompido, reserva ao menos o último byte para uma
         nova tentativa: apenas um corpo concluído pode confirmar o arquivo inteiro. */
      const retomar = Math.max(offset, Math.min(parcial, esperado - 1));
      if (retomar < parcial) await fsp.truncate(destino, retomar);
      await atualizar(retomar, false);
      throw new HttpError(502, `bloco interrompido em ${retomar} bytes (continue daqui): ${String((e as Error)?.message ?? e)}`);
    }

    const bytes = offset + fluxo.bytesWritten;
    const completo = bytes === esperado;
    await atualizar(bytes, completo);
    return { bytes, completo };
  } finally {
    enviosEmUso.delete(id);
  }
}

/** grava de uma vez (usado pela migração e pelos anexos pequenos de antes) */
export async function gravarBlocoCompleto(
  dados: Buffer,
  opts: { id?: string; tenant: string; host?: string; nome: string; mime?: string },
): Promise<AnexoMeta> {
  const id = opts.id ?? randomBytes(12).toString("hex");
  const nome = nomeLimpo(opts.nome);
  const mime = String(opts.mime ?? mimePorNome(nome)).slice(0, 120);
  const r = await gravarBloco({
    id, tenant: opts.tenant, host: opts.host ?? "", nome, mime, bytesEsperados: dados.length,
  }, 0, Readable.from([dados]));
  return { id, nome, mime, bytes: r.bytes, host: opts.host || undefined, completo: r.completo };
}

/** A retomada usa os bytes já confirmados, inclusive durante a recepção de outro bloco. */
export async function estadoDoEnvio(id: string, tenant: string, host: string): Promise<{ bytes: number; completo: boolean; nome: string }> {
  const r = await q<{ nome: string; bytes: string; completo: boolean }>(
    `SELECT nome, bytes, completo FROM ${TABELA} WHERE id = $1 AND tenant = $2 AND host = $3`,
    [id, tenant, host],
  );
  const a = r.rows[0];
  return { bytes: Number(a?.bytes ?? 0), completo: Boolean(a?.completo), nome: a?.nome ?? "" };
}

/** com sessão: o tenant vem do usuário */
export async function criarAnexo(
  u: Usuario,
  dados: Buffer,
  opts: { nome: string; mime?: string; host?: string; tenant?: string } = { nome: "arquivo" },
): Promise<AnexoMeta> {
  return gravarBlocoCompleto(dados, {
    tenant: tenantFor(u, opts.tenant),
    nome: opts.nome,
    mime: opts.mime,
    host: opts.host,
  });
}

/** ficha do anexo com o caminho no disco — só o dono (operador vê todos) */
export async function abrirAnexo(
  id: string,
  u: Usuario,
  tenantSelecionado?: string,
): Promise<{ nome: string; mime: string; bytes: number; caminho: string }> {
  const r = await q<{ nome: string; mime: string; tenant: string; bytes: string }>(
    `SELECT nome, mime, tenant, bytes FROM ${TABELA} WHERE id = $1 AND completo AND ($2::text IS NULL OR tenant = $2)`,
    [String(id ?? "").slice(0, 64), u.operador ? tenantSelecionado ?? null : u.tenant],
  );
  const a = r.rows[0];
  if (!a) throw new HttpError(404, "anexo não encontrado (ou expirou — a faxina guarda os dias configurados)");
  const caminho = caminhoDoArquivo(a.tenant, String(id), a.nome);
  const disco = await fsp.stat(caminho).catch(() => null);
  const bytes = Number(a.bytes);
  if (!disco?.isFile() || disco.size !== bytes) throw new HttpError(404, "o arquivo completo do anexo não está mais no disco");
  return { nome: a.nome, mime: a.mime, bytes, caminho };
}

/** leitura inteira (só para usos pequenos: cópia de até 16 MB, testes) */
export async function lerAnexo(id: string, u: Usuario): Promise<{ nome: string; mime: string; dados: Buffer }> {
  const a = await abrirAnexo(id, u);
  if (a.bytes > 64 * 1024 * 1024)
    throw new HttpError(422, "arquivo grande demais para leitura inteira — use o download por stream");
  return { nome: a.nome, mime: a.mime, dados: await fsp.readFile(a.caminho) };
}

/** v3.85 — RENAME do arquivo na tela Arquivos.
 *
 * O nome é parte do caminho no disco (`<raiz>/<tenant>/<id>/<nome>`), então renomear tem que
 * mexer no disco E na ficha. Ordem importa: renomeia o disco, grava a ficha, e se a ficha
 * falhar VOLTA o disco para o nome antigo — ficha apontando para caminho que não existe é
 * o anexo morto sem ninguém saber. */
export async function trocarNomeArquivo(id: string, tenant: string, novoNome: string): Promise<string> {
  const limpo = nomeLimpo(novoNome).slice(0, 255);
  const r = await q<{ nome: string; completo: boolean }>(`SELECT nome, completo FROM ${TABELA} WHERE id = $1 AND tenant = $2`, [id, tenant]);
  const a = r.rows[0];
  if (!a) throw new HttpError(404, "anexo não encontrado");
  if (!a.completo) throw new HttpError(409, "o arquivo ainda está incompleto no servidor — espere o envio terminar");
  const antigo = a.nome;
  if (antigo === limpo) return limpo;
  const pasta = path.dirname(caminhoDoArquivo(tenant, id, antigo));
  const de = path.join(pasta, antigo);
  const para = path.join(pasta, limpo);
  if (!fs.existsSync(de)) throw new HttpError(404, "o arquivo não está mais no disco");
  if (fs.existsSync(para)) throw new HttpError(409, `já existe um arquivo chamado "${limpo}" aqui`);
  await fsp.rename(de, para);
  try {
    await q(`UPDATE ${TABELA} SET nome = $1, atualizado_em = now() WHERE id = $2 AND tenant = $3`, [limpo, id, tenant]);
  } catch (e) {
    await fsp.rename(para, de).catch(() => undefined);
    throw e;
  }
  return limpo;
}

/** v3.85 — COPIAR do explorador (o "Copiar" do menu de contexto).
 *
 * Cria uma ficha NOVA com bytes novos (id novo, mesmo conteúdo) por `copyFile` — sem ler o
 * arquivo inteiro em memória, porque aqui mora vídeo de 10 GB. O nome da cópia ganha " - cópia"
 * quando o destino já tem aquele nome, senão a cópia sumiria por cima do original. */
export async function copiarAnexo(
  id: string,
  u: Usuario,
  opts: { nome?: string; host?: string } = {},
): Promise<{ id: string; nome: string; bytes: number }> {
  const r = await q<{ tenant: string; nome: string; mime: string; bytes: string; host: string; completo: boolean }>(
    `SELECT tenant, nome, mime, bytes, host, completo FROM ${TABELA} WHERE id = $1`,
    [id],
  );
  const a = r.rows[0];
  if (!a) throw new HttpError(404, "arquivo não encontrado");
  /* v3.85: sem porta do operador — a cópia nasce na conta de quem pede, então só o dono mexe */
  if (a.tenant !== u.tenant) throw new HttpError(404, "arquivo não encontrado");
  if (!a.completo) throw new HttpError(422, "o arquivo ainda está incompleto no servidor — espere o envio terminar");
  const origem = caminhoDoArquivo(a.tenant, id, a.nome);
  if (!fs.existsSync(origem)) throw new HttpError(404, "o arquivo não está mais no disco");

  const pedido = nomeLimpo(opts.nome ?? a.nome);
  const base = pedido.replace(/\.[^.]+$/, "");
  const ext = pedido.match(/\.[^.]+$/)?.[0] ?? "";
  const novoId = randomBytes(12).toString("hex");
  let nome = pedido;
  /* "cópia" só quando o nome pedido já está ocupado na conta (a pasta de destino é checada depois) */
  const ocupado = await q<{ id: string }>(
    `SELECT id FROM ${TABELA} WHERE tenant = $1 AND nome = $2 AND excluido_em IS NULL AND id <> $3`,
    [a.tenant, nome, id],
  );
  if (ocupado.rowCount) nome = `${base} - cópia${ext}`.slice(0, 255);
  const destino = caminhoDoArquivo(a.tenant, novoId, nome);
  await fsp.mkdir(path.dirname(destino), { recursive: true });
  await fsp.copyFile(origem, destino);
  const bytes = (await fsp.stat(destino).catch(() => null))?.size ?? Number(a.bytes);
  try {
    await q(
      `INSERT INTO ${TABELA} (id, tenant, host, nome, mime, bytes, bytes_esperados, completo)
       VALUES ($1,$2,$3,$4,$5,$6,$6,TRUE)`,
      [novoId, a.tenant, String(opts.host ?? a.host ?? "web").slice(0, 128), nome, a.mime, bytes],
    );
  } catch (e) {
    /* a ficha não nasceu: o byte copiado não pode ficar no disco sem dono */
    await fsp.rm(path.dirname(destino), { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
  return { id: novoId, nome, bytes };
}

/** apaga do disco e do banco (faxina de usuário / teste) */
export async function apagarAnexo(id: string, tenant?: string): Promise<void> {
  if (enviosEmUso.has(id)) throw new HttpError(409, "já existe uma operação em andamento para este envio");
  enviosEmUso.add(id);
  try {
    const r = await q<{ tenant: string; nome: string }>(
      `SELECT tenant, nome FROM ${TABELA} WHERE id = $1 AND ($2::text IS NULL OR tenant = $2)`, [id, tenant ?? null],
    );
    const a = r.rows[0];
    if (!a) return;
    await fsp.rm(path.dirname(caminhoDoArquivo(a.tenant, id, a.nome)), { recursive: true, force: true });
    await q(`DELETE FROM ${TABELA} WHERE id = $1 AND tenant = $2`, [id, a.tenant]);
  } finally {
    enviosEmUso.delete(id);
  }
}

/** v3.48 (T050) — linha da aba "Meus arquivos" (a pasta física do usuário). */
export type AnexoFicha = {
  id: string;
  nome: string;
  mime: string;
  bytes: number;
  host: string;
  completo: boolean;
  criado_em: string;
};

/** v3.48 (T050) — lista as fichas do usuário; operador vê todos e pode filtrar por tenant. */
export async function listarAnexos(
  u: Usuario,
  opts: { q?: string; limit?: number; offset?: number; tenant?: string } = {},
): Promise<{ total: number; anexos: AnexoFicha[] }> {
  const alvo = u.operador ? (opts.tenant ? String(opts.tenant) : null) : u.tenant;
  const busca = String(opts.q ?? "").trim().slice(0, 120);
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const filtro = `($1::text IS NULL OR tenant = $1) AND excluido_em IS NULL AND ($2::text = '' OR nome ILIKE '%' || $2 || '%')`;
  const r = await q<AnexoFicha>(
    `SELECT id, nome, mime, bytes, host, completo, criado_em
       FROM ${TABELA} WHERE ${filtro}
      ORDER BY criado_em DESC LIMIT $3 OFFSET $4`,
    [alvo, busca, limit, offset],
  );
  const t = await q<{ n: string }>(`SELECT count(*)::text AS n FROM ${TABELA} WHERE ${filtro}`, [alvo, busca]);
  /* BIGINT volta como string do driver: a tela precisa de número */
  const anexos = r.rows.map((x) => ({ ...x, bytes: Number(x.bytes) }));
  return { total: Number(t.rows[0]?.n ?? 0), anexos };
}

/** v3.48 (T050) — apaga SÓ o anexo do dono (operador pode em qualquer um). */
export async function apagarAnexoDe(id: string, u: Usuario): Promise<void> {
  const limpo = String(id ?? "").trim().slice(0, 64);
  const r = await q<{ tenant: string }>(`SELECT tenant FROM ${TABELA} WHERE id = $1`, [limpo]);
  const a = r.rows[0];
  if (!a) throw new HttpError(404, "anexo não encontrado");
  if (!u.operador && a.tenant !== u.tenant) throw new HttpError(403, "este anexo é de outro usuário");
  await apagarAnexo(limpo, a.tenant);
}
