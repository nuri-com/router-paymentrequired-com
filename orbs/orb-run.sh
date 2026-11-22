#!/bin/bash
# Entry script for one Orb: one bounded, memoryless goose CLI run. The per-Orb
# gateway token only permits the selected model through the router; no provider
# credentials or direct-provider fallback exist inside the container.
set -euo pipefail

: "${ORB_ROUTER_BASE:?ORB_ROUTER_BASE is required}"
: "${ORB_ROUTER_KEY:?ORB_ROUTER_KEY is required}"
: "${ORB_MODEL:=deepseek-v4.1-flash-abliterated}"
: "${ORB_MAX_TURNS:=40}"
: "${ORB_MAX_TOKENS:=65536}"

export GOOSE_MAX_TOKENS="$ORB_MAX_TOKENS"
export OPENAI_API_KEY="$ORB_ROUTER_KEY"
export OPENAI_HOST="${ORB_ROUTER_BASE%/}"
export OPENAI_BASE_PATH="chat/completions"

# The task arrives in ORB_TASK, never through eval or shell interpolation.
# --no-session keeps the container memoryless; quiet stdout is the Orb result.
exec /usr/local/bin/goose run \
  --no-session \
  --quiet \
  --max-turns "$ORB_MAX_TURNS" \
  --provider openai \
  --model "$ORB_MODEL" \
  --with-builtin developer \
  --text "${ORB_TASK:-${1:-}}"
