# Deployment — `llm-x402-direct`

How the live service at `https://router.paymentrequired.com/` is built and cut over, and how it is
rolled back. Machine: `ubuntu-4gb-nbg1-1` (Hetzner, `46.225.27.102`).

Operator rules for this repo: agents do not deploy. A deploy is a human (or a packet owner with an
explicit go-ahead) running the steps below; every live claim in this file is written so it can be
re-checked from the host with the read-only commands at the end.

## 1. What runs where

| Unit | What it is | Port | State | Touch it? |
| --- | --- | --- | --- | --- |
| Docker `llm-x402-direct` | this repository, image built with `BUILD_SHA=<commit>` | loopback 8404 (`--network host`) | `/opt/llmgateway/x402-direct/state` → `/state` (SQLite `payments.sqlite`) | yes — this is the service |
| Docker `llmgateway` | `ghcr.io/theopenco/llmgateway-unified:latest`, private inference/admin | 4001 / 4002 | its own volume | no — upstream dependency |
| systemd `cliproxyapi` | model provider proxy behind the gateway | loopback 8317 | host units | no |
| Caddy | TLS + hostnames (see §6) | 80/443 | `/etc/caddy/Caddyfile` | append only, §6 |
| Docker `llm-x402` | preserved legacy Base-Sepolia Gateway canary (`deployment.json`) | 8402 | `/opt/llmgateway/x402/state` | **DO NOT TOUCH** |
| Docker `llm-x402-mainnet` | preserved legacy Polygon Gateway canary (`deployment-mainnet.json`) | 8403 | its own state dir | **DO NOT TOUCH** |

`llmgateway`, `llm-x402` and `llm-x402-mainnet` are frozen on purpose: they are the funding/proof
canaries and the private inference path. A cutover of `llm-x402-direct` never stops, renames,
reconfigures or rebuilds them.

Runtime shape of the service container (all of it is enforced by the command in §4, not by
defaults): read-only root filesystem, no Linux capabilities, `no-new-privileges`, 128 pids,
384 MiB memory, 0.5 CPU, 16 MiB `noexec` tmpfs on `/tmp`, host networking so Caddy can reach
`127.0.0.1:8404`. Config comes from `CONFIG_FILE=./deployment-direct.json` (public, in git);
the database path comes from the image (`DB_PATH=/state/payments.sqlite`).

## 2. Secrets boundary

- `/opt/llmgateway/x402/runtime.env` lives **on the VPS only**, is passed to `docker run` as
  `--env-file`, and is never read, printed, copied or committed by anything in this repository.
  It carries the private upstream credential for the gateway; losing it is recovered from
  1Password by the operator, not from git.
- `deployment-direct.json` is the public config: network `eip155:8453`, `paymentMode`
  `exact-after-answer`, seller address, ceiling, facilitator, model ids, endpoint. No key material.
- Repo hygiene: `.gitignore` already ignores `.env*`, `.state/`, `proofs/`, `*.tgz`. Before
  committing, grep the diff for `llmgtwy_`, `pk1_`, `sk1_`, `cpa-`, `Bearer ` — a match means a
  leak, and the commit must not happen.
- `scripts/deploy-direct.sh` prints the env-file **path** in its evidence, never its contents, and
  the release archive that gets scp'd to the host contains only the repo tree (§3), not secrets.

## 3. From a clean checkout to a running container

Step 0 — preconditions: Node 22.22.3 for local tests, Docker on the VPS, port 8404 held by exactly
one container, and the **currently live revision** known. Read it first; it is the second argument
of the deploy script:

```sh
ssh root@46.225.27.102 \
  'docker inspect --format "{{index .Config.Labels \"org.opencontainers.image.revision\"}}" llm-x402-direct'
```

Step 1 — pin and archive on the dev machine (the commit, not the working tree, is what ships):

```sh
cd <checkout of this repo>
git fetch origin
SHA=$(git rev-parse <commit-or-branch>)          # 40 lowercase hex, e.g. 5b9045d4...
git archive --format=tar.gz --prefix=release/ -o /tmp/direct-$SHA.tgz $SHA
shasum -a 256 /tmp/direct-$SHA.tgz > /tmp/direct-$SHA.tgz.sha256
```

Step 2 — copy to the host (checksum file travels with it; the script verifies it in step 1 of §4):

```sh
scp /tmp/direct-$SHA.tgz /tmp/direct-$SHA.tgz.sha256 root@46.225.27.102:/tmp/
```

Step 3 — dry run: prints the whole plan and touches nothing (no docker call at all):

```sh
ssh root@46.225.27.102 \
  "cd /opt/llmgateway/x402-direct/repo && bash scripts/deploy-direct.sh $SHA <live-sha> --dry-run"
```

Step 4 — the cutover itself. This is the only command that changes the live service:

```sh
ssh root@46.225.27.102 \
  "cd /opt/llmgateway/x402-direct/repo && bash scripts/deploy-direct.sh $SHA <live-sha>"
```

`<live-sha>` is the revision measured in step 0. It is not decoration: if the container is already
serving something else (someone else deployed, or the container was recreated by hand), the script
refuses **before** stopping anything. That is the whole fail-closed contract of this runbook.

What the script does, in order, stopping at the first problem:

1. verify `direct-<sha>.tgz` against the **mandatory** `.sha256` sidecar (missing, empty or
   mismatched sidecar refuses the deploy — the checksum is what binds the tarball to the SHA);
2. extract to `/opt/llmgateway/x402-direct/releases/<sha>` and
   `docker build --build-arg BUILD_SHA=<sha> -t llm-x402-direct:<sha> <release>`;
   then assert the image label `org.opencontainers.image.revision` equals the SHA — otherwise the
   health assertion could never pass and the deploy would roll back for nothing;
3. **in-flight payment gate** — inside the *running* container, read `/state/payments.sqlite`
   read-only and count rows in `creating`, `generating`, `settling` or `settlement_unknown` in all six
   journal tables (`payments`, `postpriced_invoices`, `postpriced_nonces`, `gateway_chat`,
   `gateway_chat_nonces`, `orb_payments`; `creating` is the paid-orb state between verify and settle). Any non-zero total refuses the cutover, because replacing the container
   mid-payment strands a signed authorization without a settlement path. Outstanding unpaid quotes
   (`quoted`, unexpired) are counted and printed as `openQuotes` — reported, not blocked, because
   they carry no money (see the endpoint-namespace runbook in §6);
4. **database backup** through the SQLite online backup API
   (`sqlite3 -cmd ".timeout 5000" <state>/payments.sqlite ".backup '<target>'"`, falling back to
   python3 `sqlite3.Connection.backup` when the CLI is absent) to
   `/opt/llmgateway/x402-direct/state/before-<sha8>.sqlite`. The backup must then pass
   `PRAGMA integrity_check` **and** be a real copy: non-empty, with exactly the same number of
   `sqlite_master` objects as the live journal. `integrity_check` alone proves nothing — an empty
   database returns `ok`. Byte size, schema-object count and SHA-256 are printed as evidence;
5. **gate re-check + name guards** — the in-flight gate runs again immediately before the stop (a
   payment could have entered `settling` during the backup), and the script refuses if
   `llm-x402-direct-rollback-<prev8>` **or** `llm-x402-direct-failed-<sha8>` already exists;
6. stop `llm-x402-direct` and rename it to `llm-x402-direct-rollback-<prev8>` — the rollback
   handle. If the stop fails the script exits before anything was renamed;
7. `docker run` the new image with the exact flags in §4;
8. assert `http://127.0.0.1:8404/healthz` reports `revision == <sha>` within 60 s;
9. **endpoint assertion** — an unpaid `POST /v1/chat/completions` must return HTTP 402 whose
   decoded `payment-required` header publishes invoice URLs starting with the config `endpoint`.
   This is the only step that proves the deployed *config* took effect (health proves only the
   revision). It creates one unpaid `quoted` invoice, no money, 10-minute TTL;
10. on any failure after step 6: stop and rename the new container to
    `llm-x402-direct-failed-<sha8>`, rename the rollback handle back to `llm-x402-direct`, start it,
    print the restored revision, and exit non-zero.

Every step emits one JSON evidence line on stdout (`{"ts":…,"step":…,…}`), ending with `deployed`
(`revision`, `previous`, `image`, `rollbackContainer`, `databaseBackup`, `health`) or
`rolledBack`. Exit codes: `0` healthy, `1` cutover failed and was rolled back, `2` bad arguments,
`3` refused before anything changed.

To keep the deploy script small and reviewable it starts **after** step 2: it expects the archive on
the host. The archive→SHA binding is: the operator archives exactly the commit, the mandatory
`.sha256` sidecar proves the tarball was not swapped on the way, the build stamps the SHA into the
image label, and the health assertion proves the running container reports it.

## 4. The exact runtime contract

```sh
docker run -d \
  --name llm-x402-direct \
  --restart unless-stopped \
  --network host \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --pids-limit 128 \
  --memory 384m \
  --cpus 0.5 \
  --tmpfs /tmp:rw,noexec,nosuid,size=16m \
  --env-file /opt/llmgateway/x402/runtime.env \
  -e CONFIG_FILE=./deployment-direct.json \
  --mount type=bind,src=/opt/llmgateway/x402-direct/state,dst=/state \
  llm-x402-direct:<sha>
```

- `--network host` is required: the container talks to the gateway on `127.0.0.1:4001` and is
  reached by Caddy on `127.0.0.1:8404`. Never publish these ports instead.
- The only writable mount is `/state` (SQLite via `DB_PATH=/state/payments.sqlite` from the image)
  plus the 16 MiB tmpfs on `/tmp`. Do not add mounts: the balances are nothing but this database.
- Never pass `-e UPSTREAM_KEY=…` on the command line or in the repo — it belongs in the env file.
- Paid orbs refuse with `503 orbs_busy` (`Retry-After: 120`, nothing settled) when orbd's `/healthz` reports `counts.queued >= orbs.maxQueued` (deployment JSON, 4) or gives no counts.
- Paid orbs need `ORBD_URL` (HTTPS origin of orbd on the agent box) and `INTERNAL_BEARER` (the owner bearer, equal to orbd's `ORB_ROUTER_KEY`) in the same env file. Without both, `/v1/orbs*` is not mounted and the log says `orbs: disabled`. Deploy the orbd `max_calls` change first, or paid orbs get orbd's admin cap of 500 steps instead of 100 (the router refuses an orb whose returned `max_calls` exceeds the paid cap, so nothing is settled in that case).
- `deployment-direct.json` can stay where the repo puts it: the archive extracts the config next to
  `server.mjs`, and `CONFIG_FILE=./deployment-direct.json` is relative to `/app`.

## 5. Health and verification (read-only)

```sh
# inside the host: does the container report the revision we meant to ship?
curl -s http://127.0.0.1:8404/healthz
docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' llm-x402-direct
docker ps --filter name=llm-x402 --format '{{.Names}}\t{{.Image}}\t{{.Status}}'

# from outside: the public hostnames and the free surfaces
curl -s -o /dev/null -w '%{http_code}\n' https://router.paymentrequired.com/
curl -s https://router.paymentrequired.com/healthz
curl -s https://router.paymentrequired.com/v1/models
```

Expected: `{"status":"ok","revision":"<sha>",…}` and HTTPS 200 on root, `/healthz`, `/v1/models`,
`/proof.json`. `/mcp` answers an MCP `initialize`; a plain GET is not evidence of MCP health.

## 6. Caddy and hostnames

Caddy terminates TLS for every hostname that reaches this machine. The rule is **append, verify,
never rewrite**: each hostname change adds one block to `/etc/caddy/Caddyfile` and nothing else in
the file may differ afterwards.

Host inventory on `46.225.27.102`:

| Hostname | Role | Managed by |
| --- | --- | --- |
| `router.paymentrequired.com` | **canonical** public service (landing, `/mcp`, `/v1`, `/proof.json`) | issue #11 re-point |
| `router.paymentrequired.com` | alias to the same service (same revision, TLS verified); prepared for the router product | issue #11 |
| `x402-direct.46-225-27-102.sslip.io` | original hostname; still served, but no longer the namespace in published resource identifiers | first direct-wallet cutover |
| `subs.46-225-27-102.sslip.io` | CLIProxyAPI on 8317 | earlier, out of scope here |
| canary hostnames | legacy 8402/8403 canaries | their own cutovers; do not touch |

Pattern used for both `402.` and `router.` (the shape below is the service block as appended for the
sslip.io host; the `402.`/`router.` blocks carry the same two handlers with their own hostname):

```caddyfile
<hostname> {
    handle /proof.json {
        root * /opt/llmgateway/x402-direct/public-proof
        header Cache-Control "no-store"
        file_server
    }
    handle {
        reverse_proxy 127.0.0.1:8404 {
            flush_interval -1
        }
    }
}
```

Procedure (exactly this order, no exceptions):

1. `cp /etc/caddy/Caddyfile /opt/llmgateway/x402-direct/backups/<change-id>/Caddyfile.before`
   and record its SHA-256 — that file is the rollback handle.
2. Refuse if the hostname already appears in the Caddyfile: an existing host is a *reconcile*
   problem, not an append problem. Never overwrite a live host block.
3. Write the staged config with the new block appended, then
   `caddy validate --config <staged> --adapter caddyfile`.
4. Re-read `/etc/caddy/Caddyfile` and abort if its bytes changed since step 1 (another change is in
   flight).
5. Replace the Caddyfile with the staged file and `systemctl reload caddy`.
6. Re-check the **other** hostnames' `/healthz` against the pre-change responses bit for bit, and
   verify the new hostname with a real HTTPS request. Any difference → restore the `.before` bytes,
   reload, and stop.
7. Record the new config's SHA-256 plus the `.before` path where the change is reported.

Current facts (as measured by the parent at issue-#11 dispatch):
Caddy active config SHA-256
`6d629f799e222e55ab4eca216b1d9fd64a7e28eea24dc21e2e6b37a28916769c`;
`402.` rollback `/opt/llmgateway/x402-direct/backups/domain-402-issue8/Caddyfile.before`;
`router.` rollback `/opt/llmgateway/x402-direct/backups/router-domain-issue11/Caddyfile.before`.
DNS is Porkbun: `router.paymentrequired.com` A → `46.225.27.102` (TTL 600).
The legacy `402.paymentrequired.com` A-record was retired 2026-09-13
(user decision: deleted via Porkbun API, Caddy site line dropped, config
`0658c6b0…`, rollback `/opt/llmgateway/x402-direct/backups/retire-402/Caddyfile.before`).
No product copy may present it as a live address.

`router.` is the only public hostname. No client's URL is silently swapped.

### Endpoint namespace change (deliberate review record, PR #12)

Changing the `endpoint` field inside `deployment-direct.json` changes the published x402 resource
identifier and is its own deliberate review, never a side effect of a deploy. That review happened
for the switch from the `x402-direct…sslip.io` namespace to `https://router.paymentrequired.com/v1/chat/completions`
(independent exact-head review on PR #12, findings 3–6); the semantics that review established are
the runbook for any future endpoint change:

- **Fresh invoices** verify and settle exactly as before: the challenge URL is built from the
  config `endpoint` (`postpriced.mjs`) and the settle gate compares against the same value, so a
  config change moves both sides together.
- **Outstanding unpaid quotes** (`state='quoted'`) issued under the old namespace become unpayable
  at the URL gate (`postpriced.mjs` rejects a paid URL that does not start with the current
  endpoint) — they carry no money and expire after 10 minutes. A caller holding the private
  `Idempotency-Key` (MCP: `request_id`) re-requests and is re-challenged under the new namespace
  with the same withheld answer. The deploy gate reports the count of open quotes before cutover
  (`openQuotes` in the `journalGate` evidence) so a stranding is never silent.
- **Settled historical invoices** keep their rows and are never re-settled. Recovery by private
  `Idempotency-Key` keeps working across the namespace change; recovery by re-sending the original
  payment only works while the invoice URL still matches the current endpoint. The 409 recovery
  message in `postpriced.mjs` is only ever shown when the URL matched, so it stays truthful.
- **No double charge is possible** in any of these paths: a rejected URL fails before
  verify/settle, and a completed row short-circuits to the stored answer.

## 7. Rollback handles

| Handle | What it undoes | How |
| --- | --- | --- |
| container `llm-x402-direct-rollback-<prev8>` | the whole cutover | `docker stop llm-x402-direct && docker rename llm-x402-direct llm-x402-direct-failed-<sha8> && docker rename llm-x402-direct-rollback-<prev8> llm-x402-direct && docker start llm-x402-direct` |
| image `llm-x402-direct:<previous-sha>` | a bad build | run the cutover command in §4 with the previous SHA (its image is still on the host) |
| `state/before-<sha8>.sqlite` | data-level damage | stop the container, `sqlite3 <state>/payments.sqlite ".restore '<backup>'"` equivalent (copy the backup over the live file with the container stopped), start again |
| `/opt/llmgateway/x402-direct/releases/<sha>` | a bad build context | delete the release directory; the next build recreates it |
| `backups/<change-id>/Caddyfile.before` | a hostname/TLS regression | restore the bytes, `systemctl reload caddy` |
| container `llm-x402-direct-failed-<sha8>` | nothing — evidence | inspect it (`docker logs`), then `docker rm` it once the incident is understood |

The automatic rollback in §3 step 8 is the same sequence, run for you. Prune old
`*-rollback-*` / `*-failed-*` containers and stale `before-*.sqlite` files on purpose, after the next
deploy is verified healthy — never as part of a deploy, because the script refuses to overwrite an
existing rollback container.

## 8. Honest limits

- One host, one SQLite file, no replica: the backup in §3 step 4 is the recovery story, and it is
  only as fresh as the last deploy.
- The in-flight gate proves "no payment is mid-flight *at this instant*"; it does not drain traffic.
  Caddy keeps sending requests until the old container stops, so a request that arrives during the
  stop/start window fails. Keep the window short (the script does) and do not deploy mid-proof.
- The health assertion checks the revision label and `status: ok`. A container that starts and
  reports the right SHA can still be wrong — a real paid proof through the public hostname is the
  only end-to-end evidence.
- Legacy canaries (`llm-x402`, `llm-x402-mainnet`, 8402/8403) are deliberately outside this
  runbook; they keep serving the old paths while the direct service moves.
