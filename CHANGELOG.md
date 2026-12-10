## 2026-12-10 — Billing classes, Weave upstream, access-token docs — eminmahrt

- **Three billing classes:** every catalog entry publishes `upstream_billing` as `subscription` (the operator's flat-rate plan quota), `tokens` (the operator's prepaid credit) or `x402` (the caller pays the upstream per call). `x402ModelIds` in the deployment JSON names the third class and is validated at startup against `modelIds`.
- **The x402 class is never free:** a caller-paid model answers `402` on every free path — friend key, internal bearer and `auto` — because the router relays the upstream challenge and never floats the cost. The refusal runs before the availability check, so a never-probed caller-paid model is `402`, not `503`.
- **Weave Router as a first-class upstream:** `weave-upstream.mjs` serves 16 `claude-*` router ids (bare ids plus the two `-high` effort labels mapped to their base model) against `https://router.weaveos.com`, keyed by `WEAVE_API_KEY` from the operator's `env.d`. They are `tokens` class. They only answer once Weave credits are enabled for the organisation; until then they stay out of the healthy catalog instead of failing at call time.
- **`protocol.mjs` added, not yet wired:** pure translation between Anthropic Messages and the router's canonical OpenAI shape, preserving `thinking`, `budget_tokens` and `cache_control` markers verbatim. No request path calls it yet; `callUpstream` and inbound `POST /v1/messages` are still to do.
- **Repo-local key CLI:** `bin/router-auth.mjs` mirrors the on-box `router-auth key add|list|revoke` verbs over `POST|GET|DELETE /v1/internal/keys`, so a key can be issued from a laptop with `ROUTER_URL` + `INTERNAL_BEARER` and no SSH. It validates names and ids before any request and masks any full key that appears in output.
- **Access tokens documented:** README gains "Access tokens (skip x402)" (endpoint, exact token curl, all three issue/list/revoke methods, what a token does and does not cover, fail-closed `401`) and "Billing classes" (the three classes plus the paid-vs-bearer matrix). Measured live: no token → `402`, valid token → `200` with `x-router-auth: api_key`, invalid token → `401`.
- **Website:** a "How it works" section (free reads, prepare → meter → invoice → settle, the three rails, MCP surface, the three billing classes with the access matrix, honest limits), a pre-rendered inline SVG architecture diagram with its Mermaid source kept in a `<details>`, GitHub links in the hero and footer, and canonical + Open Graph/Twitter metadata. Still exactly one local script and one local stylesheet, no CDN, and no `og:image` because no such asset exists.
- **Tests:** two new website tests — the token block shows a copyable call with a `nuri_sk_...` placeholder, and no file under `public/` contains a real `nuri_sk_[0-9a-f]{48}` literal. website 19/19.

## 2026-12-10 — The x402 billing class is never free — eminmahrt

- **No free route to a caller-paid upstream:** a model in `x402ModelIds` is refused on every free path — friend key, internal bearer, and `auto` — with `402` and `upstream_billing: "x402"`. It is never a `503`: the model can answer, it is simply not free.
- **Refused before availability:** the route-level guard runs before the servability check, so a never-probed caller-paid model answers `402` instead of `503`.
- **`auto` cannot spend:** `resolveCandidates` drops caller-paid models from every pool, so automatic routing can never fall over onto one. When nothing free is left but a caller-paid model would answer, the free caller gets `402`, not `503`.
- **Never probed, still sellable:** a caller-paid upstream is excluded from the background prober, from the internal health catalog and from the public model tester — a probe would spend the operator's money. It stays advertised as sellable until a real call reports it down.
- **Tests:** friend key, internal bearer and `auto` all refuse; a subscription model next to them stays free; never-probed x402 models stay listed; the public tester rejects them. postpriced 49/49.

## 2026-12-10 — Third billing class: caller-paid x402 upstreams — eminmahrt

- **Three classes:** `upstream_billing` is now `subscription` (flat-rate plan quota), `tokens` (operator credit) or `x402` (the caller pays the upstream per call). `x402ModelIds` in the deployment JSON names the third class; it must be a subset of `modelIds` and disjoint from `subscriptionModelIds`, and startup fails closed otherwise.
- **Nothing is free in the x402 class:** the router relays the upstream's own challenge and never floats the cost, so a bearer key must not reach such a model. The refusal itself lands in the next slice; this one publishes the basis.
- **Website:** the status table and the model detail name the third basis ("Per call (x402)"); a missing basis is still never presented as any of them.
- **Tests:** three-class catalog test, two fail-closed config tests, one website label test; the live deployment asserts an empty `x402ModelIds`. postpriced 47/47, deployment + website green.

## 2026-12-05 — Deploy outage fixed, catalog names each model's upstream billing — eminmahrt

- **Outage:** deploy run 47493404430 built `e00af33`, then failed with `unknown flag: --mount type`: `scripts/deploy.sh` passed every bind mount as ONE argument. The old container had already been removed, so nginx answered 502 until the router was restarted by hand from the card session with the live container contract on the new image. Proof afterwards: public `/healthz` revision `e00af33`, `minimax-m4` in `/v1/models`, unpaid chat 402.
- **Deploy script:** a mount is two arguments again (`--mount`, then its spec). The exact start command now runs once as a throwaway container while the live container is still up, so a malformed flag fails before anything is cut over. A new image that fails the loopback revision gate is replaced by the previous image with its own build identity. The stub `docker` in `deploy.test.mjs` refuses the one-argument mount shape, as the daemon does.
- **Upstream billing:** every `/v1/models` entry carries `upstream_billing`: `subscription` (23 models: Z.ai Coding Plan 11, Kimi Coding 6, Antigravity 5, MiniMax M Plan 1) or `tokens` (25 AllModels models, including `kimi-k3.1-pro`). `subscriptionModelIds` in `deployment-direct.json` is validated against `modelIds`; the website's status table and model detail show the same label.

## 2026-12-05 — MiniMax M4 on the M Plan, wired like Kimi Coding — eminmahrt

- **New upstream:** `minimax-m4` is MiniMax's `MiniMax-M4` (released 2026-12-03, 1M context) on the operator's MiniMax M Plan through the plan's OpenAI-compatible endpoint `https://api.minimax.io/v1`, on its own key (`MINIMAX_API_KEY`). Same shape as the Kimi Coding route: a direct upstream for paid chat, internal token access (including SSE), health probes and public mini-tests. Every path sends the vendor's own model ID; the router ID never reaches MiniMax.
- **Thinking:** M4 always reasons. Normal calls default to `reasoning_effort: max`; an explicit caller value is passed through; probe-sized budgets (64 tokens or less) get `low` so the answer still has room.
- **Tariff:** $0.816 in / $3.162 out per 1M tokens and $0.002 per request (MiniMax's list price plus the 2% margin). Second in the frontier order behind `k3.1-pro`, and counted as a vision model for auto routing.
- **Deploy:** `scripts/deploy.sh` appends every `*.env` under `/etc/llm-x402-direct/env.d` after the inherited container env and before the build identity, so a brand-new key reaches the next container without a manual restart. On the host, `router-auth minimax-key` writes the key there and into `router.env.live`.
- **Fail closed:** a configured MiniMax model without a valid key stops startup, exactly like Kimi.
- **Tests:** routing, billing, probe and public-test coverage for MiniMax, a deploy test for the operator additions, suite 355/355.

## 2026-12-05 — No router rate limits; internal endpoint fails over on an exhausted subscription — eminmahrt

- **What happened:** a turn on `gemini-4-neon-xhigh` ended with `429 Resource has been exhausted (e.g. check quota)` (`RESOURCE_EXHAUSTED`). That is Google Antigravity's quota message; the router only passed it through. The production DB shows no unpaid quote in the six hours before, so no router-side limiter was involved. The router was still the weak point for a second reason: `fallbackOnQuota` is `false`, so one exhausted model ended the turn while other providers were healthy.
- **Rate limits removed from the request path:** the outstanding-quote cap (8 per 10 min) and the generation concurrency cap (2) in `postpriced.mjs`, the per-payer concurrency cap in the legacy direct mode of `server.mjs`, and the 2-request cap in `abliterated.mjs`. The L402 rail follows. An anonymous unsigned request now costs the provider one unpaid generation without a router bound; the quote TTL is unchanged.
- **Failover for the internal endpoint:** `/v1/internal/chat/completions` resolves the tiered fallback chain by default and answers from the next healthy model (`X-Router-Model` names the served one). `X-No-Fallback: 1` keeps the strict per-model `429`. Public paid and API-key paths are unchanged (strict, `fallbackOnQuota: false`).
- **Not touched, on purpose:** the anonymous website model-tester (20 tests per hour shared by all visitors, 2 concurrent) and the expert GPU caps (concurrency, rolling 24-hour request window) are spend guards on separate products, not limits on the API.
- **Tests:** five cap tests rewritten as no-cap tests, new failover test with the exact Google message, strict tests now send `X-No-Fallback` explicitly, suite 352/352.

## 2026-12-05 — First unattended deploy: the runner could not reach the deploy lock — eminmahrt

- **Root cause:** the self-hosted runner is a dedicated user, and the production root `/opt/llmgateway` is `700 root`. `scripts/deploy.sh` opened its mutex inside that root, so the first runner deploy failed in 17 seconds with `deploy.lock: Permission denied`, before touching anything.
- **Fix:** the mutex moved to `/run/lock/llm-x402-direct-deploy.lock`, opened read-only before `flock`, so a manual root deploy and the runner serialise on one lock without either being able to write the other's files. The sealed production root stays sealed.
- **Runner:** `router-vps` registered from the API token, service user `runner` (password locked, Docker group only), service restarts on failure. A queued run for the superseded commit `6ea545d` was cancelled before the runner came online so no old revision gets deployed.
- **Tests:** cross-user lock contention test added (a held lock blocks the cutover), suite 351/351. This commit is the first one the runner deploys; its Actions run is the proof.

## 2026-12-05 — deploy.sh now inherits the live prepaid container contract — eminmahrt

- **Root cause:** `scripts/deploy.sh` targeted a container that never existed on the host (`llm-x402-direct`, writable rootfs, no cap-drop, no security option), while production runs `llm-x402-direct-prepaid` read-only with ALL capabilities dropped, `no-new-privileges` and a readonly certs mount. A runner deploy would have replaced a hardened container with a weaker one.
- **Fix:** the script inherits the whole contract from the running container: env including injected secrets, bind mounts with their readonly flag, network mode re-resolved to the CLIProxyAPI container name (survives a CPA recreation), restart policy, read-only rootfs, CapDrop, SecurityOpt.
- **Unpaid proof** now sends `max_tokens: 256`: reasoning models spend a 1-token budget on thinking and fail generation before any invoice exists, which turned the proof into a false 502.
- **Preflight against live docker** caught an empty mount element that would have become an empty `docker run` argument; it is filtered and covered by the stub test.
- **Tests:** three stub tests (inheritance, wrong-revision gate, non-402 gate), suite 350/350. The self-hosted runner still needs its registration token.

## 2026-12-05 — Probe accepts CLIProxyAPI max_tokens cap naming — eminmahrt

- **Root cause:** `claude-opus-5-5-high` answered probes with HTTP 200 but `finish_reason: "max_tokens"` and empty content. The classifier only accepted `length`, so a working model was marked down. Both spellings now classify as healthy when completion tokens prove upstream work. Regression test included, suite 350/350.
- **Live:** deployed `4380a07` from the card session with the exact prepaid container contract (read-only root, cap-drop, `container:cliproxyapi` network, inherited env and mounts). Loopback and public `/healthz` both report revision `4380a07`, unpaid chat answers 402, 41 catalog entries healthy.

## 2026-12-05 — Antigravity back with new account, five frontier models live-probed — eminmahrt

- **Upstream:** new Google Antigravity OAuth credential (`njamakuja@gmail.com`, project `aico...mers`) via CLIProxyAPI `-antigravity-login`. The suspended `eminhenri@gmail.com` credential moved back to quarantine. Kimi Coding is configured as an OpenAI-compatible provider with Emin's API key; upstream answers 429 weekly-quota until the 7-day window resets.
- **Catalog:** `gemini-4-neon-xhigh`, `gemini-4-hydrogen-xhigh`, `gemini-4-carbon-high`, `claude-opus-5-5-high`, `claude-sonnet-5-5-high` added. Every one returned a live HTTP 200 with content before being enabled. `deployment-direct.json` now configures `auto` plus 47 model IDs.
- **Pricing and context:** flagship subscription tier 2/8 USDC per million + 0.002 request fee. Gemini publishes the 1M family window, Claude 200k.
- **Proof:** suite 349 tests, 0 failures. Hermes `402router` model list carries the same five IDs. Live router deploy is still pending.

## 2026-12-04 — Full AllModels catalog: 43 configured model IDs — eminmahrt

- **Coverage:** all 24 authenticated AllModels.io catalog IDs are now reachable. Added `ergo-abliterated`, `deepseek-v4.1-flash-ultrafast`, `glm-5.3-flash-ultrafast` and every `:floor` / `:nitro` routing variant of the eight AllModels base models as `<base>-floor` / `<base>-nitro`. `deployment-direct.json` now configures `auto` plus 42 model IDs.
- **Pricing:** `:floor` / `:nitro` variants bill exactly like their base model via the suffix fallback in `tariff.mjs`. The three new base models use the base tariff (1/3 USDC per million + request fee) until a cost-based override is set.
- **Context:** new IDs publish the authenticated AllModels catalog window; variants inherit their base model's window. 1M context for ergo and deepseek-ultrafast, 1,000,000 for glm-5.3-flash-ultrafast.
- **Proof:** CLIProxyAPI hot-reloaded 19 new aliases without a restart. Live upstream probes returned HTTP 200 for `ergo-abliterated`, `deepseek-v4.1-flash-ultrafast`, `glm-5.3-flash-ultrafast` and `kimi-k3.1-pro-nitro`. Suite: 349 tests, 0 failures. The Hermes `402router` model list carries the same 19 new IDs.

## 2026-12-04 — GitHub Actions auto-deploy, no server backups — eminmahrt

- **Pipeline:** `.github/workflows/deploy.yml` runs the full suite on every push to `main`, then deploys on the self-hosted `router-vps` runner. `scripts/deploy.sh` inherits the live container's secrets, bind mounts, network mode and restart policy, builds `llm-x402-direct:<short-sha>`, cuts over under the existing deploy lock, and proves loopback plus public `/healthz` revision equality and an unpaid 402.
- **No backups, no rollback containers:** old `llm-x402-direct` images are pruned after a green proof. Rollback is `workflow_dispatch` with the previous commit SHA. Setup and rollback steps: `docs/AUTO-DEPLOY.md`.
- **Coverage:** `scripts/deploy.test.mjs` drives the real script against stub `docker`/`curl` binaries and covers secret inheritance, mount/network reuse, the health gate, the 402 gate and pruning. No daemon, network or funds. The script has not run against the live host yet; the runner is not registered.
- **Cleanup:** removed the three committed `public/*.orig` backup files.

## 2026-11-30 — Removed suspended Google Antigravity upstream — eminmahrt

- **Proxy disabled:** Quarantined the suspended Antigravity OAuth credential outside CLIProxyAPI's watched auth directory, retaining a root-only backup for the provider appeal. This stops the recurring upstream probes and all Antigravity-backed inference without disrupting Kimi, Z.ai, or AllModels on the same proxy.
- **Catalog and routing:** Removed all 12 dependent IDs: nine Gemini models, two Antigravity-hosted Claude models, and GPT-OSS 120B. Removed them from the paid catalog, automatic routing, expert failover, thinking hints, context metadata, tariffs, public documentation, and model search. Smart Auto now starts with `k3.1-pro`; experts fail over between `k3.1-pro` and `glm-5.4`. Legacy internal Neon requests execute on `kimi-k3.1-pro` with the caller's reasoning level and return the actual model header; other retired-ID requests return HTTP 429 tombstones instead of 404 so legacy code.emin.de failover reaches DeepSeek while its source deployment awaits smartcard access.
- **Orbs and regression coverage:** Moved flat-price Orbs to subscription-backed `glm-5.3-flash` and `glm-4.5-air`. Deployment tests reject every retired ID across the catalog and routing lists; the full offline suite passes 345/345.

## 2026-11-27 — Opt-in Numes AI (`numes/*`) prepaid-float upstream — eminmahrt

- **Numes upstream adapter (`numes-upstream.mjs`, `numes-upstream.test.mjs`):** Added `createNumesClient`, `usdCostToAtomic`, `satsCostToAtomic` (ceil-rounded atomic USDC from USD or satoshi `usage.cost`), and `addNumesMargin` (default `+2%`, configurable via `NUMES_MARGIN_BPS`).
- **Router integration (`prepaid-streaming.mjs`, `postpriced.mjs`, `server.mjs`, `deployment-direct.json`):** Added `NUMES_API_KEY`, `NUMES_MODELS`, `NUMES_CURRENCY` (`usd` / `btc`), `NUMES_MANAGEMENT_KEY`, `NUMES_MARGIN_BPS`, and `NUMES_LOW_BALANCE_WARN` wiring. `numes/*` routes strip the prefix upstream, preserve caller parameters without injecting `reasoning_effort: "max"`, skip background probes/jobs/`auto` tiering/public mini-tests, auto-hide on live upstream failure (`402`/`429`/`5xx`), support realtime prepaid SSE streaming, and expose internal owner routes `GET /v1/internal/numes/credits` and `GET /v1/internal/numes/models` plus `numes` metadata on `/healthz`.

## 2026-11-26 — Hardened `$0.05` Orbs & Pure-402 Recurring `/v1/jobs` — eminmahrt

- **Hardened `$0.05` flat Orbs (`deployment-direct.json`):** Tightened `orbs` to `maxTtlS: 300`, `maxCalls: 25`, and `["gemini-3.5-flash-lite", "gemini-3-flash"]` (removing expensive Ultra/Pro and AllModels cash-burn models from flat `$0.05` exposure), with matching coverage in `deployment.test.mjs` and `orbs-gate.test.mjs`.
- **Pure-402 recurring jobs (`jobs.mjs`, `jobs.test.mjs`, `mcp.mjs`, `postpriced.mjs`):** Added SQLite `jobs` & `job_runs` with a 5-field UTC cron scheduler (`runDueJobs`, crash-safe lease recovery, busy-credit skipping, and auto-pause on `paused_insufficient_credit`), billing per completed run from `prepaid_accounts` (`Bearer <credit_key>` or `L402 <token>:<preimage>`), optional EOA / Safe `isOwner` / ERC-1271 `owner_address` signature verification & `/v1/jobs/:id/rebind`, and matching MCP tools (`create_job`, `list_jobs`, `get_job_runs`, `delete_job`).

## 2026-11-25 — Agent delegation & council discovery docs — eminmahrt

- Added `## 0. One-line task delegation & multi-model councils` to `public/llms.txt` and `## Quickstart 0` to `README.md`, showing exact `wallet.nuri.com` `POST /v1/chat/completions` delegation, parallel multi-model council patterns, and `blockrun/*` +2% router-of-routers forwarding.

## 2026-11-25 — Tool-call health classification fix, nginx `/v1/orbs` header buffers, CPA DeepSeek order — eminmahrt

- Fixed `classifyProbe` in `credit-health.mjs` so HTTP 200 responses returning valid `choices[0].message.tool_calls` (with empty/`null` `content`) classify as `healthy` (`ok`) instead of `upstream_error` (`down`).
- Increased nginx proxy header buffers (`proxy_buffer_size 32k; proxy_buffers 8 32k; proxy_busy_buffers_size 64k;`) in `/etc/nginx/sites-enabled/router.paymentrequired.com` so `/v1/orbs` 12-chain `PAYMENT-REQUIRED` headers return `402` instead of `502`.
- Reordered CPA `deepseek-v4.1-flash-abliterated` & `deepseek-v4.1-flash-uncensored` provider priority to `["experiential", "lyber", "hopper", "refuseless"]` after live audit exposed >90s `hopper` stalls.

## 2026-11-24 — Manageable API keys (`nuri_sk_*`), `beta-3` +2% AllModels & tiered pricing, strict availability, and `POST /v1/auto/chat/completions` — eminmahrt

- **Manageable API keys (`api-keys.mjs`, `/v1/internal/keys`, `router-auth key add|list|revoke`):** SQLite `api_keys` table storing only SHA-256 hashes (plaintext `nuri_sk_<48-hex>` returned once at creation), per-key request/token counters, immediate revocation, and zero-402 auth on `/v1/chat/completions` (JSON + realtime SSE), `/v1/auto/chat/completions`, and `/mcp` (`chat` + `ask_expert`); invalid/revoked `nuri_sk_*` keys fail closed with `401`.
- **Tariff `beta-3` (`tariff.mjs`):** Priced every AllModels route at verified live primary-provider cost + 2% margin (`glm-5.3-flash-abliterated` `0.161415/0.53805`, `deepseek-v4.1-flash-*` `0.32283/1.29132`, `kimi-k3.1-pro` `1.61415/3.2283`, `glm-5.3-abliterated` `3.2283/5.3805`, `qwen3.8-27b-abliterated` `2.1522/8.6088`) and tiered subscription pools (`Ultra $5/$20`, `Pro $2/$8`, `Workhorse $0.8/$2.5`, `Fast $0.2/$0.6`). Moved `glm-5.3` exclusively into Z.ai (`ZAI_MODELS`) and dropped the duplicate AllModels CPA alias.
- **Strict model availability & prompt reset recovery:** Disabled silent downgrade on explicit models (`fallbackOnQuota: false` in `deployment-direct.json`), returning `429`/`503` with `reset_at` when unavailable; `credit-health.mjs` now derives `resets_at_ms` from `resets_in_seconds` too, and `postpriced.mjs` re-probes due resets every 60s so recovered models reappear promptly.
- **Smart auto-router & live bug fixes:** Added deterministic zero-dependency classifier (`auto-router.mjs`) behind dedicated `POST /v1/auto/chat/completions` (`fast` / `balanced` / `frontier`, `X-Router-Auto-Tier` / `X-Router-Auto-Reason`, vision & context-window filtering), expanded `expertModelIds` to a 5-model healthy chain (`gemini-4-hydrogen-xhigh`, `claude-opus-5-5-high`, `k3.1-pro`, `glm-5.4`, `gemini-4-neon-xhigh`), and added `orbs_healthy` probing in `orbs-gate.mjs` + `/healthz`.

## 2026-11-24 — Z.ai Coding Plan (`glm-5.4` family), `auto` tier routing & quota failover, `Resets in` ISO parsing — eminmahrt

- Wired Z.ai Coding Plan (`https://api.z.ai/api/coding/paas/v4`) into server CPA (`glm-5.4`, `glm-5.3`, `glm-5.3-flash`, `glm-5.2`, `glm-5.1`, `glm-5-turbo`, `glm-5`, `glm-4.7`, `glm-4.6`, `glm-4.5`, `glm-4.5-air`; dropped `glm-5.3-flashx` which returned plan code `1311`) and added sequential Z.ai probing so per-key concurrency never triggers false 429s; added `zai` bucket to `/v1/internal/quota` and `router-auth zai-key`.
- Added virtual `auto` model + `autoTierOrder` + `fallbackOnQuota: true` across `/v1/internal/chat/completions`, `prepaid-streaming.mjs`, and `executePaid`: requests select the highest healthy tier and automatically downgrade on cooldown or live `429`/`5xx` (while respecting tariff caps on public paid routes and `X-No-Fallback: 1`), exposing `X-Router-Model` and `X-Router-Fallback-From`.
- Fixed `Resets in XhYmZs` / `reset after XhYmZs` cooldown parsing in `credit-health.mjs` so Google Antigravity cooldowns populate exact ISO `reset_at` / `resets_at_ms`; raised `server.requestTimeout` to `620s` for long reasoning streams.

## 2026-11-15 — Orb model response window raised to 65,536 tokens — emino

- Replaced the inherited fixed 8,192-token gateway ceiling with configurable `ORB_MAX_TOKENS_CAP=65536`; the dispatcher passes the same budget to goose as `GOOSE_MAX_TOKENS` through `ORB_MAX_TOKENS`. This is a per-response ceiling, not the model's 1,048,576-token context window.
- Live proof: `orb-3d82f5047a48` completed in 3.98 seconds and confirmed `TOKEN_BUDGET=65536`. Updated image `orb:goose-1.59.0` ID `sha256:bddd7a6bbe715a8460be35a805261c43b7ef482f75bbfe13ec9cc6bbd130f126`. Previous dispatcher and unit backups retained on the Orb host.

## 2026-11-15 — Orbs coding harness replaced with goose CLI — emino

- Replaced Hermes Agent 0.15.2 with pinned goose CLI 1.59.0 in the Orb image. Preserved memoryless execution, the developer tools, 40 public turns, DeepSeek, the per-Orb model/call-capped gateway token, and router-only inference; no direct-provider fallback was added.
- Live `orb:goose-1.59.0` image ID `sha256:4a0926899151fde515f989c7c3b3dee471e25d1b14be390a1308b4472dae9e86`. Owner Orb `orb-23882ae766e3` completed in 3.99 seconds under gVisor, executed a shell command, and returned `GOOSE_ORB_OK` using `deepseek-v4.1-flash-abliterated`.
- Rollback retained: image `orb:7`, ID `sha256:0c8a3b895508d789e8c7a1c8ac4b0d95b52d3a66aee7f7819131bfbfcedbf72a`, and unit backup `/srv/orbd/orbd.service.before-goose-20261115`.

## 2026-11-10 — [RELEASE] live-2026-11-10-7f50b07: four dead free IDs removed, GPU Off honored — emino

- `7f50b07` Merge PR #36 is live since 2026-11-10T06:18:15Z. Configured catalog: 17 paid + 8 free IDs. The four removed IDs (`nvidia/nemotron-3-super-120b-a12b:free`, `nvidia/nemotron-3.5-content-safety:free`, `poolside/laguna-s-2.1:free`, `poolside/laguna-xs-2.1:free`) return HTTP 404 `Unknown model`. `abliterated/qwen3.8-27b` is absent from the internal catalog while Off.
  Deploy: router.paymentrequired.com (46.225.27.102, Docker `llm-x402-direct:7f50b07`).
  Proof: 3 × 242 VPS tests passed; independent review: **APPROVE**. Unpaid chat and orbs return HTTP 402; the orbs amount is `50000`. Postdeploy, 23/25 retained IDs returned HTTP 200 with nonempty responses. Only `google/gemma-4-26b-a4b-it:free` and `google/gemma-4-31b-it:free` remain on temporary shared-pool HTTP 429 and were intentionally kept.
  Rollback: container `llm-x402-direct-rollback-20261110T061814Z` (stopped); DB backup `/opt/llmgateway/x402-direct/state/before-7f50b07.sqlite`.
  PR: https://github.com/nuri-com/router-paymentrequired-com/pull/36.

## 2026-11-15 — Hidden models and Xiaomi Token Plan removed — emino

- Removed unreachable `qwen3.8-27b-abliterated`; failing free IDs `google/gemma-4-26b-a4b-it:free`, `google/gemma-4-31b-it:free`, `liquid/lfm-2.5-2.6b:free`; and Xiaomi `mimo-v2.6-flash` / `mimo-v2.6-pro`. Total configured catalog 21 → 15 (10 paid + 5 free).
- Removed Xiaomi from active local Hermes models and credential/discovery pools. Removed the cancelled StepFun and Xiaomi Token Plan upstream blocks from server CPA; protected configuration backup retained.
- Orbs moved from its removed MiMo model to user-selected `deepseek-v4.1-flash-abliterated` after live benchmarks: complete answers in 1.02–1.35 seconds (147–192 output tokens/s with 256-token budget).

## 2026-11-15 — Cancelled StepFun and Meta Muse subscriptions removed — emino

- Removed `step-3.7-flash`, `step-5-preview`, `muse-wonder-1.0` and `muse-wonder-1.0-contributor` from `modelIds`; paid configured catalog 17 → 13 and total configured catalog 25 → 21. Active Orbs already used `mimo-v2.6-flash` and is unchanged.
- Removed StepFun and all Muse entries from active local Hermes config, Meta entries from its credential/discovery pools, and Meta credentials from local and server CPA auth directories. Protected backups retained outside active auth directories.
- Applied only the live container's `deployment-direct.json`, preserving image `llm-x402-direct:toolcalls-20261111`, other credentials, payment state and runtime patches. Previous router configuration backed up at `/opt/llmgateway/x402-direct/state/deployment-before-remove-stepfun-20261115.json`.
- Verification: deployment regression test passed; `/healthz` healthy; `/v1/model-tests` has 21 configured IDs and no `step-*` or `muse-*` IDs.

## 2026-11-10 — Vier dauerhaft tote Free-IDs entfernt, GPU-Katalog respektiert Off; nicht deployed — emino

- `68ff36d` `nvidia/nemotron-3-super-120b-a12b:free`, `nvidia/nemotron-3.5-content-safety:free`, `poolside/laguna-s-2.1:free` und `poolside/laguna-xs-2.1:free` aus der aktuellen Runtime-Konfiguration entfernt (Free 12 → 8). Evidence `router-hidden-models-20261110.json`: alle vier 404 dauerhaft nicht verfügbar. Beide Gemma-Free-IDs bleiben trotz temporärer Shared-Pool-429; alle 17 Paid-IDs einschließlich `qwen3.8-27b-abliterated` (neue Probe 200) sowie Tarife, Orbs und Provider-Routing unverändert. Historische Evidence unangetastet.
- `68ff36d` `/v1/internal/models` listet `abliterated/qwen3.8-27b` nur bei manuell enabled, weiterhin mit `on_demand: true`; bei Off fehlt die ID und Inferenz bleibt 409. Öffentlicher Katalog weiterhin ohne GPU-ID. Tests ergänzt für Off-Abwesenheit, On-Präsenz, Public-Ausschluss und die vier entfernten Free-Präfixe.
- Tests: **NOT RUN locally** wegen Cloud-only-Regel; `git diff --check` bestanden. Remote-Ausführung und Review durch Parent ausstehend. Nicht gemergt, nicht deployed, keine Live-Änderung.

## 2026-11-09 — [RELEASE] live-2026-11-09-9b0fc69: Claude-Stilllegung live, 16 bezahlte IDs — emino

- Deployed commit `9b0fc69` (Merge PR #34, enthält die abliterierten Modelle aus PR #33 `541bd09`), vorher `1690130`. Bezahlte konfigurierte IDs 17, öffentlich serviert 16: `qwen3.8-27b-abliterated` bleibt konfiguriert, ist aber nicht im Katalog (Grund unten). Kein Schema-, Tarif-, Journal- oder Billing-Wechsel; alte Rechnungen bleiben lesbar.
  Deploy: router.paymentrequired.com (46.225.27.102, Docker `llm-x402-direct:9b0fc69`, Port 8404), 2026-11-09T14:39Z, `built_at` 2026-11-09T14:39:39Z.
  Proof: `/healthz` revision `9b0fc69`, `orbs: true`, `mode: exact-after-answer`. Öffentlicher Chat ohne Bezahlung für `glm-5.3-abliterated` und `glm-5.3-flash-abliterated` (max_tokens 512) → je 402. `/v1/internal`: beide antworten `GLM-ABLIT-OK` bzw. `FLASH-ABLIT-OK` ohne Verweigerung (refuseless). Billing über die Hermes-CLI gegen den Router: exakte Antworten, Rechnung nach tatsächlicher Nutzung. `deepseek-v4.1-flash-abliterated` und `k3.1-pro` unverändert (`OLD-OK`). `/v1/models`: 22 IDs, davon 16 bezahlt, kein `claude-*`.
  Rollback-Handle: Container `llm-x402-direct-rollback-20261109T143938Z` (gestoppt), DB-Backup `/opt/llmgateway/x402-direct/state/before-9b0fc69.sqlite`. Rückbau der Modelle selbst: eine Zeile je ID (siehe Eintrag `[RELEASE-VORBEREITUNG]` vom selben Tag). PR: https://github.com/nuri-com/router-paymentrequired-com/pull/34.
- **Vorbehalt `qwen3.8-27b-abliterated`:** konfiguriert, aber ohne Provider. Die Provider-Endpunktliste von allmodels ist für die ID leer, ein direkter Aufruf endet nach 122 s in **502** („Upstream failed or returned an incomplete answer; nothing was charged", requestId `087f953c-a0b0-4afa-b975-1d37ac5329b6`, nachgestellt 2026-11-09). Deshalb fehlt die ID in `/v1/models`, obwohl `deployment-direct.json` sie führt; `modelIds` (17) und Katalog (16) weichen damit bewusst voneinander ab. Kein Rückbau nötig — die ID kommt zurück, sobald wieder ein Provider antwortet.
- Doku-Nachtrag: der `postpriced.mjs`-Kommentar zum Expert-Slot behauptete, eine explizite leere `expertModelIds`-Liste sei legal. Tatsächlich wirft `normalizeModelIds` bei `[]` (anders als `abliteratedModelIds`, das oberhalb gesondert behandelt wird); nur der Default-Pfad darf leer filtern, und das ist legal, weil `createExpert` null IDs nimmt und `ask_expert` dann 503 antwortet. Kommentar entsprechend präzisiert, plus eine Assertion auf den Wurf bei `expertModelIds: []`.

## 2026-11-09 — [RELEASE-VORBEREITUNG] Claude-Familie aus dem Katalog stillgelegt, nicht deployed — emino

- Ursache (live nachgewiesen): alle vier Claude-IDs (`claude-fable-5-1`, `claude-haiku-5-5`, `claude-opus-5-5`, `claude-sonnet-5-5`) antworten upstream **503 `auth_unavailable`**; die CPA-Auth-Datei `claude-727724a9` existiert, der Upstream sagt aber `permission_error: OAuth authentication currently not allowed for this organization`. Es gibt hinter der Datei kein funktionierendes Claude-Abo. Die übrigen 18 servierten Modelle bestehen die Probe.
- Basis `541bd09` (PR #33, enthält `1690130` plus die drei abliterierten Modelle): alle vier IDs aus `modelIds`, `expertModelIds`, `adaptiveThinkingModelIds` und `answerableModelIds` entfernt. Bezahlte konfigurierte IDs 21 → 17. `expertModelIds` = `['k3.1-pro']` (Kimi-Route, gleiche Preis-/Deckel-Logik), `adaptiveThinkingModelIds` = `[]` (Claude war die einzige Familie), `answerableModelIds` = nur noch die beiden mimo. Default-Modell, Orbs, freie Liste, Tarife, `abliteratedModelIds` unverändert; die drei neuen abliterierten IDs bleiben.
- Tote Konfiguration mit entfernt: die vier 1M-Einträge in `MODEL_CONTEXT` (Claude hatte nie einen `MODEL_TARIFFS`-Override, fällt also ohnehin auf den Basistarif). `postpriced.mjs`-Experten-Default von `claude-opus-5-5` auf `k3.1-pro`; `scripts/check-inspector.mjs`-Fixture von `claude-opus-5-5` auf `gemini-4-argon-high` plus explizitem `expertModelIds`, weil der Default im Fixture sonst ins Leere filtert.
- `deployment.test.mjs`: 21 → 17, Claude-IDs aus der Muss-Liste entfernt, neue Assertion „kein `claude-*` in irgendeiner der vier Katalogsmengen" und `expertModelIds === ['k3.1-pro']`. README: Abschnitt „Retired upstreams" mit Ursache und Rückbauweg (eine Zeile je ID, kein Schema-/Journal-/Billing-Wechsel, alte Rechnungen bleiben lesbar).
- Rückbaubar: IDs wieder in `modelIds` + Expert-Slot + `MODEL_CONTEXT`-Zeilen aufnehmen, sobald der Upstream wieder antwortet.
- Tests: siehe Commit (volle `npm test`-Suite, Basis-Baseline `541bd09`, Negativkontrolle). Nicht verifiziert: kein bezahlter Live-Call, nichts deployed.

## 2026-10-30 — Drei abliterated allmodels-Modelle in den Router-Katalog, nicht deployed — emino

- Live-Basis `1690130`: `glm-5.3-abliterated`, `glm-5.3-flash-abliterated` und `qwen3.8-27b-abliterated` in `modelIds` (bezahlte IDs 18 → 21), Kontexte exakt aus der Live-Probe (1048576 / 1048576 / 262144). Default-Modell, Orbs, Expert-Slot und `abliteratedModelIds` (GPU-Pfad) unverändert.
- Alle drei sind vorher live gegen allmodels geprüft: `ABLIT-OK`, Tool-Calls ok, kein Fehler in 3 (glm) bzw. 4 (qwen) Samples. Provider-Order je ID im CPA-Payload-Override: glm-5.3-abliterated `abliteration>experiential>refuseless`, glm-5.3-flash-abliterated `experiential>refuseless`, qwen3.8-27b-abliterated `audn` (langsam, 3434–13810 tps nur nominal). Evidence `~/.hermes/cache/scratch/am-abliterated-probe/summary.json`.
- Tarif kostenbewusst mit derselben Marge wie deepseek (Basistarif 1/3 gegen 0.3165/1.266 gemessene Kosten ≈ 3.16×/2.37×): glm 10/12.5, qwen 6.7/20, glm-flash bewusst Basistarif 1/3 (preisgünstige Bild-/1M-Stufe). Anfragegebühr überall 0.002, signierter 1-USDC-Deckel unverändert.
- Tests: `npm test` 241/241 (Basis `1690130` 238/238). Negativkontrolle ohne Implementierung: 5 rot, nach Wiederherstellung grün. Nicht verifiziert: kein bezahlter Katalog-Call gegen allmodels, nichts deployed, keine Live-Inference in dieser Runde.

## 2026-10-28 — [RELEASE] live-2026-10-28-1690130: ChatGPT/Codex-Modelle aus dem Router-Katalog entfernt — emino

- Deployed commit `1690130`: `gpt-6.1-sol` und `codex-auto-review` aus `modelIds` und Kontext-Tabelle entfernt; Daybreak war im Live-Katalog nicht vorhanden. Bezahlte konfigurierte IDs 20 → 18. ChatGPT-Fallback aus der Expert-Defaultliste sowie Website-/Dokumentationshinweise entfernt.
  Deploy: router.paymentrequired.com (46.225.27.102, Docker `llm-x402-direct:1690130`, Port 8404), 2026-10-28T12:18Z, vorher `30baaf8`. Cutover-Skript: Inflight-Gate leer, Watchdog gestoppt/gestartet, etwa 12 s Cutover-Fenster.
  Proof: `/healthz` revision `1690130`, `orbs: true`. Öffentlicher Chat ohne Bezahlung → 402; unbezahlte Orbs → 402, 50000 atomic. Entfernte Modelle (`gpt-6.1-sol`, `codex-auto-review`, `gpt-daybreak-blue-latest`) antworten mit HTTP 400. 18 bezahlte IDs im Katalog.
  Rollback-Handle: Container `llm-x402-direct-rollback-20261028T121759Z` (gestoppt), DB-Backup `state/before-1690130.sqlite`. PR: https://github.com/nuri-com/router-paymentrequired-com/pull/31.

## 2026-10-12 — [RELEASE] live-2026-10-12-67a1174: Muse Wonder 1.0 statt Muse Spark 1.3 — emino

- `67a1174` Katalog: `muse-wonder-1.0` + `muse-wonder-1.0-contributor` neu (Kontext 1048576), `muse-spark-1.3` + `muse-spark-1.3-contributor` entfernt. Orbs-Modelle: `mimo-v2.6-flash`, `muse-wonder-1.0`, `gpt-5.6-luna`. 4 Dateien, +8/-8. Tarif unverändert (Basis-Tarif, kein Override).
  Deploy: router.paymentrequired.com (46.225.27.102, Docker `llm-x402-direct:67a1174`, Port 8404), 2026-10-12T20:01Z, vorher `8d7dabb` (Live-`/app` md5-gleich mit git). Cutover-Skript: Gate leer, Watchdog gestoppt/gestartet, etwa 12 s ohne Router.
  Upstream: CPA 7.3.16 lädt `muse-wonder-*` aus `router-for-me/models` (Commit `e11df623`), nach `systemctl restart cliproxyapi`. Abo-Credential Meta (support@nuri.com).
  orbd (178.105.82.203): `ORB_PUBLIC_MODELS` auf `muse-wonder-1.0`, Backup `orbd.service.before-muse-wonder`.
  Proof: `npm test` 236/236 (Basis 236/236). `/healthz` revision `67a1174`. `/v1/internal`: beide Wonder-IDs antworten `WONDER-OK`, `muse-spark-1.3` → 404. Öffentlicher Chat ohne Zahlung → 402. Unbezahlte Orbs → 402, 50000 atomic. `/v1/models`: 26 IDs inkl. beider Wonder-IDs.
  Rollback: Container `llm-x402-direct-rollback-20261012T200141Z` (gestoppt), DB-Kopie `state/before-67a1174.sqlite`.

## 2026-10-06 — Abliteration-Upstream auf der Live-Linie (`8d7dabb`), live — emino

- `b804916` `abliterated-model-large-v2` über eigenen abliteration.ai-Upstream (`abliteratedModelIds`, `ABLITERATED_API_KEY` aus Env).
- `8d7dabb` Merge auf die Live-Linie (Orbs) und Durchreichen der `createApp`-Argumente. Deploy: router.paymentrequired.com, Docker `llm-x402-direct:8d7dabb`, 2026-10-06T14:55Z. (Nachgetragen am 2026-10-12.)

## 2026-10-06 — Paid orbs are live on router.paymentrequired.com (`de28b5e`)

- `de28b5e` Deployed to `46.225.27.102` at 2026-10-06T04:41Z; previous revision `ad6c41c` (the live line, byte-identical to the container that ran before, 43 files md5-checked). Cutover by script (flock on `deploy.lock`, watchdog timer stopped and restarted by trap, in-flight and GPU gate, SQLite online backup with integrity check): about 12 s without a router. Env for the new container is rebuilt from the old one plus `ORBD_URL`; no secret is in git.
  Proof from the public domain (not loopback): `/healthz` reports `revision de28b5e` and `orbs true`; three unpaid `POST /v1/orbs` answer 402 with a 12-network challenge, every entry 50000 atomic USDC to the one seller address, and the orbd row count stayed 246 (no compute for unpaid calls); the owner route created an orb through router and orbd and it answered `ROUTER_ORB_OK`; the per-orb token route answers 200 for the right token and 404 for no token, a wrong token, `?token=` and the owner bearer; `/v1/internal` completions still work; public paid chat is still 402. All 35 paid models are in `/v1/models` before and after; three `:free` models are absent because their live probes fail upstream (Nvidia ResourceExhausted and overload, one 429), which is the availability filter doing its job.
  Rollback: container `llm-x402-direct-rollback-20261006T044129Z` (stopped), database copy `state/before-de28b5e.sqlite`.
  Not proven: a real paid orb (needs one 0.05 USDC Circle Gateway payment and the owner's OK) and whether a rejected Gateway settlement is visible synchronously.

## 2026-10-06 — Orbs gate: money-path review fixes (3×P1, P2, P3a-e), not deployed — emino
- `e8fe1b2` P1-2: antwortet orbd 200 mit gültiger `orb_id`, aber kaputtem Token/falschem Modell/ttl/max_calls, killt der Router den Orb (DELETE mit Owner-Bearer) bevor er ablehnt; kein Settle. Timeout/verlorene Antwort: Journal `unpaid_error` + Vermerk `orbd_create: outcome_unknown` in der Spalte `receipt` (kein Schema-Change); der Orb läuft max. ttl (600 s) / 100 Schritte aus.
- `e8fe1b2` P1-3: `guard` fängt Fehler nach dem Settle (Journal-Read, Antwort) ab → 503 `settlement_unknown` mit requestId, nie roher 500, nie unhandled rejection; keine internen Fehlertexte in der Antwort.
- `e8fe1b2` P2: vor dem Create `GET /healthz` (Owner-Bearer); `counts.queued >= orbs.maxQueued` (neu, Default 4, in `deployment-direct.json`) oder healthz kaputt → 503 `orbs_busy`, `Retry-After: 120`, kein Create, kein Settle, Journal `unpaid_error`.
- `e8fe1b2` P3: `?token=` entfernt (nur `Authorization: Bearer`); Kill-Fehler nach abgelehntem Settle → `payment_rejected_kill_failed`; `receipt.amount` wird geprüft, wenn vorhanden; `X-Orb-Public` entfernt (orbd ist bearer-only); orbd-Antworten max. 1 MB.
- Verified: `npm test` 236/236 (vorher 224/224). Die 12 neuen Tests schlagen gegen den alten Gate-Code fehl (14 not ok inkl. 3 angepasster). Nicht verifiziert: kein bezahlter Orb, nichts deployed.

## 2026-10-06 — Paid orbs transplanted onto the live line (ad6c41c), not deployed — emino
- `0d40f8b` `orbs-gate.mjs` + 12 Tests unverändert aus PR #26 (`6401703`): `POST /v1/orbs` fix 0.05 USDC über Circle Gateway (x402 v2 exact, GatewayWalletBatched). Unsigned → 402, kein orbd-Call. Nach verify: Orb mit Owner-Bearer und `max_calls: 100`, dann settle; orbd-Fehler settlet nichts, abgelehntes Settlement killt den Orb. Status/Result/Delete nur mit Per-Orb-Token (falsch → 404). `/v1/internal/orbs*` = Owner-Route. +1 Test: Orbs aus → 404; Orbs an → unsigned POST 402, null orbd-Calls, kein verify/settle.
- `0d40f8b` server.mjs/postpriced.mjs: nur die Orbs-Hunks. Orbs werden nur gemountet, wenn `ORBD_URL` und `INTERNAL_BEARER` beide gesetzt sind (Env, nie Git), sonst Log `orbs: disabled`. Mount vor `/v1/internal` und dem 100mb-Parser. `/healthz` bekommt `orbs: true` nur wenn an.
- `993e60d` `deployment-direct.json`: nur Block `orbs` (0.05, mimo-v2.6-flash / muse-spark-1.3 / gpt-5.6-luna, 600 s, 100 Schritte). Live-Katalog unverändert (Sonnet 5.5, GPU, probe-budget).
- `d0928ad` `public/llms.txt`: Orbs-Endpunkte; nur Host router.paymentrequired.com, kein Trial-Host.
- `b122981` `orbs/` (orbd-Quellen, Smoke, Evidence) für die Akte, nicht im Router-Image.
- Verified: `npm test` 224/224 (Basis ad6c41c 211/211, Failure-Set leer vorher und nachher). Nicht verifiziert: kein bezahlter Orb, nichts deployed.

## 2026-10-06 — [DECISION] Paid orbs use the fixed-price Gateway rail, not the after-answer rail
- `6401703` Der After-Answer-Rail arbeitet zuerst und rechnet danach ab; ein unsigned Call würde einen Sandbox-Lauf für niemanden starten. Der Gateway-Rail beantwortet unsigned Calls nur mit 402, der Orb entsteht zwischen verify und settle. Verworfen: Orbs auf der Router-Box; ein neues Zahlprotokoll.

## 2026-10-05 — [RELEASE] v0.3.0 Probe-Budget (Katalog 34 → 35 paid, 0 free sichtbar wegen OpenRouter-Tageslimit) — emino

```mermaid
flowchart LR
  T[Sweep alle 60s] --> D{probeDue?}
  D -- paid ok 4min --> P[Probe]
  D -- paid failed 15min --> P
  D -- free 60min --> P
  D -- nicht fällig --> S[skip]
```

- `77a5713` Ursache „Router geht wieder nicht“: Hintergrund-Prober testete alle 66 IDs jede Minute (~2280 CPA-Calls/h; OpenRouter-Free 20×1440 = 28.800/Tag gegen 1000/Tag Account-Cap). Free-Tier war nach ~50 min tot, jeden Tag. Jetzt nur fällige Modelle: paid ok alle 4 min, paid failed alle 15 min, free stündlich, free-stale 75 min. Gemessen: 38 → 9 CPA-Calls/min.
- `77a5713` `z-ai/glm-5.2:free` entfernt (OpenRouter 404 „unavailable for free“).
- `fc5c3ec` 5 weitere tote Free-IDs entfernt (deepseek-v4-flash-0731, ling-3.0-flash-fin, ling-3.0-flash-vl, nex-n2.5-mini, nex-n2.5-pro: alle 404). Free 20 → 14.
- `ad6c41c` `catalog.probe()` gab `answerable`/`thinkingConsuming` nicht an `probeModel` weiter. `claude-haiku-4-5-20251001` bekam 1-Token-`reasoning_effort`-Probe → CPA `thinking.budget_tokens<1024` → 400 → flappte aus `/v1/models`. Fix + Haiku in `answerableModelIds`. 211 Tests grün.
- Bewusst NICHT im Katalog (Upstream-Grund, kein Code-Bug): Gemini 3.x/pro-agent (Antigravity `eminhenri@gmail.com` quota cooldown ~70h), zai-glm-* (Z.ai Coding-Plan quota, ~12 min Fenster), deepseek-chat/-reasoner (DeepSeek `Insufficient Balance`), 14 OpenRouter `:free` (Tageslimit 1000 erschöpft, Reset 00:00 UTC).
- Deploy: router.paymentrequired.com (hermes-vps 46.225.27.102, Docker `llm-x402-direct:ad6c41c`, Port 8404). Rollback: `llm-x402-direct-rollback-20261005T143217Z` (Image `7d5df64`). Proofs: healthz revision ad6c41c, unpaid 402, `/v1/internal` claude-opus-5-5 + haiku → `ROUTER-OK`, Katalog 35 stabil über 2 Sweeps.
- Git-Drift behoben: Live-Commit `7d5df64` lag auf keinem GitHub-Branch → `feat/sonnet-5-5` gepusht. Live-Linie (48 Commits) und `main` (40 Commits) divergieren mit 12 Konfliktdateien — Merge offen.

## 2026-09-20 — StepFun-Upstream + Katalog-Cap 40 — emino
- `223c2ec` StepFun (Subscription, api.stepfun.ai/step_plan/v1) als CPA openai-compatibility Upstream; 4 Chat-Modelle live: step-3.5-flash, step-3.5-flash-2603, step-3.7-flash, step-5-preview. Bare /v1 antwortet quota_exceeded — nur /step_plan/v1 nutzbar.
- `223c2ec` normalizeModelIds Cap 32 → 40 (Katalog jetzt 36 paid + 20 free).
- `223c2ec` classifyProbe: 2xx + finish_reason=length + completion_tokens>0 = healthy — Reasoning-Modelle (StepFun) liefern bei max_tokens:1-Probes leeren content, Token-Usage beweist Credit. +1 Test (140 grün).
- Fix: .dockerignore whitelistet jetzt *.mjs — die alte Liste ließ postpriced.mjs weg, Container crashte mit ERR_MODULE_NOT_FOUND.
- Deploy: router.paymentrequired.com (hermes-vps 46.225.27.102, Docker llm-x402-direct:stepfun-36c). Rollback-Handle: llm-x402-direct-rollback-stepfun (health-501d582). Proofs: healthz ok, unpaid 402, /v1/internal step-5-preview → OK, öffentlicher Katalog listet alle 4.

## 2026-09-18 — Live-Feedback: echter 429 blendet Modell sofort aus dem Katalog
- `ae98cda` Free+Paid-Pfad reklassifizieren non-2xx Upstream sofort in den Health-Katalog (nicht erst beim 5-Min-Probe). Gemini-RPM-Limit flattert schneller als der Prober (1 Token, seriell) es sieht — Modell stand als ok, echter Request bekam 429, Hermes fiel auf Fallback. Jetzt verschwindet es sofort. Deploy: router.paymentrequired.com (yardimci 46.225.27.102, Docker llm-x402-direct:livefeed3, revision cpa-8317-livefeed3).
- `ae98cda` classifyProbe erkennt numerischen `code:429` capacity-exhausted als quota_unknown (warn). +2 Tests (Shape + Live-Feedback entfernt Modell aus servable).

## 2026-09-18 — [RELEASE] v0.3.0 — emino
- `b46b686` Version + built_at + built_by auf `/healthz` (aus package.json + Env). Deploy: router.paymentrequired.com (yardimci 46.225.27.102, Docker llm-x402-direct:versioned, revision cpa-8317-versioned).

## 2026-09-18 — reasoning_content-Merge entfernt (Denkprozess war als Antwort sichtbar)
- `b46b686` Merge in allen drei Pfaden (buffered/stream/paid) entfernt — reines Passthrough. Atria zeigte sonst Chain-of-Thought ("The", "ed", "Analyze the Request") als Antwort.
- `b46b686` servable(): expiry erzwingt kein Sichtbar mehr — nur severity entscheidet. Vorher: 60s TTL → fast alles "expired" → warn/down-Modelle leckten in den Katalog.

## 2026-09-18 — [DECISION] 3-Datei-Modell + /log-update Skill
- `285d084` README als llms.txt (Mermaid-Architektur, Bausteine+Pfade, Flows/Journeys); PROMPTLOG mit "wer spricht" (emino). Verworfen: 4 Dateien (DECISIONS/RELEASE_NOTES separat) und PROJECT_MEMORY statt PROMPTLOG.
- `2ea53e9` PROJECT_MEMORY → PROMPTLOG (Emin's Prompts destilliert), 3-Datei-Modell.
- `18e3d76` 3-File-Modell: CHANGELOG (Log) + PROJECT_MEMORY (Regeln), DECISIONS/RELEASE_NOTES gestrichen.

## 2026-09-18 — [RELEASE] v0.2.0
- `321ba32` Free Endpoint 1:1 OpenRouter (echtes Streaming, 100mb, keine Limits), Reasoning-Merge, Credit-Filter, 19-Modell-Katalog, context_length pro Modell. Deployed als `llm-x402-direct:final` auf yardimci.

## 2026-09-18 — [DECISION] /v1/models zeigt nur Modelle mit Credit
- `321ba32` nur `ok`-Modelle gelistet, warn/down (usage_limit, cooldown, forbidden) ausgeblendet. Hintergrund-Prober hält Katalog warm. Verworfen: nur `down` filtern (warn wäre weiter sichtbar).

## 2026-09-18 — [DECISION] Free Endpoint 1:1 OpenRouter, Bezahl-Pfad behält Limits
- `321ba32` Free Endpoint (`/v1/internal`) als eigener Router vor dem 20kb-Parser: Streaming, keine Feld-/Token-/Message-Limits. Bezahl-Pfad behält 20kb/16-Messages/512-Token als Schutz gegen unbezahlte Generationen. Verworfen: alle Limits überall aufheben.

## 2026-09-18 — [DECISION] Ein Endpoint statt fünf Duplikaten
- `321ba32` Provider muse-spark, atria, gemini-pro, codex, cliproxy gelöscht — nur `402 Router` (19 Modelle) bleibt. Verworfen: alle einzeln behalten (war die Chaos-Quelle, Auto-Switchen im Picker).

## 2026-09-18 — [DECISION] Reasoning-Modelle: reasoning_content → content
- `321ba32` Merge in beide Pfade (buffered + SSE-Stream). Atria lieferte `content=None` trotz Antwort. Verworfen: nur buffered mergen (Streaming wäre leer geblieben).

## 2026-09-18 — OpenRouter-Parity Free Endpoint, Streaming, Credit Filter
- `321ba32` Free Endpoint 1:1 OpenRouter: echtes SSE, 100mb, keine Limits
- `321ba32` reasoning_content → content (buffered + stream), Atria-Antworten nicht mehr leer
- `321ba32` Credit-Filter in `/v1/models` + `/v1/internal/models`
- `321ba32` 19-Modell-Katalog, context_length pro Modell
- `321ba32` probeTimeoutMs (60s) durchgereicht — vorher 8s-Probe, fälschlich DOWN

## 2026-09-18 — Credit-Probe Health Catalog + Interner Bearer
- `0f07e2c` Credit-Health-Catalog (Probe pro Modell, max_tokens:1, `reasoning_effort:low`), interner Bearer-Endpoint `/internal/health/credits`
- `0f07e2c` Per-Model-Tarife (beta-2), exact-after-answer Billing auf Base mainnet
