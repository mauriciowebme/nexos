import { useCallback, useEffect, useRef, useState } from "react";
import { useSessao } from "./hooks/useSessao";
import { Login } from "./components/Login";
import { Gavetas } from "./components/Gavetas";
import { Arquivos } from "./components/Arquivos";
import { Editor } from "./components/Editor";
import { Fragment } from "react";
import { Chat } from "./components/Chat";
import { Conversas } from "./components/Conversas";
import { abrirConversa, criarConversa, listarConversas } from "./lib/conversas";
import { enderecoDe, lerEndereco } from "./lib/rota";
import { Config, SECOES_CFG, type Aba } from "./components/Config";
import { Maquinas } from "./components/Maquinas";
import { Mcp } from "./components/Mcp";
import { Habilidades } from "./components/Habilidades";
import { get, qs } from "./services/api";
import type { GavetasResp, HealthResp, ProviderResp, Vista } from "./types";

/* A ordem é do dono (27/10, v3.26.1): Chat é o PRINCIPAL (primeiro item, é a porta
   de entrada do app); Painel logo abaixo. Usuários/Gavetas em cima de Configurações.
   Arquivos e Editor são passos internos (usuário → gaveta → arquivos → nota). */
/* v3.49 — o menu deixa os emojis (cada um de um tamanho e cor) e passa a usar
   o mesmo traço dos ícones do resto do sistema. */
const IC = {
  chat: <path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 9.9 9.9 0 0 1-3.3-.5L3 21l1.6-4.7A8.2 8.2 0 0 1 3.6 11.5a8.4 8.4 0 0 1 9-8.4 8.4 8.4 0 0 1 8.4 8.4z" />,
  painel: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  maquinas: <><rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></>,
  mcp: <><path d="M9 3v6M15 3v6M7 9h10v3a5 5 0 0 1-10 0V9zM12 17v4" /></>,
  /* estrela/raio de atalho: a mesma linguagem de traço do resto */
  habilidades: <><path d="M12 3l2.1 5.4 5.4 2.1-5.4 2.1L12 18l-2.1-5.4L4.5 10.5l5.4-2.1z" /></>,
  arquivos: <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2a2 2 0 0 1 1.6.8l.9 1.2h7.3A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-9z" />,
  gavetas: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /></>,
  config: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
};

/* v3.98 (dono, 07/12): a lista tem dois andares — o que todo mundo usa em cima e,
   depois do filete "Administração", só o que é do admin. O Painel saiu do menu e da
   tela: os números dele viraram uma linha no cartão Sistema (Configurações). */
const MENU: { id: Vista; rotulo: string; icone: keyof typeof IC }[] = [
  { id: "chat", rotulo: "Chat", icone: "chat" },
  { id: "maquinas", rotulo: "Máquinas", icone: "maquinas" },
  /* v3.36 — onde o usuário vê que a conta dele pode ser servidor MCP e escolhe o que liberar */
  { id: "mcp", rotulo: "MCP", icone: "mcp" },
  /* v3.84: os atalhos da conta — o que for favorito vira cartão na tela inicial do chat */
  { id: "habilidades", rotulo: "Habilidades", icone: "habilidades" },
  /* v3.48 (T050): Buscar e Fila viraram DENTRO da tela Arquivos (aba RAG) */
  { id: "arquivos", rotulo: "Arquivos", icone: "arquivos" },
  { id: "gavetas", rotulo: "Gavetas", icone: "gavetas" },
  { id: "config", rotulo: "Configurações", icone: "config" },
];

/* primeiro item da seção de admin — é nele que o filete/rótulo entra */
const PRIMEIRO_DO_ADMIN: Vista = "gavetas";

const DENTRO_DO_CAMINHO = new Set<Vista>(["gavetas", "arquivos", "editor"]);

/* v3.27 (dono, 27/10): a tela mora no ENDEREÇO (#/chat, #/painel, #/buscar...).
   O app é servido na raiz e o hash diz onde o usuário está: sobrevive ao F5,
   funciona no voltar/avançar e o link pode ser copiado com a tela certa. */
/* v3.122.3 — o endereço traz a tela E a conversa do chat (#/chat/123 · #/chat/novo):
   ver `lib/rota.ts`. Aqui fica só o atalho do que esta tela precisa. */
function vistaDoHash(): Vista | null {
  return (lerEndereco(window.location.hash).vista as Vista | null) ?? null;
}

/* v3.4 (política do dono, 21/10): o usuário comum só tem três lugares na tela —
   Chat, Buscar e Fila. Painel, Usuários/Gavetas e Configurações são do admin.
   A parede de verdade está na API (dashboard/config gravam exigem operador);
   o filtro aqui é a consequência visual, não a segurança. */
const VISTAS_DO_COMUM: Vista[] = ["chat", "maquinas", "mcp", "habilidades", "arquivos"];

const TITULOS: Record<Vista, string> = {
  gavetas: "Usuários",
  arquivos: "Arquivos",
  editor: "Editor",
  chat: "Chat",
  buscar: "Buscar",
  jobs: "Fila",
  maquinas: "Máquinas",
  mcp: "MCP",
  habilidades: "Habilidades",
  config: "Configurações",
};

export default function App() {
  const sessao = useSessao();
  const [vista, setVista] = useState<Vista>(() => vistaDoHash() ?? "chat");
  const [usuarioAberto, setUsuarioAberto] = useState<string | null>(null);
  const [docAberto, setDocAberto] = useState<string | null>(null);
  const [novoNome, setNovoNome] = useState<string | null>(null);
  const [versao, setVersao] = useState("");
  const [sujo, setSujo] = useState(false);
  const [recarregarArquivos, setRecarregarArquivos] = useState(0);
  const [menuAberto, setMenuAberto] = useState(false);
  /* v3.19.1 (dono, 26/10): Configurações no menu principal é PAI com submenu —
     a aba interna do Config passou a viver aqui em cima para o filho marcado
     refletir a seção aberta, e navegar para o filho cair direto nela. */
  const [cfgAberto, setCfgAberto] = useState(false);
  const [abaConfig, setAbaConfig] = useState<Aba>("provider");

  /* v3.14.1 — no celular o chat ocupa a tela toda e o ☰ virou a única porta de saída da
     conversa: Esc fecha a gaveta (antes só fechava clicando no fundo escuro). */
  useEffect(() => {
    if (!menuAberto) return;
    const tecla = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuAberto(false);
    };
    window.addEventListener("keydown", tecla);
    return () => window.removeEventListener("keydown", tecla);
  }, [menuAberto]);
  /* v3.6.1: a aba Máquinas vive e morre com o interruptor de Controle das máquinas
     (Configurações → Ferramentas), igual à tela do túnel — desligado, some a aba. */
  const [controleMaq, setControleMaq] = useState(true);

  /* v3.16: o contexto da conversa (gaveta em uso + modelo) passou a morar na lateral.
     As buscas viviam dentro do Chat, na pílula do topo; com o bloco compartilhado,
     quem é dono da lateral (App) busca e o Chat recebe por props. */
  const [gavetas, setGavetas] = useState<{ memoria: string; rotulo: string; fixada: boolean }[]>([{ memoria: "", rotulo: "padrão", fixada: false }]);
  const [provider, setProvider] = useState<ProviderResp | null>(null);
  useEffect(() => {
    if (!sessao.logado) return;
    const t = sessao.sessao.tenant;
    const op = sessao.sessao.operador;
    void (async () => {
      try {
        const g = await get<GavetasResp>("/gavetas" + (t ? "?" + qs({ tenant: t }) : ""));
        /* v3.18 (T015/T016/T019): rótulo (manual ou automático) na barra, fixada no topo,
           arquivada FORA da barra — quem arquiva ainda vê e devolve pela página Gavetas. */
        const porMemoria = new Map<string, { memoria: string; rotulo: string; fixada: boolean }>();
        for (const x of g.gavetas) {
          if (x.arquivada || porMemoria.has(x.memoria)) continue;
          porMemoria.set(x.memoria, { memoria: x.memoria, rotulo: x.titulo || x.memoria || "padrão", fixada: Boolean(x.fixada) });
        }
        const lista = [...porMemoria.values()].sort(
          (a, b) => Number(b.fixada) - Number(a.fixada) || a.rotulo.localeCompare(b.rotulo),
        );
        setGavetas(lista.length ? lista : [{ memoria: "", rotulo: "padrão", fixada: false }]);
      } catch {
        /* segue com a gaveta padrão */
      }
      try {
        setProvider(await get<ProviderResp>("/config/provider" + (t && op ? "?" + qs({ tenant: t }) : "")));
      } catch {
        setProvider(null);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessao.logado, sessao.sessao.tenant, vista]);

  useEffect(() => {
    void sessao.restaurar();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!sessao.logado) return;
    setUsuarioAberto(null);
    /* v3.26.0 (dono, 27/10): TODO mundo aterrissa no Chat — antes o operador caía
       no Painel e o comum no Chat. O Painel segue no menu, só não é mais a porta.
       v3.27: se o endereço já traz a tela (#/painel etc.), ele manda — F5 continua onde estava. */
    const alvo = vistaDoHash();
    setVista(alvo && (sessao.sessao.operador || VISTAS_DO_COMUM.includes(alvo)) ? alvo : "chat");
    get<HealthResp>("/sistema")
      .then((h) => setVersao(h.versao || "?"))
      .catch(() => undefined);
    get<{ controle_maquinas?: boolean }>("/config/mcp")
      .then((r) => setControleMaq(r.controle_maquinas !== false))
      .catch(() => undefined);
  }, [sessao.logado]);

  useEffect(() => {
    function antesDeSair(e: BeforeUnloadEvent) {
      if (sujo) {
        e.preventDefault();
        e.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", antesDeSair);
    return () => window.removeEventListener("beforeunload", antesDeSair);
  }, [sujo]);

  const abrirEditor = useCallback((docId: string | null, nomeNovo: string | null = null) => {
    setDocAberto(docId);
    setNovoNome(nomeNovo);
    setVista("editor");
  }, []);

  const fecharEditor = useCallback(() => {
    setSujo(false);
    setDocAberto(null);
    setNovoNome(null);
    setRecarregarArquivos((n) => n + 1);
    setVista("arquivos");
  }, []);

  const navegar = useCallback(
    (destino: Vista) => {
      /* v3.4: se o comum tentar ir a módulo de admin (por qualquer caminho), fica no Chat */
      if (sessao.logado && !sessao.sessao.operador && !VISTAS_DO_COMUM.includes(destino)) destino = "chat";
      /* máquina desligada na config não tem aba: admin cai na Configurações (o interruptor mora lá) */
      if (destino === "maquinas" && !controleMaq) destino = operador ? "config" : "chat";
      if (sujo && !confirm("descartar o que você digitou no editor?")) return;
      setSujo(false);
      setVista(destino);
      setMenuAberto(false);
      /* v3.94: o submenu de Configurações é inline — sai da seção, fecha o grupo */
      if (destino !== "config") setCfgAberto(false);
    },
    [sujo, sessao.logado, sessao.sessao.operador, controleMaq],
  );

  /* v3.83 (dono, 27/11): o trilho de 64 px escondia os nomes e nem o "nexos" aparecia.
     Agora ele abre para 208 px e lembra a escolha (localStorage). */
  const [railAberto, setRailAberto] = useState(() => {
    try { return localStorage.getItem("mr_rail") === "1"; } catch { return false; }
  });
  /* v3.127.2 (dono, 28/12): a coluna de conversas (300 px) recolhe no computador e lembra
     a escolha, igual ao trilho. Padrão: aberta (como era até aqui). */
  const [conversasAbertas, setConversasAbertas] = useState(() => {
    try { return localStorage.getItem("mr_conversas") !== "0"; } catch { return true; }
  });
  const alternarConversas = useCallback((abrir?: boolean) => {
    setConversasAbertas((atual) => {
      const novo = abrir ?? !atual;
      try { localStorage.setItem("mr_conversas", novo ? "1" : "0"); } catch { /* modo privado */ }
      return novo;
    });
  }, []);
  const alternarRail = () => {
    const novo = !railAberto;
    setRailAberto(novo);
    try { localStorage.setItem("mr_rail", novo ? "1" : "0"); } catch { /* modo privado */ }
    /* recolheu a barra: o grupo não pode continuar "aberto" invisível */
    if (!novo) setCfgAberto(false);
  };
  /* v3.94 (dono, 03/12: "que negócio feio e estranho, faz um menu decente"):
     sem quadrinho flutuante. As seções são um submenu INLINE — abrem indentadas
     embaixo de Configurações, dentro da própria barra, com filete-guia e o item
     atual marcado. Na gaveta do celular o pai só abre o grupo (navegar fecharia
     a gaveta); no trilho recolhido, o clique expande a barra primeiro. */
  const cliqueConfig = useCallback(() => {
    /* gaveta do celular: só abre o grupo (navegar fecharia a gaveta) */
    if (menuAberto) {
      setCfgAberto((v) => !v);
      return;
    }
    /* trilho recolhido: o clique expande a barra e MOSTRA as seções — o estado do grupo
       não conta aqui, porque recolhido ele está invisível (medido: expandia e ficava fechado) */
    if (!railAberto) {
      setRailAberto(true);
      try { localStorage.setItem("mr_rail", "1"); } catch { /* modo privado */ }
      setCfgAberto(true);
      if (vista !== "config") navegar("config");
      return;
    }
    if (vista === "config") setCfgAberto((v) => !v);
    else {
      setCfgAberto(true);
      navegar("config");
    }
  }, [vista, navegar, railAberto, menuAberto]);

  /* v3.81 — estado das conversas: hooks ANTES do return do login (ordem de hooks fixa) */
  /* v3.81 — a conversa aberta. null = rascunho (a primeira mensagem cria a conversa no
     servidor); trocar de gaveta zera a escolha, porque a conversa é de uma gaveta. */
  /* v3.122.3 — a conversa aberta nasce do ENDEREÇO (#/chat/123 · #/chat/novo): o F5 cai na
     mesma conversa em que a pessoa estava. Sem nada no endereço (primeira visita), cai na
     mais recente da gaveta como antes. */
  const [conversaSel, setConversaSel] = useState<number | null>(() => lerEndereco(window.location.hash).conversa);
  /* v3.97 (T072): "nova conversa" abre um RASCUNHO (sem id) — a linha no servidor só nasce na
     primeira pergunta. Antes o clique criava na hora e deixava "nova conversa · 0 mensagens". */
  const [rascunho, setRascunho] = useState(() => lerEndereco(window.location.hash).novo);
  const [recargaConversas, setRecargaConversas] = useState(0);
  const [resetChat, setResetChat] = useState(0);
  const [listaAberta, setListaAberta] = useState(false);
  /* v3.122.3 — o id que veio do endereço só vale depois de conferido: existe, é desta conta e
     desta gaveta. "novo" é o rascunho do endereço (fica em conversa nova, salvo turno vivo). */
  const [pendenteEndereco, setPendenteEndereco] = useState<"conferir" | "novo" | null>(() => {
    const r = lerEndereco(window.location.hash);
    if (r.vista !== "chat") return null;
    if (r.novo) return "novo";
    return r.conversa !== null ? "conferir" : null;
  });
  /* trocar de GAVETA zera a escolha (a conversa é de uma gaveta). A PRIMEIRA leitura do
     escopo não zera nada: é ela que está restaurando o que o endereço trazia. */
  const escopoAnterior = useRef<string | null>(null);
  useEffect(() => {
    if (!sessao.logado) return;
    const atual = `${sessao.sessao.tenant}|${sessao.sessao.memoria}`;
    if (escopoAnterior.current === null) {
      escopoAnterior.current = atual;
      return;
    }
    if (escopoAnterior.current === atual) return;
    escopoAnterior.current = atual;
    setConversaSel(null);
    setRascunho(false);
    setPendenteEndereco(null);
  }, [sessao.logado, sessao.sessao.tenant, sessao.sessao.memoria]);

  /* v3.27 — o endereço acompanha a tela. replaceState (e não pushState) pra não
     encher o histórico com cada clique de menu; a URL fica copiável e sobrevive ao F5.
     v3.122.3 — no chat o endereço leva TAMBÉM a conversa aberta (#/chat/123 · #/chat/novo):
     era o que faltava para o F5 não trocar de conversa. */
  useEffect(() => {
    const destino = enderecoDe(vista, conversaSel, rascunho);
    if (window.location.hash !== destino) window.history.replaceState(null, "", destino);
  }, [vista, conversaSel, rascunho]);

  /* v3.27 — link com hash e voltar/avançar do navegador caem na tela certa; v3.122.3 — no
     chat a conversa do endereço é aplicada junto (voltar/avançar entre conversas troca a
     conversa aberta, como se espera de um link). */
  useEffect(() => {
    const aplicar = () => {
      const r = lerEndereco(window.location.hash);
      if (!r.vista) return;
      const v = r.vista as Vista;
      setVista(v);
      if (v === "chat") {
        setRascunho(r.novo);
        setConversaSel(r.conversa);
        /* o que chegou pelo endereço passa pela mesma conferência do boot */
        setPendenteEndereco(r.novo ? "novo" : r.conversa !== null ? "conferir" : null);
      }
      /* v3.48 — link antigo (#/buscar, #/fila) abre a tela nova e a URL se corrige */
      const destino = enderecoDe(v, r.conversa, r.novo);
      if (window.location.hash !== destino) window.history.replaceState(null, "", destino);
    };
    window.addEventListener("hashchange", aplicar);
    return () => window.removeEventListener("hashchange", aplicar);
  }, []);


  /* "+ nova conversa": cria a conversa no servidor e abre (nada é apagado) */
  const novaConversa = useCallback(() => {
    const t = sessao.sessao;
    const tenantArg = t.operador && t.tenant ? t.tenant : undefined;
    setListaAberta(false);
    /* v3.97 (T072): nada de linha vazia. Reaproveita a conversa vazia mais nova, se existir;
       senão abre rascunho — o servidor cria a conversa na primeira pergunta, com o título dela. */
    void (async () => {
      const r = await listarConversas({ memoria: t.memoria, tenant: tenantArg, limit: 1 }).catch(() => null);
      const ultima = r?.conversas?.[0];
      if (ultima && Number(ultima.mensagens ?? 0) === 0) {
        setRascunho(false);
        setConversaSel(ultima.id);
        setResetChat((n) => n + 1);
        return;
      }
      setRascunho(true);
      setConversaSel(null);
      setResetChat((n) => n + 1);
    })();
  }, [sessao.sessao.memoria, sessao.sessao.tenant, sessao.sessao.operador]);

  /* abriu o chat sem conversa escolhida: volta na mais recente da gaveta (ou cria a primeira) */
  useEffect(() => {
    if (!sessao.logado || vista !== "chat" || conversaSel !== null || rascunho || pendenteEndereco !== null) return;
    let vivo = true;
    const t = sessao.sessao;
    const tenantArg = t.operador && t.tenant ? t.tenant : undefined;
    void (async () => {
      const r = await listarConversas({ memoria: t.memoria, tenant: tenantArg, limit: 1 });
      const id = r.conversas?.[0]?.id ?? (await criarConversa(t.memoria, tenantArg));
      if (vivo) setConversaSel(id);
    })().catch(() => undefined);
    return () => {
      vivo = false;
    };
  }, [sessao.logado, vista, conversaSel, rascunho, pendenteEndereco, sessao.sessao.memoria, sessao.sessao.tenant, sessao.sessao.operador]);

  /* v3.122.3 — o que veio do ENDEREÇO é conferido antes de valer:
     · #/chat/123 — abre a MESMA conversa depois do F5. Antes o refresh caía sempre na mais
       recente da gaveta (outra conversa). Se o id não existe mais, é de outra conta ou de
       outra gaveta, cai na mais recente como antes (nunca tela de erro por link velho).
     · #/chat/novo — fica em conversa nova (era o outro jeito de o F5 trocar de conversa).
       Exceção: se a última da gaveta tem turno VIVO, o F5 caiu no meio da primeira pergunta
       dela — abre aquela, que é a que esta aba acabou de mandar. */
  useEffect(() => {
    if (!sessao.logado || vista !== "chat" || pendenteEndereco === null) return;
    let vivo = true;
    const t = sessao.sessao;
    const tenantArg = t.operador && t.tenant ? t.tenant : undefined;
    void (async () => {
      if (pendenteEndereco === "conferir") {
        const id = conversaSel;
        if (id === null) {
          setPendenteEndereco(null);
          return;
        }
        const ok = await abrirConversa(id, { tenant: tenantArg, limit: 1, marcarLida: true })
          .then((r) => String(r.conversa.memoria ?? "") === String(t.memoria ?? ""))
          .catch(() => false);
        if (!vivo) return;
        setPendenteEndereco(null);
        if (!ok) setConversaSel(null);
        return;
      }
      const r = await listarConversas({ memoria: t.memoria, tenant: tenantArg, limit: 1 }).catch(() => null);
      const ultima = r?.conversas?.[0];
      let viva = false;
      if (ultima && Number(ultima.mensagens ?? 0) > 0) {
        const tv = await get<{ tarefas?: { status?: string }[] }>(
          "/chat/tarefas?" +
            qs({ memoria: t.memoria, conversa_id: String(ultima.id), ...(tenantArg ? { tenant: tenantArg } : {}) }),
        ).catch(() => null);
        viva = (tv?.tarefas ?? []).some((x) => x.status === "rodando" || x.status === "na_fila");
      }
      if (!vivo) return;
      setPendenteEndereco(null);
      if (viva && ultima) {
        setRascunho(false);
        setConversaSel(ultima.id);
      }
    })();
    return () => {
      vivo = false;
    };
  }, [sessao.logado, vista, pendenteEndereco, conversaSel, sessao.sessao.memoria, sessao.sessao.tenant, sessao.sessao.operador]);

  /* um turno terminou: a lista atualiza */
  const turnoGravado = useCallback(() => {
    setRecargaConversas((n) => n + 1);
  }, []);

  const abrirRascunhoGravado = useCallback((id: number) => {
    setConversaSel((atual) => atual ?? id);
    setRascunho(false);
  }, []);

  if (!sessao.logado) {
    return (
      <div className="nx-login min-h-[100dvh]">
        <Login sessao={sessao} />
        {sessao.restaurando && <p className="mt-4 text-center text-[13px] text-txt3">restaurando sessão…</p>}
      </div>
    );
  }

  const { tenant, memoria, operador, nome } = sessao.sessao;
  const titulo = vista === "gavetas" && !operador ? "Gavetas" : TITULOS[vista];
  const lateralDe = (expandido: boolean, comBotao: boolean) => (
    <aside className={"rail" + (expandido ? " rail-aberto" : "")} aria-label="menu">
      <div className="rail-topo">
        <div className="rail-logo" title="nexos">
          <span className="nx-marca-simbolo" aria-hidden="true">◆</span>
          <span className="rail-nome">nexos</span>
        </div>
        {comBotao && (
          <button
            id="railAlternar"
            className="rail-alternar"
            aria-label={expandido ? "recolher o menu" : "expandir o menu"}
            aria-expanded={expandido}
            title={expandido ? "recolher o menu" : "expandir o menu (ler os nomes)"}
            onClick={alternarRail}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" />
              <path d="M9 5v14" />
              <path d={expandido ? "m16 9-3 3 3 3" : "m13 9 3 3-3 3"} />
            </svg>
          </button>
        )}
      </div>

      {/* Um menu só, na ordem do dono. No trilho o item é ícone; o nome vive no title
          (e no aria-label) — a lista de conversas ao lado é que carrega texto. */}
      {MENU.filter((m) => (operador || VISTAS_DO_COMUM.includes(m.id)) && (m.id !== "maquinas" || controleMaq)).map((m) => {
        const ativo =
          m.id === "gavetas"
            ? vista === "gavetas" || (DENTRO_DO_CAMINHO.has(vista) && Boolean(usuarioAberto))
            : vista === m.id;
        const rotulo = m.id === "gavetas" ? (operador ? "Usuários" : "Gavetas") : m.rotulo;
        const botao = (
          <button
            key={m.id}
            data-menu={m.id}
            aria-current={ativo ? "page" : undefined}
            aria-expanded={m.id === "config" ? cfgAberto : undefined}
            aria-label={rotulo}
            title={rotulo}
            className={"nav-item" + (ativo ? (m.id === "config" && cfgAberto ? " nav-item-suave" : " nav-item-on") : "")}
            onClick={() => (m.id === "config" ? cliqueConfig() : navegar(m.id))}
          >
            <svg
              className="h-4 w-4 flex-none opacity-80"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {IC[m.icone]}
            </svg>
            <span className="rail-rotulo">{rotulo}</span>
            {m.id === "config" && (
              <span className={"nav-seta" + (cfgAberto ? " nav-seta-on" : "")} aria-hidden="true">
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </span>
            )}
          </button>
        );
        /* v3.98: filete + rótulo "Administração" entram antes do primeiro item de admin */
        const secao =
          operador && m.id === PRIMEIRO_DO_ADMIN ? (
            <div className="nav-secao" key="secao-admin">
              <span>Administração</span>
            </div>
          ) : null;
        if (m.id !== "config") return <Fragment key={m.id}>{secao}{botao}</Fragment>;
        /* v3.94 — submenu INLINE (árvore indentada dentro da própria barra). O quadrinho
           flutuante da 3.93 resolvia o recorte, mas ficou feio e fora do padrão: agora o
           grupo abre embaixo do pai, com filete-guia, animação de altura e a seção atual
           marcada. Fechado na gaveta? Não: no celular o pai só abre o grupo. */
        /* v3.133: o submenu segue a barra VISÍVEL — na gaveta do celular a barra é sempre
           aberta (`lateralDe(true, false)`) e o `railAberto` é o estado do computador
           (localStorage), que nascia falso: o clique em Configurações ligava o grupo mas
           ele ficava com altura 0 e nada aparecia. */
        const subAberto = cfgAberto && expandido;
        return (
          <div key="config-grupo" className="rail-grupo">
            {botao}
            <div className={"nav-sub" + (subAberto ? " nav-sub-aberto" : "")} aria-hidden={!subAberto}>
              <div className="nav-sub-caixa">
                <div className="nav-rail" role="menu" aria-label="seções de Configurações">
                  {SECOES_CFG.map(([id, secRotulo]) => {
                    const on = vista === "config" && abaConfig === id;
                    return (
                      <button
                        key={"cfg-filho-" + id}
                        data-menu-filho={id}
                        role="menuitem"
                        tabIndex={subAberto ? 0 : -1}
                        aria-current={on ? "page" : undefined}
                        className={"nav-filho" + (on ? " nav-filho-on" : "")}
                        onClick={() => {
                          setAbaConfig(id);
                          if (vista !== "config") navegar("config");
                        }}
                      >
                        {secRotulo}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        );
      })}

      <div className="rail-user">
        <div className="rail-perfil">
          <div
            className="rail-avatar"
            title={`${nome} · ${operador ? "administrador" : "usuário"}${operador && tenant ? ` · foco: ${tenant}` : ""}`}
          >
            {(nome || "?").slice(0, 2).toUpperCase()}
          </div>
          <div className="rail-identidade">
            <span className="block truncate font-semibold text-txt" title={nome}>{nome}</span>
            <span className="block text-[11px] text-txt3">{operador ? "administrador" : "usuário"}</span>
          </div>
          <button id="btnSair" className="rail-sair" title="sair da sessão" aria-label="sair" onClick={() => sessao.sair()}>
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 17v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2m-2 5h12m-4-4 4 4-4 4" />
            </svg>
          </button>
        </div>
        {versao && (
          <div id="ver" className="rail-versao" title={`versão ${versao}`}>
            {versao}
          </div>
        )}
      </div>
    </aside>
  );

  return (
    <div className="flex min-h-[100dvh]">
      <div className="sticky top-0 hidden h-[100dvh] lg:block">{lateralDe(railAberto, true)}</div>

      {/* v3.81: no Chat, a coluna de conversas mora entre o trilho e a conversa */}
      {/* v3.127.2: no computador ela recolhe pelo botão do topo (e reabre pelo "☰ conversas" do chat) */}
      {vista === "chat" && conversasAbertas && (
        <div className="sticky top-0 hidden h-[100dvh] lg:block" id="colunaConversas">
          <Conversas
            tenant={tenant}
            operador={operador}
            memoria={memoria}
            selecionada={conversaSel}
            recarga={recargaConversas}
            onSelecionar={(id) => {
              setRascunho(false);
              setConversaSel(id);
              setListaAberta(false);
            }}
            onNova={novaConversa}
            onRecolher={() => alternarConversas(false)}
          />
        </div>
      )}

      {vista === "chat" && listaAberta && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/60" onClick={() => setListaAberta(false)} />
          <div className="absolute inset-y-0 left-0">
            <Conversas
              tenant={tenant}
              operador={operador}
              memoria={memoria}
              selecionada={conversaSel}
              recarga={recargaConversas}
              onSelecionar={(id) => {
                /* v3.122.3: zerar o rascunho também aqui — no desktop já era assim; com o
                   rascunho de pé o endereço sairia #/chat/novo e o F5 voltaria para a tela
                   vazia em vez da conversa escolhida. */
                setRascunho(false);
                setConversaSel(id);
                setListaAberta(false);
              }}
              onNova={novaConversa}
              onFechar={() => setListaAberta(false)}
              /* v3.82: o menu do app passa a morar DENTRO da gaveta (um ☰ só no topo) */
              onAbrirMenu={() => {
                setListaAberta(false);
                setMenuAberto(true);
              }}
            />
          </div>
        </div>
      )}

      {menuAberto && (
        <div className="fixed inset-0 z-30 lg:hidden">
          <div className="absolute inset-0 bg-black/65 backdrop-blur-[2px]" onClick={() => setMenuAberto(false)} />
          <div className="nx-menu-celular absolute inset-y-0 left-0 bg-sup shadow-painel">{lateralDe(true, false)}</div>
        </div>
      )}

      {/* v3.14 — no Chat, o painel é a janela inteira: sem isso a conversa tinha altura
          chutada no css e o campo de escrita encostava (e às vezes passava) do fim da tela */}
      <div className={"nx-painel flex min-w-0 flex-1 flex-col" + (vista === "chat" ? " chat-janela h-[100dvh]" : "")}>
        <header className={"nx-cabecalho" + (vista === "chat" ? " hidden" : "")}>
          <div className="nx-largura flex h-full items-center gap-2 sm:gap-3">
            <button className="nx-menu-abrir lg:hidden" aria-label="abrir menu" onClick={() => setMenuAberto(true)}>
              <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <span className="nx-breadcrumb">
              nexos <span className="font-normal text-txt3">/</span> <span className="truncate font-semibold text-txt">{titulo}</span>
            </span>
            {operador && tenant && (
              <span className="chip nx-tenant" title="usuário em foco">
                <span className="h-1.5 w-1.5 flex-none rounded-full bg-verde" aria-hidden="true" />
                <span className="truncate">{tenant}</span>
              </span>
            )}
          </div>
        </header>

        <main
          className={
            "nx-largura " +
            (vista === "chat"
              ? "flex min-h-0 flex-1 flex-col pb-2 pt-5 max-[720px]:px-0 max-[720px]:pt-0 max-[720px]:pb-0"
              : "flex-1 pb-10 pt-6 sm:pt-8")
          }
        >
          {vista === "gavetas" && (
            <Gavetas
              operador={operador}
              tenant={tenant}
              usuario={usuarioAberto}
              onAbrirUsuario={(t) => {
                setUsuarioAberto(t);
                setVista("gavetas");
              }}
              onVoltar={() => {
                setUsuarioAberto(null);
                setVista("gavetas");
              }}
              onAbrir={(t, m) => {
                sessao.escopo(t, m);
                setUsuarioAberto(t); // mantém o nível: voltar cai nas gavetas DESTE usuário
                setVista("arquivos");
              }}
            />
          )}

          {vista === "arquivos" && (
            <Arquivos
              key={`${tenant}|${memoria}|${recarregarArquivos}`}
              escopo={{ tenant, memoria }}
              operador={operador}
              onAbrirEditor={(docId, nomeNovo) => abrirEditor(docId, nomeNovo ?? null)}
              onVoltar={usuarioAberto ? () => setVista("gavetas") : undefined}
              onEscopoVazio={() => {
                if (operador && usuarioAberto) {
                  setVista("gavetas");
                  return;
                }
                setUsuarioAberto(null);
                sessao.escopo(nome, "");
                setVista("gavetas");
              }}
            />
          )}

          {vista === "editor" && (docAberto !== null || novoNome !== null) && (
            <Editor
              key={docAberto ?? novoNome ?? "novo"}
              escopo={{ tenant, memoria }}
              operador={operador}
              docId={docAberto}
              novoNome={novoNome}
              onFechar={fecharEditor}
              onSalvo={() => setRecarregarArquivos((n) => n + 1)}
              onDirty={setSujo}
            />
          )}

          {vista === "chat" && (
            <Chat
              escopo={{ tenant, memoria }}
              nome={nome}
              onAbrirConversa={(id) => {
                setRascunho(false);
                setConversaSel(id);
                setListaAberta(false);
              }}
              operador={operador}
              provider={provider}
              onProviderConfirmado={() => setProvider((p) => (p ? { ...p, configurado: true } : p))}
              onIrConfig={() => navegar("config")}
              /* v3.127.2: no computador o botão do topo reabre a coluna recolhida; no
                 celular continua abrindo a gaveta (listaAberta) */
              onAbrirConversas={() => {
                if (window.matchMedia("(min-width: 1024px)").matches) alternarConversas(true);
                else setListaAberta(true);
              }}
              onNova={novaConversa}
              conversasRecolhidas={!conversasAbertas}
              conversaId={conversaSel}
              onTurnoFim={turnoGravado}
              onRascunhoGravado={abrirRascunhoGravado}
              gavetas={gavetas}
              onTrocarGaveta={(m) => sessao.escopo(tenant, m)}
              resetSinal={resetChat}
            />
          )}

          {vista === "maquinas" && <Maquinas />}
          {vista === "mcp" && <Mcp versao={versao} />}
          {vista === "habilidades" && <Habilidades />}
          {vista === "config" && (
            <Config
              nome={nome}
              operador={operador}
              tenant={tenant}
              onChaveNova={(c) => sessao.trocarChave(c)}
              onControleMaquinas={setControleMaq}
              aba={abaConfig}
            />
          )}
        </main>

        <footer
          id="rodape"
          className={"nx-largura" + (vista === "chat" ? " hidden" : "")}
        >
          <div className="nx-rodape">
            <span>
              <kbd>Ctrl</kbd>+<kbd>S</kbd> salva ·{" "}
              <kbd>Esc</kbd> fecha o editor
            </span>
            <span>nexos · memória de documentos com busca semântica</span>
          </div>
        </footer>
      </div>
    </div>
  );
}
