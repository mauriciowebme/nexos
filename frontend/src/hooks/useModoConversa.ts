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
   A ativação aceita nexos, nexus, nexo e necos. */
const ATIVACAO = /^n[ée][ckx]s?[ou]s?(?=$|[\s\p{P}])[\s\p{P}]*/iu;
const INTERVALO_FECHO = 1500;
const LIMITE_FECHO = 5 * 60 * 1000;

export function useModoConversa({ conversaId, escopo, tenant, enviar, aoFechar }: Opcoes) {
  const temMicrofone = typeof navigator.mediaDevices?.getUserMedia === "function"
    && typeof window.AudioWorkletNode === "function";
  const [vozServidor, setVozServidor] = useState<EstadoVoz | null>(null);
  const [ligado, setLigado] = useState(false);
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

    function pausarMicrofone() {
      window.clearTimeout(reinicio);
      capturando = false;
      microfone?.ativar(false);
      trechos?.limpar();
    }

    function iniciarMicrofone() {
      if (!escutaAtiva || !microfone || pedidoStt || falaAtual || filaFalas.length) return;
      capturando = true;
      microfone.ativar(true);
    }

    function agendarEscuta() {
      window.clearTimeout(reinicio);
      if (escutaAtiva && !pedidoStt && !falaAtual && !filaFalas.length) {
        reinicio = window.setTimeout(iniciarMicrofone, 250);
      }
    }

    async function transcrever(audio_base64: string) {
      pausarMicrofone();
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
        if (ATIVACAO.test(texto)) {
          const comando = texto.replace(ATIVACAO, "").trim();
          if (comando) enviarComando(comando);
        }
      } catch (erro) {
        if (pedidoStt !== pedido) return;
        setErroMicrofone(erro instanceof Error ? erro.message : "Não foi possível transcrever o áudio.");
      } finally {
        if (pedidoStt === pedido) {
          pedidoStt = undefined;
          setTranscrevendo(false);
          agendarEscuta();
        }
      }
    }

    async function tocarProxima() {
      if (falaAtual) return;
      const texto = filaFalas.shift();
      if (texto === undefined) {
        setFalando(false);
        agendarEscuta();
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
      const partes = texto.trim().match(/[\s\S]{1,5000}(?=\s|$)|[\s\S]{1,5000}/gu);
      if (!partes) return;
      filaFalas.push(...partes);
      setErroFala("");
      setFalando(true);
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
        if (!tarefas.has(tarefaId)) {
          cursor = tarefaId;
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
        falar(dados.resposta);
        if (typeof dados.tarefa_id === "string") {
          // O servidor também devolve o id da tarefa que ocupava a vaga, com delegar.ok=false.
          const delegacoes = Array.isArray(dados.ferramentas)
            ? dados.ferramentas.filter((f) => f?.servidor === "voz" && f.nome === "delegar")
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
      pausarMicrofone();
      pedidoStt?.abort();
      pedidoStt = undefined;
      pararFecho();
      cancelarFalas();
    }

    function limparEstados() {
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
        const separador = separarFalas(audio.sampleRate, (wav) => void transcrever(wav));
        const captura = await abrirMicrofone(audio, (amostras) => {
          if (capturando && !pedidoStt) separador.receber(amostras);
        }, pedido.signal);
        if (abertura !== pedido) {
          captura.parar();
          return;
        }
        abertura = undefined;
        microfone = captura;
        trechos = separador;
        iniciarMicrofone();
      } catch (erro) {
        if (abertura !== pedido) return;
        setErroMicrofone(erro instanceof DOMException && erro.name === "NotAllowedError"
          ? "Libere o microfone nas permissões do navegador e ligue o modo conversa novamente."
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
    controles.current = { alternar, selecionar };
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
    estado: falando ? "Falando…" : transcrevendo ? "Transcrevendo…" : pensando ? "Pensando…" : "Ouvindo…",
    aguardando,
    aviso: !temMicrofone ? "Abra o painel por HTTPS para usar o microfone."
      : vozServidor === null ? "Consultando a voz do servidor…"
      : !vozServidor.stt ? "A transcrição do servidor está indisponível." : "",
    semSintese: vozServidor?.tts === false,
    erros: [erroMicrofone, erroChat, erroFala],
  };
}
