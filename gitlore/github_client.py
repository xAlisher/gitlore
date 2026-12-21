"""GitHub REST API client: incremental resumable sync, account matching, review graph, and Full AI estimator."""

from __future__ import annotations

import calendar
import collections
import re
import time
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import urljoin, urlparse

import httpx

from gitlore.config import AIReadiness, Config
from gitlore.db import Database, utc_now
from gitlore.git_pipeline import WINDOW, is_bot, ym
from gitlore.security import ParsedRepoURL, sanitize_error, validate_https_url

GITHUB_API = "https://api.github.com"
_NOREPLY_RE = re.compile(r"^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$", re.IGNORECASE)
_ISSUE_URL_NUM_RE = re.compile(r"/(?:issues|pulls)/(\d+)$")


class GitHubError(RuntimeError):
    """Raised on non-recoverable GitHub API failures."""


class GitHubRateLimitError(GitHubError):
    """Raised when GitHub API rate limits require pausing and resuming later."""

    def __init__(self, message: str, reset_at: int | None = None) -> None:
        super().__init__(message)
        self.reset_at = reset_at


def _period_bounds_iso(period_from: str | None, period_to: str | None) -> tuple[str | None, str | None]:
    since_iso = f"{period_from}-01T00:00:00Z" if period_from else None
    until_iso = None
    if period_to:
        y, m = int(period_to[:4]), int(period_to[5:7])
        last_day = calendar.monthrange(y, m)[1]
        until_iso = f"{y:04d}-{m:02d}-{last_day:02d}T23:59:59Z"
    return since_iso, until_iso


def _period_bounds_dates(period_from: str | None, period_to: str | None) -> tuple[str, str]:
    today = datetime.now(timezone.utc)
    if period_from:
        d_from = f"{period_from}-01"
    else:
        d_from = "2008-01-01"
    if period_to:
        y, m = int(period_to[:4]), int(period_to[5:7])
        last_day = calendar.monthrange(y, m)[1]
        d_to = f"{y:04d}-{m:02d}-{last_day:02d}"
    else:
        d_to = today.strftime("%Y-%m-%d")
    return d_from, d_to


class GitHubClient:
    def __init__(
        self,
        *,
        token: str | None = None,
        http_client: httpx.Client | None = None,
        timeout: float = 30.0,
    ) -> None:
        self._token = token
        self._owns_client = http_client is None
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "gitlore-self-hosted/0.1",
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        self._client = http_client or httpx.Client(
            base_url=GITHUB_API,
            headers=headers,
            timeout=timeout,
            follow_redirects=False,
        )

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> "GitHubClient":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()

    def _request_with_safe_redirects(self, path: str, params: dict[str, Any] | None = None) -> httpx.Response:
        """Issue GET request allowing redirects ONLY to https://api.github.com so Authorization never leaks."""
        cur_url: str = path
        cur_params = params
        for _ in range(4):
            resp = self._client.get(cur_url, params=cur_params, follow_redirects=False)
            if resp.status_code in (301, 302, 303, 307, 308):
                loc = resp.headers.get("location")
                if not loc:
                    raise GitHubError("GitHub API returned a redirect without a Location header.")
                target = urljoin(str(resp.url), loc)
                p = urlparse(target)
                is_safe_gh = (
                    p.scheme == "https"
                    and (p.hostname or "").lower() == "api.github.com"
                    and p.port in (None, 443)
                )
                if not is_safe_gh:
                    raise GitHubError(
                        f"Refused redirect from GitHub API to untrusted destination ({p.scheme}://{p.hostname or 'unknown'})."
                    )
                cur_url = target
                cur_params = None
                continue
            return resp
        raise GitHubError("GitHub API exceeded maximum redirect hops.")

    def _get(self, path: str, params: dict[str, Any] | None = None) -> tuple[Any, httpx.Headers]:
        try:
            resp = self._request_with_safe_redirects(path, params=params)
        except httpx.HTTPError as exc:
            raise GitHubError(sanitize_error(f"GitHub request failed: {exc}", (self._token,))) from exc

        if resp.status_code in (403, 429):
            remaining = resp.headers.get("X-RateLimit-Remaining")
            retry_after = resp.headers.get("Retry-After")
            reset_hdr = resp.headers.get("X-RateLimit-Reset")
            is_rate_limit = (
                resp.status_code == 429
                or remaining == "0"
                or retry_after is not None
                or "rate limit" in resp.text.lower()
            )
            if is_rate_limit:
                wait_sec = None
                reset_ts = None
                if retry_after and retry_after.isdigit():
                    wait_sec = int(retry_after)
                    reset_ts = int(time.time()) + wait_sec
                elif reset_hdr and reset_hdr.isdigit():
                    reset_ts = int(reset_hdr)
                    wait_sec = max(0, reset_ts - int(time.time()))
                if wait_sec is not None and wait_sec <= 10:
                    time.sleep(max(1, wait_sec))
                    resp = self._request_with_safe_redirects(path, params=params)
                else:
                    when = (
                        datetime.fromtimestamp(reset_ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
                        if reset_ts
                        else "later"
                    )
                    hint = "" if self._token else " Set GITHUB_TOKEN to raise the limit to 5,000 requests/hour."
                    raise GitHubRateLimitError(
                        f"GitHub API rate limit reached; resets around {when}.{hint}",
                        reset_at=reset_ts,
                    )

        if resp.status_code == 404:
            raise GitHubError(f"GitHub resource not found ({path}). Check the URL or GITHUB_TOKEN for private repos.")
        if resp.status_code == 401:
            raise GitHubError("GitHub authentication failed. Check GITHUB_TOKEN.")
        if resp.status_code >= 400:
            msg = sanitize_error(f"GitHub API returned {resp.status_code}: {resp.text[:300]}", (self._token,))
            raise GitHubError(msg)

        return resp.json(), resp.headers

    def check_rate_limit(self) -> dict[str, int | None]:
        """Query GitHub /rate_limit to verify credentials and report current quota."""
        data, _ = self._get("/rate_limit")
        core = (data.get("resources") or {}).get("core") or data.get("rate") or {}
        return {
            "limit": int(core["limit"]) if "limit" in core else None,
            "remaining": int(core["remaining"]) if "remaining" in core else None,
            "reset_at": int(core["reset"]) if "reset" in core else None,
        }

    def sync_repo(
        self,
        *,
        db: Database,
        repo_id: int,
        owner: str,
        name: str,
        period_from: str | None,
        period_to: str | None,
        progress_cb: Callable[[str, float], None] | None = None,
    ) -> dict[str, int]:
        """Incrementally fetch PRs, issues, issue comments, review comments, and reviews into SQLite."""
        since_iso, until_iso = _period_bounds_iso(period_from, period_to)
        counts = {"prs": 0, "issues": 0, "comments": 0, "reviews": 0}

        # 1. Issues & Pull Requests (sorted by updated ascending so sync_state advances safely)
        st = db.get_sync_state(repo_id, "issues_prs")
        eff_since, page, covered_from = _resume_params(st, since_iso)
        max_updated = st["synced_until"] if st else None

        while True:
            if progress_cb:
                progress_cb(f"fetching GitHub issues & PRs (page {page})", 0.50)
            params: dict[str, Any] = {
                "state": "all",
                "sort": "updated",
                "direction": "asc",
                "per_page": 100,
                "page": page,
            }
            if eff_since:
                params["since"] = eff_since
            batch, _ = self._get(f"/repos/{owner}/{name}/issues", params=params)
            if not batch:
                db.set_sync_state(
                    repo_id,
                    "issues_prs",
                    cursor=_encode_cursor(None, covered_from),
                    synced_until=max_updated or utc_now(),
                )
                break

            rows: list[dict[str, Any]] = []
            for it in batch:
                is_pr = "pull_request" in it
                kind = "pr" if is_pr else "issue"
                num = it["number"]
                upd = it.get("updated_at")
                if upd and (not max_updated or upd > max_updated):
                    max_updated = upd
                author_login = (it.get("user") or {}).get("login")
                rows.append(
                    {
                        "kind": kind,
                        "external_id": f"{kind}:{num}",
                        "parent_id": None,
                        "author_login": author_login,
                        "created_at": it.get("created_at"),
                        "updated_at": upd,
                        "url": validate_https_url(it.get("html_url")),
                        "body": {
                            "number": num,
                            "title": it.get("title") or "",
                            "body": (it.get("body") or "")[:12000],
                            "state": it.get("state"),
                            "closed_at": it.get("closed_at"),
                            "merged_at": (it.get("pull_request") or {}).get("merged_at"),
                            "comments_count": it.get("comments", 0),
                            "labels": [lb.get("name") for lb in (it.get("labels") or []) if lb.get("name")],
                        },
                    }
                )
                if is_pr:
                    counts["prs"] += 1
                else:
                    counts["issues"] += 1
            db.upsert_platform_items(repo_id, rows)
            if len(batch) < 100:
                db.set_sync_state(
                    repo_id,
                    "issues_prs",
                    cursor=_encode_cursor(None, covered_from),
                    synced_until=max_updated or utc_now(),
                )
                break
            page += 1
            db.set_sync_state(
                repo_id,
                "issues_prs",
                cursor=_encode_cursor(page, covered_from),
                synced_until=max_updated,
            )

        # Build quick lookup of known PR numbers to distinguish pr:<n> vs issue:<n>
        known_prs = {
            int(it["body"]["number"])
            for it in db.get_platform_items(repo_id, kind="pr")
            if "number" in it["body"]
        }

        # 2. Issue & PR conversation comments
        st = db.get_sync_state(repo_id, "issue_comments")
        eff_since, page, covered_from = _resume_params(st, since_iso)
        max_updated = st["synced_until"] if st else None

        while True:
            if progress_cb:
                progress_cb(f"fetching GitHub discussion comments (page {page})", 0.58)
            params = {
                "sort": "updated",
                "direction": "asc",
                "per_page": 100,
                "page": page,
            }
            if eff_since:
                params["since"] = eff_since
            batch, _ = self._get(f"/repos/{owner}/{name}/issues/comments", params=params)
            if not batch:
                db.set_sync_state(
                    repo_id,
                    "issue_comments",
                    cursor=_encode_cursor(None, covered_from),
                    synced_until=max_updated or utc_now(),
                )
                break

            rows = []
            for c in batch:
                upd = c.get("updated_at")
                if upd and (not max_updated or upd > max_updated):
                    max_updated = upd
                m = _ISSUE_URL_NUM_RE.search(c.get("issue_url") or "")
                if not m:
                    continue
                num = int(m.group(1))
                parent_kind = "pr" if num in known_prs else "issue"
                rows.append(
                    {
                        "kind": "comment",
                        "external_id": f"ic_{c['id']}",
                        "parent_id": f"{parent_kind}:{num}",
                        "author_login": (c.get("user") or {}).get("login"),
                        "created_at": c.get("created_at"),
                        "updated_at": upd,
                        "url": validate_https_url(c.get("html_url")),
                        "body": {
                            "text": (c.get("body") or "")[:8000],
                            "source_kind": "issue_comment",
                        },
                    }
                )
                counts["comments"] += 1
            db.upsert_platform_items(repo_id, rows)
            if len(batch) < 100:
                db.set_sync_state(
                    repo_id,
                    "issue_comments",
                    cursor=_encode_cursor(None, covered_from),
                    synced_until=max_updated or utc_now(),
                )
                break
            page += 1
            db.set_sync_state(
                repo_id,
                "issue_comments",
                cursor=_encode_cursor(page, covered_from),
                synced_until=max_updated,
            )

        # 3. PR inline review comments
        st = db.get_sync_state(repo_id, "review_comments")
        eff_since, page, covered_from = _resume_params(st, since_iso)
        max_updated = st["synced_until"] if st else None

        while True:
            if progress_cb:
                progress_cb(f"fetching GitHub PR review comments (page {page})", 0.64)
            params = {
                "sort": "updated",
                "direction": "asc",
                "per_page": 100,
                "page": page,
            }
            if eff_since:
                params["since"] = eff_since
            batch, _ = self._get(f"/repos/{owner}/{name}/pulls/comments", params=params)
            if not batch:
                db.set_sync_state(
                    repo_id,
                    "review_comments",
                    cursor=_encode_cursor(None, covered_from),
                    synced_until=max_updated or utc_now(),
                )
                break

            rows = []
            for c in batch:
                upd = c.get("updated_at")
                if upd and (not max_updated or upd > max_updated):
                    max_updated = upd
                m = _ISSUE_URL_NUM_RE.search(c.get("pull_request_url") or "")
                if not m:
                    continue
                num = int(m.group(1))
                rows.append(
                    {
                        "kind": "comment",
                        "external_id": f"rc_{c['id']}",
                        "parent_id": f"pr:{num}",
                        "author_login": (c.get("user") or {}).get("login"),
                        "created_at": c.get("created_at"),
                        "updated_at": upd,
                        "url": validate_https_url(c.get("html_url")),
                        "body": {
                            "text": (c.get("body") or "")[:8000],
                            "path": c.get("path"),
                            "source_kind": "review_comment",
                        },
                    }
                )
                counts["comments"] += 1
            db.upsert_platform_items(repo_id, rows)
            if len(batch) < 100:
                db.set_sync_state(
                    repo_id,
                    "review_comments",
                    cursor=_encode_cursor(None, covered_from),
                    synced_until=max_updated or utc_now(),
                )
                break
            page += 1
            db.set_sync_state(
                repo_id,
                "review_comments",
                cursor=_encode_cursor(page, covered_from),
                synced_until=max_updated,
            )

        # 4. PR Reviews (fetched per PR active in period, incrementally skipping already-synced PRs)
        prs = db.get_platform_items(repo_id, kind="pr")
        st_rev = db.get_sync_state(repo_id, "reviews")
        last_rev_sync = st_rev["synced_until"] if st_rev else None
        target_prs = []
        for pr in prs:
            upd = pr.get("updated_at") or ""
            created = pr.get("created_at") or ""
            if since_iso and upd and upd < since_iso:
                continue
            if until_iso and created and created > until_iso:
                continue
            if last_rev_sync and upd and upd <= last_rev_sync:
                continue
            target_prs.append(pr)

        newest_pr_upd = last_rev_sync
        total_prs = len(target_prs)
        for idx, pr in enumerate(target_prs):
            num = pr["body"]["number"]
            if progress_cb and (idx == 0 or idx % 5 == 0 or idx == total_prs - 1):
                pct = 0.65 + 0.12 * ((idx + 1) / max(1, total_prs))
                progress_cb(f"fetching PR reviews ({idx + 1}/{total_prs})", pct)
            batch, _ = self._get(f"/repos/{owner}/{name}/pulls/{num}/reviews", params={"per_page": 100})
            rows = []
            for rv in batch:
                submitted = rv.get("submitted_at") or pr.get("updated_at")
                rows.append(
                    {
                        "kind": "review",
                        "external_id": f"rev_{rv['id']}",
                        "parent_id": f"pr:{num}",
                        "author_login": (rv.get("user") or {}).get("login"),
                        "created_at": submitted,
                        "updated_at": submitted,
                        "url": validate_https_url(rv.get("html_url")) or pr.get("url"),
                        "body": {
                            "state": rv.get("state"),
                            "text": (rv.get("body") or "")[:8000],
                            "pr_url": pr.get("url"),
                        },
                    }
                )
                counts["reviews"] += 1
            db.upsert_platform_items(repo_id, rows)
            upd = pr.get("updated_at")
            if upd and (not newest_pr_upd or upd > newest_pr_upd):
                newest_pr_upd = upd
        if newest_pr_upd:
            db.set_sync_state(repo_id, "reviews", cursor=None, synced_until=newest_pr_upd)

        return counts

    def match_accounts(
        self,
        *,
        owner: str,
        name: str,
        people: list[dict[str, Any]],
        person_meta: dict[int, dict[str, Any]],
        period_from: str | None,
        period_to: str | None,
        progress_cb: Callable[[str, float], None] | None = None,
    ) -> list[dict[str, str] | None]:
        """Match git contributors to GitHub logins using noreply emails and GitHub commit API."""
        matched: dict[int, str] = {}
        email_to_pid: dict[str, int] = {}

        for pid, meta in person_meta.items():
            for em in meta.get("emails", []):
                em_l = em.lower().strip()
                email_to_pid[em_l] = pid
                m = _NOREPLY_RE.match(em_l)
                if m and pid not in matched:
                    matched[pid] = m.group(1)

        # Fetch commit metadata from GitHub API for the period to map author emails -> logins
        since_iso, until_iso = _period_bounds_iso(period_from, period_to)
        if progress_cb:
            progress_cb("matching git authors to GitHub accounts", 0.78)
        for page in range(1, 6):
            if len(matched) == len(people):
                break
            params: dict[str, Any] = {"per_page": 100, "page": page}
            if since_iso:
                params["since"] = since_iso
            if until_iso:
                params["until"] = until_iso
            try:
                commits_api, _ = self._get(f"/repos/{owner}/{name}/commits", params=params)
            except GitHubRateLimitError:
                raise
            except GitHubError:
                break
            if not commits_api:
                break
            for c in commits_api:
                login = (c.get("author") or {}).get("login")
                em = ((c.get("commit") or {}).get("author") or {}).get("email")
                if login and em:
                    pid = email_to_pid.get(em.lower().strip())
                    if pid is not None and pid not in matched:
                        matched[pid] = login
            if len(commits_api) < 100:
                break

        # Spot-check sample SHAs for remaining unmatched active people (bounded to avoid burning quota)
        unmatched_pids = [pid for pid in range(len(people)) if pid not in matched][:25]
        for pid in unmatched_pids:
            shas = person_meta.get(pid, {}).get("sample_shas") or []
            if not shas:
                continue
            try:
                c, _ = self._get(f"/repos/{owner}/{name}/commits/{shas[0]}")
                login = (c.get("author") or {}).get("login")
                if login:
                    matched[pid] = login
            except GitHubRateLimitError:
                raise
            except GitHubError:
                continue

        accounts: list[dict[str, str] | None] = []
        for pid in range(len(people)):
            login = matched.get(pid)
            if login and not is_bot(login, ""):
                url = validate_https_url(f"https://github.com/{login}")
                accounts.append({"login": login, "profile_url": url} if url else None)
            else:
                accounts.append(None)
        return accounts

    def estimate_full_ai(
        self,
        *,
        db: Database,
        parsed: ParsedRepoURL,
        period_from: str | None,
        period_to: str | None,
        ai_readiness: AIReadiness,
    ) -> dict[str, Any]:
        """Estimate eligible discussion threads and approximate tokens before calling any model."""
        d_from, d_to = _period_bounds_dates(period_from, period_to)
        repo_row = db.get_repo_by_url(parsed.normalized_url)

        cached_threads = None
        if repo_row:
            prs = db.get_platform_items(repo_row["id"], kind="pr")
            issues = db.get_platform_items(repo_row["id"], kind="issue")
            if prs or issues:
                comments = db.get_platform_items(repo_row["id"], kind="comment")
                reviews = db.get_platform_items(repo_row["id"], kind="review")
                by_parent: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
                for item in comments + reviews:
                    if item.get("parent_id"):
                        by_parent[item["parent_id"]].append(item)

                eligible = 0
                total_chars = 0
                for th in prs + issues:
                    closed_at = th["body"].get("closed_at") or th["body"].get("merged_at")
                    if not closed_at:
                        continue
                    c_date = closed_at[:10]
                    if c_date < d_from or c_date > d_to:
                        continue
                    parts = set()
                    if th.get("author_login"):
                        parts.add(th["author_login"].lower())
                    chars = len(th["body"].get("title") or "") + len(th["body"].get("body") or "")
                    for sub in by_parent.get(th["external_id"], []):
                        if sub.get("author_login"):
                            parts.add(sub["author_login"].lower())
                        chars += len(sub["body"].get("text") or "")
                    if len(parts) >= 2:
                        eligible += 1
                        total_chars += min(chars, 16000)
                if eligible > 0:
                    cached_threads = (eligible, total_chars)

        if cached_threads is not None:
            threads_est, total_chars = cached_threads
            tokens_in = int(total_chars / 4) + threads_est * 350
            tokens_out = threads_est * 220
            source = "local cache"
        else:
            # Lightweight GitHub Search query to count closed PRs/issues with comments in the period
            q = f"repo:{parsed.owner}/{parsed.name} is:closed closed:{d_from}..{d_to} comments:>=1"
            data, _ = self._get("/search/issues", params={"q": q, "per_page": 10})
            total_closed_commented = int(data.get("total_count", 0))
            # Roughly 80% of closed items with >=1 comment have >=2 distinct human participants
            threads_est = total_closed_commented
            items = data.get("items") or []
            if items:
                avg_comments = sum(int(it.get("comments", 1)) for it in items) / len(items)
                avg_body = sum(len((it.get("body") or "")[:4000]) for it in items) / len(items)
                est_chars_per_thread = min(14000, avg_body + avg_comments * 450)
            else:
                est_chars_per_thread = 3200
            tokens_in = int(threads_est * (est_chars_per_thread / 4 + 350))
            tokens_out = threads_est * 220
            source = "GitHub search estimate"

        return {
            "repo": parsed.repo_slug,
            "period": {"from": period_from, "to": period_to},
            "threads_estimated": threads_est,
            "tokens_in_estimated": tokens_in,
            "tokens_out_estimated": tokens_out,
            "tokens_total_estimated": tokens_in + tokens_out,
            "estimate_source": source,
            "backend": ai_readiness.backend,
            "model": ai_readiness.model,
            "billing_note": ai_readiness.billing_note,
            "github_token_configured": bool(self._token),
        }


def _encode_cursor(page: int | None, covered_from: str | None) -> str:
    import json
    return json.dumps({"page": page, "covered_from": covered_from}, separators=(",", ":"))


def _resume_params(sync_row: dict[str, Any] | None, requested_since: str | None) -> tuple[str | None, int, str | None]:
    """Compute (effective_since, start_page, new_covered_from) for incremental resumable sync."""
    if not sync_row:
        return requested_since, 1, requested_since
    import json
    page = 1
    prev_covered: str | None = None
    raw_cur = sync_row.get("cursor")
    if raw_cur:
        try:
            obj = json.loads(raw_cur)
            if isinstance(obj, dict):
                if isinstance(obj.get("page"), int) and obj["page"] >= 1:
                    page = obj["page"]
                prev_covered = obj.get("covered_from")
        except (ValueError, TypeError):
            if str(raw_cur).isdigit():
                page = int(raw_cur)

    synced_until = sync_row.get("synced_until")
    # If a previous run was interrupted mid-pagination, resume at that page
    if page > 1:
        return prev_covered, page, prev_covered

    # Check if our previous sync already covered from <= requested_since
    already_covers_start = (
        prev_covered is None
        or (requested_since is not None and prev_covered <= requested_since)
    )
    if already_covers_start and synced_until:
        return synced_until, 1, prev_covered
    # Need an earlier window than previously synced
    new_covered = requested_since if (prev_covered is None or (requested_since and requested_since < prev_covered)) else prev_covered
    return requested_since, 1, new_covered


def build_review_graph(
    *,
    db: Database,
    repo_id: int,
    accounts: list[dict[str, str] | None],
    first: int,
    last: int,
    window: int = WINDOW,
) -> dict[str, Any]:
    """Build per-frame review edges (who reviewed or commented on whose PR in the 6-month window).

    Platform fact, never AI-inferred.
    """
    login_to_pid: dict[str, int] = {}
    for pid, acc in enumerate(accounts):
        if acc and acc.get("login"):
            login_to_pid[acc["login"].lower()] = pid

    prs = db.get_platform_items(repo_id, kind="pr")
    pr_author: dict[str, int] = {}
    pr_url: dict[str, str] = {}
    for pr in prs:
        ext = pr["external_id"]
        login = (pr.get("author_login") or "").lower()
        if login in login_to_pid:
            pr_author[ext] = login_to_pid[login]
        if pr.get("url"):
            pr_url[ext] = pr["url"]

    reviews = db.get_platform_items(repo_id, kind="review")
    comments = db.get_platform_items(repo_id, kind="comment")

    # (month_idx) -> list of (reviewer_pid, author_pid, url)
    events_by_month: dict[int, list[tuple[int, int, str]]] = collections.defaultdict(list)
    seen_pr_pair_month: set[tuple[int, int, int, str]] = set()

    for ev in reviews + comments:
        parent = ev.get("parent_id")
        if not parent or parent not in pr_author:
            continue
        author_pid = pr_author[parent]
        rev_login = (ev.get("author_login") or "").lower()
        reviewer_pid = login_to_pid.get(rev_login)
        if reviewer_pid is None or reviewer_pid == author_pid:
            continue
        ts = ev.get("created_at")
        if not ts or len(ts) < 7:
            continue
        m_idx = ym(ts[:10])
        if m_idx < first - window or m_idx > last:
            continue
        link = validate_https_url(ev.get("url")) or pr_url.get(parent)
        if not link:
            continue
        dedup = (m_idx, reviewer_pid, author_pid, parent)
        if dedup in seen_pr_pair_month:
            continue
        seen_pr_pair_month.add(dedup)
        events_by_month[m_idx].append((reviewer_pid, author_pid, link))

    frame_reviews: list[list[list[Any]]] = []
    for m in range(first, last + 1):
        pair_counts: collections.Counter[tuple[int, int]] = collections.Counter()
        pair_links: dict[tuple[int, int], list[str]] = collections.defaultdict(list)
        for mm in range(m - window + 1, m + 1):
            for rev_pid, auth_pid, link in events_by_month.get(mm, []):
                key = (rev_pid, auth_pid)
                pair_counts[key] += 1
                if link not in pair_links[key] and len(pair_links[key]) < 3:
                    pair_links[key].append(link)
        edges = [
            [rev_pid, auth_pid, cnt, pair_links[(rev_pid, auth_pid)]]
            for (rev_pid, auth_pid), cnt in sorted(pair_counts.items())
        ]
        frame_reviews.append(edges)

    return {"frames": frame_reviews}
