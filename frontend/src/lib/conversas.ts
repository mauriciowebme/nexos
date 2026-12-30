/** v3.81 — conversas no cliente: a lista lateral, abrir, criar, renomear e arquivar.
 *  A conversa é do servidor (id); a gaveta aqui é só o recorte de documentos. */
import { del, get, patch, post, qs } from "../services/api";

export type ConversaMeta = {
  id: number;
  titulo: string;
  memoria: string;
  arquivada: boolean;
  compactado_ate: number | null;
  criado_em: string;
  atualizado_em: string;
  mensagens: number;
  previa: string;
  /** v3.130: respostas depois do "li até aqui" (selo verde da lista) */
  novas?: number;
  /** v3.130: "respondendo" (turno de texto) | "executando" (tarefa de fundo) | null */
  status?: "respondendo" | "executando" | null;
  /** v3.130: tarefas esperando a vez */
  fila?: number;
};

export type ListaConversas = { conversas: ConversaMeta[]; contagem: { ativas: number; arquivadas: number } };

/** v3.133: `pendentes_detalhe` traz id + nome + pergunta das tarefas rodando/na fila — é o que
 *  o cartão do rodapé mostra depois de recarregar ("Em execução · Nome curto"). */
export type FechosDaConversa = {
  depois_de: string | null;
  pendentes: string[];
  pendentes_detalhe?: { id: string; nome?: string | null; pergunta?: string | null }[];
};

export type MensagemServidor = {
  id: number;
  papel: "user" | "assistant" | string;
  texto: string;
  ferramentas?: unknown[];
  falas?: string[];
  raciocinio?: string;
  rastro?: unknown[];
  fontes?: unknown[];
  custo?: Record<string, unknown> | null;
  provedor?: string;
  modelo?: string;
  telas?: unknown[];
  anexos?: unknown[];
  /** v3.116: resumo que fecha a resposta (no fim da resposta, com o rótulo "Resumo:"; na voz, o que é falado) */
  resumo_voz?: string | null;
  quando: string;
};

export async function listarConversas(opts: {
  memoria?: string;
  busca?: string;
  arquivadas?: boolean;
  tenant?: string;
  limit?: number;
}): Promise<ListaConversas> {
  const q = qs({
    ...(opts.memoria ? { memoria: opts.memoria } : {}),
    ...(opts.busca ? { busca: opts.busca } : {}),
    ...(opts.arquivadas ? { arquivadas: "1" } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
    ...(opts.limit ? { limit: opts.limit } : {}),
  });
  return get<ListaConversas>(`/conversas${q ? "?" + q : ""}`);
}

export async function criarConversa(memoria: string, tenant?: string, titulo = ""): Promise<number> {
  const r = await post<{ id: number }>("/conversas", { memoria, titulo, ...(tenant ? { tenant } : {}) });
  return Number(r.id);
}

export async function abrirConversa(
  id: number,
  opts: { tenant?: string; limit?: number; incluirFechos?: boolean; marcarLida?: boolean } = {},
): Promise<{ conversa: ConversaMeta; mensagens: MensagemServidor[]; fechos?: FechosDaConversa }> {
  const q = qs({
    tenant: opts.tenant, limit: opts.limit, fechos: opts.incluirFechos ? "1" : undefined,
    lida: opts.marcarLida ? "1" : undefined,
  });
  return get(`/conversas/${id}${q ? "?" + q : ""}`);
}

/** v3.130: "li até aqui" — some o selo verde da conversa na lista (o servidor guarda o id
 *  da última mensagem vista; nunca volta atrás). */
export async function marcarConversaComoLida(id: number, tenant?: string): Promise<void> {
  await post(`/conversas/${id}/lida${tenant ? "?" + qs({ tenant }) : ""}`, {});
}

export async function renomearConversa(id: number, titulo: string, tenant?: string): Promise<void> {
  await patch(`/conversas/${id}${tenant ? "?" + qs({ tenant }) : ""}`, { titulo });
}

/** arquiva (não apaga): sai da lista e o histórico continua no banco */
export async function arquivarConversa(id: number, tenant?: string): Promise<void> {
  await del(`/conversas/${id}${tenant ? "?" + qs({ tenant }) : ""}`);
}
