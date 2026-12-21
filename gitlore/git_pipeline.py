"""Git extraction pipeline: bare mirror management, streaming git log, identity merging,
code area derivation (with optional .gitlore.yml override), collaboration graph, and co-authors."""

from __future__ import annotations

import collections
import itertools
import os
import re
import shutil
import subprocess
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import yaml

from gitlore import APP_VERSION, SCHEMA_VERSION
from gitlore.config import Config
from gitlore.db import utc_now
from gitlore.security import (
    ParsedRepoURL,
    check_host_address,
    safe_child_path,
    safe_git_env,
    sanitize_error,
)

WINDOW = 6

BOTS = {
    "copilot",
    "jenkins",
    "status-im-auto",
    "github-actions",
    "dependabot[bot]",
    "renovate[bot]",
}

NOISE_RE = re.compile(
    r"^(CHANGELOG\.md|README\.md|Makefile|\.gitmodules|.*\.lock|.*package-lock\.json|"
    r".*go\.sum|vendor/.*|node_modules/.*|\.github/.*|VERSION|.*\.env)$"
)

_COAUTHOR_RE = re.compile(r"^\s*(.+?)\s*<([^>]+)>\s*$")
_RELEASE_RE = re.compile(r"^v?\d+\.\d+(\.\d+)?$")
_YM_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")


class GitPipelineError(RuntimeError):
    """Raised when cloning, fetching, or reading a git repository fails."""


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c))
    return s.lower().strip()


def email_key(e: str) -> str:
    e = e.lower().strip()
    m = re.match(r"(?:(\d+)\+)?([^@]+)@users\.noreply\.github\.com", e)
    if m:
        return "gh:" + (m.group(1) or m.group(2))
    return "em:" + e


def is_bot(name: str, email: str) -> bool:
    return norm(name) in BOTS or "bot" in email.lower()


def ym(date_str: str) -> int:
    return int(date_str[:4]) * 12 + int(date_str[5:7]) - 1


def ym_str(month_idx: int) -> str:
    y, m = divmod(month_idx, 12)
    return f"{y:04d}-{m + 1:02d}"


def validate_period(period_from: str | None, period_to: str | None) -> tuple[str | None, str | None]:
    pf = period_from.strip() if period_from and period_from.strip() else None
    pt = period_to.strip() if period_to and period_to.strip() else None
    if pf and not _YM_RE.match(pf):
        raise ValueError(f"Invalid start month {pf!r}. Expected YYYY-MM.")
    if pt and not _YM_RE.match(pt):
        raise ValueError(f"Invalid end month {pt!r}. Expected YYYY-MM.")
    if pf and pt and pf > pt:
        raise ValueError(f"Start month ({pf}) must be before or equal to end month ({pt}).")
    return pf, pt


class UnionFind:
    def __init__(self) -> None:
        self.parent: dict[str, str] = {}

    def find(self, x: str) -> str:
        self.parent.setdefault(x, x)
        while self.parent[x] != x:
            self.parent[x] = self.parent[self.parent[x]]
            x = self.parent[x]
        return x

    def union(self, a: str, b: str) -> None:
        self.parent[self.find(a)] = self.find(b)


def best_name(cnt: collections.Counter[str]) -> str:
    """Prefer the most used name that looks like a full name (matches prototype)."""
    tot = sum(cnt.values())
    pool = [n for n, k in cnt.items() if k >= max(1, tot * 0.15)]
    return max(pool, key=lambda n: (" " in n, len(n), cnt[n]))


def derive_areas(
    touches: dict[str, int],
    *,
    share: float = 0.35,
    keep: int = 16,
    max_depth: int = 4,
    overrides: dict[str, str] | None = None,
) -> dict[str, str]:
    """Derive code areas from path prefixes (exact prototype algorithm) with optional .gitlore.yml overrides."""
    if not touches:
        return {}

    # Apply explicit overrides from .gitlore.yml (longest prefix match first)
    result: dict[str, str] = {}
    remaining: dict[str, int] = {}
    if overrides:
        sorted_rules = sorted(
            ((k.strip("/"), str(v).strip()) for k, v in overrides.items() if str(v).strip()),
            key=lambda kv: -len(kv[0]),
        )
        for path, count in touches.items():
            matched = None
            for prefix, label in sorted_rules:
                if prefix in ("", "(root)") and "/" not in path:
                    matched = label
                    break
                if prefix and (path == prefix or path.startswith(prefix + "/")):
                    matched = label
                    break
            if matched is not None:
                result[path] = matched
            else:
                remaining[path] = count
    else:
        remaining = dict(touches)

    if not remaining:
        return result

    total = sum(remaining.values())

    def key(path: str, d: int) -> str:
        parts = path.split("/")
        return "/".join(parts[:d]) if len(parts) > d else ("/".join(parts[:-1]) or "(root)")

    assign = {p: key(p, 1) for p in remaining}
    for d in range(2, max_depth + 1):
        size: collections.Counter[str] = collections.Counter()
        for p, a in assign.items():
            size[a] += remaining[p]
        big = {a for a, n in size.items() if n > share * total and a != "(root)"}
        if not big:
            break
        for p, a in assign.items():
            if a in big and len(p.split("/")) > d - 1:
                assign[p] = key(p, d)

    size = collections.Counter()
    for p, a in assign.items():
        size[a] += remaining[p]
    top = {a for a, _ in size.most_common(keep)}
    for p, a in assign.items():
        result[p] = a if a in top else "Other"
    return result


def parse_gitlore_yml(raw_text: str | None) -> tuple[dict[str, str] | None, list[re.Pattern[str]]]:
    """Safely parse optional .gitlore.yml configuration from a repository."""
    if not raw_text:
        return None, []
    try:
        doc = yaml.safe_load(raw_text)
    except yaml.YAMLError:
        return None, []
    if not isinstance(doc, dict):
        return None, []

    overrides: dict[str, str] | None = None
    raw_areas = doc.get("areas")
    if isinstance(raw_areas, dict):
        overrides = {
            str(k): str(v)
            for k, v in raw_areas.items()
            if isinstance(k, str) and isinstance(v, (str, int, float))
        }

    extra_noise: list[re.Pattern[str]] = []
    raw_ignore = doc.get("ignore")
    if isinstance(raw_ignore, list):
        for pat in raw_ignore[:50]:
            if isinstance(pat, str) and len(pat) <= 200:
                try:
                    extra_noise.append(re.compile(pat))
                except re.error:
                    continue
    return overrides, extra_noise


@dataclass
class MirrorResult:
    mirror_path: Path
    head_sha: str
    default_branch: str
    was_cloned: bool


def _dir_size_mb(path: Path) -> float:
    total = 0
    for root, _, filenames in os.walk(path):
        for fn in filenames:
            try:
                total += (Path(root) / fn).stat().st_size
            except OSError:
                pass
    return total / (1024 * 1024)


def _run_git(
    args: list[str],
    *,
    env: dict[str, str],
    timeout: int,
    secrets: tuple[str | None, ...] = (),
) -> subprocess.CompletedProcess[str]:
    try:
        proc = subprocess.run(
            [
                "git",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "http.followRedirects=false",
                *args,
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise GitPipelineError(f"Git command timed out after {timeout}s.") from exc
    except OSError as exc:
        raise GitPipelineError(f"Failed to execute git: {exc}") from exc

    if proc.returncode != 0:
        err = sanitize_error((proc.stderr or proc.stdout or "git error").strip(), secrets)
        raise GitPipelineError(f"git {args[0]} failed: {err[:500]}")
    return proc


def ensure_mirror(
    parsed: ParsedRepoURL,
    cfg: Config,
    *,
    progress_cb: Callable[[str, float], None] | None = None,
) -> MirrorResult:
    """Clone as a bare mirror on first use, or fetch updates on later use."""
    # Re-validate host DNS immediately before network activity to narrow TOCTOU window
    check_host_address(parsed.host, allow_private=cfg.allow_private_hosts)
    # Enforce strict containment under <data>/repos/<host>/<owner...>/<name>.git
    owner_parts = [p for p in parsed.owner.split("/") if p]
    mirror_path = safe_child_path(cfg.repos_dir, parsed.host, *owner_parts, f"{parsed.name}.git")
    env = safe_git_env(parsed, cfg.github_token)
    secrets = (cfg.github_token,)
    was_cloned = False

    if (mirror_path / "HEAD").exists():
        if progress_cb:
            progress_cb("fetching updates from remote", 0.12)
        _run_git(
            ["-C", str(mirror_path), "fetch", "--prune", "--tags", "origin"],
            env=env,
            timeout=cfg.git_timeout_sec,
            secrets=secrets,
        )
    else:
        if progress_cb:
            progress_cb("cloning bare mirror", 0.10)
        mirror_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_mirror = mirror_path.parent / f".{parsed.name}.{os.getpid()}.clone.tmp"
        if tmp_mirror.exists():
            shutil.rmtree(tmp_mirror, ignore_errors=True)
        try:
            _run_git(
                ["clone", "--mirror", "--", parsed.clone_url, str(tmp_mirror)],
                env=env,
                timeout=cfg.git_timeout_sec,
                secrets=secrets,
            )
            size_mb = _dir_size_mb(tmp_mirror)
            if size_mb > cfg.git_max_repo_mb:
                raise GitPipelineError(
                    f"Repository mirror ({size_mb:.0f} MB) exceeds configured size limit ({cfg.git_max_repo_mb} MB)."
                )
            if mirror_path.exists():
                shutil.rmtree(mirror_path, ignore_errors=True)
            os.replace(tmp_mirror, mirror_path)
            was_cloned = True
        except Exception:
            shutil.rmtree(tmp_mirror, ignore_errors=True)
            raise

    size_mb = _dir_size_mb(mirror_path)
    if size_mb > cfg.git_max_repo_mb:
        raise GitPipelineError(
            f"Repository mirror ({size_mb:.0f} MB) exceeds configured size limit ({cfg.git_max_repo_mb} MB)."
        )

    # Determine default branch & HEAD SHA
    sym = subprocess.run(
        ["git", "-C", str(mirror_path), "symbolic-ref", "--short", "HEAD"],
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
        check=False,
    )
    default_branch = sym.stdout.strip() if sym.returncode == 0 else "HEAD"
    rev = _run_git(
        ["-C", str(mirror_path), "rev-parse", "--verify", "HEAD"],
        env=env,
        timeout=30,
        secrets=secrets,
    )
    head_sha = rev.stdout.strip()
    return MirrorResult(
        mirror_path=mirror_path,
        head_sha=head_sha,
        default_branch=default_branch,
        was_cloned=was_cloned,
    )


def _read_gitlore_yml_from_mirror(mirror_path: Path, head_sha: str, env: dict[str, str]) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(mirror_path), "show", f"{head_sha}:.gitlore.yml"],
        capture_output=True,
        text=True,
        env=env,
        timeout=15,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout:
        return proc.stdout
    return None


def _read_releases_from_mirror(
    mirror_path: Path,
    env: dict[str, str],
    period_from: str | None = None,
    period_to: str | None = None,
) -> list[list[str]]:
    proc = subprocess.run(
        [
            "git",
            "-C",
            str(mirror_path),
            "for-each-ref",
            "--format=%(refname:short)|%(creatordate:short)",
            "refs/tags",
        ],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=False,
    )
    if proc.returncode != 0:
        return []
    rel: list[list[str]] = []
    for line in proc.stdout.splitlines():
        if "|" not in line:
            continue
        name, d = line.split("|", 1)
        if _RELEASE_RE.fullmatch(name) and d and len(d) >= 7:
            ym_d = d[:7]
            if period_from and ym_d < period_from:
                continue
            if period_to and ym_d > period_to:
                continue
            rel.append([d, name])
    rel.sort()
    return rel


def extract_from_commits(
    raw_commits: list[dict[str, Any]],
    *,
    repo_slug: str,
    releases: list[list[str]],
    area_overrides: dict[str, str] | None = None,
    extra_noise: list[re.Pattern[str]] | None = None,
    window: int = WINDOW,
) -> tuple[dict[str, Any], dict[int, dict[str, Any]]]:
    """Pure extraction engine from parsed commit dicts -> core snapshot body + author metadata.

    Preserves exact prototype rules for identity merging, area derivation, collaboration edges,
    degree counters, and opening month, while also returning author email/name maps for GitHub matching
    and additive co-author pair counts.
    """
    uf = UnionFind()
    commits: list[dict[str, Any]] = []
    for c in raw_commits:
        an = c["name"]
        ae = c["email"]
        if is_bot(an, ae):
            continue
        uf.union("n:" + norm(an), email_key(ae))
        commits.append(c)

    if not commits:
        raise GitPipelineError("No non-bot commits found in the selected period.")

    commits.sort(key=lambda c: c["date"])

    touch_counts: collections.Counter[str] = collections.Counter(
        f for c in commits for f in c["files"]
    )
    area_of = derive_areas(touch_counts, overrides=area_overrides)

    names: dict[str, collections.Counter[str]] = collections.defaultdict(collections.Counter)
    emails_by_pid: dict[str, set[str]] = collections.defaultdict(set)
    shas_by_pid: dict[str, list[str]] = collections.defaultdict(list)

    for c in commits:
        pid = uf.find("n:" + norm(c["name"]))
        c["pid"] = pid
        names[pid][c["name"]] += 1
        emails_by_pid[pid].add(c["email"].lower().strip())
        if len(shas_by_pid[pid]) < 10:
            shas_by_pid[pid].append(c["sha"])

    order = sorted(names, key=lambda p: -sum(names[p].values()))
    pidx = {p: i for i, p in enumerate(order)}

    people: list[dict[str, Any]] = []
    person_commits: dict[str, list[dict[str, Any]]] = collections.defaultdict(list)
    for c in commits:
        person_commits[c["pid"]].append(c)

    person_meta: dict[int, dict[str, Any]] = {}
    for p in order:
        cs = person_commits[p]
        idx = pidx[p]
        people.append(
            {
                "n": best_name(names[p]),
                "c": len(cs),
                "f": cs[0]["date"],
                "l": cs[-1]["date"],
            }
        )
        person_meta[idx] = {
            "emails": sorted(emails_by_pid[p]),
            "names": list(names[p].keys()),
            "sample_shas": shas_by_pid[p],
        }

    area_names: list[str] = []
    aidx: dict[str, int] = {}

    def aid(a: str) -> int:
        if a not in aidx:
            aidx[a] = len(area_names)
            area_names.append(a)
        return aidx[a]

    out_commits: list[list[Any]] = []
    coauthor_pairs: collections.Counter[tuple[int, int, int]] = collections.Counter()

    for c in commits:
        ars = sorted({aid(area_of[f]) for f in c["files"] if f in area_of})
        c["areas"] = ars
        subj = c["subj"] if len(c["subj"]) <= 72 else c["subj"][:71] + "…"
        p_i = pidx[c["pid"]]
        out_commits.append([c["date"], p_i, ars, c["sha"][:8], subj])

        # Record Co-authored-by pairs (additive; never modifies base people/commits/frames)
        if c.get("coauthors"):
            m_i = ym(c["date"])
            for co_name, co_email in c["coauthors"]:
                if is_bot(co_name, co_email):
                    continue
                # Match against known people via email or normalized name
                cand_keys = (email_key(co_email), "n:" + norm(co_name))
                other_pid = None
                for ck in cand_keys:
                    if ck in uf.parent:
                        root = uf.find(ck)
                        if root in pidx:
                            other_pid = pidx[root]
                            break
                if other_pid is not None and other_pid != p_i:
                    a, b = (p_i, other_pid) if p_i < other_pid else (other_pid, p_i)
                    coauthor_pairs[(m_i, a, b)] += 1

    first = ym(commits[0]["date"])
    last = ym(commits[-1]["date"])
    by_month: dict[int, list[dict[str, Any]]] = collections.defaultdict(list)
    for c in commits:
        by_month[ym(c["date"])].append(c)

    files_tab: list[str] = []
    fidx: dict[str, int] = {}

    def fid(f: str) -> int:
        if f not in fidx:
            fidx[f] = len(files_tab)
            files_tab.append(f)
        return fidx[f]

    def is_noise(f: str) -> bool:
        if NOISE_RE.match(f):
            return True
        if extra_noise:
            for pat in extra_noise:
                if pat.match(f):
                    return True
        return False

    frames: list[dict[str, Any]] = []
    partners: dict[int, set[int]] = collections.defaultdict(set)
    active: list[int] = []

    for m in range(first, last + 1):
        touch: dict[str, collections.Counter[int]] = collections.defaultdict(collections.Counter)
        active_set: set[int] = set()
        for mm in range(m - window + 1, m + 1):
            for c in by_month.get(mm, []):
                pi = pidx[c["pid"]]
                active_set.add(pi)
                if len(c["files"]) > 40:
                    continue
                for f in c["files"]:
                    if not is_noise(f):
                        touch[f][pi] += 1
        active.append(len(active_set))

        pair: collections.Counter[tuple[int, int]] = collections.Counter()
        pair_files: dict[tuple[int, int], collections.Counter[str]] = collections.defaultdict(
            collections.Counter
        )
        for f, cnt in touch.items():
            if len(cnt) < 2 or len(cnt) > 6:
                continue
            for a, b in itertools.combinations(sorted(cnt), 2):
                w = min(cnt[a], cnt[b])
                pair[(a, b)] += w
                pair_files[(a, b)][f] += w

        per: dict[int, list[tuple[int, int, int]]] = collections.defaultdict(list)
        for (a, b), w in pair.items():
            if w >= 2:
                per[a].append((w, a, b))
                per[b].append((w, a, b))

        keep: set[tuple[int, int]] = set()
        for _, lst in per.items():
            for w, a, b in sorted(lst, reverse=True)[:4]:
                keep.add((a, b))

        edges = []
        for a, b in sorted(keep):
            top = [fid(f) for f, _ in pair_files[(a, b)].most_common(2)]
            edges.append([a, b, pair[(a, b)], len(pair_files[(a, b)]), top])

        deg: collections.Counter[int] = collections.Counter()
        for (a, b), w in pair.items():
            if w >= 2:
                deg[a] += 1
                deg[b] += 1
                partners[a].add(b)
                partners[b].add(a)

        frames.append(
            {
                "e": edges,
                "d": sorted(deg.items()),
                "cd": sorted((p, len(v)) for p, v in partners.items()),
            }
        )

    start = len(active) - 1 if active[-1] >= 5 else max(range(len(active)), key=lambda i: active[i])

    coauthors_out = [
        [m_i, a, b, cnt] for (m_i, a, b), cnt in sorted(coauthor_pairs.items())
    ]

    core = {
        "repo": repo_slug,
        "start": start,
        "window": window,
        "first": first,
        "last": last,
        "people": people,
        "areas": area_names,
        "commits": out_commits,
        "frames": frames,
        "files": files_tab,
        "releases": releases,
    }
    if coauthors_out:
        core["coauthors"] = coauthors_out
    return core, person_meta


def stream_git_log(
    mirror_path: Path,
    *,
    env: dict[str, str],
    timeout: int,
    period_from: str | None = None,
    period_to: str | None = None,
) -> list[dict[str, Any]]:
    """Stream git log line-by-line from a bare mirror without loading raw log text into memory."""
    cmd = [
        "git",
        "-c",
        "core.hooksPath=/dev/null",
        "-C",
        str(mirror_path),
        "log",
        "--no-merges",
        "--format=@@%H|%aN|%aE|%ad|%(trailers:key=Co-authored-by,valueonly=true,separator=%x1f)|%s",
        "--date=short",
        "--name-only",
        "HEAD",
    ]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
    )
    assert proc.stdout is not None
    assert proc.stderr is not None

    commits: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    include_cur = False

    try:
        for raw_line in proc.stdout:
            line = raw_line.rstrip("\r\n")
            if line.startswith("@@"):
                parts = line[2:].split("|", 5)
                if len(parts) < 6:
                    cur = None
                    include_cur = False
                    continue
                sha, an, ae, ad, trailers_raw, subj = parts
                ym_d = ad[:7]
                in_period = True
                if period_from and ym_d < period_from:
                    in_period = False
                if period_to and ym_d > period_to:
                    in_period = False
                if not in_period or is_bot(an, ae):
                    cur = None
                    include_cur = False
                    continue
                coauthors: list[tuple[str, str]] = []
                if trailers_raw.strip():
                    for piece in trailers_raw.split("\x1f"):
                        m = _COAUTHOR_RE.match(piece.strip())
                        if m:
                            coauthors.append((m.group(1).strip(), m.group(2).strip()))
                cur = {
                    "sha": sha,
                    "name": an,
                    "email": ae,
                    "date": ad,
                    "subj": subj,
                    "files": [],
                    "coauthors": coauthors,
                }
                commits.append(cur)
                include_cur = True
            elif line and include_cur and cur is not None:
                cur["files"].append(line)
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        proc.kill()
        proc.wait()
        raise GitPipelineError(f"Reading git history timed out after {timeout}s.") from exc

    if proc.returncode != 0:
        err = proc.stderr.read().strip()
        raise GitPipelineError(f"git log failed: {err[:500]}")

    return commits


def run_git_pipeline(
    *,
    request_id: str,
    req_type: str,
    parsed: ParsedRepoURL,
    cfg: Config,
    period_from: str | None = None,
    period_to: str | None = None,
    progress_cb: Callable[[str, float, str | None], None] | None = None,
) -> tuple[dict[str, Any], MirrorResult, dict[int, dict[str, Any]]]:
    """Run the full Git extraction pipeline and return (snapshot_dict, mirror_result, person_meta)."""
    def report(step: str, pct: float, sha: str | None = None) -> None:
        if progress_cb:
            progress_cb(step, pct, sha)

    mirror = ensure_mirror(
        parsed,
        cfg,
        progress_cb=lambda s, p: report(s, p, None),
    )
    report("reading commit history", 0.35, mirror.head_sha)

    env = safe_git_env(parsed, cfg.github_token)
    yml_raw = _read_gitlore_yml_from_mirror(mirror.mirror_path, mirror.head_sha, env)
    area_overrides, extra_noise = parse_gitlore_yml(yml_raw)

    raw_commits = stream_git_log(
        mirror.mirror_path,
        env=env,
        timeout=cfg.git_timeout_sec,
        period_from=period_from,
        period_to=period_to,
    )

    report("computing collaboration graph", 0.65, mirror.head_sha)
    releases = _read_releases_from_mirror(
        mirror.mirror_path,
        env,
        period_from=period_from,
        period_to=period_to,
    )

    core, person_meta = extract_from_commits(
        raw_commits,
        repo_slug=parsed.repo_slug,
        releases=releases,
        area_overrides=area_overrides,
        extra_noise=extra_noise,
    )

    actual_from = period_from or ym_str(core["first"])
    actual_to = period_to or ym_str(core["last"])

    snapshot: dict[str, Any] = {
        "meta": {
            "schema_version": SCHEMA_VERSION,
            "app_version": APP_VERSION,
            "request_id": request_id,
            "type": req_type,
            "period": {"from": actual_from, "to": actual_to},
            "head_sha": mirror.head_sha,
            "default_branch": mirror.default_branch,
            "generated_at": utc_now(),
            "clone_url": parsed.normalized_url,
            "web_url": parsed.web_url,
            "forge": parsed.forge,
            "ai": None,
        },
        **core,
    }
    return snapshot, mirror, person_meta
