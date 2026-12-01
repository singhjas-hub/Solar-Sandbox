"""Scenarios service: save, list, load and delete custom solar systems.

The gateway has already checked the user's JWT; it forwards who the user is in the
x-user-id / x-user-role headers together with the shared internal token.
"""
from __future__ import annotations

import os
import time

from pydantic import BaseModel, Field, ValidationError
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, PlainTextResponse, Response
from starlette.routing import Route

from .db import Store
from . import logger as log
from .chaos import apply_chaos, chaos_endpoint
from .metrics import Metrics
from .models import Body

INTERNAL_TOKEN = os.getenv("INTERNAL_TOKEN", "")
metrics = Metrics("scenarios")
store: Store | None = None


def get_store() -> Store:
    global store
    if store is None:
        store = Store()
    return store


class ScenarioIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=500)
    public: bool = False
    bodies: list[Body] = Field(min_length=1, max_length=200)


class InternalAuth(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        start = time.perf_counter()
        if request.url.path not in ("/health", "/metrics"):
            if INTERNAL_TOKEN and request.headers.get("x-internal-token") != INTERNAL_TOKEN:
                return JSONResponse({"error": "forbidden: internal token required"}, status_code=403)
            if not request.headers.get("x-user-id") and request.url.path != "/chaos":
                return JSONResponse({"error": "missing user identity"}, status_code=401)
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
        metrics.observe(request.method, getattr(route, "path", request.url.path),
                        response.status_code, time.perf_counter() - start)
        return response


def who(request: Request):
    return request.headers["x-user-id"], request.headers.get("x-user-role") == "admin"


async def parse(request: Request):
    try:
        return ScenarioIn.model_validate(await request.json()), None
    except ValidationError as e:
        return None, JSONResponse({"error": "invalid scenario", "details": e.errors(include_url=False)},
                                  status_code=422)
    except ValueError:
        return None, JSONResponse({"error": "body must be JSON"}, status_code=400)


async def health(_: Request):
    return JSONResponse({"status": "ok", "service": "scenarios", "storage": get_store().kind})


async def list_scenarios(request: Request):
    user, admin = who(request)
    return JSONResponse({"scenarios": await run_in_threadpool(get_store().list, user, admin)})


async def create_scenario(request: Request):
    user, _ = who(request)
    data, err = await parse(request)
    if err:
        return err
    s = await run_in_threadpool(get_store().create, user, data.name, data.description, data.public,
                                [b.model_dump() for b in data.bodies])
    log.info(f"scenario saved: {data.name}", request_id=request.headers.get("x-request-id"), user=user, scenario=s["id"],
             bodies=len(data.bodies), public=data.public)
    return JSONResponse(s, status_code=201)


async def load_owned(request: Request, write: bool):
    user, admin = who(request)
    s = await run_in_threadpool(get_store().get, request.path_params["sid"])
    if s is None:
        return None, JSONResponse({"error": "scenario not found"}, status_code=404)
    allowed = admin or s["owner"] == user or (s["public"] and not write)
    if not allowed:
        return None, JSONResponse({"error": "not your scenario"}, status_code=403)
    return s, None


async def get_scenario(request: Request):
    s, err = await load_owned(request, write=False)
    return err or JSONResponse(s)


async def update_scenario(request: Request):
    s, err = await load_owned(request, write=True)
    if err:
        return err
    data, err = await parse(request)
    if err:
        return err
    s = await run_in_threadpool(get_store().update, s["id"], data.name, data.description, data.public,
                                [b.model_dump() for b in data.bodies])
    return JSONResponse(s)


async def delete_scenario(request: Request):
    s, err = await load_owned(request, write=True)
    if err:
        return err
    await run_in_threadpool(get_store().delete, s["id"])
    log.info(f"scenario deleted: {s['name']}", request_id=request.headers.get("x-request-id"), user=who(request)[0], scenario=s["id"])
    return Response(status_code=204)


async def prom(_: Request):
    return PlainTextResponse(metrics.render())


app = Starlette(
    routes=[
        Route("/health", health),
        Route("/metrics", prom),
        Route("/chaos", chaos_endpoint, methods=["GET", "POST"]),
        Route("/scenarios", list_scenarios, methods=["GET"]),
        Route("/scenarios", create_scenario, methods=["POST"]),
        Route("/scenarios/{sid}", get_scenario, methods=["GET"]),
        Route("/scenarios/{sid}", update_scenario, methods=["PUT"]),
        Route("/scenarios/{sid}", delete_scenario, methods=["DELETE"]),
    ],
    middleware=[Middleware(InternalAuth)],
)
