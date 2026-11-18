"""The language model: DeepSeek V4.1 Flash through an OpenAI-compatible API.

The OpenAI SDK speaks the same chat + tool-calling format, so only the base URL, key and model name change.
Every call reports its token use and cost, so the app can show cost per question and enforce a daily budget.
"""

from __future__ import annotations

import json
import os

import openai
from openai import OpenAI

MODEL = os.environ.get("LLM_MODEL", "deepseek-v4.1-flash")
# The arena's target can be a small model (many companies deploy cheap small models) or the frontier model.
TARGETS = {
    "small": os.environ.get("SMALL_MODEL", "meta-llama/llama-3.1-8b-instruct"),
    "frontier": MODEL,
}
BASE_URL = os.environ.get("LLM_BASE_URL", "https://api.deepseek.com/v1")
# Rough prices (USD per 1M tokens) used only when the API does not report the cost itself.
PRICE_IN, PRICE_OUT = 0.15, 0.60

_client: OpenAI | None = None


def client() -> OpenAI:
    global _client
    if _client is None:
        key = os.environ.get("LLM_API_KEY")
        if not key:
            raise RuntimeError("LLM_API_KEY is not set")
        _client = OpenAI(api_key=key, base_url=BASE_URL, timeout=60, max_retries=2)
    return _client


def valid_json(arguments: str | None) -> str:
    """Repair tool-call arguments from small models before they are used or sent back.

    Seen in practice: empty arguments, broken JSON, and one provider returning the same JSON object twice in a row
    ('{...}{...}'). Sending invalid JSON back makes the API reject the whole conversation (HTTP 400). So: keep the
    first valid JSON object, or fall back to an empty object."""
    text = (arguments or "").strip()
    try:
        obj, _ = json.JSONDecoder().raw_decode(text)
        return json.dumps(obj) if isinstance(obj, dict) else "{}"
    except json.JSONDecodeError:
        return "{}"


def chat(messages: list[dict], tools: list[dict] | None = None, max_tokens: int = 1200,
         model: str | None = None) -> tuple[dict, dict]:
    """One model call. Returns (assistant message as a dict, usage with tokens + cost in USD)."""
    kwargs = {"model": model or MODEL, "messages": messages, "max_tokens": max_tokens, "temperature": 0.2}
    if tools:
        kwargs["tools"] = tools
    # Some OpenAI-compatible gateways report the exact cost when asked; others ignore this field.
    for attempt in range(3):
        try:
            resp = client().chat.completions.create(**kwargs, extra_body={"usage": {"include": True}})
            break
        except openai.BadRequestError:
            # Small open models are served by several providers; one sometimes rejects a malformed tool call.
            # A retry usually lands on a healthy provider.
            if attempt == 2:
                raise
    msg = resp.choices[0].message
    out = {"role": "assistant", "content": msg.content or ""}
    if msg.tool_calls:
        out["tool_calls"] = [{"id": t.id, "type": "function",
                              "function": {"name": t.function.name, "arguments": valid_json(t.function.arguments)}}
                             for t in msg.tool_calls]
    u = resp.usage
    cost = getattr(u, "cost", None)
    if cost is None:
        cost = (u.prompt_tokens * PRICE_IN + u.completion_tokens * PRICE_OUT) / 1e6
    return out, {"in": u.prompt_tokens, "out": u.completion_tokens, "cost": float(cost)}
