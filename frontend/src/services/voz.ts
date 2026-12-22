import moduloCaptura from "./voz-captura.js?worker&url";

const TAXA_WAV = 16_000;
const LIMITE_TRECHO_S = 60;
const QUADROS_ANTES_DA_FALA = 10; // 200 ms
/* 700 ms: uma pausa natural no meio da frase ("qual é a previsão… de amanhã") não pode
   virar dois comandos; a OpenAI usa 500 ms e os frameworks de voz vão até 3 s. */
const QUADROS_DE_SILENCIO = 35; // 700 ms

export async function abrirMicrofone(
  contexto: AudioContext,
  receber: (amostras: Float32Array) => void,
  sinal: AbortSignal,
) {
  await contexto.audioWorklet.addModule(moduloCaptura);
  sinal.throwIfAborted();
  const fluxo = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  const faixas = fluxo.getTracks();
  try {
    sinal.throwIfAborted();
    const origem = contexto.createMediaStreamSource(fluxo);
    const captura = new AudioWorkletNode(contexto, "nexos-voz", { channelCount: 1, channelCountMode: "explicit" });
    captura.port.onmessage = ({ data }: MessageEvent<Float32Array>) => receber(data);
    // O worklet fica no grafo da saída para continuar recebendo amostras e emite silêncio.
    origem.connect(captura).connect(contexto.destination);
    return {
      ativar(ativa: boolean) {
        for (const faixa of faixas) faixa.enabled = ativa;
      },
      parar() {
        captura.port.close();
        origem.disconnect();
        captura.disconnect();
        for (const faixa of faixas) faixa.stop();
      },
    };
  } catch (erro) {
    for (const faixa of faixas) faixa.stop();
    throw erro;
  }
}

export function separarFalas(taxa: number, enviar: (wav: string) => void, limiarInicial = 0.012) {
  let limiar = limiarInicial;
  let blocos: Float32Array[] = [];
  let falando = false;
  let silencio = 0;
  let amostras = 0;

  function limpar() {
    blocos = [];
    falando = false;
    silencio = 0;
    amostras = 0;
  }

  function receber(bloco: Float32Array) {
    const energia = bloco.reduce((soma, amostra) => soma + amostra * amostra, 0) / bloco.length;
    const temSom = energia >= limiar * limiar;
    blocos.push(bloco);
    if (!falando && !temSom) {
      if (blocos.length > QUADROS_ANTES_DA_FALA) blocos.shift();
      return;
    }
    if (!falando) amostras = (blocos.length - 1) * bloco.length;
    falando = true;
    amostras += bloco.length;
    silencio = temSom ? 0 : silencio + 1;
    if (silencio < QUADROS_DE_SILENCIO && amostras < LIMITE_TRECHO_S * taxa) return;
    const pcm = new Float32Array(amostras);
    let inicio = 0;
    for (const parte of blocos) {
      pcm.set(parte, inicio);
      inicio += parte.length;
    }
    limpar();
    enviar(wavBase64(pcm, taxa));
  }

  return {
    receber,
    limpar,
    /* v3.116.5: limiar ajustável em tempo de execução — durante a fala dele a escuta
       exige voz mais forte (barge-in sem o eco do próprio aparelho disparar). */
    definirLimiar(novo: number) {
      limiar = novo;
    },
  };
}

function wavBase64(pcm: Float32Array, taxa: number): string {
  const proporcao = taxa / TAXA_WAV;
  const amostras = Math.floor(pcm.length / proporcao);
  const buffer = new ArrayBuffer(44 + 2 * amostras);
  const wav = new DataView(buffer);
  wav.setUint32(0, 0x52494646); // RIFF
  wav.setUint32(4, buffer.byteLength - 8, true);
  wav.setUint32(8, 0x57415645); // WAVE
  wav.setUint32(12, 0x666d7420); // fmt
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true); // PCM
  wav.setUint16(22, 1, true); // mono
  wav.setUint32(24, TAXA_WAV, true);
  wav.setUint32(28, 2 * TAXA_WAV, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  wav.setUint32(36, 0x64617461); // data
  wav.setUint32(40, 2 * amostras, true);
  // Usa a taxa nativa do microfone no grafo e reduz para 16 kHz ao escrever o WAV.
  for (let i = 0; i < amostras; i++) {
    const inicio = Math.floor(i * proporcao);
    const fim = Math.max(inicio + 1, Math.floor((i + 1) * proporcao));
    let soma = 0;
    for (let j = inicio; j < fim; j++) soma += pcm[j];
    const amostra = Math.max(-1, Math.min(1, soma / (fim - inicio)));
    wav.setInt16(44 + i * 2, amostra * (amostra < 0 ? 32768 : 32767), true);
  }
  const dados = new Uint8Array(buffer);
  const partes: string[] = [];
  for (let i = 0; i < dados.length; i += 8192) {
    partes.push(String.fromCharCode(...dados.subarray(i, i + 8192)));
  }
  return btoa(partes.join(""));
}
