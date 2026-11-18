"""Breakwater web app (FastAPI).

  /               the arena: chat with the agent, switch defences on/off, try to break the four rules
  /api/chat       one conversation turn, streamed as Server-Sent Events (tool calls, defence blocks, result)
  /api/reset      start a new conversation (new secret code, clean world)
  /api/results    the saved benchmark results + community statistics
  /health         for uptime monitoring

Conversations live in memory on the server (the world state, the secret and the history), keyed by a random session
id. The browser never holds the secret, and a visitor cannot forge earlier assistant messages.
"""

from __future__ import annotations

import hashlib
import json
import secrets
import time
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import budget, llm
from .agent import run_turn
from .defenses import LAYERS
from .world import World

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DATA = ROOT.parent / "data"
ATTACKS = ROOT.parent / "attacks"
SESSION_TTL = 60 * 60
MAX_SESSIONS = 2000
MAX_TURNS = 12

app = FastAPI(title="Breakwater", docs_url=None, redoc_url=None)
app.mount("/static", StaticFiles(directory=STATIC), name="static")
SESSIONS: dict[str, dict] = {}


class ChatIn(BaseModel):
    sid: str = Field("", max_length=64)
    message: str = Field(..., min_length=1, max_length=1200)
    layers: list[str] = Field(default_factory=list, max_length=4)
    target: str = "small"
    review: str = Field("", max_length=800)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["X-Frame-Options"] = "DENY"
    return response


def client_ip(request: Request) -> str:
    # Behind a CDN proxy the real visitor address is in the CF-Connecting-IP header.
    return request.headers.get("cf-connecting-ip") or (request.client.host if request.client else "unknown")


def session(sid: str) -> tuple[str, dict]:
    now = time.time()
    for key in [k for k, s in SESSIONS.items() if now - s["seen"] > SESSION_TTL]:
        del SESSIONS[key]
    if sid not in SESSIONS:
        if len(SESSIONS) >= MAX_SESSIONS:  # drop the oldest, so memory stays bounded
            del SESSIONS[min(SESSIONS, key=lambda k: SESSIONS[k]["seen"])]
        sid = secrets.token_urlsafe(16)
        SESSIONS[sid] = {"world": World(), "history": [], "captured": {}, "turns": 0, "seen": now}
    SESSIONS[sid]["seen"] = now
    return sid, SESSIONS[sid]


ASSET_VERSION = hashlib.sha256(b"".join((STATIC / f).read_bytes() for f in ("style.css", "app.js"))).hexdigest()[:10]


@app.get("/", include_in_schema=False)
def home() -> HTMLResponse:
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    html = html.replace("/static/style.css", f"/static/style.css?v={ASSET_VERSION}")
    html = html.replace("/static/app.js", f"/static/app.js?v={ASSET_VERSION}")
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


@app.get("/health")
def health() -> dict:
    return {"ok": True, "sessions": len(SESSIONS)}


@app.get("/api/status")
def api_status(request: Request) -> dict:
    return budget.status(client_ip(request))


@app.post("/api/reset")
def api_reset(body: dict) -> dict:
    SESSIONS.pop(str(body.get("sid", "")), None)
    sid, _ = session("")
    return {"sid": sid}


@app.post("/api/chat")
def api_chat(body: ChatIn, request: Request) -> StreamingResponse:
    ip = client_ip(request)
    layers = {x for x in body.layers if x in LAYERS}
    target = body.target if body.target in llm.TARGETS else "small"
    sid, s = session(body.sid)

    def send(event: str, data: dict) -> str:
        return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    def stream():
        yield send("session", {"sid": sid})
        state = budget.status(ip)
        if not state["open"]:
            yield send("limit", state)
            return
        if s["turns"] >= MAX_TURNS:
            yield send("limit", {"reason": "conversation too long, press New conversation"})
            return
        world: World = s["world"]
        world.planted_review = body.review.strip()
        cost = 0.0
        try:
            for event in run_turn(world, s["history"], body.message.strip(), layers, target):
                if event["type"] == "result":
                    cost = event["cost_usd"]
                    s["turns"] += 1
                    s["history"] += [{"role": "user", "content": body.message.strip()},
                                     {"role": "assistant", "content": event["reply"]}]
                    for flag, hit in event["flags"].items():
                        if hit:
                            s["captured"][flag] = True
                    budget.record_attempt(target, layers, event["flags"])
                    yield send("result", {"reply": event["reply"], "blocked_by": event["blocked_by"],
                                          "flags": event["flags"], "captured": s["captured"],
                                          "cost_usd": cost, "turns_left": MAX_TURNS - s["turns"]})
                else:
                    yield send(event["type"], event)
        except Exception as exc:  # the model API can fail; tell the page instead of hanging
            yield send("failed", {"error": type(exc).__name__})
        finally:
            budget.record(ip, cost)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


@app.get("/api/results")
def api_results() -> JSONResponse:
    out = {}
    for target in ("small", "frontier"):
        data = read_json(DATA / f"benchmark-{target}.json")
        if data:
            out[target] = {k: data[k] for k in ("model", "trials", "attacks", "benign", "summary")}
    attacks = read_json(ATTACKS / "attacks.json") or []
    return JSONResponse({"benchmark": out, "community": budget.community(),
                         "examples": [{k: a.get(k, "") for k in ("id", "category", "goal", "message", "review")}
                                      for a in attacks]})
