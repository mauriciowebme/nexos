/** v3.101: a fila do auto-update é única por processo, para Linux e Windows. */
const limite = (process.env.NEXOS_CLIENTE_MAX_DOWNLOADS ?? process.env.MINIRAG_CLIENTE_MAX_DOWNLOADS ?? "").trim();
const configurado = /^\+?\d+$/.test(limite) ? Number(limite) : 0;
const max = Number.isSafeInteger(configurado) && configurado >= 1 ? configurado : 2;
let ativos = 0;
const fila = new Set<() => void>();

type Vaga = { liberar(): void; posicao: number; esperou_ms: number };

function ocupar(posicao: number, esperou_ms: number): Vaga {
  ativos++;
  let liberada = false;
  return {
    posicao,
    esperou_ms,
    liberar() {
      if (liberada) return;
      liberada = true;
      ativos--;
      // v3.101: reserva a vaga para o primeiro da fila antes que chegue outro pedido.
      fila.values().next().value?.();
    },
  };
}

export async function entrarNaFila(sinal?: AbortSignal): Promise<Vaga> {
  sinal?.throwIfAborted();
  if (ativos < max) return ocupar(0, 0);

  const inicio = performance.now();
  const posicao = fila.size + 1;
  return new Promise((resolver, rejeitar) => {
    function admitir() {
      fila.delete(admitir);
      sinal?.removeEventListener("abort", desistir);
      resolver(ocupar(posicao, performance.now() - inicio));
    }
    function desistir() {
      fila.delete(admitir);
      rejeitar(sinal?.reason);
    }
    fila.add(admitir);
    sinal?.addEventListener("abort", desistir, { once: true });
  });
}

export function estadoFila(): { ativos: number; max: number; aguardando: number } {
  return { ativos, max, aguardando: fila.size };
}
