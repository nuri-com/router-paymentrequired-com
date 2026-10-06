# Changelog

Newest first. Every entry has a date and a short SHA that resolves in `git log`. `[RELEASE]` entries name the deploy target and are the source for GitHub release notes.

## 2026-10-06 — Orbs gate: money-path review fixes (3×P1, P2, P3a-e), not deployed

- `40cc901` P1-1: `scripts/deploy-direct.sh` in-flight gate now reads `orb_payments` too and counts `creating` (orb between verify and settle) as in flight for every table. A test runs the script's own gate program against a throwaway sqlite file: a `creating` orb row refuses the cutover.
- `40cc901` P1-2: when orbd answers 200 with a valid `orb_id` but a bad token, wrong model/ttl or too many steps, the router kills that orb (DELETE, owner bearer) before refusing; nothing settles. A timeout or lost reply is journaled as `unpaid_error` with `orbd_create: outcome_unknown` in the receipt column (no schema change); such an orb ends with its ttl (max 600 s) or 100 steps.
- `40cc901` P1-3: an error after settle (journal read, reply) answers 503 `settlement_unknown` with requestId, never a raw 500, never an unhandled rejection, no internal message.
- `40cc901` P2: before creating, `GET /healthz` on orbd with the owner bearer; `counts.queued >= orbs.maxQueued` (new, default 4, in `deployment-direct.json`) or no counts gives 503 `orbs_busy`, `Retry-After: 120`, no create, no settle, journal `unpaid_error`.
- `40cc901` P3: no `?token=` (Bearer header only); failed kill after a rejected settlement journals `payment_rejected_kill_failed`; `receipt.amount` checked when present; `X-Orb-Public` dropped (orbd is bearer-only); orbd replies capped at 1 MB.
- Same `orbs-gate.mjs` as `e8fe1b2` on `release/orbs-on-live`. Verified: `npm test` 235/235 (before 222/222). Not verified: no paid orb, nothing deployed.

## 2026-10-06 — Paid orbs on router.paymentrequired.com (x402, not deployed)

- `6401703` `POST /v1/orbs` sells one orb for a fixed 0.05 USDC on the Circle Gateway rail (same official middleware as `/v1/gateway/chat/completions`). Unsigned calls get the 402 and never reach orbd. After verify the router creates the orb with the owner bearer and `max_calls: 100`, then settles; orbd failure settles nothing, a rejected settlement kills the orb. One payment or private Idempotency-Key gives at most one orb; a replay with the key returns the same orb at zero charge. Status, result and delete are proxied with the per-orb token only (wrong token 404). `/v1/internal/orbs*` is the owner's free route to orbd's admin tier. Price, models, 600 s and 100 steps live in `deployment-direct.json`; `ORBD_URL` and `INTERNAL_BEARER` come from env, without both the routes are off.
  orbd: an admin caller may pass `max_calls` (integer, clamped to `ORB_ADMIN_CALLS`); public callers get 400. Smoke check `M`.
  Verified: `npm test` 222/222, fixture-only (base `af8ae75` 209/209, no new failures). Not verified: no paid orb bought, nothing deployed.
  Verified on the box with this `orbd.py` (no Router deploy, no payment): `smoke.py` 44 of 44 checks without the model sweep, including `M admin max_calls honoured and clamped to ADMIN_CALLS` and `P4 max_calls rejected for public`; evidence `orbs/evidence/smoke-maxcalls-44of44.json`. The paid route itself (402, payment, orb) is covered by 13 fixture tests only; no live paid proof yet.

## 2026-10-06 — [DECISION] Paid orbs use the fixed-price Gateway rail, not the after-answer rail

- `6401703` The after-answer rail works first and invoices after, so an unsigned call would start a sandbox for nobody. The Gateway rail answers unsigned calls with a 402 only and lets the router create the orb between verify and settle.
  Rejected: running orbs on the router box (user workloads stay off the money path); a new payment protocol.
## 2026-10-06 — Security hardening from two orb-run reviews; admin is bearer-only

- `4925d1ec` Two reviews of `orbd.py` ran inside orbs (gpt-6-astra, claude-opus-5-5); the fixes were written by orbs too. Every finding was checked against the code before it was patched.
  - Admin is `Authorization: Bearer <router key>` only. Before, a request without the Caddy header (loopback) was admin, which fails open if a proxy ever forwards without it. `X-Orb-Public` is no longer read.
  - Gateway: the call cap is reserved atomically (the old check-then-increment let parallel calls pass the cap), 4 calls in flight per orb, `max_tokens` validated and defaulted, `n` forced to 1, routing keys (`models`, `provider`, `route`, `transforms`, `fallbacks`) stripped, `/v1/models` answered locally with the pinned model only.
  - Output: the log is capped at 1 MB (60 MB of output stays 1,000,000 bytes, 38 MB RSS, 9.1 s), `status` reads the last 8 KB only, errors shown to callers are the fixed text `orbd: internal error`.
  - Artifacts: no symlinks (no-follow descriptors), at most 2000 entries visited, 500 KB read.
  - Input: `ttl_s` must be an integer (floor 30), the task reaches the orb as `ORB_TASK` (an argv task starting with `-` was parsed as a flag), request bodies are limited as a stream, the `?token=` fallback is gone, IPv6 clients are rate-limited per /64 and IPv4-mapped addresses as IPv4.
  - Lifecycle: `queued` to `running` is an atomic claim, a killed orb no longer starts, container removal retries, orb containers left by a restart are removed at startup. Image `orb:7`.
  Verified on the box: `smoke.py` 42 of 42 checks (new N1 to N8 for each of the above), evidence `orbs/evidence/smoke-hardening-42of42.json`. Model sweep after the hardening (new `max_tokens` default): 39 of 45 models pass (before: 30 of 35, the catalog grew by 11). Every model that passed before still passes. The 6 failures are not orbd: `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gpt-oss-120b-medium` (HTTP 429 quota), `claude-opus-4-6-thinking` (withdrawn by the provider), `abliterated/qwen3.8-27b` (context under the 64K minimum), `nvidia/nemotron-3.5-content-safety:free` (no tool use at the provider). Evidence `orbs/evidence/smoke-hardening-sweep-39of45.json`.

## 2026-10-06 — Owner bearer opens orbs without trial limits; page in Solarized Paper

- `1ee32145` A caller whose Bearer is the router key is admin even through the public edge: any model, files in, up to 500 steps and 3600 s per orb, text artifacts out (files the orb wrote to `/work`, up to 20 files of 100 KB). A wrong bearer gets trial rules. The page is restyled in the Solarized Paper tokens (no white, 17px minimum) with an optional key field. Image `orb:6` (steps from `ORB_MAX_TURNS`).
  Verified through the public URL: file in, file out, `call_cap` 500 in the database, wrong bearer returns 404, a browser run returned its answer in 16 s.
  Deploy: `178.105.82.203`. Client: skill `orb-dispatch`.

## 2026-10-06 — [RELEASE] orbd v0.1.0 (agent box only)

- `8769222a` Orbs: isolated, memoryless Hermes CLI sandboxes dispatched over HTTP, with a hardened public free trial. Evidence: 29 of 30 smoke checks, model sweep 30 of 36 (6 upstream failures), `orbs/evidence/`.
  Deploy: agent box `178.105.82.203` (`ubuntu-8gb-agentbox`), systemd `orbd` + `orb-firewall`, Docker image `orb:5`, gVisor `runsc-systrap`, Caddy site `orb.178-105-82-203.sslip.io`. Rollback: remove that Caddy block and reload, `systemctl stop orbd` (backup `/etc/caddy/Caddyfile.before-orb`).
  Not deployed: `router.paymentrequired.com`. The `README.md` and `public/llms.txt` changes here are repo-only until the router image is rebuilt. PR #18 is not merged, so no GitHub Release or tag yet.

## 2026-10-06 — [DECISION] Orbs get no network and never see the router key

- `8769222a` Orbs run on an `--internal` bridge with inter-container traffic off and reach one thing: the gateway on the bridge IP. The gateway holds the real key and gives each orb a random token with a call cap and a pinned model, cleared when the orb ends.
  Rejected: an egress allowlist straight to the router (leaves a DNS data path and puts the key where the orb's own shell can read it); passing the internal bearer into the orb.

## 2026-10-06 — [DECISION] Public trial models are a short allowlist

- `8769222a` `mimo-v2.6-flash`, `muse-spark-1.3`, `gpt-5.6-luna`, set by `ORB_PUBLIC_MODELS`. Excluded: Claude and Opus (shared Claude subscription), `step-5-preview` (prepaid API balance), Gemini flash ids (quota-exhausted or not listed by the router today).
  Limits per visitor 3/hour and 10/day, 200 orbs/day in total, 300 s and 40 model calls per orb.

## 2026-10-06 — Orb returned "done" with empty output

- `8769222a` Root cause: `orbd-start.sh` wrote the router key to a file but never exported it, so orbs got an empty key and Hermes exited 0 with no output. `orbd` now refuses to start without the key and treats exit 0 with empty output as `failed`. An earlier guess that `no-new-privileges` caused it was wrong; an A/B run showed output with and without it.
- `8769222a` The worker ran orbs one at a time and blocked the API while one ran; it now runs up to `ORB_MAX_CONCURRENT` in threads. A kill is no longer overwritten when the orb finishes late, and a queued orb killed before it started no longer leaves its run directory behind.

## 2026-10-06 — Egress rules survive a reboot

- `8769222a` `orb-firewall.service` rebuilds the `ORB-EGRESS` chain and the host `INPUT` rules on every start, creates `orb-net` with a fixed bridge name, and replaces hand-added iptables rules that were duplicated and would have been lost on reboot.

## 2026-09-22 — Orbs concept

- `9608f0b` Concept draft: isolated Hermes CLI sessions dispatched next to the router (Nuri).
- `4094f39` Nuri export/setup guide added next to the concept (Nuri).
