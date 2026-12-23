import moduloCaptura from "./voz-captura.js?worker&url";

const TAXA_WAV = 16_000;
const LIMITE_TRECHO_S = 60;
const QUADROS_ANTES_DA_FALA = 10; // 200 ms
/* v3.118.0: 60 ms de voz confirmam a abertura e 1 s de silêncio dá margem à continuação. */
const QUADROS_PARA_ABRIR = 3;
const QUADROS_DE_CONTINUACAO = 50;
const QUADROS_DE_RUIDO_ESTAVEL = 30;
const TETO_RUIDO = 0.014;
/* 700 ms: uma pausa natural no meio da frase ("qual é a previsão… de amanhã") não pode
   virar dois comandos; a OpenAI usa 500 ms e os frameworks de voz vão até 3 s. */
const QUADROS_DE_SILENCIO = 35; // 700 ms

export async function abrirMicrofone(
  contexto: AudioContext,
  receber: (amostras: Float32Array, inicio: number) => void,
  sinal: AbortSignal,
  aoMudarFaixa: () => void,
) {
  await contexto.audioWorklet.addModule(moduloCaptura);
  sinal.throwIfAborted();
  const fluxo = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  const faixas = fluxo.getAudioTracks();
  try {
    sinal.throwIfAborted();
    for (const faixa of faixas) faixa.enabled = false;
    const origem = contexto.createMediaStreamSource(fluxo);
    const captura = new AudioWorkletNode(contexto, "nexos-voz", { channelCount: 1, channelCountMode: "explicit" });
    let geracao = 0;
    let ativa = false;
    /* v3.118.0: ignore mensagens já enfileiradas de antes da pausa, inclusive após religar. */
    captura.port.onmessage = ({ data }: MessageEvent<{ bloco: Float32Array; quadro: number; geracao: number }>) => {
      if (!ativa || data.geracao !== geracao) return;
      const inicio = performance.now() + (data.quadro / contexto.sampleRate - contexto.currentTime) * 1000;
      receber(data.bloco, inicio);
    };
    const eventos = ["ended", "mute", "unmute"];
    for (const faixa of faixas) {
      for (const evento of eventos) faixa.addEventListener(evento, aoMudarFaixa);
    }
    // O worklet fica no grafo da saída para continuar recebendo amostras e emite silêncio.
    origem.connect(captura).connect(contexto.destination);
    return {
      pronta() {
        return faixas.some((faixa) => faixa.readyState === "live" && !faixa.muted);
      },
      ativar(nova: boolean) {
        if (ativa === nova) return;
        ativa = nova;
        for (const faixa of faixas) faixa.enabled = nova;
        captura.port.postMessage({ ativa, geracao: ++geracao });
      },
      parar() {
        captura.port.close();
        origem.disconnect();
        captura.disconnect();
        for (const faixa of faixas) {
          for (const evento of eventos) faixa.removeEventListener(evento, aoMudarFaixa);
          faixa.stop();
        }
      },
    };
  } catch (erro) {
    for (const faixa of faixas) faixa.stop();
    throw erro;
  }
}

export function separarFalas(
  taxa: number, enviar: (wav: string, inicio: number, fim: number) => void, limiarInicial = 0.012,
) {
  let ruido = limiarInicial / 2.5;
  let blocos: Float32Array[] = [];
  let falando = false;
  let silencio = 0;
  let amostras = 0;
  let candidatos = 0;
  let inicioVoz = 0;
  let margem = false;
  let nivelAnterior = 0;
  let niveisEstaveis = 0;

  function limpar() {
    blocos = [];
    falando = false;
    silencio = 0;
    amostras = 0;
    candidatos = 0;
    margem = false;
    nivelAnterior = 0;
    niveisEstaveis = 0;
  }

  function receber(bloco: Float32Array, inicio: number) {
    const nivel = Math.sqrt(bloco.reduce((soma, amostra) => soma + amostra * amostra, 0) / bloco.length);
    /* v3.118.0: um fundo contínuo pode começar acima do limiar. Só o incorpore
       quando ficar estável por 600 ms e dentro da faixa de ruído baixo. */
    const estavel = nivel <= TETO_RUIDO && Math.abs(nivel - nivelAnterior) <= nivel * 0.05;
    niveisEstaveis = estavel ? niveisEstaveis + 1 : 0;
    nivelAnterior = nivel;
    if (niveisEstaveis >= QUADROS_DE_RUIDO_ESTAVEL) ruido += (nivel - ruido) * 0.1;
    const limiar = Math.max(limiarInicial * 0.75, Math.min(0.035, ruido * 2.5));
    const temSom = nivel >= limiar;
    blocos.push(bloco);
    if (!falando) {
      if (temSom) {
        if (candidatos === 0) inicioVoz = inicio;
        candidatos++;
      } else {
        candidatos = 0;
        margem = false;
        // v3.118.0: aprende o fundo nos blocos silenciosos, sem subir o limiar durante voz.
        ruido += (nivel - ruido) * 0.05;
      }
      if (candidatos < QUADROS_PARA_ABRIR) {
        if (blocos.length > QUADROS_ANTES_DA_FALA) blocos.shift();
        return;
      }
      amostras = blocos.reduce((total, parte) => total + parte.length, 0);
      falando = true;
    } else {
      amostras += bloco.length;
    }
    silencio = temSom ? 0 : silencio + 1;
    if (silencio < (margem ? QUADROS_DE_CONTINUACAO : QUADROS_DE_SILENCIO) && amostras < LIMITE_TRECHO_S * taxa) return;
    const pcm = new Float32Array(amostras);
    let posicao = 0;
    for (const parte of blocos) {
      pcm.set(parte, posicao);
      posicao += parte.length;
    }
    const comeco = inicioVoz;
    limpar();
    enviar(wavBase64(pcm, taxa), comeco, inicio + bloco.length / taxa * 1000);
  }

  return {
    receber,
    limpar,
    inicioEmAndamento: () => falando || candidatos ? inicioVoz : undefined,
    darMargem() {
      margem = true;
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
