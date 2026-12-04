#!/usr/bin/env bash
# Deploy the checked-out commit on this host. Runs on the self-hosted VPS runner.
#
# Contract (Emin, 2026-12-04): no SQLite backups on the server, no rollback
# containers, old images pruned. Rollback = rerun the workflow on the previous SHA.
# Secrets, mounts, network and restart policy are inherited from the running
# container; nothing secret is committed to git or printed to the log.
set -euo pipefail

SHA="${1:?usage: scripts/deploy.sh <commit-sha>}"
SHORT="${SHA:0:7}"
APP=llm-x402-direct
NAME=llm-x402-direct
ROOT="${ROUTER_ROOT:-/opt/llmgateway/x402-direct}"
PORT="${ROUTER_PORT:-8404}"
PUBLIC_URL="${ROUTER_PUBLIC_URL:-https://router.paymentrequired.com}"
PROBE_MODEL="${ROUTER_PROBE_MODEL:-glm-5.4}"

exec 9>"$ROOT/deploy.lock"
flock -w 900 9 || { echo "another deploy holds $ROOT/deploy.lock" >&2; exit 1; }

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
{
  echo "BUILD_SHA=$SHORT"
  echo "BUILT_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "BUILT_BY=github-actions:${GITHUB_REPOSITORY:-local}:${GITHUB_RUN_ID:-0}"
} >> "$ENVFILE"
chmod 600 "$ENVFILE"

mapfile -t MOUNTS < <(docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}--mount type=bind,source={{.Source}},destination={{.Destination}}{{println}}{{end}}{{end}}' "$NAME")
NETWORK="$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$NAME")"
RESTART="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$NAME")"

docker build --build-arg "BUILD_SHA=$SHORT" -t "$APP:$SHORT" .

docker stop -t 30 "$NAME" >/dev/null 2>&1 || true
docker rm -f "$NAME" >/dev/null
docker run -d --name "$NAME" --network "$NETWORK" --restart "$RESTART" \
  --env-file "$ENVFILE" ${MOUNTS[@]+"${MOUNTS[@]}"} "$APP:$SHORT" >/dev/null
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

CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 20 -X POST "$PUBLIC_URL/v1/chat/completions" \
  -H 'content-type: application/json' \
  -d "{\"model\":\"$PROBE_MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1}")"
[ "$CODE" = 402 ] || { echo "unpaid chat returned HTTP $CODE, expected 402" >&2; exit 1; }

for tag in $(docker images "$APP" --format '{{.Tag}}' | grep -vx "$SHORT" || true); do
  docker rmi "$APP:$tag" >/dev/null || true
done
docker image prune -f >/dev/null || true

echo "deployed $SHORT: public healthz matches, unpaid chat is 402, old images pruned"
echo "rollback: rerun the deploy workflow with the previous commit SHA"
