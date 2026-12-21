"""Unit tests for identity merging, code area derivation, .gitlore.yml, collaboration rules, and co-authors."""

from __future__ import annotations

from gitlore.git_pipeline import derive_areas, extract_from_commits, parse_gitlore_yml


def test_identity_merging_and_bot_filtering() -> None:
    commits = [
        # Same person via email + diacritics + GitHub noreply id
        {"sha": "11111111", "name": "José García", "email": "jose@example.com", "date": "2026-01-05", "subj": "init", "files": ["src/a.py"]},
        {"sha": "22222222", "name": "Jose Garcia", "email": "jose.work@company.com", "date": "2026-01-10", "subj": "feat", "files": ["src/a.py"]},
        {"sha": "33333333", "name": "jgarcia", "email": "12345+jgarcia@users.noreply.github.com", "date": "2026-01-12", "subj": "fix", "files": ["src/a.py"]},
        {"sha": "44444444", "name": "José García", "email": "12345+otherhandle@users.noreply.github.com", "date": "2026-01-15", "subj": "refactor", "files": ["src/a.py"]},
        # Bot accounts should be dropped
        {"sha": "55555555", "name": "dependabot[bot]", "email": "49699333+dependabot[bot]@users.noreply.github.com", "date": "2026-01-16", "subj": "bump", "files": ["src/a.py"]},
        {"sha": "66666666", "name": "CI Helper", "email": "ci-bot@example.com", "date": "2026-01-17", "subj": "ci", "files": ["src/a.py"]},
    ]
    core, _ = extract_from_commits(commits, repo_slug="org/repo", releases=[])
    assert len(core["people"]) == 1
    assert core["people"][0]["c"] == 4
    assert core["people"][0]["n"] == "José García"
    assert len(core["commits"]) == 4


def test_derive_areas_splits_over_35_percent_and_keeps_top_16() -> None:
    touches = {
        "README.md": 5,
        # Dominant folder (>35%) should split deeper
        "src/core/engine.py": 40,
        "src/core/state.py": 20,
        "src/ui/view.py": 30,
        "tests/test_a.py": 15,
    }
    # Add 20 tiny folders so keep=16 forces smallest into Other
    for i in range(20):
        touches[f"mod{i:02d}/f.py"] = 1

    mapping = derive_areas(touches, share=0.35, keep=16, max_depth=4)
    assert mapping["README.md"] == "(root)"
    assert mapping["src/core/engine.py"] == "src/core"
    assert mapping["src/ui/view.py"] == "src/ui"
    assert mapping["tests/test_a.py"] == "tests"
    assert len(set(mapping.values())) <= 17  # 16 top + Other
    assert "Other" in mapping.values()


def test_gitlore_yml_area_overrides_and_ignore() -> None:
    yml = """
areas:
  "pkg/net": "networking"
  "pkg/db": "storage"
ignore:
  - "^generated/.*"
"""
    overrides, extra_noise = parse_gitlore_yml(yml)
    assert overrides == {"pkg/net": "networking", "pkg/db": "storage"}
    assert len(extra_noise) == 1

    mapping = derive_areas({"pkg/net/peer.go": 10, "pkg/db/sql.go": 5, "docs/a.md": 2}, overrides=overrides)
    assert mapping["pkg/net/peer.go"] == "networking"
    assert mapping["pkg/db/sql.go"] == "storage"
    assert mapping["docs/a.md"] == "docs"


def test_collaboration_rules_bulk_noise_and_crowd_limits() -> None:
    # Alice & Bob share core/a.py 3 times (valid link, w=3 >= 2)
    # Bulk commit touching 45 files must be ignored
    # Noise file package-lock.json must be ignored
    # File touched by 7 people must be ignored
    bulk_files = [f"bulk/f{i}.py" for i in range(45)]
    commits = [
        {"sha": "a1", "name": "Alice", "email": "alice@ex.com", "date": "2026-03-01", "subj": "c1", "files": ["core/a.py", "package-lock.json"]},
        {"sha": "a2", "name": "Alice", "email": "alice@ex.com", "date": "2026-03-02", "subj": "c2", "files": ["core/a.py", "package-lock.json"]},
        {"sha": "b1", "name": "Bob", "email": "bob@ex.com", "date": "2026-03-03", "subj": "c3", "files": ["core/a.py", "package-lock.json"]},
        {"sha": "b2", "name": "Bob", "email": "bob@ex.com", "date": "2026-03-04", "subj": "c4", "files": ["core/a.py", "package-lock.json"], "coauthors": [("Alice", "alice@ex.com")]},
        # Bulk commits by Carol & Dave should NOT create an edge
        {"sha": "c1", "name": "Carol", "email": "carol@ex.com", "date": "2026-03-05", "subj": "bulk1", "files": bulk_files},
        {"sha": "c2", "name": "Carol", "email": "carol@ex.com", "date": "2026-03-06", "subj": "bulk2", "files": bulk_files},
        {"sha": "d1", "name": "Dave", "email": "dave@ex.com", "date": "2026-03-07", "subj": "bulk3", "files": bulk_files},
        {"sha": "d2", "name": "Dave", "email": "dave@ex.com", "date": "2026-03-08", "subj": "bulk4", "files": bulk_files},
    ]
    # 7 distinct people touching crowded/shared.py twice each -> >6 people rule drops it
    for idx in range(7):
        for k in range(2):
            commits.append({
                "sha": f"x{idx}{k}",
                "name": f"Dev {idx}",
                "email": f"dev{idx}@ex.com",
                "date": "2026-03-10",
                "subj": "touch crowded",
                "files": ["crowded/shared.py"],
            })

    core, _ = extract_from_commits(commits, repo_slug="org/repo", releases=[])
    frame = core["frames"][0]
    # Only Alice-Bob edge should exist!
    assert len(frame["e"]) == 1
    edge = frame["e"][0]
    names = {core["people"][edge[0]]["n"], core["people"][edge[1]]["n"]}
    assert names == {"Alice", "Bob"}
    assert edge[2] == 2  # min(2, 2)
    assert core["files"] == ["core/a.py"]
    # Co-authored pair captured additively
    assert "coauthors" in core
    assert len(core["coauthors"]) == 1
    assert core["coauthors"][0][3] == 1
