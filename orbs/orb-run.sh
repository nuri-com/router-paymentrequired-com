#!/bin/bash
# Entry script for one orb: writes a minimal config into the writable HERMES_HOME
# tmpfs, then runs one bounded Hermes CLI turn. No memory, no skills, no plugins.
set -e
mkdir -p "$HERMES_HOME"
cat > "$HERMES_HOME/config.yaml" <<EOF
model:
  provider: 402router
  default: ${ORB_MODEL:-deepseek-v4.1-flash-abliterated}
  api_mode: chat_completions

providers:
  402router:
    api: ${ORB_ROUTER_BASE:-https://router.paymentrequired.com/v1/internal}
    key_env: ORB_ROUTER_KEY
    name: 402router
    default_model: ${ORB_MODEL:-deepseek-v4.1-flash-abliterated}
    transport: chat_completions

agent:
  max_turns: ${ORB_MAX_TURNS:-40}

memory:
  enabled: false

toolsets: ["terminal", "file", "search"]
platform_toolsets:
  cli: []

plugins:
  enabled: []
EOF
: > "$HERMES_HOME/.env"
export ORB_ROUTER_KEY="${ORB_ROUTER_KEY:-}"
# The task arrives in ORB_TASK, never as an argument: a task starting with "-" must not be read as a flag.
exec /usr/local/bin/hermes -z "${ORB_TASK:-$1}" --ignore-user-config --ignore-rules --yolo --toolset terminal,file,search
