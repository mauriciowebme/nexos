import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiErro, qs } from "../services/api";
import { useToast } from "../components/Toast";
import { abrirMicrofone, separarFalas } from "../services/voz";
import {
  capturaNaJanela, chaveConversa, decidirFala, estadoFechoVoz, falaExpirada, JANELA_ATIVACAO_MS, JANELA_VOZ_MS,
  JUNTA_FALA_MS, localizarAtivacao, podeContinuarFala, retirarVozDaFila, tarefasQueSumiram, textoFechoVoz,
  VALIDADE_FALA_MS, type CapturaVoz, type EstadoTarefaVoz, type JanelaVoz,
} from "../lib/conversa";
import type { FechosDaConversa, MensagemServidor } from "../lib/conversas";

/* v3.123: `voz_palavra_sempre` é o MODO de ativação da conta — true (padrão) = a frase traz
   "Nexos" (em qualquer posição; sozinha abre 10 s para a próxima); false = a janela de 45 s. */
type EstadoVoz = { stt: boolean; tts: boolean; voz_palavra_sempre?: boolean };
type Escuta = "ociosa" | "abrindo" | "ouvindo" | "pausada" | "retomar";
type FinalDoTurno = (dados: Record<string, unknown> | null, erro?: string) => void;
type Opcoes = {
  conversaId: number | null;
  escopo: string;
  chave: string;
  conta: string;
  tenant?: string;
  enviar: (comando: string, captura: CapturaVoz, aoTerminar: FinalDoTurno) => void;
  aoFechar: (conversaId: number) => void;
};
type AudioCapturado = CapturaVoz & { wav: string };
type TextoCapturado = CapturaVoz & { texto: string };
type TarefaVoz = {
  id: string;
  pedido?: string;
  /** v3.127 (T089): nome curto que o modelo deu no delegar (o cartão mostra "Em execução · nome"). */
  nome?: string;
  estado: EstadoTarefaVoz;
  ate: number;
  resultado?: string;
  anunciar?: boolean;
  cancelando?: boolean;
  cancelamentoAceito?: boolean;
  guardarNaAba?: boolean;
};
type Registro = {
  chave: string;
  tarefas: Map<string, TarefaVoz>;
  cursor: string | null;
  relerCursor: boolean;
  repetir?: string;
  avisarResposta?: () => void;
};
type RespostaFalavel = { texto: string; registro: Registro; tarefa?: TarefaVoz };
type Fala = {
  resposta: RespostaFalavel;
  pedido: AbortController;
  buffers: AudioBuffer[];
  fontes: AudioBufferSourceNode[];
  pronta: boolean;
};
type FechoVoz = {
  estado: "aguardando" | "pronto" | "erro";
  tarefa_id: string | null;
  texto: string | null;
  /** v3.120.5: quando o principal juntou várias tarefas num anúncio só */
  ids?: string[];
  juntou?: boolean;
  juntando?: boolean;
  /** v3.122.1: ids das tarefas de voz ainda rodando/na fila no servidor (todas da conversa) */
  pendentes?: string[];
};
type HistoricoVoz = {
  fechos?: FechosDaConversa;
  mensagens: (MensagemServidor & { tarefa_subagente_id?: string | null })[];
};

/* v3.118.0: o fecho pertence à conversa, inclusive quando o Chat desmonta durante a tarefa. */
const registros = new Map<string, Registro>();
const INTERVALO_FECHO = 1500;
const LIMITE_FECHO = 5 * 60_000;
const PRAZO_STT = 25_000;
/* 28/12: 20 s cortava o áudio quando o edge falha e cai no Kokoro (18–66 s em 350–470 chars). */
const PRAZO_TTS = 60_000;
const PRAZO_CONSULTA = 12_000;
const MARGEM_ECO = 250;
const LIMITE_FILA_STT = 8;

/* v3.119.2: leitura de estado fora do estreitamento do TS (audio.state não é "refinado" após await) */
function rodando(audio: AudioContext): boolean {
  return audio.state === "running";
}

/* v3.118.0: depois de recarregar a aba, os IDs ainda podem buscar o resultado no servidor.
   O texto da conversa e o áudio permanecem fora do sessionStorage. */
function lerRegistro(chave: string): Registro {
  const tarefas = new Map<string, TarefaVoz>();
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(chave) ?? "[]");
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id === "string") tarefas.set(id, { id, estado: "pendente", ate: 0, guardarNaAba: true });
      }
    }
  } catch { /* armazenamento indisponível: segue com o registro em memória */ }
  return { chave, tarefas, cursor: null, relerCursor: true };
}

function guardarIds(registro: Registro) {
  const ids = Array.from(registro.tarefas.values()).filter((tarefa) => tarefa.guardarNaAba).map((tarefa) => tarefa.id);
  try {
    if (ids.length) sessionStorage.setItem(registro.chave, JSON.stringify(ids));
    else sessionStorage.removeItem(registro.chave);
  } catch { /* a conversa ainda pode recuperar o histórico */ }
}

/* v3.119.0: os dois interruptores por conta, lembrados no navegador. Ouvir pode voltar com a
   escuta "retomar" até o primeiro clique — o navegador só libera microfone/áudio depois dele. */
function lerFlagsVoz(conta: string): { ouvir: boolean; falar: boolean } {
  try {
    return {
      ouvir: localStorage.getItem(`nexos.voz.ouvir.${conta}`) === "1",
      falar: localStorage.getItem(`nexos.voz.falar.${conta}`) === "1",
    };
  } catch { return { ouvir: false, falar: false }; }
}

function gravarFlagVoz(conta: string, flag: "ouvir" | "falar", on: boolean) {
  try { localStorage.setItem(`nexos.voz.${flag}.${conta}`, on ? "1" : "0"); } catch { /* só em memória */ }
}

/* O Whisper medido no servidor escreveu "Nexus" onde foi dito "Nexos".
   A palavra (nexos, nexus, nexo, necos, com chamado curto na frente — "ei", "oi", "olha",
   "escuta", "fala", como o "Okay Nabu" do Home Assistant) é achada em qualquer ponto da
   frase por `localizarAtivacao` (lib/conversa). */
const CONECTORES_FINAIS = new Set([
  "de", "da", "do", "das", "dos", "em", "no", "na", "nos", "nas", "para", "pra", "pro",
  "que", "qual", "quais", "quando", "onde", "como", "quem", "por", "com", "sem", "ao",
  "aos", "um", "uma", "uns", "umas", "meu", "minha", "meus", "minhas", "seu", "sua",
  "seus", "suas", "e", "ou", "mas", "se",
]);

function pareceIncompleta(texto: string): boolean {
  const palavras = texto.trim().replace(/\p{P}+$/u, "").trim().split(/\s+/u);
  if (!palavras.length || palavras[0] === "") return false;
  return CONECTORES_FINAIS.has(palavras[palavras.length - 1].toLowerCase());
}

export function useModoConversa({ conversaId, escopo, chave, conta, tenant, enviar, aoFechar }: Opcoes) {
  const { toast } = useToast();
  const temMicrofone = typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof window.AudioWorkletNode === "function";
  const [vozServidor, setVozServidor] = useState<EstadoVoz | null>(null);
  const [ouvindo, setOuvindo] = useState(false);
  /* v3.119.0: `Falar` é o interruptor da voz DELE (anunciar resumo de toda tarefa, inclusive
     digitada); `Ouvir` é o microfone. Os dois ligados = o modo conversa de sempre. */
  const [falando, setFalando] = useState(false);
  const [escuta, setEscuta] = useState<Escuta>("ociosa");
  const [janelaAberta, setJanelaAberta] = useState(false);
  /* v3.123: modo de ativação vindo de /voz/estado (o efeito do áudio é longo e só depende de
     conta/tenant — o modo vive num ref para valer na hora sem derrubar a escuta). */
  const palavraSempre = useRef(true);
  const [audioEstado, setAudioEstado] = useState<"" | "Preparando áudio…" | "Falando…">("");
  const [fila, setFila] = useState<{ ordem: number; texto: string }[]>([]);
  const [tarefas, setTarefas] = useState<TarefaVoz[]>([]);
  const [avisoFila, setAvisoFila] = useState("");
  const [erroMicrofone, setErroMicrofone] = useState("");
  const [erroStt, setErroStt] = useState("");
  const [erroChat, setErroChat] = useState("");
  const [erroFala, setErroFala] = useState("");
  const chat = useRef({ enviar, aoFechar });
  const consultaVoz = useRef<() => void>(() => undefined);
  const controles = useRef<{
    alternarOuvir: () => void;
    desligarOuvir: () => void;
    alternarFalar: () => void;
    selecionar: (id: number | null, escopo: string, chave: string) => void;
    pararFala: () => void;
    retomar: () => void;
    enviarComando: (comando: string) => void;
    pausarPorEnvio: () => void;
    ouvir: (tarefaId?: string) => void;
    falarTexto: (texto: string) => void;
    cancelarTarefa: (tarefaId: string) => void;
    registrarFinal: (pedido: string) => (dados: Record<string, unknown> | null, erro?: string) => void;
  } | null>(null);

  useLayoutEffect(() => {
    chat.current = { enviar, aoFechar };
  }, [enviar, aoFechar]);

  /* v3.118.0: uma consulta nova substitui a anterior, inclusive ao ganhar foco ou rede. */
  useEffect(() => {
    let consulta: AbortController | undefined;
    function consultar() {
      consulta?.abort();
      const pedido = new AbortController();
      consulta = pedido;
      void api<EstadoVoz>("/voz/estado?" + qs({ tenant }), { signal: pedido.signal })
        .then((estado) => {
          if (pedido.signal.aborted) return;
          setVozServidor(estado);
          if (typeof estado.voz_palavra_sempre === "boolean") {
            palavraSempre.current = estado.voz_palavra_sempre;
            /* modo pela palavra: a janela de 45 s deixa de existir (e some a que estava aberta) */
            if (estado.voz_palavra_sempre) setJanelaAberta(false);
          }
        })
        .catch(() => {
          if (!pedido.signal.aborted) setVozServidor({ stt: false, tts: false });
        });
    }
    function consultarVisivel() {
      if (document.visibilityState === "visible") consultar();
    }
    setVozServidor(null);
    consultaVoz.current = consultar;
    consultar();
    window.addEventListener("focus", consultarVisivel);
    window.addEventListener("online", consultarVisivel);
    document.addEventListener("visibilitychange", consultarVisivel);
    return () => {
      consulta?.abort();
      consultaVoz.current = () => undefined;
      window.removeEventListener("focus", consultarVisivel);
      window.removeEventListener("online", consultarVisivel);
      document.removeEventListener("visibilitychange", consultarVisivel);
    };
  }, [conta, tenant]);

  useLayoutEffect(() => {
    let escutando = false;
    let vozAtiva = false; // v3.119.0: `Falar` — a voz dele ligada, com microfone ou não
    let encerrado = false;
    let visivel = document.visibilityState === "visible";
    let sessao = Symbol();
    let ordem = 0;
    let escopoAtual = "";
    let chaveAtual = "";
    let selecionada: number | null = null;
    let idAtual: number | null = null;
    let contexto: AudioContext | undefined;
    let microfone: Awaited<ReturnType<typeof abrirMicrofone>> | undefined;
    let abertura: AbortController | undefined;
    let trechos: ReturnType<typeof separarFalas> | undefined;
    let capturando = false;
    let eco: number | undefined;
    const janelas: JanelaVoz[] = [];
    let prazoJanela: number | undefined;
    let filaTimer: number | undefined;
    const filaStt: AudioCapturado[] = [];
    const textoNaFala: TextoCapturado[] = [];
    let stt: { fala: AudioCapturado; pedido: AbortController; prazo: number } | undefined;
    let retida: TextoCapturado | undefined;
    let prazoRetida: number | undefined;
    let descartes = 0;
    let ultimaAtividade = 0;
    let prazoToque: number | undefined;
    let falaAtual: Fala | undefined;
    let pedidoOuvir = 0;
    const filaFalas: RespostaFalavel[] = [];
    let pedidoFecho: AbortController | undefined;
    let proximoFecho: number | undefined;
    let relerConversa = false;
    let enviouVoz = false;
    /* v3.145: depois de enviar, a escuta para até a resposta chegar (não fica gravando o
       que a pessoa fala enquanto o modelo pensa). */
    let pausadoPorEnvio = false;

    function registro(id: number) {
      const chave = chaveConversa(conta, `c${id}`);
      let atual = registros.get(chave);
      if (!atual) {
        atual = lerRegistro(`nexos.voz.tarefas.${chave}`);
        registros.set(chave, atual);
      }
      return atual;
    }

    function publicarTarefas() {
      const atual = idAtual === null ? undefined : registro(idAtual);
      setTarefas(Array.from(atual?.tarefas.values() ?? [], (tarefa) => ({ ...tarefa })));
    }

    /* v3.118.0: um stream aberto pelo Chat anterior ainda pode terminar depois da remontagem. */
    function mudouRegistro() {
      publicarTarefas();
      agendarFecho();
    }

    function definirId(id: number | null) {
      if (idAtual !== null && registro(idAtual).avisarResposta === mudouRegistro) {
        registro(idAtual).avisarResposta = undefined;
      }
      idAtual = id;
      if (id !== null) registro(id).avisarResposta = mudouRegistro;
    }

    function publicarFila() {
      const audios = stt ? [stt.fala, ...filaStt] : filaStt;
      setFila([
        ...audios.map(({ ordem }, posicao) => ({ ordem, texto: stt && posicao === 0 ? "Transcrevendo…" : "Áudio aguardando transcrição" })),
        ...textoNaFala.map(({ ordem, texto }) => ({ ordem, texto: texto || "Trecho sem texto" })),
        ...(retida ? [{ ordem: retida.ordem, texto: `${retida.texto} (aguardando continuação)` }] : []),
      ].sort((a, b) => a.ordem - b.ordem));
    }

    /* v3.124: a nota do painel só aparece com a lista aberta (e a lista fica vazia quando a
       fala é descartada) — por isso o descarte da ativação também sai como aviso passageiro
       na tela. `mostrar` é só para o que a pessoa precisa ver ali na hora. */
    function avisarDescarte(quantidade: number, motivo: string, mostrar = false) {
      if (!quantidade || encerrado) return;
      descartes += quantidade;
      setAvisoFila(`Falas descartadas: ${descartes}. ${motivo}`);
      if (mostrar) toast(motivo, "neutro", 6000);
    }

    function abrirJanela(duracao = JANELA_VOZ_MS, inicio = performance.now()) {
      const fim = inicio + duracao;
      const ultima = janelas.at(-1);
      if (ultima && inicio <= ultima.fim) ultima.fim = Math.max(ultima.fim, fim);
      else janelas.push({ inicio, fim });
      window.clearTimeout(prazoJanela);
      setJanelaAberta(true);
      prazoJanela = window.setTimeout(() => setJanelaAberta(false), Math.max(0, fim - performance.now()));
    }

    /* v3.124: a janela curta da palavra serve UMA frase — consumida, fecha. */
    function fecharJanela() {
      window.clearTimeout(prazoJanela);
      janelas.length = 0;
      setJanelaAberta(false);
    }

    function pausarMicrofone(estado: Escuta) {
      capturando = false;
      microfone?.ativar(false);
      trechos?.limpar();
      setEscuta(estado);
    }

    function iniciarMicrofone() {
      if (!escutando || !visivel || eco !== undefined || falaAtual?.fontes.length || abertura) return;
      if (pausadoPorEnvio) return; // v3.145: turno em andamento — a escuta só volta no fim
      if (!microfone?.pronta() || contexto?.state !== "running") {
        pausarMicrofone("retomar");
        return;
      }
      if (!capturando) {
        capturando = true;
        microfone.ativar(true);
        ultimaAtividade = performance.now();
      }
      setEscuta("ouvindo");
    }

    function limparRetida() {
      window.clearTimeout(prazoRetida);
      retida = undefined;
    }

    function soltarRetida() {
      if (!retida) return;
      const fala = retida;
      limparRetida();
      enviarComando(fala);
      publicarFila();
    }

    /* v3.118.0: um conector espera a continuação captada no intervalo, inclusive se ela
       ainda estiver no separador ou na fila de transcrição. O prazo da fala limita a espera. */
    function conferirRetida() {
      if (!retida) return;
      window.clearTimeout(prazoRetida);
      const agora = performance.now();
      if (falaExpirada(retida, agora)) {
        limparRetida();
        avisarDescarte(1, "Uma fala expirou na fila.");
        publicarFila();
        return;
      }
      const inicio = trechos?.inicioEmAndamento();
      const emCaptura = inicio !== undefined && podeContinuarFala(retida, { inicio, sessao });
      if (emCaptura) trechos?.darMargem();
      const proxima = textoNaFala[0] ?? stt?.fala ?? filaStt[0];
      if (emCaptura || (proxima && podeContinuarFala(retida, proxima))) return;
      if (agora >= retida.fim + JUNTA_FALA_MS) soltarRetida();
      else prazoRetida = window.setTimeout(() => {
        conferirRetida();
        tocarSeLivre();
      }, retida.fim + JUNTA_FALA_MS - agora);
    }

    function aplicarTexto(fala: TextoCapturado) {
      if (falaExpirada(fala, performance.now())) {
        avisarDescarte(1, "Uma fala expirou na fila.");
        return;
      }
      const limpo = fala.texto.trim();
      if (!limpo) return;
      /* v3.124 — a palavra vale em QUALQUER ponto da frase: o que vem antes é descartado e
         o que vem depois é o pedido (`pedido` vazio = a palavra veio sozinha). */
      const { achou: ativou, pedido } = localizarAtivacao(limpo);
      if (retida && (ativou || !podeContinuarFala(retida, fala))) soltarRetida();
      /* v3.123 — `retida` aqui (sobrevivente à linha de cima) é a CONTINUAÇÃO de uma frase
         ou a mesma fala: entra sem repetir a palavra.
         · palavra-sempre (padrão): entra com "Nexos/Nexus" na frase, na continuação ou
           dentro da janela curta aberta pela palavra sozinha.
         · janela: a janela de 45 s aberta pela última ativação ainda vale na captura. */
      const decisao = decidirFala({
        ativou,
        continua: Boolean(retida),
        /* v3.124: a janela pode ter aberto DEPOIS da captura (a palavra sozinha só é
           aplicada quando a transcrição volta) — então ela vale pelo `inicio` da fala
           aqui, na hora de decidir, e não só pelo que existia quando o áudio fechou. */
        naJanela: fala.naJanela || capturaNaJanela(fala.inicio, janelas),
        modo: palavraSempre.current ? "palavra" : "janela",
      });
      if (decisao === "sem-palavra") {
        avisarDescarte(1, "Diga 'Nexos' na frase do pedido.", true);
        return;
      }
      if (decisao === "janela-fechada") {
        avisarDescarte(1, "A janela fechou. Diga 'Nexos' antes do próximo pedido.", true);
        return;
      }
      if (!palavraSempre.current) abrirJanela();
      else if (!ativou) fecharJanela();
      const comando = ativou ? pedido : limpo;
      if (!comando) {
        /* a palavra sozinha não é pedido: no modo palavra abre a janela curta a partir do
           fim da fala (o que foi dito depois dela conta como a próxima frase). */
        if (palavraSempre.current) abrirJanela(JANELA_ATIVACAO_MS, fala.fim);
        return;
      }
      const combinada = retida ? { ...retida, fim: fala.fim, texto: `${retida.texto} ${comando}` } : { ...fala, texto: comando };
      limparRetida();
      if (pareceIncompleta(combinada.texto)) retida = combinada;
      else enviarComando(combinada);
    }

    function aplicarPendentes() {
      if (falaAtual?.fontes.length || eco !== undefined) return;
      for (const texto of textoNaFala.splice(0)) aplicarTexto(texto);
      conferirRetida();
      publicarFila();
    }

    function receberFala(wav: string, inicio: number, fim: number) {
      ultimaAtividade = performance.now();
      if (filaStt.length >= LIMITE_FILA_STT) {
        avisarDescarte(1, "A fila de transcrição está cheia.");
        conferirRetida();
        return;
      }
      filaStt.push({ wav, inicio, fim, sessao, conversaId: idAtual, ordem: ++ordem, naJanela: capturaNaJanela(inicio, janelas) });
      seguirFilaStt();
      conferirRetida();
      publicarFila();
    }

    function seguirFilaStt() {
      if (stt || !escutando || !visivel) return;
      let proxima = filaStt.shift();
      while (proxima && falaExpirada(proxima, performance.now())) {
        avisarDescarte(1, "Uma fala expirou na fila.");
        proxima = filaStt.shift();
      }
      if (proxima) void transcrever(proxima);
    }

    async function transcrever(fala: AudioCapturado) {
      const pedido = new AbortController();
      const prazo = Math.min(PRAZO_STT, fala.fim + VALIDADE_FALA_MS - performance.now());
      stt = { fala, pedido, prazo: window.setTimeout(() => pedido.abort(), prazo) };
      try {
        const { texto } = await api<{ texto: string }>("/voz/transcrever", {
          method: "POST",
          body: JSON.stringify({ audio_base64: fala.wav }),
          signal: pedido.signal,
        });
        if (stt?.pedido !== pedido) return;
        setErroStt("");
        const { wav: _wav, ...captura } = fala;
        if (texto.trim()) textoNaFala.push({ ...captura, texto });
        else avisarDescarte(1, "A transcrição não identificou palavras nesse trecho.");
      } catch (erro) {
        if (stt?.pedido !== pedido) return;
        if (falaExpirada(fala, performance.now())) avisarDescarte(1, "Uma fala expirou na fila.");
        else {
          avisarDescarte(1, "Não foi possível transcrever um trecho.");
          setErroStt(pedido.signal.aborted ? "A transcrição demorou demais." :
            erro instanceof Error ? erro.message : "Não foi possível transcrever o áudio.");
        }
      } finally {
        if (stt?.pedido === pedido) {
          window.clearTimeout(stt.prazo);
          stt = undefined;
          aplicarPendentes();
          seguirFilaStt();
          tocarSeLivre();
          publicarFila();
        }
      }
    }

    function expirarFila() {
      const agora = performance.now();
      /* v3.118.0: o prazo cobre áudio, texto transcrito e o que já entrou na fila do Chat. */
      let quantidade = retirarVozDaFila(chaveAtual, sessao, agora);
      while (filaStt[0] && falaExpirada(filaStt[0], agora)) {
        filaStt.shift();
        quantidade++;
      }
      while (textoNaFala[0] && falaExpirada(textoNaFala[0], agora)) {
        textoNaFala.shift();
        quantidade++;
      }
      if (quantidade) {
        avisarDescarte(quantidade, "Uma ou mais falas expiraram na fila.");
        publicarFila();
      }
      if (!falaAtual?.fontes.length && eco === undefined) conferirRetida();
      anunciarResultado();
    }

    /* v3.118.0: baixa e decodifica com o mic ligado. Só pausa após o separador fechar
       e mantém a pausa até o fim de todos os blocos de reprodução, mais a margem contra eco. */
    async function prepararProxima() {
      if (falaAtual || !visivel) return;
      const resposta = filaFalas.shift();
      if (!resposta) return;
      const fala: Fala = { resposta, pedido: new AbortController(), buffers: [], fontes: [], pronta: false };
      falaAtual = fala;
      setAudioEstado("Preparando áudio…");
      marcarFalando(true);
      setErroFala("");
      let prazo: number | undefined;
      try {
        const audio = await garantirAudio();
        const partes = resposta.texto.trim().match(/[\s\S]{1,5000}(?=\s|$)|[\s\S]{1,5000}/gu) ?? [];
        for (const parte of partes) {
          if (!parte.trim()) continue;
          prazo = window.setTimeout(() => falharFala(fala, "O áudio da resposta demorou demais."), PRAZO_TTS);
          const { audio_base64 } = await api<{ audio_base64: string }>("/voz/falar", {
            method: "POST",
            body: JSON.stringify({ texto: parte }),
            signal: fala.pedido.signal,
          });
          if (falaAtual !== fala) return;
          const bytes = Uint8Array.from(atob(audio_base64), (c) => c.charCodeAt(0));
          const buffer = await audio.decodeAudioData(bytes.buffer);
          window.clearTimeout(prazo);
          if (falaAtual !== fala) return;
          fala.buffers.push(buffer);
        }
        fala.pronta = true;
        tocarSeLivre();
      } catch (erro) {
        falharFala(fala, erro instanceof Error ? erro.message : "Não foi possível reproduzir a resposta.");
      } finally {
        window.clearTimeout(prazo);
      }
    }

    /* v3.120.4: a voz do Nexos espera o dono terminar de falar. Antes, uma pausa de
       700 ms no meio da frase já fechava o trecho e soltava o áudio, que desligava o
       microfone e descartava o resto da fala. Agora, com `Ouvir` ligado, o áudio só
       começa quando não há trecho aberto, transcrição/fila pendente nem fala recente
       (JUNTA_FALA_MS); a transcrição e o envio seguem rodando enquanto ele fala. */
    function falaEmCurso() {
      return escutando && (
        trechos?.inicioEmAndamento() !== undefined ||
        !!stt || filaStt.length > 0 || textoNaFala.length > 0 || !!retida ||
        (capturando && performance.now() - ultimaAtividade < JUNTA_FALA_MS)
      );
    }

    function agendarToque() {
      if (prazoToque !== undefined) return;
      prazoToque = window.setTimeout(() => {
        prazoToque = undefined;
        tocarSeLivre();
      }, 120);
    }

    function tocarSeLivre() {
      const fala = falaAtual;
      if (!fala?.pronta || fala.fontes.length || eco !== undefined || !visivel) return;
      if (falaEmCurso()) {
        agendarToque();
        return;
      }
      const audio = contexto;
      if (!audio || audio.state !== "running") {
        // v3.119.2: sem contexto do mic (Falar-puro) ou com ele suspenso — libera e tenta de novo.
        void garantirAudio().then(() => tocarSeLivre(), () => falharFala(fala, ERRO_AUTOPLAY));
        return;
      }
      if (!fala.buffers.length) {
        encerrarFala(fala, true);
        return;
      }
      if (escutando) pausarMicrofone("pausada");
      setAudioEstado("Falando…");
      try {
        let instante = audio.currentTime;
        for (const buffer of fala.buffers) {
          const fonte = audio.createBufferSource();
          fala.fontes.push(fonte);
          fonte.buffer = buffer;
          fonte.connect(audio.destination);
          fonte.start(instante);
          instante += buffer.duration;
        }
        fala.fontes.at(-1)!.onended = () => encerrarFala(fala, true);
      } catch (erro) {
        falharFala(fala, erro instanceof Error ? erro.message : "Não foi possível reproduzir a resposta.");
      }
    }

    function guardarResposta({ registro, tarefa, texto }: RespostaFalavel) {
      if (tarefa) tarefa.anunciar = false;
      else registro.repetir = texto;
    }

    function liberarFala(fala: Fala, cortar: boolean) {
      falaAtual = undefined;
      fala.pedido.abort();
      for (const fonte of fala.fontes) {
        fonte.onended = null;
        if (cortar) {
          try { fonte.stop(); } catch { /* a fonte pode ter falhado antes de iniciar */ }
        }
        fonte.disconnect();
      }
      setAudioEstado("");
      marcarFalando(false);
    }

    function encerrarFala(fala: Fala, terminou: boolean) {
      if (falaAtual !== fala) return;
      liberarFala(fala, !terminou);
      if (terminou && !fala.resposta.tarefa && fala.resposta.registro.repetir === fala.resposta.texto) {
        fala.resposta.registro.repetir = undefined;
      }
      if (terminou && fala.resposta.tarefa?.guardarNaAba) {
        fala.resposta.tarefa.guardarNaAba = false;
        guardarIds(fala.resposta.registro);
      }
      if (escutando && fala.fontes.length && visivel) {
        if (!palavraSempre.current) abrirJanela();
        aguardarEco();
      } else {
        pausadoPorEnvio = false;
        iniciarMicrofone();
        aplicarPendentes();
      }
      publicarTarefas();
      void prepararProxima();
    }

    function aguardarEco() {
      window.clearTimeout(eco);
      eco = window.setTimeout(() => {
        eco = undefined;
        iniciarMicrofone();
        aplicarPendentes();
        tocarSeLivre();
      }, MARGEM_ECO);
    }

    function falharFala(fala: Fala, mensagem: string) {
      if (falaAtual !== fala) return;
      guardarResposta(fala.resposta);
      setErroFala(mensagem);
      encerrarFala(fala, false);
    }

    /* v3.132: enquanto o áudio da resposta é preparado/tocado a conversa segue "respondendo…"
       na lista — o turno já fechou, a voz não. O status mora no servidor (`conversas.voz_ate`):
       batida de 4 s renova um prazo de 10 s; no fim/parada manda 0 e apaga. */
    let batidaFala: number | undefined;
    function marcarFalando(ativo: boolean) {
      if (idAtual === null) return;
      const id = idAtual;
      const postar = (segundos: number) => {
        void api(`/conversas/${id}/falando?` + qs({ tenant }), {
          method: "POST", body: JSON.stringify({ segundos }),
        }).catch(() => undefined);
      };
      if (ativo) {
        if (batidaFala !== undefined) return;
        postar(10);
        batidaFala = window.setInterval(() => postar(10), 4000);
      } else if (batidaFala !== undefined) {
        window.clearInterval(batidaFala);
        batidaFala = undefined;
        postar(0);
      }
    }

    function falar(resposta: RespostaFalavel) {
      if (!resposta.texto.trim()) return;
      if (resposta.tarefa) resposta.tarefa.anunciar = false;
      filaFalas.push(resposta);
      void prepararProxima();
    }

    function limparFalas() {
      pedidoOuvir++;
      if (falaAtual) guardarResposta(falaAtual.resposta);
      for (const resposta of filaFalas) guardarResposta(resposta);
      filaFalas.length = 0;
      if (falaAtual?.fontes.length && !encerrado) aguardarEco();
      if (falaAtual) liberarFala(falaAtual, true);
      else {
        setAudioEstado("");
        marcarFalando(false);
      }
    }

    function pararFala() {
      if (!falaAtual) return;
      guardarResposta(falaAtual.resposta);
      for (const resposta of filaFalas) guardarResposta(resposta);
      filaFalas.length = 0;
      if (escutando && !falaAtual.fontes.length && !palavraSempre.current) abrirJanela();
      encerrarFala(falaAtual, false);
    }

    function historico(id: number, limite: number, sinal: AbortSignal) {
      return api<HistoricoVoz>(`/conversas/${id}?` + qs({ tenant, limit: limite, fechos: "1" }), { signal: sinal });
    }

    function cancelarConsultaFecho() {
      window.clearTimeout(proximoFecho);
      proximoFecho = undefined;
      pedidoFecho?.abort();
      pedidoFecho = undefined;
      relerConversa = false;
    }

    function agendarFecho(reler = false, atraso = 0) {
      if (!visivel || idAtual === null) return;
      relerConversa ||= reler;
      if (pedidoFecho) return;
      window.clearTimeout(proximoFecho);
      const id = idAtual;
      proximoFecho = window.setTimeout(() => {
        proximoFecho = undefined;
        void consultarFecho(id);
      }, atraso);
    }

    async function consultarFecho(id: number) {
      const pedido = new AbortController();
      pedidoFecho = pedido;
      const prazo = window.setTimeout(() => pedido.abort(), PRAZO_CONSULTA);
      const atual = registro(id);
      const vigente = () => pedidoFecho === pedido && idAtual === id && visivel;
      let atraso = INTERVALO_FECHO;
      let falhaDefinitiva = false;
      try {
        if (relerConversa) {
          relerConversa = false;
          const { fechos } = await historico(id, 1, pedido.signal);
          if (!vigente()) return;
          if (!atual.tarefas.size) atual.cursor = fechos?.depois_de ?? null;
          else if (atual.relerCursor && atual.cursor && atual.cursor === fechos?.depois_de &&
            Array.from(atual.tarefas.values()).some((t) => ehPendente(t) && !fechos.pendentes.includes(t.id))) {
            atual.cursor = null;
            atual.relerCursor = false;
          }
          /* v3.133: tarefa rodando no servidor entra na lista SEM depender de voz — é o que
             mostra o chip "1 tarefa" ao abrir/recarregar a conversa com o subagente rodando.
             (`fechos.pendentes` já vem só com status rodando/na_fila; o fantasma é limpo pelo
             `tarefasQueSumiram` quando o fecho responde sem nada pendente.) */
          const detalhe = new Map((fechos?.pendentes_detalhe ?? []).map((t) => [t.id, t]));
          for (const tarefaId of fechos?.pendentes ?? []) {
            const existente = atual.tarefas.get(tarefaId);
            if (!existente) {
              const d = detalhe.get(tarefaId);
              atual.tarefas.set(tarefaId, {
                /* v3.134: `ate` é o prazo de 1,5 s de consulta (ver o finally do consultarFecho).
                   Com 0 a tarefa restaurada nascia "fora do prazo" e a consulta caía direto no
                   intervalo de 10 s — o cartão ficava até 10 s na tela depois do fim. */
                id: tarefaId, estado: "pendente", ate: Date.now() + LIMITE_FECHO,
                nome: d?.nome?.trim() || undefined, pedido: d?.pergunta?.trim() || undefined,
              });
            } else if (!existente.nome || !existente.pedido) {
              const d = detalhe.get(tarefaId);
              existente.nome = existente.nome || d?.nome?.trim() || undefined;
              existente.pedido = existente.pedido || d?.pergunta?.trim() || undefined;
            }
          }
        }
        if (!temTarefaPendente(atual)) return;
        const fecho = await api<FechoVoz>("/chat/voz/fecho?" + qs({
          conversa_id: id, depois_de: atual.cursor, tenant,
        }), { signal: pedido.signal });
        if (!vigente()) return;
        /* v3.138 — tarefa que nasceu fora deste turno (outra aba, outro aparelho) só chega
           como id em `pendentes`: sem isto o cartão dela não aparecia até recarregar. Pede a
           releitura da conversa, que traz nome e pergunta de cada uma. */
        if ((fecho.pendentes ?? []).some((pendente) => !atual.tarefas.has(pendente))) relerConversa = true;
        if (!fecho.tarefa_id) {
          /* v3.122.1: o servidor não tem nada a entregar. Tarefa local ainda aberta que ele não
             lista como pendente é fantasma (linha limpa no boot, id velho restaurado da aba) —
             sai da lista; senão o chip fica "1 tarefa · Aguardando resultado…" para sempre. */
          if (fecho.estado === "aguardando" && fecho.pendentes) {
            const abertas = Array.from(atual.tarefas.values()).filter(ehPendente).map((t) => t.id);
            for (const sumida of tarefasQueSumiram(abertas, fecho.pendentes)) atual.tarefas.delete(sumida);
            if (abertas.length) guardarIds(atual);
          }
          if (atual.cursor && atual.relerCursor) {
            atual.cursor = null;
            atual.relerCursor = false;
            atraso = 0;
          }
          return;
        }
        const tarefa = atual.tarefas.get(fecho.tarefa_id);
        if (fecho.estado === "aguardando") {
          /* v3.118.0: depois dos fechos, a rota aponta o primeiro pendente por ordem.
             O servidor reserva a menor ordem; as demais ficam na fila da conversa. */
          for (const pendente of atual.tarefas.values()) {
            if (ehPendente(pendente)) pendente.estado = pendente === tarefa ? "rodando" : "na_fila";
          }
          return;
        }
        if (tarefa && ehPendente(tarefa)) {
          let mensagem: HistoricoVoz["mensagens"][number] | undefined;
          try {
            const h = await historico(id, 200, pedido.signal);
            mensagem = h.mensagens.find((m) => m.tarefa_subagente_id === tarefa.id);
          } catch { /* o fecho ainda tem o texto publicado */ }
          if (!vigente()) return;
          const texto = fecho.texto ?? mensagem?.texto ?? "";
          tarefa.estado = estadoFechoVoz(fecho.estado, texto + "\n" + (mensagem?.texto ?? ""), tarefa.cancelamentoAceito);
          const nomes = [
            ...(mensagem?.anexos ?? []).map((a) => (a as { nome?: string } | null)?.nome ?? ""),
            ...(mensagem?.telas ?? []).map((t) => (t as { titulo?: string } | null)?.titulo ?? ""),
          ].filter(Boolean);
          tarefa.resultado = fecho.juntou
            ? texto
            : textoFechoVoz(tarefa.estado, texto, mensagem?.texto ?? texto, nomes);
          tarefa.anunciar = vozAtiva;
          /* v3.122.1: sem o Falar ligado ninguém vai falar este resultado — não guarda o id
             para a próxima carga da aba (era assim que um id terminado renascia "pendente"). */
          if (!vozAtiva && tarefa.guardarNaAba) {
            tarefa.guardarNaAba = false;
            guardarIds(atual);
          }
          chat.current.aoFechar(id);
        }
        /* v3.120.5: no anúncio juntado (o principal decidiu falar vários resultados juntos),
           as demais tarefas do grupo saem junto — marcadas sem anunciar de novo. */
        for (const outro of fecho.ids ?? []) {
          if (outro === fecho.tarefa_id) continue;
          const t = atual.tarefas.get(outro);
          if (t) { t.estado = "terminou"; t.resultado = ""; t.anunciar = false; }
        }
        atual.cursor = fecho.tarefa_id;
        atraso = 0;
      } catch (erro) {
        if (!vigente()) return;
        if (erro instanceof ApiErro && erro.status === 404 && atual.cursor) {
          atual.cursor = null;
          atual.relerCursor = false;
          atraso = 0;
        } else {
          falhaDefinitiva = erro instanceof ApiErro && [401, 403, 404, 422].includes(erro.status);
        }
        if (falhaDefinitiva && temTarefaPendente(atual)) {
          setErroChat(`Falha ao consultar o resultado. ${(erro as ApiErro).message}`);
        }
      } finally {
        window.clearTimeout(prazo);
        /* v3.134: a trava `pedidoFecho` saía presa quando a consulta perdia a vigência no meio
           (a conversa trocava por `definirId` no meio do turno, sem `cancelarConsultaFecho`).
           Com ela presa, todo `agendarFecho` seguinte voltava na primeira linha e a consulta
           morria de vez — o cartão da tarefa ficava na tela para sempre. Agora sempre solta. */
        const aindaVigente = vigente();
        if (pedidoFecho === pedido) pedidoFecho = undefined;
        if (aindaVigente) {
          publicarTarefas();
          anunciarResultado();
          if (relerConversa) agendarFecho(true);
          else if (!falhaDefinitiva && temTarefaPendente(atual)) {
            const emPrazo = Array.from(atual.tarefas.values()).some((t) => ehPendente(t) && Date.now() < t.ate);
            agendarFecho(false, atraso && !emPrazo ? 10_000 : atraso);
          }
        } else if (relerConversa) {
          /* a conversa da vez já pediu releitura — segue nela */
          agendarFecho(true);
        }
      }
    }

    function ehPendente(tarefa: TarefaVoz) {
      return tarefa.estado === "pendente" || tarefa.estado === "na_fila" || tarefa.estado === "rodando";
    }

    function temTarefaPendente(atual: Registro) {
      return Array.from(atual.tarefas.values()).some(ehPendente);
    }

    function anunciarResultado() {
      /* v3.119.0: quem manda falar é o `Falar`, não o microfone.
         v3.120.4: não descarta mais o anúncio por causa da fala em curso — entra na fila
         e `tocarSeLivre()` espera o dono terminar de falar (antes, o retorno antecipado
         aqui fazia o resultado nunca sair se a captura estivesse aberta). */
      if (!vozAtiva || !visivel || idAtual === null || falaAtual) return;
      const atual = registro(idAtual);
      const tarefa = Array.from(atual.tarefas.values()).find((t) => t.anunciar && t.resultado);
      if (!tarefa?.resultado) return;
      /* v3.118.0: após 5 min, ofereça o resultado e aguarde uma pausa antes de falar. */
      if (Date.now() >= tarefa.ate && performance.now() - ultimaAtividade < JUNTA_FALA_MS) return;
      falar({ texto: tarefa.resultado, registro: atual, tarefa });
    }

    async function cancelarTarefa(tarefaId: string) {
      if (idAtual === null) return;
      const id = idAtual;
      const tarefa = registro(id).tarefas.get(tarefaId);
      /* v3.138 — a linha "Na fila" também tem ação: Remover (mesma rota do
         `subagente_remover`). O rodando continua com Cancelar. */
      if (!tarefa || (tarefa.estado !== "rodando" && tarefa.estado !== "na_fila") ||
        tarefa.cancelando || tarefa.cancelamentoAceito) return;
      const removendo = tarefa.estado === "na_fila";
      tarefa.cancelando = true;
      publicarTarefas();
      try {
        const r = await api<{ vivia: boolean }>(
          `/chat/tarefa/${encodeURIComponent(tarefaId)}/${removendo ? "remover" : "cancelar"}?` + qs({ tenant }), {
            method: "POST", body: "{}",
            signal: AbortSignal.timeout(PRAZO_CONSULTA),
          });
        tarefa.cancelamentoAceito = removendo ? true : r.vivia;
        if (!encerrado && idAtual === id && !removendo && !r.vivia) setErroChat("O servidor não encontrou uma execução que pudesse cancelar.");
      } catch (erro) {
        if (!encerrado && idAtual === id) setErroChat(erro instanceof Error ? erro.message : "Não foi possível cancelar a tarefa.");
      } finally {
        tarefa.cancelando = false;
        if (!encerrado && idAtual === id) {
          publicarTarefas();
          agendarFecho();
        }
      }
    }

    function enviarComando(fala: TextoCapturado) {
      if (!escutando || !visivel || fala.sessao !== sessao) return;
      if (falaExpirada(fala, performance.now())) {
        avisarDescarte(1, "Uma fala expirou na fila.");
        return;
      }
      setErroChat("");
      enviouVoz = true;
      pausarPorEnvio();
      chat.current.enviar(fala.texto, fala, (dados, erro) =>
        absorverFinal(dados, erro, fala.texto, true, !encerrado && fala.sessao === sessao));
    }

    /* v3.119.0: com `Falar` ligado, o que foi DIGITADO também entra na fila do fecho e é
       falado ao terminar — o transporte avisa o fim do turno pelo mesmo callback da voz. */
    function registrarFinal(pedido: string) {
      return (dados: Record<string, unknown> | null, erro?: string) => {
        /* v3.133: sem `Falar`, o turno digitado também registra a tarefa delegada — é o que
           alimenta o chip "1 tarefa" e o Cancelar no rodapé. Falar/ouvir segue gateado por
           `vozAtiva` dentro de `absorverFinal`. */
        if (encerrado) return;
        absorverFinal(dados, erro, pedido, false, true);
      };
    }

    function absorverFinal(
      dados: Record<string, unknown> | null, erro: string | undefined,
      pedido: string, viaVoz: boolean, vigente: boolean,
    ) {
      if (typeof dados?.conversa_id !== "number" || typeof dados.resposta !== "string") {
        if (vigente && viaVoz) {
          if (erro === "Uma fala expirou na fila." || erro === "O comando foi cancelado.") avisarDescarte(1, erro);
          else setErroChat(erro || "Não foi possível obter a resposta do chat.");
        }
        if (vigente) retomarAposTurno();
        return;
      }
      const id = dados.conversa_id;
      const atual = registro(id);
      const delegacoes = Array.isArray(dados.ferramentas)
        ? dados.ferramentas.filter((f) => f?.servidor === "agente" && f.nome === "delegar") : [];
      const delegacao = delegacoes.find((f) => f.ok === true);
      /* v3.138 — o turno pode devolver VÁRIAS tarefas (`tarefas`), cada uma com o nome e a
         própria pergunta. O subtítulo do cartão é a pergunta da tarefa, não o texto do chat. */
      type TarefaDelegada = { id: string; nome?: string | null; pergunta?: string | null; situacao?: string };
      const declaradas: TarefaDelegada[] = Array.isArray(dados.tarefas)
        ? (dados.tarefas as TarefaDelegada[]).filter((t) => typeof t?.id === "string") : [];
      const recebidas: TarefaDelegada[] = declaradas.length ? declaradas
        : typeof dados.tarefa_id === "string"
          ? [{ id: dados.tarefa_id, nome: typeof dados.tarefa_nome === "string" ? dados.tarefa_nome : null }]
          : [];
      if (recebidas.length && (!delegacoes.length || delegacao)) {
        const saida = String(delegacao?.saida ?? "");
        const estadoDaSaida = saida.startsWith("Na fila, id ") ? "na_fila" : saida.startsWith("Rodando, id ") ? "rodando" : "pendente";
        for (const recebida of recebidas) {
          const pergunta = typeof recebida.pergunta === "string" ? recebida.pergunta.trim() : "";
          const estado = recebida.situacao === "rodando" ? "rodando"
            : recebida.situacao === "na_fila" ? "na_fila" : estadoDaSaida;
          const tarefa = atual.tarefas.get(recebida.id) ?? {
            id: recebida.id, pedido: pergunta || pedido, estado, ate: Date.now() + LIMITE_FECHO,
          };
          if (pergunta) tarefa.pedido = pergunta;
          const nome = typeof recebida.nome === "string" ? recebida.nome.trim() : "";
          if (nome) tarefa.nome = nome;
          tarefa.guardarNaAba = true;
          atual.tarefas.set(tarefa.id, tarefa);
        }
        guardarIds(atual);
        atual.relerCursor = true;
      }
      const resumo = typeof dados.resumo_voz === "string" ? dados.resumo_voz.trim() : "";
      /* resposta digitada sem resumo não vira monólogo de markdown — fica só na tela */
      const texto = viaVoz ? resumo || dados.resposta : resumo;
      if (!texto) { atual.avisarResposta?.(); if (vigente) retomarAposTurno(); return; }
      const resposta = { texto, registro: atual };
      /* v3.119.2: guarda p/ repetir mesmo digitando — o autofalante da resposta (e a
         retomada depois do clique na tela) tem o que falar. */
      if (vigente && vozAtiva && !atual.repetir) atual.repetir = texto;
      if (vigente && idAtual !== id) definirId(id);
      if (vigente && vozAtiva && visivel) {
        falar(resposta);
      } else {
        if (viaVoz) guardarResposta(resposta);
        if (vigente) retomarAposTurno();
      }
      atual.avisarResposta?.();
    }

    function pausarPorEnvio() {
      if (!escutando || !visivel) return;
      descartarCapturas("Você enviou uma mensagem.", true);
      pausarMicrofone("pausada");
      pausadoPorEnvio = true;
    }

    /* a resposta acabou (ou falhou): volta a escutar, se o `Ouvir` segue ligado */
    function retomarAposTurno() {
      if (!pausadoPorEnvio) return;
      pausadoPorEnvio = false;
      if (!escutando || !visivel || falaAtual) return;
      iniciarMicrofone();
      aplicarPendentes();
      tocarSeLivre();
    }

    function descartarCapturas(motivo: string, silencioso = false) {
      const quantidade = filaStt.length + textoNaFala.length + Number(!!stt) + Number(!!retida)
        + Number(trechos?.inicioEmAndamento() !== undefined)
        + (chaveAtual ? retirarVozDaFila(chaveAtual, sessao) : 0);
      filaStt.length = 0;
      textoNaFala.length = 0;
      if (stt) {
        window.clearTimeout(stt.prazo);
        stt.pedido.abort();
        stt = undefined;
      }
      limparRetida();
      if (!silencioso) avisarDescarte(quantidade, motivo);
      publicarFila();
    }

    function perderEscuta() {
      avisarDescarte(Number(trechos?.inicioEmAndamento() !== undefined), "A captura foi interrompida.");
      limparFalas();
      pausarMicrofone("retomar");
      aplicarPendentes();
      publicarTarefas();
    }

    function mudouAudio() {
      if (!visivel) return;
      if (contexto?.state !== "running" || (escutando && !abertura && !microfone?.pronta())) {
        if (escutando && !abertura) perderEscuta();
        else if (falaAtual) falharFala(falaAtual, "A reprodução do áudio foi interrompida.");
      } else iniciarMicrofone();
    }

    function fecharAudio() {
      microfone?.parar();
      microfone = undefined;
      trechos = undefined;
      if (!contexto) return;
      contexto.removeEventListener("statechange", mudouAudio);
      void contexto.close().catch(() => undefined);
      contexto = undefined;
    }

    function obterContexto() {
      if (!contexto || contexto.state === "closed") {
        fecharAudio();
        contexto = new AudioContext();
        contexto.addEventListener("statechange", mudouAudio);
      }
      return contexto;
    }

    /* v3.119.2: o Falar não depende mais do microfone para ter onde tocar — o contexto de
       áudio é garantido aqui (criado e liberado). O clique no botão é o que destrava o autoplay;
       sem gesto nenhum na página o navegador mesmo recusa, e a mensagem diz o que fazer. */
    const ERRO_AUTOPLAY = "O navegador não deixou tocar a fala. Clique em algum lugar da tela e depois no alto-falante da resposta.";
    async function garantirAudio(): Promise<AudioContext> {
      const audio = obterContexto();
      if (rodando(audio)) return audio;
      // O resume() sem gesto fica pendurado PARA SEMPRE no Chrome — corrida com settler:
      // quem chegar primeiro vence; o prazo fala em 1,5 s e o resolve atrasado é ignorado.
      await new Promise<void>((resolve, reject) => {
        let resolvido = false;
        const ok = () => { if (resolvido) return; resolvido = true; resolve(); };
        const mau = () => { if (resolvido) return; resolvido = true; reject(new Error(ERRO_AUTOPLAY)); };
        window.setTimeout(mau, 1500);
        audio.resume().then(() => (rodando(audio) ? ok() : mau()), mau);
      });
      return audio;
    }

    async function abrirOuRetomarMicrofone() {
      if (!escutando || !visivel || abertura) return;
      setErroMicrofone("");
      setErroStt("");
      setEscuta("abrindo");
      const pedido = new AbortController();
      abertura = pedido;
      try {
        const audio = obterContexto();
        // O clique libera o contexto antes da abertura assíncrona da faixa.
        if (audio.state !== "running") void audio.resume().catch(() => undefined);
        if (!microfone?.pronta()) {
          microfone?.parar();
          microfone = undefined;
          const separador = separarFalas(audio.sampleRate, receberFala);
          const captura = await abrirMicrofone(audio, (amostras, inicio) => {
            if (!capturando || !visivel || audio.state !== "running") return;
            separador.receber(amostras, inicio);
            conferirRetida();
            tocarSeLivre();
          }, pedido.signal, mudouAudio);
          if (abertura !== pedido) {
            captura.parar();
            return;
          }
          microfone = captura;
          trechos = separador;
        }
        if (abertura !== pedido) return;
        abertura = undefined;
        iniciarMicrofone();
      } catch (erro) {
        if (abertura !== pedido) return;
        abertura = undefined;
        pausarMicrofone("retomar");
        setErroMicrofone(erro instanceof DOMException && erro.name === "NotAllowedError"
          ? "Libere o microfone nas permissões do navegador e tente novamente."
          : "Não foi possível iniciar o microfone. Tente novamente ou digite o comando.");
      }
    }

    function retomar() {
      if (!palavraSempre.current) abrirJanela();
      consultaVoz.current();
      void abrirOuRetomarMicrofone();
    }

    async function ouvir(tarefaId?: string) {
      if (!visivel || idAtual === null || falaAtual) return;
      const atual = registro(idAtual);
      const tarefa = tarefaId ? atual.tarefas.get(tarefaId) : undefined;
      const texto = tarefaId ? tarefa?.resultado : atual.repetir;
      if (!texto) return;
      const pedido = ++pedidoOuvir;
      const vigente = () => !encerrado && pedidoOuvir === pedido && visivel;
      try {
        await garantirAudio();
        if (vigente() && !falaAtual) falar({ texto, tarefa, registro: atual });
      } catch (erro) {
        if (vigente()) {
          setErroFala(erro instanceof Error ? erro.message : "Não foi possível reproduzir a resposta.");
        }
      }
    }

    /* v3.120.0: o autofalante da resposta fala AQUELE texto na hora, sem depender do
       "Falar sempre". Se já havia uma fala em curso, a nova substitui a antiga. */
    async function falarTexto(texto: string) {
      if (!visivel || idAtual === null || !texto.trim()) return;
      if (falaAtual) pararFala();
      const atual = registro(idAtual);
      const pedido = ++pedidoOuvir;
      const vigente = () => !encerrado && pedidoOuvir === pedido && visivel;
      try {
        await garantirAudio();
        if (vigente() && !falaAtual) falar({ texto, registro: atual });
      } catch (erro) {
        if (vigente()) {
          setErroFala(erro instanceof Error ? erro.message : "Não foi possível reproduzir a resposta.");
        }
      }
    }

    function pararCaptura(motivo: string) {
      descartarCapturas(motivo);
      sessao = Symbol();
      ordem = 0;
      abertura?.abort();
      abertura = undefined;
      pausarMicrofone(escutando ? "pausada" : "ociosa");
      window.clearTimeout(prazoJanela);
      janelas.length = 0;
      setJanelaAberta(false);
    }

    function desligarOuvir() {
      escutando = false;
      pausadoPorEnvio = false;
      if (!encerrado) gravarFlagVoz(conta, "ouvir", false); // desmontagem não apaga a preferência
      pararCaptura("A escuta foi desligada.");
      /* v3.119.0: desligar o microfone NÃO mata a voz ligada — o fecho segue falando. */
      if (!vozAtiva) {
        limparFalas();
        cancelarConsultaFecho();
        fecharAudio();
      }
      window.clearInterval(filaTimer);
      if (!encerrado) {
        setOuvindo(false);
        setErroMicrofone("");
        setErroStt("");
        setErroFala("");
        publicarTarefas();
      }
    }

    function alternarOuvir() {
      if (escutando) {
        desligarOuvir();
        return;
      }
      escutando = true;
      gravarFlagVoz(conta, "ouvir", true);
      descartes = 0;
      setAvisoFila("");
      setOuvindo(true);
      // v3.116.4: a janela abre no clique, mesmo enquanto o navegador abre a faixa.
      // v3.123: no modo "só pela palavra" não há janela — o clique só liga o microfone.
      if (!palavraSempre.current) abrirJanela();
      filaTimer = window.setInterval(expirarFila, 1000);
      void abrirOuRetomarMicrofone();
      agendarFecho(true);
    }

    /* v3.119.0: `Falar` sozinho não toca no microfone nem na palavra de ativação — é só a
       voz dele annunciando o fecho de toda tarefa que terminar nesta conversa. */
    function alternarFalar() {
      if (vozAtiva) {
        vozAtiva = false;
        gravarFlagVoz(conta, "falar", false);
        setFalando(false);
        if (!escutando) {
          limparFalas();
          cancelarConsultaFecho();
          fecharAudio();
        }
        return;
      }
      vozAtiva = true;
      gravarFlagVoz(conta, "falar", true);
      setFalando(true);
      // v3.119.2: destrava o áudio ainda dentro do gesto do clique (autoplay só libera aí).
      void garantirAudio().catch(() => undefined);
      agendarFecho(true);
      anunciarResultado();
    }

    function selecionar(id: number | null, novoEscopo: string, novaChave: string) {
      const mesmoEscopo = escopoAtual === novoEscopo;
      if (mesmoEscopo && selecionada === id) return;
      const adotouRascunho = mesmoEscopo && selecionada === null && id !== null && id === idAtual;
      escopoAtual = novoEscopo;
      selecionada = id;
      if (!adotouRascunho) {
        if (chaveAtual) {
          pararCaptura("A conversa foi trocada.");
          limparFalas();
          cancelarConsultaFecho();
        }
        definirId(id);
        enviouVoz = false;
        pausadoPorEnvio = false; // a troca de conversa não herda a pausa do turno anterior
        setErroChat("");
        setErroFala("");
        setErroStt("");
      }
      chaveAtual = novaChave;
      publicarTarefas();
      if (escutando && !adotouRascunho) iniciarMicrofone();
      /* v3.133: com ou sem voz, abrir a conversa consulta os fechos — é por aqui que a
         tarefa rodando no servidor entra na lista (chip "1 tarefa") depois de recarregar. */
      if (!adotouRascunho && id !== null) agendarFecho(true);
    }

    /* v3.118.0: ao ocultar, descarte a captura local e preserve apenas o resultado de
       pedidos já enviados. Na volta, valide a faixa e o contexto antes de mostrar Ouvindo. */
    function ocultar() {
      if (!visivel) return;
      visivel = false;
      if (escutando) pararCaptura("O painel ficou oculto.");
      limparFalas();
      cancelarConsultaFecho();
      publicarTarefas();
    }

    function voltar() {
      if (document.visibilityState !== "visible") return;
      const voltou = !visivel;
      visivel = true;
      if (escutando && voltou) {
        if (contexto && contexto.state !== "running" && contexto.state !== "closed") {
          void contexto.resume().catch(() => undefined);
        }
        iniciarMicrofone();
      }
      if (voltou && idAtual !== null && (escutando || enviouVoz)) chat.current.aoFechar(idAtual);
      if (!escutando && !vozAtiva && (idAtual === null || !temTarefaPendente(registro(idAtual)))) return;
      agendarFecho(true);
    }

    function visibilidade() {
      if (document.visibilityState === "visible") voltar();
      else ocultar();
    }

    setOuvindo(false);
    setFalando(false);
    setEscuta("ociosa");
    setAvisoFila("");
    setErroMicrofone("");
    setErroStt("");
    setAudioEstado("");
    controles.current = {
      alternarOuvir, desligarOuvir, alternarFalar, selecionar, pararFala, retomar, ouvir, falarTexto, cancelarTarefa,
      pausarPorEnvio,
      enviarComando: (texto) => {
        const agora = performance.now();
        enviarComando({ texto, sessao, ordem: ++ordem, conversaId: idAtual, inicio: agora, fim: agora, naJanela: true });
      },
      registrarFinal,
    };
    document.addEventListener("visibilitychange", visibilidade);
    window.addEventListener("pagehide", ocultar);
    window.addEventListener("pageshow", voltar);
    window.addEventListener("focus", voltar);
    window.addEventListener("online", voltar);
    return () => {
      encerrado = true;
      controles.current = null;
      desligarOuvir();
      marcarFalando(false);
      definirId(null);
      window.clearTimeout(eco);
      window.clearTimeout(prazoToque);
      prazoToque = undefined;
      cancelarConsultaFecho();
      document.removeEventListener("visibilitychange", visibilidade);
      window.removeEventListener("pagehide", ocultar);
      window.removeEventListener("pageshow", voltar);
      window.removeEventListener("focus", voltar);
      window.removeEventListener("online", voltar);
    };
  }, [conta, tenant]);

  /* v3.119.0: religa os interruptores guardados da conta DEPOIS da consulta /voz/estado —
     sem microfone/transcrição/síntese no servidor, nada liga sozinho. Sem gesto do usuário
     o navegador pode travar o microfone: a escuta volta em "retomar" e o botão resolve. */
  const vozRestaurada = useRef("");
  useEffect(() => {
    if (!conta || vozServidor === null || vozRestaurada.current === conta) return;
    vozRestaurada.current = conta;
    const salvo = lerFlagsVoz(conta);
    if (salvo.falar && vozServidor.tts === true) controles.current?.alternarFalar();
    if (salvo.ouvir && temMicrofone && vozServidor.stt === true) controles.current?.alternarOuvir();
  }, [conta, vozServidor, temMicrofone]);

  useLayoutEffect(() => {
    controles.current?.selecionar(conversaId, escopo, chave);
  }, [conversaId, escopo, chave, conta, tenant]);

  useEffect(() => {
    if ((!ouvindo && !falando) || !navigator.wakeLock) return;
    let trava: WakeLockSentinel | undefined;
    let solicitando = false;
    let encerrado = false;

    async function manterTelaAcesa() {
      if (encerrado || solicitando || trava?.released === false || document.visibilityState !== "visible") return;
      solicitando = true;
      try {
        const nova = await navigator.wakeLock.request("screen");
        if (encerrado || document.visibilityState !== "visible") await nova.release();
        else trava = nova;
      } catch {
        // A escuta no painel visível continua se o navegador não conceder o Wake Lock.
      } finally {
        solicitando = false;
      }
    }

    void manterTelaAcesa();
    document.addEventListener("visibilitychange", manterTelaAcesa);
    return () => {
      encerrado = true;
      document.removeEventListener("visibilitychange", manterTelaAcesa);
      if (trava && !trava.released) void trava.release().catch(() => undefined);
    };
  }, [ouvindo, falando, conta, tenant]);

  const disponivel = temMicrofone && vozServidor?.stt === true;
  const disponivelFalar = vozServidor?.tts === true;
  return {
    ouvindo,
    falando,
    disponivel,
    disponivelFalar,
    alternarOuvir: () => {
      if (ouvindo || disponivel) controles.current?.alternarOuvir();
    },
    alternarFalar: () => {
      if (falando || disponivelFalar) controles.current?.alternarFalar();
    },
    desligarOuvir: () => controles.current?.desligarOuvir(),
    registrarFinal: (pedido: string) => (dados: Record<string, unknown> | null, erro?: string) =>
      controles.current?.registrarFinal(pedido)(dados, erro),
    pararFala: () => controles.current?.pararFala(),
    enviarComando: (comando: string) => controles.current?.enviarComando(comando),
    pausarPorEnvio: () => controles.current?.pausarPorEnvio(),
    retomar: () => controles.current?.retomar(),
    falarTexto: (texto: string) => void controles.current?.falarTexto(texto),
    cancelarTarefa: (tarefaId: string) => void controles.current?.cancelarTarefa(tarefaId),
    consultarVoz: () => consultaVoz.current(),
    audioEstado,
    estadoEscuta: escuta === "abrindo" ? "Abrindo microfone…" :
      escuta === "ouvindo" ? (janelaAberta ? "Ouvindo…" : "Diga 'Nexos'") :
      escuta === "retomar" ? "Escuta pausada · microfone indisponível" : "Escuta pausada",
    podeRetomar: escuta === "retomar" && !erroMicrofone,
    tentarMicrofone: !!erroMicrofone || !!erroStt,
    fila,
    tarefas,
    avisoFila,
    aviso: !temMicrofone ? "Abra o painel por HTTPS para usar o microfone."
      : vozServidor === null ? "Consultando a voz do servidor…"
      : !vozServidor.stt ? "A transcrição do servidor está indisponível." : "",
    semStt: temMicrofone && vozServidor?.stt === false,
    semSintese: vozServidor?.tts === false,
    erros: [erroMicrofone, erroStt, erroChat, erroFala],
  };
}
