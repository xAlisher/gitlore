"""Security helpers: repository URL validation, DNS/IP blocking, and safe git subprocess env."""

from __future__ import annotations

import base64
import ipaddress
import os
import re
import socket
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlparse


class URLValidationError(ValueError):
    """Raised when a repository URL is malformed or forbidden."""


class PathContainmentError(ValueError):
    """Raised when a path escapes its allowed base directory or has invalid segments."""


_SCP_RE = re.compile(r"^git@([A-Za-z0-9][A-Za-z0-9._-]*):([A-Za-z0-9._~/-]+?)(?:\.git)?/?$")
_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$|^[A-Za-z0-9]$")
_SAFE_SEG_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f\s]")


@dataclass(frozen=True)
class ParsedRepoURL:
    clone_url: str        # Normalized clone URL passed to git (after --)
    normalized_url: str   # Canonical unique key stored in repos.url
    host: str
    owner: str
    name: str
    repo_slug: str        # "<owner>/<name>"
    web_url: str | None   # Validated https:// web URL for links
    forge: str            # "github", "gitlab", "codeberg", or "generic"
    scheme: str           # "https" or "ssh"


def detect_forge(host: str) -> str:
    h = host.lower()
    if h == "github.com":
        return "github"
    if h == "gitlab.com" or "gitlab" in h:
        return "gitlab"
    if h == "codeberg.org" or "gitea" in h or "forgejo" in h:
        return "codeberg"
    return "generic"


def _validate_path_segments(raw_path: str) -> tuple[str, str]:
    path = raw_path.strip("/")
    if path.endswith(".git"):
        path = path[:-4]
    path = path.strip("/")
    parts = [p for p in path.split("/") if p]
    if len(parts) < 2:
        raise URLValidationError(
            "Repository URL must include both owner and repository name (for example, https://github.com/owner/repo)."
        )
    for seg in parts:
        if seg in (".", "..") or not _SAFE_SEG_RE.match(seg):
            raise URLValidationError(f"Invalid path segment in repository URL: {seg!r}.")
    # Support nested groups on GitLab (e.g. group/subgroup/repo)
    owner = "/".join(parts[:-1])
    name = parts[-1]
    return owner, name


def _is_forbidden_ip(ip_str: str) -> bool:
    ip = ipaddress.ip_address(ip_str)
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def check_host_address(host: str, *, allow_private: bool = False) -> None:
    """Resolve host and refuse loopback / private network addresses unless allowed."""
    if allow_private:
        return
    h = host.lower().strip("[]")
    if h in ("localhost", "localhost.localdomain") or h.endswith(".local") or h.endswith(".internal"):
        raise URLValidationError(f"Host {host!r} points to a local or private network address and is blocked.")

    # Direct IP literal check first
    try:
        if _is_forbidden_ip(h):
            raise URLValidationError(f"IP address {host!r} is private or loopback and is blocked.")
        return
    except ValueError:
        pass

    try:
        infos = socket.getaddrinfo(h, None, proto=socket.IPPROTO_TCP)
    except socket.gaierror as exc:
        raise URLValidationError(f"Could not resolve host {host!r}: {exc}.") from exc

    if not infos:
        raise URLValidationError(f"Host {host!r} did not resolve to any address.")

    for info in infos:
        addr = info[4][0]
        if _is_forbidden_ip(addr):
            raise URLValidationError(
                f"Host {host!r} resolves to private/loopback address ({addr}), which is blocked. "
                "Set ALLOW_PRIVATE_HOSTS=1 if you intentionally want to analyse an internal host."
            )


def parse_and_validate_repo_url(
    raw_url: str,
    *,
    allow_private_hosts: bool = False,
    resolve_dns: bool = True,
) -> ParsedRepoURL:
    """Validate and normalize a repository URL.

    Accepts only https://, ssh://, or git@host:owner/repo forms.
    Rejects local paths, file://, ext::, http://, options starting with '-', and private hosts.
    """
    if not isinstance(raw_url, str):
        raise URLValidationError("Repository URL is required.")
    url = raw_url.strip()
    if not url:
        raise URLValidationError("Repository URL cannot be empty.")
    if url.startswith("-"):
        raise URLValidationError("Repository URL cannot start with a dash.")
    if _CONTROL_RE.search(url):
        raise URLValidationError("Repository URL cannot contain whitespace or control characters.")

    lower = url.lower()
    if lower.startswith(("file://", "ext::", "git://", "http://", "ftp://", "/", "./", "../", "~")):
        raise URLValidationError(
            "Only https://, ssh://, and git@host:owner/repo repository URLs are allowed."
        )

    scp_match = _SCP_RE.match(url)
    if scp_match:
        host = scp_match.group(1).lower()
        raw_path = scp_match.group(2)
        if not _HOST_RE.match(host):
            raise URLValidationError(f"Invalid host name: {host!r}.")
        owner, name = _validate_path_segments(raw_path)
        if resolve_dns:
            check_host_address(host, allow_private=allow_private_hosts)
        forge = detect_forge(host)
        clone_url = f"git@{host}:{owner}/{name}.git"
        norm_url = f"https://{host}/{owner}/{name}"
        web_url = f"https://{host}/{owner}/{name}"
        return ParsedRepoURL(
            clone_url=clone_url,
            normalized_url=norm_url,
            host=host,
            owner=owner,
            name=name,
            repo_slug=f"{owner}/{name}",
            web_url=web_url,
            forge=forge,
            scheme="ssh",
        )

    parsed = urlparse(url)
    if parsed.scheme not in ("https", "ssh"):
        raise URLValidationError(
            "Only https://, ssh://, and git@host:owner/repo repository URLs are allowed."
        )
    if parsed.query or parsed.fragment:
        raise URLValidationError("Repository URL must not include query parameters or fragments.")
    if parsed.scheme == "https" and (parsed.username or parsed.password):
        raise URLValidationError(
            "Do not embed credentials in the repository URL. Set GITHUB_TOKEN in the environment instead."
        )
    if not parsed.hostname:
        raise URLValidationError("Repository URL is missing a host name.")

    host = parsed.hostname.lower()
    if not _HOST_RE.match(host):
        # Allow IPv4 literal if private-host check permits it
        try:
            ipaddress.ip_address(host)
        except ValueError as exc:
            raise URLValidationError(f"Invalid host name: {host!r}.") from exc

    port = parsed.port
    owner, name = _validate_path_segments(parsed.path)

    if resolve_dns:
        check_host_address(host, allow_private=allow_private_hosts)

    forge = detect_forge(host)
    host_port = f"{host}:{port}" if port else host
    if parsed.scheme == "https":
        clone_url = f"https://{host_port}/{owner}/{name}.git"
        web_url = f"https://{host_port}/{owner}/{name}"
    else:
        user = parsed.username or "git"
        if not re.match(r"^[A-Za-z0-9._-]+$", user):
            raise URLValidationError("Invalid SSH username in repository URL.")
        clone_url = f"ssh://{user}@{host_port}/{owner}/{name}.git"
        web_url = f"https://{host}/{owner}/{name}"

    norm_url = f"https://{host_port}/{owner}/{name}"
    return ParsedRepoURL(
        clone_url=clone_url,
        normalized_url=norm_url,
        host=host,
        owner=owner,
        name=name,
        repo_slug=f"{owner}/{name}",
        web_url=web_url,
        forge=forge,
        scheme=parsed.scheme,
    )


def validate_https_url(url: str | None) -> str | None:
    """Return url if it is a safe https:// URL, else None."""
    if not url or not isinstance(url, str):
        return None
    u = url.strip()
    if not u.startswith("https://") or _CONTROL_RE.search(u):
        return None
    p = urlparse(u)
    if p.scheme != "https" or not p.netloc:
        return None
    return u


def safe_git_env(parsed: ParsedRepoURL, github_token: str | None = None) -> dict[str, str]:
    """Build a hardened environment for running git without prompts, hooks, unsafe protocols, or leaking tokens in argv."""
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", "/tmp"),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_ASKPASS": "/bin/false",
        # Restrict git strictly to https and ssh so redirects or submodules can never invoke file:// or ext::
        "GIT_ALLOW_PROTOCOL": "https:ssh",
    }
    # Preserve SSH agent / key env for private SSH repositories
    for key in ("SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "SSH_ASKPASS"):
        if key in os.environ:
            env[key] = os.environ[key]

    # Inject GitHub token via GIT_CONFIG_* env vars so it never touches argv, disk, or logs
    if github_token and parsed.scheme == "https" and parsed.host == "github.com":
        basic = base64.b64encode(f"x-access-token:{github_token}".encode("utf-8")).decode("ascii")
        env["GIT_CONFIG_COUNT"] = "1"
        env["GIT_CONFIG_KEY_0"] = "http.https://github.com/.extraheader"
        env["GIT_CONFIG_VALUE_0"] = f"Authorization: Basic {basic}"

    return env


def allowed_hosts_for(host: str, port: int) -> set[str]:
    """Return the exact set of allowed HTTP Host header values (host:port and localhost equivalents)."""
    h = host.strip().lower()
    names = {h, "127.0.0.1", "localhost", "[::1]"}
    if h == "::1":
        names.add("[::1]")
    allowed: set[str] = set()
    for name in names:
        allowed.add(f"{name}:{port}")
        if port in (80, 443):
            allowed.add(name)
    return allowed


def is_allowed_origin(origin_or_referer: str | None, allowed_hosts: set[str]) -> bool:
    """Validate that an Origin or Referer header matches one of the app's own origins."""
    if not origin_or_referer or not isinstance(origin_or_referer, str):
        return False
    val = origin_or_referer.strip()
    if not val or val.lower() == "null" or _CONTROL_RE.search(val):
        return False
    p = urlparse(val)
    if p.scheme not in ("http", "https") or not p.netloc:
        return False
    return p.netloc.lower() in allowed_hosts


def validate_request_id(request_id: str) -> str:
    """Validate a request ID so it can never contain path separators or traversal segments."""
    if not isinstance(request_id, str) or not _REQUEST_ID_RE.match(request_id) or request_id in (".", ".."):
        raise PathContainmentError(f"Invalid request id: {request_id!r}.")
    return request_id


def safe_child_path(base_dir: Path, *parts: str) -> Path:
    """Join parts under base_dir and verify the resolved path stays strictly inside base_dir."""
    if not parts:
        raise PathContainmentError("Child path cannot be empty.")
    base_resolved = base_dir.resolve()
    for part in parts:
        if (
            not isinstance(part, str)
            or not part
            or part in (".", "..")
            or "/" in part
            or "\\" in part
            or "\x00" in part
            or os.path.isabs(part)
        ):
            raise PathContainmentError(f"Unsafe path component: {part!r}.")
    target = base_resolved.joinpath(*parts).resolve()
    if target == base_resolved or not target.is_relative_to(base_resolved):
        raise PathContainmentError(f"Path {target} escapes base directory {base_resolved}.")
    return target


def sanitize_error(msg: str, secrets: tuple[str | None, ...] = ()) -> str:
    """Strip any secret token values from error strings before saving to DB or logs."""
    out = msg
    for sec in secrets:
        if sec and len(sec) >= 4:
            out = out.replace(sec, "[REDACTED]")
    return out
