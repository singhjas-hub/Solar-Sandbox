"""Agent service: talk to the solar system in plain English.

POST /chat {"message": "...", "state": {...}} -> {"reply": "...", "actions": [...], "mode": "bedrock" | "offline"}

With AGENT_MODE=bedrock (opt-in, it is billed per message) and AWS credentials, the message goes to a
Claude model on Amazon Bedrock with "tools" describing what it can do to the simulation; the model's
tool calls are validated and returned as actions. Without Bedrock it falls back to a rule-based parser.
The browser applies the actions to its live session, so the agent only ever sees a summary of the state.
"""
from __future__ import annotations

import json
import os
import time

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route

from . import logger as log
from .chaos import apply_chaos, chaos_endpoint
from .metrics import Metrics
from .rules import parse
from .tools import PRESETS, TOOLS, clean_action

INTERNAL_TOKEN = os.getenv("INTERNAL_TOKEN", "")
MODEL_ID = os.getenv("BEDROCK_MODEL_ID", "anthropic.claude-3-haiku-20240307-v1:0")
REGION = os.getenv("AWS_REGION", os.getenv("AWS_DEFAULT_REGION", "us-east-1"))
metrics = Metrics("agent")

SYSTEM = """You are the AI assistant inside Solar Sandbox, a gravity simulator of the solar system.
The user asks for experiments in plain English; carry them out with the tools, then reply in 1-3 short,
friendly sentences that say what you did and what to watch for (e.g. which orbits will change and why).
You may call several tools. Use the exact body names from the state. If the request is a question,
answer it from the state and physics knowledge without tools. Masses are in Earth masses
(Sun = 333,000, Jupiter = 318), distances in AU. Never invent bodies that aren't in the state unless adding one."""

_bedrock = None


def bedrock_client():
    global _bedrock
    if _bedrock is None:
        import boto3  # only needed when Bedrock is used
        _bedrock = boto3.client("bedrock-runtime", region_name=REGION)
    return _bedrock


def bedrock_enabled() -> bool:
    mode = os.getenv("AGENT_MODE", "offline")  # Bedrock is opt-in: it is billed per message
    if mode == "offline":
        return False
    if mode == "bedrock":
        return True
    return bool(os.getenv("AWS_ACCESS_KEY_ID") or os.getenv("AWS_WEB_IDENTITY_TOKEN_FILE") or os.getenv("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"))


def state_summary(state: dict) -> str:
    bodies = state.get("bodies", [])[:60]
    lines = [f"Day {state.get('day', 0):.0f}, speed {state.get('days_per_second', 30):g} days/s, running={state.get('running', False)}."]
    for b in bodies:
        lines.append(f"- {b['name']} ({b.get('type')}): {b.get('mass_earths', 0):.4g} Earth masses, "
                     f"{b.get('distance_au', 0):.3g} AU from the Sun, orbit {b.get('orbit', '?')}")
    if state.get("belt_count"):
        lines.append(f"(plus {state['belt_count']} small belt asteroids)")
    return "\n".join(lines)


def ask_bedrock(message: str, state: dict, history: list[dict]) -> tuple[str, list[dict]]:
    messages = []
    for h in history[-6:]:
        if h.get("role") in ("user", "assistant") and h.get("text"):
            messages.append({"role": h["role"], "content": [{"text": str(h["text"])[:1000]}]})
    messages.append({"role": "user", "content": [{"text": f"Current simulation state:\n{state_summary(state)}\n\nRequest: {message}"}]})
    # Bedrock wants the conversation to start with the user and alternate roles
    while messages and messages[0]["role"] != "user":
        messages.pop(0)
    response = bedrock_client().converse(
        modelId=MODEL_ID, system=[{"text": SYSTEM}], messages=messages,
        inferenceConfig={"maxTokens": 600, "temperature": 0.3},
        toolConfig={"tools": [{"toolSpec": {"name": t["name"], "description": t["description"],
                                            "inputSchema": {"json": t["input_schema"]}}} for t in TOOLS]})
    content = response["output"]["message"]["content"]
    text = " ".join(c["text"] for c in content if "text" in c).strip()
    actions = [a for c in content if "toolUse" in c
               for a in [clean_action(c["toolUse"]["name"], c["toolUse"].get("input", {}))] if a]
    if not text:
        text = "Done: " + ", ".join(a["action"].replace("_", " ") for a in actions) if actions else "I'm not sure how to do that."
    return text, actions


class Guard(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        start = time.perf_counter()
        if request.url.path not in ("/health", "/metrics"):
            if INTERNAL_TOKEN and request.headers.get("x-internal-token") != INTERNAL_TOKEN:
                return JSONResponse({"error": "forbidden: internal token required"}, status_code=403)
        outage = await apply_chaos(request.url.path)
        rid = request.headers.get("x-request-id")
        try:
            response = outage or await call_next(request)
        except Exception as e:  # noqa: BLE001 - log the crash with its request id, answer 500
            import traceback
            log.error("unhandled error", request_id=rid, path=request.url.path, error=repr(e), trace=traceback.format_exc()[-2000:])
            response = JSONResponse({"error": "internal error", "request_id": rid}, status_code=500)
        route = request.scope.get("route")
        ms = round((time.perf_counter() - start) * 1000, 1)
        quiet = request.url.path in ("/health", "/metrics")
        level = "error" if response.status_code >= 500 else "warn" if response.status_code >= 400 else "debug" if quiet else "info"
        log.log(level, f"{request.method} {getattr(route, 'path', request.url.path)} -> {response.status_code}", request_id=rid,
                method=request.method, path=request.url.path, status=response.status_code, ms=ms, user=request.headers.get("x-user-id"),
                **({"outage": True} if outage else {}))
        metrics.observe(request.method, getattr(route, "path", request.url.path), response.status_code, time.perf_counter() - start)
        return response


async def health(_: Request):
    return JSONResponse({"status": "ok", "service": "agent", "mode": "bedrock" if bedrock_enabled() else "offline", "model": MODEL_ID})


async def chat(request: Request):
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse({"error": "body must be JSON"}, status_code=400)
    message = str(body.get("message", "")).strip()[:500]
    if not message:
        return JSONResponse({"error": "message is required"}, status_code=422)
    state = body.get("state") or {}
    history = body.get("history") or []
    t0 = time.perf_counter()
    note = None
    if bedrock_enabled():
        try:
            reply, actions = await run_in_threadpool(ask_bedrock, message, state, history)
            mode = "bedrock"
        except Exception as e:  # noqa: BLE001 - any Bedrock problem: fall back, but say so
            reply, actions = parse(message, state)
            mode, note = "offline", f"Bedrock unavailable ({type(e).__name__}), used the offline parser"
            log.warn("Bedrock call failed, used offline parser", request_id=request.headers.get("x-request-id"), error=repr(e)[:300])
    else:
        reply, actions = parse(message, state)
        mode = "offline"
    log.info(f"agent: \"{message[:80]}\" -> {', '.join(a['action'] for a in actions) or 'answer'}", request_id=request.headers.get("x-request-id"),
             user=request.headers.get("x-user-id"), mode=mode, actions=len(actions))
    return JSONResponse({"reply": reply, "actions": actions, "mode": mode, "note": note,
                         "ms": round((time.perf_counter() - t0) * 1000, 1)})


async def capabilities(_: Request):
    return JSONResponse({"tools": [{"name": t["name"], "description": t["description"]} for t in TOOLS], "scenarios": PRESETS,
                         "mode": "bedrock" if bedrock_enabled() else "offline", "model": MODEL_ID if bedrock_enabled() else None})


async def prom(_: Request):
    return PlainTextResponse(metrics.render())


app = Starlette(routes=[
    Route("/health", health),
    Route("/metrics", prom),
    Route("/chaos", chaos_endpoint, methods=["GET", "POST"]),
    Route("/chat", chat, methods=["POST"]),
    Route("/capabilities", capabilities),
], middleware=[Middleware(Guard)])

if __name__ == "__main__":  # pragma: no cover
    print(json.dumps(TOOLS, indent=2))
