// Agrupa 20 ms por mensagem para o painel identificar pausas sem ocupar a thread do áudio.
class Captura extends AudioWorkletProcessor {
  bloco = new Float32Array(Math.round(sampleRate / 50));
  usados = 0;

  process(entradas) {
    const mono = entradas[0]?.[0];
    if (!mono) return true;
    let posicao = 0;
    while (posicao < mono.length) {
      const copiar = Math.min(mono.length - posicao, this.bloco.length - this.usados);
      this.bloco.set(mono.subarray(posicao, posicao + copiar), this.usados);
      this.usados += copiar;
      posicao += copiar;
      if (this.usados === this.bloco.length) {
        this.port.postMessage(this.bloco, [this.bloco.buffer]);
        this.bloco = new Float32Array(Math.round(sampleRate / 50));
        this.usados = 0;
      }
    }
    return true;
  }
}

registerProcessor("nexos-voz", Captura);
