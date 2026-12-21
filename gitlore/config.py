"""Environment-only configuration and startup readiness checks for Gitlore."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Config:
    data_dir: Path
    github_token: str | None
    llm_backend: str  # "claude_cli" (default), "api", or "fake" (tests)
    llm_base_url: str | None
    llm_api_key: str | None
    llm_model: str | None
    claude_cli_bin: str
    anthropic_api_key_present: bool
    allow_private_hosts: bool
    git_timeout_sec: int
    git_max_repo_mb: int
    llm_timeout_sec: int
    host: str = "127.0.0.1"
    port: int = 8000

    @property
    def db_path(self) -> Path:
        return self.data_dir / "gitlore.db"

    @property
    def repos_dir(self) -> Path:
        return self.data_dir / "repos"

    @property
    def snapshots_dir(self) -> Path:
        return self.data_dir / "snapshots"


@dataclass(frozen=True)
class AIReadiness:
    available: bool
    backend: str
    model: str
    reason: str
    billing_note: str
    missing_vars: tuple[str, ...] = ()


def _load_dotenv_defaults(env_path: Path) -> None:
    """Load simple KEY=VALUE lines from local .env without overriding existing environment vars."""
    if not env_path.is_file():
        return
    try:
        for raw in env_path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, val = line.split("=", 1)
            key = key.strip()
            val = val.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = val
    except OSError:
        return


def save_github_token_dotenv(token: str | None, env_path: Path | None = None) -> Path:
    """Persist or clear GITHUB_TOKEN in a local chmod-600 .env file (never in SQLite or snapshots)."""
    path = env_path or (Path(__file__).resolve().parent.parent / ".env")
    lines: list[str] = []
    if path.is_file():
        for raw in path.read_text(encoding="utf-8").splitlines():
            stripped = raw.strip()
            if stripped.startswith("GITHUB_TOKEN="):
                continue
            lines.append(raw)
    if token:
        # Quote safely; tokens must never contain newlines
        clean = token.replace("\r", "").replace("\n", "").strip()
        lines.append(f'GITHUB_TOKEN="{clean}"')
    content = ("\n".join(lines).rstrip() + "\n") if lines else ""
    tmp = path.parent / f".env.{os.getpid()}.tmp"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise
    return path


def load_config() -> Config:
    root = Path(__file__).resolve().parent.parent
    _load_dotenv_defaults(root / ".env")
    data_dir = Path(os.environ.get("GITLORE_DATA", str(root / "data"))).expanduser().resolve()
    backend = (os.environ.get("LLM_BACKEND") or "claude_cli").strip().lower()
    if backend not in ("claude_cli", "api", "fake"):
        backend = "claude_cli"

    def _clean(name: str) -> str | None:
        v = os.environ.get(name)
        return v.strip() if v and v.strip() else None

    return Config(
        data_dir=data_dir,
        github_token=_clean("GITHUB_TOKEN"),
        llm_backend=backend,
        llm_base_url=_clean("LLM_BASE_URL"),
        llm_api_key=_clean("LLM_API_KEY"),
        llm_model=_clean("LLM_MODEL"),
        claude_cli_bin=_clean("CLAUDE_CLI_BIN") or "claude",
        anthropic_api_key_present=bool(_clean("ANTHROPIC_API_KEY")),
        allow_private_hosts=os.environ.get("ALLOW_PRIVATE_HOSTS", "0").strip() == "1",
        git_timeout_sec=int(os.environ.get("GITLORE_GIT_TIMEOUT", "600")),
        git_max_repo_mb=int(os.environ.get("GITLORE_MAX_REPO_MB", "4096")),
        llm_timeout_sec=int(os.environ.get("GITLORE_LLM_TIMEOUT", "120")),
        host=_clean("HOST") or "127.0.0.1",
        port=int(os.environ.get("PORT", "8000")),
    )


def check_ai_readiness(cfg: Config) -> AIReadiness:
    """Check whether the configured LLM backend is ready without reading or storing credentials."""
    if cfg.llm_backend == "fake":
        return AIReadiness(
            available=True,
            backend="fake",
            model=cfg.llm_model or "fake-recorded",
            reason="Fake test backend active.",
            billing_note="Test backend (no external calls).",
        )

    if cfg.llm_backend == "api":
        missing = []
        if not cfg.llm_base_url:
            missing.append("LLM_BASE_URL")
        if not cfg.llm_api_key:
            missing.append("LLM_API_KEY")
        if not cfg.llm_model:
            missing.append("LLM_MODEL")
        if missing:
            return AIReadiness(
                available=False,
                backend="api",
                model=cfg.llm_model or "",
                reason=f"Set {', '.join(missing)} (with LLM_BACKEND=api) to enable Full AI.",
                billing_note="Calls the configured OpenAI-compatible API endpoint.",
                missing_vars=tuple(missing),
            )
        return AIReadiness(
            available=True,
            backend="api",
            model=cfg.llm_model or "",
            reason="OpenAI-compatible API backend configured.",
            billing_note=f"Calls API endpoint ({cfg.llm_model}) using LLM_API_KEY.",
        )

    # Default: claude_cli
    bin_path = shutil.which(cfg.claude_cli_bin)
    if not bin_path:
        return AIReadiness(
            available=False,
            backend="claude_cli",
            model=cfg.llm_model or "default",
            reason="Install Claude Code CLI (`claude`) and sign in with `claude auth login`, or set LLM_BACKEND=api with LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL.",
            billing_note="Draws on your Claude plan limits.",
            missing_vars=("claude CLI",),
        )

    # If ANTHROPIC_API_KEY is set, Claude CLI authenticates with it directly.
    if cfg.anthropic_api_key_present:
        return AIReadiness(
            available=True,
            backend="claude_cli",
            model=cfg.llm_model or "default",
            reason="Claude CLI ready (using ANTHROPIC_API_KEY from environment).",
            billing_note="ANTHROPIC_API_KEY is set: Claude CLI will bill that API key instead of your Claude plan.",
        )

    try:
        proc = subprocess.run(
            [bin_path, "auth", "status", "--json"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            data = json.loads(proc.stdout)
            if data.get("loggedIn") is True:
                return AIReadiness(
                    available=True,
                    backend="claude_cli",
                    model=cfg.llm_model or "default",
                    reason="Claude CLI installed and signed in.",
                    billing_note="Draws on your Claude plan limits, shared with your other Claude use.",
                )
    except (subprocess.TimeoutExpired, OSError, json.JSONDecodeError):
        pass

    return AIReadiness(
        available=False,
        backend="claude_cli",
        model=cfg.llm_model or "default",
        reason="Claude CLI is installed but not signed in. Run `claude auth login`, or set LLM_BACKEND=api with LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL.",
        billing_note="Draws on your Claude plan limits, shared with your other Claude use.",
        missing_vars=("claude auth login",),
    )
