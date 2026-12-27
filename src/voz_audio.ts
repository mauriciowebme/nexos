/** Cliente de voz do motor Python do Nexos. */
import { consultarSaudeEmbedder, postEmbedder } from "./embed";
import { erro422, erro503 } from "./errors";

type EstadoVoz = { stt: boolean; tts: boolean };
type RespostaFala = { audio_base64: string; mime: string };

export const LIMITE_AUDIO_VOZ = 2 * 1024 * 1024;
export const LIMITE_BASE64_VOZ = 4 * Math.ceil(LIMITE_AUDIO_VOZ / 3);
export const LIMITE_TEXTO_VOZ = 5000;

const PRAZO_MS = { stt: 120_000, tts: 60_000 };
let estado: EstadoVoz = { stt: false, tts: false };

export function vozDisponivel(): EstadoVoz {
  return estado;
}

export async function detectarVoz(): Promise<EstadoVoz> {
  try {
    const { voz } = await consultarSaudeEmbedder();
    estado = { stt: voz?.stt === true, tts: voz?.tts === true };
  } catch {
    estado = { stt: false, tts: false };
  }
  return estado;
}

async function chamar<T>(motor: keyof EstadoVoz, corpo: object): Promise<T> {
  if (!vozDisponivel()[motor] && !(await detectarVoz())[motor]) {
    throw erro503("voz do servidor desligada");
  }
  let resposta: Response;
  let dados: T & { detail?: unknown };
  const operacao = motor === "stt" ? "transcrição" : "síntese de voz";
  try {
    resposta = await postEmbedder(`/${motor}`, corpo, PRAZO_MS[motor]);
    dados = (await resposta.json()) as typeof dados;
  } catch (e) {
    const nome = (e as Error).name;
    if (nome === "TimeoutError" || nome === "AbortError") {
      throw erro503(`tempo limite da ${operacao} excedido`);
    }
    throw erro503(`voz do servidor indisponível durante a ${operacao}`);
  }
  const detalhe = typeof dados?.detail === "string" ? dados.detail : undefined;
  if (resposta.status === 422) throw erro422(detalhe ?? `entrada inválida para ${operacao}`);
  if (!resposta.ok) throw erro503(detalhe ?? "voz do servidor indisponível");
  return dados;
}

export async function transcreverAudio(buf: Buffer): Promise<string> {
  const { texto } = await chamar<{ texto: string }>("stt", { audio_base64: buf.toString("base64") });
  return texto;
}

/** Liga/desliga o serviço central de voz no embedder (quente, sem reiniciar). */
export async function definirGatewayVoz(
  url: string,
): Promise<{ gateway: string | null; stt: boolean; tts: boolean }> {
  let resposta: Response;
  let dados: { gateway?: string | null; stt?: boolean; tts?: boolean; detail?: string };
  try {
    resposta = await postEmbedder("/voz/gateway", { url }, 10_000);
    dados = await resposta.json();
  } catch {
    throw erro503("voz do servidor indisponível durante o ajuste do gateway");
  }
  if (resposta.status === 422) throw erro422(dados?.detail ?? "URL inválida para o gateway de voz");
  if (!resposta.ok) throw erro503(dados?.detail ?? "voz do servidor indisponível");
  estado = { stt: dados.stt === true, tts: dados.tts === true };
  return { gateway: dados.gateway ?? null, stt: estado.stt, tts: estado.tts };
}

export async function falarTexto(texto: string): Promise<{ audio: Buffer; mime: string }> {
  const { audio_base64, mime } = await chamar<RespostaFala>("tts", { texto });
  return { audio: Buffer.from(audio_base64, "base64"), mime };
}
