-- 001_init.sql: Initial Gitlore SQLite schema
-- Plain SQL kept portable to Postgres if a hosted version is ever built.

CREATE TABLE IF NOT EXISTS repos (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    url             TEXT NOT NULL UNIQUE,
    host            TEXT NOT NULL,
    owner           TEXT NOT NULL,
    name            TEXT NOT NULL,
    mirror_path     TEXT NOT NULL,
    last_fetched_at TEXT
);

CREATE TABLE IF NOT EXISTS requests (
    id              TEXT PRIMARY KEY,
    repo_id         INTEGER NOT NULL REFERENCES repos(id) ON DELETE RESTRICT,
    type            TEXT NOT NULL CHECK (type IN ('git', 'ai')),
    period_from     TEXT,
    period_to       TEXT,
    status          TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting', 'done', 'failed')),
    step            TEXT,
    progress        REAL NOT NULL DEFAULT 0.0,
    error           TEXT,
    head_sha        TEXT,
    snapshot_path   TEXT,
    schema_version  TEXT,
    app_version     TEXT,
    stats_json      TEXT,
    created_at      TEXT NOT NULL,
    started_at      TEXT,
    finished_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_requests_status_created
    ON requests (status, created_at);

CREATE INDEX IF NOT EXISTS idx_requests_repo
    ON requests (repo_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_items (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_id         INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('pr', 'issue', 'review', 'comment')),
    external_id     TEXT NOT NULL,
    parent_id       TEXT,
    author_login    TEXT,
    created_at      TEXT,
    updated_at      TEXT,
    url             TEXT,
    body_json       TEXT NOT NULL,
    UNIQUE (repo_id, kind, external_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_items_repo_kind_updated
    ON platform_items (repo_id, kind, updated_at);

CREATE INDEX IF NOT EXISTS idx_platform_items_repo_parent
    ON platform_items (repo_id, parent_id);

CREATE TABLE IF NOT EXISTS sync_state (
    repo_id         INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL,
    cursor          TEXT,
    synced_until    TEXT,
    PRIMARY KEY (repo_id, kind)
);

CREATE TABLE IF NOT EXISTS llm_cache (
    key             TEXT PRIMARY KEY,
    output_json     TEXT NOT NULL,
    tokens_in       INTEGER NOT NULL DEFAULT 0,
    tokens_out      INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL
);
