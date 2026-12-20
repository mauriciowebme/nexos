/** Cliente do embedder (processo Python filho): textos -> strings de vetor. */
import { CONFIG, log } from "./config";

type RespostaEmbed = { dim: number; vectors: string[]; ms: number };
type SaudeEmbedder = { dim?: number; ocr?: boolean; voz?: { stt?: boolean; tts?: boolean } };

let dimConhecida = 0;
let disponivel = false;

export function embedderDisponivel(): boolean {
  return disponivel;
}

export function embedderDim(): number {
  return dimConhecida;
}

export function postEmbedder(rota: string, corpo: unknown, timeoutMs: number): Promise<Response> {
  return fetch(`${CONFIG.embedderUrl}${rota}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function consultarSaudeEmbedder(timeoutMs = 5000): Promise<SaudeEmbedder> {
  const r = await fetch(`${CONFIG.embedderUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`embedder HTTP ${r.status}`);
  return (await r.json()) as SaudeEmbedder;
}

/** Espera o embedder responder /health (modelo carregado). */
export async function esperarEmbedder(tentativas = 120, intervalo = 2000): Promise<boolean> {
  for (let i = 1; i <= tentativas; i++) {
    try {
      const j = await consultarSaudeEmbedder(3000);
      dimConhecida = Number(j.dim ?? 0);
      disponivel = true;
      log(`embedder pronto (dim=${dimConhecida})`);
      return true;
    } catch {
      /* ainda subindo */
    }
    if (i % 10 === 0) log(`aguardando embedder (${i}/${tentativas})`);
    await new Promise((r) => setTimeout(r, intervalo));
  }
  disponivel = false;
  return false;
}

export async function marcarEmbedder(ok: boolean): Promise<void> {
  disponivel = ok;
  if (!ok) return;
  try {
    const j = await consultarSaudeEmbedder(3000);
    dimConhecida = Number(j.dim ?? dimConhecida);
  } catch {
    /* ignore */
  }
}

/** Gera os literais de vetor para N textos. */
export async function embedTexts(texts: string[]): Promise<string[]> {
  if (!texts.length) return [];
  const corpo = { texts };
  let ultimo: unknown = null;
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    try {
      // 500 palavras em CPU levam ~6s; 256 textos podem levar minutos
      const r = await postEmbedder("/embed", corpo, 20 * 60 * 1000);
      if (!r.ok) throw new Error(`embedder HTTP ${r.status}`);
      const j = (await r.json()) as RespostaEmbed;
      if (Number(j.dim)) dimConhecida = Number(j.dim);
      disponivel = true;
      if (!j.vectors || j.vectors.length !== texts.length) {
        throw new Error(`embedder devolveu ${j.vectors?.length} vetores para ${texts.length} textos`);
      }
      return j.vectors;
    } catch (e) {
      ultimo = e;
      log(`embed falhou (tentativa ${tentativa}/3): ${(e as Error).message}`);
      await new Promise((r2) => setTimeout(r2, 1500 * tentativa));
    }
  }
  disponivel = false;
  throw new Error(`embedder indisponivel: ${(ultimo as Error)?.message ?? ultimo}`);
}

export async function embedUm(texto: string): Promise<string> {
  const [v] = await embedTexts([texto]);
  return v;
}
