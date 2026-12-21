"""Snapshot schema validation and atomic gzipped persistence."""

from __future__ import annotations

import gzip
import json
import os
import re
from pathlib import Path
from typing import Any

from gitlore import SCHEMA_MAJOR
from gitlore.security import validate_https_url


class SnapshotValidationError(ValueError):
    """Raised when a snapshot fails schema validation before writing."""


_SEMVER_MM_RE = re.compile(r"^(\d+)\.(\d+)$")


def validate_snapshot(data: dict[str, Any]) -> None:
    """Validate snapshot document against docs/snapshot.md (Schema v1.0)."""
    if not isinstance(data, dict):
        raise SnapshotValidationError("Snapshot root must be an object.")

    required_top = ("meta", "repo", "start", "window", "first", "last", "people", "areas", "commits", "frames", "files", "releases")
    for k in required_top:
        if k not in data:
            raise SnapshotValidationError(f"Missing required snapshot field: {k!r}.")

    meta = data["meta"]
    if not isinstance(meta, dict):
        raise SnapshotValidationError("meta must be an object.")
    sv = meta.get("schema_version")
    if not isinstance(sv, str) or not _SEMVER_MM_RE.match(sv):
        raise SnapshotValidationError(f"Invalid meta.schema_version: {sv!r}.")
    major = int(sv.split(".", 1)[0])
    if major != SCHEMA_MAJOR:
        raise SnapshotValidationError(f"Unsupported snapshot schema major version: {major}.")

    req_type = meta.get("type")
    if req_type not in ("git", "ai"):
        raise SnapshotValidationError(f"meta.type must be 'git' or 'ai', got {req_type!r}.")

    for req_meta in ("app_version", "request_id", "head_sha", "generated_at", "clone_url", "period"):
        if req_meta not in meta:
            raise SnapshotValidationError(f"Missing required meta field: {req_meta!r}.")

    web_url = meta.get("web_url")
    if web_url is not None and not validate_https_url(web_url):
        raise SnapshotValidationError(f"meta.web_url must be a valid https:// URL, got {web_url!r}.")

    people = data["people"]
    areas = data["areas"]
    commits = data["commits"]
    frames = data["frames"]
    files = data["files"]
    releases = data["releases"]

    if not all(isinstance(x, list) for x in (people, areas, commits, frames, files, releases)):
        raise SnapshotValidationError("people, areas, commits, frames, files, releases must be lists.")

    n_people = len(people)
    n_areas = len(areas)
    n_files = len(files)

    if frames:
        expected_frames = int(data["last"]) - int(data["first"]) + 1
        if len(frames) != expected_frames:
            raise SnapshotValidationError(
                f"frames length ({len(frames)}) does not match last - first + 1 ({expected_frames})."
            )
        if not (0 <= int(data["start"]) < len(frames)):
            raise SnapshotValidationError(f"start index {data['start']} out of bounds for {len(frames)} frames.")

    for i, c in enumerate(commits):
        if not isinstance(c, list) or len(c) != 5:
            raise SnapshotValidationError(f"commits[{i}] must be a 5-element list.")
        pid = c[1]
        if not isinstance(pid, int) or not (0 <= pid < n_people):
            raise SnapshotValidationError(f"commits[{i}] person index {pid} out of bounds.")
        for aid in c[2]:
            if not isinstance(aid, int) or not (0 <= aid < n_areas):
                raise SnapshotValidationError(f"commits[{i}] area index {aid} out of bounds.")

    for fi, fr in enumerate(frames):
        if not isinstance(fr, dict) or not all(k in fr for k in ("e", "d", "cd")):
            raise SnapshotValidationError(f"frames[{fi}] missing e/d/cd.")
        for e in fr["e"]:
            if len(e) != 5:
                raise SnapshotValidationError(f"frames[{fi}] edge must have 5 elements.")
            a, b = e[0], e[1]
            if not (0 <= a < n_people and 0 <= b < n_people):
                raise SnapshotValidationError(f"frames[{fi}] edge person index out of bounds.")
            for fid in e[4]:
                if not (0 <= fid < n_files):
                    raise SnapshotValidationError(f"frames[{fi}] edge file index {fid} out of bounds.")

    # Product rule: Git snapshots must never contain platform accounts/profile links or AI threads
    if req_type == "git":
        for forbidden in ("accounts", "reviews", "threads"):
            if data.get(forbidden) is not None:
                raise SnapshotValidationError(f"Git snapshot must not include {forbidden!r}.")
    else:
        accounts = data.get("accounts")
        if accounts is not None:
            if not isinstance(accounts, list) or len(accounts) != n_people:
                raise SnapshotValidationError("accounts must align 1:1 with people.")
            for acc in accounts:
                if acc is not None:
                    if not isinstance(acc, dict) or not validate_https_url(acc.get("profile_url")):
                        raise SnapshotValidationError(f"Invalid account profile_url: {acc!r}.")
        threads = data.get("threads") or []
        if not isinstance(threads, list):
            raise SnapshotValidationError("threads must be a list.")
        for th in threads:
            if not validate_https_url(th.get("url")):
                raise SnapshotValidationError(f"Invalid thread URL: {th.get('url')!r}.")
            dec = th.get("decision")
            if dec and dec.get("has_decision"):
                sources = dec.get("sources") or []
                if not sources:
                    raise SnapshotValidationError(f"Decision in thread {th.get('id')} has no source links.")
                for src in sources:
                    if not validate_https_url(src.get("url")):
                        raise SnapshotValidationError(f"Decision source URL is invalid: {src!r}.")


def write_snapshot_atomic(snapshot_path: Path, data: dict[str, Any]) -> None:
    """Validate and atomically write a gzipped snapshot JSON file."""
    validate_snapshot(data)
    snapshot_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = snapshot_path.parent / f".{snapshot_path.name}.{os.getpid()}.tmp"
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        with open(tmp_path, "wb") as raw:
            with gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz:
                gz.write(payload)
            raw.flush()
            os.fsync(raw.fileno())
        os.replace(tmp_path, snapshot_path)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise


def read_snapshot(snapshot_path: Path) -> dict[str, Any]:
    with gzip.open(snapshot_path, "rb") as gz:
        return json.loads(gz.read().decode("utf-8"))
