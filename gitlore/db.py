"""SQLite storage layer: WAL mode, foreign keys, numbered SQL migrations, plain SQL queries."""

from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Database:
    def __init__(self, db_path: Path, migrations_dir: Path | None = None) -> None:
        self.db_path = db_path
        self.migrations_dir = migrations_dir or (Path(__file__).resolve().parent.parent / "migrations")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._apply_migrations()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        conn = self.connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()

    def _apply_migrations(self) -> None:
        with self.tx() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    filename   TEXT PRIMARY KEY,
                    applied_at TEXT NOT NULL
                )
                """
            )
            applied = {
                row["filename"]
                for row in conn.execute("SELECT filename FROM schema_migrations").fetchall()
            }
            if not self.migrations_dir.exists():
                return
            for sql_file in sorted(self.migrations_dir.glob("*.sql")):
                if sql_file.name in applied:
                    continue
                sql = sql_file.read_text(encoding="utf-8")
                conn.executescript(sql)
                conn.execute("PRAGMA foreign_keys=ON;")
                conn.execute(
                    "INSERT INTO schema_migrations (filename, applied_at) VALUES (?, ?)",
                    (sql_file.name, utc_now()),
                )

    # ---- repos ----

    def upsert_repo(
        self,
        *,
        url: str,
        host: str,
        owner: str,
        name: str,
        mirror_path: str,
    ) -> dict[str, Any]:
        with self.tx() as conn:
            row = conn.execute("SELECT * FROM repos WHERE url = ?", (url,)).fetchone()
            if row:
                return dict(row)
            cur = conn.execute(
                """
                INSERT INTO repos (url, host, owner, name, mirror_path)
                VALUES (?, ?, ?, ?, ?)
                """,
                (url, host, owner, name, mirror_path),
            )
            row = conn.execute("SELECT * FROM repos WHERE id = ?", (cur.lastrowid,)).fetchone()
            return dict(row)

    def get_repo_by_url(self, url: str) -> dict[str, Any] | None:
        with self.tx() as conn:
            row = conn.execute("SELECT * FROM repos WHERE url = ?", (url,)).fetchone()
            return dict(row) if row else None

    def get_repo(self, repo_id: int) -> dict[str, Any] | None:
        with self.tx() as conn:
            row = conn.execute("SELECT * FROM repos WHERE id = ?", (repo_id,)).fetchone()
            return dict(row) if row else None

    def touch_repo_fetched(self, repo_id: int) -> None:
        with self.tx() as conn:
            conn.execute(
                "UPDATE repos SET last_fetched_at = ? WHERE id = ?",
                (utc_now(), repo_id),
            )

    # ---- requests ----

    def create_request(
        self,
        *,
        repo_id: int,
        req_type: str,
        period_from: str | None,
        period_to: str | None,
        schema_version: str,
        app_version: str,
    ) -> dict[str, Any]:
        req_id = uuid.uuid4().hex[:12]
        now = utc_now()
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO requests (
                    id, repo_id, type, period_from, period_to,
                    status, step, progress, schema_version, app_version, created_at
                )
                VALUES (?, ?, ?, ?, ?, 'queued', 'queued', 0.0, ?, ?, ?)
                """,
                (req_id, repo_id, req_type, period_from, period_to, schema_version, app_version, now),
            )
        return self.get_request(req_id)  # type: ignore[return-value]

    def get_request(self, req_id: str) -> dict[str, Any] | None:
        with self.tx() as conn:
            row = conn.execute(
                """
                SELECT r.*, rp.url AS repo_url, rp.host, rp.owner, rp.name AS repo_name, rp.mirror_path
                FROM requests r
                JOIN repos rp ON rp.id = r.repo_id
                WHERE r.id = ?
                """,
                (req_id,),
            ).fetchone()
            return dict(row) if row else None

    def list_requests(self) -> list[dict[str, Any]]:
        with self.tx() as conn:
            rows = conn.execute(
                """
                SELECT r.*, rp.url AS repo_url, rp.host, rp.owner, rp.name AS repo_name
                FROM requests r
                JOIN repos rp ON rp.id = r.repo_id
                ORDER BY r.created_at DESC, r.rowid DESC
                """
            ).fetchall()
            return [dict(r) for r in rows]

    def reset_interrupted_requests(self) -> int:
        """On startup, move any request left in 'running' back to 'queued'."""
        with self.tx() as conn:
            cur = conn.execute(
                """
                UPDATE requests
                SET status = 'queued', step = 'resuming after restart', error = NULL
                WHERE status = 'running'
                """
            )
            return cur.rowcount

    def claim_next_queued(self) -> dict[str, Any] | None:
        with self.tx() as conn:
            row = conn.execute(
                """
                SELECT id FROM requests
                WHERE status = 'queued'
                ORDER BY created_at ASC, rowid ASC
                LIMIT 1
                """
            ).fetchone()
            if not row:
                return None
            req_id = row["id"]
            conn.execute(
                """
                UPDATE requests
                SET status = 'running',
                    step = 'starting',
                    started_at = COALESCE(started_at, ?),
                    error = NULL
                WHERE id = ? AND status = 'queued'
                """,
                (utc_now(), req_id),
            )
        return self.get_request(req_id)

    def update_request_progress(
        self,
        req_id: str,
        *,
        step: str,
        progress: float | None = None,
        head_sha: str | None = None,
    ) -> None:
        with self.tx() as conn:
            fields = ["step = ?"]
            vals: list[Any] = [step]
            if progress is not None:
                fields.append("progress = ?")
                vals.append(max(0.0, min(1.0, float(progress))))
            if head_sha is not None:
                fields.append("head_sha = ?")
                vals.append(head_sha)
            vals.append(req_id)
            conn.execute(f"UPDATE requests SET {', '.join(fields)} WHERE id = ?", vals)

    def mark_request_done(
        self,
        req_id: str,
        *,
        head_sha: str,
        snapshot_path: str,
        stats: dict[str, Any],
    ) -> None:
        with self.tx() as conn:
            conn.execute(
                """
                UPDATE requests
                SET status = 'done',
                    step = 'done',
                    progress = 1.0,
                    error = NULL,
                    head_sha = ?,
                    snapshot_path = ?,
                    stats_json = ?,
                    finished_at = ?
                WHERE id = ?
                """,
                (head_sha, snapshot_path, json.dumps(stats, separators=(",", ":")), utc_now(), req_id),
            )

    def mark_request_waiting(self, req_id: str, *, step: str, reason: str) -> None:
        with self.tx() as conn:
            conn.execute(
                """
                UPDATE requests
                SET status = 'waiting', step = ?, error = ?
                WHERE id = ?
                """,
                (step, reason, req_id),
            )

    def requeue_waiting_request(self, req_id: str) -> bool:
        with self.tx() as conn:
            cur = conn.execute(
                """
                UPDATE requests
                SET status = 'queued', step = 'resuming', error = NULL
                WHERE id = ? AND status IN ('waiting', 'failed')
                """,
                (req_id,),
            )
            return cur.rowcount > 0

    def mark_request_failed(self, req_id: str, *, error: str) -> None:
        with self.tx() as conn:
            conn.execute(
                """
                UPDATE requests
                SET status = 'failed',
                    step = 'failed',
                    error = ?,
                    finished_at = ?
                WHERE id = ?
                """,
                (error[:1000], utc_now(), req_id),
            )

    def delete_request(self, req_id: str) -> dict[str, Any] | None:
        req = self.get_request(req_id)
        if not req:
            return None
        with self.tx() as conn:
            conn.execute("DELETE FROM requests WHERE id = ?", (req_id,))
        return req

    # ---- platform_items & sync_state ----

    def upsert_platform_items(self, repo_id: int, items: list[dict[str, Any]]) -> int:
        if not items:
            return 0
        with self.tx() as conn:
            conn.executemany(
                """
                INSERT INTO platform_items (
                    repo_id, kind, external_id, parent_id, author_login,
                    created_at, updated_at, url, body_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(repo_id, kind, external_id) DO UPDATE SET
                    parent_id = excluded.parent_id,
                    author_login = excluded.author_login,
                    created_at = excluded.created_at,
                    updated_at = excluded.updated_at,
                    url = excluded.url,
                    body_json = excluded.body_json
                """,
                [
                    (
                        repo_id,
                        it["kind"],
                        str(it["external_id"]),
                        it.get("parent_id"),
                        it.get("author_login"),
                        it.get("created_at"),
                        it.get("updated_at"),
                        it.get("url"),
                        json.dumps(it["body"], ensure_ascii=False, separators=(",", ":")),
                    )
                    for it in items
                ],
            )
        return len(items)

    def get_platform_items(
        self,
        repo_id: int,
        *,
        kind: str | None = None,
        parent_id: str | None = None,
    ) -> list[dict[str, Any]]:
        with self.tx() as conn:
            clauses = ["repo_id = ?"]
            vals: list[Any] = [repo_id]
            if kind is not None:
                clauses.append("kind = ?")
                vals.append(kind)
            if parent_id is not None:
                clauses.append("parent_id = ?")
                vals.append(parent_id)
            rows = conn.execute(
                f"SELECT * FROM platform_items WHERE {' AND '.join(clauses)} ORDER BY created_at ASC",
                vals,
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["body"] = json.loads(d["body_json"])
                out.append(d)
            return out

    def get_sync_state(self, repo_id: int, kind: str) -> dict[str, Any] | None:
        with self.tx() as conn:
            row = conn.execute(
                "SELECT * FROM sync_state WHERE repo_id = ? AND kind = ?",
                (repo_id, kind),
            ).fetchone()
            return dict(row) if row else None

    def set_sync_state(
        self,
        repo_id: int,
        kind: str,
        *,
        cursor: str | None = None,
        synced_until: str | None = None,
    ) -> None:
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO sync_state (repo_id, kind, cursor, synced_until)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(repo_id, kind) DO UPDATE SET
                    cursor = excluded.cursor,
                    synced_until = excluded.synced_until
                """,
                (repo_id, kind, cursor, synced_until),
            )

    # ---- llm_cache ----

    def get_llm_cache(self, key: str) -> dict[str, Any] | None:
        with self.tx() as conn:
            row = conn.execute("SELECT * FROM llm_cache WHERE key = ?", (key,)).fetchone()
            if not row:
                return None
            d = dict(row)
            d["output"] = json.loads(d["output_json"])
            return d

    def put_llm_cache(
        self,
        key: str,
        *,
        output: dict[str, Any],
        tokens_in: int = 0,
        tokens_out: int = 0,
    ) -> None:
        with self.tx() as conn:
            conn.execute(
                """
                INSERT INTO llm_cache (key, output_json, tokens_in, tokens_out, created_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    output_json = excluded.output_json,
                    tokens_in = excluded.tokens_in,
                    tokens_out = excluded.tokens_out,
                    created_at = excluded.created_at
                """,
                (
                    key,
                    json.dumps(output, ensure_ascii=False, separators=(",", ":")),
                    int(tokens_in),
                    int(tokens_out),
                    utc_now(),
                ),
            )
