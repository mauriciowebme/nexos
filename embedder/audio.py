"""Voz do Nexos: cliente puro de um gateway externo (formato OpenAI).

O Nexos NÃO executa STT/TTS local — ouvir e falar são delegados ao provider
configurado em NEXOS_VOZ_GATEWAY (ex.: a SRVLLM local, whisper-large-v3-turbo +
Piper voz cadu). Falhou (fora do ar, prazo, HTTP de erro, áudio vazio) =
VozIndisponivel (503), SEM reserva local: se falhou, falhou.

O motor "fake" (NEXOS_STT_MOTOR / NEXOS_TTS_MOTOR = fake) é só o stub da suíte
de testes: sem gateway, devolve texto fixo / senoide e nunca toca a rede. Com
gateway definido, o gateway é o único provider (o fake não serve de reserva).
"""

import io
import json
import os
import re
import urllib.request
import wave

import numpy as np

TAXA = 16_000
LIMITE_WAV = 2 * 1024 * 1024
LIMITE_BASE64 = 4 * ((LIMITE_WAV + 2) // 3)
LIMITE_TEXTO = 5000

ATIVA = os.environ.get("NEXOS_VOZ_ATIVA", "1") != "0"
# "fake" = stub da suíte (sem rede). Qualquer outro valor = gateway externo.
STT_FAKE = os.environ.get("NEXOS_STT_MOTOR", "") == "fake"
TTS_FAKE = os.environ.get("NEXOS_TTS_MOTOR", "") == "fake"
TTS_VOZ = os.environ.get("NEXOS_TTS_VOZ", "cadu")

GATEWAY_PRAZO_STT = float(os.environ.get("NEXOS_VOZ_GATEWAY_PRAZO_STT", "50"))
GATEWAY_PRAZO_TTS = float(os.environ.get("NEXOS_VOZ_GATEWAY_PRAZO_TTS", "20"))

_emojis = re.compile(r"[\U0001F000-\U0001FAFF\u2600-\u27BF\u200D\uFE0F\u20E3]")


class AudioInvalido(ValueError):
    """Entrada que vira 422 na API."""


class VozIndisponivel(RuntimeError):
    """Gateway ausente ou com falha que vira 503 na API."""


def _gateway_base() -> str:
    return (os.environ.get("NEXOS_VOZ_GATEWAY", "") or "").rstrip("/")


def gateway_ativo() -> bool:
    return bool(_gateway_base())


def stt_disponivel() -> bool:
    # Sem gateway e sem o fake da suíte, não há provider: a voz fica indisponível.
    return ATIVA and (STT_FAKE or gateway_ativo())


def tts_disponivel() -> bool:
    return ATIVA and (TTS_FAKE or gateway_ativo())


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
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0


def _multipart(nome: str, dados: bytes, campos: dict) -> tuple[bytes, str]:
    """Corpo multipart/form-data no formato OpenAI que o gateway de voz aceita."""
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
    """Ouve no gateway externo (OpenAI /v1/audio/transcriptions). Erro sobe como 503."""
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
    """Fala no gateway externo (OpenAI /v1/audio/speech). O provider decide o motor."""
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
        raise RuntimeError("o gateway de voz devolveu áudio vazio")
    return audio


def transcrever(wav: bytes) -> str:
    if not stt_disponivel():
        raise VozIndisponivel(
            "voz do servidor desligada" if not ATIVA
            else "transcrição indisponível: nenhum gateway de voz configurado (NEXOS_VOZ_GATEWAY)"
        )
    _amostras(wav)  # validação do WAV: inválido vira 422 antes de sair para a rede
    if gateway_ativo():
        try:
            return _transcrever_gateway(wav)
        except Exception as e:
            # Sem reserva local: o gateway é o único provider. Falhou, falhou.
            raise VozIndisponivel(f"gateway de voz falhou na transcrição ({e!r})") from e
    # Sem gateway: só o stub da suíte (texto fixo, sem rede).
    return os.environ.get("NEXOS_STT_FAKE_TEXTO", "Nexos, oi teste.")


def _limpar_texto(texto: str) -> str:
    # Preserva o rótulo dos links e a pontuação dos valores em reais.
    texto = re.sub(r"!?\[([^\]]+)\]\([^\n)]*\)", r"\1", texto)
    texto = re.sub(r"(?m)^[ \t]*(?:#{1,6}[ \t]+|>+[ \t]*|[-+*][ \t]+)", "", texto)
    texto = re.sub(r"(?m)^[ \t]*```[^\n]*", "", texto)
    texto = re.sub(r"[*_`~|]", "", texto)
    return " ".join(_emojis.sub(" ", texto).split())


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
    if not tts_disponivel():
        raise VozIndisponivel(
            "voz do servidor desligada" if not ATIVA
            else "síntese indisponível: nenhum gateway de voz configurado (NEXOS_VOZ_GATEWAY)"
        )
    if len(texto) > LIMITE_TEXTO:
        raise AudioInvalido("o texto pode ter até 5000 caracteres")
    texto = _limpar_texto(texto)
    if not texto:
        raise AudioInvalido("envie um texto para falar")
    if gateway_ativo():
        try:
            return _falar_gateway(texto, voz), "audio/mpeg"
        except Exception as e:
            # Sem reserva local: o gateway é o único provider. Falhou, falhou.
            raise VozIndisponivel(f"gateway de voz falhou na síntese ({e!r})") from e
    # Sem gateway: só o stub da suíte (senoide em WAV, sem rede).
    return _fala_fake(), "audio/wav"
