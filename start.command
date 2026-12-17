#!/bin/zsh
# Double-click me. Starts the tutor in Docker and keeps the backup AI model ready on this Mac.
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

if ! docker info >/dev/null 2>&1; then
  echo "Starting Docker…"
  open -a Docker
  until docker info >/dev/null 2>&1; do sleep 2; done
fi
docker compose up -d || exit 1
until curl -s -o /dev/null http://127.0.0.1:8420; do sleep 0.5; done
open http://127.0.0.1:8420

echo "\nTutor: http://127.0.0.1:8420   Logs: docker compose logs -f"
echo "Backup AI is ready in this window and loads only when needed. Keep it open while you study.\n"
export HF_HOME="$PWD/data/models"
exec uv run python -W ignore -m mlx_lm server --host 127.0.0.1 --port 8421 --log-level WARNING
