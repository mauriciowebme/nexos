/** v3.122.3 — o ENDEREÇO carrega a tela e, no chat, a CONVERSA aberta.
 *
 *  `#/chat` · `#/chat/123` · `#/chat/novo`
 *
 *  Antes o hash tinha só a tela: no F5 o chat caía sempre na conversa mais recente da
 *  gaveta — quem estava noutra (ou numa conversa nova, ainda sem id) via outra conversa
 *  abrir. Agora a conversa mora no endereço, como a tela já morava (v3.27): F5 fica na
 *  mesma, o link é copiável e cada aba tem o seu.
 *
 *  Módulo puro (sem React, sem DOM) — provado em `npm run test:conversa`.
 */
export type RotaLida = {
  /** tela do endereço, já com os nomes antigos traduzidos (buscar/fila/jobs → arquivos) */
  vista: string | null;
  /** id da conversa aberta, quando o endereço traz um */
  conversa: number | null;
  /** `#/chat/novo` — conversa nova, ainda sem id (rascunho) */
  novo: boolean;
};

const VISTAS = ["chat", "maquinas", "mcp", "habilidades", "buscar", "jobs", "gavetas", "config", "arquivos", "editor"];

export function lerEndereco(hash: string): RotaLida {
  const bruto = String(hash ?? "").replace(/^#\/?/, "").trim();
  const [cabeca, ...resto] = bruto.split("/");
  if (cabeca === "chat" && resto.length) {
    const alvo = resto.join("/").trim();
    if (alvo === "novo") return { vista: "chat", conversa: null, novo: true };
    const n = Number(alvo);
    if (Number.isInteger(n) && n > 0) return { vista: "chat", conversa: n, novo: false };
    /* lixo depois de /chat: é o chat, sem conversa escolhida */
    return { vista: "chat", conversa: null, novo: false };
  }
  /* v3.48 (T050) — Buscar e Fila viraram abas de Arquivos: link salvo cai na tela nova */
  if (cabeca === "buscar" || cabeca === "fila" || cabeca === "jobs") return { vista: "arquivos", conversa: null, novo: false };
  /* v3.98: a tela Painel deixou de existir — link antigo cai no Chat */
  if (cabeca === "painel") return { vista: "chat", conversa: null, novo: false };
  return { vista: VISTAS.includes(cabeca) ? cabeca : null, conversa: null, novo: false };
}

/** o endereço que representa este estado (tela + conversa aberta, no chat). */
export function enderecoDe(vista: string, conversa: number | null, novo: boolean): string {
  if (vista !== "chat") return `#/${vista}`;
  if (novo) return "#/chat/novo";
  return conversa ? `#/chat/${conversa}` : "#/chat";
}
