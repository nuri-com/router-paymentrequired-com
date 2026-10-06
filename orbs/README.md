# Orbs

An **orb** is one fresh, throwaway Hermes CLI session in its own gVisor sandbox. It gets a task, may run commands and write files, returns text, and is deleted. No memory, no files from other runs, no network. `orbd` is the small dispatcher that queues and runs them.

Status: **v0.1.0**, 2026-10-06, Hermes agent for emino. Runs on the agent box `178.105.82.203` (not on the router box, not in the router image). Free trial, rate limited, **no payment and no x402 gate yet**.

- Public page: <https://orb.178-105-82-203.sslip.io/> (temporary host; branded `orb.paymentrequired.com` needs a DNS record, see Not built).
- Agent doc: <https://orb.178-105-82-203.sslip.io/llms.txt>
- Evidence: [`evidence/`](evidence/) (smoke runs, JSON, one per run). Latest full run 2026-10-06 after the security hardening: **42 of 43 checks pass; the 43th is the model sweep, 39 of 45 models** ([`smoke-hardening-sweep-39of45.json`](evidence/smoke-hardening-sweep-39of45.json)). Every model that passed before still passes. The 6 sweep failures are upstream, not orb bugs: `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gpt-oss-120b-medium` return HTTP 429 (quota exhausted); `claude-opus-4-6-thinking` is withdrawn by the provider but still listed by the router; `abliterated/qwen3.8-27b` is below Hermes' 64K context minimum; `nvidia/nemotron-3.5-content-safety:free` has no tool-use endpoint at the provider.

## Architecture

```mermaid
flowchart LR
    V[Visitor / agent] -->|HTTPS| C[Caddy<br/>sets X-Real-IP]
    C -->|only / /llms.txt /healthz /v1/orbs*| D[orbd API<br/>127.0.0.1:8765]
    A[Owner<br/>Bearer = router key] -->|Bearer| D
    D -->|docker run --runtime runsc| O[orb<br/>gVisor, read-only, no network]
    O -->|per-orb token| G[orbd gateway<br/>172.28.0.1:8766]
    G -->|real router key<br/>model pinned, call cap| R[router.paymentrequired.com<br/>/v1/internal]
    D --- S[(sqlite queue + journal)]
```

An orb can reach exactly one thing: the gateway on the bridge IP. The network `orb-net` is `--internal` (no route out, no external DNS) with inter-container traffic off. The router key never enters an orb; the orb holds a random per-orb token that is pinned to one model, capped in calls, and cleared when the orb ends.

## User flow

```mermaid
sequenceDiagram
    participant U as Visitor
    participant D as orbd
    participant O as orb
    participant G as gateway
    U->>D: POST /v1/orbs {task, model}
    D-->>U: orb_id + private token (queued)
    D->>O: start sandbox (fresh tmpfs home)
    O->>G: model calls with per-orb token
    G-->>O: answers (router key stays here)
    O-->>D: final text
    D-->>U: GET /v1/orbs/{id}/result (needs token)
    D->>O: sandbox deleted, gateway token cleared
```

## Endpoints (read from `orbd.py`)

API on `127.0.0.1:8765`. Public callers come through Caddy. A caller is admin only with `Authorization: Bearer <router key>`; no header, no source address (loopback included) grants admin.

| Method + path | Who | What |
|---|---|---|
| `GET /` | all | trial page (`index.html`) |
| `GET /llms.txt` | all | agent doc |
| `GET /healthz` | all | `{"ok":true}` for public; runtime, models, counts for admin |
| `GET /v1/orbs/limits` | all | public models and limits |
| `POST /v1/orbs` | all | create. Body `{task, model?, ttl_s?, files?}`. Returns `{orb_id, token, status, model, ttl_s}` |
| `GET /v1/orbs` | admin only | last 50 jobs (404 for public) |
| `GET /v1/orbs/{id}` | token | status, calls, log tail |
| `GET /v1/orbs/{id}/result` | token | output once finished (409 while running) |
| `DELETE /v1/orbs/{id}` | token | kill; the kill is not overwritten by a late finish |

Orb token = `Authorization: Bearer <token>` (header only, the `?token=` fallback is gone). Admin = `Authorization: Bearer <router key>` (the owner's `ROUTER_INTERNAL_KEY`) with an exact `Bearer ` prefix, compared in constant time; anything else, including a wrong bearer, gets the public trial rules.

Gateway on `172.28.0.1:8766` (reachable only from `orb-net`): `POST /v1/chat/completions` (model forced to the orb's model, `max_tokens` capped at 8192, call cap per orb, streams through) and `GET /v1/models`. Any other token returns 401.

## Limits

| | Public | Admin |
|---|---|---|
| Models | `mimo-v2.6-flash`, `muse-spark-1.3`, `gpt-5.6-luna` (`ORB_PUBLIC_MODELS`) | any router model |
| Time per orb | 300 s | 900 s default, 3600 s max |
| Model steps per orb (also Hermes `max_turns`) | 40 | 500 |
| Per visitor | 3 per hour, 10 per day | none |
| Whole trial | 200 orbs per day, 20 queued, 3 running | 4 running in total |
| Task size | 8000 characters, body 16 KB | 256 KB |
| Files in / out | not allowed | in: `files`; out: text files the orb wrote to `/work` come back as `artifacts` (up to 20, 100 KB each) |
| Per orb | 1 CPU, 512 MB, 256 pids, `/work` 64 MB tmpfs, no network | same |

Every number is an environment variable on `orbd.service`; they are the cost and abuse knobs.

## What is proven, and by which test

Each row is a check in [`smoke.py`](smoke.py), run on the box against the live dispatcher.

| Claim | Check |
|---|---|
| Orbs run under gVisor, the network is internal with icc off | `1 healthz … gVisor`, `1 orb-net is internal` |
| An orb returns the model's answer | `2 single orb exact reply` |
| Nothing leaks from orb A to orb B | `3a`, `3b` |
| No internet, no DNS, no router from inside an orb | `4 no network`, `4 no DNS` |
| The real router key never reaches an orb | `4 real router key is NOT inside the orb` |
| Orbs cannot reach each other | `4 orb cannot reach another orb` |
| Concurrency cap holds and all slots are used | `5` |
| Timeout kills the orb and removes the container | `6` |
| Kill sticks and removes the container | `7` |
| Public caller needs the token, cannot list jobs | `P2`, `P3` |
| Model allowlist, no files, size and time limits | `P4` |
| Per-visitor rate limit | `P5` |
| A public orb works end to end; gateway token is cleared after | `P6` |
| Gateway rejects unknown tokens | `P7` |
| Every model the router lists, through the dispatcher | `8 model sweep` |
| No leftover containers or run dirs | `9` |

Also checked from outside through the real Caddy edge: a public orb ran and returned `edge-42`; the job list returns 404; `X-Orb-Public` is no longer read at all.

## Files

| File | Role |
|---|---|
| `orbd.py` | dispatcher: API, queue, worker, gateway |
| `Dockerfile`, `orb-run.sh` | orb image: Hermes CLI 0.15.2 (PyPI latest), writes a minimal config into a tmpfs home, runs one turn |
| `orb-firewall.sh`, `orb-firewall.service` | creates `orb-net`, host-side INPUT rules (gateway port only) |
| `orbd.service`, `orbd-start.sh` | systemd unit; the start script exports the router key from a mode-600 file |
| `index.html`, `llms.txt` | public trial page and agent doc |
| `smoke.py` | the check above; writes JSON evidence |

## Run and deploy

On the box: `/srv/orbd.py`, `/srv/index.html`, `/srv/llms.txt`, units in `/etc/systemd/system/`, key in `/root/.router_key`, state in `/srv/orbd/`, Caddy site in `/etc/caddy/Caddyfile` (backup `Caddyfile.before-orb`). Image `orb:7`. Client: skill `orb-dispatch` (`scripts/orb.py run "task" --model M --file F --out DIR`). Check: `systemctl is-active orbd orb-firewall caddy`, then `python3 smoke.py` (add `SWEEP=0` to skip the model sweep).

Rollback: remove the `orb.…sslip.io` block from the Caddyfile and `systemctl reload caddy` (public access gone at once); `systemctl stop orbd` stops dispatching.

## Known limits

- gVisor start costs about 16 s per orb (plain runc was about 5 s). Accepted for the isolation.
- The operator can read submitted tasks (they are stored in sqlite). The public doc says so.
- Public models draw on the shared router quota, not on a payment. Pick `ORB_PUBLIC_MODELS` deliberately.
- The orb image pins Hermes 0.15.2, the newest on PyPI. Newer Hermes is only installable from git.
- Models whose context is below Hermes' 64K minimum or that the upstream has withdrawn fail the sweep; those failures are upstream facts, listed in the evidence.

## Paid orbs through the router

`POST https://router.paymentrequired.com/v1/orbs` sells one orb for a fixed 0.05 USDC (Circle Gateway, rail B). After the payment is verified the router calls `POST {ORBD_URL}/v1/orbs` here with the owner bearer and `max_calls: 100`, then settles; status, result and delete are proxied with the per-orb token. `max_calls` is admin only, an integer, clamped to `ORB_ADMIN_CALLS`; a public caller sending it gets 400 (smoke check `M`, `P4 max_calls`). Before the create the router reads `GET {ORBD_URL}/healthz` with the owner bearer and refuses (HTTP 503 `orbs_busy`, `Retry-After: 120`, nothing settled) when `counts.queued` is at or above `orbs.maxQueued` (deployment JSON, default 4) or when healthz fails or has no counts. See the root README, section Paid orbs.

## Not built

- x402 gate: built in the router (`orbs-gate.mjs`), not yet deployed; no paid proof.
- Branded host `orb.paymentrequired.com`: the Porkbun credentials sit in 1Password and `op` waits for a desktop approval.
- Bot protection (for example Turnstile). Per-IP limits only.
- Browser, mobile and desktop orbs (jev-ultrafast, cua-driver, Android).
- Hermes `delegate` tool that dispatches orbs from a chat session.
