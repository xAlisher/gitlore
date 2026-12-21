"""Tests for snapshot schema validation, atomic writes, DB persistence, restart recovery, and delete cleanup."""

from __future__ import annotations

from pathlib import Path

import pytest

from gitlore import APP_VERSION, SCHEMA_VERSION
from gitlore.db import Database
from gitlore.snapshot import SnapshotValidationError, read_snapshot, validate_snapshot, write_snapshot_atomic


def _valid_git_snapshot() -> dict:
    return {
        "meta": {
            "schema_version": SCHEMA_VERSION,
            "app_version": APP_VERSION,
            "request_id": "req123",
            "type": "git",
            "period": {"from": "2026-01", "to": "2026-01"},
            "head_sha": "abcdef12",
            "default_branch": "main",
            "generated_at": "2026-12-21T00:00:00Z",
            "clone_url": "https://github.com/org/repo",
            "web_url": "https://github.com/org/repo",
            "forge": "github",
            "ai": None,
        },
        "repo": "org/repo",
        "start": 0,
        "window": 6,
        "first": 24312,
        "last": 24312,
        "people": [{"n": "Alice", "c": 1, "f": "2026-01-02", "l": "2026-01-02"}],
        "areas": ["src"],
        "commits": [["2026-01-02", 0, [0], "abcdef12", "hello"]],
        "frames": [{"e": [], "d": [], "cd": []}],
        "files": [],
        "releases": [],
    }


def test_snapshot_atomic_write_and_read(tmp_path: Path) -> None:
    snap = _valid_git_snapshot()
    out = tmp_path / "snapshots" / "req123" / "snapshot.json.gz"
    write_snapshot_atomic(out, snap)
    assert out.exists()
    loaded = read_snapshot(out)
    assert loaded == snap
    # Ensure no lingering temp files
    assert list(out.parent.glob("*.tmp")) == []


def test_snapshot_validation_rules() -> None:
    # Bad major schema version
    s = _valid_git_snapshot()
    s["meta"]["schema_version"] = "2.0"
    with pytest.raises(SnapshotValidationError):
        validate_snapshot(s)

    # Git snapshot must NOT contain accounts/profile links
    s = _valid_git_snapshot()
    s["accounts"] = [{"login": "alice", "profile_url": "https://github.com/alice"}]
    with pytest.raises(SnapshotValidationError):
        validate_snapshot(s)

    # AI decision without source links must be rejected
    s = _valid_git_snapshot()
    s["meta"]["type"] = "ai"
    s["accounts"] = [{"login": "alice", "profile_url": "https://github.com/alice"}]
    s["threads"] = [
        {
            "id": "pr:1",
            "url": "https://github.com/org/repo/pull/1",
            "decision": {"has_decision": True, "summary": "No source", "sources": []},
        }
    ]
    with pytest.raises(SnapshotValidationError):
        validate_snapshot(s)


def test_db_restart_recovery_and_delete(tmp_path: Path) -> None:
    db = Database(tmp_path / "gitlore.db")
    repo = db.upsert_repo(
        url="https://github.com/org/repo",
        host="github.com",
        owner="org",
        name="repo",
        mirror_path="repos/github.com/org/repo.git",
    )
    req = db.create_request(
        repo_id=repo["id"],
        req_type="git",
        period_from=None,
        period_to=None,
        schema_version=SCHEMA_VERSION,
        app_version=APP_VERSION,
    )
    # Claim -> moves to running
    claimed = db.claim_next_queued()
    assert claimed is not None and claimed["id"] == req["id"]
    assert claimed["status"] == "running"

    # Simulate restart: running requests must go back to queued
    recovered = db.reset_interrupted_requests()
    assert recovered == 1
    reloaded = db.get_request(req["id"])
    assert reloaded is not None and reloaded["status"] == "queued"

    # Delete removes row
    deleted = db.delete_request(req["id"])
    assert deleted is not None
    assert db.get_request(req["id"]) is None
