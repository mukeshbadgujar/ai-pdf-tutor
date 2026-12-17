#!/bin/bash
# One command to set up and start the tutor. Safe to run again: it keeps your keys, notes and progress.
#
#   ./setup.sh            uses Docker if it is installed, otherwise runs without it
#   ./setup.sh --docker   in Docker
#   ./setup.sh --local    without Docker
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$PWD/.node/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

has() { command -v "$1" >/dev/null 2>&1; }
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n%s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  --docker) mode=docker ;;
  --local) mode=local ;;
  "") if has docker; then mode=docker; else mode=local; fi ;;
  *) sed -n '2,6p' "$0" | cut -c3-; exit 1 ;;
esac
case "$(uname -s)" in
  Darwin | Linux) ;;
  *) fail "This script is for macOS and Linux. On Windows, see \"Windows\" in README.md." ;;
esac
apple_chip=false
[ "$(uname -s)-$(uname -m)" = Darwin-arm64 ] && apple_chip=true

# ---- keys ----

[ -f .env ] || { (umask 077 && cp .env.example .env); }

ask_key() { # name, where to get it
  grep -q "^$1=..*" .env && return 0
  printf '%s (free: %s), or Enter to skip: ' "$1" "$2"
  read -rs key || key=""
  echo
  key=$(printf '%s' "$key" | tr -d '[:space:]')
  [ -n "$key" ] || return 0
  { grep -v "^$1=" .env || true; echo "$1=$key"; } > .env.new
  cat .env.new > .env
  rm .env.new
}
if [ -t 0 ] && ! grep -qE '^(NVIDIA|GROQ|COHERE)_API_KEY=..*' .env; then
  say "Free AI keys. One is enough; more give you more requests. What you paste stays hidden."
  ask_key NVIDIA_API_KEY build.nvidia.com
  ask_key GROQ_API_KEY console.groq.com
  ask_key COHERE_API_KEY dashboard.cohere.com
fi
if ! $apple_chip && ! grep -qE '^(NVIDIA|GROQ|COHERE)_API_KEY=..*' .env; then
  say "No key yet. The tutor will read aloud, but explaining needs one: put it in .env and run this again."
fi

# ---- programs ----

if [ $mode = local ] || $apple_chip; then
  if ! has uv; then
    say "Installing uv, which brings the right Python…"
    curl -LsSf https://astral.sh/uv/install.sh | sh
  fi
  say "Installing the Python part…"
  uv sync --frozen
fi

if [ $mode = docker ]; then
  has docker || fail "Docker is not installed. Get it from docker.com, or run: ./setup.sh --local"
  source ./start.command --only-docker
  say "Building the app. The first time takes a few minutes…"
  docker compose build
else
  if ! has npm || ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) || (a === 20 && b >= 19) ? 0 : 1)'; then
    say "Installing Node.js in this folder only…"
    rm -rf .node
    uvx nodeenv --prebuilt --node=24.11.0 .node
    hash -r
  fi
  say "Building the page…"
  (cd web && npm ci --no-audit --no-fund && npm run build)
  if [ "$(uname -s)" = Linux ] && ! has tesseract; then
    say "Optional, to read scanned pages: sudo apt install tesseract-ocr tesseract-ocr-hin tesseract-ocr-mar"
  fi
fi

mkdir -p data
echo $mode > data/mode
exec ./start.command
