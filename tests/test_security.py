"""Unit tests for repository URL validation and host security rules."""

from __future__ import annotations

import pytest

from gitlore.security import URLValidationError, parse_and_validate_repo_url, sanitize_error, validate_https_url


@pytest.mark.parametrize(
    "raw,expected_slug,expected_forge,expected_scheme",
    [
        ("https://github.com/waku-org/nwaku", "waku-org/nwaku", "github", "https"),
        ("https://github.com/waku-org/nwaku.git", "waku-org/nwaku", "github", "https"),
        ("https://gitlab.com/group/sub/project", "group/sub/project", "gitlab", "https"),
        ("https://codeberg.org/forgejo/forgejo", "forgejo/forgejo", "codeberg", "https"),
        ("ssh://git@github.com/waku-org/nwaku.git", "waku-org/nwaku", "github", "ssh"),
        ("git@github.com:waku-org/nwaku.git", "waku-org/nwaku", "github", "ssh"),
        ("git@codeberg.org:owner/repo", "owner/repo", "codeberg", "ssh"),
    ],
)
def test_valid_urls(raw: str, expected_slug: str, expected_forge: str, expected_scheme: str) -> None:
    parsed = parse_and_validate_repo_url(raw, resolve_dns=False)
    assert parsed.repo_slug == expected_slug
    assert parsed.forge == expected_forge
    assert parsed.scheme == expected_scheme
    assert parsed.web_url is not None and parsed.web_url.startswith("https://")


@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "   ",
        "/tmp/local-repo",
        "./relative/repo",
        "../parent/repo",
        "file:///etc/passwd",
        "ext::sh -c id",
        "--upload-pack=evil",
        "-oProxyCommand=evil",
        "http://github.com/waku-org/nwaku",
        "git://github.com/waku-org/nwaku.git",
        "https://user:secret@github.com/waku-org/nwaku",
        "https://github.com/only-owner",
        "https://github.com/owner/repo?foo=bar",
        "https://github.com/owner/repo#frag",
        "https://github.com/owner/../etc",
        "https://github.com/owner/repo with space",
    ],
)
def test_forbidden_and_malformed_urls(bad_url: str) -> None:
    with pytest.raises(URLValidationError):
        parse_and_validate_repo_url(bad_url, resolve_dns=False)


@pytest.mark.parametrize(
    "private_url",
    [
        "https://localhost/owner/repo",
        "https://127.0.0.1/owner/repo",
        "https://10.0.0.5/owner/repo",
        "https://192.168.1.10/owner/repo",
        "https://169.254.169.254/owner/repo",
        "git@localhost:owner/repo.git",
    ],
)
def test_private_hosts_blocked_by_default(private_url: str) -> None:
    with pytest.raises(URLValidationError):
        parse_and_validate_repo_url(private_url, allow_private_hosts=False, resolve_dns=True)

    # Allowed explicitly when ALLOW_PRIVATE_HOSTS=1
    parsed = parse_and_validate_repo_url(private_url, allow_private_hosts=True, resolve_dns=True)
    assert parsed.repo_slug == "owner/repo"


def test_validate_https_url() -> None:
    assert validate_https_url("https://github.com/a/b") == "https://github.com/a/b"
    assert validate_https_url("javascript:alert(1)") is None
    assert validate_https_url("http://example.com") is None
    assert validate_https_url("data:text/html,hi") is None


def test_sanitize_error_redacts_secrets() -> None:
    s = sanitize_error("auth failed for ghp_secret12345 on host", ("ghp_secret12345", None))
    assert "ghp_secret12345" not in s
    assert "[REDACTED]" in s
