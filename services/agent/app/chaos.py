"""Fault injection for the "what happens when a service goes down?" demo.

POST /chaos {"mode": "down" | "slow" | "normal", "latency_ms": 800} (internal token required).
  down:   every request (including /health) answers 503, as if the service had crashed
  slow:   every request is delayed by latency_ms
  normal: back to healthy
"""
from __future__ import annotations

import asyncio
import os
import time

from starlette.requests import Request
from starlette.responses import JSONResponse

STATE = {"mode": "normal", "latency_ms": 0, "since": time.time()}
SERVICE = os.getenv("SERVICE_NAME", "service")


async def chaos_endpoint(request: Request):
    if request.method == "POST":
        try:
            body = await request.json()
        except ValueError:
            body = {}
        mode = body.get("mode", "normal")
        if mode not in ("normal", "down", "slow"):
            return JSONResponse({"error": "mode must be normal, down or slow"}, status_code=400)
        STATE.update(mode=mode, latency_ms=int(body.get("latency_ms", 800 if mode == "slow" else 0)), since=time.time())
        from . import logger
        logger.log("info" if mode == "normal" else "warn", f"outage demo: {SERVICE} set to {mode}", event="chaos", mode=mode)
    return JSONResponse({**STATE, "service": SERVICE, "pod": os.getenv("HOSTNAME", "local")})


async def apply_chaos(path: str):
    """Returns a 503 response if the service is 'down', sleeps if 'slow', otherwise None."""
    if path in ("/chaos", "/metrics"):
        return None
    if STATE["mode"] == "down":
        return JSONResponse({"error": f"{SERVICE} is down (simulated outage)"}, status_code=503)
    if STATE["mode"] == "slow":
        await asyncio.sleep(STATE["latency_ms"] / 1000)
    return None
