"""Simulation service: stateless N-body physics over REST.

Stateless on purpose: every request carries the bodies it wants advanced, so any
replica can answer any request. That is what lets Kubernetes scale it out.
"""
from __future__ import annotations

import os
import time

from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route

from . import logger as log
from .chaos import apply_chaos, chaos_endpoint
from .metrics import Metrics
from .models import AimRequest, StepRequest
from .physics import NBodySystem
from .presets import aim_impactor, get_preset, list_presets

INTERNAL_TOKEN = os.getenv("INTERNAL_TOKEN", "")
metrics = Metrics("simulation")


class InternalAuth(BaseHTTPMiddleware):
    """Only the gateway / realtime service (which know the shared token) may call us."""

    async def dispatch(self, request: Request, call_next):
        start = time.perf_counter()
        if request.url.path not in ("/health", "/metrics") and INTERNAL_TOKEN:
            if request.headers.get("x-internal-token") != INTERNAL_TOKEN:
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
        quiet = request.url.path in ("/health", "/metrics", "/step")  # one /step per frame: too chatty for info
        level = "error" if response.status_code >= 500 else "warn" if response.status_code >= 400 else "debug" if quiet else "info"
        log.log(level, f"{request.method} {getattr(route, 'path', request.url.path)} -> {response.status_code}", request_id=rid,
                method=request.method, path=request.url.path, status=response.status_code, ms=ms, user=request.headers.get("x-user-id"),
                **({"outage": True} if outage else {}))
        metrics.observe(request.method, getattr(route, "path", request.url.path),
                        response.status_code, time.perf_counter() - start)
        return response


async def health(_: Request):
    return JSONResponse({"status": "ok", "service": "simulation", "pod": os.getenv("HOSTNAME", "local")})


async def presets(_: Request):
    return JSONResponse({"presets": list_presets()})


async def preset(request: Request):
    bodies = get_preset(request.path_params["name"], request.query_params.get("variant"))
    if bodies is None:
        return JSONResponse({"error": "unknown preset"}, status_code=404)
    from .presets import SPEED
    name = request.path_params["name"]
    return JSONResponse({"id": name, "bodies": bodies, **({"speed": SPEED[name]} if name in SPEED else {})})


async def step(request: Request):
    try:
        req = StepRequest.model_validate(await request.json())
    except ValidationError as e:
        return JSONResponse({"error": "invalid request", "details": e.errors(include_url=False)}, status_code=422)
    except ValueError:
        return JSONResponse({"error": "body must be JSON"}, status_code=400)

    t0 = time.perf_counter()
    system = NBodySystem([b.model_dump() for b in req.bodies], effects=req.effects)
    events = system.step(req.dt, req.steps, collisions=req.collisions)
    out = {
        "bodies": system.to_bodies(),
        "events": events,
        "elapsed_days": req.dt * req.steps,
        "compute_ms": round((time.perf_counter() - t0) * 1000, 3),
        "substeps": system.substeps_used,
        "pod": os.getenv("HOSTNAME", "local"),
    }
    if req.include_energy:
        out["energy"] = system.energy()
    rid = request.headers.get("x-request-id")
    if out["compute_ms"] > 250:
        log.warn("slow physics step", request_id=rid, compute_ms=out["compute_ms"], bodies=len(req.bodies), steps=req.steps,
                 substeps=system.substeps_used)
    for e in events:
        if e["type"] == "tidal-disruption":
            log.info(f"{e['body']} spaghettified by {e['by']}", request_id=rid, event="tidal-disruption", fragments=e["fragments"])
        elif e["type"] == "collision" and e.get("absorbed_type") not in ("fragment", "debris") and not e["absorbed"].startswith("Belt-"):
            log.info(f"{e['absorbed']} hit {e['survivor']}", request_id=rid, event="collision", speed_kms=e["impact_speed_kms"],
                     energy_mt=e["energy_megatons"], horizon=e.get("horizon", False))
    return JSONResponse(out)


async def aim(request: Request):
    """Where must an impactor start so it hits `target` after `travel_days`? (used by "launch asteroid")"""
    try:
        req = AimRequest.model_validate(await request.json())
    except ValidationError as e:
        return JSONResponse({"error": "invalid request", "details": e.errors(include_url=False)}, status_code=422)
    except ValueError:
        return JSONResponse({"error": "body must be JSON"}, status_code=400)
    try:
        body = aim_impactor([b.model_dump(exclude_none=True) for b in req.bodies], req.target,
                            req.impactor.model_dump(exclude_none=True), req.travel_days, req.speed)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=404)
    log.info(f"aimed {req.impactor.name} at {req.target}", request_id=request.headers.get("x-request-id"),
             travel_days=req.travel_days, speed_au_day=req.speed)
    return JSONResponse({"body": body, "impact_in_days": req.travel_days})


async def prom(_: Request):
    return PlainTextResponse(metrics.render())


app = Starlette(
    routes=[
        Route("/health", health),
        Route("/metrics", prom),
        Route("/chaos", chaos_endpoint, methods=["GET", "POST"]),
        Route("/presets", presets),
        Route("/presets/{name}", preset),
        Route("/step", step, methods=["POST"]),
        Route("/aim", aim, methods=["POST"]),
    ],
    middleware=[Middleware(InternalAuth)],
)
