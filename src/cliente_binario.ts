/**
 * v3.100: metadados do binário de cliente que este servidor publica (bytes + sha256).
 *
 * Moram aqui porque o auto-update precisa de uma resposta melhor que "saiu versão nova":
 * o cliente compara ESTES bytes com os que ele já tem e não baixa 100 MB quando o arquivo
 * é o mesmo. O `sha256` é o do arquivo GENÉRICO — o mesmo que a rota
 * `/maquina/cliente/<plataforma>` serve — e é comparado pelo cliente depois de tirar o
 * rodapé de chave do seu próprio exe (o rodapé é o único acréscimo permitido).
 *
 * Ler 150 MB por pergunta não cabe: o resultado fica em memória e a chave do cache é
 * `arquivo|tamanho|mtime`, então publicar um binário novo troca o cache sozinho, sem
 * restart e sem rotina de manutenção (regra da casa: nada de passo manual).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type BinarioCliente = { bytes: number; sha256: string };

/* mesmo endereço das outras duas rotas de cliente: variável acima do padrão assado */
const BIN_CLI = process.env.NEXOS_CLIENTE_DIR ?? path.join(process.cwd(), "agente", "bin");

/** espelho da rota de download: o nome `nexos-*` é o oficial, o `minirag-*` antigo segue aceito */
function caminhoPublicado(plataforma: "win" | "linux"): string | null {
  const nome = plataforma === "win" ? "nexos-cliente-win.exe" : "nexos-cliente-linux";
  for (const candidato of [
    path.join(BIN_CLI, nome),
    path.join(BIN_CLI, nome.replace("nexos-cliente", "minirag-cliente")),
  ]) {
    if (fs.existsSync(candidato)) return candidato;
  }
  return null;
}

/* cache por plataforma; `chave` é o retrato do arquivo (path|tamanho|mtime) */
const cache = new Map<"win" | "linux", { chave: string; dados: BinarioCliente }>();

/** sha256 e tamanho do binário publicado; null = ainda não publicado neste servidor */
export function metadadosBinarioCliente(plataforma: "win" | "linux"): BinarioCliente | null {
  const arq = caminhoPublicado(plataforma);
  if (!arq) return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(arq);
  } catch {
    return null;
  }
  const chave = `${arq}|${st.size}|${st.mtimeMs}`;
  const guardado = cache.get(plataforma);
  if (guardado && guardado.chave === chave) return guardado.dados;
  const fd = fs.openSync(arq, "r");
  try {
    const h = createHash("sha256");
    const bloco = Buffer.alloc(4 * 1024 * 1024);
    for (;;) {
      const lido = fs.readSync(fd, bloco, 0, bloco.length, null);
      if (!lido) break;
      h.update(bloco.subarray(0, lido));
    }
    const dados: BinarioCliente = { bytes: st.size, sha256: h.digest("hex") };
    cache.set(plataforma, { chave, dados });
    return dados;
  } finally {
    fs.closeSync(fd);
  }
}

/** os dois de uma vez, na forma que o `/maquina/atualizacao` responde */
export function metadadosBinarioClientes(): Record<"win" | "linux", BinarioCliente | null> {
  return { win: metadadosBinarioCliente("win"), linux: metadadosBinarioCliente("linux") };
}

/** ligado no boot: a primeira máquina a perguntar não paga a leitura de ~250 MB */
export function aquecerMetadadosCliente(): void {
  setImmediate(() => {
    try {
      metadadosBinarioClientes();
    } catch {
      /* sem hash publicado não há problema: o cliente decide pela versão do cliente */
    }
  });
}
