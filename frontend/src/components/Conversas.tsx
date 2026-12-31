/** v3.81 — coluna de CONVERSAS (a lateral do chat, no desenho aprovado em 26/11).
 *  Lista agrupada por data, busca que também acha dentro do texto, e nada que apague:
 *  arquivar tira da lista, o histórico continua no banco. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "./Toast";
import { arquivarConversa, listarConversas, renomearConversa, type ConversaMeta } from "../lib/conversas";

type Props = {
  tenant: string;
  operador: boolean;
  memoria: string;
  selecionada: number | null;
  /** muda quando o chat grava um turno — a lista recarrega (título, data, prévia) */
  recarga: number;
  onSelecionar: (id: number) => void;
  onNova: () => void;
  onFechar?: () => void;
  /** v3.82: atalho para o menu do app (o topo do chat tem um ☰ só, que abre esta gaveta) */
  onAbrirMenu?: () => void;
  /** v3.127.2: recolhe a coluna no computador (no celular ela é gaveta e fecha com o ✕) */
  onRecolher?: () => void;
};

const dia = (iso: string): string => String(iso ?? "").slice(0, 10);
const hojeISO = (): string => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const ontemISO = (): string => {
  const d = new Date(Date.now() - 86400000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function quandoCurto(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const mesmoDia = dia(iso) === hojeISO();
  const hora = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (mesmoDia) return hora;
  if (dia(iso) === ontemISO()) return `ontem ${hora}`;
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function Conversas({ tenant, operador, memoria, selecionada, recarga, onSelecionar, onNova, onFechar, onAbrirMenu, onRecolher }: Props) {
  const { toast } = useToast();
  const [lista, setLista] = useState<ConversaMeta[]>([]);
  const [contagem, setContagem] = useState({ ativas: 0, arquivadas: 0 });
  const [busca, setBusca] = useState("");
  const [carregando, setCarregando] = useState(false);
  const [editando, setEditando] = useState<number | null>(null);
  const [tituloNovo, setTituloNovo] = useState("");
  const [menu, setMenu] = useState<number | null>(null);
  const buscaRef = useRef<number | null>(null);

  const carregar = useCallback(
    async (termo = "") => {
      setCarregando(true);
      try {
        const r = await listarConversas({
          memoria,
          busca: termo,
          tenant: operador && tenant ? tenant : undefined,
        });
        setLista(r.conversas ?? []);
        setContagem(r.contagem ?? { ativas: 0, arquivadas: 0 });
      } catch (e) {
        toast("conversas: " + (e as Error).message, "erro");
      } finally {
        setCarregando(false);
      }
    },
    [memoria, operador, tenant, toast],
  );

  useEffect(() => {
    void carregar(busca);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memoria, recarga, tenant]);

  /* v3.130: o estado de cada conversa (anel de executando / selo verde de resposta nova)
     muda sozinho — enquanto a tela está à vista, a lista se reconsulta a cada 2 s (v3.132:
     era 10 s: um turno de voz de 19 s terminava antes de o anel aparecer). */
  const buscaAtual = useRef("");
  buscaAtual.current = busca;
  useEffect(() => {
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void carregar(buscaAtual.current.trim());
    }, 2000);
    return () => window.clearInterval(t);
  }, [carregar]);

  /* v3.130: clicar na conversa limpa o selo na hora (o servidor marca "li até aqui" ao abrir) */
  useEffect(() => {
    if (selecionada === null) return;
    setLista((l) => (l.some((x) => x.id === selecionada && Number(x.novas ?? 0) > 0)
      ? l.map((x) => (x.id === selecionada ? { ...x, novas: 0 } : x))
      : l));
  }, [selecionada]);

  /* busca com respiro: cada letra não vira uma requisição */
  const buscar = (termo: string) => {
    setBusca(termo);
    if (buscaRef.current) window.clearTimeout(buscaRef.current);
    buscaRef.current = window.setTimeout(() => void carregar(termo.trim()), 250);
  };

  const salvarTitulo = async (c: ConversaMeta) => {
    const t = tituloNovo.trim();
    setEditando(null);
    if (!t || t === c.titulo) return;
    try {
      await renomearConversa(c.id, t, operador && tenant ? tenant : undefined);
      setLista((l) => l.map((x) => (x.id === c.id ? { ...x, titulo: t } : x)));
    } catch (e) {
      toast("renomear: " + (e as Error).message, "erro");
    }
  };

  const arquivar = async (c: ConversaMeta) => {
    setMenu(null);
    if (!window.confirm(`Arquivar “${c.titulo}”?\n\nEla sai da lista e o histórico continua guardado — nada é apagado.`)) return;
    try {
      await arquivarConversa(c.id, operador && tenant ? tenant : undefined);
      setLista((l) => l.filter((x) => x.id !== c.id));
      setContagem((n) => ({ ...n, ativas: Math.max(0, n.ativas - 1), arquivadas: n.arquivadas + 1 }));
    } catch (e) {
      toast("arquivar: " + (e as Error).message, "erro");
    }
  };

  const grupos: { rotulo: string; itens: ConversaMeta[] }[] = [
    { rotulo: "hoje", itens: lista.filter((c) => dia(c.atualizado_em) === hojeISO()) },
    {
      rotulo: "ontem",
      itens: lista.filter((c) => dia(c.atualizado_em) === ontemISO()),
    },
    {
      rotulo: "anteriores",
      itens: lista.filter((c) => dia(c.atualizado_em) !== hojeISO() && dia(c.atualizado_em) !== ontemISO()),
    },
  ].filter((g) => g.itens.length > 0);

  return (
    <aside className="conv-painel" aria-label="conversas">
      <div className="conv-painel-topo">
        <button className="conv-nova" onClick={onNova} title="começar uma conversa nova (nada é apagado)">
          <span aria-hidden="true">＋</span> nova conversa
        </button>
        {/* v3.85.1 (dono, 27/11): o atalho do menu sai do rodapé. Ao lado da contagem ele
             ia para um canto que ninguém procura — o dono olhou a gaveta e achou que o menu
             não existia. Vem para a linha do topo, com palavra, entre "nova conversa" e o ✕. */}
        {onAbrirMenu && (
          <button className="conv-menu-app" onClick={onAbrirMenu} aria-label="abrir menu do app" title="menu do app">
            ☰ menu
          </button>
        )}
        {onFechar && (
          <button className="conv-fechar" onClick={onFechar} aria-label="fechar lista de conversas">
            ✕
          </button>
        )}
        {/* v3.127.2 (dono, 28/12): no computador a coluna ficava fixa (300 px) sem como
            recolher. O botão recolhe; o topo do chat ganha o "☰ conversas" para reabrir. */}
        {onRecolher && (
          <button
            id="convRecolher"
            className="conv-fechar"
            onClick={onRecolher}
            aria-label="recolher a lista de conversas"
            title="recolher a lista de conversas"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="5" width="18" height="14" rx="2" />
              <path d="M9 5v14" />
              <path d="m16 9-3 3 3 3" />
            </svg>
          </button>
        )}
        {/* T093 (dono, 30/12): no computador o "＋ nova conversa" sai daqui (o "+" do topo
            do chat faz o serviço) e o campo de busca sobe para esta linha; no celular o
            botão largo fica e a busca desce (CSS .conv-nova/.conv-busca). */}
        <input
          className="conv-busca"
          type="search"
          value={busca}
          placeholder="buscar nas conversas…"
          aria-label="buscar nas conversas"
          onChange={(e) => buscar(e.target.value)}
        />
      </div>

      <div className="conv-lista">
        {carregando && !lista.length && <p className="conv-vazio">carregando…</p>}
        {!carregando && !lista.length && (
          <p className="conv-vazio">{busca ? "nada encontrado nesta busca" : "nenhuma conversa ainda — mande a primeira mensagem"}</p>
        )}
        {grupos.map((g) => (
          <div key={g.rotulo} className="conv-grupo">
            <div className="conv-grupo-rotulo">{g.rotulo}</div>
            {g.itens.map((c) => {
              /* v3.130: a lista mostra o estado da conversa — anel azul enquanto executa
                 (respondendo… / executando tarefa… · N na fila) e selo verde com a contagem
                 de respostas novas até o dono abrir. Na conversa aberta na tela, nunca. */
              const novas = c.id === selecionada ? 0 : Number(c.novas ?? 0);
              const status = c.status ?? null;
              const fila = Number(c.fila ?? 0);
              return (
              <div key={c.id} className={"conv-item" + (c.id === selecionada ? " conv-item-on" : "") + (novas > 0 ? " conv-item-nova" : "")}>
                {editando === c.id ? (
                  <input
                    className="conv-renomear"
                    autoFocus
                    value={tituloNovo}
                    onChange={(e) => setTituloNovo(e.target.value)}
                    onBlur={() => void salvarTitulo(c)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void salvarTitulo(c);
                      if (e.key === "Escape") setEditando(null);
                    }}
                  />
                ) : (
                  <button
                    className="conv-item-corpo"
                    onClick={() => {
                      setMenu(null);
                      onSelecionar(c.id);
                    }}
                    title={c.titulo}
                  >
                    <span className="conv-item-titulo">{c.titulo}</span>
                    <span className="conv-item-previa">{c.previa || "—"}</span>
                    {status ? (
                      <span className="conv-item-meta conv-rodando">
                        <span className="conv-anel" aria-hidden="true" />
                        {status === "respondendo" ? "respondendo…" : `executando tarefa…${fila > 0 ? ` · ${fila} na fila` : ""}`}
                      </span>
                    ) : novas > 0 ? (
                      <span className="conv-item-meta">
                        {novas} mensage{novas === 1 ? "m" : "ns"} nova{novas === 1 ? "" : "s"} · {quandoCurto(c.atualizado_em)}
                      </span>
                    ) : (
                      <span className="conv-item-meta">
                        {c.mensagens} mensagen{c.mensagens === 1 ? "" : "s"} · {quandoCurto(c.atualizado_em)}
                        {c.compactado_ate ? " · compactada" : ""}
                      </span>
                    )}
                  </button>
                )}
                {novas > 0 && editando !== c.id ? (
                  <div className="conv-lado">
                    <span className="conv-selo" title={`${novas} resposta${novas === 1 ? "" : "s"} nova${novas === 1 ? "" : "s"}`}>{novas}</span>
                  </div>
                ) : (
                <button
                  className="conv-item-menu"
                  aria-label={`ações de ${c.titulo}`}
                  title="renomear / arquivar"
                  onClick={() => setMenu((m) => (m === c.id ? null : c.id))}
                >
                  ⋯
                </button>
                )}
                {menu === c.id && (
                  <div className="conv-menu" role="menu">
                    <button
                      role="menuitem"
                      onClick={() => {
                        setMenu(null);
                        setTituloNovo(c.titulo);
                        setEditando(c.id);
                      }}
                    >
                      renomear
                    </button>
                    <button role="menuitem" onClick={() => void arquivar(c)}>
                      arquivar
                    </button>
                  </div>
                )}
              </div>
              );
            })}
          </div>
        ))}
      </div>

      <div className="conv-rodape">
        <span>
          {contagem.arquivadas > 0 ? `${contagem.ativas} ativas · ${contagem.arquivadas} arquivadas` : `${contagem.ativas} conversa${contagem.ativas === 1 ? "" : "s"}`}
        </span>
        {/* v3.85.1: o atalho do menu do app mudou para a linha do topo (conv-painel-topo) */}
      </div>
    </aside>
  );
}