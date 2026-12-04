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
