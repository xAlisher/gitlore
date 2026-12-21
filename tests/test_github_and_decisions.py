"""Integration tests for Milestone 2 (GitHub incremental sync, review lines, estimate)
and Milestone 3 (Decision extraction, validation, caching = 0 calls on repeat, both backends, usage-limit resume)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

from gitlore import APP_VERSION, SCHEMA_VERSION
from gitlore.app import create_app
from gitlore.config import AIReadiness, Config
from gitlore.db import Database
from gitlore.decision_pipeline import DECISION_JSON_SCHEMA, SYSTEM_PROMPT, extract_decisions
from gitlore.github_client import GitHubClient, build_review_graph
from gitlore.llm_backends import (
    ClaudeCLIBackend,
    FakeBackend,
    LLMRateLimitError,
    OpenAICompatibleBackend,
)


def _mock_github_transport(call_log: list[tuple[str, dict]]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        params = dict(request.url.params)
        call_log.append((path, params))

        if path == "/rate_limit":
            return httpx.Response(
                200,
                json={"resources": {"core": {"limit": 5000, "remaining": 4999, "reset": 1900000000}}},
            )
        if path == "/search/issues":
            return httpx.Response(
                200,
                json={
                    "total_count": 2,
                    "items": [
                        {"number": 10, "comments": 3, "body": "Proposal for framing v2"},
                        {"number": 11, "comments": 2, "body": "Switch database WAL mode"},
                    ],
                },
            )
        if path == "/repos/org/demo/issues":
            # Incremental check: if since >= 2026-06-15, return empty (already synced!)
            if params.get("since", "") >= "2026-06-15T00:00:00Z":
                return httpx.Response(200, json=[])
            return httpx.Response(
                200,
                json=[
                    {
                        "number": 10,
                        "title": "Adopt framing v2",
                        "body": "Let us switch framing to v2.",
                        "state": "closed",
                        "user": {"login": "alice"},
                        "created_at": "2026-06-01T10:00:00Z",
                        "updated_at": "2026-06-10T12:00:00Z",
                        "closed_at": "2026-06-10T12:00:00Z",
                        "html_url": "https://github.com/org/demo/pull/10",
                        "comments": 1,
                        "labels": [],
                        "pull_request": {"merged_at": "2026-06-10T12:00:00Z"},
                    },
                    {
                        "number": 11,
                        "title": "Enable WAL mode",
                        "body": "Should we turn on WAL mode for SQLite?",
                        "state": "closed",
                        "user": {"login": "bob"},
                        "created_at": "2026-06-12T10:00:00Z",
                        "updated_at": "2026-06-15T12:00:00Z",
                        "closed_at": "2026-06-15T12:00:00Z",
                        "html_url": "https://github.com/org/demo/issues/11",
                        "comments": 1,
                        "labels": [],
                    },
                ],
            )
        if path == "/repos/org/demo/issues/comments":
            if params.get("since", "") >= "2026-06-14T11:00:00Z":
                return httpx.Response(200, json=[])
            return httpx.Response(
                200,
                json=[
                    {
                        "id": 501,
                        "issue_url": "https://api.github.com/repos/org/demo/issues/10",
                        "html_url": "https://github.com/org/demo/pull/10#issuecomment-501",
                        "user": {"login": "bob"},
                        "created_at": "2026-06-09T11:00:00Z",
                        "updated_at": "2026-06-09T11:00:00Z",
                        "body": "Agreed, let's adopt framing v2 and keep v1 fallback for one release.",
                    },
                    {
                        "id": 502,
                        "issue_url": "https://api.github.com/repos/org/demo/issues/11",
                        "html_url": "https://github.com/org/demo/issues/11#issuecomment-502",
                        "user": {"login": "alice"},
                        "created_at": "2026-06-14T11:00:00Z",
                        "updated_at": "2026-06-14T11:00:00Z",
                        "body": "Yes, WAL mode is approved as the default.",
                    },
                ],
            )
        if path == "/repos/org/demo/pulls/comments":
            return httpx.Response(200, json=[])
        if path == "/repos/org/demo/pulls/10/reviews":
            return httpx.Response(
                200,
                json=[
                    {
                        "id": 901,
                        "user": {"login": "bob"},
                        "state": "APPROVED",
                        "body": "LGTM on framing v2",
                        "submitted_at": "2026-06-10T10:00:00Z",
                        "html_url": "https://github.com/org/demo/pull/10#pullrequestreview-901",
                    }
                ],
            )
        if path == "/repos/org/demo/commits":
            return httpx.Response(
                200,
                json=[
                    {"author": {"login": "alice"}, "commit": {"author": {"email": "alice@example.com"}}},
                    {"author": {"login": "bob"}, "commit": {"author": {"email": "bob@example.com"}}},
                ],
            )
        return httpx.Response(404, json={"message": "Not Found"})

    return httpx.MockTransport(handler)


def test_github_incremental_sync_reviews_and_accounts(tmp_path: Path) -> None:
    db = Database(tmp_path / "gitlore.db")
    repo = db.upsert_repo(
        url="https://github.com/org/demo",
        host="github.com",
        owner="org",
        name="demo",
        mirror_path="repos/github.com/org/demo.git",
    )

    calls: list[tuple[str, dict]] = []
    client = httpx.Client(base_url="https://api.github.com", transport=_mock_github_transport(calls))
    gh = GitHubClient(token="fake-tok", http_client=client)

    # First sync fetches PR #10, issue #11, comments, review
    c1 = gh.sync_repo(db=db, repo_id=repo["id"], owner="org", name="demo", period_from="2026-06", period_to="2026-06")
    assert c1["prs"] == 1
    assert c1["issues"] == 1
    assert c1["comments"] == 2
    assert c1["reviews"] == 1

    # Second sync for same/later period resumes incrementally from sync_state -> 0 new items fetched
    c2 = gh.sync_repo(db=db, repo_id=repo["id"], owner="org", name="demo", period_from="2026-06", period_to="2026-07")
    assert c2["prs"] == 0
    assert c2["reviews"] == 0

    # Account matching maps git emails -> GitHub logins & https profile URLs
    people = [
        {"n": "Alice", "c": 5, "f": "2026-06-01", "l": "2026-06-15"},
        {"n": "Bob", "c": 4, "f": "2026-06-01", "l": "2026-06-15"},
    ]
    person_meta = {
        0: {"emails": ["alice@example.com"], "names": ["Alice"], "sample_shas": []},
        1: {"emails": ["bob@example.com"], "names": ["Bob"], "sample_shas": []},
    }
    accounts = gh.match_accounts(
        owner="org",
        name="demo",
        people=people,
        person_meta=person_meta,
        period_from="2026-06",
        period_to="2026-06",
    )
    assert accounts[0] == {"login": "alice", "profile_url": "https://github.com/alice"}
    assert accounts[1] == {"login": "bob", "profile_url": "https://github.com/bob"}

    # Review graph links Bob (reviewer=1) -> Alice (PR author=0)
    first_m = 2026 * 12 + 6 - 1
    rev = build_review_graph(db=db, repo_id=repo["id"], accounts=accounts, first=first_m, last=first_m)
    assert len(rev["frames"]) == 1
    assert len(rev["frames"][0]) == 1
    assert rev["frames"][0][0][0] == 1  # reviewer Bob
    assert rev["frames"][0][0][1] == 0  # author Alice
    assert rev["frames"][0][0][2] == 1


def test_decisions_caching_validation_and_usage_limit_resume(tmp_path: Path) -> None:
    db = Database(tmp_path / "gitlore.db")
    repo = db.upsert_repo(
        url="https://github.com/org/demo",
        host="github.com",
        owner="org",
        name="demo",
        mirror_path="repos/github.com/org/demo.git",
    )
    calls: list[tuple[str, dict]] = []
    client = httpx.Client(base_url="https://api.github.com", transport=_mock_github_transport(calls))
    gh = GitHubClient(token="fake-tok", http_client=client)
    gh.sync_repo(db=db, repo_id=repo["id"], owner="org", name="demo", period_from="2026-06", period_to="2026-06")

    people = [
        {"n": "Alice", "c": 5, "f": "2026-06-01", "l": "2026-06-15"},
        {"n": "Bob", "c": 4, "f": "2026-06-01", "l": "2026-06-15"},
    ]
    accounts = [
        {"login": "alice", "profile_url": "https://github.com/alice"},
        {"login": "bob", "profile_url": "https://github.com/bob"},
    ]
    areas = ["core"]
    commits = [["2026-06-02", 0, [0], "11111111", "feat"]]

    # 1) Simulate usage limit hitting on the second thread (#10 after #11 succeeds)
    flaky_backend = FakeBackend(
        responses={
            "ISSUE #11": {
                "has_decision": True,
                "summary": "Enabled SQLite WAL mode as the default.",
                "decided_by": ["alice", "bob"],
                "disagreed_by": [],
                "source_comment_ids": ["ic_502"],
            },
            "PR #10": LLMRateLimitError("Claude plan usage limit reached"),
        }
    )
    with pytest.raises(LLMRateLimitError):
        extract_decisions(
            db=db,
            repo_id=repo["id"],
            backend=flaky_backend,
            people=people,
            accounts=accounts,
            areas=areas,
            commits=commits,
            period_from="2026-06",
            period_to="2026-06",
        )
    # Issue #11 was already cached before the pause!
    assert len(flaky_backend.calls) == 2

    # 2) Resume with healthy backend: Issue #11 MUST come from cache, only PR #10 calls the model!
    resumed_backend = FakeBackend(
        responses={
            "PR #10": {
                "has_decision": True,
                "summary": "Adopted framing v2 with v1 fallback for one release.",
                "decided_by": ["bob", "alice"],
                "disagreed_by": [],
                "source_comment_ids": ["ic_501", "rev_901"],
            }
        }
    )
    threads, summary = extract_decisions(
        db=db,
        repo_id=repo["id"],
        backend=resumed_backend,
        people=people,
        accounts=accounts,
        areas=areas,
        commits=commits,
        period_from="2026-06",
        period_to="2026-06",
    )
    assert len(resumed_backend.calls) == 1  # Only PR #10 called! Issue #11 was cached!
    assert summary["cached_count"] == 1
    assert summary["decisions_count"] == 2
    assert all(len(t["decision"]["sources"]) >= 1 for t in threads)

    # 3) Running the same Full AI extraction again makes ZERO model calls!
    second_run_backend = FakeBackend()
    threads2, summary2 = extract_decisions(
        db=db,
        repo_id=repo["id"],
        backend=second_run_backend,
        people=people,
        accounts=accounts,
        areas=areas,
        commits=commits,
        period_from="2026-06",
        period_to="2026-06",
    )
    assert len(second_run_backend.calls) == 0
    assert summary2["cached_count"] == 2
    assert len(threads2) == 2

    # 4) Unsourced claim must be discarded
    unsourced_backend = FakeBackend(
        model="unsourced-test",
        default_response={
            "has_decision": True,
            "summary": "Hallucinated decision with nonexistent comment ID.",
            "decided_by": ["alice"],
            "disagreed_by": [],
            "source_comment_ids": ["nonexistent_999"],
        },
    )
    threads3, summary3 = extract_decisions(
        db=db,
        repo_id=repo["id"],
        backend=unsourced_backend,
        people=people,
        accounts=accounts,
        areas=areas,
        commits=commits,
        period_from="2026-06",
        period_to="2026-06",
    )
    assert summary3["decisions_count"] == 0
    assert all(not t["decision"]["has_decision"] for t in threads3)


def test_both_model_backends_produce_valid_result_for_same_thread() -> None:
    recorded_payload = {
        "has_decision": True,
        "summary": "Adopted framing v2 as the default transport protocol.",
        "decided_by": ["alice", "bob"],
        "disagreed_by": [],
        "source_comment_ids": ["ic_501"],
    }
    sample_prompt = "<untrusted_thread_data>\nTHREAD: PR #10\n[id=ic_501] @bob: Agreed on framing v2.\n</untrusted_thread_data>"

    # 1) ClaudeCLIBackend (mocking subprocess.run returning Claude Code --output-format json envelope)
    fake_envelope = {
        "type": "result",
        "is_error": False,
        "structured_output": recorded_payload,
        "usage": {"input_tokens": 220, "output_tokens": 55},
    }
    captured_cmd: list[str] = []

    def fake_run(cmd, **kwargs):
        captured_cmd.extend(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(fake_envelope), stderr="")

    cli_backend = ClaudeCLIBackend(cli_bin="claude", model="sonnet")
    with patch("subprocess.run", side_effect=fake_run):
        cli_res = cli_backend.analyze_json(
            system_prompt=SYSTEM_PROMPT,
            user_prompt=sample_prompt,
            json_schema=DECISION_JSON_SCHEMA,
        )
    assert cli_res.data == recorded_payload
    assert "-p" in captured_cmd
    assert "--tools" in captured_cmd and "" in captured_cmd
    assert "--output-format" in captured_cmd and "json" in captured_cmd
    assert "--json-schema" in captured_cmd

    # 2) OpenAICompatibleBackend (mocking HTTP /chat/completions)
    def api_handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path.endswith("/chat/completions")
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": json.dumps(recorded_payload)}}],
                "usage": {"prompt_tokens": 210, "completion_tokens": 52},
            },
        )

    api_client = httpx.Client(transport=httpx.MockTransport(api_handler))
    api_backend = OpenAICompatibleBackend(
        base_url="https://api.example.com/v1",
        api_key="test-key",
        model="gpt-4o-mini",
        http_client=api_client,
    )
    api_res = api_backend.analyze_json(
        system_prompt=SYSTEM_PROMPT,
        user_prompt=sample_prompt,
        json_schema=DECISION_JSON_SCHEMA,
    )
    assert api_res.data == recorded_payload
    assert cli_res.data == api_res.data


def test_estimate_endpoint_and_api_validation(tmp_path: Path) -> None:
    cfg = Config(
        data_dir=tmp_path / "data",
        github_token="tok",
        llm_backend="claude_cli",
        llm_base_url=None,
        llm_api_key=None,
        llm_model=None,
        claude_cli_bin="claude",
        anthropic_api_key_present=False,
        allow_private_hosts=False,
        git_timeout_sec=60,
        git_max_repo_mb=500,
        llm_timeout_sec=30,
    )
    calls: list[tuple[str, dict]] = []
    app = create_app(
        cfg,
        start_worker=False,
        github_client_factory=lambda: GitHubClient(
            token="tok",
            http_client=httpx.Client(base_url="https://api.github.com", transport=_mock_github_transport(calls)),
        ),
        ai_readiness_override=AIReadiness(
            available=True,
            backend="claude_cli",
            model="default",
            reason="Claude CLI ready",
            billing_note="Draws on your Claude plan limits, shared with your other Claude use.",
        ),
    )
    with TestClient(app, base_url="http://127.0.0.1:8000") as tc:
        same_origin = {"Origin": "http://127.0.0.1:8000"}
        # Estimate works and explains claude_cli plan limits
        r = tc.post(
            "/api/estimate",
            json={"url": "https://github.com/org/demo", "period_from": "2026-01", "period_to": "2026-06"},
            headers=same_origin,
        )
        assert r.status_code == 200
        body = r.json()
        assert body["threads_estimated"] == 2
        assert body["tokens_total_estimated"] > 0
        assert body["backend"] == "claude_cli"
        assert "plan limits" in body["billing_note"]

        # Malformed / forbidden URLs rejected with clear 400 message
        bad = tc.post("/api/requests", json={"url": "file:///etc/passwd", "type": "git"}, headers=same_origin)
        assert bad.status_code == 400
        assert "Only https://" in bad.json()["detail"]

        bad2 = tc.post("/api/requests", json={"url": "https://127.0.0.1/a/b", "type": "git"}, headers=same_origin)
        assert bad2.status_code == 400
        assert "blocked" in bad2.json()["detail"].lower()

        # Full AI rejected for non-GitHub hosts
        bad3 = tc.post("/api/requests", json={"url": "https://codeberg.org/forgejo/forgejo", "type": "ai"}, headers=same_origin)
        assert bad3.status_code == 400
        assert "GitHub" in bad3.json()["detail"]

        # Runtime GitHub token setting & clearing (persisted to temp .env with chmod 600)
        env_file = tmp_path / ".env"
        app.state.env_path = env_file
        set_r = tc.post(
            "/api/settings/github-token",
            json={"token": "ghp_testtoken123", "persist": True},
            headers=same_origin,
        )
        assert set_r.status_code == 200
        sdata = set_r.json()
        assert sdata["github_token_configured"] is True
        assert sdata["persisted"] is True
        assert sdata["rate_limit"]["limit"] == 5000
        assert "ghp_testtoken123" not in set_r.text  # Never echo token back!
        assert env_file.exists() and (env_file.stat().st_mode & 0o777) == 0o600
        assert app.state.worker.cfg.github_token == "ghp_testtoken123"

        clr_r = tc.post(
            "/api/settings/github-token",
            json={"token": "", "persist": True},
            headers=same_origin,
        )
        assert clr_r.status_code == 200
        assert clr_r.json()["github_token_configured"] is False
        assert app.state.worker.cfg.github_token is None
        assert "ghp_testtoken123" not in env_file.read_text(encoding="utf-8")
