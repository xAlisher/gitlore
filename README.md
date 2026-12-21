# Gitlore

Turn any git repository URL into an interactive, time-scrubbing map of who worked with whom, how code areas evolved, and—optionally for GitHub repositories—who reviewed whom and which decisions were made in discussions.

Gitlore runs locally on your own machine with no accounts, no database server, and no frontend build step. It visualises open data honestly: it never scores or ranks people, shows no leaderboards, separates git/platform facts from AI-inferred output, and requires every AI decision to link to its source comments.

## Features

- **Git mode (works with any git host — GitHub, GitLab, Codeberg, SSH):**
  - Zero AI or API key dependencies—only `git` and Python 3.12+.
  - Four synchronized views driven by one monthly timeline slider:
    - **Map:** 2D force-directed graph of contributors and code areas, with `6-month window` / `All time`, `Collaborators` / `Commits` sizing, `Labels`, `Co-authors` overlay, and single-node pinning.
    - **Storyline:** Time-flow ribbons tracing contributors across code-area swimlanes.
    - **Evolution:** Code area stacked/streamgraph, newcomer/continuing/returning cohorts, and code area coverage.
    - **Matrix:** Contributors × Code Areas and Contributors × Contributors views grouped by area.
  - Quick search (`/`), keyboard playback (`Space`, `←`/`→`), dark/light theme, and offline JSON snapshot export.
- **Full AI mode (optional, GitHub repositories):**
  - Incremental, resumable sync of PRs, issues, reviews, and comments.
  - PR review lines on the map (platform fact) and GitHub profile links.
  - Upfront thread & token estimate with explicit confirmation before any model call.
  - Content-hashed SQLite cache (`llm_cache`) so repeated runs make zero extra model calls, plus automatic pause/resume on usage or rate limits.
  - Searchable **Decisions** drawer and Full AI search across decisions, reviews, PRs/issues, and `@logins`.

## Quick Start

Requirements: **Python 3.12+** and **git**.

```bash
git clone https://github.com/xAlisher/gitlore.git
cd gitlore
./run.sh
```

On first run, `./run.sh` creates `.venv`, installs exact pinned dependencies from `requirements.txt`, initializes `./data/gitlore.db`, and starts the server at **http://127.0.0.1:8000**.

## Security Warning

**This self-hosted app has no login or user accounts.** By default it binds to `127.0.0.1:8000` (localhost only).

**Do not expose Gitlore directly to the internet** without placing it behind a reverse proxy that enforces authentication (such as Caddy, nginx, Tailscale, or Cloudflare Access).

**GitHub token storage:** If you save a GitHub token through the web UI with *"Remember across restarts"* checked, the token is stored on disk **in plain text** in the local gitignored `.env` file with owner-only permissions (`chmod 600`). Uncheck *"Remember across restarts"* to keep the token in memory for the current session only, or pass `GITHUB_TOKEN` via your shell environment. The token is never written to SQLite, snapshots, or logs.

## Configuration

Basic Git runs need no configuration at all. Optional features are configured via environment variables (or a local gitignored `.env` file loaded by `./run.sh`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `GITLORE_DATA` | `./data` | Directory holding `gitlore.db`, bare git mirrors, and gzipped snapshots. |
| `HOST` | `127.0.0.1` | Bind address. Keep `127.0.0.1` unless behind an authenticating proxy. |
| `PORT` | `8000` | Listen port. |
| `GITHUB_TOKEN` | *(unset)* | Optional GitHub personal access token (raises API limit from 60 to 5,000 req/hr and enables private repos). Can also be set in the UI via **GitHub token** in the top bar. |
| `LLM_BACKEND` | `claude_cli` | Model backend for Full AI: `claude_cli` (default) or `api`. |
| `LLM_BASE_URL` | *(unset)* | Required for `LLM_BACKEND=api` (OpenAI-compatible `/v1` base URL). |
| `LLM_API_KEY` | *(unset)* | Required for `LLM_BACKEND=api`. |
| `LLM_MODEL` | *(unset)* | Required for `LLM_BACKEND=api`; optional model override for `claude_cli`. |
| `CLAUDE_CLI_BIN` | `claude` | Path to the Claude Code CLI binary when using `claude_cli`. |
| `ALLOW_PRIVATE_HOSTS` | `0` | Set to `1` only to allow cloning from loopback/private LAN hosts. |
| `GITLORE_GIT_TIMEOUT` | `600` | Per-command git timeout in seconds. |
| `GITLORE_MAX_REPO_MB` | `4096` | Maximum allowed bare mirror size in MB. |
| `GITLORE_LLM_TIMEOUT` | `120` | Per-thread model call timeout in seconds. |

### GitHub Token Permissions

- **Public repositories only:** Create a fine-grained token with *Repository access → Public repositories* and leave all permissions unchecked.
- **Private repositories:** Select the repositories and set *Repository permissions → Contents, Issues, Pull requests* to **Read-only** (*Metadata: Read-only* is added automatically). Leave *Account permissions* empty.

### Full AI Backends

- **`claude_cli` (default):** Uses your locally installed, signed-in [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude auth login`) in non-interactive mode with all tools disabled (`--tools ""`). Gitlore checks `claude auth status --json` at startup and never reads or stores Claude credentials. By default it draws on your signed-in Claude plan limits; if `ANTHROPIC_API_KEY` is set in the environment, Claude Code bills that key instead.
- **`api`:** Set `LLM_BACKEND=api`, `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` to use any OpenAI-compatible hosted provider or local server (e.g. Ollama).

## Optional Repository Config (`.gitlore.yml`)

Repositories can include an optional `.gitlore.yml` at the root to customize code area prefixes or extra ignored paths:

```yaml
areas:
  "src/networking": "networking"
  "src/storage": "storage"
ignore:
  - "^generated/.*"
```

## Storage & Backup

All local data lives inside `GITLORE_DATA` (default `./data`):

```text
data/
  gitlore.db                               SQLite (WAL mode): requests, repos, GitHub items, sync cursors, LLM cache
  repos/<host>/<owner>/<name>.git          Bare git mirrors shared across requests
  snapshots/<request_id>/snapshot.json.gz  Immutable gzipped JSON snapshots (schema v1.0)
```

To back up, stop the server (or run `sqlite3 data/gitlore.db ".backup ..."`) and copy the `./data` folder. See [docs/snapshot.md](docs/snapshot.md) for the full snapshot schema.

## Running Tests

```bash
.venv/bin/pytest -v
```

Tests use mocked GitHub responses and a fake recorded LLM backend, so they run offline without API keys or model calls.

## License

MIT — see [LICENSE](LICENSE).
