// Agrupa 20 ms por mensagem para o painel identificar pausas sem ocupar a thread do áudio.
class Captura extends AudioWorkletProcessor {
  bloco = new Float32Array(Math.round(sampleRate / 50));
  usados = 0;
  inicio = 0;
  ativa = false;
  geracao = 0;

  constructor() {
    super();
    /* v3.118.0: nunca misture uma fração antiga de bloco com a retomada do microfone. */
    this.port.onmessage = ({ data }) => {
      this.ativa = data.ativa;
      this.geracao = data.geracao;
      this.usados = 0;
    };
  }

  process(entradas) {
    const mono = entradas[0]?.[0];
    if (!mono || !this.ativa) return true;
    let posicao = 0;
    while (posicao < mono.length) {
      if (this.usados === 0) this.inicio = currentFrame + posicao;
      const copiar = Math.min(mono.length - posicao, this.bloco.length - this.usados);
      this.bloco.set(mono.subarray(posicao, posicao + copiar), this.usados);
      this.usados += copiar;
      posicao += copiar;
      if (this.usados === this.bloco.length) {
        this.port.postMessage({ bloco: this.bloco, quadro: this.inicio, geracao: this.geracao }, [this.bloco.buffer]);
        this.bloco = new Float32Array(Math.round(sampleRate / 50));
        this.usados = 0;
      }
    }
    return true;
  }
}

registerProcessor("nexos-voz", Captura);
