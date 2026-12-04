"""Environment + LLM adapter. Every LLM call has a deterministic fallback; the mode is always reported."""
import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

MODEL = os.getenv("OPENAI_MODEL", "gpt-4o-mini")
LAST_ERROR = {"msg": None}
_client = None


def llm_available() -> bool:
    return bool(os.getenv("OPENAI_API_KEY")) and os.getenv("DUSTED_OFFLINE") != "1"


def chat(system: str, user: str, json_mode: bool = False, max_tokens: int = 400):
    """Return model text, or None if no key / call failed (caller must fall back and label it)."""
    global _client
    if not llm_available():
        return None
    try:
        from openai import OpenAI

        if _client is None:
            _client = OpenAI(timeout=25)
        kw = dict(
            model=MODEL,
            messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
            max_completion_tokens=max_tokens,
        )
        if json_mode:
            kw["response_format"] = {"type": "json_object"}
        try:
            r = _client.chat.completions.create(temperature=0, **kw)
        except Exception as e:  # some models reject temperature
            if "temperature" not in str(e):
                raise
            r = _client.chat.completions.create(**kw)
        LAST_ERROR["msg"] = None
        return r.choices[0].message.content
    except Exception as e:  # noqa: BLE001
        LAST_ERROR["msg"] = str(e)[:240]
        return None


EMBED_MODEL = os.getenv("OPENAI_EMBED_MODEL", "text-embedding-3-small")
_EMB_CACHE = {}
_JUDGE_CACHE = {}


def embed(texts):
    """Embeddings for texts (cached by text). Returns list of vectors, or None if unavailable."""
    global _client
    if not llm_available():
        return None
    missing = [t for t in dict.fromkeys(texts) if t not in _EMB_CACHE]
    if missing:
        try:
            from openai import OpenAI

            if _client is None:
                _client = OpenAI(timeout=25)
            for i in range(0, len(missing), 96):
                r = _client.embeddings.create(model=EMBED_MODEL, input=missing[i:i + 96])
                for t, d in zip(missing[i:i + 96], r.data):
                    _EMB_CACHE[t] = d.embedding
        except Exception as e:  # noqa: BLE001
            LAST_ERROR["msg"] = "embeddings: " + str(e)[:200]
            return None
    return [_EMB_CACHE[t] for t in texts]


def cosine(a, b):
    import math

    dot = sum(x * y for x, y in zip(a, b))
    return dot / (math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b)) or 1)


def judge_yes(system, user):
    """Cached yes/no LLM judgment. Returns True/False, or None if unavailable."""
    key = (system, user)
    if key in _JUDGE_CACHE:
        return _JUDGE_CACHE[key]
    out = chat(system, user, max_tokens=5)
    if out is None:
        return None
    v = out.strip().lower().startswith("yes")
    _JUDGE_CACHE[key] = v
    return v
