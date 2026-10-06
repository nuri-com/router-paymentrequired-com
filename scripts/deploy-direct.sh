#!/usr/bin/env bash
# scripts/deploy-direct.sh — reproducible cutover of the live `llm-x402-direct` container.
#
# Replaces the ad-hoc /tmp/x402-research/replace-direct.py with a maintained in-repo script that
# keeps exactly the proven cutover semantics (in-flight-payment gate, sqlite3 online backup,
# rename-as-rollback-handle, read-only container flags, health assertion on revision==SHA,
# automatic rollback). Issue #11.
#
# Run this ON the VPS (46.225.27.102, /opt/llmgateway/x402-direct) as root:
#
#   bash scripts/deploy-direct.sh <sha> <expected-current-sha> [--archive PATH] [--dry-run]
#
#   <sha>                    40-hex lowercase commit that was archived and built (becomes BUILD_SHA)
#   <expected-current-sha>   the revision the live container must report right now; any mismatch
#                            means the serving source changed and the cutover is refused
#   --archive PATH           release tarball on this host (default /tmp/direct-<sha>.tgz)
#   --dry-run                validate arguments and print the whole plan; calls no docker
#   --help                   usage
#
# Exit codes:
#   0  cutover done and healthy (or dry-run plan printed)
#   1  cutover failed and was rolled back to the previous container
#   2  bad arguments
#   3  refused before the cutover (preflight, in-flight payment gate, backup, image label)
#
# SECRETS BOUNDARY: /opt/llmgateway/x402/runtime.env is passed to `docker run` by PATH ONLY.
# This script never reads, prints, copies or diffs its contents. No credential of any kind is
# stored in this repository; deployment-direct.json is the public, secret-free config.
#
# Every step prints one JSON evidence line on stdout ({"ts":...,"step":...,...}).
set -euo pipefail

# --- fixed facts of the live deployment -------------------------------------------------------
CONTAINER=llm-x402-direct
HOST_ROOT=/opt/llmgateway/x402-direct
STATE_DIR="$HOST_ROOT/state"
STATE_DB="$STATE_DIR/payments.sqlite"
RELEASES_DIR="$HOST_ROOT/releases"
RUNTIME_ENV=/opt/llmgateway/x402/runtime.env
CONFIG_FILE=./deployment-direct.json
CONTAINER_STATE_DB=/state/payments.sqlite
JOURNAL_TABLES="payments postpriced_invoices postpriced_nonces gateway_chat gateway_chat_nonces orb_payments"
HEALTH_URL=http://127.0.0.1:8404/healthz
CHALLENGE_URL=http://127.0.0.1:8404/v1/chat/completions
HEALTH_TIMEOUT_S=60
MIN_FREE_KB=131072 # 128 MiB of headroom for the database copy
ARCHIVE_DEFAULT_DIR=/tmp

# --- evidence helpers -------------------------------------------------------------------------
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
jstr() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"; }
kv() { printf '"%s":%s' "$1" "$2"; }
emit() { # emit <step> [<json-fragment> ...]
  local step="$1"; shift
  local frag=""
  local f
  for f in "$@"; do if [ -n "$f" ]; then frag="${frag:+$frag,}$f"; fi; done
  printf '{"ts":"%s","step":"%s"%s}\n' "$(now)" "$step" "${frag:+,$frag}"
}

die() { # refuse before the cutover; nothing on the host was changed
  emit refused "$(kv reason "$(jstr "$1")")" "$(kv exitCode 3)"
  printf 'deploy-direct: refused: %s\n' "$1" >&2
  exit 3
}

usage() {
  sed -n '2,30p' "$0" | sed -e 's/^#\{0,1\} \{0,1\}//'
}

# --- state readers ----------------------------------------------------------------------------
live_revision() {
  docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$CONTAINER"
}
live_running() {
  docker inspect --format '{{.State.Running}}' "$CONTAINER"
}
image_revision() {
  docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "llm-x402-direct:$1"
}
probe_health() {
  # Container runs with --network host, so 127.0.0.1:8404 is reachable from both sides.
  if command -v curl >/dev/null 2>&1; then
    curl -sS -m 3 "$HEALTH_URL" 2>/dev/null && return 0
  fi
  docker exec "$CONTAINER" node --input-type=module \
    -e "const r=await fetch('$HEALTH_URL');process.stdout.write(await r.text())" 2>/dev/null
}
health_revision() {
  # `|| true` is load-bearing: under `set -euo pipefail` a no-match grep (empty health body
  # while the container is still starting) would otherwise kill the whole script silently
  # mid-cutover — the empty revision must just read as "not yet".
  printf '%s' "$1" | grep -o '"revision"[[:space:]]*:[[:space:]]*"[0-9a-f]*"' |
    sed -e 's/.*"\([0-9a-f]*\)"$/\1/' || true
}

# --- step 1: verify the release archive -------------------------------------------------------
verify_archive() {
  [ -f "$ARCHIVE" ] || return 1
  # The checksum sidecar is MANDATORY: without it nothing binds the tarball to $SHA.
  [ -f "$ARCHIVE.sha256" ] ||
    die "archive checksum sidecar $ARCHIVE.sha256 is missing; refusing to deploy an unverified tarball"
  ARCHIVE_SHA256="$(awk '{print $1}' "$ARCHIVE.sha256" | head -1)"
  [ -n "$ARCHIVE_SHA256" ] ||
    die "archive checksum sidecar $ARCHIVE.sha256 is empty; refusing"
  local actual
  if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$ARCHIVE" | awk '{print $1}')"
  else actual="$(shasum -a 256 "$ARCHIVE" | awk '{print $1}')"; fi
  [ "$ARCHIVE_SHA256" = "$actual" ] || {
    emit archiveVerified "$(kv path "$(jstr "$ARCHIVE")")" "$(kv expected "$(jstr "$ARCHIVE_SHA256")")" "$(kv actual "$(jstr "$actual")")" "$(kv result '"mismatch"')"
    die "archive checksum mismatch; refusing"
  }
  emit archiveVerified "$(kv path "$(jstr "$ARCHIVE")")" "$(kv sha256 "$(jstr "$ARCHIVE_SHA256")")" "$(kv result '"ok"')"
}

# --- step 2: extract + build with BUILD_SHA ---------------------------------------------------
build_image() {
  local release="$RELEASES_DIR/$SHA"
  rm -rf "$release"
  mkdir -p "$release"
  tar -xzf "$ARCHIVE" -C "$release" || die "release archive could not be extracted"
  emit releaseExtracted "$(kv dir "$(jstr "$release")")" "$(kv result '"ok"')"
  docker build --build-arg "BUILD_SHA=$SHA" -t "llm-x402-direct:$SHA" "$release" >/dev/null ||
    die "docker build failed; nothing on the host was changed"
  emit imageBuilt "$(kv image "$(jstr "llm-x402-direct:$SHA")")" "$(kv buildSha "$(jstr "$SHA")")" "$(kv result '"ok"')"
  local label
  label="$(image_revision "$SHA")"
  [ "$label" = "$SHA" ] ||
    die "built image revision label is '$label', expected '$SHA'; the health assertion could never pass"
}

# --- step 3: in-flight payment gate (all six journal tables) -----------------------------------
# orb_payments (orbs-gate.mjs) uses the same `state` column; its in-flight states are 'creating'
# (orb being created between verify and settle) and 'settlement_unknown'. 'creating' is counted
# for every table; no other table uses it.
# The gate body is read with `read -d ''` rather than `$(cat <<'JS' …)`: that nesting mis-parses on
# the BSD bash 3.2 that operators run locally, while `read` behaves identically on bash 3.2 and 5.
IFS= read -r -d '' JOURNAL_JS <<'JS' || true
import { DatabaseSync } from 'node:sqlite';
const dbPath = process.env.X402_STATE_DB || '/state/payments.sqlite';
const tables = (process.env.X402_JOURNAL_TABLES || '').split(',').filter(Boolean);
const db = new DatabaseSync(dbPath, { readOnly: true });
const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?");
let total = 0;
for (const t of tables) {
  const present = !!has.get(t);
  const n = present
    ? Number(db.prepare('SELECT count(*) AS n FROM "' + t + '" WHERE state IN (\'creating\',\'generating\',\'settling\',\'settlement_unknown\')').get().n)
    : 0;
  total += n;
  console.log('TABLE\t' + t + '\t' + (present ? 1 : 0) + '\t' + n);
}
// Report-only: outstanding (unexpired, unpaid) quotes. They carry no money, but a deploy
// that changes the public endpoint strands their invoice URLs, so the evidence names them.
let openQuotes = 0;
if (has.get('postpriced_invoices')) {
  openQuotes = Number(db.prepare("SELECT count(*) AS n FROM postpriced_invoices WHERE state='quoted' AND expires_at>?").get(Date.now()).n);
}
console.log('QUOTES\t' + openQuotes);
console.log('TOTAL\t' + total);
JS

# Fallback for hosts without the sqlite3 CLI: the same online backup API through python3's
# sqlite3 module (Ubuntu ships python3 by default; the sqlite3 CLI is not guaranteed).
IFS= read -r -d '' PY_ONLINE_BACKUP <<'PY' || true
import sqlite3, sys
src = sqlite3.connect(sys.argv[1])
dst = sqlite3.connect(sys.argv[2])
with dst:
    src.backup(dst)
print(
    dst.execute('PRAGMA integrity_check').fetchone()[0],
    dst.execute('SELECT count(*) FROM sqlite_master').fetchone()[0],
    src.execute('SELECT count(*) FROM sqlite_master').fetchone()[0],
)
PY

journal_gate() {
  local out
  out="$(docker exec \
    -e "X402_STATE_DB=$CONTAINER_STATE_DB" \
    -e "X402_JOURNAL_TABLES=$(printf '%s' "$JOURNAL_TABLES" | tr ' ' ',')" \
    "$CONTAINER" node --input-type=module -e "$JOURNAL_JS")" ||
    die "in-flight gate could not read the payment journal in $CONTAINER; refusing"
  local total quotes tables_json="" tag name present n verdict="clear"
  total="$(printf '%s\n' "$out" | awk -F'\t' '$1=="TOTAL"{print $2}')"
  [ -n "$total" ] || die "in-flight gate returned no total; refusing"
  quotes="$(printf '%s\n' "$out" | awk -F'\t' '$1=="QUOTES"{print $2}')"
  if [ "$total" != "0" ]; then verdict="blocked"; fi
  while IFS=$'\t' read -r tag name present n; do
    [ "$tag" = "TABLE" ] || continue
    tables_json="${tables_json:+$tables_json,}{\"table\":\"$name\",\"present\":$present,\"inFlight\":$n}"
  done <<EOF
$out
EOF
  emit journalGate "$(kv tables "[$tables_json]")" "$(kv inFlight "$total")" "$(kv openQuotes "${quotes:-0}")" "$(kv result "$(jstr "$verdict")")"
  [ "$total" = "0" ] ||
    die "$total payment(s) in creating/generating/settling/settlement_unknown; cutover would strand them"
}

# --- step 4: database backup through the sqlite3 online backup API -----------------------------
DB_BACKUP=""
db_backup() {
  mkdir -p "$STATE_DIR" || die "state directory $STATE_DIR is not present"
  [ -f "$STATE_DB" ] || die "state database $STATE_DB is missing; refusing to cut over blind"
  local free_kb
  free_kb="$(df -Pk "$STATE_DIR" | awk 'NR==2{print $4}')"
  [ -n "$free_kb" ] && [ "$free_kb" -ge "$MIN_FREE_KB" ] ||
    die "less than 128 MiB free next to $STATE_DIR; refusing to back up"

  local target="$STATE_DIR/before-$SHA8.sqlite"
  if [ -e "$target" ]; then target="$STATE_DIR/before-$SHA8-$(date -u +%Y%m%dT%H%M%SZ).sqlite"; fi
  DB_BACKUP="$target"

  local integrity objects src_objects
  if command -v sqlite3 >/dev/null 2>&1; then
    # `-cmd` is required: sqlite3 treats a multi-line argv string as one dot-command argument,
    # which silently skips the `.backup` (observed with 3.43). One dot-command per argument.
    sqlite3 -cmd ".timeout 5000" "$STATE_DB" ".backup '$target'" ||
      die "sqlite3 backup API failed; refusing"
    integrity="$(sqlite3 "$target" 'PRAGMA integrity_check;' | head -1)"
    objects="$(sqlite3 "$target" 'SELECT count(*) FROM sqlite_master;')"
    src_objects="$(sqlite3 "$STATE_DB" 'SELECT count(*) FROM sqlite_master;')"
  elif command -v python3 >/dev/null 2>&1; then
    local out
    out="$(python3 -c "$PY_ONLINE_BACKUP" "$STATE_DB" "$target")" ||
      die "python3 sqlite3 backup API failed; refusing"
    integrity="$(printf '%s' "$out" | awk 'NR==1{print $1}')"
    objects="$(printf '%s' "$out" | awk 'NR==1{print $2}')"
    src_objects="$(printf '%s' "$out" | awk 'NR==1{print $3}')"
  else
    die "neither sqlite3 nor python3 available for the online backup; refusing"
  fi
  [ "$integrity" = "ok" ] || die "database backup failed PRAGMA integrity_check ($integrity); refusing"

  local size sha256
  size="$(wc -c <"$target" | tr -d ' ')"
  # A backup that only reports "ok" proves nothing: an empty database passes integrity_check.
  # Require a non-empty copy with the same number of schema objects as the live journal.
  [ -n "$size" ] && [ "$size" -gt 0 ] ||
    die "database backup is empty; the online backup did not copy the journal"
  [ -n "$objects" ] && [ "$objects" -gt 0 ] ||
    die "database backup contains no schema objects; refusing"
  [ "$objects" = "$src_objects" ] ||
    die "database backup has $objects schema objects but the source has $src_objects; refusing"
  if command -v sha256sum >/dev/null 2>&1; then sha256="$(sha256sum "$target" | awk '{print $1}')"
  else sha256="$(shasum -a 256 "$target" | awk '{print $1}')"; fi
  emit databaseBackup "$(kv source "$(jstr "$STATE_DB")")" "$(kv backup "$(jstr "$target")")" \
    "$(kv bytes "$size")" "$(kv schemaObjects "$objects")" "$(kv sourceSchemaObjects "$src_objects")" \
    "$(kv sha256 "$(jstr "$sha256")")" "$(kv integrityCheck "$(jstr "ok")")"
}

# --- step 5-7: cutover, health assertion, automatic rollback -----------------------------------
CUTOVER_STARTED=0
ROLLBACK_CONTAINER=""

abort_cutover() {
  local reason="$1"
  emit cutoverFailed "$(kv reason "$(jstr "$reason")")" "$(kv rollbackContainer "$(jstr "$ROLLBACK_CONTAINER")")"
  printf 'deploy-direct: cutover failed: %s\n' "$reason" >&2
  if [ "$CUTOVER_STARTED" = "1" ]; then
    docker stop "$CONTAINER" >/dev/null 2>&1 || true
    docker rename "$CONTAINER" "$CONTAINER-failed-$SHA8" >/dev/null 2>&1 || true
    docker rename "$ROLLBACK_CONTAINER" "$CONTAINER" >/dev/null 2>&1 || true
    docker start "$CONTAINER" >/dev/null 2>&1 || true
    local body rev
    body="$(probe_health || true)"
    rev="$(health_revision "$body")"
    emit rolledBack "$(kv container "$(jstr "$CONTAINER")")" "$(kv restoredRevision "$(jstr "${rev:-unknown}")")" "$(kv failedContainer "$(jstr "$CONTAINER-failed-$SHA8")")" "$(kv databaseBackup "$(jstr "${DB_BACKUP:-none}")")"
    [ "$rev" = "$EXPECTED" ] ||
      printf 'deploy-direct: WARNING restored container reports %s, expected %s — check by hand\n' "${rev:-unknown}" "$EXPECTED" >&2
  fi
  exit 1
}

# --- post-health: the live 402 challenge must publish the config's resource URL ----------------
# /healthz only proves the revision label; this probe proves the deployed config took effect.
# One unpaid probe creates one `quoted` invoice (no money, 10-minute TTL) — recorded as such.
assert_endpoint() {
  local cfg="$RELEASES_DIR/$SHA/deployment-direct.json"
  [ -f "$cfg" ] || abort_cutover "config $cfg missing from the extracted release"
  local endpoint model
  endpoint="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["endpoint"])' "$cfg")" ||
    abort_cutover "could not read endpoint from $cfg"
  case "$endpoint" in
    https://*/v1/chat/completions) ;;
    *) abort_cutover "config endpoint '$endpoint' is not a canonical https inference URL" ;;
  esac
  # Probe the release's own first model: validateBody rejects anything not in modelIds,
  # so a hardcoded model would turn the next modelIds change into a rollback.
  model="$(python3 -c 'import json,sys;m=json.load(open(sys.argv[1]))["modelIds"];print(m[0] if m else "")' "$cfg")" ||
    abort_cutover "could not read modelIds from $cfg"
  [ -n "$model" ] || abort_cutover "config $cfg has no modelIds to probe"
  local body_file="/tmp/deploy-endpoint-probe-$$.json" hdrs code
  if command -v curl >/dev/null 2>&1; then
    hdrs="$(curl -sS -m 60 -o "$body_file" -D - -X POST "$CHALLENGE_URL" \
      -H 'Content-Type: application/json' \
      -d "{\"model\":\"$model\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":1}")" ||
      { rm -f "$body_file"; abort_cutover "unpaid challenge probe failed"; }
  else
    # curl is optional on this host (probe_health has the same fallback). The body is
    # base64'd onto stdout because a container-side file would be invisible to the host.
    hdrs="$(docker exec "$CONTAINER" node --input-type=module -e \
      "const r=await fetch('$CHALLENGE_URL',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'$model',messages:[{role:'user',content:'ping'}],max_tokens:1})});const b=await r.text();process.stdout.write('HTTP/1.1 '+r.status+'\r\npayment-required: '+(r.headers.get('payment-required')||'')+'\r\nX-Probe-Body-B64: '+Buffer.from(b).toString('base64')+'\r\n')" 2>/dev/null)" ||
      { abort_cutover "unpaid challenge probe failed (no curl on host; docker-exec fallback failed)"; }
    printf '%s\n' "$hdrs" | awk 'tolower($0) ~ /^x-probe-body-b64:/ { sub(/^[^:]*:[ ]*/, ""); sub(/\r$/, ""); print; exit }' |
      python3 -c 'import base64,sys;open(sys.argv[1],"wb").write(base64.b64decode(sys.stdin.read().strip() or "e30"))' "$body_file" 2>/dev/null || true
  fi
  code="$(printf '%s\n' "$hdrs" | head -1 | awk '{print $2}')"
  if [ "$code" != "402" ]; then
    local err=""
    err="$(python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("error",""))
except Exception: print("")' "$body_file" 2>/dev/null)"
    rm -f "$body_file"
    abort_cutover "unpaid probe returned HTTP ${code:-none}, expected 402${err:+ (upstream says: $err)}"
  fi
  rm -f "$body_file"
  local pr decoded
  pr="$(printf '%s\n' "$hdrs" | awk 'tolower($0) ~ /^payment-required:/ { sub(/^[^:]*:[ ]*/, ""); sub(/\r$/, ""); print; exit }')"
  [ -n "$pr" ] || abort_cutover "unpaid probe carried no payment-required header"
  decoded="$(printf '%s' "$pr" | python3 -c 'import base64,sys
try: sys.stdout.write(base64.b64decode(sys.stdin.read().strip()).decode())
except Exception: sys.exit(1)')" ||
    abort_cutover "payment-required header did not decode"
  case "$decoded" in
    *"$endpoint?invoice="*) ;;
    *) abort_cutover "402 challenge does not publish $endpoint invoices" ;;
  esac
  emit endpointAsserted "$(kv endpoint "$(jstr "$endpoint")")" "$(kv probeModel "$(jstr "$model")")" "$(kv challengeHttp 402)" "$(kv quotedInvoiceCreated true)" "$(kv result '"ok"')"
}

cutover() {
  local previous="$1"
  ROLLBACK_CONTAINER="$CONTAINER-rollback-$PREV8"
  if docker inspect "$ROLLBACK_CONTAINER" >/dev/null 2>&1; then
    die "rollback container $ROLLBACK_CONTAINER already exists; inspect and prune it first"
  fi
  if docker inspect "$CONTAINER-failed-$SHA8" >/dev/null 2>&1; then
    die "stale container $CONTAINER-failed-$SHA8 exists; the rollback path would be ambiguous, inspect and prune it first"
  fi

  # Re-run the in-flight gate immediately before the stop: a payment may have entered
  # settling while the database backup ran (gate→stop TOCTOU).
  journal_gate

  docker stop "$CONTAINER" >/dev/null ||
    die "docker stop $CONTAINER failed; nothing was renamed or replaced, the old container is still up"
  CUTOVER_STARTED=1
  emit containerStopped "$(kv container "$(jstr "$CONTAINER")")"
  docker rename "$CONTAINER" "$ROLLBACK_CONTAINER" >/dev/null ||
    { CUTOVER_STARTED=0; die "docker rename to $ROLLBACK_CONTAINER failed; the running container was not replaced"; }
  emit rollbackHandle "$(kv container "$(jstr "$ROLLBACK_CONTAINER")")" "$(kv revision "$(jstr "$previous")")"

  docker run -d \
    --name "$CONTAINER" \
    --restart unless-stopped \
    --network host \
    --read-only \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --pids-limit 128 \
    --memory 384m \
    --cpus 0.5 \
    --tmpfs /tmp:rw,noexec,nosuid,size=16m \
    --env-file "$RUNTIME_ENV" \
    -e "CONFIG_FILE=$CONFIG_FILE" \
    --mount "type=bind,src=$STATE_DIR,dst=/state" \
    "llm-x402-direct:$SHA" >/dev/null ||
    abort_cutover "docker run could not start llm-x402-direct:$SHA"
  emit containerStarted "$(kv container "$(jstr "$CONTAINER")")" "$(kv image "$(jstr "llm-x402-direct:$SHA")")" "$(kv envFile "$(jstr "$RUNTIME_ENV")")" "$(kv configFile "$(jstr "$CONFIG_FILE")")" "$(kv readOnly true)" "$(kv capDrop '"ALL"')"

  local deadline body rev
  deadline=$(( $(date +%s) + HEALTH_TIMEOUT_S ))
  body=""; rev=""
  while :; do
    body="$(probe_health || true)"
    rev="$(health_revision "$body")"
    if [ "$rev" = "$SHA" ]; then break; fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      abort_cutover "health assertion failed after ${HEALTH_TIMEOUT_S}s (revision '${rev:-none}' != $SHA)"
    fi
    sleep 1
  done
  emit healthAsserted "$(kv url "$(jstr "$HEALTH_URL")")" "$(kv revision "$(jstr "$rev")")" "$(kv matchesSha true)"
  assert_endpoint
  emit deployed "$(kv revision "$(jstr "$SHA")")" "$(kv previous "$(jstr "$previous")")" \
    "$(kv image "$(jstr "llm-x402-direct:$SHA")")" "$(kv rollbackContainer "$(jstr "$ROLLBACK_CONTAINER")")" \
    "$(kv databaseBackup "$(jstr "${DB_BACKUP:-none}")")" "$(kv health "$(jstr "$body")")"
}

# --- dry run ----------------------------------------------------------------------------------
DOCKER_RUN_ARGS_JSON='["docker","run","-d","--name","llm-x402-direct","--restart","unless-stopped","--network","host","--read-only","--cap-drop","ALL","--security-opt","no-new-privileges:true","--pids-limit","128","--memory","384m","--cpus","0.5","--tmpfs","/tmp:rw,noexec,nosuid,size=16m","--env-file","/opt/llmgateway/x402/runtime.env","-e","CONFIG_FILE=./deployment-direct.json","--mount","type=bind,src=/opt/llmgateway/x402-direct/state,dst=/state","llm-x402-direct:REVISION"]'

dry_run() {
  emit validate "$(kv sha "$(jstr "$SHA")")" "$(kv expectedCurrentSha "$(jstr "$EXPECTED")")" "$(kv archive "$(jstr "$ARCHIVE")")" "$(kv result '"ok"')"

  local on_host="no"
  if [ -d "$HOST_ROOT" ]; then on_host="yes"; fi
  local archive_present="no"
  if [ -f "$ARCHIVE" ]; then archive_present="yes"; fi
  local tables_json="" t
  for t in $JOURNAL_TABLES; do
    tables_json="${tables_json:+$tables_json,}$(jstr "$t")"
  done
  local steps='["archive-verify(mandatory .sha256 sidecar)","release-extract","docker-build(BUILD_SHA)","in-flight-gate(6-journal-tables + open-quotes report)","sqlite3-online-backup","stale-rollback-name-guard","in-flight-gate-recheck","stop+rename-rollback-handle","docker-run(read-only,cap-drop-ALL,network-host)","health-assert(revision==SHA)","endpoint-assert(402 challenge publishes config resource URL)","rollback-on-failure"]'

  emit plan "$(kv steps "$steps")" \
    "$(kv journalTables "[$tables_json]")" \
    "$(kv stateMount "$(jstr "type=bind,src=$STATE_DIR,dst=/state")")" \
    "$(kv stateDb "$(jstr "$STATE_DB")")" \
    "$(kv configFile "$(jstr "$CONFIG_FILE")")" \
    "$(kv envFile "$(jstr "$RUNTIME_ENV")")" \
    "$(kv envFileContentsRead false)" \
    "$(kv healthUrl "$(jstr "$HEALTH_URL")")" \
    "$(kv healthTimeoutSeconds "$HEALTH_TIMEOUT_S")" \
    "$(kv rollbackContainer "$(jstr "$CONTAINER-rollback-$PREV8")")" \
    "$(kv failedContainerName "$(jstr "$CONTAINER-failed-$SHA8")")" \
    "$(kv databaseBackupTarget "$(jstr "$STATE_DIR/before-$SHA8.sqlite")")"

  emit dryRun "$(kv archivePath "$(jstr "$ARCHIVE")")" "$(kv archivePresent "$(jstr "$archive_present")")" \
    "$(kv executedOnDeployHost "$(jstr "$on_host")")" "$(kv dockerCalls 0)" "$(kv changed false)"

  {
    echo "plan (nothing was changed, docker was never called):"
    echo "  1. verify $ARCHIVE against the MANDATORY ${ARCHIVE}.sha256 sidecar (refuse if missing or mismatched)"
    echo "  2. extract to $RELEASES_DIR/$SHA and docker build --build-arg BUILD_SHA=$SHA -t llm-x402-direct:$SHA"
    echo "  3. in-flight gate in $CONTAINER: $JOURNAL_TABLES must each have zero creating/generating/settling/settlement_unknown (open quotes are reported, not blocked)"
    echo "  4. sqlite3 backup API: $STATE_DB -> $STATE_DIR/before-$SHA8.sqlite (+ PRAGMA integrity_check)"
    echo "  5. re-run the in-flight gate; refuse stale $CONTAINER-failed-$SHA8 / $CONTAINER-rollback-$PREV8 names"
    echo "  6. docker stop $CONTAINER; docker rename $CONTAINER $CONTAINER-rollback-$PREV8"
    echo "  7. docker run -d --name $CONTAINER --restart unless-stopped --network host --read-only --cap-drop ALL \\"
    echo "       --security-opt no-new-privileges:true --pids-limit 128 --memory 384m --cpus 0.5 \\"
    echo "       --tmpfs /tmp:rw,noexec,nosuid,size=16m --env-file $RUNTIME_ENV -e CONFIG_FILE=$CONFIG_FILE \\"
    echo "       --mount type=bind,src=$STATE_DIR,dst=/state llm-x402-direct:$SHA"
    echo "  8. assert $HEALTH_URL reports revision $SHA within ${HEALTH_TIMEOUT_S}s"
    echo "  9. assert an unpaid POST $CHALLENGE_URL returns 402 whose invoice URL starts with the config endpoint (creates one unpaid quote, 10-minute TTL)"
    echo " 10. on any failure: stop+rename the new container, rename $CONTAINER-rollback-$PREV8 back, start it"
    echo " 11. refuses unless the live container reports exactly $EXPECTED first"
  } >&2
}

# --- entry point ------------------------------------------------------------------------------
main() {
  DRY_RUN=0
  SHA=""
  EXPECTED=""
  ARCHIVE=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) DRY_RUN=1; shift ;;
      --help|-h) usage; exit 0 ;;
      --archive)
        [ $# -ge 2 ] || { echo "deploy-direct: --archive needs a path" >&2; exit 2; }
        ARCHIVE="$2"; shift 2 ;;
      -*) echo "deploy-direct: unknown option $1" >&2; usage >&2; exit 2 ;;
      *)
        if [ -z "$SHA" ]; then SHA="$1"
        elif [ -z "$EXPECTED" ]; then EXPECTED="$1"
        else echo "deploy-direct: unexpected argument $1" >&2; exit 2; fi
        shift ;;
    esac
  done

  if [ -z "$SHA" ] || [ -z "$EXPECTED" ]; then
    echo "deploy-direct: need <sha> and <expected-current-sha>" >&2
    usage >&2
    exit 2
  fi
  printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{40}$' ||
    { echo "deploy-direct: <sha> must be 40 lowercase hex chars" >&2; exit 2; }
  printf '%s' "$EXPECTED" | grep -Eq '^[0-9a-f]{40}$' ||
    { echo "deploy-direct: <expected-current-sha> must be 40 lowercase hex chars" >&2; exit 2; }
  [ "$SHA" != "$EXPECTED" ] ||
    { echo "deploy-direct: <sha> equals <expected-current-sha>; nothing to cut over" >&2; exit 2; }

  SHA8="$(printf '%s' "$SHA" | cut -c1-8)"
  PREV8="$(printf '%s' "$EXPECTED" | cut -c1-8)"
  [ -n "$ARCHIVE" ] || ARCHIVE="$ARCHIVE_DEFAULT_DIR/direct-$SHA.tgz"

  if [ "$DRY_RUN" = "1" ]; then
    dry_run
    exit 0
  fi

  command -v docker >/dev/null 2>&1 || die "docker is not available on this host"
  [ -f "$RUNTIME_ENV" ] || die "runtime env file $RUNTIME_ENV is missing (secrets stay on the VPS; never in git)"

  local previous running
  previous="$(live_revision)" || die "container $CONTAINER does not exist"
  running="$(live_running)"
  [ "$running" = "true" ] || die "container $CONTAINER is not running; reconcile by hand before deploying"
  emit preflight "$(kv container "$(jstr "$CONTAINER")")" "$(kv liveRevision "$(jstr "$previous")")" "$(kv expectedCurrentSha "$(jstr "$EXPECTED")")" "$(kv result '"ok"')"
  [ "$previous" = "$EXPECTED" ] ||
    die "live revision is $previous but expected-current-sha is $EXPECTED; no cutover"

  verify_archive || die "release archive $ARCHIVE not found (build it with git archive, see docs/DEPLOYMENT.md)"
  build_image
  journal_gate
  db_backup
  cutover "$previous"
}

# Sourcing this file (verification of the gate/backup helpers) must not run a deploy.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
