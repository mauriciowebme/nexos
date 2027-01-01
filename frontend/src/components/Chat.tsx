import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiErro, blobUrl, get, getStream, post, postStream, qs, subirAnexo, cortarStreams, temFluxoAssistindo } from "../services/api";
import { useToast } from "./Toast";
import { mdParaHtml } from "../lib/md";
import { TelaGerada } from "./TelaGerada";
import { abrirConversa, listarConversas, marcarConversaComoLida, type ConversaMeta, type FechosDaConversa } from "../lib/conversas";
import { useModoConversa } from "../hooks/useModoConversa";
import {
  apararAteSid,
  assinar,
  cancelar,
  chaveConversa,
  definirConversa,
  definirModeloDoChat,
  descartarUltimos,
  pedirParada,
  registrarTarefa,
  estado,
  enviar as enviarNaConversa,
  type AnexoArquivo,
  type AnexoImagem,
  limpar as limparConversa,
  reativar,
  repetirUltima as repetirUltimaNaConversa,
  semear,
  type Estado,
  type EventoTransporte,
  type FerramentaLinha,
  type Linha,
  type SegmentoRastro,
  type Transportar, tarefaViva, falarNoTurno, type AnexoEnviado, type RetratoContexto, velocidadeDoCusto,
  nomeDoCartao, type EstadoTarefaVoz, rotuloDasTarefas, saudacao, quandoCurto } from "../lib/conversa";
import type { ChatHistorico, Compactacao, Provedor, ProviderResp } from "../types";

/** v3.73: número no jeito brasileiro (18.400), porque o do medidor é lido por gente. */
const numBR = (n: number): string => new Intl.NumberFormat("pt-BR").format(Math.round(n));

/** v3.73 (T055): segundo com decimal brasileiro (1,8 s) — "2 s" escondia o que importava. */
const segBR = (ms: number): string => {
  const s = ms / 1000;
  return s < 10 ? String(s.toFixed(1).replace(".", ",")) : String(Math.round(s));
};

/** v3.73.1 (T055): a VELOCIDADE mora na linha de custo da bolha, não só no cabeçalho do rastro.
 *  Motivo medido: resposta sem ferramenta não tem trilha (`rastro: []` no banco), o bloco do
 *  rastro não é renderizado e o número nunca era lido. O `custo` viaja na mensagem, então o
 *  selo também aparece em conversa reaberta. */
const velocidadeTexto = (custo: unknown): string => {
  const v = velocidadeDoCusto(custo);
  if (!v) return "";
  return ` · ${segBR(v.ateLetraMs)}s até a 1ª letra · ${String(v.tokS).replace(".", ",")} tok/s`;
};
const velocidadeTitulo = (custo: unknown): string => {
  const v = velocidadeDoCusto(custo);
  if (!v) return "";
  return (
    ` · escrita: ${v.tokEscrita} tok em ${segBR(v.escritaMs)}s` +
    " (a janela de escrita não inclui espera de ferramenta; contagem chars ÷ 4)"
  );
};

/* ------------------------------------------------------------------ medidor de contexto (v3.73 / T054)
   v3.123 (desenho aprovado 26/12): no rodapé enxuto o medidor é só o anel com a % (um botão
   na linha de estado); o detalhe — barra de fatias, lista e nota — abre ao toque e é lá que
   voltam os números completos que a linha antiga mostrava. */

function MedidorContexto({
  ctx,
  aberto,
  onToggle,
}: {
  ctx: RetratoContexto;
  aberto: boolean;
  onToggle: () => void;
}) {
  const frac = Math.min(1, ctx.tokens / Math.max(1, ctx.disponivel));
  const circ = 2 * Math.PI * 6.5;
  const regua = ctx.origem_contagem === "provedor" ? "contagem do provedor" : "estimativa (chars ÷ 4)";
  const pct = Math.round(frac * 100);
  return (
    <div className="chat-contexto" data-testid="contextoMedidor">
      <button
        type="button"
        className={"chat-contexto-mini" + (aberto ? " aberto" : "")}
        onClick={onToggle}
        aria-expanded={aberto}
        aria-label={`contexto: ${pct}% do teto usados no último envio`}
        data-testid="contextoLinha"
        title={`${numBR(ctx.tokens)} de ${numBR(ctx.disponivel)} tokens · janela ${numBR(ctx.janela)} · reserva de saída ${numBR(ctx.reserva)} · ${regua}`}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" className="fill-none stroke-borda" strokeWidth={2.5} />
          <circle
            cx="8"
            cy="8"
            r="6.5"
            className={"fill-none " + (frac >= 0.9 ? "stroke-vermelho" : "stroke-azul")}
            strokeWidth={2.5}
            strokeLinecap="round"
            strokeDasharray={`${(frac * circ).toFixed(2)} ${circ.toFixed(2)}`}
            transform="rotate(-90 8 8)"
          />
        </svg>
        <span className={"chat-contexto-pct" + (frac >= 0.9 ? " cheio" : "")} data-testid="contextoPct">{pct}%</span>
      </button>
    </div>
  );
}

function MedidorContextoDetalhe({ ctx }: { ctx: RetratoContexto }) {
  const d = ctx.detalhe;
  const soma = Math.max(1, d.prompt + d.conversa + d.ferramentas);
  const aprox = ctx.estimado ? "~" : "";
  const regua = ctx.origem_contagem === "provedor" ? "contagem do provedor" : "estimativa (chars ÷ 4)";
  const teto =
    ctx.origem_janela === "configurada"
      ? "janela configurada"
      : ctx.origem_janela === "detectada"
        ? "janela detectada"
        : ctx.origem_janela || "janela";
  return (
    <div className="chat-contexto-detalhe" data-testid="contextoDetalhe">
      <p className="chat-contexto-cab">
        <span className="chat-contexto-num" data-testid="contextoNumeros">
          {aprox}
          {numBR(ctx.tokens)} <span className="chat-contexto-teto">/ {aprox}{numBR(ctx.disponivel)} tokens</span>
        </span>
        <span className="chat-contexto-fonte" data-testid="contextoOrigem">{regua} · teto {teto}</span>
      </p>
      <div className="chat-contexto-barra" role="img" aria-label={`prompt ${numBR(d.prompt)}, conversa ${numBR(d.conversa)}, ferramentas ${numBR(d.ferramentas)} tokens`}>
        <i className="chat-contexto-fatia chat-contexto-prompt" style={{ width: `${(d.prompt / soma) * 100}%` }} />
        <i className="chat-contexto-fatia chat-contexto-conversa" style={{ width: `${(d.conversa / soma) * 100}%` }} />
        <i className="chat-contexto-fatia chat-contexto-ferramentas" style={{ width: `${(d.ferramentas / soma) * 100}%` }} />
      </div>
      <ul className="chat-contexto-lista">
        <li><i className="chat-contexto-ponto chat-contexto-prompt" />prompt de sistema — <b>{numBR(d.prompt)}</b> tok</li>
        <li><i className="chat-contexto-ponto chat-contexto-conversa" />conversa (histórico + pergunta) — <b>{numBR(d.conversa)}</b> tok</li>
        <li><i className="chat-contexto-ponto chat-contexto-ferramentas" />ferramentas — <b>{numBR(d.ferramentas)}</b> tok</li>
      </ul>
      <p className="chat-contexto-nota">
        {ctx.origem_contagem === "provedor"
          ? "o total é a contagem real do provedor; as fatias são a nossa régua ajustada proporcionalmente (o provedor não manda a partição)"
          : "número estimado com a mesma régua que corta o payload (chars ÷ 4) — o provedor não devolveu contagem nesta chamada"}
        {" · "}o teto já desconta a reserva de {numBR(ctx.reserva)} tok para a resposta
      </p>
    </div>
  );
}

/** linha de status da tarefa viva (GET /chat/tarefas e GET /chat/tarefa/:id) */
type TarefaStatus = { id: string; pergunta?: string; status: string; parcial: string; ferramentas?: unknown[]; telas?: unknown[]; aviso?: string | null; conversa_id?: number | null; tarefa_id?: string | null; tarefa_ids?: string[] };

type FechoTexto = { estado: "aguardando" | "pronto" | "erro"; tarefa_id: string | null };
/* v3.118.0: os estados do pedido falado continuam visíveis enquanto o servidor trabalha. */
const ROTULO_TAREFA_VOZ: Record<EstadoTarefaVoz, string> = {
  pendente: "Aguardando resultado…",
  na_fila: "Na fila",
  rodando: "Em execução",
  terminou: "Concluída",
  falhou: "Falhou",
  cancelado: "Cancelada",
};
type FilaFechosTexto = {
  id: number;
  chave: string;
  origem: string;
  escopo: string;
  cursor: string | null;
  pendentes: Set<string>;
  vistos: Set<string>;
};

const INTERVALO_FECHO_TEXTO = 1500;

function ehDelegacao(f: Pick<FerramentaLinha, "servidor" | "nome"> | null | undefined): boolean {
  return f?.servidor === "agente" && f.nome === "delegar";
}

/** v3.3: lê o stream de uma tarefa no servidor, RELIGANDO em queda de rede (até 3×, backoff).
 *  Queda de conexão ≠ falha: a tarefa vive no servidor; se o stream quebrar, consulta o
 *  estado e reanexa. Devolve os dados do `fim` (ou reconstrói do GET se terminou no vão). */
/** v3.39.2: `tenant` é OBRIGATÓRIO na leitura quando o POST mandou um — a tarefa nasce
 *  com o tenant do foco (operador) e `verTarefa` filtra por ele; sem o parâmetro o servidor
 *  resolve o tenant do usuário, não acha a linha e devolve 404 "tarefa não encontrada"
 *  (a resposta existe e aparece no refresh — o defeito era só na leitura). */
async function bombearTarefa(
  id: string,
  onEvent: (e: EventoTransporte) => void,
  tenant?: string,
): Promise<Record<string, unknown> | null> {
  const busca = tenant ? "?" + qs({ tenant }) : "";
  let dados: Record<string, unknown> | null = null;
  /* v3.68: a contagem de tentativas é de FALHAS SEGUIDAS sem sinal de vida. Antes, cada
     vez que a aba voltava de segundo plano e a tela cortava o stream para revalidar o
     status gastava uma tentativa — 4 idas e vindas matavam o turno com "sem conexão"
     mesmo com o servidor respondendo. Stream que entregou evento = conexão saudável. */
  let seguidas = 0;
  for (;;) {
    let recebeu = false;
    try {
      await getStream(`/chat/tarefa/${id}/stream${busca}`, (e) => {
        recebeu = true;
        if (e.tipo === "fim") dados = e.dados as Record<string, unknown>;
        onEvent(e as EventoTransporte);
      });
      return dados; // stream fechou de verdade (fim, erro ou corrida tratada no servidor)
    } catch (e) {
      if (e instanceof ApiErro && e.status === 404) throw e; // tarefa sumiu: não tem o que religar
      /* rede/proxy caiu no meio: perguntar ao servidor o que houve, sem confiar no stream */
      let t: TarefaStatus | null = null;
      try {
        t = await get<TarefaStatus>(`/chat/tarefa/${id}${busca}`);
      } catch {
        /* servidor inacessível também: tratar como rodando e tentar de novo */
      }
      if (t && t.status !== "rodando") {
        if (t.status === "terminou") return {
          resposta: t.parcial, ferramentas: t.ferramentas ?? [], telas: t.telas ?? [], aviso: t.aviso ?? null,
          conversa_id: t.conversa_id, tarefa_id: t.tarefa_id, tarefa_ids: t.tarefa_ids,
        };
        throw new ApiErro(0, t.aviso || "a tarefa falhou");
      }
      /* servidor respondeu o status (ou o stream entregou vida) = conexão saudável:
         o corte foi nosso (volta de aba) ou do vigia — reata sem gastar orçamento.
         Orçamento é só para SERVIDOR INALCANÇÁVEL de verdade. */
      if (recebeu || t) seguidas = 0;
      else if (++seguidas > 3) throw new ApiErro(0, "sem conexão com o servidor");
      await new Promise((r) => setTimeout(r, 500 * 2 ** Math.min(seguidas, 3)));
      if (t) onEvent({ tipo: "parcial", texto: t.parcial }); // ressincroniza a base antes de reanexar
    }
  }
}

/** traduz o que a compactação fez em uma linha honesta (nada de "resumido por IA") */
function textoCompacto(c?: Compactacao | null): string | undefined {
  if (!c) return undefined;
  const partes: string[] = [];
  if (c.resumidas) partes.push(`${c.resumidas} mensagem(ns) antigas viraram 1 linha`);
  if (c.aparadas) partes.push(`${c.aparadas} resultado(s) de ferramenta cortado(s)`);
  if (c.descartadas) partes.push(`${c.descartadas} descartada(s) do mais antigo`);
  if (!c.coube) partes.push("nem assim coube: enviou só instruções + pergunta");
  if (!partes.length) return undefined;
  return `histórico compactado: ${partes.join(" · ")} · ${c.tokens}/${c.disponivel} tokens (${c.origem_janela})`;
}

/* ------------------------------------------------------------------ rastro do turno (v3.15) */

const RASTRO_CHAVE = "nexos:rastro-expandido";
/** v3.139: modelo escolhido na conversa (vale para o próximo turno), guardado no navegador */
const MODELO_CHAT_CHAVE = "nexos:modelo-chat";

/* v3.22 (preview aprovado): exemplos do estado vazio — textos literais da maquete aprovada.
   O clique preenche o campo com o `t`; o `sub` é só a legenda do chip. */
/* v3.84 (dono, 27/11): os cartões mostram o que o Nexos SABE FAZER, não quatro jeitos
   de perguntar a mesma coisa. Escolhidos por ele: (1) memória e (2) pesquisa web rodam
   SÓ no servidor — funcionam com ou sem cliente pareado; (3) planilha/CSV sai do sandbox
   e volta como anexo (openpyxl instalado sob demanda); (4) é o teste do cliente: toca a
   máquina pareada e mostra se ela está viva. */
type ExemploCartao = { t: string; sub: string; pedido?: string };

const EXEMPLOS_VAZIO: ExemploCartao[] = [
  { t: "o que meus documentos dizem sobre isso?", sub: "busca na memória" },
  { t: "pesquise na web e monte um painel html com links e datas", sub: "pesquisa web + tela" },
  { t: "monta uma planilha com o que eu mandar", sub: "planilha ou CSV" },
  { t: "testa o cliente da minha máquina", sub: "máquinas pareadas" },
] as const;

/* As ferramentas internas do nexos têm nome em inglês no MCP; a linha do rastro fala como a
   tela (o jeito do IA_GO, que tem mapa de rótulos). Ferramenta de servidor externo mantém o
   nome que o servidor deu — inventar rótulo alheio seria mentira. */
const ROTULOS_FERRAMENTA: Record<string, string> = {
  delegar: "ao subagente",
  subagente_status: "o subagente",
  subagente_falar: "o subagente",
  subagente_cancelar: "o subagente",
  subagente_remover: "da fila",
  health: "a saúde do servidor",
  gerir_habilidades: "as habilidades da conta",
  ler_habilidade: "a habilidade",
  search: "a busca semântica",
  ingest: "a ingestão",
  ingest_status: "o estado da ingestão",
  list_docs: "os documentos",
  delete_doc: "apagar documento",
  upload_file: "subir arquivo",
  get_file: "baixar arquivo",
  edit_doc: "editar documento",
  rename_doc: "renomear documento",
  archive_doc: "arquivar documento",
  list_gavetas: "as gavetas",
  create_gaveta: "criar gaveta",
  delete_gaveta: "apagar gaveta",
  chat: "o chat",
  listar_usuarios: "os usuários",
  criar_usuario: "criar usuário",
  apagar_usuario: "apagar usuário",
  esquecimento: "o esquecimento",
  config_provider: "a configuração do modelo",
  web_search: "a busca na web",
  web_open: "a leitura da página",
  /* v3.41 — ferramentas de máquina: sem entrada aqui o rastro imprimia o nome cru do MCP
     ("Consultando rodar_comando"), único lugar da tela em snake_case. */
  listar_arquivos: "os arquivos da máquina",
  ler_arquivo: "o arquivo na máquina",
  escrever_arquivo: "o arquivo na máquina",
  buscar_arquivos: "arquivos na máquina",
  grep_remoto: "o texto nos arquivos",
  editar_no_local: "a edição no arquivo",
  estado_maquina: "o estado da máquina",
  processos: "os processos",
  janelas: "as janelas",
  area_transferencia: "a área de transferência",
  falar: "a fala na máquina",
  abrir: "a abertura na máquina",
  servicos: "os serviços",
  eventos: "os eventos",
  rede: "a rede da máquina",
  esperar_arquivo: "o arquivo esperado",
  power: "a energia da máquina",
  rodar_lote: "o lote de comandos",
  sessao: "a sessão de pasta",
  git_remoto: "o git na máquina",
  metricas: "as métricas da máquina",
  gerar_pareamento: "o pareamento da máquina",
  maquinas_online: "as máquinas online",
  analisar_imagem: "a imagem",
};

/* v3.41 — o verbo diz o que a ferramenta FAZ. "Consultando" em tudo era mentira em
   escrever_arquivo, rodar_comando e nas de apagar. */
const VERBO_FERRAMENTA: Record<string, string> = {
  delegar: "Passando",
  subagente_status: "Vendo",
  subagente_falar: "Ajustando",
  subagente_cancelar: "Cancelando",
  subagente_remover: "Removendo",
  escrever_arquivo: "Escrevendo", editar_no_local: "Editando", edit_doc: "Editando",
  upload_file: "Enviando", ingest: "Ingerindo", create_gaveta: "Criando",
  criar_usuario: "Criando", gerar_pareamento: "Gerando",
  delete_doc: "Apagando", delete_gaveta: "Apagando", apagar_usuario: "Apagando",
  rodar_comando: "Rodando", rodar_lote: "Rodando", abrir: "Abrindo", falar: "Falando",
  power: "Ligando/desligando", git_remoto: "Rodando", esperar_arquivo: "Esperando",
  config_provider: "Configurando", rename_doc: "Renomeando", archive_doc: "Arquivando",
  search: "Buscando", web_search: "Buscando", buscar_arquivos: "Buscando",
  grep_remoto: "Buscando", list_docs: "Listando", list_gavetas: "Listando",
  listar_arquivos: "Listando", listar_usuarios: "Listando", maquinas_online: "Listando",
  processos: "Listando", janelas: "Listando", servicos: "Listando",
  ler_arquivo: "Lendo", get_file: "Baixando", analisar_imagem: "Analisando",
  web_open: "Abrindo", gerir_habilidades: "Organizando", ler_habilidade: "Lendo",
};

function verboFerramenta(nome: string): string {
  return VERBO_FERRAMENTA[nome] ?? "Consultando";
}

function rotuloFerramenta(s: { servidor: string; nome: string }): string {
  const interno = s.servidor === "nexos" || s.servidor === "minirag" || s.servidor === "?";
  if ((interno || s.servidor === "agente") && ROTULOS_FERRAMENTA[s.nome]) return ROTULOS_FERRAMENTA[s.nome];
  return interno ? s.nome : `${s.servidor} · ${s.nome}`;
}

function rotuloChipFerramenta(f: FerramentaLinha, detalhe = false): string {
  if (f.servidor === "agente" && ROTULOS_FERRAMENTA[f.nome]) {
    return `${verboFerramenta(f.nome)} ${rotuloFerramenta(f)}`;
  }
  const interno = f.servidor === "nexos" || f.servidor === "minirag";
  if (detalhe) return `${interno ? "Nexos" : f.servidor} · ${f.nome}`;
  return interno ? f.nome : `${f.servidor}·${f.nome}`;
}

/** O rastro do turno: a trilha do que aconteceu, na ordem, dentro da mesma bolha — o jeito
 *  do assistente do IA_GO. Narração em cinza, pensamento em roxo com o tempo dele, ferramenta
 *  em azul com o tempo dela. Aberto enquanto o turno vive, recolhido quando acaba; a escolha
 *  do usuário vale para todas as mensagens. A resposta final não entra aqui: ela é a bolha. */
function Rastro({
  segmentos,
  vivo,
  detalhes,
  aberto,
  travado,
  onToggle,
  ms,
  inicio,
  custo,
}: {
  segmentos: SegmentoRastro[];
  vivo: boolean;
  detalhes: FerramentaLinha[];
  aberto: boolean;
  travado?: boolean;
  onToggle: (atual: boolean) => void;
  /** v3.34: duração do turno medida pelo servidor (é o tempo do cabeçalho) */
  ms?: number;
  /** v3.34: quando o turno começou (relógio andando enquanto ele vive) */
  inicio?: number;
  /** v3.73 (T055): o que o turno mediu da ESCRITA (custo do `fim`) — sem medição, nada aparece */
  custo?: Record<string, unknown> | null;
}) {
  const corpo = useRef<HTMLDivElement | null>(null);
  const colado = useRef(true);
  /* v3.34 — CRONOLOGIA: a trilha é ordenada pelo instante em que cada passo aconteceu (`em`),
     nunca pela ordem de chegada. Mensagem antiga, sem `em`, mantém a ordem gravada. */
  /* sem memo: a trilha é MUTADA no lugar (push/Object.assign) enquanto o turno corre, então a
     referência do array não muda e um `useMemo` devolveria a ordem velha. Ordenar 5-30 linhas
     a cada quadro não custa nada. */
  const trilha = segmentos.every((s) => typeof s.em === "number")
    ? [...segmentos].sort((a, b) => (a.em as number) - (b.em as number))
    : segmentos;
  const ultimo = trilha[trilha.length - 1];
  const pensando = vivo && ultimo?.tipo === "pensamento" && ultimo.vivo === true;
  const ferramentando = vivo && trilha.some((s) => s.tipo === "ferramenta" && s.vivo);
  const [ticoque, setTicoque] = useState(0);

  useEffect(() => {
    if (!pensando && !ferramentando) return;
    const t = setInterval(() => setTicoque((v) => v + 1), 1000);
    return () => clearInterval(t);
  }, [pensando, ferramentando]);

  /* o pensamento cresce POR DENTRO do bloco, que tem altura própria com rolagem: enquanto
     escreve, o bloco fica colado na última linha que chegou. Se você subir lá dentro para
     reler, ele para de puxar e te deixa em paz. (o defeito que o dono mostrou no celular) */
  useEffect(() => {
    const p = corpo.current;
    if (!p) {
      colado.current = true;
      return;
    }
    if (colado.current && pensando) p.scrollTop = p.scrollHeight;
  });

  const segundosVivos =
    pensando && ultimo?.tipo === "pensamento" && ultimo.inicio
      ? Math.max(0, Math.round((Date.now() - ultimo.inicio) / 1000))
      : 0;
  /* v3.34: o tempo do cabeçalho é o do TURNO (medido pelo servidor ao fechar; relógio andando
     enquanto ele vive). Antes somava só os trechos e anunciava "3s" num turno de 40s. */
  void ticoque; // é o que faz o relógio do bloco ao vivo andar
  /* turno medido pelo servidor > relógio andando > soma dos trechos (mensagem antiga, sem `ms`) */
  const somaMs = trilha.reduce((a, s) => a + ("ms" in s ? s.ms : 0), 0);
  const total = ms && ms > 0
    ? Math.max(1, Math.round(ms / 1000))
    : inicio
      ? Math.max(1, Math.round((Date.now() - inicio) / 1000))
      : Math.max(1, Math.round(somaMs / 1000));
  const posTools = trilha.map((s, i) => (s.tipo === "ferramenta" ? i : -1)).filter((i) => i >= 0);
  /* v3.73 (T055): a escrita medida pelo servidor (só existe no streaming). Sem medição, a
     tela não mostra número nenhum — é melhor vazio do que número inventado. */
  const ateLetra = Math.max(0, Number(custo?.ms_ate_primeira_letra ?? 0));
  const escrita = Math.max(0, Number(custo?.ms_escrita ?? 0));
  const tokS = Number(custo?.tok_s ?? 0);

  return (
    <div className="rastro" data-testid="rastroBloco">
      <button
        type="button"
        className="rastro-cab"
        onClick={() => onToggle(aberto)}
        aria-expanded={aberto}
        data-testid="rastroCab"
        disabled={travado}
        title={
          travado
            ? "aberto enquanto processa — recolhe quando a conclusão começa"
            : aberto
              ? "recolher o rastro do turno"
              : "ver o rastro do turno"
        }
      >
        <span
          data-testid="rastroVelocidade"
          title={
            ateLetra > 0 && escrita > 0
              ? "tempo do turno inteiro · tempo até a primeira letra escrita · velocidade de escrita " +
                "(a janela de escrita não inclui espera de ferramenta)"
              : "tempo do turno inteiro"
          }
        >
          <b>Rastro do turno</b>
          {` · ${trilha.length} etapa${trilha.length === 1 ? "" : "s"} · ${total}s`}
          {/* v3.73 (T055): a contagem de etapas não dizia o que importava — travou antes de
              começar ou escreveu devagar? Só aparece no turno MEDIDO (streaming). */}
          {ateLetra > 0 && escrita > 0 && tokS > 0
            ? ` · ${segBR(ateLetra)}s até a 1ª letra · ${tokS} tok/s`
            : ""}
        </span>
        <span className="ml-auto">{aberto ? "▴" : "▾"}</span>
      </button>

      {aberto ? (
        <div className="rastro-corpo" data-testid="rastroCorpo">
          {trilha.map((s, i) => {
            if (s.tipo === "narracao") {
              /* v3.72: a narração é ESCRITA na trilha. Enquanto a rodada não se denuncia, a
                 linha está viva (ponto pulsando); ao fechar vira fala definitiva. */
              return (
                <div className="rastro-linha rastro-narra" key={`n${i}`} data-testid={s.vivo ? "rastroNarracaoViva" : "rastroNarracao"}>
                  <i className={s.vivo ? "rastro-ponto animate-pulse" : "rastro-ponto"} />
                  <span>{s.texto}{s.vivo ? "▌" : ""}</span>
                </div>
              );
            }
            if (s.tipo === "interrupcao") {
              /* v3.43: a fala da pessoa no MEIO do turno — marcada na trilha, onde chegou */
              return (
                <div className="rastro-linha rastro-interrupcao" key={`i${i}`} data-testid="rastroInterrupcao">
                  <i className="rastro-ponto rastro-ponto-amarelo" />
                  <span>
                    <b>você, no meio:</b> {s.texto}
                  </span>
                </div>
              );
            }
            if (s.tipo === "aviso") {
              /* v3.82 (T066): resposta vazia do provedor — o turno foi repetido sozinho.
                 Fica na trilha (não na cara): aconteceu, foi tratado, a resposta chegou. */
              return (
                <div className="rastro-linha" key={`a${i}`} data-testid="rastroAviso">
                  <i className="rastro-ponto rastro-ponto-amarelo" />
                  <span>{s.texto}</span>
                </div>
              );
            }
            if (s.tipo === "guarda") {
              /* v3.74 (T056/T057): o guarda do laço — o servidor percebeu que o modelo
                 repetiu a mesma chamada, ou que a saída grande foi aparada no teto do
                 modelo (3.77: não nasce mais arquivo na pasta da conta).
                 Linha na trilha, no ponto em que aconteceu (o dono vê a máquina trabalhar). */
              return (
                <div className="rastro-linha rastro-guarda" key={`g${i}`} data-testid="rastroGuarda">
                  <i className="rastro-ponto rastro-ponto-neutra" />
                  <span>{s.texto}</span>
                </div>
              );
            }
            if (s.tipo === "ferramenta") {
              const d = detalhes[posTools.indexOf(i)] as FerramentaLinha | undefined;
              /* v3.34: linha VIVA — aparece quando a ferramenta começa e conta o tempo dela
                 (antes a linha só nascia no fim e a trilha parecia parada/torta ao vivo) */
              if (s.vivo) {
                const seg = s.inicio ? Math.max(0, Math.round((Date.now() - s.inicio) / 1000)) : 0;
                return (
                  <div className="rastro-linha rastro-tool" key={`f${i}`} data-testid="rastroFerramentaViva">
                    <i className="rastro-ponto rastro-ponto-azul animate-pulse" />
                    <span>{`${verboFerramenta(s.nome)} ${rotuloFerramenta(s)}… ${seg}s`}</span>
                  </div>
                );
              }
              return (
                <div className="rastro-linha rastro-tool" key={`f${i}`} data-testid="rastroFerramenta">
                  <i className="rastro-ponto rastro-ponto-azul" />
                  <details className="rastro-tool-detalhe">
                    <summary>
                      {`${verboFerramenta(s.nome)} ${rotuloFerramenta(s)} · ${Math.max(1, Math.round(s.ms / 1000))}s `}
                      <span className={s.ok ? "txt-ok" : "txt-erro"}>{s.ok ? "✓" : "✕"}</span>
                      {d && (d.resumo || (d.args && Object.keys(d.args as object).length)) ? " · detalhe" : ""}
                    </summary>
                    {d ? (
                      <div className="rastro-tool-info">
                        {d.args && Object.keys(d.args as object).length ? (
                          <div className="mono break-all">{JSON.stringify(d.args)}</div>
                        ) : null}
                        {d.resumo ? <div className="sub2 break-all">{d.resumo}</div> : null}
                      </div>
                    ) : null}
                  </details>
                </div>
              );
            }
            const seg = Math.max(0, Math.round((s.ms || 0) / 1000));
            return (
              <div className="rastro-pensa" key={`p${i}`} data-testid="rastroPensamento">
                <div className="rastro-linha rastro-pensa-cab">
                  <i className="rastro-ponto rastro-ponto-roxo" />
                  <span>{s.vivo ? `Pensando… ${segundosVivos}s` : s.ms > 0 ? `Pensou por ${seg}s` : "Pensou"}</span>
                </div>
                {s.texto ? (
                  <div
                    className="racio-txt rastro-pensa-txt"
                    data-testid="rastroPensaTxt"
                    ref={s.vivo ? corpo : undefined}
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      colado.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                    }}
                  >
                    {s.texto}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** Chat: conversa com o provider; as ferramentas vêm do MCP ligado e ficam registradas na mensagem.
 *  Você pode emendar perguntas: entram na fila e saem uma por vez, na ordem.
 *  v3.0: a conversa mora em `lib/conversa` (fora do React). Você troca de página no painel, vai
 *  olhar a Busca ou outra gaveta, e o que o agente está fazendo NÃO é interrompido por isso —
 *  ao voltar, a bolha está lá, maior, com o tempo certo desde o começo. */

/** v3.44 — arquivo que a máquina mandou. Imagem vira miniatura clicável; o resto vira
 *  cartão com nome e tamanho. O GET leva a chave no header (por isso blob URL). */
function AnexoBolha({ a }: { a: AnexoArquivo }) {
  const [url, setUrl] = useState("");
  const [erro, setErro] = useState("");
  const img = String(a.mime || "").startsWith("image/");
  useEffect(() => {
    let vivo = true;
    let criada = "";
    blobUrl(`/anexos/${a.id}`)
      .then((u) => {
        if (!vivo) { URL.revokeObjectURL(u); return; }
        criada = u;
        setUrl(u);
      })
      .catch((e) => vivo && setErro(String((e as Error)?.message ?? e)));
    return () => {
      vivo = false;
      if (criada) URL.revokeObjectURL(criada);
    };
  }, [a.id]);
  const kb = a.bytes >= 1048576 ? `${(a.bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(a.bytes / 1024))} KB`;
  const baixarAgora = () => {
    if (!url) return;
    const el = document.createElement("a");
    el.href = url;
    el.download = a.nome;
    el.click();
  };
  return (
    <div className="chat-arquivo">
      {img && url ? (
        <img src={url} alt={a.nome} className="chat-arquivo-img" onClick={() => window.open(url, "_blank")} />
      ) : null}
      <div className="chat-arquivo-rodape">
        <span className="chat-arquivo-nome" title={a.nome}>{a.nome}</span>
        <span className="sub2">{kb}</span>
        <button className="btn btn-mini" onClick={baixarAgora} disabled={!url} title="baixar o arquivo">
          baixar
        </button>
      </div>
      {erro ? <span className="sub2">anexo indisponível: {erro}</span> : null}
    </div>
  );
}

export function Chat({
  escopo,
  nome = "",
  onAbrirConversa,
  operador,
  provider,
  onProviderConfirmado,
  onIrConfig,
  onAbrirConversas,
  onNova,
  conversasRecolhidas = false,
  conversaId,
  onTurnoFim,
  onRascunhoGravado,
  gavetas,
  onTrocarGaveta,
  resetSinal,
}: {
  escopo: { tenant: string; memoria: string };
  operador: boolean;
  /** v3.81: a conversa aberta (null = rascunho, a primeira mensagem cria a conversa) */
  conversaId: number | null;
  /** um turno terminou de gravar: a lista lateral recarrega (título, data, prévia) */
  onTurnoFim: () => void;
  onRascunhoGravado: (id: number) => void;
  gavetas: { memoria: string; rotulo: string; fixada: boolean }[];
  onTrocarGaveta: (memoria: string) => void;
  /** v3.81: "+ nova conversa" no painel lateral — o chat limpa a tela, o servidor não apaga nada */
  resetSinal: number;
  /** v3.16: o provider (e o modelo em uso) agora é buscado pelo App e mostrado na
   * lateral; o Chat recebe por props — a pílula do topo saiu de cena. */
  provider: ProviderResp | null;
  /** uma resposta que chegou é prova de que o provider está vivo mesmo se o fetch
   * pegou "não configurado" (o dono ligou o provider depois do login). */
  onProviderConfirmado: () => void;
  onIrConfig: () => void;
  /** v3.81: abre a coluna de conversas no celular (a lista vive em gaveta) */
  onAbrirConversas: () => void;
  /** v3.105: "nova conversa" fora da gaveta — o botão do topo no celular usa o mesmo caminho */
  onNova: () => void;
  /** v3.127.2: no computador a coluna de conversas está recolhida (o topo ganha "conversas") */
  conversasRecolhidas?: boolean;
  /** v3.142: o nome de quem está falando — o cumprimento da tela de nova conversa */
  nome?: string;
  /** v3.142: clicar num resumo abre aquela conversa */
  onAbrirConversa?: (id: number) => void;
}) {
  const { toast } = useToast();
  const [memoria, setMemoria] = useState(escopo.memoria);
  const [pergunta, setPergunta] = useState("");
  const [espera, setEspera] = useState(0);
  /* rolagem respeitando quem manda: a tela SÓ desce sozinha se você já estiver no fim.
     (antes descia a cada tique do cronômetro e não deixava ler a resposta nem digitar) */
  const area = useRef<HTMLDivElement>(null);
  const campoRef = useRef<HTMLTextAreaElement>(null);
  /* v3.41 — imagens coladas (Ctrl+V) no campo: vão junto com a pergunta e o modelo VÊ a imagem.
     Sem texto, a pergunta vira "Analise a imagem que colei." para o turno nunca ir vazio. */
  const [anexos, setAnexos] = useState<AnexoImagem[]>([]);
  /* v3.46 — arquivos grandes: sobem em blocos para o servidor e só o id viaja na mensagem */
  const [arquivos, setArquivos] = useState<AnexoEnviado[]>([]);
  const [subindo, setSubindo] = useState<{ nome: string; pct: number } | null>(null);
  /** v3.48 (T049) — UM seletor só: imagem pequena vai inline (o modelo vê), o resto vai por upload */
  const arquivoRef = useRef<HTMLInputElement>(null);
  const colado = useRef(true);
  /* v3.39.4: marca que o PRÓXIMO evento de scroll foi disparado por nós (irParaOFim).
     Sem isso, o próprio scroll programático era lido como "o usuário saiu do fim" e
     desligava o acompanhamento — era o "pedacinho que não desce" no meio do streaming. */
  const programando = useRef(false);
  const [noFundo, setNoFundo] = useState(true);
  const [novoAbaixo, setNovoAbaixo] = useState(false);
  /* ---------------- v3.18: edição de pergunta, ditado por voz, rascunho por gaveta ---------------- */
  const [editando, setEditando] = useState<number | null>(null); // sid da pergunta que está sendo editada
  const [ditando, setDitando] = useState(false);
  /* v3.31.1 (dono, 27/10): o popover "⚙ ferramentas" guarda provider/modelo e exportar;
     no piso ficam engrenagem, "nova conversa", campo, mic e enviar. */
  const [ajustesAberto, setAjustesAberto] = useState(false);
  /* v3.84: os cartões da tela inicial vêm das HABILIDADES favoritas da conta; sem nenhuma,
     fica o conjunto padrão do código (a home nunca abre vazia). */
  const [cartoes, setCartoes] = useState<ExemploCartao[]>(EXEMPLOS_VAZIO);
  /* v3.142 (dono, 31/12): a tela de nova conversa abre com os resumos das últimas 5 conversas
     (título + última resposta + quando). Lê da lista que já existe — sem chamar o modelo. */
  const [resumos, setResumos] = useState<ConversaMeta[]>([]);
  useEffect(() => {
    if (conversaId !== null) return;
    let vivo = true;
    listarConversas({ memoria: escopo.memoria, tenant: escopo.tenant, limit: 5 })
      .then((r) => {
        if (!vivo) return;
        setResumos((r.conversas ?? []).filter((c) => Number(c.mensagens ?? 0) > 0).slice(0, 5));
      })
      .catch(() => { /* sem lista: a tela fica como era */ });
    return () => { vivo = false; };
  }, [conversaId, escopo.memoria, escopo.tenant, resetSinal]);
  /* v3.143 (dono, 31/12): o briefing é escrito pelo modelo — mensagem otimista com o nome da
     pessoa + onde as últimas conversas pararam. Sem modelo, cai no cumprimento pela hora. */
  const [briefing, setBriefing] = useState<{ titulo: string; briefing: string } | null>(null);
  useEffect(() => {
    if (conversaId !== null) return;
    let vivo = true;
    get<{ titulo: string; briefing: string }>(
      "/chat/briefing?" + qs({ memoria: escopo.memoria, tenant: escopo.tenant, nome, hora: saudacao(new Date().getHours()) }),
    )
      .then((r) => { if (vivo) setBriefing(r && r.titulo ? r : null); })
      .catch(() => { if (vivo) setBriefing(null); });
    return () => { vivo = false; };
  }, [conversaId, escopo.memoria, escopo.tenant, nome, resetSinal]);
  const ajustesRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ajustesAberto) return;
    const fora = (e: MouseEvent | TouchEvent) => {
      if (ajustesRef.current && !ajustesRef.current.contains(e.target as Node)) setAjustesAberto(false);
    };
    const tecla = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAjustesAberto(false);
    };
    document.addEventListener("mousedown", fora);
    document.addEventListener("touchstart", fora);
    document.addEventListener("keydown", tecla);
    return () => {
      document.removeEventListener("mousedown", fora);
      document.removeEventListener("touchstart", fora);
      document.removeEventListener("keydown", tecla);
    };
  }, [ajustesAberto]);
  const recRef = useRef<{ stop(): void } | null>(null);
  /* T014: trocar de gaveta não mata o texto que você começou a digitar na outra */
  const rascunhos = useRef(new Map<string, string>());
  const perguntaRef = useRef(pergunta);
  perguntaRef.current = pergunta;
  /* v3.15: abrir/recolher o rastro é preferência do usuário e vale para TODAS as mensagens
     (o jeito do IA_GO). Sem escolha ainda: aberto enquanto o turno vive, recolhido no fim. */
  const [rastroPref, setRastroPref] = useState<"1" | "0" | null>(
    () => (localStorage.getItem(RASTRO_CHAVE) === "1" ? "1" : localStorage.getItem(RASTRO_CHAVE) === "0" ? "0" : null),
  );
  /* v3.28 (dono, 27/10): o rastro fica SEMPRE aberto até a CONCLUSÃO começar — isto é,
     enquanto o turno processa e ainda não há nada produzido. Quando a resposta começa
     a ser escrita, vale a preferência do usuário (aberto/recolhido) em todas as mensagens.
     v3.30.2 (dono, 27/10): a tela gerada É conclusão — o rastro fecha assim que o código
     da tela começa a aparecer (senão a caixa parecia mais um passo do rastro). */
  const emProcesso = (vivo: boolean, texto: string, produzindo?: boolean) =>
    vivo && !texto.trim() && !produzindo;
  const rastroAberto = (vivo: boolean, texto: string, produzindo?: boolean) =>
    emProcesso(vivo, texto, produzindo) ? true : rastroPref === "1";
  /* "já tem produto na tela" = o código da tela começou a nascer ou a tela está pronta */
  const produzindo = (m: { codigo?: string; telas?: unknown[] }) =>
    Boolean(m.codigo && m.codigo.length) || Boolean(m.telas && m.telas.length);
  function alternarRastro(atual: boolean) {
    const novo = atual ? "0" : "1";
    localStorage.setItem(RASTRO_CHAVE, novo);
    setRastroPref(novo);
  }

  useEffect(() => {
    get<{ habilidades: { nome: string; quando_usar: string }[] }>("/habilidades?favoritas=1")
      .then((r) => {
        const lista = r.habilidades ?? [];
        if (!lista.length) return;
        const favoritas = lista.map((h) => ({
          t: h.nome,
          sub: h.quando_usar || "habilidade",
          pedido: `use a habilidade "${h.nome}"`,
        }));
        /* favorita primeiro; se sobrar espaço, completa com os padrão — home com um cartão
           só parece tela quebrada, e a lista inteira vive na tela Habilidades. */
        setCartoes([...favoritas, ...EXEMPLOS_VAZIO].slice(0, 4));
      })
      .catch(() => undefined);
  }, []);

  const tenantParam = operador && escopo.tenant ? escopo.tenant : undefined;
  /* Cada rascunho mantém sua fila até a conversa ser aberta pelo id retornado no turno. */
  const chaveRascunho = `${chaveConversa(escopo.tenant, escopo.memoria)}|rascunho:${resetSinal}`;
  const chave = conversaId ? chaveConversa(escopo.tenant, `c${conversaId}`) : chaveRascunho;
  /* até onde o resumo da compactação cobriu (id da mensagem) — desenha a marca na conversa */
  const [compactadoAte, setCompactadoAte] = useState<number | null>(null);
  /* o painel pediu "nova conversa": limpa a tela (sem tocar no histórico guardado) */
  const resetRef = useRef(resetSinal);
  useEffect(() => {
    if (resetSinal === resetRef.current) return;
    resetRef.current = resetSinal;
    limparConversa(chave);
    setCompactadoAte(null);
  }, [resetSinal, chave]);

  /* o estado vivo aprende a qual conversa pertence (todo turno leva conversa_id) */
  useEffect(() => {
    if (conversaId) definirConversa(chave, conversaId);
  }, [chave, conversaId]);
  /* o App é avisado quando um turno termina de gravar (a lista lateral recarrega) */
  const fimRef = useRef<() => void>(() => {});
  fimRef.current = onTurnoFim;
  const [snap, setSnap] = useState<Estado>(() => estado(chave));
  /* v3.117 (dono, 22/12): o seletor de modelo saiu do chat — quem atende o principal e o
     subagente é escolhido em Configurações (Providers · "Quem atende o quê").
     v3.139 (dono, 31/12): volta na própria conversa — o select ao lado de "modelo" troca o
     modelo do próximo turno (o que já foi respondido não muda); a escolha fica guardada no
     navegador e vira `modelo` no corpo do próximo pedido. */
  const [opcoesModelo, setOpcoesModelo] = useState<{ provedor: string; modelo: string }[]>([]);
  const [modeloEscolhido, setModeloEscolhido] = useState<string>(() => {
    try { return localStorage.getItem(MODELO_CHAT_CHAVE) || ""; } catch { return ""; }
  });
  useEffect(() => {
    const [p, m] = modeloEscolhido ? modeloEscolhido.split("|") : ["", ""];
    definirModeloDoChat(m ? { provedor: p, modelo: m } : null);
  }, [modeloEscolhido]);
  useEffect(() => {
    let vivo = true;
    get<{ provedores: Provedor[] }>("/provedores" + (tenantParam ? "?" + qs({ tenant: tenantParam }) : ""))
      .then((r) => {
        if (!vivo) return;
        const ops: { provedor: string; modelo: string }[] = [];
        for (const pr of r.provedores ?? []) {
          if (!pr.ativo) continue;
          const ms = pr.modelos?.length ? pr.modelos : pr.modelo ? [pr.modelo] : [];
          for (const m of ms) ops.push({ provedor: pr.nome, modelo: m });
        }
        setOpcoesModelo(ops);
      })
      .catch(() => {});
    return () => { vivo = false; };
  }, [tenantParam]);
  /* v3.139: o select lista os modelos de cada provedor ativo; o padrão da conta (papel
     principal) é a opção marcada quando ninguém trocou nada. */
  const provedorPadrao = provider?.papeis?.provedor_principal || provider?.servindo || "";
  const modeloPadrao = provider?.papeis?.modelo_principal || provider?.modelo || "";
  const valorPadrao = provedorPadrao && modeloPadrao ? `${provedorPadrao}|${modeloPadrao}` : "";
  const opcoesComPadrao =
    valorPadrao && !opcoesModelo.some((o) => `${o.provedor}|${o.modelo}` === valorPadrao)
      ? [{ provedor: provedorPadrao, modelo: modeloPadrao }, ...opcoesModelo]
      : opcoesModelo;
  const valorModelo =
    modeloEscolhido && opcoesComPadrao.some((o) => `${o.provedor}|${o.modelo}` === modeloEscolhido)
      ? modeloEscolhido
      : valorPadrao && opcoesComPadrao.some((o) => `${o.provedor}|${o.modelo}` === valorPadrao)
        ? valorPadrao
        : opcoesComPadrao[0]
          ? `${opcoesComPadrao[0].provedor}|${opcoesComPadrao[0].modelo}`
          : "";
  const gruposModelo = Array.from(new Set(opcoesComPadrao.map((o) => o.provedor)));

  useEffect(() => {
    setMemoria(escopo.memoria);
  }, [escopo.memoria]);

  /* a tela é só uma janela para a conversa: assina, mostra, e pode fechar sem matar o trabalho */
  useEffect(() => {
    const gritar = () => setSnap(estado(chave));
    gritar();
    return assinar(chave, gritar);
  }, [chave]);

  useEffect(() => {
    if (conversaId !== null || !snap.conversaId || snap.rodando || snap.fila.length) return;
    const atual = estado(chave);
    if (!atual.conversaId || atual.rodando || atual.fila.length) return;
    if (perguntaRef.current.trim()) {
      rascunhos.current.set(chaveConversa(escopo.tenant, `c${atual.conversaId}`), perguntaRef.current);
    }
    onRascunhoGravado(atual.conversaId);
  }, [chave, conversaId, escopo.tenant, onRascunhoGravado, snap.conversaId, snap.rodando, snap.fila.length]);

  /* v3.16: a busca de gavetas e provider saiu daqui — vive no App (dono da lateral,
     onde o contexto da conversa passou a ser mostrado). O Chat recebe provider por props. */

  const [fechoPendente, setFechoPendente] = useState<{ id: number; escopo: string } | null>(null);
  const aoFechar = useCallback((id: number, escopoFecho: string) => {
    setFechoPendente({ id, escopo: escopoFecho });
    fimRef.current();
  }, []);

  const selecaoFechos = useRef({ chave, escopo: chaveRascunho, tenant: escopo.tenant });
  selecaoFechos.current = { chave, escopo: chaveRascunho, tenant: escopo.tenant };
  const filaFechosRef = useRef<FilaFechosTexto | null>(null);
  const [filaFechosTexto, setFilaFechosTexto] = useState<FilaFechosTexto | null>(null);

  const prepararFechosTexto = useCallback((origem: string, id: number, fechos: FechosDaConversa) => {
    const selecao = selecaoFechos.current;
    if (origem !== selecao.chave) return;
    const chaveDaFila = chaveConversa(selecao.tenant, `c${id}`);
    const atual = filaFechosRef.current;
    const fila = atual?.chave === chaveDaFila && atual.escopo === selecao.escopo ? atual : {
      id, chave: chaveDaFila, origem, escopo: selecao.escopo, cursor: fechos.depois_de,
      pendentes: new Set<string>(), vistos: new Set<string>(),
    };
    const vazia = fila.pendentes.size === 0;
    for (const tarefa of fechos.pendentes) {
      if (tarefa !== fila.cursor && !fila.vistos.has(tarefa)) fila.pendentes.add(tarefa);
    }
    if (vazia && fila.pendentes.size) {
      // Uma nova referência volta a ligar a consulta quando a fila estava vazia.
      filaFechosRef.current = { ...fila };
      setFilaFechosTexto(filaFechosRef.current);
    } else {
      filaFechosRef.current = fila;
    }
  }, []);

  const acompanharTurnoTexto = useCallback((origem: string, dados: Record<string, unknown> | null) => {
    if (typeof dados?.conversa_id !== "number" || !Array.isArray(dados.ferramentas)) return;
    /* v3.138 — o turno pode delegar mais de uma tarefa: entram todas na fila de fechos. */
    const ids = Array.isArray(dados.tarefa_ids)
      ? (dados.tarefa_ids as unknown[]).filter((x): x is string => typeof x === "string")
      : typeof dados.tarefa_id === "string" ? [dados.tarefa_id] : [];
    if (!ids.length) return;
    const delegacoes = dados.ferramentas.filter(ehDelegacao);
    if (delegacoes.some((f) => f.ok === false) || !delegacoes.some((f) => f.ok === true)) return;
    prepararFechosTexto(origem, dados.conversa_id, { depois_de: null, pendentes: ids });
  }, [prepararFechosTexto]);

  useEffect(() => {
    const fila = filaFechosTexto;
    if (!fila || fila.escopo !== chaveRascunho || (conversaId ? fila.chave !== chave : fila.origem !== chave)) return;
    const controle = new AbortController();
    const vigente = () => !controle.signal.aborted && filaFechosRef.current === fila &&
      selecaoFechos.current.chave === chave && selecaoFechos.current.escopo === chaveRascunho;
    let timer: number | undefined;

    const consultar = async () => {
      if (!vigente() || !fila.pendentes.size) return;
      const solicitadas = [...fila.pendentes];
      try {
        const fecho = await api<FechoTexto>("/chat/voz/fecho?" + qs({
          conversa_id: fila.id, depois_de: fila.cursor, tenant: tenantParam,
        }), { signal: controle.signal });
        if (!vigente()) return;
        const tarefa = fecho.tarefa_id;
        if (!tarefa) {
          // A fila já passou por esses ids. Preserve pedidos registrados durante esta consulta.
          for (const id of solicitadas) {
            fila.pendentes.delete(id);
            fila.vistos.add(id);
          }
        } else if (tarefa !== fila.cursor && (fecho.estado === "pronto" || fecho.estado === "erro")) {
          fila.cursor = tarefa;
          fila.vistos.add(tarefa);
          if (fila.pendentes.delete(tarefa)) aoFechar(fila.id, fila.escopo);
        }
      } catch (e) {
        if (!vigente()) return;
        if (e instanceof ApiErro && e.status === 404 && fila.cursor) {
          // Um reinício pode expirar o registro do cursor.
          fila.cursor = null;
        } else if (e instanceof ApiErro && [401, 403, 404, 422].includes(e.status)) {
          fila.pendentes.clear();
          return;
        }
      }
      if (fila.pendentes.size) timer = window.setTimeout(() => void consultar(), INTERVALO_FECHO_TEXTO);
    };

    void consultar();
    return () => {
      controle.abort();
      window.clearTimeout(timer);
    };
  }, [aoFechar, chave, chaveRascunho, conversaId, filaFechosTexto, tenantParam]);

  const consultaHistorico = useRef(0);
  /* v3.140: o turno religado depois do F5 termina por aqui (não pelo envio normal), então
     precisa registrar a tarefa delegada no mesmo lugar — é o que alimenta o chip "N tarefas".
     O ref evita pôr `modoConversa` (objeto novo a cada render) nas dependências. */
  const registrarFinalRef = useRef<(pedido: string) => (dados: Record<string, unknown> | null, erro?: string) => void>(
    () => () => undefined,
  );
  const carregarHistorico = useCallback(async (vigente: () => boolean, aposFecho?: () => void) => {
    const consulta = ++consultaHistorico.current;
    const ativa = () => consultaHistorico.current === consulta && vigente();
    try {
      /* v3.81: a conversa é um objeto — abrir pelo id. Sem id (rascunho) a tela começa vazia;
         servidor antigo (404) cai no histórico por gaveta. */
      let h: ChatHistorico;
      if (conversaId) {
        try {
          const r = await abrirConversa(conversaId, { tenant: tenantParam, limit: 200, incluirFechos: !aposFecho, marcarLida: true });
          if (vigente() && r.fechos) prepararFechosTexto(chave, conversaId, r.fechos);
          if (!ativa()) return;
          h = { tenant: escopo.tenant, memoria, mensagens: r.mensagens as unknown as ChatHistorico["mensagens"] };
          setCompactadoAte(r.conversa.compactado_ate ?? null);
        } catch (e) {
          if (!ativa()) return;
          /* v3.97 (T072): falhar ao abrir a conversa NÃO semeia a gaveta inteira (a rota
             antiga /chat devolve mensagens de todas as conversas — a tela mostrava conversa
             misturada como se fosse desta). Erro na cara + tela vazia de histórico. */
          toast("não consegui abrir a conversa: " + (e as Error).message, "erro");
          if (aposFecho) aposFecho();
          else {
            semear(chave, []);
            setCompactadoAte(null);
          }
          return;
        }
      } else {
        h = { tenant: escopo.tenant, memoria, mensagens: [] };
        setCompactadoAte(null);
      }
      const linhas: Linha[] = [];
      for (const m of h.mensagens) {
        const trilha = (m.rastro ?? []) as SegmentoRastro[];
        /* v.8: as falas de caminho voltam como balões próprios na ordem em que foram escritas —
           a conversa fica corrida também depois de recarregar a página. Quando a mensagem já tem
           rastro (v3.15), a fala vive DENTRO da trilha: soltar balão duplicaria o mesmo texto. */
        if (!trilha.length) for (const [k, ft] of (m.falas ?? []).entries())
          linhas.push({ id: `h${m.id}f${k}`, papel: "assistant", texto: String(ft), ferramentas: [], fala: true });
        /* v3.13: o raciocínio gravado volta recolhido — "Pensou" clicável, como no Open WebUI */
        linhas.push({
          id: `h${m.id}`, papel: m.papel as "user" | "assistant", texto: m.texto,
          ferramentas: m.ferramentas ?? [],
          /* v3.18: sid (âncora do editar/reenviar), hora, fontes e custo voltam com a linha */
          sid: Number(m.id),
          when: String(m.quando ?? ""),
          ...(trilha.length ? { rastro: trilha } : {}),
          ...(m.raciocinio ? { raciocinio: String(m.raciocinio) } : {}),
          ...(Array.isArray(m.fontes) && m.fontes.length ? { fontes: m.fontes.map(String) } : {}),
          ...(m.custo ? { custo: m.custo as Record<string, unknown> } : {}),
          /* v3.34.1: o tempo do TURNO fica gravado no custo da mensagem — reabrir a conversa
             mantem o mesmo numero do cabeçalho (antes caia na soma dos trechos) */
          ...(Number((m.custo as Record<string, unknown> | null | undefined)?.ms ?? 0) > 0
            ? { ms: Number((m.custo as Record<string, unknown>).ms) }
            : {}),
          ...(m.provedor ? { provedor: String(m.provedor) } : {}),
          ...(m.modelo ? { modelo: String(m.modelo) } : {}),
          /* v3.23: o card da tela gerada volta ao reabrir a conversa */
          ...(Array.isArray(m.telas) && m.telas.length ? { telas: m.telas } : {}),
          ...(Array.isArray(m.anexos) && m.anexos.length ? { anexos: m.anexos } : {}),
          /* v3.116: o resumo volta junto da resposta ao reabrir a conversa */
          ...(m.resumo_voz ? { resumoVoz: String(m.resumo_voz) } : {}),
        });
      }
      semear(chave, linhas);
    } catch (e) {
      toast("histórico: " + (e as Error).message, "erro");
    }
    if (aposFecho) {
      aposFecho();
      return;
    }
    /* v3.3: fechou a aba no meio e voltou? A tarefa viva do servidor entra na tela
       (pergunta empurrada + bolha escrevendo desde o parcial, religando sozinha).
       Em servidor antigo a rota não existe: silencia, o histórico acima já valeu. */
    try {
      /* v3.97 (T072): a tarefa viva é a DESTA conversa. Antes a consulta ia só pela gaveta e o
         front adotava a primeira que voltasse — com A rodando, abrir B puxava o turno de A para
         dentro de B (pergunta e resposta crescendo na conversa errada). Sem conversa escolhida
         (rascunho) não se adota nada: o rascunho ainda não tem turno. */
      if (!conversaId) return;
      const tv = await get<{ tarefas: TarefaStatus[] }>(
        "/chat/tarefas?" + qs({ memoria, conversa_id: String(conversaId), ...(tenantParam ? { tenant: tenantParam } : {}) }),
      );
      const viva = (tv.tarefas ?? []).find((t) => Number(t.conversa_id ?? 0) === conversaId);
      if (ativa() && viva) {
        void reativar(
          chave,
          { id: String(viva.id), pergunta: String(viva.pergunta ?? ""), parcial: String(viva.parcial ?? ""), conversaId },
          async (id, ev) => {
            const dados = await bombearTarefa(id, ev, tenantParam);
            acompanharTurnoTexto(chave, dados);
            /* v3.140: turno religado depois do F5 também registra a delegação no rodapé */
            registrarFinalRef.current(String(viva.pergunta ?? ""))(dados);
            return dados;
          },
        );
      }
    } catch {
      /* servidor antigo ou rede caída agora: nada a readotar */
    }
  }, [chave, memoria, tenantParam, conversaId, escopo.tenant, toast, prepararFechosTexto, acompanharTurnoTexto]);

  useEffect(() => {
    let vigente = true;
    void carregarHistorico(() => vigente);
    return () => { vigente = false; };
  }, [carregarHistorico]);

  useEffect(() => {
    if (!fechoPendente || fechoPendente.id !== conversaId || fechoPendente.escopo !== chaveRascunho) return;
    const antes = estado(chave);
    if (antes.rodando || antes.fila.length) return;
    let vigente = true;
    /* A resposta do histórico pode cruzar um turno novo. Deixe a fila terminar e
       refaça a leitura para aplicar apenas uma fotografia estável da conversa. */
    void carregarHistorico(() => {
      const atual = estado(chave);
      return vigente && !atual.rodando && !atual.fila.length && atual.msgs.length === antes.msgs.length
        && atual.msgs.every((m, i) => m === antes.msgs[i]);
    }, () => setFechoPendente((atual) => atual === fechoPendente ? null : atual));
    return () => { vigente = false; };
  }, [carregarHistorico, chave, chaveRascunho, conversaId, fechoPendente, snap]);

  /* trocar de gaveta/conversa: começa no fim da lista, sem puxar a página inteira */
  useEffect(() => {
    irParaOFim();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chave]);

  /* T014 (v3.18): o texto digitado é POR GAVETA — trocar e voltar não apaga o rascunho */
  const chaveAnterior = useRef(chave);
  useEffect(() => {
    if (chaveAnterior.current === chave) return;
    if (perguntaRef.current.trim()) rascunhos.current.set(chaveAnterior.current, perguntaRef.current);
    setPergunta(rascunhos.current.get(chave) ?? "");
    setEditando(null);
    chaveAnterior.current = chave;
    requestAnimationFrame(() => {
      if (campoRef.current) ajustarAltura(campoRef.current);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chave]);

  /* T008 (v3.18): teclado aberto no celular não pode esconder a barra de digitar —
     o visualViewport conta quantos pixels o teclado cobriu e a gente empurra o pé para cima.
     Sem essa API (desktop), nada acontece. */
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const mexer = () => {
      const piso = document.getElementById("chatPiso");
      if (!piso) return;
      const coberto = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      piso.style.transform = coberto > 60 ? `translateY(-${coberto - 16}px)` : "";
      if (coberto > 60 && document.activeElement === campoRef.current) {
        campoRef.current?.scrollIntoView({ block: "center" });
      }
    };
    vv.addEventListener("resize", mexer);
    vv.addEventListener("scroll", mexer);
    return () => {
      vv.removeEventListener("resize", mexer);
      vv.removeEventListener("scroll", mexer);
    };
  }, []);

  /* T009 (v3.18): o botão "copiar" mora no HTML vindo do md.ts (dangerouslySetInnerHTML),
     então o React não vê o clique — escuta delegada no recipiente das mensagens. */
  const delegou = useRef(false);
  useEffect(() => {
    const a = area.current;
    if (!a || delegou.current) return;
    delegou.current = true;
    const pegar = (e: MouseEvent) => {
      const alvo = e.target as HTMLElement | null;
      const botao = alvo?.closest?.(".chat-pre-copiar") as HTMLElement | null;
      if (!botao) return;
      const pre = botao.closest(".chat-bloco")?.querySelector("pre");
      if (pre) void copiarTexto(pre.textContent ?? "", "bloco copiado");
    };
    a.addEventListener("click", pegar);
    return () => a.removeEventListener("click", pegar);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap.msgs.length]);

  /** medir é o que decide: folga menor que 80px = você está acompanhando de baixo.
   *  v3.39.4: ignora o scroll que o próprio app disparou — senão o salto automático
   *  era medido com o conteúdo já maior e derrubava `colado` sem o usuário sair do fim. */
  function medirRolagem() {
    const a = area.current;
    if (!a) return;
    if (programando.current) {
      programando.current = false;
      return;
    }
    colado.current = a.scrollHeight - a.scrollTop - a.clientHeight < 80;
    setNoFundo(colado.current);
    if (colado.current) setNovoAbaixo(false);
  }

  function irParaOFim() {
    const a = area.current;
    if (!a) return;
    /* salto imediato: suave em travessia longa parece que nao fez nada */
    programando.current = true;
    a.scrollTo({ top: a.scrollHeight, behavior: "auto" });
    colado.current = true;
    setNoFundo(true);
    setNovoAbaixo(false);
    /* se o scrollTo não mudou nada (já estávamos no fim) não vem evento de scroll;
       o quadro seguinte solta a marca de qualquer jeito. */
    requestAnimationFrame(() => {
      programando.current = false;
    });
  }

  /* o texto chega em pedaços: desce junto se (e somente se) o usuário estiver no fim.
     NAO depende do cronômetro — era ele que puxava a tela a cada 500 ms.
     v3.30.1: o CÓDIGO da tela e as telas prontas também empurram a conversa. Sem eles na
     chave, a caixa crescia para fora da tela e a conversa ficava parada. */
  const ultima = snap.msgs[snap.msgs.length - 1];
  const rastro =
    snap.msgs.length +
    ":" +
    (ultima?.texto.length ?? 0) +
    ":" +
    (ultima?.raciocinio?.length ?? 0) +
    ":" +
    (ultima?.codigo?.length ?? 0) +
    ":" +
    (ultima?.telas?.length ?? 0);
  useEffect(() => {
    if (colado.current) irParaOFim();
    else setNovoAbaixo(true);
  }, [rastro, snap.rodando]);

  /* v3.39.4 — o "pedacinho que não desce": o auto-scroll só reagia a mudança de TEXTO.
     A altura também muda sem texto (campo crescendo, rastro abrindo/fechando, tela ou
     imagem entrando) e ninguém puxava. ResizeObserver no conteúdo + na área cobre os dois,
     agrupado em requestAnimationFrame (1 salto por quadro). Se você subiu, não puxa nada. */
  useEffect(() => {
    const a = area.current;
    if (!a) return;
    const conteudo = a.firstElementChild as HTMLElement | null;
    let agendado = 0;
    const puxar = () => {
      if (!colado.current || agendado) return;
      agendado = requestAnimationFrame(() => {
        agendado = 0;
        if (colado.current) irParaOFim();
      });
    };
    const ro = new ResizeObserver(puxar);
    if (conteudo) ro.observe(conteudo);
    ro.observe(a); // pé/teclado mudam a altura da ÁREA, não do conteúdo
    return () => {
      if (agendado) cancelAnimationFrame(agendado);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* o pensamento cresce POR DENTRO do painel (ele tem altura própria com rolagem): enquanto
     escreve, o painel tem de acompanhar a escrita em vez de deixar o texto novo subir e
     sair de cima. Para de acompanhar se você subir lá dentro para reler; volta a colar
     quando começa uma resposta nova. */
  const racioColado = useRef(true);
  useEffect(() => {
    const painel = document.querySelector<HTMLElement>(".racio[open] .racio-txt");
    if (!painel) {
      racioColado.current = true;
      return;
    }
    if (racioColado.current) painel.scrollTop = painel.scrollHeight;
  }, [rastro]);

  /* cronômetro honesto: conta desde QUANDO a tarefa começou (voltar para a tela não zera o tempo) */
  useEffect(() => {
    if (!snap.rodando || !snap.inicio) {
      setEspera(0);
      return;
    }
    const marcar = () => setEspera(Math.max(0, Math.round((Date.now() - snap.inicio) / 1000)));
    marcar();
    const t = setInterval(marcar, 500);
    return () => clearInterval(t);
  }, [snap.rodando, snap.inicio]);

  /* v3.68 — a janela está assistindo o turno AGORA? (aba visível + stream de tarefa ligado).
     O tique de 500 ms do cronômetro reavalia a cada volta, então o selo aparece/some sem
     listener extra. Ao Voltar para a aba com o turno vivo, corta o stream pendurado: o
     laço de religação trata como queda e CONSULTA O STATUS NA HORA — se a tarefa terminou
     no vão, a resposta entra e o selo morre em ~1 s (antes esperava o vigia de 120 s). */
  const [visivel, setVisivel] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const aoMudar = () => {
      const v = document.visibilityState !== "hidden";
      setVisivel(v);
      if (v) cortarStreams();
    };
    document.addEventListener("visibilitychange", aoMudar);
    return () => document.removeEventListener("visibilitychange", aoMudar);
  }, []);
  /* O corte do stream na volta para a aba abre um vão de ~1 s até a religação; sem
     margem o selo piscaria nesse intervalo. Ele só entra na tela quando a janela está
     de fato sem assistir há 2,5 s (aba oculta, ou stream morto sem reconectar). */
  const assistindoVivo = visivel && temFluxoAssistindo();
  const [seloDeFundo, setSeloDeFundo] = useState(false);
  useEffect(() => {
    if (assistindoVivo) {
      setSeloDeFundo(false);
      return;
    }
    const desde = Date.now();
    const t = setInterval(() => setSeloDeFundo(Date.now() - desde >= 2500), 500);
    return () => clearInterval(t);
  }, [assistindoVivo]);

  /* v3.16: transporte roda com deps vazias; o canal de "provider vivo" passa por ref
     para sempre chamar a função atual do App. */
  const vivoRef = useRef(onProviderConfirmado);
  vivoRef.current = onProviderConfirmado;
  /* v3.18: o transporte (estável, sem deps) precisa do escopo de AGORA para registrar a
     tarefa na conversa certa quando a tela está noutra gaveta — o truque do vivoRef de novo. */
  const escopoRef = useRef(escopo);
  escopoRef.current = escopo;
  /* v3.130: qual conversa está aberta na tela AGORA (o turno do fim pode ter começado noutra) */
  const conversaIdRef = useRef(conversaId);
  conversaIdRef.current = conversaId;

  /** o transporte sabe falar com o servidor; a conversa não precisa de tela aberta para existir */
  const transportar = useCallback<Transportar>(
    async (pedido, onEvent, chaveDoTurno) => {
      let dados: Record<string, unknown> | null = null;
      /* v3.3: a resposta agora VIVE no servidor (tarefa): fechar a aba não mata o trabalho.
         Servidor antigo (404 em /chat/tarefa): cai no caminho direto /chat/stream. */
      let idTarefa = "";
      /* v3.41 — com imagem colada o turno vai DIRETO pelo /chat/stream: a tarefa guarda só
         texto no banco, e a imagem não pode ser reidratada depois. O stream carrega as partes
         de visão na própria requisição. */
      const temImagem =
        Array.isArray(pedido.imagens) && (pedido.imagens as unknown[]).length > 0;
      if (pedido.voz || temImagem) {
        let erroDoStream = false;
        await postStream("/chat/stream", pedido, (ev) => {
          if (ev.tipo === "fim") dados = ev.dados as Record<string, unknown>;
          else {
            erroDoStream ||= ev.tipo === "erro";
            onEvent(ev as EventoTransporte);
          }
        });
        if (pedido.voz && !dados && !erroDoStream) throw new Error("O chat encerrou sem devolver a resposta.");
      } else {
        try {
          /* v3.140: keepalive — se a página recarregar logo depois do envio, o pedido ainda
             chega ao servidor (e o F5 religa no turno que nasceu). Acima de 60 kB fica sem:
             o navegador recusaria o corpo. */
          idTarefa = String((await post<{ id: string }>("/chat/tarefa", pedido,
            JSON.stringify(pedido).length < 60_000 ? { keepalive: true } : {})).id);
          /* v3.18 (T001) / v3.97 (T072): a conversa dona da tarefa registra o id — a chave vem do
             turno (`chaveDoTurno`), não da gaveta. Era a chave trocada que deixava o "parar" mudo
             e o steering inerte na própria conversa. */
          registrarTarefa(chaveDoTurno || chaveConversa(escopoRef.current.tenant, String(pedido.memoria ?? "")), idTarefa);
        } catch (e) {
          if (e instanceof ApiErro && e.status === 404) {
            await postStream("/chat/stream", pedido, (ev) => {
              if (ev.tipo === "fim") dados = ev.dados as Record<string, unknown>;
              else onEvent(ev as EventoTransporte);
            });
          } else {
            throw e;
          }
        }
        if (idTarefa) dados = await bombearTarefa(idTarefa, onEvent, pedido.tenant);
      }
      const d = (dados ?? {}) as Record<string, unknown>;
      if (!pedido.voz && chaveDoTurno) acompanharTurnoTexto(chaveDoTurno, d);
      /* v3.81: o turno gravou (a conversa pode ter nascido agora) — a lista lateral atualiza */
      if (d.resposta || d.conversa_id) fimRef.current();
      /* v3.130: a resposta chegou com esta conversa aberta na tela = já li (sem isso a própria
         conversa aberta ganharia o selo verde na lista até o próximo reload). Se o dono trocou
         de conversa no meio do turno, NÃO marca: ali a resposta é nova de verdade. */
      const cidTurno = Number(d.conversa_id ?? 0);
      if (d.resposta && cidTurno && (conversaIdRef.current === cidTurno || conversaIdRef.current === null)) {
        void marcarConversaComoLida(cidTurno, pedido.tenant).catch(() => undefined);
      }
      const aviso = textoCompacto(d.compactacao as Compactacao | undefined);
      if (aviso) d.compacto = aviso;
      if (d.resposta) vivoRef.current();
      return d;
    },
    [acompanharTurnoTexto],
  );

  const modoConversa = useModoConversa({
    conversaId,
    escopo: chaveRascunho,
    chave,
    conta: escopo.tenant,
    tenant: tenantParam,
    enviar: (comando, captura, aoTerminar) => {
      enviarNaConversa(chave, comando, memoria, tenantParam, transportar, undefined, undefined, { voz: true, captura, aoTerminar });
    },
    aoFechar: (id) => aoFechar(id, chaveRascunho),
  });
  registrarFinalRef.current = modoConversa.registrarFinal;
  const vozEmExecucao = snap.msgs.find((m) => m.voz && m.enviando && !m.naFila);
  const vozNaFila = snap.fila.filter((turno) => turno.opcoes?.voz);

  /* v3.120.1: a linha de estado da voz (Preparando/Falando/Escutando) mora junto com o
     "Parar fala" na MESMA linha — antes o botão caía numa linha separada.
     v3.140.2: a fila de ÁUDIO tem a sua linha (contagem própria) — nada de áudio no chip nem no
     painel das tarefas. */
  const audioNaFila = vozNaFila.length + modoConversa.fila.length;
  const linhaVoz = [
    modoConversa.ouvindo ? vozEmExecucao && "Pensando…" : "",
    modoConversa.audioEstado,
    modoConversa.ouvindo ? modoConversa.estadoEscuta : "",
    audioNaFila ? `${audioNaFila} áudio${audioNaFila > 1 ? "s" : ""} na fila` : "",
  ].filter(Boolean).join(" · ");

  /* v3.123 — rodapé enxuto: o que está vivo entra no chip e no painel; a linha de estado só
     mostra o chip, a voz e o %. Clicar abre/fecha.
     v3.140.2 (dono, 31/12): chip e painel são SÓ da fila de execução (tarefas delegadas). */
  const tarefasVivas = modoConversa.tarefas.filter(
    (t) => t.estado === "pendente" || t.estado === "na_fila" || t.estado === "rodando",
  );
  const itensFila = tarefasVivas.length;
  const rotuloTarefas = rotuloDasTarefas(itensFila);
  /* v3.140: a lista aberta sobrevive ao F5 — atualizar a página não pode "sumir" com ela. */
  const chavePainelTarefas = `nexos.tarefas.abertas.${escopo.tenant}`;
  const [verTarefas, setVerTarefas] = useState(() => {
    try {
      return sessionStorage.getItem(chavePainelTarefas) === "1";
    } catch {
      return false;
    }
  });
  const [contextoAberto, setContextoAberto] = useState(false);
  useEffect(() => {
    try {
      if (verTarefas) sessionStorage.setItem(chavePainelTarefas, "1");
      else sessionStorage.removeItem(chavePainelTarefas);
    } catch { /* armazenamento indisponível: o painel só não lembra */ }
  }, [verTarefas, chavePainelTarefas]);
  /* v3.140: só fecha sozinho depois de ter mostrado algo — no primeiro desenho da página a
     contagem ainda é zero (o servidor não respondeu) e fechar ali apagava a lista que o F5
     devia manter aberta. */
  const teveTarefaNaTela = useRef(false);
  useEffect(() => {
    if (itensFila > 0) {
      teveTarefaNaTela.current = true;
      return;
    }
    if (teveTarefaNaTela.current && !snap.rodando) {
      teveTarefaNaTela.current = false;
      setVerTarefas(false);
    }
  }, [itensFila, snap.rodando]);

  /* v3.120.0: autofalante por resposta — guarda qual balão está falando para o botão
     virar "parar" e voltar sozinho quando a fala termina. */
  const [falandoId, setFalandoId] = useState<string | null>(null);
  useEffect(() => {
    if (!modoConversa.audioEstado) setFalandoId(null);
  }, [modoConversa.audioEstado]);

  /* v3.119: com o Ouvir ligado o campo segue livre — digitado vai como sempre (ordem do dono
     em 24/12: "mesmo com o modo de ouvir habilitado eu ainda devo poder digitar"). */

  /* a pílula de escrita acompanha o texto digitado (até ~5 linhas) em vez de esconder o
     restante atrás de um campo de altura fixa */
  function ajustarAltura(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }

  /* copiar (resposta, pergunta ou bloco de código): área de transferência do navegador com
     reserva para http sem suporte (o painel local do cliente roda em http://127.0.0.1, onde o clipboard pode faltar) */
  async function copiarTexto(texto: string, brinde: string) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(texto);
      } else {
        const sujo = document.createElement("textarea");
        sujo.value = texto;
        sujo.setAttribute("readonly", "");
        sujo.style.cssText = "position:fixed;top:-1000px;opacity:0";
        document.body.appendChild(sujo);
        sujo.select();
        document.execCommand("copy");
        sujo.remove();
      }
      toast(brinde, "sucesso");
    } catch {
      toast("o navegador nao deixou copiar — selecione o texto e copie", "erro");
    }
  }

  const copiarResposta = (texto: string) => copiarTexto(texto, "resposta copiada");

  function enviar() {
    const texto = pergunta.trim();
    const imgs = anexos;
    const arqs = arquivos;
    if (!texto && imgs.length === 0 && arqs.length === 0) return;
    const pedido = texto || (imgs.length ? "Analise a imagem que colei." : "Segue o arquivo anexado.");
    setPergunta("");
    setAnexos([]);
    setArquivos([]);
    rascunhos.current.delete(chave); // v3.18 (T014): rascunho daquela gaveta foi usado
    if (campoRef.current) {
      campoRef.current.style.height = "auto";
      campoRef.current.focus();
    }
    /* v3.42 — resposta rodando e a pessoa fala de novo: entra NO turno (steering), não
       na fila. Sem imagem: a rota leva só texto. Com anexo, segue o caminho normal. */
    const vivo = imgs.length === 0 ? tarefaViva(chave) : "";
    if (vivo) {
      falarNoTurno(chave, pedido);
      void post(`/chat/tarefa/${vivo}/fala${tenantParam ? "?" + qs({ tenant: tenantParam }) : ""}`, { texto: pedido })
        .catch(async (e) => {
          toast("encaixar a fala falhou: " + (e as Error).message + " — mandei como próxima pergunta", "erro");
          enviarNaConversa(chave, pedido, memoria, tenantParam, transportar);
        });
      return;
    }
    enviarNaConversa(chave, pedido, memoria, tenantParam, transportar, imgs.length ? imgs : undefined, arqs.length ? arqs : undefined,
      /* v3.119.0: com `Falar` ligado, a mensagem digitada anuncia o resumo no fim do turno,
         como a voz — e entra na fila do fecho quando vira tarefa delegada.
         v3.119.2: `anunciar` liga a flag no corpo (o servidor só gera resumo_voz p/ turno de voz).
         v3.133: o `aoTerminar` vai SEMPRE — é ele que registra a tarefa delegada no rodapé
         (chip "1 tarefa" + Cancelar). Só com Falar ligado o registro existia, então turno
         digitado com Falar desligado rodava o subagente sem mostrar nada na tela. */
      { ...(modoConversa.falando ? { anunciar: true } : {}), aoTerminar: modoConversa.registrarFinal(pedido) });
  }

  /** v3.46 — arquivo de qualquer tamanho: sobe em blocos (com retomada) e o chat
   *  manda só o id; o assistente usa enviar_para_maquina para levar a uma máquina. */
  async function subirArquivos(files: File[]) {
    for (const f of files.slice(0, 5)) {
      setSubindo({ nome: f.name, pct: 0 });
      try {
        const a = await subirAnexo(f, (feito, total) =>
          setSubindo({ nome: f.name, pct: total ? feito / total : 0 }),
        );
        setArquivos((atual) => [...atual, a]);
        toast(`${a.nome} pronto (${(a.bytes / 1048576).toFixed(1)} MB)`, "sucesso", 3000);
      } catch (e) {
        toast(`subir ${f.name} falhou: ${(e as Error).message}`, "erro", 7000);
      } finally {
        setSubindo(null);
      }
    }
  }

  /** v3.41 — imagem entra por COLAR, ARRASTAR ou pelo botão de clipe: um caminho só. */
  async function lerImagens(files: File[]) {
    const novos: AnexoImagem[] = [];
    for (const f of files.slice(0, 3)) {
      if (!/^image\/(png|jpeg|webp)$/.test(f.type)) {
        toast("imagem: só png, jpeg ou webp", "erro");
        continue;
      }
      if (f.size > 4 * 1024 * 1024) {
        toast("imagem maior que 4MB", "erro");
        continue;
      }
      const b64 = await new Promise<string>((ok, falha) => {
        const fr = new FileReader();
        fr.onload = () => ok(String(fr.result).replace(/^data:[^;]+;base64,/, ""));
        fr.onerror = () => falha(fr.error);
        fr.readAsDataURL(f);
      });
      novos.push({ mime: f.type, base64: b64, nome: f.name || "colada.png" });
    }
    if (novos.length) setAnexos((a) => [...a, ...novos].slice(0, 3));
  }

  /* ---------------- v3.18: parar, regenerar, editar, repetir, exportar, voz, hora ---------------- */

  const fmtHora = (iso?: string): string => {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  };

  /** T001: "parar" — o servidor aborta a chamada em curso e devolve pelo stream o que já tinha saído */
  function pararResposta() {
    const id = pedirParada(chave);
    if (!id) return;
    void post(`/chat/tarefa/${encodeURIComponent(id)}/cancelar${tenantParam ? "?" + qs({ tenant: tenantParam }) : ""}`, {}).catch((e) => {
      toast("parar: " + (e as Error).message, "erro");
    });
  }

  /** T002: regenerar — o servidor corta o último par; a tela reenvia a pergunta pelo caminho normal */
  async function regenerar() {
    if (rodando) return;
    try {
      const r = await post<{ pergunta: string; removidas: number }>(
        "/chat/regenerar",
        { memoria, ...(tenantParam ? { tenant: tenantParam } : {}) },
      );
      const p = String(r.pergunta ?? "").trim();
      if (!p) return;
      descartarUltimos(chave, Number(r.removidas ?? 2));
      enviarNaConversa(chave, p, memoria, tenantParam, transportar);
    } catch (e) {
      toast("regenerar: " + (e as Error).message, "erro");
    }
  }

  /** T003: editar e reenviar — o corte no servidor vem antes; se ele falar, nada se move na tela */
  function comecarEdicao(sid: number, texto: string) {
    setEditando(sid);
    setPergunta(texto);
    requestAnimationFrame(() => {
      const el = campoRef.current;
      if (el) {
        el.focus();
        ajustarAltura(el);
      }
    });
  }

  function cancelarEdicao() {
    setEditando(null);
    setPergunta("");
  }

  async function confirmarEdicao() {
    const texto = pergunta.trim();
    const sid = editando;
    setEditando(null);
    setPergunta("");
    if (!texto || sid === null) return;
    try {
      await post("/chat/reenviar-corte", { memoria, ...(tenantParam ? { tenant: tenantParam } : {}), id: sid });
      apararAteSid(chave, sid);
      enviarNaConversa(chave, texto, memoria, tenantParam, transportar);
    } catch (e) {
      toast("reenviar: " + (e as Error).message, "erro");
    }
  }

  /** T013: erro com botão visível de repetir a última pergunta */
  function repetirUltima() {
    const resultado = repetirUltimaNaConversa(
      chave, memoria, tenantParam, transportar, modoConversa.ouvindo ? modoConversa.enviarComando : undefined,
    );
    if (resultado === "sem-pergunta") toast("nenhuma pergunta para repetir", "erro");
    if (resultado === "voz-em-texto") toast("Repeti a mensagem em texto porque o modo conversa por voz está desligado.", "sucesso");
  }

  /** T017: exportar a conversa visível como markdown (balões na ordem, com hora) */
  function exportarConversa() {
    const corpo = msgs
      .filter((m) => m.texto.trim())
      .map((m) => `${m.papel === "user" ? "**você**" : "**Nexos**"}${m.when ? ` · ${fmtHora(m.when)}` : ""}\n\n${m.texto}\n`)
      .join("\n---\n\n");
    if (!corpo) {
      toast("nada para exportar ainda", "erro");
      return;
    }
    const blob = new Blob([`# conversa${memoria ? ` — ${memoria}` : ""} (Nexos)\n\n${corpo}`], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `conversa-${(memoria || "padrao").replace(/[^\w-]+/g, "_").slice(0, 40)}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  /** T022: ditado por voz do próprio navegador (Web Speech). Sem suporte: avisa, não finge. */
  function alternarDitado() {
    const SR = (window as unknown as { SpeechRecognition?: any; webkitSpeechRecognition?: any });
    const Fabrica = SR.SpeechRecognition ?? SR.webkitSpeechRecognition;
    if (!Fabrica) {
      toast("seu navegador não tem ditado por voz (funciona no Chrome/Edge)", "erro");
      return;
    }
    if (ditando) {
      recRef.current?.stop();
      setDitando(false);
      return;
    }
    const rec = new Fabrica();
    rec.lang = "pt-BR";
    rec.interimResults = false;
    rec.continuous = true;
    rec.onresult = (ev: any) => {
      let novo = "";
      for (let k = ev.resultIndex; k < ev.results.length; k++) {
        if (ev.results[k].isFinal) novo += ev.results[k][0].transcript;
      }
      if (!novo) return;
      setPergunta((p) => (p.trim() ? `${p.trimEnd()} ${novo}` : novo));
      requestAnimationFrame(() => {
        if (campoRef.current) ajustarAltura(campoRef.current);
      });
    };
    rec.onerror = (ev: any) => {
      toast("ditado: " + String(ev?.error ?? "falhou") + " (o microfone pode estar bloqueado)", "erro");
      setDitando(false);
    };
    rec.onend = () => setDitando(false);
    recRef.current = rec;
    setDitando(true);
    try {
      rec.start();
    } catch {
      setDitando(false);
    }
  }

  function tirarDaFila(id?: number | string) {
    if (typeof id === "string") cancelar(chave, id);
  }

  const semProvider = provider && !provider.configurado;
  const semFerramenta = provider && provider.configurado && !provider.mcp_interno;
  const naFila = snap.fila.length;
  const msgs = snap.msgs;
  const rodando = snap.rodando;
  /* v3.62 — o botão obedece ao campo: com texto digitado ele ENVIA (a fala entra no meio do
     rastro, o steering da v3.42); com o campo vazio ele é o "parar". Antes, durante o turno,
     o botão era sempre "parar" e o toque matava a resposta com a mensagem ainda no campo. */
  const botaoParar = rodando && !pergunta.trim();

  /* o botão "regenerar" só faz sentido na ÚLTIMA resposta (a que está no fim da corrida) */
  let idxUltimaResposta = -1;
  for (let k = msgs.length - 1; k >= 0; k--) {
    if (msgs[k].papel === "assistant" && !msgs[k].fala && !msgs[k].escrevendo) {
      idxUltimaResposta = k;
      break;
    }
  }

  return (
    <section className="chat-tela flex flex-col gap-3 max-[720px]:gap-0" id="telaChat">
      {/* v3.16: a pílula (modelo+gaveta) subiu para a lateral e o reset desceu para o pé,
           ao lado da caixa de escrita. Esta linha só existe no celular, como porta ☰. */}
      {/* v3.61: a linha do topo existe em TODAS as larguras — no celular é a porta ☰,
           no desktop carrega só ⚙ ferramentas e nova conversa (o piso ficou só com a escrita). */}
      <div className="chat-topo">
        {/* v3.82 (dono, 27/11): UM ☰ só. Ele abre a gaveta que tem o menu do app e as
            conversas — antes eram dois hambúrgueres lado a lado no topo de 390 px. */}
        <button
          id="chatMenuCelular"
          className="chat-menu-celular chat-acao"
          aria-label="abrir menu e conversas"
          title="menu e conversas"
          onClick={onAbrirConversas}
        >
          ☰
        </button>
        {/* v3.127.2 (dono, 28/12): a coluna de conversas recolhe no computador; este é o
            botão que a reabre. Só existe recolhida e só no computador (CSS abaixo de 1024 px
            esconde: no celular o ☰ acima já abre a gaveta com as conversas). */}
        {conversasRecolhidas && (
          <button
            id="chatConversasAbrir"
            className="chat-acao chat-conversas-abrir"
            aria-label="abrir a lista de conversas"
            title="abrir a lista de conversas"
            onClick={onAbrirConversas}
          >
            ☰ conversas
          </button>
        )}
        {/* v3.81: o contexto da conversa (gaveta + modelo) veio da lateral para cá, em pílulas */}
        <label className="chat-ctx" title="gaveta de documentos desta conversa">
          <span className="chat-ctx-rot">gaveta</span>
          <select value={memoria} onChange={(e) => onTrocarGaveta(e.target.value)} aria-label="gaveta">
            {gavetas.map((g) => (
              <option key={g.memoria} value={g.memoria}>
                {g.fixada ? "📌 " : ""}
                {g.rotulo}
              </option>
            ))}
          </select>
        </label>
        {opcoesComPadrao.length ? (
          <label
            className="chat-ctx chat-ctx-modelo"
            title="modelo que responde a próxima mensagem (o que já foi respondido não muda)"
          >
            <span className="chat-ctx-rot">modelo</span>
            <select
              id="chatModelo"
              aria-label="modelo do chat"
              value={valorModelo}
              onChange={(e) => {
                const v = e.target.value;
                const guardado = v === valorPadrao ? "" : v;
                setModeloEscolhido(guardado);
                try {
                  if (guardado) localStorage.setItem(MODELO_CHAT_CHAVE, guardado);
                  else localStorage.removeItem(MODELO_CHAT_CHAVE);
                } catch {
                  /* sem localStorage: vale só nesta aba */
                }
              }}
            >
              {gruposModelo.map((g) => (
                <optgroup key={g} label={g}>
                  {opcoesComPadrao
                    .filter((o) => o.provedor === g)
                    .map((o) => {
                      const v = `${o.provedor}|${o.modelo}`;
                      return (
                        <option key={v} value={v}>
                          {o.modelo}
                        </option>
                      );
                    })}
                </optgroup>
              ))}
            </select>
          </label>
        ) : (
          <span className="chat-ctx chat-ctx-modelo" title={provider?.modelo ?? "sem modelo"}>
            <span className="chat-ctx-rot">modelo</span> {provider?.modelo ?? "—"}
          </span>
        )}
        <span className="flex-1" />
        {/* T093 (dono, 30/12): o "+" de "nova conversa" fica aqui em TODAS as larguras —
            no computador ele substitui o botão largo da coluna de conversas (que não existe
            mais lá); no celular é o que já existia, com a gaveta mantendo o botão largo. */}
        <button
          id="chatNovaConversa"
          className="chat-nova"
          title="nova conversa (nada é apagado)"
          aria-label="nova conversa"
          onClick={onNova}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <span className="chat-nova-txt">nova conversa</span>
        </button>
        <div className="chat-ajustes" ref={ajustesRef}>
          <button
            id="chatAjustes"
            className="chat-ajustes-boto"
            title="ferramentas da conversa (provider, modelo, exportar)"
            aria-label="ferramentas da conversa"
            aria-expanded={ajustesAberto}
            onClick={() => setAjustesAberto((v) => !v)}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
          {ajustesAberto && (
            <div className="chat-ajustes-pop" role="dialog" aria-label="ferramentas da conversa">
              <div className="chat-ajustes-cab">⚙ ferramentas</div>
              <div className="chat-ajustes-botoes">
                <button
                  id="chatExportar"
                  className="btn btn-mini"
                  title="exportar a conversa (markdown)"
                  onClick={exportarConversa}
                >
                  ⤓ exportar
                </button>
              </div>
            </div>
          )}
        </div>
        {/* v3.81.1 (dono, 27/11): o "nova conversa" daqui saiu — a coluna de conversas já
            tem o botão, e dois botões iguais na mesma tela confundem. */}
      </div>

      {semProvider && (
        <div className="aviso" id="avisoProvider">
          <span>Chat desligado: nenhum provedor disponível para esta conta. A Busca continua funcionando.</span>
          {/* v3.4: provider é decisão de admin — o comum não tem Configurações na tela */}
          {operador ? (
            <button className="btn btn-mini btn-primario ml-auto" onClick={onIrConfig}>
              configurar agora
            </button>
          ) : (
            <span className="ml-auto text-[12px] text-txt3">peça ao administrador para ligar o provider</span>
          )}
        </div>
      )}

      <div className="chat-caixa relative flex flex-col gap-0 p-0">
        {/* min-h-0 e o que falta para a caixa rolar por dentro: sem isso ela crescia
            e quem andava era a pagina inteira */}
        <div className="chat-msgs min-h-0 flex-1 overflow-auto" id="chatMsgs" ref={area} onScroll={medirRolagem}>
          <div className="chat-coluna">
          {msgs.length === 0 && !rodando && (
            semFerramenta ? (
              <p className="dica">
                "nenhuma ferramenta ligada — o modelo responde só com o que sabe (ligue MCP em Configurações → Ferramentas)"
              </p>
            ) : (
              /* v3.22 (preview aprovado): estado vazio — boas-vindas + 4 exemplos clicáveis.
                 O clique cai o texto no campo e foca. Textos literais da maquete aprovada. */
              <div className="chat-vazio" id="chatVazio">
                {/* v3.142 (dono, 31/12): "Bom dia/Boa tarde/Boa noite, Nome." + os resumos das
                    últimas 5 conversas — tudo cabendo na tela, sem rolagem. */}
                <p className="chat-vazio-titulo">
                  {briefing?.titulo || `${saudacao(new Date().getHours())}${nome ? `, ${nome.split(" ")[0]}` : ""}.`}
                </p>
                {briefing?.briefing && (
                  <p className="chat-vazio-briefing" data-testid="chatBriefing">{briefing.briefing}</p>
                )}
                {resumos.length > 0 ? (
                  <>
                    <p className="chat-vazio-sub">Estes são seus resumos das últimas conversas:</p>
                    <div className="chat-resumos" data-testid="chatResumos">
                      {resumos.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className="chat-resumo"
                          onClick={() => onAbrirConversa?.(c.id)}
                          title={c.titulo}
                        >
                          <span className="chat-resumo-topo">
                            <span className="chat-resumo-tit">{c.titulo || "nova conversa"}</span>
                            <span className="chat-resumo-quando">{quandoCurto(c.atualizado_em)}</span>
                          </span>
                          {c.previa && <span className="chat-resumo-previa">{c.previa}</span>}
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                <>
                <p className="chat-vazio-sub">Pergunte com suas palavras, ou comece por uma destas:</p>
                <div className="chat-chips">
                  {cartoes.map((ex) => (
                    <button
                      key={ex.t}
                      className="chat-chip"
                      onClick={() => {
                        setPergunta(ex.pedido ?? ex.t);
                        requestAnimationFrame(() => {
                          campoRef.current?.focus();
                          ajustarAltura(campoRef.current as HTMLTextAreaElement);
                        });
                      }}
                    >
                      <span className="chat-chip-corpo">
                        <span className="chat-chip-tit">{ex.t}</span>
                        <span className="chat-chip-sub">{ex.sub}</span>
                      </span>
                      <span className="chat-chip-seta" aria-hidden="true">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M9 6l6 6-6 6" />
                        </svg>
                      </span>
                    </button>
                  ))}
                </div>
                </>
                )}
              </div>
            )
          )}
          {msgs.map((m, i) => {
            /* v3.81: a marca de compactação fica na costura — acima dela, o que virou resumo;
               abaixo, o que ainda está verbatim no contexto. */
            const sid = m.sid;
            const costura =
              compactadoAte !== null &&
              sid !== undefined &&
              sid > compactadoAte &&
              !(msgs[i - 1]?.sid !== undefined && (msgs[i - 1].sid as number) > compactadoAte);
            return (
            <Fragment key={m.id ?? i}>
            {costura && (
              <div className="marca-compactacao" id="marcaCompactacao">
                <span>
                  … {msgs.filter((x) => x.sid !== undefined && (x.sid as number) <= compactadoAte).length} mensagens
                  anteriores compactadas aqui — resumo mantido no contexto, originais seguem nesta conversa
                </span>
                <button onClick={() => area.current?.scrollTo({ top: 0, behavior: "smooth" })}>ver originais</button>
              </div>
            )}
            <div
              className={"msg " + (m.papel === "user" ? "msg-eu" : "msg-ia") + (m.falha ? " msg-falha" : "")}
              onClick={(e) => {
                /* v3.22 (preview aprovado): as ações (copiar/regenerar/editar) ficam invisíveis
                   e aparecem no hover (mouse) ou no toque (celular). O toque no corpo da
                   mensagem alterna; toque em botão/ação/detalhe não alterna. */
                const alvo = e.target as HTMLElement;
                if (alvo.closest("button, a, summary, details, select, textarea, input")) return;
                e.currentTarget.toggleAttribute("data-acao");
              }}
            >
              {m.papel === "assistant" ? (
                <>
                  {/* v3.13 — bloco de raciocínio no estilo do Open WebUI: "Pensando… Ns"
                      aberto enquanto pensa, "Pensou por Ns" recolhido quando a resposta começa */}
                  {m.rastro && m.rastro.length > 0 ? (
                    <Rastro
                      segmentos={m.rastro}
                      vivo={Boolean(m.escrevendo)}
                      detalhes={m.ferramentas}
                      ms={m.ms}
                      inicio={m.inicio}
                      custo={m.custo}
                      aberto={rastroAberto(Boolean(m.escrevendo), m.texto, produzindo(m))}
                      travado={emProcesso(Boolean(m.escrevendo), m.texto, produzindo(m))}
                      onToggle={alternarRastro}
                    />
                  ) : m.raciocinio ? (
                    <details className="racio" open={Boolean(m.escrevendo) && !m.texto && !produzindo(m)}>
                      <summary className="racio-cab">
                        <svg className="racio-ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                          <path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z" />
                        </svg>
                        {m.escrevendo && !m.texto
                          ? `Pensando… ${espera}s`
                          : `Pensou${m.raciocinioInicio !== undefined && m.raciocinioFim !== undefined
                              ? ` por ${Math.max(1, Math.round((m.raciocinioFim - m.raciocinioInicio) / 1000))}s`
                              : ""}`}
                      </summary>
                      <div
                        className="racio-txt"
                        onScroll={(e) => {
                          const el = e.currentTarget;
                          racioColado.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
                        }}
                      >
                        {m.raciocinio}
                      </div>
                    </details>
                  ) : null}
                  {/* v3.29: a tela nasce no ponto em que foi gerada — ANTES da conclusão.
                      O servidor emite `tela` na execução da ferramenta e só depois o texto
                      final da rodada; o card tem que vir primeiro (antes vinha depois). */}
                  {(m.codigo || (m.telas && m.telas.length > 0)) && (
                    <div className="tela-area">
                      {m.telas && m.telas.length > 0 ? (
                        m.telas.map((t) => <TelaGerada key={t.id} tela={t} />)
                      ) : (
                        <TelaGerada tela={null} codigo={m.codigo} digitando={Boolean(m.escrevendo)} />
                      )}
                    </div>
                  )}
                  {m.anexos && m.anexos.length > 0 && (
                    <div className="chat-arquivos">
                      {m.anexos.map((a) => <AnexoBolha key={a.id} a={a} />)}
                    </div>
                  )}
                  {m.escrevendo && !m.texto && !(m.codigo || (m.telas && m.telas.length > 0)) ? (
                    /* v3.34: o aviso solto só existe ANTES do primeiro sinal — e ele diz a
                       verdade ("Preparando…"), não "pensando…" (o modelo ainda nem começou).
                       Com rastro na tela, nada solto: o status mora dentro da trilha. */
                    m.raciocinio || (m.rastro && m.rastro.length) ? null : (
                      <span className="sub2" id="chatPensando">
                        Preparando… {espera}s
                        {naFila > 0 ? ` · ${naFila} na fila` : ""}
                      </span>
                    )
                  ) : (
                    <div className={(m.escrevendo ? "md vivo" : "md") + (m.fala ? " fala" : "")} dangerouslySetInnerHTML={{ __html: mdParaHtml(m.texto) }} />
                  )}
                  {m.resumoVoz && !m.escrevendo && (
                    /* v3.116.3: o resumo fecha a mensagem com o rótulo "Resumo:" (para saber que
                       é resumo) e o texto no corpo normal — sem barra lateral; o respiro maior
                       acima descola do texto da resposta (dono, 22/12) */
                    <div className="chat-resumo" id={`chatResumo-${m.id}`}>
                      <b>Resumo:</b> {m.resumoVoz}
                    </div>
                  )}
                </>
              ) : (
                <>
                  {/* v3.41 — a foto que a pessoa mandou aparece na própria bolha (antes a
                      imagem só existia no campo e sumia ao enviar; igual ao IA_GO) */}
                  {m.imagens && m.imagens.length > 0 && (
                    <div className="chat-bolha-imgs">
                      {m.imagens.map((im, k) => (
                        <a
                          key={k}
                          className="chat-bolha-img"
                          href={`data:${im.mime};base64,${im.base64}`}
                          target="_blank"
                          rel="noreferrer"
                          title="abrir a imagem"
                        >
                          <img src={`data:${im.mime};base64,${im.base64}`} alt="imagem enviada" />
                        </a>
                      ))}
                    </div>
                  )}
                  {m.texto}
                  {m.naFila && (
                    <button className="btn btn-mini btn-perigo ml-2" title="tirar da fila" onClick={() => tirarDaFila(m.id)}>
                      ✕ na fila
                    </button>
                  )}
                  {/* v3.18 (T012/T020/T003): hora, copiar a própria pergunta e editar-e-reenviar */}
                  <span className="chat-acoes chat-acoes-eu">
                    {m.when && <span className="chat-hora">{fmtHora(m.when)}</span>}
                    <button
                      className="chat-acao-icone"
                      title="copiar a pergunta"
                      aria-label="copiar a pergunta"
                      onClick={() => void copiarTexto(m.texto, "pergunta copiada")}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                        <rect x="9" y="9" width="11" height="11" rx="2" />
                        <path d="M15 5H6a2 2 0 0 0-2 2v9" />
                      </svg>
                    </button>
                    {m.sid !== undefined && !rodando && editando === null && (
                      <button
                        className="chat-acao-icone"
                        title="editar e reenviar (corta daqui para frente)"
                        aria-label="editar pergunta"
                        onClick={() => comecarEdicao(m.sid as number, m.texto)}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                          <path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1z" />
                        </svg>
                      </button>
                    )}
                    {editando === m.sid && <span className="chat-hora">editando aí embaixo…</span>}
                  </span>
                </>
              )}
              {m.ferramentas.length > 0 && !(m.rastro && m.rastro.length > 0) && (
                <details className="fontes" open={false}>
                  <summary className="fonte">
                    ferramentas chamadas · {m.ferramentas.length} (
                    {m.ferramentas.map((f) => rotuloChipFerramenta(f)).join(", ")})
                  </summary>
                  {m.ferramentas.map((f, j) => (
                    <div className="fonte" key={j}>
                      <b>
                        {rotuloChipFerramenta(f, true)}
                      </b>{" "}
                      {f.ok ? "✓" : "✕"} · {f.ms} ms
                      <div className="mono break-all">{JSON.stringify(f.args)}</div>
                      <div className="sub2 break-all">{f.resumo}</div>
                    </div>
                  ))}
                </details>
              )}
              {/* v3.18 (T004): de onde a resposta veio — os documentos que a busca tocou.
                 Chip só com fonte real; resposta sem ferramentas não inventa procedência. */}
              {m.papel === "assistant" && m.fontes && m.fontes.length > 0 && (
                <div className="chat-fontes" title="documentos usados nesta resposta">
                  {m.fontes.slice(0, 6).map((f, k) => (
                    <span className="chat-fonte" key={k}>{f}</span>
                  ))}
                </div>
              )}
              {/* ações sobre a resposta pronta. v3.18: "refazer" virou REGENERAR — o corte
                 de histórico no servidor (T002) foi o osso que faltava. */}
              {m.papel === "assistant" && !m.escrevendo && m.texto ? (
                <div className="chat-acoes">
                  <button
                    className="chat-acao-icone"
                    title="copiar a resposta"
                    aria-label="copiar a resposta"
                    onClick={() => void copiarResposta(m.texto)}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                      <rect x="9" y="9" width="11" height="11" rx="2" />
                      <path d="M15 5H6a2 2 0 0 0-2 2v9" />
                    </svg>
                  </button>
                  {i === idxUltimaResposta && !rodando && (
                    <button
                      className="chat-acao-icone"
                      title="regenerar a resposta (refaz a última pergunta)"
                      aria-label="regenerar"
                      onClick={() => void regenerar()}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                        <path d="M20 12a8 8 0 1 1-2.3-5.6" />
                        <path d="M20 4v5h-5" />
                      </svg>
                    </button>
                  )}
                  {/* v3.120.0: autofalante — fala ESTA resposta na hora, sem depender do
                     "Falar sempre". Clicar de novo (ou em outra resposta) para a fala. */}
                  <button
                    className={`chat-acao-icone ${falandoId === m.id && modoConversa.audioEstado ? "!bg-[color:var(--verde-suave)] !text-verde" : ""}`}
                    title={falandoId === m.id && modoConversa.audioEstado ? "parar de falar" : "ouvir esta resposta"}
                    aria-label={falandoId === m.id && modoConversa.audioEstado ? "parar de falar" : "ouvir esta resposta"}
                    aria-pressed={falandoId === m.id && !!modoConversa.audioEstado}
                    onClick={() => {
                      if (falandoId === m.id && modoConversa.audioEstado) modoConversa.pararFala();
                      else {
                        setFalandoId(m.id);
                        modoConversa.falarTexto(m.texto);
                      }
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M11 5 6 9H3v6h3l5 4V5z" />
                      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                    </svg>
                  </button>
                  {m.when && <span className="chat-hora">{fmtHora(m.when)}</span>}
                  {m.custo && Number(m.custo.tok_out ?? 0) > 0 && (
                    <span
                      className="chat-hora"
                      data-testid="custoTurno"
                      title={
                        (m.custo.tok_in ? `${m.custo.tok_in} tok de entrada · ` : "") +
                        "tokens da resposta" +
                        velocidadeTitulo(m.custo)
                      }
                    >
                      {Number(m.custo.tok_out)} tok
                      <span data-testid="custoVelocidade">{velocidadeTexto(m.custo)}</span>
                    </span>
                  )}
                  {m.provedor && (
                    <span className="chat-hora" title={m.modelo ? "modelo: " + m.modelo : ""}>via {m.provedor}</span>
                  )}
                </div>
              ) : null}
              {m.aviso && <div className="sub2 mt-1">aviso: {m.aviso}</div>}
              {m.compacto && <div className="sub2 mt-1">{m.compacto}</div>}
              {/* v3.18 (T013): erro com botão de repetir visível — antes, a frase de erro
                 morava sozinha na tela e a pessoa recomeçava do zero sem saber */}
              {m.falha && (
                <div className="chat-acoes">
                  <button className="btn btn-mini" onClick={repetirUltima}>↻ tentar de novo</button>
                </div>
              )}
            </div>
            </Fragment>
            );
          })}
          {rodando && !msgs.some((m) => m.escrevendo) && (
            <div className="msg msg-ia">
              pensando… {espera}s
              {naFila > 0 && <span className="sub2"> · {naFila} na fila</span>}
            </div>
          )}
          </div>
        </div>
        {/* v3.16 — pé da conversa: "nova conversa" mudou de lado e desceu para a linha do
            campo, oposto ao enviar (ação perto do dedo, nada de reset no topo). A dica de
            teclado saiu da tela — vive no título (hover) do campo. */}
        <div className="chat-piso" id="chatPiso">
          {/* v3.82: o "↓ fim" saiu de dentro do texto (cobria a resposta) e agora mora na
              borda de cima do pé, à direita — cresce para cima, nunca sob a caixa. */}
          {!noFundo && (
            <button
              id="chatIrAoFim"
              className="btn btn-mini absolute -top-11 right-3 z-10 rounded-full px-3 shadow-md"
              title="rolar até o fim da conversa"
              onClick={irParaOFim}
            >
              {"↓ fim"}
              {novoAbaixo ? " · chegou coisa nova" : ""}
            </button>
          )}
          {/* v3.68 (dono): o aviso agora é honesto. Com a aba VISÍVEL e o stream assistindo
              ao vivo, nada está em segundo plano — o trabalho aparece na tela e o selo não
              mente por cima dela. Ele só aparece quando a janela não está acompanhando o
              turno (aba de fundo, outra tela do app) — e com o tempo decorrido, para
              distinguir "trabalhando" de "preso". */}
          {rodando && seloDeFundo && (
            <p className="chat-segundo-plano" id="chatSegundoPlano" title="a tarefa continua no servidor mesmo se você fechar a aba">
              · trabalhando em segundo plano{espera >= 60 ? ` · ${Math.floor(espera / 60)} min` : espera > 0 ? ` · ${espera}s` : ""}{naFila > 0 ? ` · ${naFila} na fila` : ""}
            </p>
          )}
          <div className="chat-piso-linha">
            <div
              className="chat-composer-bloco"
              onClick={(e) => {
                /* no celular o alvo de toque e a pilula inteira (62px), nao a linha de 34px do campo */
                if (e.target === e.currentTarget) campoRef.current?.focus();
              }}
              /* v3.41 — os três jeitos de trazer imagem entram no compositor, não só no textarea:
                 colar (Ctrl+V), arrastar e soltar, e o botão de clipe abaixo. */
              onPaste={(e) => {
                const itens = Array.from(e.clipboardData?.items ?? [])
                  .filter((it) => it.type.startsWith("image/"))
                  .map((it) => it.getAsFile())
                  .filter((f): f is File => Boolean(f));
                if (!itens.length) return;
                e.preventDefault();
                void lerImagens(itens);
              }}
              onDragOver={(e) => {
                if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) e.preventDefault();
              }}
              onDrop={(e) => {
                const todos = Array.from(e.dataTransfer?.files ?? []);
                const fs = todos.filter((f) => f.type.startsWith("image/"));
                const grandes = todos.filter((f) => !f.type.startsWith("image/"));
                if (!fs.length && !grandes.length) return;
                e.preventDefault();
                if (fs.length) void lerImagens(fs);
                if (grandes.length) void subirArquivos(grandes);
              }}
            >
              {(arquivos.length > 0 || Boolean(subindo) || anexos.length > 0) && (
                <div className="chat-anexos-linha" data-testid="chatAnexosLinha">
                {arquivos.length > 0 && (
                  <div className="chat-anexos" data-testid="chatArquivos">
                    {arquivos.map((a) => (
                      <div className="chat-anexo chat-anexo-arquivo" key={a.id} title={`${a.nome} — ${(a.bytes / 1048576).toFixed(1)} MB`}>
                        <span className="chat-anexo-nome">{a.nome}</span>
                        <span className="chat-anexo-tam">{(a.bytes / 1048576).toFixed(1)} MB</span>
                        <button
                          className="chat-anexo-x"
                          title="remover arquivo"
                          aria-label="remover arquivo"
                          onClick={(e) => {
                            e.stopPropagation();
                            setArquivos((atual) => atual.filter((x) => x.id !== a.id));
                          }}
                        >×</button>
                      </div>
                    ))}
                  </div>
                )}
                {subindo && (
                  <div className="chat-subindo" data-testid="chatSubindo" title={`enviando ${subindo.nome}`}>
                    <span className="chat-anexo-nome">{subindo.nome}</span>
                    <span className="chat-anexo-tam">{Math.round(subindo.pct * 100)}%</span>
                    <div className="chat-subindo-barra"><i style={{ width: `${Math.round(subindo.pct * 100)}%` }} /></div>
                  </div>
                )}
                {anexos.length > 0 && (
                  <div className="chat-anexos" data-testid="chatAnexos">
                    {anexos.map((a, i) => (
                      <div className="chat-anexo" key={i} title={a.nome || "imagem colada"}>
                        <img src={`data:${a.mime};base64,${a.base64}`} alt={a.nome || "imagem colada"} />
                        <button
                          className="chat-anexo-x"
                          title="remover imagem"
                          aria-label="remover imagem"
                          onClick={(e) => {
                            e.stopPropagation();
                            setAnexos((atual) => atual.filter((_, k) => k !== i));
                          }}
                        >×</button>
                      </div>
                    ))}
                  </div>
                )}
                </div>
              )}
              <div className="chat-composer">
                <textarea
                  id="chatPergunta"
                  ref={campoRef}
                  className="chat-campo"
                  rows={1}
                  placeholder={editando !== null ? "reenviar pergunta editada… (Enter)" : rodando ? "próxima pergunta… (Enter fila)" : "pergunte qualquer coisa…"}
                  title={editando !== null ? "Enter reenvia · Esc cancela a edição" : "Enter envia · Shift+Enter quebra linha"}
                  enterKeyHint="send"
                  value={pergunta}
                onChange={(e) => {
                  setPergunta(e.target.value);
                  ajustarAltura(e.currentTarget);
                }}

                onKeyDown={(e) => {
                  /* v3.18 (T005): Enter QUE ACEITA AUTOCORREÇÃO do teclado não envia — no celular
                     isso mandava a pergunta pela metade (o evento vem com isComposing, e em teclado
                     antigo com keyCode 229). Igual ao truque do Hermes/Open WebUI. */
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (editando !== null) void confirmarEdicao();
                    else enviar();
                  } else if (e.key === "Escape" && editando !== null) {
                    cancelarEdicao();
                  }
                }}
              />
              {/* v3.22 (preview aprovado): "parar" continua existindo — vira o próprio botão de
                 enviar enquanto a resposta chega (quadrado). v3.62: o botão obedece ao CAMPO —
                 assim que a pessoa escreve, ele volta a ser o enviar (a fala entra no rastro);
                 com o campo vazio ele é o parar. Os dois ganchos do E2E seguem vivos. */}
              <button
                id={botaoParar ? "chatParar" : "chatEnviar"}
                className={"chat-enviar" + (botaoParar ? " chat-enviar-parando" : "")}
                disabled={botaoParar ? snap.parando : !pergunta.trim()}
                title={
                  botaoParar
                    ? snap.parando
                      ? "parando…"
                      : "parar esta resposta"
                    : editando !== null
                      ? "reenviar editada"
                      : rodando
                        ? "mandar agora, no meio da resposta"
                        : "enviar"
                }
                aria-label={botaoParar ? "parar a resposta" : "enviar"}
                onClick={botaoParar ? pararResposta : editando !== null ? confirmarEdicao : enviar}
              >
                {botaoParar ? (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <rect x="6" y="6" width="12" height="12" rx="2" />
                  </svg>
                ) : (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5" />
                    <path d="M5 12l7-7 7 7" />
                  </svg>
                )}
              </button>
              </div>
              <div className="chat-apoio">
              {/* v3.48 (T049) — UM seletor para tudo: png/jpeg/webp até 4 MB vira imagem inline
                  (o modelo enxerga); qualquer outro arquivo, ou imagem maior, sobe por blocos. */}
              <input
                ref={arquivoRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  const fs = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  if (!fs.length) return;
                  const ehImagem = (f: File) =>
                    /^image\/(png|jpeg|webp)$/.test(f.type) && f.size <= 4 * 1024 * 1024;
                  const imagens = fs.filter(ehImagem);
                  const resto = fs.filter((f) => !ehImagem(f));
                  if (imagens.length) void lerImagens(imagens);
                  if (resto.length) void subirArquivos(resto);
                }}
              />
              <button
                id="chatAnexar"
                className="chat-acao-icone"
                title="anexar imagem ou arquivo (ou cole com Ctrl+V, ou arraste)"
                aria-label="anexar imagem ou arquivo"
                disabled={Boolean(subindo)}
                onClick={() => arquivoRef.current?.click()}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <path d="M21 12.5l-8.5 8.5a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5l-9 9a2 2 0 0 1-3-3l8-8" />
                </svg>
              </button>
              {/* v3.18 (T022) · v3.119.1: ditado por voz com rótulo na tela — verdinho quando ativo, igual aos vizinhos */}
              <button
                id="chatMic"
                className={"chat-acao-icone !flex !w-auto whitespace-nowrap gap-1 px-1.5 text-[11.5px]" + (ditando ? " chat-mic-vivo !bg-[color:var(--verde-suave)]" : "")}
                title={ditando ? "parar de ditar" : "ditar a pergunta (voz)"}
                aria-label="ditar"
                aria-pressed={ditando}
                disabled={modoConversa.ouvindo}
                onClick={alternarDitado}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                </svg>
                Ditar
              </button>
              {/* v3.119.0: dois interruptores — Ouvir (microfone: você fala, ele escuta) e
                  Falar (a voz dele: fala o resumo de toda tarefa, até das digitadas), verde de
                  ativo igual aos outros. v3.122.2: rótulos curtos e "não quebra linha" — com
                  "Ditar por voz / Ouvir sempre / Falar sempre" a linha de apoio (396 px) espremia
                  os três em duas linhas; o texto completo ficou no title. */}
              <button
                type="button"
                id="chatVozOuvir"
                className={`chat-acao-icone !flex !w-auto whitespace-nowrap gap-1 px-1.5 text-[11.5px] disabled:cursor-default disabled:opacity-50 ${modoConversa.ouvindo ? "!bg-[color:var(--verde-suave)] !text-verde" : ""}`}
                title={modoConversa.aviso || (modoConversa.ouvindo ? "Desligar a escuta" : "Ouvir sempre — você fala, ele escuta")}
                aria-pressed={modoConversa.ouvindo}
                disabled={ditando || (!modoConversa.disponivel && !modoConversa.ouvindo)}
                onClick={modoConversa.alternarOuvir}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="9" y="3" width="6" height="12" rx="3" />
                  <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3" />
                </svg>
                Ouvir
              </button>
              <button
                type="button"
                id="chatVozFalar"
                className={`chat-acao-icone !flex !w-auto whitespace-nowrap gap-1 px-1.5 text-[11.5px] disabled:cursor-default disabled:opacity-50 ${modoConversa.falando ? "!bg-[color:var(--verde-suave)] !text-verde" : ""}`}
                title={modoConversa.falando ? "Desligar a voz dele" : "Falar sempre — ele fala o resumo das tarefas"}
                aria-pressed={modoConversa.falando}
                disabled={!modoConversa.disponivelFalar && !modoConversa.falando}
                onClick={modoConversa.alternarFalar}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M11 5 6 9H3v6h3l5 4V5z" />
                  <path d="M15.5 8.5a5 5 0 0 1 0 7" />
                </svg>
                Falar
              </button>
              {editando !== null && (
                <button className="btn btn-mini" title="cancelar a edição (Esc)" onClick={cancelarEdicao}>
                  ✕<span className="chat-editar-rotulo"> editar</span>
                </button>
              )}
              {/* v3.141.0 — o medidor de contexto mora na MESMA linha dos botões de apoio, à
                  direita: antes ele era uma linha inteira só para o anel + "2%". */}
              {snap.contexto && (
                <MedidorContexto ctx={snap.contexto} aberto={contextoAberto} onToggle={() => setContextoAberto((v) => !v)} />
              )}
              </div>
              {/* v3.123 — rodapé enxuto (desenho aprovado 26/12): abaixo do campo fica UMA
                  linha: o chip das tarefas (abre a lista ao toque), o estado da voz e o % do
                  contexto (abre o detalhe). O painel e o detalhe sobem juntos, aqui no piso. */}
              {snap.contexto && contextoAberto && <MedidorContextoDetalhe ctx={snap.contexto} />}
              {verTarefas && itensFila > 0 && (
                <div className="chat-painel" id="chatPainelTarefas" data-testid="chatPainelTarefas" aria-label="Tarefas em andamento">
                  {tarefasVivas.map((tarefa) => {
                    /* v3.127 (T089): "Em execução · Nome curto" (sem nome, o corte do pedido). */
                    const titulo = nomeDoCartao(tarefa.nome, tarefa.pedido);
                    return (
                    <div key={tarefa.id} className="chat-painel-linha">
                      <div className="chat-painel-txt">
                        <div className={"chat-painel-est" + (tarefa.estado === "rodando" ? " viva" : "")}>
                          {ROTULO_TAREFA_VOZ[tarefa.estado]}{titulo ? ` · ${titulo}` : ""}
                        </div>
                        {/* v3.139.1 — o pedido inteiro empilhado fazia o cartão virar lençol: prévia em UMA linha, cortada; o texto completo fica no title. */}
                        {tarefa.nome && tarefa.pedido && (
                          <div className="chat-painel-ped corta" title={tarefa.pedido}>{tarefa.pedido}</div>
                        )}
                      </div>
                      {(tarefa.estado === "rodando" || tarefa.estado === "na_fila") && (
                        <button type="button" className="btn btn-mini btn-perigo" disabled={tarefa.cancelando || tarefa.cancelamentoAceito}
                          onClick={() => modoConversa.cancelarTarefa(tarefa.id)}>
                          {tarefa.estado === "na_fila"
                            ? tarefa.cancelando || tarefa.cancelamentoAceito ? "Removendo…" : "Remover"
                            : tarefa.cancelando || tarefa.cancelamentoAceito ? "Cancelando…" : "Cancelar"}
                        </button>
                      )}
                    </div>
                    );
                  })}
                </div>
              )}
              {/* v3.141.0: esta linha só existe quando há chip de tarefas, voz ou "Parar fala" — o
                  medidor de contexto subiu para a linha dos botões de apoio. */}
              {(itensFila > 0 || linhaVoz) && (
              <div className="chat-estado">
                {/* v3.122.2: classe própria (.chat-pilula) — .chat-chip é o cartão da tela inicial */}
                {itensFila > 0 && (
                  <button type="button" className={"chat-pilula" + (verTarefas ? " aberto" : "")}
                    aria-expanded={verTarefas} aria-controls="chatPainelTarefas" data-testid="chatChipTarefas"
                    title={verTarefas ? "fechar a lista de tarefas" : "ver as tarefas em andamento"}
                    onClick={() => setVerTarefas((v) => !v)}>
                    <svg className="chat-pilula-spin" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                      <circle cx="8" cy="8" r="6" fill="none" stroke="#1c2330" strokeWidth="2.2" />
                      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeDasharray="9.42 37.7" transform="rotate(-90 8 8)" />
                    </svg>
                    <span>{rotuloTarefas}</span>
                    <span className="chat-pilula-seta">{verTarefas ? "▾" : "▴"}</span>
                  </button>
                )}
                {linhaVoz && (
                  <p className="chat-voz" aria-live="polite">
                    <i className={"chat-ponto" + (modoConversa.ouvindo ? "" : " falando")} aria-hidden="true" />
                    <span>{linhaVoz}</span>
                  </p>
                )}
                {linhaVoz && modoConversa.audioEstado && (
                  <button type="button" id="chatPararFala" className="btn btn-mini"
                    title="parar de falar agora (o Falar continua ligado)" onClick={modoConversa.pararFala}>
                    Parar fala
                  </button>
                )}
              </div>
              )}
              {/* v3.140.2: avisos da VOZ moram aqui, junto da linha da voz — não no painel das tarefas */}
              {(modoConversa.avisoFila || (modoConversa.semSintese && (modoConversa.ouvindo || modoConversa.falando))) && (
                <p className="chat-painel-nota px-1">
                  {[modoConversa.avisoFila,
                    modoConversa.semSintese && (modoConversa.ouvindo || modoConversa.falando) ? "A síntese de voz está indisponível." : ""]
                    .filter(Boolean).join(" ")}
                </p>
              )}
              {(modoConversa.podeRetomar || modoConversa.tentarMicrofone || modoConversa.semStt) && (
                <div className="flex flex-wrap gap-2 px-1 pt-1">
                  {modoConversa.semStt && <p className="chat-painel-nota">A transcrição do servidor está indisponível.</p>}
                  {modoConversa.podeRetomar && (
                    <button type="button" className="btn btn-mini" onClick={modoConversa.retomar}>Retomar</button>
                  )}
                  {modoConversa.tentarMicrofone && (
                    <button type="button" className="btn btn-mini" onClick={modoConversa.retomar}>
                      Tentar microfone novamente
                    </button>
                  )}
                  {modoConversa.semStt && (
                    <button type="button" className="btn btn-mini" onClick={modoConversa.consultarVoz}>Verificar voz novamente</button>
                  )}
                </div>
              )}
              {modoConversa.erros.map((erro, i) => erro && (
                <p key={i} role="alert" className="px-2 text-xs text-vermelho [overflow-wrap:anywhere]">{erro}</p>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
