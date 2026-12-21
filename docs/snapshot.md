# Gitlore Snapshot Format (Schema v1.0)

A Gitlore snapshot is a single gzipped JSON document (`snapshot.json.gz`) written atomically once a request finishes. The map page fetches it in one request and operates entirely offline from that data.

## Versioning

- `meta.schema_version` uses `MAJOR.MINOR` (currently `"1.0"`).
- Breaking changes bump `MAJOR`. The map page checks the major version and refuses any snapshot with an unknown major version, explaining why.
- Additive optional fields bump `MINOR` and remain backward-compatible.

## Top-Level Fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `meta` | object | Yes | Provenance, period, versions, URLs, and optional AI summary metadata. |
| `repo` | string | Yes | Display repository identifier (`<owner>/<name>`). |
| `start` | integer | Yes | Default opening frame index (`0 <= start < len(frames)`). Last month if `>= 5` active people, else busiest month. |
| `window` | integer | Yes | Trailing window length in months (default `6`). |
| `first` | integer | Yes | First month index (`year * 12 + month - 1`). |
| `last` | integer | Yes | Last month index (`first + len(frames) - 1`). |
| `people` | array | Yes | Contributors ordered by descending commit count: `{ "n": name, "c": commits, "f": "YYYY-MM-DD", "l": "YYYY-MM-DD" }`. |
| `areas` | array of strings | Yes | Code area labels derived from path prefixes (or `.gitlore.yml`). |
| `commits` | array | Yes | Chronological commits: `[date, person_idx, [area_idx, ...], short_sha, subject]`. |
| `frames` | array | Yes | One entry per month from `first` to `last`: `{ "e": edges, "d": [[pid, deg], ...], "cd": [[pid, cdeg], ...] }`. Each edge is `[pid_a, pid_b, weight, shared_file_count, [file_idx, ...]]`. |
| `files` | array of strings | Yes | Referenced shared file paths indexed by `frames[*].e[*][4]`. |
| `releases` | array | Yes | Version tags: `[["YYYY-MM-DD", "v1.2.3"], ...]`. |
| `coauthors` | array | Optional | Pair-programming edges extracted from `Co-authored-by:` commit trailers: `[[month_idx, pid_a, pid_b, count], ...]`. Additive; does not alter base `commits`, `people`, or `frames`. |
| `accounts` | array | Full AI only | Aligned with `people` index: `{ "login": string, "profile_url": "https://..." }` or `null` when unmatched. Never present in Git-only snapshots. |
| `reviews` | object | Full AI only | Platform review interactions per frame: `{ "frames": [ [[reviewer_pid, author_pid, count, [pr_url, ...]], ...], ... ] }`. Platform fact, never AI-inferred. |
| `threads` | array | Full AI only | Analysed GitHub issues and pull requests with AI-extracted decisions and validated source comment links. |

## `meta` Object

```json
{
  "schema_version": "1.0",
  "app_version": "0.1.0",
  "request_id": "req_...",
  "type": "git",
  "period": { "from": "2020-04", "to": "2026-12" },
  "head_sha": "abcdef1234567890...",
  "default_branch": "master",
  "generated_at": "2026-12-21T09:00:00Z",
  "clone_url": "https://github.com/waku-org/nwaku",
  "web_url": "https://github.com/waku-org/nwaku",
  "forge": "github",
  "ai": null
}
```

For `type == "ai"`, `meta.ai` contains:

```json
{
  "backend": "claude_cli",
  "model": "default",
  "threads_total": 42,
  "threads_analyzed": 40,
  "threads_skipped": 2,
  "decisions_count": 19,
  "cached_count": 12
}
```

## `threads` Entries (Full AI only)

```json
{
  "id": "pr:1234",
  "kind": "pr",
  "number": 1234,
  "title": "Switch transport framing to v2",
  "url": "https://github.com/owner/repo/pull/1234",
  "author_login": "alice",
  "author_pid": 0,
  "closed_at": "2026-10-14T11:20:00Z",
  "month": 24321,
  "participant_pids": [0, 3, 5],
  "participant_logins": ["alice", "bob", "carol"],
  "areas": [2],
  "status": "ok",
  "decision": {
    "has_decision": true,
    "summary": "Adopted framing v2 as the default transport protocol with v1 fallback for one release.",
    "decided_by": [
      { "login": "alice", "pid": 0, "name": "Alice Smith" },
      { "login": "bob", "pid": 3, "name": "Bob Jones" }
    ],
    "disagreed_by": [],
    "sources": [
      {
        "comment_id": "ic_98765",
        "url": "https://github.com/owner/repo/pull/1234#issuecomment-98765",
        "author": "bob",
        "created_at": "2026-10-14T10:05:00Z"
      }
    ]
  }
}
```

## Validation Rules

Before any snapshot is written to disk, `gitlore.snapshot.validate_snapshot()` enforces:

1. `meta.schema_version` is a valid `MAJOR.MINOR` string matching the current major version (`1`).
2. `meta.type` is `"git"` or `"ai"`.
3. `meta.web_url`, if non-null, starts with `https://`.
4. `len(frames) == (last - first + 1)` when `frames` is non-empty, and `0 <= start < len(frames)`.
5. Every person index in `commits` and `frames` is within `0 .. len(people) - 1`.
6. Every area index in `commits` is within `0 .. len(areas) - 1`.
7. Every file index in `frames[*].e[*][4]` is within `0 .. len(files) - 1`.
8. For `type == "git"`, `accounts`, `reviews`, and `threads` MUST be omitted or null (no GitHub profile links in Git snapshots).
9. For `type == "ai"`, every `decision` with `has_decision == true` MUST have at least one source entry with a validated `https://` URL, and every profile URL in `accounts` MUST start with `https://`.
