/** v3.3: tarefas de chat que sobrevivem à conexão — estado no banco, texto espelhado
 *  a cada delta, reanexar pelo barril de eventos. Criado por POST /chat/tarefa (app.ts). */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { q, tx } from "./db";
import { responderChat, gerarTituloAutomatico, reconstruirExecucaoSubagente, linhaEntregaFecho, decidirFechosJuntos, type SegmentoRastro, type RetratoSubagente } from "./provider";
import { tenantFor, type Usuario, log } from "./config";
import { erro404, erro422 } from "./errors";
import { mascararTexto, type ChamadaFerramenta } from "./ferramentas";
import { conversaDoTurno } from "./conversas";
import type { AnexoMeta } from "./anexos";
import type { Tela } from "./telas";

/* ---- barril de eventos (nasce aqui; Task 4 consome no SSE reanexável) ----
   Eventos ao vivo não dependem do banco: notificar é síncrono e por fora da
   cadeia `grava`. `fim`/`erro` só saem DEPOIS do UPDATE final — quem recebe
   `fim` e logo em seguida consulta GET /chat/tarefa/:id já vê estado coerente. */
type Ouvinte = (e: unknown) => void;
const barris = new Map<string, Set<Ouvinte>>();

export function assinarTarefa(id: string, fn: Ouvinte): () => void {
  let s = barris.get(id);
  if (!s) {
    s = new Set();
    barris.set(id, s);
  }
  s.add(fn);
  return () => {
    s!.delete(fn);
    if (!s!.size) barris.delete(id);
  };
}

export function notificarTarefa(id: string, e: unknown): void {
  barris.get(id)?.forEach((fn) => {
    try {
      fn(e);
    } catch {
      /* ouvinte morto não derruba a tarefa */
    }
  });
}

/* v3.18 (T001): registro vivo do "parar" — o AbortController da chamada em curso, por tarefa.
   morre junto com o processamento; cancelarTarefa aborta, responderChat preserva o parcial. */
const controles = new Map<string, AbortController>();

/* v3.42 — falas que a pessoa manda ENQUANTO a tarefa roda (steering, o jeito do Hermes).
   Vivem na memória do processo, presas à tarefa: `provider.ts` drena no topo de cada
   rodada e injeta como mensagem de usuário, então o modelo ajusta o rumo sem perder o
   fio. Tarefa que não está rodando não aceita fala (vira 409 na rota). */
const falasVivas = new Map<string, string[]>();
const MAX_FALAS = 8;

export function enfileirarFala(id: string, texto: string): boolean {
  if (!controles.has(id)) return false;
  const t = String(texto ?? "").trim();
  if (!t) return false;
  const fila = falasVivas.get(id) ?? [];
  if (fila.length >= MAX_FALAS) return false;
  fila.push(t.slice(0, 4000));
  falasVivas.set(id, fila);
  return true;
}

export function drenarFalas(id: string): string[] {
  const fila = falasVivas.get(id) ?? [];
  falasVivas.delete(id);
  return fila;
}

/** v3.18 (T001): parar uma tarefa. A regra de dono é a mesma do reanexar (verTarefa:
   id + tenant; operador via tenantFor). Tarefa que já acabou: ok=true, vivia=false —
   não se cancela fantasma, e a tela limpa o estado dela pelo `fim` que já viu. */
export async function cancelarTarefa(u: Usuario, id: string, tenantArg?: string | null): Promise<{ achou: boolean; vivia: boolean }> {
  const { rows: [t] } = await q<{ status: string; tipo: string }>(
    `SELECT status, tipo FROM chat_tarefas WHERE id = $1 AND tenant = $2`,
    [id, tenantFor(u, tenantArg ?? null)],
  );
  if (!t) return { achou: false, vivia: false };
  const controle = controles.get(id);
  const vivia = t.status === "rodando" && (t.tipo === "chat" || Boolean(controle));
  controle?.abort();
  return { achou: true, vivia };
}

/** v3.138 — botão Remover do cartão de tarefa: tira da fila o pedido que ainda não começou
 *  (mesma regra do `subagente_remover`). Tarefa que já roda ou já acabou devolve
 *  `achou=true, removida=false` — a tela decide se mostra erro. */
export async function removerTarefaDaFila(
  u: Usuario,
  id: string,
  tenantArg?: string | null,
): Promise<{ achou: boolean; removida: boolean }> {
  const tenant = tenantFor(u, tenantArg ?? null);
  const { rows: [t] } = await q<{ conversa_id: number | null; status: string; tipo: string }>(
    `SELECT conversa_id, status, tipo FROM chat_tarefas WHERE id = $1 AND tenant = $2`,
    [id, tenant],
  );
  if (!t) return { achou: false, removida: false };
  if (t.tipo !== "subagente" || t.conversa_id === null || t.status !== "na_fila") {
    return { achou: true, removida: false };
  }
  const r = await removerSubagenteDaFila(tenant, Number(t.conversa_id), { id: id.toLowerCase() });
  return { achou: true, removida: r.ok };
}

/** Cria a tarefa no banco e dispara o processamento sem bloquear o request.
 *  `u` (autenticado) vem por closure — sem reconstituir Usuario do banco.
 *  O `.catch` no disparo é OBRIGATÓRIO: Node 22 mata o processo em rejeição solta
 *  (o projeto não tem handler global de unhandledRejection). */
export async function criarTarefa(
  u: Usuario,
  b: { pergunta: string; memoria: string; tenant?: string | null; provedor?: string; modelo?: string;
       conversa_id?: number | string | null;
       anexos?: { id: string; nome?: string; bytes?: number }[] },
  rodar: (id: string, u: Usuario) => Promise<void>,
): Promise<string> {
  const id = randomUUID();
  const tenant = tenantFor(u, b.tenant ?? null);
  /* v3.106: `conversa_id: 0` = conversa NOVA (o "+ nova conversa" da tela). A conversa nasce
     AQUI, antes da linha da tarefa, para a tarefa já guardar o id de verdade — antes o zero
     virava null e o turno caía na conversa mais recente da gaveta (a nova virava continuação). */
  const pediuNova = b.conversa_id === 0 || b.conversa_id === "0";
  const conversaId = pediuNova
    ? await conversaDoTurno(tenant, b.memoria, 0, b.pergunta)
    : b.conversa_id ? Number(b.conversa_id) : null;
  await q(
    `INSERT INTO chat_tarefas (id, tenant, memoria, pergunta, provedor, modelo, anexos, conversa_id) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [id, tenant, b.memoria, b.pergunta, b.provedor ?? "", b.modelo ?? "",
     JSON.stringify(b.anexos ?? []), conversaId],
  );
  queueMicrotask(() => {
    void rodar(id, u).catch((e) => log(`tarefa ${id}: disparo falhou: ${String(e)}`));
  });
  return id;
}

/** v3.131 — turno do caminho DIRETO (/chat/stream: voz, imagem, servidor antigo).
 *  Esse caminho não passava por `criarTarefa` e não deixava linha em `chat_tarefas`; como o
 *  anel "respondendo…" da lista de conversas lê só `chat_tarefas`, o turno de voz/imagem era
 *  invisível para a lista. A linha é a MESMA do turno de texto (tipo chat, status rodando,
 *  com o conversa_id já resolvido) — nasce com o pedido e fecha no fim. */
export async function abrirTarefaDireta(b: {
  tenant: string; memoria: string; pergunta: string; provedor?: string; modelo?: string;
  anexos?: { id: string; nome?: string; bytes?: number }[]; conversaId: number;
}): Promise<string> {
  const id = randomUUID();
  await q(
    `INSERT INTO chat_tarefas (id, tenant, memoria, pergunta, provedor, modelo, anexos, conversa_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
    [id, b.tenant, b.memoria, b.pergunta, b.provedor ?? "", b.modelo ?? "",
     JSON.stringify(b.anexos ?? []), b.conversaId],
  );
  return id;
}

/** espelho do parcial do caminho direto — quem reabre a conversa no meio vê o texto já andado */
export async function espelharTarefaDireta(id: string, parcial: string): Promise<void> {
  await q(`UPDATE chat_tarefas SET parcial = $1, atualizado_em = now() WHERE id = $2`, [parcial, id]);
}

/** fecha a linha do caminho direto; avisa quem estiver religado (o stream da tarefa fecha no fim) */
export async function encerrarTarefaDireta(
  id: string,
  fim: { status: "terminou" | "falhou"; parcial?: string; aviso?: string | null; dados?: Record<string, unknown> },
): Promise<void> {
  const parcial = String(fim.parcial ?? fim.dados?.resposta ?? "");
  await q(
    `UPDATE chat_tarefas SET status = $1, parcial = $2, aviso = $3, terminado_em = clock_timestamp(),
      atualizado_em = now() WHERE id = $4`,
    [fim.status, parcial, fim.aviso ?? null, id],
  );
  if (fim.status === "terminou") notificarTarefa(id, { tipo: "fim", dados: fim.dados ?? { resposta: parcial } });
  else notificarTarefa(id, { tipo: "erro", detalhe: fim.aviso ?? "a tarefa falhou" });
}

export type Subagente = {
  tenant: string;
  conversaId: number;
  turnoId: string;
  memoria: string;
  instrucao: string;
  provedor: string | null;
  modelo: string;
  operador: boolean;
  provedorOperador: boolean;
  /** v3.121.0: ids de tarefas abertas desta conversa com que o principal já decidiu, na
   *  delegação, que este pedido sai no mesmo anúncio (grupo_fecho compartilhado). */
  juntaCom?: string[];
  /** v3.127 (T089): nome curto (3–5 palavras) gerado pelo modelo no próprio `delegar`;
   *  null = o cartão cai no corte do pedido. */
  nome?: string | null;
  /** v3.137: retrato do turno salvo antes do restart — o turno continua de onde parou */
  retrato?: RetratoSubagente | null;
};
type SubagenteSalva = Subagente & { id: string };
type ConversaSubagente = { tenant: string; conversaId: number | string };

type DetalhesSubagente = {
  rastro: SegmentoRastro[];
  ferramentas: ChamadaFerramenta[];
  fontes: string[];
  telas: Tela[];
  anexos: AnexoMeta[];
  raciocinio: string;
  custo?: Record<string, unknown>;
  provedor: string | null;
  modelo: string;
  ms: number;
  /** v3.113 (T080): o turno terminou sem resposta escrita (texto de reserva) */
  sem_resposta?: boolean;
};

export type ExecucaoSubagente = {
  turnoGravado: Promise<boolean>;
  executar: (sinal: AbortSignal, id: string) => Promise<Pick<ResultadoSubagente, "resposta" | "aviso"> & DetalhesSubagente>;
  resumir: (resultado: ResultadoSubagente) => Promise<string>;
  /** v3.116: a conta está com o resumo ligado — o resumo do fecho é guardado em `resumo_voz`
   *  (tela e voz); desligado, o fecho não leva resumo e a voz lê a resposta inteira. */
  resumoNaVoz: boolean;
};

export type SubagenteCriada = { id: string; criada: boolean; nome: string | null; instrucao?: string } & (
  { situacao: "rodando" } | { situacao: "na_fila"; posicao: number }
);

export type ResultadoSubagente = {
  status: "terminou" | "falhou" | "cancelado";
  resposta: string;
  aviso: string | null;
  detalhes?: DetalhesSubagente;
};

const FALHA_PUBLICACAO = "Não consegui entregar o resultado da tarefa.";
const execucoesSubagente = new Map<string, ExecucaoSubagente>();

type AtividadeSubagente = {
  desde: Date;
  ultimaGravacao: number;
  pendente?: string;
  timer?: NodeJS.Timeout;
  gravacao: Promise<void>;
};
const atividadesSubagente = new Map<string, AtividadeSubagente>();
const INTERVALO_ATIVIDADE = 400;

function trechoSubagente(texto: string, limite: number): string {
  const limpo = mascararTexto(texto).replace(/\s+/g, " ").trim();
  return limpo.length > limite ? limpo.slice(0, limite - 1) + "…" : limpo;
}

function gravarAtividadeSubagente(id: string, atividade: AtividadeSubagente): void {
  clearTimeout(atividade.timer);
  atividade.timer = undefined;
  const texto = atividade.pendente;
  if (!texto) return;
  atividade.pendente = undefined;
  atividade.ultimaGravacao = Date.now();
  atividade.gravacao = atividade.gravacao
    .then(async () => {
      await q(`UPDATE chat_tarefas SET parcial = $1, atualizado_em = now()
        WHERE id = $2 AND tipo = 'subagente' AND status = 'rodando'`, [texto, id]);
    })
    .catch((e) => log(`subagente ${id}: espelho da atividade falhou: ${String(e)}`));
}

export function espelharAtividadeSubagente(id: string, texto: string): void {
  const atividade = atividadesSubagente.get(id);
  const trecho = trechoSubagente(texto, 320);
  if (!atividade || !trecho) return;
  atividade.pendente = trecho;
  const atraso = INTERVALO_ATIVIDADE - (Date.now() - atividade.ultimaGravacao);
  if (atraso <= 0) gravarAtividadeSubagente(id, atividade);
  else atividade.timer ??= setTimeout(() => gravarAtividadeSubagente(id, atividade), atraso);
}

/* Delegar, gerenciar, fechar e retomar disputam o mesmo lock. O índice parcial continua
   garantindo uma vaga, e a reserva da próxima só fica visível junto ao fecho. */
async function travarConversa(c: PoolClient, { tenant, conversaId }: ConversaSubagente): Promise<void> {
  const r = await c.query(`SELECT id FROM conversas WHERE id = $1 AND tenant = $2 FOR UPDATE`, [conversaId, tenant]);
  if (!r.rowCount) throw erro404("conversa não encontrada");
}

async function reservarProximaSubagente(
  c: PoolClient,
  { tenant, conversaId }: ConversaSubagente,
): Promise<SubagenteSalva | undefined> {
  const { rows: [tarefa] } = await c.query<Omit<SubagenteSalva, "conversaId"> & { conversaId: string }>(
    `UPDATE chat_tarefas SET status = 'rodando', atualizado_em = now()
     WHERE id = (
       SELECT id FROM chat_tarefas
       WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status = 'na_fila'
         AND NOT EXISTS (
           SELECT 1 FROM chat_tarefas
           WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status = 'rodando'
         )
       ORDER BY ordem, id LIMIT 1
     )
     RETURNING id, tenant, conversa_id AS "conversaId", turno_id AS "turnoId", memoria,
       pergunta AS instrucao, NULLIF(provedor, '') AS provedor, modelo,
       subagente_operador AS operador, subagente_provedor_operador AS "provedorOperador", nome, retrato`,
    [tenant, conversaId],
  );
  if (tarefa) return { ...tarefa, conversaId: Number(tarefa.conversaId) };
}

export async function criarSubagente(
  tarefa: Subagente,
  execucao: ExecucaoSubagente,
): Promise<SubagenteCriada> {
  const id = randomUUID();
  /* A tarefa pode ser promovida por outro turno assim que o INSERT for confirmado. */
  execucoesSubagente.set(id, execucao);
  const { proxima, criacao } = await tx<{ proxima?: SubagenteSalva; criacao: SubagenteCriada }>(async (c) => {
    await travarConversa(c, tarefa);
    /* v3.121.0: a decisão da ENTRADA — o principal marcou que este pedido é o mesmo trabalho
       de tarefas ainda abertas. Todas passam a compartilhar o mesmo `grupo_fecho` (id da
       âncora); uma tarefa que já tinha grupo adota o grupo dela, e quem sai sem nada fica NULL. */
    const alvos = (tarefa.juntaCom ?? []).filter((x) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x));
    let grupo: string | null = null;
    if (alvos.length) {
      const { rows } = await c.query<{ id: string; grupo: string | null }>(
        `SELECT id, grupo_fecho::text AS grupo FROM chat_tarefas
         WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente'
           AND status IN ('rodando', 'na_fila') AND id = ANY($3::text[])`,
        [tarefa.tenant, tarefa.conversaId, alvos],
      );
      if (rows.length) {
        const antigos = rows.map((r) => r.grupo).filter((g): g is string => Boolean(g));
        grupo = antigos[0] ?? rows[0].id;
        await c.query(
          `UPDATE chat_tarefas SET grupo_fecho = $4
           WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente'
             AND (id = ANY($3::text[]) OR grupo_fecho::text = ANY($5::text[]))`,
          [tarefa.tenant, tarefa.conversaId, rows.map((r) => r.id), grupo, antigos],
        );
      }
    }
    /* A ordem de criação segue a aquisição do lock, mesmo se o BEGIN esperou. */
    await c.query(
      `INSERT INTO chat_tarefas (id, tenant, conversa_id, turno_id, memoria, pergunta, provedor, modelo,
        tipo, status, criado_em, subagente_operador, subagente_provedor_operador, grupo_fecho, nome)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'subagente', 'na_fila', clock_timestamp(), $9, $10, $11, $12)`,
      [id, tarefa.tenant, tarefa.conversaId, tarefa.turnoId, tarefa.memoria, tarefa.instrucao,
       tarefa.provedor ?? "", tarefa.modelo, tarefa.operador, tarefa.provedorOperador, grupo,
       tarefa.nome ?? null],
    );
    const proxima = await reservarProximaSubagente(c, tarefa);
    if (proxima?.id === id) {
      return { proxima, criacao: { id, criada: true, situacao: "rodando", nome: tarefa.nome ?? null, instrucao: tarefa.instrucao } };
    }
    const { rows: [{ posicao }] } = await c.query<{ posicao: number }>(
      `SELECT count(*)::int AS posicao FROM chat_tarefas
       WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status = 'na_fila'
         AND (ordem, id) <= (SELECT ordem, id FROM chat_tarefas WHERE id = $3)`,
      [tarefa.tenant, tarefa.conversaId, id],
    );
    return { proxima, criacao: { id, criada: true, situacao: "na_fila", posicao, nome: tarefa.nome ?? null, instrucao: tarefa.instrucao } };
  }).catch((e) => {
    execucoesSubagente.delete(id);
    throw e;
  });
  dispararSubagente(proxima);
  return criacao;
}

export async function estadoSubagentes(tenant: string, conversaId: number) {
  const { rows } = await q<{
    id: string; status: "rodando" | "na_fila"; instrucao: string; parcial: string; atualizado_em: Date;
  }>(
    `SELECT id, status, pergunta AS instrucao, parcial, atualizado_em FROM chat_tarefas
     WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status IN ('rodando', 'na_fila')
     ORDER BY ordem, id`,
    [tenant, conversaId],
  );
  const ativa = rows.find((t) => t.status === "rodando");
  return {
    rodando: ativa && {
      id: ativa.id, status: ativa.status, instrucao: trechoSubagente(ativa.instrucao, 280),
      atividade: trechoSubagente(ativa.parcial, 320),
      desde: atividadesSubagente.get(ativa.id)?.desde ?? ativa.atualizado_em,
    },
    fila: rows.filter((t) => t.status === "na_fila").map((t, i) => ({
      id: t.id, instrucao: trechoSubagente(t.instrucao, 110), posicao: i + 1,
    })),
  };
}

type ResultadoGestaoSubagente = { ok: boolean; texto: string };

/** v3.121.0 — as tarefas ainda abertas (rodando ou na fila) desta conversa, com a instrução
 *  inteira: a decisão da ENTRADA compara o pedido novo com elas. */
export async function tarefasAbertas(
  tenant: string,
  conversaId: number,
): Promise<{ id: string; status: string; instrucao: string; nome: string | null; grupo: string | null }[]> {
  const { rows } = await q<{ id: string; status: string; instrucao: string; nome: string | null; grupo: string | null }>(
    `SELECT id, status, pergunta AS instrucao, nome, grupo_fecho::text AS grupo FROM chat_tarefas
     WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status IN ('rodando', 'na_fila')
     ORDER BY ordem, id`,
    [tenant, conversaId],
  );
  return rows;
}

/** v3.129.0 — "me entregue tudo junto": a pessoa pediu entrega junta e o turno não delegou
 *  nada (o modelo só respondeu "combinado"). Marca no mesmo grupo do anúncio as tarefas
 *  ainda abertas da conversa — o texto do grupo sai numa mensagem só quando a última
 *  terminar. Mesma regra de grupo do `criarSubagente`: quem já tem grupo adota o dele.
 *  Devolve quantas tarefas ficaram no grupo. */
export async function agruparTarefasAbertas(tenant: string, conversaId: number, ids: string[]): Promise<number> {
  const alvos = ids.filter((x) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(x));
  if (alvos.length < 2) return 0;
  return tx(async (c) => {
    const { rows } = await c.query<{ id: string; grupo: string | null }>(
      `SELECT id, grupo_fecho::text AS grupo FROM chat_tarefas
       WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente'
         AND status IN ('rodando', 'na_fila') AND id = ANY($3::text[])`,
      [tenant, conversaId, alvos],
    );
    if (rows.length < 2) return 0;
    const antigos = rows.map((r) => r.grupo).filter((g): g is string => Boolean(g));
    const grupo = antigos[0] ?? rows[0].id;
    const r = await c.query(
      `UPDATE chat_tarefas SET grupo_fecho = $4
       WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente'
         AND status IN ('rodando', 'na_fila')
         AND (id = ANY($3::text[]) OR grupo_fecho::text = ANY($5::text[]))`,
      [tenant, conversaId, rows.map((r) => r.id), grupo, antigos],
    );
    return r.rowCount ?? 0;
  });
}

/** v3.129.0 — o modelo repetiu o pedido ANTERIOR ao delegar (copiou a instrução de uma tarefa
 *  ainda aberta) em vez do pedido novo da pessoa. Compara sem acento e sem pontuação: igual,
 *  mesmo começo de 60 caracteres, ou 75% dos pares de letras em comum (Dice).
 *  É só um aviso ao modelo — quem decide se a tarefa entra é a chamada seguinte dele. */
export function instrucaoRepetida(nova: string, aberta: string): boolean {
  const limpar = (s: string) =>
    s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const a = limpar(nova);
  const b = limpar(aberta);
  if (!a || !b) return false;
  if (a === b) return true;
  const menor = Math.min(a.length, b.length);
  if (menor >= 60 && a.slice(0, 60) === b.slice(0, 60)) return true;
  if (menor < 40) return false;
  const pares = (s: string) => {
    const set = new Set<string>();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const pa = pares(a);
  const pb = pares(b);
  let comuns = 0;
  for (const p of pa) if (pb.has(p)) comuns++;
  return (2 * comuns) / (pa.size + pb.size) >= 0.75;
}

export function cancelarSubagente(tenant: string, conversaId: number, alvo: unknown = {}) {
  return encerrarSubagente({ tenant, conversaId }, alvo, "cancelar");
}

export function removerSubagenteDaFila(tenant: string, conversaId: number, alvo: unknown) {
  return encerrarSubagente({ tenant, conversaId }, alvo, "remover");
}

/** v3.113 (T077): reordena a fila — o pedido da origem (id ou posição) vai para a posição
 *  "para" e os demais andam uma casa (5→1 devolve 5, 1, 2, 3, 4; sem buraco nem repetição).
 *  Só mexe em `na_fila`; a tarefa que já está rodando não se move (use cancelar). Tudo na
 *  mesma transação/lock da conversa que a fila usa. */
export async function moverSubagente(
  tenant: string,
  conversaId: number,
  alvo: unknown,
): Promise<ResultadoGestaoSubagente> {
  const recusar = (texto: string) => ({ ok: false, texto });
  if (!alvo || typeof alvo !== "object" || Array.isArray(alvo) ||
      Object.keys(alvo).some((chave) => chave !== "id" && chave !== "posicao" && chave !== "para")) {
    return recusar("Informe a origem (id ou posicao) e o destino (para) em um objeto.");
  }
  const { id, posicao, para } = alvo as { id?: unknown; posicao?: unknown; para?: unknown };
  if (id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) {
    return recusar("O id precisa ser um UUID de tarefa.");
  }
  if (posicao !== undefined && (typeof posicao !== "number" || !Number.isSafeInteger(posicao) || posicao < 1)) {
    return recusar("A posição precisa ser um número inteiro a partir de 1.");
  }
  if (id !== undefined && posicao !== undefined) return recusar("Use o id ou a posição na fila.");
  if (id === undefined && posicao === undefined) return recusar("Informe o id ou a posição do pedido que quer mover.");
  if (typeof para !== "number" || !Number.isSafeInteger(para) || para < 1) {
    return recusar("O destino (para) precisa ser um número inteiro a partir de 1.");
  }

  return tx(async (c) => {
    await travarConversa(c, { tenant, conversaId });
    const { rows: fila } = await c.query<{ id: string; ordem: string }>(
      `SELECT id, ordem FROM chat_tarefas
       WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status = 'na_fila'
       ORDER BY ordem, id FOR UPDATE`,
      [tenant, conversaId],
    );
    if (!fila.length) return recusar("A fila está vazia: não há pedido para mover.");
    let origem: number;
    if (typeof id === "string") {
      origem = fila.findIndex((t) => t.id === id.toLowerCase());
      if (origem < 0) {
        const { rows: [outra] } = await c.query<{ status: string }>(
          `SELECT status FROM chat_tarefas
           WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND id = $3`,
          [tenant, conversaId, id.toLowerCase()],
        );
        return recusar(!outra ? "Não encontrei esse id nesta conversa."
          : outra.status === "rodando" ? "Essa tarefa já está rodando: não se move, só se cancela (subagente_cancelar)."
          : "Essa tarefa já foi encerrada.");
      }
    } else {
      origem = (posicao as number) - 1;
      if (origem >= fila.length) {
        return recusar(`Não há pedido na posição ${posicao}: a fila tem ${fila.length}.`);
      }
    }
    if (para > fila.length) {
      return recusar(`O destino ${para} passa do fim da fila (a fila tem ${fila.length}).`);
    }
    const destino = para - 1;
    if (destino === origem) return recusar("A origem e o destino são a mesma posição.");
    const ids = fila.map((t) => t.id);
    const valores = fila.map((t) => t.ordem);
    const [movido] = ids.splice(origem, 1);
    ids.splice(destino, 0, movido);
    /* mesma régua em todos: os valores de ordem atuais redistribuídos na ordem nova — o
       maior continua menor que o próximo criado (a sequência segue do último valor dado). */
    await c.query(
      `UPDATE chat_tarefas t SET ordem = v.ordem, atualizado_em = now()
       FROM unnest($1::bigint[], $2::text[]) AS v(ordem, id)
       WHERE t.id = v.id AND t.tenant = $3`,
      [valores, ids, tenant],
    );
    return { ok: true, texto: `Movi o pedido ${movido} para a posição ${para} da fila. Ordem agora: ` +
      ids.map((x, i) => `${i + 1}. ${x}`).join(", ") + "." };
  });
}

async function encerrarSubagente(
  conversa: ConversaSubagente,
  alvo: unknown,
  acao: "cancelar" | "remover",
): Promise<ResultadoGestaoSubagente> {
  const recusar = (texto: string) => ({ ok: false, texto });
  if (!alvo || typeof alvo !== "object" || Array.isArray(alvo) ||
      Object.keys(alvo).some((chave) => chave !== "id" && chave !== "posicao")) {
    return recusar("Informe o id ou a posição na fila em um objeto.");
  }
  const { id, posicao } = alvo as { id?: unknown; posicao?: unknown };
  if (id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) {
    return recusar("O id precisa ser um UUID de tarefa.");
  }
  if (posicao !== undefined && (typeof posicao !== "number" || !Number.isSafeInteger(posicao) || posicao < 1)) {
    return recusar("A posição precisa ser um número inteiro a partir de 1.");
  }
  if (id !== undefined && posicao !== undefined) return recusar("Use o id ou a posição na fila.");
  if (acao === "remover" && id === undefined && posicao === undefined) {
    return recusar("Informe o id ou a posição do pedido que quer remover.");
  }

  const { resultado, encerrada, proxima } = await tx<{
    resultado: ResultadoGestaoSubagente; encerrada?: string; proxima?: SubagenteSalva;
  }>(async (c) => {
    await travarConversa(c, conversa);
    const escopo = [conversa.tenant, conversa.conversaId];
    const busca = typeof id === "string" ? { filtro: "AND id = $3", args: [...escopo, id.toLowerCase()] }
      : typeof posicao === "number"
        ? { filtro: "AND status = 'na_fila' ORDER BY ordem, id LIMIT 1 OFFSET $3", args: [...escopo, posicao - 1] }
        : { filtro: "AND status = 'rodando'", args: escopo };
    const { rows: [tarefa] } = await c.query<{
      id: string; status: string; instrucao: string; turnoId: string; memoria: string;
    }>(
      `SELECT id, status, pergunta AS instrucao, turno_id AS "turnoId", memoria FROM chat_tarefas
       WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' ${busca.filtro}`,
      busca.args,
    );
    if (!tarefa) {
      return { resultado: recusar(id !== undefined ? "Não encontrei esse id nesta conversa."
        : posicao !== undefined ? "Não há pedido nessa posição da fila." : "Não há tarefa em andamento nesta conversa.") };
    }
    if (tarefa.status !== "rodando" && tarefa.status !== "na_fila") {
      return { resultado: recusar("Essa tarefa já foi encerrada.") };
    }
    const rodando = tarefa.status === "rodando";
    const descritivo = `${tarefa.id} — ${trechoSubagente(tarefa.instrucao, 140)}`;
    if (rodando && acao === "remover") {
      return { resultado: recusar(`Essa tarefa já começou (${tarefa.id}). Use subagente_cancelar.`) };
    }
    const controle = rodando ? controles.get(tarefa.id) : undefined;
    if (controle) {
      controle.abort();
      return { resultado: { ok: true, texto: `Solicitei o cancelamento da tarefa ${descritivo}.` } };
    }

    const removendo = acao === "remover";
    const aviso = removendo ? "Removido da fila pelo usuário." : "Cancelado pelo usuário.";
    const fecho = removendo ? "Removi esse pedido da fila."
      : rodando ? "Cancelei a tarefa em andamento." : "Cancelei esse pedido antes de ele começar.";
    await registrarFechoSubagente(c, { ...conversa, ...tarefa }, tarefa.status, {
      status: "cancelado", resposta: "", aviso,
    }, fecho);
    return {
      resultado: { ok: true, texto: `${removendo ? "Removi da fila o pedido" : "Cancelei o pedido"} ${descritivo}.` },
      encerrada: tarefa.id,
      proxima: await reservarProximaSubagente(c, conversa),
    };
  });
  if (encerrada) execucoesSubagente.delete(encerrada);
  dispararSubagente(proxima);
  return resultado;
}

/** v3.127 (T088): o principal fala com o subagente que está RODANDO — correção, ajuste ou
 *  acréscimo sem cancelar e recomeçar. A fala entra na mesma fila do steering da pessoa
 *  (`falasVivas`, teto MAX_FALAS) e o subagente a lê no topo da próxima rodada; a ferramenta
 *  em curso termina antes. Pedido que ainda está na fila é recusado (D1, opção a): para mudar
 *  o pedido da fila, remova com subagente_remover e delegue de novo. */
export async function falarSubagente(
  tenant: string,
  conversaId: number,
  alvo: unknown,
): Promise<ResultadoGestaoSubagente> {
  const recusar = (texto: string) => ({ ok: false, texto });
  if (!alvo || typeof alvo !== "object" || Array.isArray(alvo) ||
      Object.keys(alvo).some((chave) => chave !== "id" && chave !== "posicao" && chave !== "texto")) {
    return recusar("Informe a fala (`texto`) e o alvo (id ou posicao) em um objeto.");
  }
  const { id, posicao, texto } = alvo as { id?: unknown; posicao?: unknown; texto?: unknown };
  if (typeof texto !== "string" || !texto.trim()) return recusar("Informe o texto da fala.");
  if (id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))) {
    return recusar("O id precisa ser um UUID de tarefa.");
  }
  if (posicao !== undefined && (typeof posicao !== "number" || !Number.isSafeInteger(posicao) || posicao < 1)) {
    return recusar("A posição na fila precisa ser um número inteiro a partir de 1.");
  }
  if (id !== undefined && posicao !== undefined) return recusar("Use o id ou a posição na fila.");
  const escopo = [tenant, conversaId];
  const busca = typeof id === "string"
    ? { filtro: "AND id = $3", args: [...escopo, id.toLowerCase()] }
    : typeof posicao === "number"
      ? { filtro: "AND status = 'na_fila' ORDER BY ordem, id LIMIT 1 OFFSET $3", args: [...escopo, posicao - 1] }
      : { filtro: "AND status = 'rodando'", args: escopo };
  const { rows: [tarefa] } = await q<{ id: string; status: string }>(
    `SELECT id, status FROM chat_tarefas
     WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' ${busca.filtro}`,
    busca.args,
  );
  if (!tarefa) {
    return recusar(id !== undefined ? "Não encontrei esse id nesta conversa."
      : posicao !== undefined ? "Não há pedido nessa posição da fila."
      : "Não há tarefa em andamento nesta conversa para receber a fala.");
  }
  if (tarefa.status === "na_fila") {
    return recusar(`O pedido ${tarefa.id} ainda está na fila e não começou: a fala só chega na tarefa que está rodando. ` +
      "Para mudar esse pedido, remova com subagente_remover e delegue de novo.");
  }
  if (tarefa.status !== "rodando") return recusar("Essa tarefa já foi encerrada.");
  if (!enfileirarFala(tarefa.id, texto)) {
    return recusar(`Não consegui entregar a fala à tarefa ${tarefa.id}: ela não está mais rodando ou já tem ` +
      `${MAX_FALAS} falas esperando a próxima rodada.`);
  }
  return { ok: true, texto: `Fala entregue à tarefa ${tarefa.id} — o subagente lê no topo da próxima rodada.` };
}

/** v3.137 — RETOMADA no boot: o subagente que estava RODANDO quando o processo morreu (troca
 *  de container da publicação) volta para a fila COM o retrato do turno — o turno religa do
 *  ponto exato (ver `RetratoSubagente` em provider.ts). Chamada ANTES de `limparTarefas`
 *  (db.ts), que daria a tarefa como falha. `retomadas` limita a MAX_RETOMADAS: se a própria
 *  tarefa estiver derrubando o container, a vez seguinte não volta (vira falha). A conversa
 *  recebe um aviso curto — a tarefa renasce e o dono sabe por quê. */
export const MAX_RETOMADAS = 2;

export async function retomarSubagentesInterrompidos(): Promise<number> {
  const r = await q<{
    id: string; tenant: string; conversa_id: string | null; turno_id: string | null;
    memoria: string; nome: string | null; pergunta: string;
  }>(
    `UPDATE chat_tarefas SET status = 'na_fila', retomadas = retomadas + 1,
       parcial = '', rastro = NULL, aviso = NULL, atualizado_em = now()
     WHERE status = 'rodando' AND tipo = 'subagente' AND conversa_id IS NOT NULL
       AND retrato IS NOT NULL AND retomadas < $1
     RETURNING id, tenant, conversa_id, turno_id, memoria, nome, pergunta`,
    [MAX_RETOMADAS],
  );
  for (const t of r.rows) {
    const nome = t.nome ? `«${t.nome}»` : `"${trechoSubagente(t.pergunta, 60)}"`;
    try {
      await q(
        `INSERT INTO chat_mensagens (tenant, conversa_id, turno_id, memoria, papel, texto)
         VALUES ($1, $2, $3, $4, 'assistant', $5)`,
        [t.tenant, t.conversa_id, t.turno_id, t.memoria,
         `Atualizei o sistema no meio da tarefa ${nome} — retomei de onde ela parou; o resultado sai em seguida.`],
      );
      await q(`UPDATE conversas SET atualizado_em = now() WHERE id = $1 AND tenant = $2`, [t.conversa_id, t.tenant]);
    } catch (e) {
      log(`subagente ${t.id}: aviso de retomada falhou: ${String(e)}`);
    }
  }
  if (r.rowCount) log(`retomada: ${r.rowCount} subagente(s) interrompido(s) de volta para a fila`);
  return r.rowCount ?? 0;
}

export async function retomarFilaSubagentes(): Promise<void> {
  const { rows } = await q<ConversaSubagente>(
    `SELECT DISTINCT tenant, conversa_id AS "conversaId" FROM chat_tarefas
     WHERE tipo = 'subagente' AND status = 'na_fila' AND conversa_id IS NOT NULL`,
  );
  for (const conversa of rows) {
    const proxima = await tx(async (c) => {
      await travarConversa(c, conversa);
      return reservarProximaSubagente(c, conversa);
    });
    dispararSubagente(proxima);
  }
}

function dispararSubagente(tarefa?: SubagenteSalva): void {
  if (!tarefa) return;
  const execucao = execucoesSubagente.get(tarefa.id);
  execucoesSubagente.delete(tarefa.id);
  atividadesSubagente.set(tarefa.id, { desde: new Date(), ultimaGravacao: 0, gravacao: Promise.resolve() });
  void rodarSubagente(tarefa, execucao)
    .catch((e) => {
      log(`subagente ${tarefa.id}: falha ao preparar ou publicar: ${String(e)}`);
      return fecharSubagente(tarefa, { status: "falhou", resposta: "", aviso: FALHA_PUBLICACAO }, null);
    })
    .finally(() => atividadesSubagente.delete(tarefa.id))
    .then(dispararSubagente)
    .catch((e) => log(`subagente ${tarefa.id}: falha ao fechar tarefa: ${String(e)}`));
}

async function rodarSubagente(
  tarefa: SubagenteSalva,
  execucao?: ExecucaoSubagente,
): Promise<SubagenteSalva | undefined> {
  const { id, tenant, conversaId } = tarefa;
  const controle = new AbortController();
  controles.set(id, controle);
  let resultado: ResultadoSubagente;
  let preparada = execucao;
  try {
    /* A reserva pode ter sido cancelada entre o COMMIT e o disparo. */
    const ativa = await tx(async (c) => {
      await travarConversa(c, tarefa);
      return c.query(
        `SELECT 1 FROM chat_tarefas WHERE id = $1 AND tenant = $2 AND conversa_id = $3
         AND tipo = 'subagente' AND status = 'rodando'`,
        [id, tenant, conversaId],
      );
    });
    if (!ativa.rowCount) return;
    preparada ??= await reconstruirExecucaoSubagente(tarefa);
    if (controle.signal.aborted) {
      resultado = { status: "cancelado", resposta: "", aviso: null };
    } else {
      const resp = await preparada.executar(controle.signal, id);
      /* v3.113 (T080): resposta de reserva (turno que terminou sem texto) não é sucesso. */
      resultado = { status: resp.sem_resposta ? "falhou" : "terminou", resposta: resp.resposta, aviso: resp.aviso, detalhes: resp };
    }
  } catch (e) {
    if (!preparada && !controle.signal.aborted) throw e;
    resultado = { status: "falhou", resposta: "", aviso: String((e as Error)?.message ?? e) };
  } finally {
    controles.delete(id);
    const atividade = atividadesSubagente.get(id);
    if (atividade) gravarAtividadeSubagente(id, atividade);
  }
  if (controle.signal.aborted) {
    resultado = { ...resultado, status: "cancelado", aviso: "A tarefa foi cancelada pelo usuário." };
  }
  if (preparada && !(await preparada.turnoGravado)) throw new Error("o turno principal não foi gravado");

  const resumo = preparada ? await preparada.resumir(resultado) : "Cancelei a tarefa em andamento.";
  /* v3.113 (T087): a conversa (e o histórico do principal) recebe a resposta COMPLETA do
     subagente; o resumo de 1–2 frases fica guardado só para a voz do fone. */
  const texto = preparada ? textoDoFecho(resultado, resumo) : resumo;
  return fecharSubagente(tarefa, resultado, texto, preparada?.resumoNaVoz ? mascararTexto(resumo) : null);
}

/** v3.113 (T087+T083): texto publicado no fecho — a resposta inteira do subagente (quando
 *  terminou) e, embaixo, a linha factual do que ele entregou (anexos e telas com id).
 *  O corpo passa por mascararTexto (segredo que o modelo escreveu não vai para a conversa);
 *  a linha `[entregou: …]` fica FORA da máscara de propósito: o id do anexo é hexadecimal de
 *  24 caracteres e tem cara de segredo — mascarado, nem o dono nem o principal leem o arquivo. */
function textoDoFecho(resultado: ResultadoSubagente, resumo: string): string {
  const entrega = linhaEntregaFecho(resultado.detalhes?.anexos, resultado.detalhes?.telas);
  const completa = String(resultado.resposta ?? "").trim();
  /* v3.115 — quando o turno falhou DEPOIS de ferramenta, a conversa recebe o que o subagente
     já tinha achado (o texto parcial é o mesmo que o principal antigo mostrava) + o resumo do
     motivo. Antes o fecho escondia o achado e mostrava só a frase de falha. */
  const achado = resultado.status !== "terminou" && (resultado.detalhes?.ferramentas?.length ?? 0) > 0 ? completa : "";
  const base = mascararTexto(
    resultado.status === "terminou" ? (completa || resumo) : achado ? `${achado}\n\n${resumo}` : resumo,
  );
  return entrega ? `${base}\n\n${entrega}` : base;
}

/** v3.129.0 — o texto de UM fecho para o grupo do anúncio: uma tarefa só devolve o texto
 *  dela mesma; duas ou mais saem com o nome de cada uma por cima, separadas por uma linha. */
function textoDoGrupo(membros: { nome: string | null; texto: string }[]): string {
  if (membros.length === 1) return membros[0].texto;
  return membros
    .map((m, i) => `**${(m.nome ?? "").trim() || `Tarefa ${i + 1}`}**\n\n${m.texto}`)
    .join("\n\n---\n\n");
}

async function fecharSubagente(
  tarefa: SubagenteSalva,
  resultado: ResultadoSubagente,
  texto: string | null,
  resumoVoz: string | null = null,
): Promise<SubagenteSalva | undefined> {
  return tx(async (c) => {
    await travarConversa(c, tarefa);
    if (await registrarFechoSubagente(c, tarefa, "rodando", resultado, texto, resumoVoz)) {
      return reservarProximaSubagente(c, tarefa);
    }
  });
}

async function registrarFechoSubagente(
  c: PoolClient,
  tarefa: ConversaSubagente & Pick<SubagenteSalva, "id" | "turnoId" | "memoria">,
  estadoAnterior: "rodando" | "na_fila",
  resultado: ResultadoSubagente,
  texto: string | null,
  resumoVoz: string | null = null,
): Promise<boolean> {
  const detalhes = resultado.detalhes;
  const ferramentas = JSON.stringify(detalhes?.ferramentas ?? []);
  const r = await c.query<{ grupo: string | null }>(
    `UPDATE chat_tarefas SET status = $2, parcial = $3, aviso = $4, atualizado_em = now(),
       terminado_em = clock_timestamp(), ferramentas = $8::jsonb,
       texto_fecho = COALESCE($9, texto_fecho), resumo_voz_fecho = COALESCE($10, resumo_voz_fecho),
       retrato = NULL
     WHERE id = $1 AND tenant = $5 AND conversa_id = $6 AND tipo = 'subagente' AND status = $7
     RETURNING grupo_fecho::text AS grupo`,
    [tarefa.id, resultado.status, resultado.resposta, resultado.aviso, tarefa.tenant, tarefa.conversaId, estadoAnterior, ferramentas, texto, resumoVoz],
  );
  if (!r.rowCount) return false;
  if (texto !== null) {
    /* v3.129.0 — grupo do anúncio no TEXTO: as tarefas do mesmo `grupo_fecho` seguram a
       mensagem até a última terminar e então sai UMA só, com o resultado de cada uma.
       Cancelamento sai na hora (é recado de gestão, não resultado) e tarefa sem grupo é
       como sempre foi: cada uma publica o seu texto assim que termina. */
    const grupo = r.rows[0]?.grupo ?? null;
    const ehResultado = resultado.status === "terminou" || resultado.status === "falhou";
    if (grupo && ehResultado) {
      const { rows: [aberto] } = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM chat_tarefas
         WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND grupo_fecho = $3
           AND status IN ('rodando', 'na_fila')`,
        [tarefa.tenant, tarefa.conversaId, grupo],
      );
      if (aberto && aberto.n > 0) return true;
      const pendente = await resultadoDoGrupo(c, tarefa, grupo);
      if (pendente) { texto = pendente.texto; tarefa = { ...tarefa, id: pendente.id }; }
      resumoVoz = null;
    }
    /* v3.109 — o fecho leva os detalhes da execução para o histórico.
       v3.113 (T087) — o texto é a resposta completa; o resumo curto (voz) vai em `resumo_voz`. */
    const custo = detalhes?.custo ? JSON.stringify({ ...detalhes.custo, ms: detalhes.ms }) : null;
    const mensagem = await c.query(
      `INSERT INTO chat_mensagens (
         tenant, conversa_id, turno_id, memoria, papel, texto, tarefa_subagente_id,
         rastro, ferramentas, fontes, telas, anexos, raciocinio, custo, provedor, modelo, resumo_voz
       ) VALUES (
         $1, $2, $3, $4, 'assistant', $5, $6,
         $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12, $13::jsonb, $14, $15, $16
       )
       ON CONFLICT (tarefa_subagente_id) WHERE tarefa_subagente_id IS NOT NULL DO NOTHING`,
      [
        tarefa.tenant, tarefa.conversaId, tarefa.turnoId, tarefa.memoria, texto, tarefa.id,
        JSON.stringify(detalhes?.rastro ?? []), ferramentas,
        JSON.stringify(detalhes?.fontes ?? []), JSON.stringify(detalhes?.telas ?? []), JSON.stringify(detalhes?.anexos ?? []),
        detalhes?.raciocinio || null, custo, detalhes?.provedor ?? null, detalhes?.modelo ?? "",
        resumoVoz || null,
      ],
    );
    if (mensagem.rowCount) {
      await c.query(`UPDATE conversas SET atualizado_em = now() WHERE id = $1 AND tenant = $2`, [tarefa.conversaId, tarefa.tenant]);
    }
    /* cancelar a última tarefa aberta de um grupo: o resultado das que já terminaram
       estava segurado — publica agora, numa mensagem só. */
    if (grupo && !ehResultado) {
      const pendente = await resultadoDoGrupo(c, tarefa, grupo);
      if (pendente) {
        await c.query(
          `INSERT INTO chat_mensagens (
             tenant, conversa_id, turno_id, memoria, papel, texto, tarefa_subagente_id
           ) VALUES ($1, $2, $3, $4, 'assistant', $5, $6)
           ON CONFLICT (tarefa_subagente_id) WHERE tarefa_subagente_id IS NOT NULL DO NOTHING`,
          [tarefa.tenant, tarefa.conversaId, tarefa.turnoId, tarefa.memoria, pendente.texto, pendente.id],
        );
        await c.query(`UPDATE conversas SET atualizado_em = now() WHERE id = $1 AND tenant = $2`, [tarefa.conversaId, tarefa.tenant]);
      }
    }
  }
  return true;
}

/** v3.129.0 — texto único do grupo do anúncio quando ele já fechou (nenhuma tarefa aberta).
 *  Devolve null quando ainda há tarefa aberta, quando o resultado já foi publicado ou
 *  quando o grupo não tem resultado nenhum (só cancelamentos). */
async function resultadoDoGrupo(
  c: PoolClient,
  tarefa: { tenant: string; conversaId: number | string },
  grupo: string,
): Promise<{ id: string; texto: string } | null> {
  const { rows: [aberto] } = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM chat_tarefas
     WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND grupo_fecho = $3
       AND status IN ('rodando', 'na_fila')`,
    [tarefa.tenant, tarefa.conversaId, grupo],
  );
  if (aberto && aberto.n > 0) return null;
  const { rows: [ja] } = await c.query(
    `SELECT 1 FROM chat_mensagens m JOIN chat_tarefas t ON t.id = m.tarefa_subagente_id
     WHERE m.tenant = $1 AND m.conversa_id = $2 AND t.grupo_fecho = $3
       AND t.status IN ('terminou', 'falhou')`,
    [tarefa.tenant, tarefa.conversaId, grupo],
  );
  if (ja) return null;
  const { rows: membros } = await c.query<{ id: string; nome: string | null; texto: string }>(
    `SELECT id, nome, texto_fecho AS texto FROM chat_tarefas
     WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND grupo_fecho = $3
       AND status IN ('terminou', 'falhou') AND texto_fecho IS NOT NULL
     ORDER BY ordem, id`,
    [tarefa.tenant, tarefa.conversaId, grupo],
  );
  if (!membros.length) return null;
  return { id: membros[membros.length - 1].id, texto: textoDoGrupo(membros) };
}

export async function consultarFechoVoz(
  u: Usuario,
  opts: { conversaId: number; depoisDe: string | null; tenant?: string | null },
) {
  if (opts.depoisDe !== null && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(opts.depoisDe)) {
    throw erro422("depois_de precisa ser um UUID de tarefa");
  }
  const tenant = tenantFor(u, opts.tenant ?? null);
  const conversa = await q(`SELECT id FROM conversas WHERE id = $1 AND tenant = $2`, [opts.conversaId, tenant]);
  if (!conversa.rowCount) throw erro404("conversa não encontrada");
  if (opts.depoisDe !== null) {
    const cursor = await q(
      `SELECT id FROM chat_tarefas WHERE id = $1 AND tenant = $2 AND conversa_id = $3 AND tipo = 'subagente'`,
      [opts.depoisDe, tenant, opts.conversaId],
    );
    if (!cursor.rowCount) throw erro404("tarefa de voz não encontrada");
  }
  /* v3.113 (T077/T087): o cursor anda pela hora de conclusão (`terminado_em`) — a fila pode
     ser reordenada por `subagente_mover` depois de um fecho já entregue; e a voz fala o
     resumo curto (`resumo_voz`), não a resposta completa publicada na conversa.
     v3.120.5: devolve a JANELA depois do cursor (concluídas + as ainda na fila/rodando), não
     só a próxima — o principal decide se elas saem juntas num anúncio só. */
  const { rows } = await q<{ id: string; status: string; instrucao: string; texto: string | null; provedor: string; modelo: string; grupo: string | null }>(
    `WITH ant AS (
       SELECT terminado_em FROM chat_tarefas
       WHERE id = $3 AND tenant = $2 AND conversa_id = $1 AND tipo = 'subagente'
     )
     SELECT t.id, t.status, t.pergunta AS instrucao,
            COALESCE(NULLIF(t.resumo_voz_fecho, ''), NULLIF(m.resumo_voz, ''), t.texto_fecho, m.texto) AS texto,
            t.provedor, t.modelo,
            t.grupo_fecho AS grupo
     FROM chat_tarefas t
     LEFT JOIN chat_mensagens m
       ON m.tarefa_subagente_id = t.id AND m.tenant = t.tenant AND m.conversa_id = t.conversa_id
     WHERE t.tenant = $2 AND t.conversa_id = $1 AND t.tipo = 'subagente'
       AND ($3::text IS NULL
         OR (t.id <> $3::text AND (NOT EXISTS (SELECT 1 FROM ant)
           OR (SELECT terminado_em FROM ant) IS NULL
           OR t.terminado_em IS NULL
           OR (t.terminado_em, t.id) > ((SELECT terminado_em FROM ant), $3::text))))
     ORDER BY (t.terminado_em IS NULL), t.terminado_em, t.ordem, t.id
     LIMIT 12`,
    [opts.conversaId, tenant, opts.depoisDe],
  );
  const ehFinal = (status: string) => status === "terminou" || status === "falhou" || status === "cancelado";
  const pendentes = rows.filter((r) => !ehFinal(r.status));
  const feitos = rows.filter((r) => ehFinal(r.status));
  /* v3.122.1: todas as tarefas de voz ainda abertas nesta conversa (rodando ou na fila),
     fora da janela do cursor. O cliente usa esta lista para soltar id fantasma: tarefa
     local que o servidor já não tem (linha terminada limpa no boot, aba restaurada) cujo
     fecho nunca vai chegar. */
  const abertas = await q<{ id: string }>(
    `SELECT id FROM chat_tarefas
     WHERE tenant = $1 AND conversa_id = $2 AND tipo = 'subagente' AND status IN ('rodando', 'na_fila')`,
    [tenant, opts.conversaId],
  );
  const continuam = abertas.rows.map((r) => r.id);
  if (!feitos.length) {
    return { estado: "aguardando", tarefa_id: pendentes[0]?.id ?? null, texto: null, pendentes: continuam };
  }
  const simples = (r: { id: string; status: string; texto: string | null }) => ({
    estado: r.status === "terminou" && r.texto !== null ? "pronto" : "erro",
    tarefa_id: r.id,
    texto: r.texto ?? FALHA_PUBLICACAO,
    pendentes: continuam,
  });
  if (feitos.length === 1 && !pendentes.length) return simples(feitos[0]);
  /* v3.120.5: duas ou mais na janela (ou uma pronta e outras ainda na fila) — o principal
     avalia se são o mesmo trabalho e, se for, espera todas e fala um resumo só. */
  const decisao = await decidirJuntarFechos(tenant, Boolean(u.operador), feitos, pendentes);
  if (!decisao.juntar) return simples(feitos[0]);
  if (pendentes.length) {
    return { estado: "aguardando", tarefa_id: feitos[0].id, texto: null, juntando: true, pendentes: continuam };
  }
  const resumo = decisao.resumo?.trim();
  if (!resumo) return simples(feitos[0]);
  return {
    estado: feitos.some((f) => f.status === "terminou") ? "pronto" : "erro",
    tarefa_id: feitos[feitos.length - 1].id,
    ids: feitos.map((f) => f.id),
    texto: resumo,
    juntou: true,
    pendentes: continuam,
  };
}

const cacheJuntar = new Map<string, { ate: number; juntar: boolean; resumo: string | null }>();

async function decidirJuntarFechos(
  tenant: string,
  operador: boolean,
  feitos: { id: string; status: string; instrucao: string; texto: string | null; provedor: string; modelo: string; grupo: string | null }[],
  pendentes: { id: string; status: string; instrucao: string; grupo: string | null }[],
): Promise<{ juntar: boolean; resumo: string | null }> {
  const chave = [
    feitos.map((f) => `${f.id}:${f.status}:${f.grupo ?? ""}`).join(","),
    pendentes.map((p) => `${p.id}:${p.status}:${p.grupo ?? ""}`).join(","),
  ].join("|");
  const agora = Date.now();
  const guardado = cacheJuntar.get(chave);
  if (guardado && guardado.ate > agora) return guardado;
  let decisao = { juntar: false, resumo: null as string | null };
  try {
    decisao = await decidirFechosJuntos(tenant, operador, {
      provedor: feitos[0]?.provedor,
      modelo: feitos[0]?.modelo,
      feitos: feitos.map((f) => ({ instrucao: f.instrucao, estado: f.status, texto: f.texto ?? "", juntoNaEntrada: Boolean(f.grupo) })),
      pendentes: pendentes.map((p) => ({ instrucao: p.instrucao, estado: p.status, juntoNaEntrada: Boolean(p.grupo) })),
    });
  } catch (e) {
    log(`fecho: decisão de juntar falhou: ${String(e)}`);
  }
  for (const [k, v] of cacheJuntar) if (v.ate <= agora) cacheJuntar.delete(k);
  cacheJuntar.set(chave, { ...decisao, ate: agora + (pendentes.length ? 60_000 : 15_000) });
  return decisao;
}

/* ---- consultas (Task 3) — SQL mora no domínio, não em app.ts ---- */

export async function listarTarefas(u: Usuario, opts: { memoria: string; tenant?: string | null; conversaId?: number | null }) {
  /* v3.97 (T072): a tarefa é de uma CONVERSA, não da gaveta. Sem o filtro, abrir a conversa B
     adotava a tarefa da conversa A (era o turno fantasma na tela). `conversa_id` vai sempre na
     resposta; o filtro só entra quando pedido — chamada antiga sem o parâmetro não muda. */
  const conversaId = opts.conversaId ?? null;
  const r = conversaId !== null
    ? await q(
        `SELECT id, pergunta, status, parcial, conversa_id, criado_em, atualizado_em FROM chat_tarefas
         WHERE tenant = $1 AND memoria = $2 AND tipo = 'chat' AND status = 'rodando' AND conversa_id = $3 ORDER BY criado_em`,
        [tenantFor(u, opts.tenant ?? null), opts.memoria, conversaId],
      )
    : await q(
        `SELECT id, pergunta, status, parcial, conversa_id, criado_em, atualizado_em FROM chat_tarefas
         WHERE tenant = $1 AND memoria = $2 AND tipo = 'chat' AND status = 'rodando' ORDER BY criado_em`,
        [tenantFor(u, opts.tenant ?? null), opts.memoria],
      );
  return { tarefas: r.rows };
}

export async function verTarefa(u: Usuario, id: string, tenantArg?: string | null) {
  /* filtro por tenant OBRIGATÓRIO: id só é 404 se não existir OU pertencer a outro
   * tenant — senão vazaria `parcial` entre tenants no reanexar. */
  const r = await q(
    `SELECT t.*, (
       SELECT s.id FROM chat_tarefas s
       WHERE s.tenant = t.tenant AND s.conversa_id = t.conversa_id AND s.turno_id = t.turno_id AND s.tipo = 'subagente'
       ORDER BY s.criado_em, s.id LIMIT 1
     ) AS tarefa_id,
     /* v3.138 — um turno pode delegar mais de uma: o reanexar recebe todas, não só a 1ª. */
     (
       SELECT coalesce(array_agg(s.id ORDER BY s.criado_em, s.id), '{}'::text[])
       FROM chat_tarefas s
       WHERE s.tenant = t.tenant AND s.conversa_id = t.conversa_id AND s.turno_id = t.turno_id AND s.tipo = 'subagente'
         AND s.status IN ('rodando', 'na_fila')
     ) AS tarefa_ids
     FROM chat_tarefas t WHERE t.id = $1 AND t.tenant = $2 AND t.tipo = 'chat'`,
    [id, tenantFor(u, tenantArg ?? null)],
  );
  return r.rows[0] ?? null;
}

/** Executa a tarefa: upsert de parcial a cada delta; responderChat já grava
 *  chat_mensagens no fim (provider.ts:750) — aqui só fechamos a tarefa.
 *  `tenant: t.tenant` (o da linha): operador criou para outro tenant → o arg é
 *  reaplicado via tenantFor; login comum ignora arg e cai no próprio (== linha). */
export async function rodarTarefa(id: string, u: Usuario): Promise<void> {
  let parcial = "";
  /* writes de parcial em cadeia: `void q()` solto por delta pode chegar fora de
   * ordem e UMA gravação atrasada pode amassar o UPDATE final (parcial de meio de
   * rodada > resposta completa). A fila promise serializa; o `await grava` antes do
   * UPDATE terminou dreneia tudo que ficou para trás. */
  let grava = Promise.resolve();
  /* v3.119.3: trilha em andamento espelhada no banco — o stream religado (recarregar a
     página no meio do turno) devolve o rastro já feito, não só o parcial. */
  let rastroVivo = "";
  const espelharRastro = (r: unknown[]) => {
    const json = JSON.stringify(r ?? []);
    if (json === rastroVivo) return;
    rastroVivo = json;
    grava = grava
      .then(async () => {
        await q(`UPDATE chat_tarefas SET rastro = $1::jsonb WHERE id = $2`, [json, id]);
      })
      .catch((e) => log(`tarefa ${id}: espelho da trilha falhou: ${e.message}`));
  };
  const espelhar = (texto: string) => {
    grava = grava
      .then(async () => {
        await q(`UPDATE chat_tarefas SET parcial = $1, atualizado_em = now() WHERE id = $2`, [texto, id]);
      })
      .catch((e) => log(`tarefa ${id}: espelho parcial falhou: ${e.message}`));
  };
  const ctrl = new AbortController();
  controles.set(id, ctrl);
  try {
    const t = (await q(`SELECT * FROM chat_tarefas WHERE id = $1`, [id])).rows[0];
    if (!t) return;
    const resp = await responderChat(
      u,
      { pergunta: t.pergunta, memoria: t.memoria, tenant: t.tenant, provedor: String(t.provedor ?? ""), modelo: String(t.modelo ?? ""),
        conversa_id: t.conversa_id ? Number(t.conversa_id) : null,
        anexos: (t.anexos as { id: string; nome?: string; bytes?: number }[] | null) ?? [] },
      (e) => {
        if (e.tipo === "delta") {
          parcial += String(e.texto ?? "");
          espelhar(parcial);
        } else if (e.tipo === "narracao_viva") {
          /* v3.73.2: o texto da resposta ANDA na linha viva da trilha (redesign v3.72).
             O espelho é o retrato do que a pessoa está LENDO agora — sem ele, quem
             reanexa no meio de uma rodada longa não vê parcial nenhum. `mover_resposta`
             reescreve os mesmos caracteres em `parcial` (replace, não append). */
          parcial += String(e.texto ?? "");
          espelhar(parcial);
        } else if (e.tipo === "mover_resposta") {
          /* v3.72: o texto da resposta nasce na TRILHA (narracao_viva) e so entra na bolha
             quando a rodada fecha sem ferramenta. Como a linha viva ja foi espelhada
             pedaço a pedaço acima, aqui o espelho REPOSIÇÃO (não append): os mesmos
             caracteres, agora escritos como resposta da bolha — sem duplicar. */
          parcial = String(e.texto ?? "");
          espelhar(parcial);
        } else if (e.tipo === "descartar" || e.tipo === "fala") {
          parcial = "";
          /* o rascunho da rodada (que agora e FALA fixa na tela, v3.8) tem que sumir do
           * espelho tambem, senao quem reanexar nesse intervalo replaya rascunho + resposta */
          espelhar("");
        }
        notificarTarefa(id, e); // barril (Task 4) — ao vivo, independente do banco
      },
      /* v3.18 (T001): o "parar" derruba a chamada do provider em curso
         v3.42: `falas` drena a fala que chegou no meio — o modelo vê antes da rodada seguinte */
      { sinal: ctrl.signal, falas: () => drenarFalas(id), turnoId: id, aoRastro: (r) => espelharRastro(r) },
    );
    await grava; // drena a fila ANTES do UPDATE final (ver nota acima)
    await q(
      `UPDATE chat_tarefas SET status = 'terminou', parcial = $1, ferramentas = $2::jsonb, aviso = $3,
        telas = $4::jsonb, anexos = $5::jsonb, conversa_id = $6, turno_id = $7::text::uuid,
        rastro = $8::jsonb, atualizado_em = now()
       WHERE id = $7`,
      [resp.resposta, JSON.stringify(resp.ferramentas ?? []), resp.aviso ?? null,
       JSON.stringify(resp.telas ?? []), JSON.stringify(resp.anexos ?? []), resp.conversa_id, id,
       JSON.stringify(resp.rastro ?? [])],
    );
    notificarTarefa(id, { tipo: "fim", dados: resp });
    /* v3.18 (T016): primeira troca de uma gaveta nomeada ganha título automático —
       nunca bloqueia nem derruba a resposta (gerarTituloAutomatico engole os próprios erros). */
    if (!resp.cancelada) {
      void gerarTituloAutomatico({ tenant: t.tenant, memoria: t.memoria, pergunta: t.pergunta, resposta: String(resp.resposta ?? "") })
        .catch((e) => log(`tarefa ${id}: titulo automatico falhou: ${String(e)}`));
    }
  } catch (e) {
    await grava;
    await q(
      `UPDATE chat_tarefas SET status = 'falhou', aviso = $1, atualizado_em = now() WHERE id = $2`,
      [String((e as Error).message ?? "a tarefa falhou"), id],
    ).catch(() => {});
    notificarTarefa(id, { tipo: "erro", detalhe: String((e as Error).message ?? "a tarefa falhou") });
  } finally {
    controles.delete(id);
    falasVivas.delete(id);
  }
}
