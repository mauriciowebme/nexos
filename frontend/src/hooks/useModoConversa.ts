import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, ApiErro, qs } from "../services/api";
import { abrirMicrofone, separarFalas } from "../services/voz";

type EstadoVoz = { stt: boolean; tts: boolean };
type Fala = { pedido: AbortController; fonte?: AudioBufferSourceNode };
type FechoVoz = {
  estado: "aguardando" | "pronto" | "erro";
  tarefa_id: string | null;
  texto: string | null;
};
type FinalDoTurno = (dados: Record<string, unknown> | null, erro?: string) => void;

type Opcoes = {
  conversaId: number | null;
  escopo: string;
  tenant?: string;
  enviar: (comando: string, aoTerminar: FinalDoTurno) => void;
  aoFechar: (conversaId: number) => void;
};

/* O Whisper medido no servidor escreveu "Nexus" onde foi dito "Nexos".
   A ativação aceita nexos, nexus, nexo e necos, com um chamado curto na frente
   ("ei", "oi", "olha", "escuta", "fala") — como o "Okay Nabu" do Home Assistant. */
const ATIVACAO = /^(?:(?:ei|hei|oi|ol[áa]|olha|escuta|fala)[\s\p{P}]+)?n[ée][ckx]s?[ou]s?(?=$|[\s\p{P}])[\s\p{P}]*/iu;
const INTERVALO_FECHO = 1500;
const LIMITE_FECHO = 5 * 60 * 1000;
/* Depois de uma fala aceita (ou de uma resposta dele), a janela segue aberta por
   este tempo: as falas seguintes entram sem repetir "Nexos". Parou de falar e a
   janela fechou = a palavra de ativação volta a ser exigida. Ligar o modo conversa
   também abre a janela: a primeira fala já entra sem chamar (v3.116.4). */
const JANELA_CONVERSA = 45_000;
/* v3.117.2 (dono, 22/12): enquanto ELE fala a resposta o microfone fica calado — o eco da
   própria voz não vira comando (era o que cortava a resposta e o fazia responder a si
   mesmo). Um limiar só; o "Parar fala" segue calando no meio. */
const LIMIAR_VOZ = 0.012;
/* Fala que termina num conector ("qual é a previsão de") fica retida este tempo
   esperando a continuação, em vez de virar dois comandos. */
const JUNTA_ESPERA = 1500;
const CONECTORES_FINAIS = new Set([
  "de", "da", "do", "das", "dos", "em", "no", "na", "nos", "nas", "para", "pra", "pro",
  "que", "qual", "quais", "quando", "onde", "como", "quem", "por", "com", "sem", "ao",
  "aos", "um", "uma", "uns", "umas", "meu", "minha", "meus", "minhas", "seu", "sua",
  "seus", "suas", "e", "ou", "mas", "se",
]);

export function pareceIncompleta(texto: string): boolean {
  const palavras = texto.trim().replace(/\p{P}+$/u, "").trim().split(/\s+/u);
  if (!palavras.length || palavras[0] === "") return false;
  return CONECTORES_FINAIS.has(palavras[palavras.length - 1].toLowerCase());
}

export function useModoConversa({ conversaId, escopo, tenant, enviar, aoFechar }: Opcoes) {
  const temMicrofone = typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof window.AudioWorkletNode === "function";
  const [vozServidor, setVozServidor] = useState<EstadoVoz | null>(null);
  const [ligado, setLigado] = useState(false);
  const [janelaAberta, setJanelaAberta] = useState(false);
  const [transcrevendo, setTranscrevendo] = useState(false);
  const [pensando, setPensando] = useState(false);
  const [falando, setFalando] = useState(false);
  const [aguardando, setAguardando] = useState(false);
  const [erroMicrofone, setErroMicrofone] = useState("");
  const [erroChat, setErroChat] = useState("");
  const [erroFala, setErroFala] = useState("");
  const chat = useRef({ enviar, aoFechar });
  const controles = useRef<{
    alternar: () => void;
    selecionar: (id: number | null, escopo: string) => void;
    pararFala: () => void;
    enviarComando: (comando: string) => void;
  } | null>(null);

  useLayoutEffect(() => {
    chat.current = { enviar, aoFechar };
  }, [enviar, aoFechar]);

  useEffect(() => {
    const consulta = new AbortController();
    setVozServidor(null);
    void api<EstadoVoz>("/voz/estado", { signal: consulta.signal })
      .then((estado) => {
        if (!consulta.signal.aborted) setVozServidor(estado);
      })
      .catch(() => {
        if (!consulta.signal.aborted) setVozServidor({ stt: false, tts: false });
      });
    return () => consulta.abort();
  }, [tenant]);

  useLayoutEffect(() => {
    let escutaAtiva = false;
    let geracao = 0;
    let pendentes = 0;
    let escopoAtual = "";
    let conversaSelecionada: number | null = null;
    let conversaAtual: number | null = null;
    let cursor: string | null = null;
    let contexto: AudioContext | undefined;
    let microfone: Awaited<ReturnType<typeof abrirMicrofone>> | undefined;
    let abertura: AbortController | undefined;
    let trechos: ReturnType<typeof separarFalas> | undefined;
    let capturando = false;
    let pedidoStt: AbortController | undefined;
    let reinicio: number | undefined;
    let falaAtual: Fala | null = null;
    const filaFalas: string[] = [];
    let pedidoFecho: AbortController | undefined;
    let proximaConsulta: number | undefined;
    const tarefas = new Map<string, number>();
    let janelaConversa = 0;
    let prazoJanela: number | undefined;
    let retida: { texto: string; ate: number; prazo: number } | undefined;
    const filaStt: string[] = [];
    /* v3.117.2: texto que volta do STT enquanto ELE fala; espera a fala acabar para virar
       comando (o áudio foi captado antes de a fala começar — não corta a resposta). */
    const textoNaFala: string[] = [];

    function pausarMicrofone() {
      window.clearTimeout(reinicio);
      capturando = false;
      microfone?.ativar(false);
      trechos?.limpar();
    }

    /* v3.116.5: o microfone fica ligado enquanto o modo está ligado — também durante a
       transcrição e a fala dele (barge-in). Só a saída do modo desliga a captura. */
    function iniciarMicrofone() {
      if (!escutaAtiva || !microfone || capturando) return;
      capturando = true;
      microfone.ativar(true);
    }

    function agendarEscuta() {
      window.clearTimeout(reinicio);
      /* v3.117.2: nada de religar o microfone enquanto ele fala (pausarMicrofone em `falar`). */
      if (escutaAtiva && !capturando && !falaAtual && !filaFalas.length) {
        reinicio = window.setTimeout(iniciarMicrofone, 250);
      }
    }

    function abrirJanela() {
      janelaConversa = Date.now() + JANELA_CONVERSA;
      window.clearTimeout(prazoJanela);
      setJanelaAberta(true);
      prazoJanela = window.setTimeout(() => {
        prazoJanela = undefined;
        janelaConversa = 0;
        setJanelaAberta(false);
      }, JANELA_CONVERSA);
    }

    function limparRetida() {
      window.clearTimeout(retida?.prazo);
      retida = undefined;
    }

    function enviarRetida() {
      const texto = retida?.texto;
      limparRetida();
      if (texto && escutaAtiva) enviarComando(texto);
    }

    function aplicarTexto(texto: string) {
      const limpo = texto.trim();
      if (!limpo) return;
      const ativou = ATIVACAO.test(limpo);
      if (!ativou && Date.now() >= janelaConversa) return;
      abrirJanela();
      if (ativou) limparRetida();
      const comando = ativou ? limpo.replace(ATIVACAO, "").trim() : limpo;
      if (!comando) return;

      if (retida && Date.now() >= retida.ate) enviarRetida();
      const combinado = retida ? `${retida.texto} ${comando}` : comando;
      limparRetida();
      if (pareceIncompleta(combinado)) {
        retida = {
          texto: combinado,
          ate: Date.now() + JUNTA_ESPERA,
          prazo: window.setTimeout(enviarRetida, JUNTA_ESPERA),
        };
      } else {
        enviarComando(combinado);
      }
    }

    /* v3.117.2: o que voltou do STT durante a fala dele vira comando agora que a fala acabou. */
    function aplicarPendentes() {
      const pendentes = textoNaFala.splice(0);
      for (const texto of pendentes) aplicarTexto(texto);
    }

    /* O microfone segue ligado durante a transcrição: a fala que terminar nesse meio
       entra na fila e é transcrita em seguida, sem se perder.
       v3.116.5: a fala que termina durante o turno entra na fila; antes era jogada fora.
       v3.117.2: enquanto ELE fala o microfone fica pausado (`falar`) — o eco da própria
       voz não entra; quem volta tarde do STT espera a fala acabar (`aplicarPendentes`). */
    function receberFala(wav: string) {
      if (pedidoStt) {
        if (filaStt.length < 8) filaStt.push(wav);
        return;
      }
      void transcrever(wav);
    }

    async function transcrever(audio_base64: string) {
      const pedido = new AbortController();
      pedidoStt = pedido;
      setTranscrevendo(true);
      try {
        const { texto } = await api<{ texto: string }>("/voz/transcrever", {
          method: "POST",
          body: JSON.stringify({ audio_base64 }),
          signal: pedido.signal,
        });
        if (pedidoStt !== pedido) return;
        setErroMicrofone("");
        /* v3.117.2: transcrição que volta enquanto ELE fala espera a fala acabar — não
           corta a resposta (o áudio foi captado antes de a fala começar). */
        if (falaAtual || filaFalas.length) {
          if (textoNaFala.length < 8) textoNaFala.push(texto);
          return;
        }
        aplicarTexto(texto);
      } catch (erro) {
        if (pedidoStt !== pedido) return;
        setErroMicrofone(erro instanceof Error ? erro.message : "Não foi possível transcrever o áudio.");
      } finally {
        if (pedidoStt === pedido) {
          pedidoStt = undefined;
          const proximo = filaStt.shift();
          /* v3.116.5: a fila não é mais descartada — se agora ele está falando, a
             transcrição seguinte volta quando a fala terminar (`seguirFilaStt`). */
          if (proximo && escutaAtiva) {
            void transcrever(proximo);
          } else {
            setTranscrevendo(false);
            agendarEscuta();
          }
        }
      }
    }

    /* v3.116.5: retoma a fila de áudio já capturado — chamada quando a fala dele termina
       ou é interrompida (antes a fila era simplesmente jogada fora). */
    function seguirFilaStt() {
      if (!escutaAtiva || pedidoStt || falaAtual || filaFalas.length) return;
      const proximo = filaStt.shift();
      if (proximo) void transcrever(proximo);
    }

    async function tocarProxima() {
      if (falaAtual) return;
      const texto = filaFalas.shift();
      if (texto === undefined) {
        setFalando(false);
        if (escutaAtiva) abrirJanela();
        agendarEscuta();
        seguirFilaStt();
        aplicarPendentes();
        return;
      }
      const fala: Fala = { pedido: new AbortController() };
      falaAtual = fala;
      const concluir = () => {
        if (falaAtual !== fala) return;
        fala.fonte?.disconnect();
        falaAtual = null;
        void tocarProxima();
      };
      try {
        const audio = contexto;
        if (!audio || audio.state !== "running") throw new Error("O navegador bloqueou a reprodução da fala.");
        const { audio_base64 } = await api<{ audio_base64: string }>("/voz/falar", {
          method: "POST",
          body: JSON.stringify({ texto }),
          signal: fala.pedido.signal,
        });
        if (falaAtual !== fala) return;
        const bytes = Uint8Array.from(atob(audio_base64), (c) => c.charCodeAt(0));
        const buffer = await audio.decodeAudioData(bytes.buffer);
        if (falaAtual !== fala) return;
        const fonte = audio.createBufferSource();
        fala.fonte = fonte;
        fonte.buffer = buffer;
        fonte.onended = concluir;
        fonte.connect(audio.destination);
        fonte.start();
      } catch (erro) {
        if (falaAtual !== fala) return;
        setErroFala(erro instanceof Error ? erro.message : "Não foi possível reproduzir a resposta.");
        concluir();
      }
    }

    function falar(texto: string) {
      limparRetida();
      const partes = texto.trim().match(/[\s\S]{1,5000}(?=\s|$)|[\s\S]{1,5000}/gu);
      if (!partes) return;
      filaFalas.push(...partes);
      setErroFala("");
      setFalando(true);
      /* v3.117.2: enquanto ele fala, o microfone fica calado — o eco da própria voz não vira
         comando nem corta a resposta. Volta quando a fala termina (`tocarProxima`) ou no
         "Parar fala"; o que foi captado antes da fala segue guardado (filaStt/textoNaFala). */
      pausarMicrofone();
      void tocarProxima();
    }

    function cancelarFalas() {
      filaFalas.length = 0;
      if (!falaAtual) return;
      const { pedido, fonte } = falaAtual;
      falaAtual = null;
      pedido.abort();
      if (fonte) {
        fonte.onended = null;
        fonte.stop();
        fonte.disconnect();
      }
    }

    /* v3.106: corta o que ele está falando (e a fila do TTS) SEM desligar o modo conversa —
       o microfone volta a ouvir e a janela de conversa segue aberta. */
    function pararFala() {
      if (!falaAtual && !filaFalas.length) return;
      cancelarFalas();
      setFalando(false);
      if (escutaAtiva) abrirJanela();
      agendarEscuta();
      seguirFilaStt();
      aplicarPendentes();
    }

    function pararFecho() {
      window.clearTimeout(proximaConsulta);
      proximaConsulta = undefined;
      pedidoFecho?.abort();
      pedidoFecho = undefined;
      for (const prazo of tarefas.values()) window.clearTimeout(prazo);
      tarefas.clear();
    }

    function concluirFecho(tarefaId: string) {
      window.clearTimeout(tarefas.get(tarefaId));
      tarefas.delete(tarefaId);
      if (!tarefas.size) {
        pararFecho();
        setAguardando(false);
      }
    }

    function agendarFecho(id: number) {
      proximaConsulta = window.setTimeout(() => {
        proximaConsulta = undefined;
        void consultarFecho(id);
      }, INTERVALO_FECHO);
    }

    async function consultarFecho(id: number) {
      const pedido = new AbortController();
      pedidoFecho = pedido;
      try {
        const fecho = await api<FechoVoz>("/chat/voz/fecho?" + qs({
          conversa_id: id,
          depois_de: cursor,
          tenant,
        }), { signal: pedido.signal });
        if (pedidoFecho !== pedido || !fecho.tarefa_id) return;
        const tarefaId = fecho.tarefa_id;
        /* v3.113 (T077): tarefa em andamento devolve "aguardando" (a fila pode ser reordenada;
           só avança o cursor quando o fecho saiu de verdade). */
        if (!tarefas.has(tarefaId)) {
          if (fecho.estado !== "aguardando") cursor = tarefaId;
        } else if (fecho.estado !== "aguardando") {
          cursor = tarefaId;
          concluirFecho(tarefaId);
          falar(fecho.texto ?? "O resultado não está disponível.");
          chat.current.aoFechar(id);
        }
      } catch (erro) {
        if (pedidoFecho !== pedido) return;
        if (erro instanceof ApiErro && [401, 403, 404, 422].includes(erro.status)) {
          pararFecho();
          setAguardando(false);
          setErroChat(`Falha ao consultar o resultado. ${erro.message}`);
        }
      } finally {
        if (pedidoFecho === pedido) {
          pedidoFecho = undefined;
          agendarFecho(id);
        }
      }
    }

    function acompanharFecho(id: number, tarefaId: string) {
      if (tarefaId === cursor || tarefas.has(tarefaId)) return;
      tarefas.set(tarefaId, window.setTimeout(() => {
        concluirFecho(tarefaId);
        setErroChat("O tempo de espera pelo resultado terminou.");
      }, LIMITE_FECHO));
      setAguardando(true);
      if (proximaConsulta === undefined && !pedidoFecho) agendarFecho(id);
    }

    function enviarComando(comando: string) {
      const turno = geracao;
      pendentes++;
      setPensando(true);
      setErroChat("");
      chat.current.enviar(comando, (dados, erro) => {
        if (!escutaAtiva || geracao !== turno) return;
        setPensando(--pendentes > 0);
        if (typeof dados?.conversa_id !== "number" || typeof dados.resposta !== "string") {
          setErroChat(erro || "Não foi possível obter a resposta do chat.");
          return;
        }
        conversaAtual = dados.conversa_id;
        /* v3.114: com "resumo na voz" ligado, o servidor manda o resumo curto em `resumo_voz`
           e a voz fala só ele; sem resumo (desligado, curto ou falhou), fala a resposta inteira. */
        const resumo = typeof dados.resumo_voz === "string" ? dados.resumo_voz.trim() : "";
        falar(resumo || dados.resposta);
        if (typeof dados.tarefa_id === "string") {
          // O servidor também devolve o id da tarefa que ocupava a vaga, com delegar.ok=false.
          const delegacoes = Array.isArray(dados.ferramentas)
            ? dados.ferramentas.filter((f) => f?.servidor === "agente" && f.nome === "delegar")
            : [];
          if (!delegacoes.length || delegacoes.some((f) => f.ok === true)) {
            acompanharFecho(conversaAtual, dados.tarefa_id);
          }
        }
      });
    }

    function cancelarAtividade() {
      geracao++;
      pendentes = 0;
      cursor = null;
      janelaConversa = 0;
      window.clearTimeout(prazoJanela);
      prazoJanela = undefined;
      limparRetida();
      filaStt.length = 0;
      textoNaFala.length = 0;
      pausarMicrofone();
      pedidoStt?.abort();
      pedidoStt = undefined;
      pararFecho();
      cancelarFalas();
    }

    function limparEstados() {
      setJanelaAberta(false);
      setTranscrevendo(false);
      setPensando(false);
      setFalando(false);
      setAguardando(false);
    }

    function pararEscuta() {
      escutaAtiva = false;
      cancelarAtividade();
      abertura?.abort();
      abertura = undefined;
      microfone?.parar();
      microfone = undefined;
      trechos = undefined;
      if (contexto) void contexto.close().catch(() => undefined);
      contexto = undefined;
    }

    async function alternar() {
      if (escutaAtiva) {
        pararEscuta();
        limparEstados();
        setLigado(false);
        setErroMicrofone("");
        setErroChat("");
        setErroFala("");
        return;
      }
      escutaAtiva = true;
      setLigado(true);
      setErroMicrofone("");
      const pedido = new AbortController();
      abertura = pedido;
      try {
        // O clique libera o contexto antes das chamadas assíncronas ao servidor.
        const audio = new AudioContext();
        contexto = audio;
        if (audio.state !== "running") void audio.resume().catch(() => undefined);
        const separador = separarFalas(audio.sampleRate, receberFala, LIMIAR_VOZ);
        const captura = await abrirMicrofone(audio, (amostras) => {
          if (capturando) separador.receber(amostras);
        }, pedido.signal);
        if (abertura !== pedido) {
          captura.parar();
          return;
        }
        abertura = undefined;
        microfone = captura;
        trechos = separador;
        iniciarMicrofone();
        /* v3.116.4: ligar o modo já abre a janela de conversa — a primeira fala entra
           sem precisar chamar "Nexos" (dono, 22/12); depois vale o de sempre. */
        abrirJanela();
      } catch (erro) {
        if (abertura !== pedido) return;
        setErroMicrofone(erro instanceof DOMException && erro.name === "NotAllowedError"
          ? "Libere o microfone nas permissões do navegador e ligue o modo conversa por voz novamente."
          : "Não foi possível iniciar o microfone. Tente novamente ou digite o comando.");
        pararEscuta();
        setLigado(false);
      }
    }

    function selecionar(id: number | null, novoEscopo: string) {
      const mesmoEscopo = escopoAtual === novoEscopo;
      if (mesmoEscopo && conversaSelecionada === id) return;
      // A adoção do rascunho pelo Chat mantém a mesma conversa e o fecho em curso.
      const adotouRascunho = mesmoEscopo && conversaSelecionada === null && id !== null && id === conversaAtual;
      escopoAtual = novoEscopo;
      conversaSelecionada = id;
      conversaAtual = id;
      if (adotouRascunho) return;
      cancelarAtividade();
      limparEstados();
      setErroChat("");
      setErroFala("");
      agendarEscuta();
    }

    setLigado(false);
    limparEstados();
    controles.current = { alternar, selecionar, pararFala, enviarComando };
    return () => {
      controles.current = null;
      pararEscuta();
    };
  }, [tenant]);

  useLayoutEffect(() => {
    controles.current?.selecionar(conversaId, escopo);
  }, [conversaId, escopo, tenant]);

  useEffect(() => {
    if (!ligado || !navigator.wakeLock) return;
    let trava: WakeLockSentinel | undefined;
    let solicitando = false;
    let encerrado = false;

    async function manterTelaAcesa() {
      if (encerrado || solicitando || trava?.released === false || document.visibilityState !== "visible") return;
      solicitando = true;
      try {
        const nova = await navigator.wakeLock.request("screen");
        if (encerrado) await nova.release();
        else trava = nova;
      } catch {
        // A escuta continua se o navegador não conceder o Wake Lock.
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
  }, [ligado, tenant]);

  const disponivel = temMicrofone && vozServidor?.stt === true;
  return {
    ligado,
    disponivel,
    alternar: () => {
      if (ligado || disponivel) controles.current?.alternar();
    },
    /* v3.106: botão "Parar fala" da tela — corta o áudio e a fila, sem desligar o modo */
    falando,
    pararFala: () => controles.current?.pararFala(),
    /* v3.108 — o reenvio de voz também fala a resposta e acompanha o fecho. */
    enviarComando: (comando: string) => controles.current?.enviarComando(comando),
    estado: falando ? "Falando…" : transcrevendo ? "Transcrevendo…" : pensando ? "Pensando…" : "Ouvindo…",
    janelaAberta,
    aguardando,
    aviso: !temMicrofone ? "Abra o painel por HTTPS para usar o microfone."
      : vozServidor === null ? "Consultando a voz do servidor…"
      : !vozServidor.stt ? "A transcrição do servidor está indisponível." : "",
    semSintese: vozServidor?.tts === false,
    erros: [erroMicrofone, erroChat, erroFala],
  };
}
