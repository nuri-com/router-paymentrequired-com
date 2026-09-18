# LLM x402 router

Payment router in front of a private LLM upstream. Two surfaces: a paid x402 path (exact-after-answer, Base mainnet) for external callers, and a free internal path (own bearer) that is a 1:1 OpenRouter-style passthrough for our own machines. Live at `https://router.paymentrequired.com`. Task history: `nuri-com/biletci`.

```
Buyer -> x402 (PayAI facilitator) -> router -> CPA (127.0.0.1:8317) -> subscription -> response
Machines -> /v1/internal (own bearer, free) -> router -> CPA -> response
```

## Current scope

- Network is **Base mainnet** (`eip155:8453`), not testnet. Payment mode `exact-after-answer`: the answer is generated first, its ACTUAL token usage metered, then an exact x402 invoice is returned. Facilitator: `https://facilitator.payai.network`.
- **19 models** served (all CPA models): Gemini 3.x (flash-high/pro/flash/image/flash-lite), Claude Sonnet 4.6 + Opus 4.6 thinking, GPT-OSS 120B, GPT-5.6 Luna, Muse Spark 1.1–1.3 (+contributor), Atria Dawn.
- **Paid path `/v1/chat/completions`**: keeps hard limits — 20kb body, ≤16 text messages, `max_tokens` ≤512, fields limited to model/messages/max_tokens/stream. This protects against unpaid generations.
- **Free path `/v1/internal/chat/completions`** (own `INTERNAL_BEARER`, never journals/settles/402): real SSE streaming passthrough, 100mb body, no field/token/message limits — the OpenRouter-parity surface Hermes uses.
- **Live credit filter**: `/v1/models` and `/v1/internal/models` list only models whose probe reports credit (`ok`). `warn`/`down` (usage_limit, cooldown, forbidden, unreachable) are hidden until their reset. Background prober warms the catalog every `CREDIT_PROBE_INTERVAL_MS` (300000).
- **Reasoning merge**: `reasoning_content` is surfaced as `content` (buffered + stream) so reasoning models like Atria return visible answers.

## Run and test

Node 22.22.3; dependencies locked in `package-lock.json`; Docker base pinned by digest.

```sh
npm ci --ignore-scripts
npm test
# Provide UPSTREAM_KEY + INTERNAL_BEARER via environment.
node --env-file=.env server.mjs
```

Required env: `UPSTREAM_KEY` (private CPA key, never a caller bypass), `INTERNAL_BEARER` (own free-path token), `PROBE_TIMEOUT_MS` (60000), `CREDIT_PROBE_INTERVAL_MS` (300000), `SPARK_WALLET_MNEMONIC` (seller signing). The seller's private key stays in 1Password; `deployment-direct.json` holds public config. Caddy terminates HTTPS. Upstream is loopback-only.

## Endpoints

| Route | Who | Notes |
|---|---|---|
| `GET /v1/models` | public | credit-filtered catalog + tariffs + `context_length` |
| `POST /v1/chat/completions` | external, paid | x402 exact-after-answer, hard limits |
| `GET /v1/internal/models` | own bearer | credit-filtered catalog |
| `POST /v1/internal/chat/completions` | own bearer | free, streaming, no limits |
| `GET /internal/health/credits` | own bearer | probe status per model (`?probe=1` re-probes) |
| `GET /healthz` | public | service status + revision |

## Payment and failure semantics

Answer-first: an unsigned request triggers one bounded generation (capped by `MAX_OUTSTANDING_QUOTES` + `MAX_CONCURRENT_GENERATIONS` + quote TTL), then the exact metered invoice is returned as HTTP 402. The answer is withheld until the exact amount settles via the PayAI facilitator. SQLite journal (`postpriced_invoices`/`postpriced_nonces`) dedupes by idempotency key and nonce; a settled invoice is never charged twice, and a tampered token is refused. The free path settles nothing and journals nothing.

## Operations

Deployed on yardimci (`46.225.27.102`) as Docker container `llm-x402-direct` (network host, port 8404). Build: `docker build --build-arg BUILD_SHA=... -t llm-x402-direct:<tag> -f <release>/new/Dockerfile <release>/new`. Restart with the env block above. Rollback = re-run a previous tagged image; state dir `/opt/llmgateway/x402-direct/state` is persistent.

## Changelog / Decisions / Releases

- `CHANGELOG.md` — dated, newest first, one bullet per change with commit SHA.
- `DECISIONS.md` — dated decisions with who/why/rejected-alternative.
- `RELEASE_NOTES.md` — per-version summaries on merge/release.
- `BILLING.md`, `PRODUCT.md`, `REVIEW.md` — billing model, product spec, review notes.
