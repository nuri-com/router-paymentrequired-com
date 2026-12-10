#!/usr/bin/env bash
# Deploy the checked-out commit on this host. Runs on the self-hosted VPS runner.
#
# Contract (Emin, 2026-12-04): no SQLite backups on the server, no rollback
# containers, old images pruned. Rollback = rerun the workflow on the previous SHA.
#
# The container contract is inherited from the running prepaid container, never
# hardcoded: secrets (Config.Env), bind mounts including their readonly flag,
# network mode, restart policy, read-only rootfs, dropped capabilities and
# security options. Nothing secret is committed to git or printed to the log.
#
# The order is the safety net (outage of 2026-12-05): the exact start command is
# proven against docker while the live container still runs, and a new image
# that does not become healthy is replaced by the previous image at once.
set -euo pipefail

SHA="${1:?usage: scripts/deploy.sh <commit-sha>}"
SHORT="${SHA:0:7}"
APP=llm-x402-direct
NAME="${ROUTER_CONTAINER:-llm-x402-direct-prepaid}"
TAG="prepaid-$SHORT"
# The production root is root-only (mode 700), so the runner user cannot reach a
# lock file inside it. The mutex lives in /run/lock and is opened read-only:
# flock(2) needs no write permission, so root and the runner share one lock.
LOCK="${ROUTER_LOCK:-/run/lock/llm-x402-direct-deploy.lock}"
LOCK_WAIT="${ROUTER_LOCK_WAIT:-900}"
PORT="${ROUTER_PORT:-8404}"
PUBLIC_URL="${ROUTER_PUBLIC_URL:-https://router.paymentrequired.com}"
# The unpaid proof must hit a model the router actually serves right now. A
# hardcoded model fails the deploy whenever that one model's plan quota is spent
# (the router answers 429, fail closed), which is an upstream fact, not a broken
# paywall. `auto` follows the router's own health and still returns 402 when unpaid.
PROBE_MODEL="${ROUTER_PROBE_MODEL:-auto}"
# Reasoning models spend a small budget on thinking and return empty content,
# which fails generation before any invoice exists. 256 tokens is the smallest
# budget that reliably produces an answer on the live default model.
PROBE_MAX_TOKENS="${ROUTER_PROBE_MAX_TOKENS:-256}"

touch "$LOCK"
[ -O "$LOCK" ] && chmod 666 "$LOCK"
exec 9<"$LOCK"
flock -w "$LOCK_WAIT" 9 || { echo "another deploy holds $LOCK" >&2; exit 1; }

docker inspect "$NAME" >/dev/null 2>&1 || {
  echo "container $NAME not found; the first deploy on a new host is manual" >&2
  exit 1
}

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
chmod 700 "$WORKDIR"
ENVFILE="$WORKDIR/env"

# Inherit the injected secrets, replace only the build identity.
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$NAME" \
  | grep -v -E '^(BUILD_SHA|BUILT_AT|BUILT_BY)=' > "$ENVFILE"
OLD_IMAGE="$(docker inspect -f '{{.Config.Image}}' "$NAME")"
OLD_IDENTITY="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$NAME" \
  | grep -E '^(BUILD_SHA|BUILT_AT|BUILT_BY)=' || true)"
# Operator-managed additions: every *.env under this directory (root-owned,
# outside the repo and the sealed production root) is appended after the
# inherited env and before the build identity. A new provider key is written
# there once by root; from the next deploy on it is inherited like the rest.
ENV_DIR="${ROUTER_ENV_DIR:-/etc/llm-x402-direct/env.d}"
if [ -d "$ENV_DIR" ]; then
  for extra in "$ENV_DIR"/*.env; do
    [ -f "$extra" ] || continue
    grep -v -E '^[[:space:]]*(#|$)' "$extra" | grep -v -E '^(BUILD_SHA|BUILT_AT|BUILT_BY)=' >> "$ENVFILE" || true
  done
fi
{
  echo "BUILD_SHA=$SHORT"
  echo "BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "BUILT_BY=github-actions:${GITHUB_REPOSITORY:-local}:${GITHUB_RUN_ID:-0}"
} >> "$ENVFILE"
chmod 600 "$ENVFILE"

HARDENING=()
[ "$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}}' "$NAME")" = true ] && HARDENING+=(--read-only)
while read -r cap; do [ -n "$cap" ] && HARDENING+=(--cap-drop "$cap"); done \
  < <(docker inspect -f '{{range .HostConfig.CapDrop}}{{println .}}{{end}}' "$NAME")
while read -r opt; do [ -n "$opt" ] && HARDENING+=(--security-opt "$opt"); done \
  < <(docker inspect -f '{{range .HostConfig.SecurityOpt}}{{println .}}{{end}}' "$NAME")

# One mount spec per line. Empty lines (docker may emit one after the mount
# range) are dropped so they never become an empty docker-run argument.
mapfile -t MOUNTS < <(docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}type=bind,source={{.Source}},destination={{.Destination}}{{if not .RW}},readonly{{end}}{{println}}{{end}}{{end}}' "$NAME" | grep -v '^$')

# A container-shared network is re-resolved to the source container's NAME, so a
# recreated CLIProxyAPI keeps working; the old container id would go stale.
NETWORK="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME")"
case "$NETWORK" in
  container:*)
    NETWORK="container:$(docker inspect -f '{{.Name}}' "${NETWORK#container:}" | tr -d /)"
    ;;
esac
RESTART="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$NAME")"

# The one start command. A mount is TWO arguments (--mount, then its spec):
# passed as one, docker answers "unknown flag: --mount type" and the host is
# left without a router. The preflight, the cutover and the restore of the
# previous image differ only in container name, env file and image.
NETARGS=(--network "$NETWORK")
MOUNTARGS=()
for spec in ${MOUNTS[@]+"${MOUNTS[@]}"}; do MOUNTARGS+=(--mount "$spec"); done
run_router() {
  local name="$1" envfile="$2" image="$3"; shift 3
  docker run -d --name "$name" "${NETARGS[@]}" --restart "$RESTART" ${HARDENING[@]+"${HARDENING[@]}"} \
    --env-file "$envfile" ${MOUNTARGS[@]+"${MOUNTARGS[@]}"} "$image" "$@" >/dev/null
}

docker build --build-arg "BUILD_SHA=$SHORT" --build-arg "BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --build-arg "BUILT_BY=github-actions:${GITHUB_REPOSITORY:-local}:${GITHUB_RUN_ID:-0}" \
  -t "$APP:$TAG" .

# Prove the exact start command while the live container still runs: the same
# flags, mounts and env start a throwaway container that only prints the node
# version. A malformed flag fails here, before anything is cut over.
docker rm -f "$NAME-preflight" >/dev/null 2>&1 || true
run_router "$NAME-preflight" "$ENVFILE" "$APP:$TAG" node --version
docker rm -f "$NAME-preflight" >/dev/null 2>&1 || true

docker stop -t 30 "$NAME" >/dev/null 2>&1 || true
docker rm -f "$NAME" >/dev/null
run_router "$NAME" "$ENVFILE" "$APP:$TAG"

REV=""
for _ in $(seq 1 "${ROUTER_HEALTH_ATTEMPTS:-60}"); do
  REV="$(curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null | sed -n 's/.*"revision":"\([^"]*\)".*/\1/p')" || true
  [ "$REV" = "$SHORT" ] && break
  sleep "${ROUTER_HEALTH_DELAY:-2}"
done
if [ "$REV" != "$SHORT" ]; then
  docker logs --tail 50 "$NAME" >&2 || true
  echo "local healthz revision='$REV', expected '$SHORT'" >&2
  # The previous image is still on the host (images are pruned only after a
  # proven deploy): put it back with its own identity, so a bad image never
  # leaves the host without a router. Rollback stays what it was: rerun this
  # workflow on the previous commit.
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  {
    grep -v -E '^(BUILD_SHA|BUILT_AT|BUILT_BY)=' "$ENVFILE"
    if [ -n "$OLD_IDENTITY" ]; then printf '%s\n' "$OLD_IDENTITY"; fi
  } > "$ENVFILE.previous"
  chmod 600 "$ENVFILE.previous"
  if run_router "$NAME" "$ENVFILE.previous" "$OLD_IMAGE"; then
    echo "restored the previous image $OLD_IMAGE with its original identity" >&2
  else
    echo "could not restore $OLD_IMAGE: the host has no router container" >&2
  fi
  exit 1
fi

PUB="$(curl -fsS -m 15 "$PUBLIC_URL/healthz" | sed -n 's/.*"revision":"\([^"]*\)".*/\1/p')"
[ "$PUB" = "$SHORT" ] || { echo "public healthz revision='$PUB', expected '$SHORT'" >&2; exit 1; }

CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 90 -X POST "$PUBLIC_URL/v1/chat/completions" \
  -H 'content-type: application/json' \
  -d "{\"model\":\"$PROBE_MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"Reply with exactly OK.\"}],\"max_tokens\":$PROBE_MAX_TOKENS}")"
[ "$CODE" = 402 ] || { echo "unpaid chat returned HTTP $CODE, expected 402" >&2; exit 1; }

for tag in $(docker images "$APP" --format '{{.Tag}}' | grep -vx "$TAG" || true); do
  docker rmi "$APP:$tag" >/dev/null || true
done
docker image prune -f >/dev/null || true

echo "deployed $SHORT: public healthz matches, unpaid chat is 402, old images pruned"
echo "rollback: rerun the deploy workflow with the previous commit SHA"
