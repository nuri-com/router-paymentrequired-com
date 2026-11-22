# Router inventory and migration gate — updated 2026-11-20

Initial inventory was read-only/local. **Public cutover is now live:** both router names resolve to the new host and serve HTTPS revision `24f04a03db5686345805d7233356633293063eab`. Old production remains intact for rollback.

## Verified production

| Item | Verified state |
|---|---|
| `paymentrequired.com` | Apex is on `46.225.135.119`; this migration did not move the router. |
| `router.paymentrequired.com` | Still served by `46.225.27.102`; revision `l402-mpp-20261115`; x402 + L402. |
| `router.nuri.com` | Resolves to the old host but has no Caddy site and broken TLS. |
| Container | `llm-x402-direct`; image `llm-x402-direct:l402-mpp-20261115`; image ID `sha256:88e9db7329e48790616b489516701f44c44ed2241753b2ca7b0d5450a8a50e4f`; host networking; loopback 8404; `unless-stopped`; non-root `node`; no added capabilities. |
| Exact source | `/opt/llmgateway/x402-direct/build-l402-mpp-20261115`; all 56 copied non-`node_modules` files match `/Users/eminmahrt/Developer/router-live-l402-mpp-20261115` by SHA-256. Authoritative top-level runtime `.mjs` files and `package.json` match the container byte-for-byte. |
| Payment state | `/opt/llmgateway/x402-direct/state/payments.sqlite`, mounted at `/state/payments.sqlite`; WAL mode; `PRAGMA integrity_check` = `ok`. Never copy only the main DB file while traffic is active. |
| L402 | Live Nuri issuer `./l402-issuer-nuri.mjs`; direct settlement; `l402MinSats` 340. Eleven invoices: nine completed, two quoted; nine completed preimages. |
| Other payment rows | `postpriced_invoices` 41 (30 completed, 2 quoted, 9 rejected); `postpriced_nonces` 30 completed; `payments` 2 rejected; `gateway_chat_nonces` 4 (3 completed, 1 unpaid error); `orb_payments` 1 completed; `expert_requests` 4 (1 completed, 3 ready); `gateway_chat` 0. |
| Models | Ten configured paid IDs, five configured free IDs, three paid abliterated IDs. The health-filtered `/v1/models` exposed four free IDs during inventory; configuration is not the same as a health-filtered response. |
| Private upstream | CLIProxyAPI on old-host `127.0.0.1:8317`; `allmodels` compatibility routing. A router-only move cannot serve these models until the upstream and credentials are migrated, replicated, or securely connected. |
| Old proxy | `/etc/caddy/Caddyfile` SHA-256 `cd4eba4c4a9851512857bc591ac946b5904fe9e5681a91aedb7e0391afbdb00d`; router proxy uses `flush_interval -1`. Separate x402 services remain on loopback 8402/8403. |
| Capacity | Old host: 38G root filesystem, 26G used, 11G available; 3.7GiB RAM, about 2.6GiB available; Docker 29.1.3. UFW inactive. New host: Docker 29.1.3, nginx 1.24, about 17GiB disk and 2.6GiB RAM available; no router/8404/Caddy. |

Public fingerprints from the initial inventory:

- `/healthz`: `bae554f28ab4997a2bdc02d076ce0789213b2856eaebf9b4e42d74f583221ff1`
- `/v1/models`: `65dd50abb815f44206bb474e0486afa0d8da56918b035d9f42c9fc6be1c94bdc`
- `/proof.json`: `e37fa1a6d81c6d27a8c17faa400ff766bfb26356008c6768d7ea440e346ba6e6`
- `/l402-proof.json`: `1ef039f5672a1b4b7971eec55492c6cdfb19bc8b0b177e512a29fc8ce8078cce`

## Integrated and privately staged; not public

Worktree `/Users/eminmahrt/Developer/router-migration-20261120`, branch `feat/prepaid-streaming-live`:

- `f3a2847` imports the verified live artifact; `fa7c335` adds prepaid realtime SSE while retaining the live Nuri L402/MPP implementation. Spark remains optional code and is not selected by `deployment-direct.json`.
- `d7b73c2` preserves non-stream payments and reconciles the live catalog; `296bc92` makes the listen host configurable; `24f04a0` connects prepaid streaming to the live Nuri issuer. The private router image reports revision `24f04a03db5686345805d7233356633293063eab`.
- Full local suite at `24f04a0`: **307 passed, 0 failed**. `git diff --check` passed; `npm audit` reported zero vulnerabilities.
- New-host `cliproxyapi` and `llm-x402-direct-prepaid` are running in one private network namespace. Only router port 8404 is published, on host loopback; CPA 8317 has no public or host port. Containers have read-only root filesystems, dropped capabilities and `no-new-privileges`. CPA uses the exact old binary (version 8.0.38, matching SHA-256) and copied current credentials; secret values were not printed or stored locally.
- A consistent online SQLite backup was taken without stopping old production. Its SHA-256 matched after transfer, `PRAGMA integrity_check` returned `ok`, and the row counts matched inventory (11 L402 invoices, 41 post-priced invoices, 4 gateway-chat nonces). The new router now uses this snapshot; the previous fresh test DB is retained separately on the new host. The temporary remote snapshot was deleted.
- Private verification passed: CPA authenticated catalog (47 models), healthy paid DeepSeek probe, healthy free NVIDIA probe, x402 + L402 + MPP prepaid challenges, distinct host-bound credit URLs for both router names, and real free SSE through nginx (7 chunks plus `[DONE]`). No real prepaid purchase/settlement has been made yet.
- nginx uses `proxy_buffering off`, HTTP/1.1 and 240-second read/send timeouts. One Let's Encrypt SAN certificate covers both router names. Public DNS, direct HTTPS connections, health responses and certificate names were verified for both hosts; the `router.nuri.com` payment challenge and host-bound resource were also verified. Normal 60-second credit probes are restored; the public health-filtered catalog currently exposes 13 models.
- Live payment verification on `https://router.nuri.com` (2026-11-20):
  - Non-stream L402 (`stream: false`, `deepseek-v4.1-flash-abliterated`): paid 340 sats, verified 200 JSON completion and `0.002134 USDC` metered receipt.
  - Prepaid streaming L402 (`stream: true`, 1 USDC package): paid 1,719 sats (`payment_hash` `56c9dfd2743b23663ad6b2f2f65f9064f39c1f0bedcfb2e30d971c85f840ccc2`), streamed `deepseek-v4.1-flash-abliterated` realtime SSE with terminal `event: credit` (`charged_usdc: "0.002081"`, `balance_usdc: "0.997919"`), verified `GET /v1/credits` (`credit_id: "098ac734-5e23-42cd-a79b-ba90738cd88e"`, `balance_usdc: "0.997919"`), and reused the remainder on a second stream (`gemini-3.5-flash-lite`, `charged_usdc: "0.002006"`, `balance_usdc: "0.995913"`).

## Old-host deletion is blocked

The old host also runs CLIProxyAPI, Hermes, Abliterated infrastructure, two other x402 routers, Caddy, and many stopped rollback containers. Roughly 30 stopped `llm-x402-direct` containers were observed; most mount the same state directory. Router files consume about 403M and `/var/lib/docker` about 1009M. None were changed.

The newest backup found under the old backup tree was dated 2026-09-29 and is insufficient for cutover. Create a fresh consistent SQLite backup immediately before migration.

## Migration order and approval gates

1. Finish local payment/recovery, replay, concurrency, disconnect, SSE, free-route, MCP, orb, and configured-model verification. Design and test the private upstream topology; do not expose upstream/admin ports.
2. Build an isolated container on `.135.119`; inject existing secrets without logging values; bind router to loopback 8404. Configure nginx with `proxy_buffering off`, HTTP/1.1, suitable read timeouts, and TLS for both router names.
3. Test privately before public cutover. The user explicitly rejected a paid-traffic freeze for these POC tools and approved direct cutover; use a consistent online SQLite snapshot. Switch both router A records and verify purchases, actual-usage debit, remainder reuse, L402/pi402 SSE, x402 host binding, non-stream payment recovery, free routes, MCP, and orbs.
4. Keep the old host intact through an agreed observation period. Inventory every service and obtain separate explicit approval before deleting router rollback containers or unrelated Hermes/Abliterated/CLIProxyAPI/other-router services.

Historical runbooks and embedded revision/config hashes are not live evidence. Do not execute an old deployment runbook without reconciling it with this inventory.
