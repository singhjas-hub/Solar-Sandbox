"""Storage for saved scenarios.

Uses PostgreSQL when DATABASE_URL is set (Docker / Kubernetes / AWS RDS) and falls
back to a local SQLite file so the service also runs on its own for development.
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import uuid

DATABASE_URL = os.getenv("DATABASE_URL", "")

SCHEMA = """
CREATE TABLE IF NOT EXISTS scenarios (
    id          TEXT PRIMARY KEY,
    owner       TEXT NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    is_public   BOOLEAN NOT NULL DEFAULT FALSE,
    bodies      TEXT NOT NULL,
    created_at  DOUBLE PRECISION NOT NULL,
    updated_at  DOUBLE PRECISION NOT NULL
)
"""
COLUMNS = "id, owner, name, description, is_public, bodies, created_at, updated_at"


class Store:
    def __init__(self, url: str = DATABASE_URL):
        self.lock = threading.Lock()
        if url.startswith("postgres"):
            import psycopg  # only needed in the containerised setup

            self.kind, self.ph = "postgres", "%s"
            self.conn = self._connect_pg(psycopg, url)
        else:
            self.kind, self.ph = "sqlite", "?"
            self.conn = sqlite3.connect(os.getenv("SQLITE_PATH", "scenarios.db"), check_same_thread=False)
        self._exec(SCHEMA)

    @staticmethod
    def _connect_pg(psycopg, url, attempts=30):
        # Postgres may still be starting when this container boots, so retry.
        for i in range(attempts):
            try:
                return psycopg.connect(url, autocommit=True)
            except Exception:  # noqa: BLE001
                if i == attempts - 1:
                    raise
                time.sleep(2)

    def _exec(self, sql, params=(), fetch=False):
        sql = sql.replace("?", self.ph)
        with self.lock:
            cur = self.conn.cursor()
            cur.execute(sql, params)
            rows = cur.fetchall() if fetch else None
            if self.kind == "sqlite":
                self.conn.commit()
            return rows

    @staticmethod
    def _row(r, with_bodies=True):
        out = {"id": r[0], "owner": r[1], "name": r[2], "description": r[3], "public": bool(r[4]),
               "created_at": r[6], "updated_at": r[7]}
        bodies = json.loads(r[5])
        out["body_count"] = len(bodies)
        if with_bodies:
            out["bodies"] = bodies
        return out

    # ------------------------------------------------------------------ CRUD
    def list(self, user: str, is_admin: bool):
        if is_admin:
            rows = self._exec(f"SELECT {COLUMNS} FROM scenarios ORDER BY updated_at DESC", fetch=True)
        else:
            rows = self._exec(f"SELECT {COLUMNS} FROM scenarios WHERE owner = ? OR is_public = ? "
                              "ORDER BY updated_at DESC", (user, True), fetch=True)
        return [self._row(r, with_bodies=False) for r in rows]

    def get(self, sid: str):
        rows = self._exec(f"SELECT {COLUMNS} FROM scenarios WHERE id = ?", (sid,), fetch=True)
        return self._row(rows[0]) if rows else None

    def create(self, owner, name, description, public, bodies):
        sid, now = uuid.uuid4().hex[:12], time.time()
        self._exec(f"INSERT INTO scenarios ({COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                   (sid, owner, name, description, public, json.dumps(bodies), now, now))
        return self.get(sid)

    def update(self, sid, name, description, public, bodies):
        self._exec("UPDATE scenarios SET name = ?, description = ?, is_public = ?, bodies = ?, updated_at = ? "
                   "WHERE id = ?", (name, description, public, json.dumps(bodies), time.time(), sid))
        return self.get(sid)

    def delete(self, sid):
        self._exec("DELETE FROM scenarios WHERE id = ?", (sid,))
