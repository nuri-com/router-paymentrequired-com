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
PROBE_MODEL="${ROUTER_PROBE_MODEL:-glm-5.4}"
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

# Empty lines (docker may emit one after the mount range) would become an empty
# docker-run argument, so they are dropped here.
mapfile -t MOUNTS < <(docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}--mount type=bind,source={{.Source}},destination={{.Destination}}{{if not .RW}},readonly{{end}}{{println}}{{end}}{{end}}' "$NAME" | grep -v '^$')

# A container-shared network is re-resolved to the source container's NAME, so a
# recreated CLIProxyAPI keeps working; the old container id would go stale.
NETWORK="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME")"
case "$NETWORK" in
  container:*)
    NETWORK="container:$(docker inspect -f '{{.Name}}' "${NETWORK#container:}" | tr -d /)"
    ;;
esac
RESTART="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$NAME")"

docker build --build-arg "BUILD_SHA=$SHORT" --build-arg "BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --build-arg "BUILT_BY=github-actions:${GITHUB_REPOSITORY:-local}:${GITHUB_RUN_ID:-0}" \
  -t "$APP:$TAG" .
docker stop -t 30 "$NAME" >/dev/null 2>&1 || true
docker rm -f "$NAME" >/dev/null
docker run -d --name "$NAME" --network "$NETWORK" --restart "$RESTART" \
  ${HARDENING[@]+"${HARDENING[@]}"} \
  --env-file "$ENVFILE" ${MOUNTS[@]+"${MOUNTS[@]}"} "$APP:$TAG" >/dev/null
rm -f "$ENVFILE"

REV=""
for _ in $(seq 1 "${ROUTER_HEALTH_ATTEMPTS:-60}"); do
  REV="$(curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" 2>/dev/null | sed -n 's/.*"revision":"\([^"]*\)".*/\1/p')" || true
  [ "$REV" = "$SHORT" ] && break
  sleep "${ROUTER_HEALTH_DELAY:-2}"
done
if [ "$REV" != "$SHORT" ]; then
  docker logs --tail 50 "$NAME" >&2 || true
  echo "local healthz revision='$REV', expected '$SHORT'" >&2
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
