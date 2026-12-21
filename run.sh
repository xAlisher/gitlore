#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [[ -f "$ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT/.env"
  set +a
fi

VENV="$ROOT/.venv"
if [[ ! -x "$VENV/bin/python" ]]; then
  echo "Creating Python virtual environment in $VENV..."
  if command -v uv >/dev/null 2>&1; then
    uv venv "$VENV" --python 3.12
    uv pip install --python "$VENV/bin/python" -r requirements.txt
  else
    python3 -m venv "$VENV"
    "$VENV/bin/pip" install --upgrade pip
    "$VENV/bin/pip" install -r requirements.txt
  fi
fi

export GITLORE_DATA="${GITLORE_DATA:-$ROOT/data}"
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"

mkdir -p "$GITLORE_DATA"

echo "Starting Gitlore on http://${HOST}:${PORT} (data: ${GITLORE_DATA})"
exec "$VENV/bin/python" -m uvicorn gitlore.app:app --host "$HOST" --port "$PORT"
