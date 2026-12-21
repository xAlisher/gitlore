"""Pluggable LLM backend interface: claude_cli (default), OpenAI-compatible api, and fake (for tests)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any

import httpx

from gitlore.config import Config
from gitlore.security import sanitize_error


class LLMError(RuntimeError):
    """Raised when an LLM call fails for a single thread."""


class LLMRateLimitError(LLMError):
    """Raised when the model backend hits a usage or rate limit and the request should pause."""


@dataclass(frozen=True)
class LLMResult:
    data: dict[str, Any]
    tokens_in: int = 0
    tokens_out: int = 0


_RATE_LIMIT_RE = re.compile(
    r"(rate.?limit|usage.?limit|quota|too many requests|429|limit reached|overloaded|try again later|weekly limit|5-hour limit)",
    re.IGNORECASE,
)


def _extract_json_object(text: str) -> dict[str, Any]:
    s = text.strip()
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s)
        s = re.sub(r"\s*```$", "", s).strip()
    try:
        obj = json.loads(s)
        if isinstance(obj, dict):
            return obj
    except json.JSONDecodeError:
        pass
    # Fallback: locate first balanced JSON object
    start = s.find("{")
    end = s.rfind("}")
    if start != -1 and end > start:
        try:
            obj = json.loads(s[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except json.JSONDecodeError:
            pass
    raise LLMError("Model output was not a valid JSON object.")


class LLMBackend(ABC):
    name: str
    model_id: str

    @abstractmethod
    def analyze_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        json_schema: dict[str, Any],
    ) -> LLMResult:
        """Send one structured JSON analysis request and return parsed dict + token counts."""


class ClaudeCLIBackend(LLMBackend):
    """Runs the locally installed, signed-in Claude Code CLI in non-interactive mode (`claude -p`).

    Flags verified directly against `claude --help` (v2.1.x):
      -p / --print                 non-interactive single-turn mode reading prompt from stdin
      --output-format json         return single structured JSON envelope
      --json-schema <schema>       enforce JSON Schema (returned in `structured_output`)
      --tools ""                   disable all built-in tools
      --strict-mcp-config          do not load ambient MCP servers
      --disable-slash-commands     disable skills/commands
      --no-session-persistence     do not save session transcripts to disk
      --system-prompt <prompt>     explicit system prompt
      --model <model>              optional model override
    Note: --bare is intentionally NOT used because --bare disables OAuth/keychain plan sign-in.
    """

    name = "claude_cli"

    def __init__(
        self,
        *,
        cli_bin: str = "claude",
        model: str | None = None,
        timeout_sec: int = 120,
    ) -> None:
        self.cli_bin = shutil.which(cli_bin) or cli_bin
        self.model = model
        self.model_id = f"claude_cli:{model or 'default'}"
        self.timeout_sec = timeout_sec

    def analyze_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        json_schema: dict[str, Any],
    ) -> LLMResult:
        cmd = [
            self.cli_bin,
            "-p",
            "--output-format",
            "json",
            "--tools",
            "",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--no-session-persistence",
            "--json-schema",
            json.dumps(json_schema, separators=(",", ":")),
            "--system-prompt",
            system_prompt,
        ]
        if self.model:
            cmd.extend(["--model", self.model])

        try:
            proc = subprocess.run(
                cmd,
                input=user_prompt,
                capture_output=True,
                text=True,
                timeout=self.timeout_sec,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise LLMError(f"Claude CLI call timed out after {self.timeout_sec}s.") from exc
        except FileNotFoundError as exc:
            raise LLMError(f"Claude CLI binary not found: {self.cli_bin}") from exc
        except OSError as exc:
            raise LLMError(f"Failed to launch Claude CLI: {exc}") from exc

        combined_err = f"{proc.stderr}\n{proc.stdout}".strip()
        if proc.returncode != 0:
            if _RATE_LIMIT_RE.search(combined_err):
                raise LLMRateLimitError(
                    f"Claude CLI usage/rate limit reached: {combined_err[:300]}"
                )
            raise LLMError(f"Claude CLI exited with {proc.returncode}: {combined_err[:300]}")

        try:
            envelope = json.loads(proc.stdout)
        except json.JSONDecodeError as exc:
            if _RATE_LIMIT_RE.search(proc.stdout):
                raise LLMRateLimitError(f"Claude CLI usage/rate limit reached: {proc.stdout[:300]}") from exc
            raise LLMError("Claude CLI returned invalid JSON envelope.") from exc

        if isinstance(envelope, dict) and envelope.get("is_error"):
            err_msg = str(envelope.get("result") or envelope.get("error") or "unknown error")
            if _RATE_LIMIT_RE.search(err_msg):
                raise LLMRateLimitError(f"Claude CLI usage limit reached: {err_msg[:300]}")
            raise LLMError(f"Claude CLI reported error: {err_msg[:300]}")

        usage = envelope.get("usage") if isinstance(envelope, dict) else {}
        tokens_in = int((usage or {}).get("input_tokens", 0))
        tokens_out = int((usage or {}).get("output_tokens", 0))

        # Prefer structured_output from --json-schema, fall back to parsing result string
        if isinstance(envelope, dict) and isinstance(envelope.get("structured_output"), dict):
            return LLMResult(data=envelope["structured_output"], tokens_in=tokens_in, tokens_out=tokens_out)

        result_raw = envelope.get("result") if isinstance(envelope, dict) else envelope
        if isinstance(result_raw, dict):
            return LLMResult(data=result_raw, tokens_in=tokens_in, tokens_out=tokens_out)
        if isinstance(result_raw, str):
            if _RATE_LIMIT_RE.search(result_raw) and "{" not in result_raw:
                raise LLMRateLimitError(f"Claude CLI usage limit reached: {result_raw[:300]}")
            return LLMResult(data=_extract_json_object(result_raw), tokens_in=tokens_in, tokens_out=tokens_out)

        raise LLMError("Claude CLI response contained no parseable JSON payload.")


class OpenAICompatibleBackend(LLMBackend):
    """HTTP client for any OpenAI-compatible /chat/completions endpoint."""

    name = "api"

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str,
        timeout_sec: int = 120,
        http_client: httpx.Client | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.model_id = f"api:{model}"
        self.timeout_sec = timeout_sec
        self._client = http_client

    def analyze_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        json_schema: dict[str, Any],
    ) -> LLMResult:
        url = f"{self.base_url}/chat/completions"
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": self.model,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        client = self._client or httpx.Client(timeout=self.timeout_sec)
        try:
            resp = client.post(url, headers=headers, json=payload)
        except httpx.HTTPError as exc:
            raise LLMError(sanitize_error(f"API request failed: {exc}", (self.api_key,))) from exc
        finally:
            if self._client is None:
                client.close()

        if resp.status_code == 429:
            raise LLMRateLimitError(f"Model API rate/quota limit reached (HTTP 429): {resp.text[:250]}")
        if resp.status_code >= 400:
            body = sanitize_error(resp.text[:300], (self.api_key,))
            if _RATE_LIMIT_RE.search(body):
                raise LLMRateLimitError(f"Model API usage limit reached: {body}")
            raise LLMError(f"Model API returned HTTP {resp.status_code}: {body}")

        try:
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise LLMError("Unexpected OpenAI-compatible response shape.") from exc

        usage = data.get("usage") or {}
        tokens_in = int(usage.get("prompt_tokens", 0))
        tokens_out = int(usage.get("completion_tokens", 0))
        parsed = _extract_json_object(content) if isinstance(content, str) else content
        if not isinstance(parsed, dict):
            raise LLMError("Model response content was not a JSON object.")
        return LLMResult(data=parsed, tokens_in=tokens_in, tokens_out=tokens_out)


class FakeBackend(LLMBackend):
    """Deterministic recorded-response backend used in tests (no external model calls)."""

    name = "fake"

    def __init__(
        self,
        responses: dict[str, dict[str, Any] | Exception] | None = None,
        *,
        default_response: dict[str, Any] | None = None,
        model: str = "fake-recorded",
    ) -> None:
        self.responses = responses or {}
        self.default_response = default_response
        self.model_id = f"fake:{model}"
        self.calls: list[str] = []

    def analyze_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        json_schema: dict[str, Any],
    ) -> LLMResult:
        self.calls.append(user_prompt)
        for needle, resp in self.responses.items():
            if needle in user_prompt:
                if isinstance(resp, Exception):
                    raise resp
                return LLMResult(data=resp, tokens_in=len(user_prompt) // 4, tokens_out=90)
        if self.default_response is not None:
            return LLMResult(data=self.default_response, tokens_in=len(user_prompt) // 4, tokens_out=60)
        return LLMResult(
            data={
                "has_decision": False,
                "summary": "",
                "decided_by": [],
                "disagreed_by": [],
                "source_comment_ids": [],
            },
            tokens_in=len(user_prompt) // 4,
            tokens_out=30,
        )


def create_llm_backend(cfg: Config) -> LLMBackend:
    if cfg.llm_backend == "fake":
        return FakeBackend(model=cfg.llm_model or "fake-recorded")
    if cfg.llm_backend == "api":
        if not (cfg.llm_base_url and cfg.llm_api_key and cfg.llm_model):
            raise LLMError("LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL are required for LLM_BACKEND=api.")
        return OpenAICompatibleBackend(
            base_url=cfg.llm_base_url,
            api_key=cfg.llm_api_key,
            model=cfg.llm_model,
            timeout_sec=cfg.llm_timeout_sec,
        )
    return ClaudeCLIBackend(
        cli_bin=cfg.claude_cli_bin,
        model=cfg.llm_model,
        timeout_sec=cfg.llm_timeout_sec,
    )
