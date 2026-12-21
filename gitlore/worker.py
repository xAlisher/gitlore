"""Single in-process background worker: claims queued requests one at a time, resumes on restart."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any, Callable

from gitlore.config import Config
from gitlore.db import Database
from gitlore.decision_pipeline import extract_decisions
from gitlore.git_pipeline import GitPipelineError, run_git_pipeline
from gitlore.github_client import (
    GitHubClient,
    GitHubError,
    GitHubRateLimitError,
    build_review_graph,
)
from gitlore.llm_backends import LLMBackend, LLMError, LLMRateLimitError, create_llm_backend
from gitlore.security import (
    parse_and_validate_repo_url,
    safe_child_path,
    sanitize_error,
    validate_request_id,
)
from gitlore.snapshot import write_snapshot_atomic

logger = logging.getLogger("gitlore.worker")


class Worker:
    def __init__(
        self,
        db: Database,
        cfg: Config,
        *,
        github_client_factory: Callable[[], GitHubClient] | None = None,
        llm_backend_factory: Callable[[], LLMBackend] | None = None,
    ) -> None:
        self.db = db
        self.cfg = cfg
        self._github_factory = github_client_factory or (lambda: GitHubClient(token=self.cfg.github_token))
        self._llm_factory = llm_backend_factory or (lambda: create_llm_backend(self.cfg))
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        recovered = self.db.reset_interrupted_requests()
        if recovered:
            logger.info("Recovered %d interrupted request(s) back to queued.", recovered)
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="gitlore-worker", daemon=True)
        self._thread.start()
        self.notify()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=5.0)

    def notify(self) -> None:
        self._wake.set()

    def _loop(self) -> None:
        while not self._stop.is_set():
            did_work = self.run_one()
            if not did_work:
                self._wake.wait(timeout=1.5)
                self._wake.clear()

    def run_one(self) -> bool:
        """Claim and execute the next queued request. Returns True if a request was processed."""
        req = self.db.claim_next_queued()
        if not req:
            return False
        self.process_request(req)
        return True

    def process_request(self, req: dict[str, Any]) -> None:
        req_id = req["id"]
        req_type = req["type"]
        secrets = (self.cfg.github_token, self.cfg.llm_api_key)

        def report(step: str, pct: float, head_sha: str | None = None) -> None:
            self.db.update_request_progress(req_id, step=step, progress=pct, head_sha=head_sha)

        try:
            parsed = parse_and_validate_repo_url(
                req["repo_url"],
                allow_private_hosts=self.cfg.allow_private_hosts,
                resolve_dns=True,
            )

            # Scale Git progress to 0.0..0.90 for git-only, or 0.0..0.45 for Full AI
            git_scale = 0.45 if req_type == "ai" else 0.90
            snapshot, mirror, person_meta = run_git_pipeline(
                request_id=req_id,
                req_type=req_type,
                parsed=parsed,
                cfg=self.cfg,
                period_from=req.get("period_from"),
                period_to=req.get("period_to"),
                progress_cb=lambda s, p, sha: report(s, p * git_scale, sha),
            )
            self.db.touch_repo_fetched(req["repo_id"])

            if req_type == "ai":
                if parsed.forge != "github":
                    raise GitHubError("Full AI analysis is only supported for repositories hosted on GitHub.")

                with self._github_factory() as gh:
                    gh.sync_repo(
                        db=self.db,
                        repo_id=req["repo_id"],
                        owner=parsed.owner,
                        name=parsed.name,
                        period_from=snapshot["meta"]["period"]["from"],
                        period_to=snapshot["meta"]["period"]["to"],
                        progress_cb=lambda s, p: report(s, p, mirror.head_sha),
                    )
                    accounts = gh.match_accounts(
                        owner=parsed.owner,
                        name=parsed.name,
                        people=snapshot["people"],
                        person_meta=person_meta,
                        period_from=snapshot["meta"]["period"]["from"],
                        period_to=snapshot["meta"]["period"]["to"],
                        progress_cb=lambda s, p: report(s, p, mirror.head_sha),
                    )

                report("building review graph", 0.80, mirror.head_sha)
                reviews = build_review_graph(
                    db=self.db,
                    repo_id=req["repo_id"],
                    accounts=accounts,
                    first=snapshot["first"],
                    last=snapshot["last"],
                    window=snapshot["window"],
                )

                backend = self._llm_factory()
                threads, ai_summary = extract_decisions(
                    db=self.db,
                    repo_id=req["repo_id"],
                    backend=backend,
                    people=snapshot["people"],
                    accounts=accounts,
                    areas=snapshot["areas"],
                    commits=snapshot["commits"],
                    period_from=snapshot["meta"]["period"]["from"],
                    period_to=snapshot["meta"]["period"]["to"],
                    progress_cb=lambda s, p: report(s, p, mirror.head_sha),
                )

                snapshot["accounts"] = accounts
                snapshot["reviews"] = reviews
                snapshot["threads"] = threads
                snapshot["meta"]["ai"] = ai_summary

            report("writing snapshot", 0.97, mirror.head_sha)
            safe_req_id = validate_request_id(req_id)
            snap_abs = safe_child_path(self.cfg.snapshots_dir, safe_req_id, "snapshot.json.gz")
            snap_rel = snap_abs.relative_to(self.cfg.data_dir.resolve())
            write_snapshot_atomic(snap_abs, snapshot)

            stats: dict[str, Any] = {
                "people": len(snapshot["people"]),
                "commits": len(snapshot["commits"]),
                "areas": len(snapshot["areas"]),
                "releases": len(snapshot["releases"]),
                "period_from": snapshot["meta"]["period"]["from"],
                "period_to": snapshot["meta"]["period"]["to"],
                "was_cloned": mirror.was_cloned,
            }
            if req_type == "ai" and snapshot["meta"].get("ai"):
                ai_m = snapshot["meta"]["ai"]
                stats["decisions"] = ai_m["decisions_count"]
                stats["threads_total"] = ai_m["threads_total"]
                stats["threads_skipped"] = ai_m["threads_skipped"]
                stats["cached_threads"] = ai_m["cached_count"]

            self.db.mark_request_done(
                req_id,
                head_sha=mirror.head_sha,
                snapshot_path=str(snap_rel),
                stats=stats,
            )
            logger.info("Finished request %s (%s, %s)", req_id, parsed.repo_slug, req_type)

        except (GitHubRateLimitError, LLMRateLimitError) as exc:
            msg = sanitize_error(str(exc), secrets)
            logger.warning("Request %s paused (waiting): %s", req_id, msg)
            self.db.mark_request_waiting(
                req_id,
                step="waiting (limit reached)",
                reason=msg,
            )
        except (GitPipelineError, GitHubError, LLMError, ValueError) as exc:
            msg = sanitize_error(str(exc), secrets)
            logger.error("Request %s failed: %s", req_id, msg)
            self.db.mark_request_failed(req_id, error=msg)
        except Exception as exc:
            msg = sanitize_error(f"Unexpected error: {exc}", secrets)
            logger.exception("Request %s crashed unexpectedly", req_id)
            self.db.mark_request_failed(req_id, error=msg)
