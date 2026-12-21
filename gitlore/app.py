"""FastAPI web application for self-hosted Gitlore."""

from __future__ import annotations

import gzip
import json
import shutil
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from gitlore import APP_VERSION, SCHEMA_VERSION
from gitlore.config import AIReadiness, Config, check_ai_readiness, load_config, save_github_token_dotenv
from gitlore.db import Database
from gitlore.git_pipeline import validate_period
from gitlore.github_client import GitHubClient, GitHubError, GitHubRateLimitError
from gitlore.security import (
    PathContainmentError,
    URLValidationError,
    allowed_hosts_for,
    is_allowed_origin,
    parse_and_validate_repo_url,
    safe_child_path,
    sanitize_error,
    validate_request_id,
)
from gitlore.worker import Worker

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://cdnjs.cloudflare.com; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)


class RequestCreateBody(BaseModel):
    url: str
    type: str = "git"
    period_from: str | None = None
    period_to: str | None = None


class EstimateBody(BaseModel):
    url: str
    period_from: str | None = None
    period_to: str | None = None


class GitHubTokenBody(BaseModel):
    token: str = ""
    persist: bool = True


def _format_request_row(row: dict[str, Any]) -> dict[str, Any]:
    stats = json.loads(row["stats_json"]) if row.get("stats_json") else None
    p_from = row.get("period_from") or (stats.get("period_from") if stats else None)
    p_to = row.get("period_to") or (stats.get("period_to") if stats else None)
    return {
        "id": row["id"],
        "repo_url": row["repo_url"],
        "repo_slug": f"{row['owner']}/{row['repo_name']}",
        "host": row["host"],
        "type": row["type"],
        "period_from": p_from,
        "period_to": p_to,
        "status": row["status"],
        "step": row.get("step"),
        "progress": row.get("progress", 0.0),
        "error": row.get("error"),
        "head_sha": row.get("head_sha"),
        "schema_version": row.get("schema_version"),
        "app_version": row.get("app_version"),
        "stats": stats,
        "created_at": row["created_at"],
        "started_at": row.get("started_at"),
        "finished_at": row.get("finished_at"),
    }


def create_app(
    cfg: Config | None = None,
    *,
    start_worker: bool = True,
    github_client_factory: Any = None,
    llm_backend_factory: Any = None,
    ai_readiness_override: AIReadiness | None = None,
) -> FastAPI:
    config = cfg or load_config()
    config.data_dir.mkdir(parents=True, exist_ok=True)
    db = Database(config.db_path)
    worker = Worker(
        db,
        config,
        github_client_factory=github_client_factory,
        llm_backend_factory=llm_backend_factory,
    )
    ai_readiness = ai_readiness_override or check_ai_readiness(config)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if start_worker:
            worker.start()
        try:
            yield
        finally:
            if start_worker:
                worker.stop()

    app = FastAPI(title="Gitlore", version=APP_VERSION, lifespan=lifespan)
    app.state.config = config
    app.state.db = db
    app.state.worker = worker
    app.state.ai_readiness = ai_readiness
    allowed_hosts = allowed_hosts_for(config.host, config.port)
    app.state.allowed_hosts = allowed_hosts

    @app.middleware("http")
    async def security_middleware(request: Request, call_next: Any) -> Response:
        def _apply_headers(resp: Response) -> Response:
            resp.headers["Content-Security-Policy"] = CSP_POLICY
            resp.headers["X-Content-Type-Options"] = "nosniff"
            resp.headers["Referrer-Policy"] = "no-referrer"
            resp.headers["X-Frame-Options"] = "DENY"
            return resp

        # 1. Host header validation (blocks DNS rebinding & cross-host attacks)
        host_hdr = (request.headers.get("host") or "").strip().lower()
        if not host_hdr or host_hdr not in app.state.allowed_hosts:
            return _apply_headers(
                JSONResponse(status_code=403, content={"detail": "Forbidden Host header."})
            )

        # 2. Same-origin & JSON Content-Type validation on state-changing requests
        if request.method.upper() in ("POST", "PUT", "PATCH", "DELETE"):
            origin = request.headers.get("origin")
            referer = request.headers.get("referer")
            origin_source = origin if origin is not None else referer
            if not is_allowed_origin(origin_source, app.state.allowed_hosts):
                return _apply_headers(
                    JSONResponse(
                        status_code=403,
                        content={"detail": "Forbidden cross-origin or missing Origin/Referer header."},
                    )
                )
            ct = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
            if ct != "application/json":
                return _apply_headers(
                    JSONResponse(
                        status_code=415,
                        content={"detail": "Content-Type must be application/json."},
                    )
                )

        response = await call_next(request)
        return _apply_headers(response)

    if STATIC_DIR.exists():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/", include_in_schema=False)
    def home_page() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    @app.get("/requests", include_in_schema=False)
    def requests_page() -> FileResponse:
        return FileResponse(STATIC_DIR / "requests.html")

    @app.get("/r/{request_id}", include_in_schema=False)
    def map_page(request_id: str) -> FileResponse:
        try:
            req_id = validate_request_id(request_id)
        except PathContainmentError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        req = db.get_request(req_id)
        if not req:
            raise HTTPException(status_code=404, detail="Request not found.")
        return FileResponse(STATIC_DIR / "map.html")

    @app.get("/api/status")
    def api_status() -> dict[str, Any]:
        cur_cfg: Config = app.state.config
        ar: AIReadiness = app.state.ai_readiness
        return {
            "app_version": APP_VERSION,
            "schema_version": SCHEMA_VERSION,
            "github_token_configured": bool(cur_cfg.github_token),
            "ai": {
                "available": ar.available,
                "backend": ar.backend,
                "model": ar.model,
                "reason": ar.reason,
                "billing_note": ar.billing_note,
                "missing_vars": list(ar.missing_vars),
            },
        }

    @app.post("/api/settings/github-token")
    def api_set_github_token(body: GitHubTokenBody) -> dict[str, Any]:
        tok = body.token.strip()
        if any(ch in tok for ch in ("\r", "\n", "\x00")):
            raise HTTPException(status_code=400, detail="Token cannot contain newline or control characters.")

        rate_limit: dict[str, int | None] | None = None
        if tok:
            # Verify token works with GitHub before applying
            factory = github_client_factory or (lambda: GitHubClient(token=tok))
            try:
                with factory() as gh:
                    rate_limit = gh.check_rate_limit()
            except GitHubRateLimitError as exc:
                raise HTTPException(status_code=429, detail=sanitize_error(str(exc), (tok,))) from exc
            except GitHubError as exc:
                raise HTTPException(status_code=400, detail=sanitize_error(str(exc), (tok,))) from exc

        new_cfg = replace(app.state.config, github_token=tok or None)
        app.state.config = new_cfg
        worker.cfg = new_cfg

        persisted = False
        if body.persist:
            env_path = getattr(app.state, "env_path", None)
            save_github_token_dotenv(tok or None, env_path=env_path)
            persisted = True

        return {
            "github_token_configured": bool(new_cfg.github_token),
            "persisted": persisted,
            "rate_limit": rate_limit,
        }

    @app.get("/api/requests")
    def api_list_requests() -> dict[str, Any]:
        rows = db.list_requests()
        return {"requests": [_format_request_row(r) for r in rows]}

    @app.get("/api/requests/{request_id}")
    def api_get_request(request_id: str) -> dict[str, Any]:
        try:
            req_id = validate_request_id(request_id)
        except PathContainmentError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        row = db.get_request(req_id)
        if not row:
            raise HTTPException(status_code=404, detail="Request not found.")
        return _format_request_row(row)

    @app.post("/api/estimate")
    def api_estimate(body: EstimateBody) -> dict[str, Any]:
        ar: AIReadiness = app.state.ai_readiness
        if not ar.available:
            raise HTTPException(status_code=400, detail=ar.reason)
        try:
            parsed = parse_and_validate_repo_url(
                body.url,
                allow_private_hosts=config.allow_private_hosts,
                resolve_dns=True,
            )
            pf, pt = validate_period(body.period_from, body.period_to)
        except (URLValidationError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        if parsed.forge != "github":
            raise HTTPException(
                status_code=400,
                detail="Full AI is only available for repositories hosted on GitHub. Use the Git request type for other hosts.",
            )

        factory = github_client_factory or (lambda: GitHubClient(token=app.state.config.github_token))
        try:
            with factory() as gh:
                return gh.estimate_full_ai(
                    db=db,
                    parsed=parsed,
                    period_from=pf,
                    period_to=pt,
                    ai_readiness=ar,
                )
        except GitHubRateLimitError as exc:
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        except GitHubError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/requests", status_code=201)
    def api_create_request(body: RequestCreateBody) -> dict[str, Any]:
        req_type = body.type.strip().lower()
        if req_type not in ("git", "ai"):
            raise HTTPException(status_code=400, detail="Request type must be 'git' or 'ai'.")
        if req_type == "ai" and not app.state.ai_readiness.available:
            raise HTTPException(status_code=400, detail=app.state.ai_readiness.reason)

        try:
            parsed = parse_and_validate_repo_url(
                body.url,
                allow_private_hosts=config.allow_private_hosts,
                resolve_dns=True,
            )
            pf, pt = validate_period(body.period_from, body.period_to)
        except (URLValidationError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        if req_type == "ai" and parsed.forge != "github":
            raise HTTPException(
                status_code=400,
                detail="Full AI is only available for repositories hosted on GitHub. Choose Git for other hosts.",
            )

        owner_parts = [p for p in parsed.owner.split("/") if p]
        mirror_abs = safe_child_path(config.repos_dir, parsed.host, *owner_parts, f"{parsed.name}.git")
        mirror_rel = str(mirror_abs.relative_to(config.data_dir.resolve()))
        repo_row = db.upsert_repo(
            url=parsed.normalized_url,
            host=parsed.host,
            owner=parsed.owner,
            name=parsed.name,
            mirror_path=mirror_rel,
        )
        req_row = db.create_request(
            repo_id=repo_row["id"],
            req_type=req_type,
            period_from=pf,
            period_to=pt,
            schema_version=SCHEMA_VERSION,
            app_version=APP_VERSION,
        )
        worker.notify()
        return _format_request_row(req_row)

    @app.post("/api/requests/{request_id}/resume")
    def api_resume_request(request_id: str) -> dict[str, Any]:
        try:
            req_id = validate_request_id(request_id)
        except PathContainmentError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        row = db.get_request(req_id)
        if not row:
            raise HTTPException(status_code=404, detail="Request not found.")
        if row["status"] not in ("waiting", "failed"):
            raise HTTPException(status_code=409, detail="Only waiting or failed requests can be resumed.")
        db.requeue_waiting_request(req_id)
        worker.notify()
        return _format_request_row(db.get_request(req_id))  # type: ignore[arg-type]

    @app.delete("/api/requests/{request_id}")
    def api_delete_request(request_id: str) -> dict[str, Any]:
        try:
            req_id = validate_request_id(request_id)
            snap_dir = safe_child_path(config.snapshots_dir, req_id)
        except PathContainmentError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        row = db.get_request(req_id)
        if not row:
            raise HTTPException(status_code=404, detail="Request not found.")
        if row["status"] == "running":
            raise HTTPException(status_code=409, detail="Cannot delete a request while it is running.")
        db.delete_request(req_id)
        if snap_dir.exists():
            shutil.rmtree(snap_dir, ignore_errors=True)
        return {"deleted": req_id}

    @app.get("/api/requests/{request_id}/snapshot")
    def api_get_snapshot(
        request_id: str,
        request: Request,
        download: int = Query(default=0),
    ) -> Response:
        try:
            req_id = validate_request_id(request_id)
            expected_snap = safe_child_path(config.snapshots_dir, req_id, "snapshot.json.gz")
        except PathContainmentError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        row = db.get_request(req_id)
        if not row:
            raise HTTPException(status_code=404, detail="Request not found.")
        if row["status"] != "done" or not row.get("snapshot_path"):
            raise HTTPException(status_code=409, detail="Snapshot is not ready yet.")
        snap_abs = (config.data_dir / row["snapshot_path"]).resolve()
        if snap_abs != expected_snap or not snap_abs.is_relative_to(config.snapshots_dir.resolve()):
            raise HTTPException(status_code=400, detail="Invalid snapshot path.")
        if not snap_abs.exists():
            raise HTTPException(status_code=404, detail="Snapshot file is missing on disk.")

        raw_gz = snap_abs.read_bytes()
        if download:
            plain = gzip.decompress(raw_gz)
            safe_slug = f"{row['owner']}-{row['repo_name']}".replace("/", "-")
            return Response(
                content=plain,
                media_type="application/json",
                headers={
                    "Content-Disposition": f'attachment; filename="gitlore-{safe_slug}-{request_id}.json"',
                    "Cache-Control": "private, max-age=3600",
                },
            )

        accept_enc = request.headers.get("accept-encoding", "")
        if "gzip" in accept_enc.lower():
            return Response(
                content=raw_gz,
                media_type="application/json",
                headers={
                    "Content-Encoding": "gzip",
                    "Vary": "Accept-Encoding",
                    "Cache-Control": "private, max-age=3600",
                },
            )
        return Response(
            content=gzip.decompress(raw_gz),
            media_type="application/json",
            headers={"Cache-Control": "private, max-age=3600"},
        )

    return app


app = create_app()
