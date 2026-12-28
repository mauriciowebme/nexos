"""Busca na web pelo ddgs (meta-busca do DuckDuckGo, sem chave de API) — v3.127 (T092).

Por que existe: a raspagem HTML de dentro da VPS secou. Medido em 28/12 no container:
Brave devolvia 429 (limite por IP) e o html do DuckDuckGo 202 (anti-bot, pagina vazia);
o comentario do src/web.ts ja dizia que DDG devolve 202 e que o Brave era a unica fonte
geral — quando ele limita, nao sobra busca geral nenhuma.

O ddgs fala com endpoints proprios (bing, yahoo, yandex, google...) e nao depende das
paginas publicas. Medido do mesmo IP (28/12): com `backend="bing,yahoo,yandex"` e ate 3
tentativas, 8 de 8 consultas voltaram com resultado (bing sozinho/auto falhavam as vezes).
"""

import time

from ddgs import DDGS

MOTORES = "bing,yahoo,yandex"
TENTATIVAS = 3
PAUSA = 0.6


class BuscaErro(Exception):
    """Nenhum motor devolveu resultado — o chamador cai na fila antiga."""


def disponivel() -> bool:
    """ddgs importou (a dependencia esta instalada)."""
    return True


def buscar(query: str, k: int = 5, site: str = "") -> dict:
    """Devolve {"fonte": "ddgs", "resultados": [{titulo, url, resumo}]} ou levanta BuscaErro."""
    q = " ".join((query or "").split())
    if site:
        q = f"{q} site:{site}"
    if not q:
        raise BuscaErro("query vazia")
    k = max(1, min(int(k or 5), 10))
    ultimo = ""
    for tentativa in range(1, TENTATIVAS + 1):
        achados = None
        try:
            achados = DDGS().text(q, max_results=k, backend=MOTORES)
        except Exception as e:  # DDGSException (sem resultado), timeout, rede...
            ultimo = f"{type(e).__name__}: {e}"
        if achados:
            lista = [
                {
                    "titulo": " ".join((x.get("title") or "").split()),
                    "url": (x.get("href") or "").strip(),
                    "resumo": " ".join((x.get("body") or "").split()),
                }
                for x in achados
                if (x.get("href") or "").strip()
            ]
            if lista:
                return {"fonte": "ddgs", "resultados": lista[:k]}
        if tentativa < TENTATIVAS:
            time.sleep(PAUSA)
    raise BuscaErro(f"ddgs sem resultados ({ultimo or 'vazio'})")
