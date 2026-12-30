/** v3.135 — a data de hoje no prompt do agente.
 *
 *  O agente não tinha como saber que dia é hoje: nenhuma ferramenta de data/hora e nada no
 *  prompt. O padrão da casa (igual ao Hermes) é a DATA no prompt do sistema e a hora exata
 *  só por ferramenta: o prompt fica idêntico o dia inteiro e não estraga o cache do prefixo.
 *  O fuso vem de NEXOS_FUSO (padrão America/Sao_Paulo) e vai junto, para o modelo não ter
 *  que adivinhar o deslocamento.
 */
import { CONFIG } from "./config";

let fmtData: Intl.DateTimeFormat | null = null;
let fmtFuso: Intl.DateTimeFormat | null = null;
let fusoEmUso = "";

function formatadores(fuso: string): { data: Intl.DateTimeFormat; fuso: Intl.DateTimeFormat } {
  if (!fmtData || !fmtFuso || fusoEmUso !== fuso) {
    fmtData = new Intl.DateTimeFormat("pt-BR", { timeZone: fuso, dateStyle: "full" });
    fmtFuso = new Intl.DateTimeFormat("en-US", { timeZone: fuso, timeZoneName: "longOffset" });
    fusoEmUso = fuso;
  }
  return { data: fmtData, fuso: fmtFuso! };
}

/** "Agora: quarta-feira, 30 de dezembro de 2026 (America/Sao_Paulo, UTC-03:00). Vale esta
 *  data, mesmo que mensagens anteriores falem de outro dia."
 *
 *  A frase de reforço é fixa (só a data muda na virada do dia): o modelo tende a dar mais
 *  peso ao texto antigo da conversa ("hoje eu fiz X") — o mesmo cuidado do Hermes
 *  ("trust this over the start date"). Texto constante ⇒ não estraga o cache do prefixo. */
export const REFORCO_DATA = "Vale esta data, mesmo que mensagens anteriores falem de outro dia.";
export function linhaAgora(agora: Date = new Date()): string {
  let fuso = CONFIG.fuso;
  try {
    const f = formatadores(fuso);
    const data = f.data.format(agora);
    const off = (f.fuso.formatToParts(agora).find((p) => p.type === "timeZoneName")?.value ?? "GMT+00:00")
      .replace(/^GMT/, "UTC");
    return `Agora: ${data} (${fuso}, ${off}). ${REFORCO_DATA}`;
  } catch {
    /* fuso inválido no env: UTC em vez de derrubar o turno */
    fuso = "UTC";
    const f = formatadores(fuso);
    const data = f.data.format(agora);
    const off = (f.fuso.formatToParts(agora).find((p) => p.type === "timeZoneName")?.value ?? "GMT+00:00")
      .replace(/^GMT/, "UTC");
    return `Agora: ${data} (${fuso}, ${off}). ${REFORCO_DATA}`;
  }
}
