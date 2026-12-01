"""Structured logging, shared by the Python services.

Every entry is one JSON line on stdout (visible with `docker compose logs` / `kubectl logs`) and is also
shipped in batches to the log collector (the stats service), so admins can search every service in one place.
Uses only the standard library.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.request
from datetime import datetime, timezone

LEVELS = {"debug": 10, "info": 20, "warn": 30, "error": 40}
SERVICE = os.getenv("SERVICE_NAME", "service")
COLLECTOR = os.getenv("LOG_COLLECTOR_URL", "")
TOKEN = os.getenv("INTERNAL_TOKEN", "")
MIN = LEVELS.get(os.getenv("LOG_LEVEL", "info"), 20)

_buffer: list[dict] = []
_lock = threading.Lock()


def log(level: str, msg: str, **fields):
    if LEVELS.get(level, 20) < MIN:
        return
    entry = {"ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
             "level": level, "service": SERVICE, "pod": os.getenv("HOSTNAME", "local"), "msg": msg, **fields}
    if os.getenv("LOG_STDOUT", "true") != "false":
        sys.stdout.write(json.dumps(entry, default=str) + "\n")
        sys.stdout.flush()
    if COLLECTOR:
        with _lock:
            _buffer.append(entry)
            if len(_buffer) > 1000:  # collector down: drop the oldest
                del _buffer[0]


def debug(msg, **f): log("debug", msg, **f)
def info(msg, **f): log("info", msg, **f)
def warn(msg, **f): log("warn", msg, **f)
def error(msg, **f): log("error", msg, **f)


def _flush_forever():
    while True:
        time.sleep(1)
        with _lock:
            batch, _buffer[:] = list(_buffer), []
        if not batch:
            continue
        try:
            req = urllib.request.Request(f"{COLLECTOR}/logs/ingest", data=json.dumps({"logs": batch}, default=str).encode(),
                                         headers={"content-type": "application/json", "x-internal-token": TOKEN}, method="POST")
            urllib.request.urlopen(req, timeout=2).read()
        except Exception:  # noqa: BLE001 - logging must never break the service: keep the logs, retry later
            with _lock:
                _buffer[:0] = batch
                del _buffer[:-1000]


if COLLECTOR:
    threading.Thread(target=_flush_forever, daemon=True, name="log-shipper").start()
