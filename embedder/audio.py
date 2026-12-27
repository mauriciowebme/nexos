"""Voz do Nexos no mesmo processo Python do embedding e do OCR."""

import asyncio
import importlib.util
import io
import json
import os
import re
import threading
import urllib.parse
import urllib.request
import wave
from pathlib import Path

import numpy as np

TAXA = 16_000
LIMITE_WAV = 2 * 1024 * 1024
LIMITE_BASE64 = 4 * ((LIMITE_WAV + 2) // 3)
LIMITE_TEXTO = 5000

ATIVA = os.environ.get("NEXOS_VOZ_ATIVA", "1") != "0"
STT_MOTOR = os.environ.get("NEXOS_STT_MOTOR", "whisper")
# Online primeiro (endpoint de fala do Chrome: ~0,5 s numa fala de 4 s, contra 5-9 s do
# whisper local na CPU); falhou, veio vazio ou estourou o prazo, cai no whisper local.
# NEXOS_STT_ONLINE=0 desliga o online. O motor "fake" (suíte) nunca toca a rede.
STT_ONLINE = os.environ.get("NEXOS_STT_ONLINE", "1") != "0"
GOOGLE_URL = os.environ.get("NEXOS_STT_GOOGLE_URL", "https://www.google.com/speech-api/v2/recognize")
# Chave pública embutida no Chromium (a mesma do ditado do Chrome) — não é segredo da casa.
GOOGLE_CHAVE = os.environ.get("NEXOS_STT_GOOGLE_KEY", "AIzaSyBOti4mM-6x9WDnZIjIeyEU21OpBXqWBgw")
GOOGLE_PRAZO = float(os.environ.get("NEXOS_STT_GOOGLE_PRAZO", "3"))
STT_MODELO = Path(os.environ.get("NEXOS_STT_DIR", "/app/models-whisper")) / os.environ.get(
    "NEXOS_STT_MODELO", "small"
)
TTS_MOTOR = os.environ.get("NEXOS_TTS_MOTOR", "edge")
TTS_VOZ = os.environ.get("NEXOS_TTS_VOZ", "pt-BR-AntonioNeural")
PIPER_MODELO = Path(os.environ.get("NEXOS_TTS_PIPER_MODELO", "/app/models-piper/pt_BR-cadu-medium.onnx"))

# Voz pelo serviço central (voice-server): ele já decide online -> offline (Google -> Whisper,
# Edge -> Kokoro) num endereço só. Definido, vira o PRIMEIRO caminho; rede fora, prazo estourado
# ou HTTP de erro caem na cadeia antiga desta máquina (Google direto -> whisper / edge -> piper).
# Vazio = comportamento antigo, idêntico. O motor "fake" (suíte) nunca toca a rede.
def _gateway_base() -> str:
    return (os.environ.get("NEXOS_VOZ_GATEWAY", "") or "").rstrip("/")


GATEWAY_PRAZO_STT = float(os.environ.get("NEXOS_VOZ_GATEWAY_PRAZO_STT", "50"))
GATEWAY_PRAZO_TTS = float(os.environ.get("NEXOS_VOZ_GATEWAY_PRAZO_TTS", "20"))

_whisper = None
_piper = None
_trava_whisper = threading.Lock()
_trava_piper = threading.Lock()
_emojis = re.compile(r"[\U0001F000-\U0001FAFF\u2600-\u27BF\u200D\uFE0F\u20E3]")


class AudioInvalido(ValueError):
    """Entrada que vira 422 na API."""


class VozIndisponivel(RuntimeError):
    """Motor desligado ou com falha que vira 503 na API."""


def _tem_edge() -> bool:
    return importlib.util.find_spec("edge_tts") is not None


def _tem_piper() -> bool:
    return (
        importlib.util.find_spec("piper") is not None
        and PIPER_MODELO.is_file()
        and Path(f"{PIPER_MODELO}.json").is_file()
    )


def gateway_ativo() -> bool:
    return bool(_gateway_base())


def stt_disponivel() -> bool:
    # O health só confere a instalação. O primeiro áudio falado carrega o modelo.
    # Com gateway central definido, a disponibilidade vem dele — os arquivos locais
    # são só a reserva e nunca precisam ter sido baixados nesta máquina.
    return ATIVA and (
        STT_MOTOR == "fake"
        or (
            STT_MOTOR == "whisper"
            and (
                gateway_ativo()
                or (
                    importlib.util.find_spec("faster_whisper") is not None
                    and all((STT_MODELO / nome).is_file() for nome in ("model.bin", "config.json", "tokenizer.json"))
                )
            )
        )
    )


def tts_disponivel() -> bool:
    return ATIVA and (
        TTS_MOTOR == "fake"
        or (TTS_MOTOR == "edge" and (gateway_ativo() or _tem_edge() or _tem_piper()))
    )


def _amostras(wav: bytes) -> np.ndarray:
    if len(wav) > LIMITE_WAV:
        raise AudioInvalido("áudio excede 2 MiB")
    try:
        with wave.open(io.BytesIO(wav), "rb") as arquivo:
            if (arquivo.getframerate(), arquivo.getnchannels(), arquivo.getsampwidth()) != (TAXA, 1, 2):
                raise AudioInvalido("envie um WAV PCM de 16 kHz, mono, 16 bits")
            quadros = arquivo.getnframes()
            pcm = arquivo.readframes(quadros)
            if len(pcm) != 2 * quadros:
                raise AudioInvalido("WAV truncado")
            if quadros < TAXA * 3 // 10:
                raise AudioInvalido("o áudio precisa ter pelo menos 0,3 s")
    except (wave.Error, EOFError) as e:
        raise AudioInvalido("WAV inválido: envie PCM de 16 kHz, mono, 16 bits") from e
    # O Whisper aceita float32 direto, sem abrir arquivo pelo FFmpeg/PyAV.
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0


def _modelo_whisper():
    global _whisper
    if _whisper is None:
        with _trava_whisper:
            if _whisper is None:
                from faster_whisper import WhisperModel

                _whisper = WhisperModel(str(STT_MODELO.resolve()), device="cpu", compute_type="int8", local_files_only=True)
    return _whisper


def _flac(amostras: np.ndarray) -> bytes:
    """FLAC 16 kHz mono, o formato que o endpoint de fala aceita.

    A imagem não tem ffmpeg; o PyAV que já vem com o faster-whisper codifica o FLAC.
    """
    import av

    saida = io.BytesIO()
    with av.open(saida, mode="w", format="flac") as cont:
        trilha = cont.add_stream("flac", rate=TAXA)
        trilha.layout = "mono"
        pcm = (np.clip(amostras, -1.0, 1.0) * 32767).astype("<i2")
        quadro = av.AudioFrame.from_ndarray(pcm.reshape(1, -1), format="s16", layout="mono")
        quadro.rate = TAXA
        for pacote in trilha.encode(quadro):
            cont.mux(pacote)
    return saida.getvalue()


def _multipart(nome: str, dados: bytes, campos: dict) -> tuple[bytes, str]:
    """Corpo multipart/form-data no formato OpenAI que o gateway central de voz aceita."""
    fronteira = f"----nexos{os.getpid()}"
    partes = [
        f"--{fronteira}\r\nContent-Disposition: form-data; name=\"{chave}\"\r\n\r\n{valor}\r\n".encode()
        for chave, valor in campos.items()
    ]
    partes.append(
        (
            f"--{fronteira}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{nome}\"\r\n"
            "Content-Type: audio/wav\r\n\r\n"
        ).encode()
        + dados
        + b"\r\n"
    )
    partes.append(f"--{fronteira}--\r\n".encode())
    return b"".join(partes), f"multipart/form-data; boundary={fronteira}"


def _transcrever_gateway(wav: bytes) -> str:
    """Ouve no serviço central de voz (ele decide online -> offline). Erro sobe p/ reserva."""
    corpo, tipo = _multipart("audio.wav", wav, {"language": "pt", "prompt": "Nexos."})
    pedido = urllib.request.Request(
        f"{_gateway_base()}/v1/audio/transcriptions",
        data=corpo,
        headers={"Content-Type": tipo},
        method="POST",
    )
    with urllib.request.urlopen(pedido, timeout=GATEWAY_PRAZO_STT) as resposta:
        dados = json.loads(resposta.read().decode("utf-8", "replace") or "{}")
    return str(dados.get("text") or "").strip()


def _falar_gateway(texto: str, voz: str | None) -> bytes:
    """Fala pelo serviço central: MP3 da Microsoft, com Kokoro de reserva lá dentro."""
    corpo = json.dumps({"input": texto, "voice": voz or TTS_VOZ, "response_format": "mp3"}).encode()
    pedido = urllib.request.Request(
        f"{_gateway_base()}/v1/audio/speech",
        data=corpo,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(pedido, timeout=GATEWAY_PRAZO_TTS) as resposta:
        audio = resposta.read()
    if not audio:
        raise RuntimeError("o serviço central devolveu áudio vazio")
    return audio


def _transcrever_google(amostras: np.ndarray) -> str:
    """Endpoint de fala do Chrome (online, sem chave própria). Vazio = nada reconhecido."""
    flac = _flac(amostras)
    consulta = urllib.parse.urlencode(
        {"output": "json", "lang": "pt-BR", "key": GOOGLE_CHAVE, "client": "chromium"}
    )
    pedido = urllib.request.Request(
        f"{GOOGLE_URL}?{consulta}",
        data=flac,
        headers={"Content-Type": "audio/x-flac; rate=16000"},
        method="POST",
    )
    with urllib.request.urlopen(pedido, timeout=GOOGLE_PRAZO) as resposta:
        corpo = resposta.read().decode("utf-8", "replace")
    # A resposta é NDJSON: uma linha por bloco; os blocos sem fala vêm como {"result":[]}.
    partes = []
    for linha in corpo.splitlines():
        linha = linha.strip()
        if not linha:
            continue
        try:
            bloco = json.loads(linha)
        except json.JSONDecodeError:
            continue
        for resultado in bloco.get("result") or []:
            alternativas = resultado.get("alternative") or []
            if alternativas and alternativas[0].get("transcript"):
                partes.append(alternativas[0]["transcript"].strip())
    return " ".join(p for p in partes if p).strip()


def transcrever(wav: bytes) -> str:
    if not stt_disponivel():
        raise VozIndisponivel("voz do servidor desligada" if not ATIVA else "transcrição indisponível no servidor")
    audio = _amostras(wav)
    # Gateway central primeiro: ele já tenta Google e cai no Whisper de lá. Vazio vindo dele é
    # silêncio reconhecido (os dois motores da casa nada ouviram) — devolve vazio, sem repetir.
    if _gateway_base():
        try:
            return _transcrever_gateway(wav)
        except Exception:
            pass  # gateway fora do ar / prazo: a reserva é a cadeia desta máquina
    if STT_MOTOR == "fake":
        # Só para a suíte. O WAV passa pela mesma validação antes da resposta fixa.
        return os.environ.get("NEXOS_STT_FAKE_TEXTO", "Nexos, oi teste.")
    if not audio.any():
        return ""
    # Online primeiro; qualquer falha (rede, HTTP, prazo, vazio) cai na reserva local.
    if STT_ONLINE:
        try:
            texto = _transcrever_google(audio)
            if texto:
                return texto
        except Exception:
            pass
    try:
        # `initial_prompt` só com a palavra de ativação: medido no small, ele grafa "Nexos"
        # (sem a dica o reconhecimento devolvia "Nexus").
        segmentos, _ = _modelo_whisper().transcribe(
            audio, language="pt", beam_size=1, vad_filter=True, initial_prompt="Nexos."
        )
        return " ".join(s.text.strip() for s in segmentos if s.text.strip())
    except Exception as e:
        raise VozIndisponivel(f"Whisper falhou ({e!r})") from e


def _limpar_texto(texto: str) -> str:
    # Preserva o rótulo dos links e a pontuação dos valores em reais.
    texto = re.sub(r"!?\[([^\]]+)\]\([^\n)]*\)", r"\1", texto)
    texto = re.sub(r"(?m)^[ \t]*(?:#{1,6}[ \t]+|>+[ \t]*|[-+*][ \t]+)", "", texto)
    texto = re.sub(r"(?m)^[ \t]*```[^\n]*", "", texto)
    texto = re.sub(r"[*_`~|]", "", texto)
    return " ".join(_emojis.sub(" ", texto).split())


async def _fala_edge(texto: str, voz: str) -> bytes:
    from edge_tts import Communicate

    audio = bytearray()
    # O prazo cobre a conexão e o fluxo inteiro, inclusive se a rede parar no meio.
    async with asyncio.timeout(25):
        async for parte in Communicate(texto, voz).stream():
            if parte["type"] == "audio":
                audio.extend(parte["data"])
    if not audio:
        raise RuntimeError("áudio vazio")
    return bytes(audio)


def _fala_piper(texto: str) -> bytes:
    global _piper
    if not _tem_piper():
        raise RuntimeError("pacote ou modelo local ausente")
    saida = io.BytesIO()
    # A voz carrega sob demanda. A trava também protege o fonetizador compartilhado.
    with _trava_piper:
        if _piper is None:
            from piper import PiperVoice

            _piper = PiperVoice.load(str(PIPER_MODELO))
        with wave.open(saida, "wb") as arquivo:
            _piper.synthesize_wav(texto, arquivo)
    return saida.getvalue()


def _fala_fake() -> bytes:
    # Só para a suíte: uma senoide curta em WAV PCM mono de 16 kHz.
    tempo = np.arange(TAXA // 5) / TAXA
    pcm = (3000 * np.sin(2 * np.pi * 440 * tempo)).astype("<i2")
    saida = io.BytesIO()
    with wave.open(saida, "wb") as arquivo:
        arquivo.setparams((1, 2, TAXA, 0, "NONE", "not compressed"))
        arquivo.writeframes(pcm.tobytes())
    return saida.getvalue()


def falar(texto: str, voz: str | None) -> tuple[bytes, str]:
    if not ATIVA or TTS_MOTOR not in ("edge", "fake"):
        raise VozIndisponivel("voz do servidor desligada" if not ATIVA else "síntese indisponível no servidor")
    if len(texto) > LIMITE_TEXTO:
        raise AudioInvalido("o texto pode ter até 5000 caracteres")
    texto = _limpar_texto(texto)
    if not texto:
        raise AudioInvalido("envie um texto para falar")
    if TTS_MOTOR == "fake" and not _gateway_base():
        return _fala_fake(), "audio/wav"

    # Gateway central primeiro: ele tenta a Microsoft e cai no Kokoro de lá. Falhou (fora do ar,
    # prazo), a reserva é a cadeia local desta máquina (com o fake da suíte no fim da fila).
    if _gateway_base():
        try:
            return _falar_gateway(texto, voz), "audio/mpeg"
        except Exception:
            pass
    if TTS_MOTOR == "fake":
        return _fala_fake(), "audio/wav"

    try:
        # A rota sync roda no threadpool do FastAPI; o loop do Edge fica nesta chamada.
        return asyncio.run(_fala_edge(texto, voz or TTS_VOZ)), "audio/mpeg"
    except Exception as edge:
        try:
            return _fala_piper(texto), "audio/wav"
        except Exception as piper:
            motivo_edge = "tempo limite de 25 s" if isinstance(edge, TimeoutError) else repr(edge)
            raise VozIndisponivel(f"Edge TTS falhou ({motivo_edge}); Piper falhou ({piper!r})") from piper
