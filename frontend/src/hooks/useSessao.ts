import { useCallback, useState } from "react";
import { ApiErro, definirChave, get } from "../services/api";
import type { GavetasResp } from "../types";

/* v3.116.6 (dono, 22/12): a sessão passa a durar UMA SEMANA e vive no navegador
   (localStorage), não só na aba (sessionStorage, que morria ao fechar). O servidor não
   tem prazo próprio de chave — quem manda é isto aqui. A leitura ainda aceita a sessão
   antiga que esteja na aba (build anterior) e o restaurar a promove para o navegador. */
const TTL_MS = 7 * 24 * 3600 * 1000;
const CHAVES_SESSAO = ["mr_key", "mr_nome", "mr_op", "mr_tenant", "mr_mem", "mr_ts"] as const;

function lerBruto(nome: string): string {
  try {
    const valor = localStorage.getItem(nome);
    if (valor) return valor;
  } catch {
    /* sem armazenamento do navegador (modo privado restrito) — cai na aba */
  }
  try {
    return sessionStorage.getItem(nome) || "";
  } catch {
    return "";
  }
}

function gravarChaves(dados: Record<string, string>): void {
  let gravou = false;
  try {
    for (const [nome, valor] of Object.entries(dados)) localStorage.setItem(nome, valor);
    gravou = true;
  } catch {
    /* não deu no navegador: guarda na aba para o login não se perder */
  }
  try {
    for (const nome of CHAVES_SESSAO) {
      if (gravou) sessionStorage.removeItem(nome);
      else if (nome in dados) sessionStorage.setItem(nome, dados[nome]);
    }
  } catch {
    /* aba sem armazenamento — a sessão segue só em memória */
  }
}

function apagarChaves(): void {
  for (const nome of CHAVES_SESSAO) {
    try {
      localStorage.removeItem(nome);
    } catch {
      /* já vazio */
    }
    try {
      sessionStorage.removeItem(nome);
    } catch {
      /* já vazio */
    }
  }
}

export type Sessao = {
  nome: string;
  chave: string;
  operador: boolean;
  tenant: string;
  memoria: string;
};

const vazia: Sessao = { nome: "", chave: "", operador: false, tenant: "", memoria: "" };

function lerStorage(): Sessao {
  const chave = lerBruto("mr_key");
  const nome = lerBruto("mr_nome");
  const ts = Number(lerBruto("mr_ts") || 0);
  if (!chave || !nome || !ts || Date.now() - ts >= TTL_MS) return vazia;
  definirChave(chave);
  return {
    nome,
    chave,
    operador: lerBruto("mr_op") === "1",
    tenant: lerBruto("mr_tenant") || nome,
    memoria: lerBruto("mr_mem") || "",
  };
}

export function useSessao() {
  const [sessao, setSessao] = useState<Sessao>(vazia);
  const [restaurando, setRestaurando] = useState(() => !!lerBruto("mr_key"));
  const [erro, setErro] = useState("");

  const guardar = useCallback((s: Sessao) => {
    definirChave(s.chave);
    gravarChaves({
      mr_nome: s.nome,
      mr_key: s.chave,
      mr_op: s.operador ? "1" : "0",
      mr_tenant: s.tenant,
      mr_mem: s.memoria,
      mr_ts: String(Date.now()),
    });
    setSessao(s);
  }, []);

  const entrar = useCallback(
    /** v3.78: entra SÓ com a chave — quem eu sou vem do servidor (`/gavetas` devolve `nome`). */
    async (chave: string): Promise<void> => {
      if (!chave) {
        setErro("informe a chave de acesso");
        return;
      }
      definirChave(chave);
      try {
        const g = await get<GavetasResp>("/gavetas");
        setErro("");
        const nome = g.nome || "";
        guardar({ nome, chave, operador: !!g.operador, tenant: nome, memoria: "" });
      } catch (e) {
        setErro((e as Error).message);
        throw e;
      }
    },
    [guardar],
  );

  const restaurar = useCallback(async (): Promise<void> => {
    const s = lerStorage();
    if (!s.chave) {
      setRestaurando(false);
      setErro(lerBruto("mr_key") ? "sessão passou de 7 dias — entre de novo" : "");
      apagarChaves();
      return;
    }
    try {
      const g = await get<GavetasResp>("/gavetas");
      /* v3.78: o nome verdadeiro vem do servidor; o tenant já escolhido na aba (operador
         navegando numa conta) continua valendo. */
      const nome = g.nome || s.nome;
      const atualizada = { ...s, nome, operador: !!g.operador, tenant: s.tenant || nome };
      setSessao(atualizada);
      /* v3.116.6: sessão antiga que ainda morava na aba (build anterior) é promovida para
         o navegador, sem zerar o prazo: o relógio da semana conta do login original. */
      try {
        if (localStorage.getItem("mr_key") === null && sessionStorage.getItem("mr_key")) {
          gravarChaves({
            mr_nome: atualizada.nome,
            mr_key: atualizada.chave,
            mr_op: atualizada.operador ? "1" : "0",
            mr_tenant: atualizada.tenant,
            mr_mem: atualizada.memoria,
            mr_ts: sessionStorage.getItem("mr_ts") || String(Date.now()),
          });
        }
      } catch {
        /* navegador sem armazenamento — a sessão segue no que já estava */
      }
      setRestaurando(false);
    } catch {
      apagarChaves();
      definirChave("");
      setSessao(vazia);
      setErro("sessão expirada ou chave inválida");
      setRestaurando(false);
    }
  }, []);

  const sair = useCallback((msg = "") => {
    apagarChaves();
    definirChave("");
    setSessao(vazia);
    setErro(msg);
  }, []);

  /** v2.7: quando o painel gera chave nova, a sessão passa a usar a nova. */
  const trocarChave = useCallback((nova: string) => {
    definirChave(nova);
    gravarChaves({ mr_key: nova, mr_ts: String(Date.now()) });
    setSessao((s) => ({ ...s, chave: nova }));
  }, []);

  const escopo = useCallback(
    (tenant: string, memoria: string) => {
      setSessao((s) => {
        const nova = { ...s, tenant, memoria };
        gravarChaves({ mr_tenant: nova.tenant, mr_mem: nova.memoria });
        return nova;
      });
    },
    [],
  );

  return { sessao, logado: !!sessao.chave, restaurando, erro, setErro, entrar, sair, escopo, restaurar, trocarChave } as const;
}

export type SessaoApi = ReturnType<typeof useSessao>;
export { ApiErro };