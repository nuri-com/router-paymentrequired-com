# Changelog

Newest first. Every entry has a date and a short SHA that resolves in `git log`. `[RELEASE]` entries name the deploy target and are the source for GitHub release notes.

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
