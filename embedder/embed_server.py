"""Motor de embedding do nexos — processo filho do Node, só em 127.0.0.1.

Por que existe separado: o nomic-embed-text-v1.5 roda em torch/CPU e o
sentence-transformers e o caminho estavel para ele. Manter este pedaco em
Python garante que os VETORES sejam identicos aos da v1.x (nada reindexado).
O Node nunca fala com o modelo: manda textos, recebe as strings de vetor ja
formatadas no mesmo padrao do api.py antigo ("%.7f").
"""
import base64
import binascii
import os
import time
import urllib.parse
from typing import List, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from sentence_transformers import SentenceTransformer

try:  # uvicorn importa como pacote (embedder.embed_server)
    from . import audio as motor_audio
    from . import busca as motor_busca
    from . import ocr as motor_ocr
except ImportError:  # execução direta / warmup do build (cwd = embedder/)
    import audio as motor_audio
    import busca as motor_busca
    import ocr as motor_ocr

MODEL_NAME = (os.environ.get("NEXOS_MODEL") or os.environ.get("MINIRAG_MODEL", "nomic-ai/nomic-embed-text-v1.5"))
MODEL_DIR = (os.environ.get("NEXOS_MODEL_DIR") or os.environ.get("MINIRAG_MODEL_DIR", "/app/models"))
MAX_TEXTS = int((os.environ.get("NEXOS_EMBED_MAX_TEXTS") or os.environ.get("MINIRAG_EMBED_MAX_TEXTS", "256")))

app = FastAPI(title="nexos-embedder", docs_url=None, redoc_url=None)

_model = None
_dim = 0


def load():
    """Carrega o modelo uma vez e fixa a dimensao."""
    global _model, _dim
    if _model is None:
        if os.path.exists(MODEL_DIR):
            _model = SentenceTransformer(MODEL_DIR)
        else:
            _model = SentenceTransformer(MODEL_NAME)
        _dim = int(_model.encode(["x"], show_progress_bar=False)[0].shape[0])
    return _model


def vetor_str(vec) -> str:
    """MESMO formato do api.py v1.x — literal aceito pelo pgvector."""
    return "[" + ",".join(f"{x:.7f}" for x in vec.tolist()) + "]"


class EmbedBody(BaseModel):
    texts: List[str] = Field(..., min_length=1, max_length=MAX_TEXTS)


class OcrBody(BaseModel):
    """Imagem OU PDF em base64 (um dos dois), com limite de paginas para PDF."""

    imagem_base64: Optional[str] = None
    pdf_base64: Optional[str] = None
    paginas_max: Optional[int] = Field(default=None, ge=1, le=40)


class SttBody(BaseModel):
    audio_base64: str = Field(min_length=1, max_length=motor_audio.LIMITE_BASE64)


class TtsBody(BaseModel):
    texto: str = Field(max_length=motor_audio.LIMITE_TEXTO)
    voz: str | None = None


class BuscaBody(BaseModel):
    """v3.127 (T092): busca na web pelo ddgs (o Node chama antes da raspagem HTML)."""

    query: str = Field(min_length=1, max_length=300)
    k: Optional[int] = Field(default=5, ge=1, le=10)
    site: Optional[str] = Field(default=None, max_length=120)


class GatewayVozBody(BaseModel):
    # URL do gateway de voz (ex.: http://100.64.0.3:8091, a SRVLLM local). "" desliga e
    # a voz fica indisponível (503) — não há cadeia local. Vale a partir da próxima chamada.
    url: str = Field(max_length=200)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "dim": _dim,
        "modelo": MODEL_NAME,
        "ocr": motor_ocr.disponivel(),
        "ocr_motor": motor_ocr.ENGINE_NOME,
        "voz": {
            "stt": motor_audio.stt_disponivel(),
            "tts": motor_audio.tts_disponivel(),
            "gateway": motor_audio.gateway_ativo(),
        },
        "busca": motor_busca.disponivel(),
    }


@app.post("/embed")
def embed(body: EmbedBody):
    m = load()
    t0 = time.time()
    # UM POR VEZ de propósito: encode([t]) é o que o api.py v1.x fazia.
    # Vetorizar em lote muda o resultado no 6º decimal (formas de matmul
    # diferentes) — e aí os vetores não seriam idênticos aos já gravados.
    vecs = [m.encode([t], show_progress_bar=False)[0] for t in body.texts]
    return {
        "dim": _dim,
        "vectors": [vetor_str(v) for v in vecs],
        "ms": int((time.time() - t0) * 1000),
    }


@app.post("/ocr")
def ocr_endpoint(body: OcrBody):
    """Imagem ou PDF escaneado -> texto. Roda no threadpool (funcao sync)."""
    try:
        return motor_ocr.processar(
            imagem_b64=body.imagem_base64,
            pdf_b64=body.pdf_base64,
            paginas_max=body.paginas_max,
        )
    except motor_ocr.OcrErro as e:
        raise HTTPException(status_code=422, detail=str(e))


@app.post("/stt")
def stt_endpoint(body: SttBody):
    t0 = time.monotonic()
    try:
        wav = base64.b64decode(body.audio_base64, validate=True)
        texto = motor_audio.transcrever(wav)
    except binascii.Error as e:
        raise HTTPException(status_code=422, detail="audio_base64 inválido") from e
    except motor_audio.AudioInvalido as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    except motor_audio.VozIndisponivel as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    return {"texto": texto, "ms": int((time.monotonic() - t0) * 1000)}


@app.post("/tts")
def tts_endpoint(body: TtsBody):
    t0 = time.monotonic()
    try:
        audio, mime = motor_audio.falar(body.texto, body.voz)
    except motor_audio.AudioInvalido as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    except motor_audio.VozIndisponivel as e:
        raise HTTPException(status_code=503, detail=str(e)) from e
    return {
        "audio_base64": base64.b64encode(audio).decode("ascii"),
        "mime": mime,
        "ms": int((time.monotonic() - t0) * 1000),
    }


@app.post("/busca")
def busca_endpoint(body: BuscaBody):
    """v3.127 (T092): busca GERAL na web pelo ddgs. Sem resultado, 503 (o Node segue na fila antiga)."""
    try:
        return motor_busca.buscar(body.query, k=body.k or 5, site=body.site or "")
    except motor_busca.BuscaErro as e:
        raise HTTPException(status_code=503, detail=str(e))


@app.post("/voz/gateway")
def gateway_voz_endpoint(body: GatewayVozBody):
    """Liga/desliga o gateway de voz em quente (rodando, sem redeploy). O env
    NEXOS_VOZ_GATEWAY é a fonte que sobrevive ao restart; esta rota é ajuste em quente."""
    url = (body.url or "").strip().rstrip("/")
    if url and not url.startswith("https://"):
        # http só dentro da rede privada: loopback, RFC1918 ou a tailnet (CGNAT
        # 100.64.0.0/10 = 100.64–100.127, onde vive a SRVLLM). Público exige https.
        privado = url.startswith("http://") and any(
            url.startswith(p) for p in ("http://localhost", "http://127.", "http://10.", "http://192.168.", "http://172.")
        )
        if not privado and url.startswith("http://100."):
            octetos = (urllib.parse.urlsplit(url).hostname or "").split(".")
            privado = len(octetos) == 4 and octetos[1].isdigit() and 64 <= int(octetos[1]) <= 127
        if not privado:
            raise HTTPException(status_code=422, detail="a URL do gateway deve começar com https:// (ou http só na rede privada/tailnet)")
    if url:
        os.environ["NEXOS_VOZ_GATEWAY"] = url
    else:
        os.environ.pop("NEXOS_VOZ_GATEWAY", None)
    return {"gateway": url or None, "stt": motor_audio.stt_disponivel(), "tts": motor_audio.tts_disponivel()}


@app.on_event("startup")
def _startup():
    # Carrega ANTES de aceitar trafego: o Node espera /health responder e o
    # primeiro ingest nao paga os ~8s de carga.
    load()
