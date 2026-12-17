#!/bin/bash
# Starts the tutor, the way setup.sh installed it. On a Mac you can double-click this file.
# On a Mac with an Apple chip it also keeps the backup AI model ready while this window is open.
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
export PATH="$PWD/.node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
url=http://127.0.0.1:8420

wait_for_docker() {
  docker info >/dev/null 2>&1 && return
  [ "$(uname -s)" = Darwin ] || { echo "Docker is not running, or you may not use it. Try: sudo systemctl start docker"; exit 1; }
  echo "Starting Docker…"
  open -a Docker || exit 1
  until docker info >/dev/null 2>&1; do sleep 2; done
}
if [ "${1:-}" = --only-docker ]; then wait_for_docker; return; fi

mode=$(cat data/mode 2>/dev/null || echo docker)
[ -f .env ] || { echo "Run ./setup.sh first."; exit 1; }

show() { # when it answers, open it in the browser
  until curl -s -o /dev/null $url; do sleep 0.5; done
  printf '\nTutor: %s\n' $url
  if command -v open >/dev/null; then open $url; elif command -v xdg-open >/dev/null; then xdg-open $url >/dev/null 2>&1; fi
}
local_model() { HF_HOME="$PWD/data/models" uv run --frozen python -W ignore -m mlx_lm server --host 127.0.0.1 --port 8421 --log-level WARNING; }
apple_chip=false
[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] && apple_chip=true

if [ "$mode" = docker ]; then
  wait_for_docker
  docker compose up -d || exit 1
  show
  echo "Logs: docker compose logs -f     Stop: docker compose down"
  $apple_chip || exit 0
  printf 'The backup AI is ready in this window and loads only when needed. Keep it open while you study.\n\n'
  local_model
else
  if curl -s -o /dev/null $url; then
    echo "Something already runs at $url. If it is the tutor in Docker, stop it with: docker compose down"
    exit 1
  fi
  trap 'trap - EXIT INT TERM; kill 0' EXIT INT TERM # closing this window stops everything
  echo "Keep this window open while you study. Ctrl+C stops the tutor."
  $apple_chip && local_model &
  show &
  uv run --frozen uvicorn server.app:app --host 127.0.0.1 --port 8420 --no-access-log
fi
