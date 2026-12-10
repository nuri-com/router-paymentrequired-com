# Nuri Router (`router.nuri.com` / `router.paymentrequired.com`)

**Drop-in OpenRouter alternative for coding harnesses and AI agents. Pay on the go with Base USDC (x402), Bitcoin Lightning (L402), or MPP — or use owner-issued API keys (`nuri_sk_*`) for friends and coworkers.**

[Website](https://router.nuri.com/) · [Available models & prices](https://router.nuri.com/v1/models) · [MCP endpoint](https://router.nuri.com/mcp) · [Agent guide (`llms.txt`)](https://router.nuri.com/llms.txt) · [Agent Wallet (`wallet.nuri.com`)](https://wallet.nuri.com/)

```mermaid
flowchart LR
  A[Coding Harness / Agent] -->|x402 USDC / L402 / MPP| R[router.nuri.com<br/>router.paymentrequired.com]
  W[wallet.nuri.com] -.->|pays 402s| A
  R --> CPA[CLIProxyAPI :8317<br/>Z.ai Coding + Kimi + allmodels]
  R --> KIMI[Kimi Coding API<br/>k3.1-pro, k3, kimi-for-coding]
  R --> MINIMAX[MiniMax M Plan API<br/>minimax-m4]
  R --> NUMES[Numes AI API<br/>numes/* float + 2%]
  R -->|/v1/orbs| O[orbd Goose Sandboxes]
```

## Quickstart 0 — One-line agent delegation & 5-model councils (`wallet.nuri.com`)

Any agent with [`wallet.nuri.com`](https://wallet.nuri.com/) (`https://wallet.nuri.com/mcp` or `POST https://wallet.nuri.com/v1/pay`) can delegate directly without API keys — and fan out parallel multi-model councils using distinct `request_id`s:

```json
{"action":"pay","wallet_key":"npw1_...","to":"https://router.nuri.com/v1/chat/completions","method":"POST","body":{"model":"k3.1-pro","messages":[{"role":"user","content":"Review issue X"}],"stream":false},"max_amount":"0.25","request_id":"review-1"}
```

## Quickstart 1 — Drop-in OpenAI / OpenRouter (streaming, tools, 1M context, thinking levels)

Works out of the box with **Codex CLI, OpenCode, Cline, Roo Code, Goose, Hermes, Aider, Cursor, OpenAI SDK, and curl**.

1. **Buy a reusable 1 USDC credit in 1 call** with [`wallet.nuri.com`](https://wallet.nuri.com/) (MCP `https://wallet.nuri.com/mcp` or REST `POST https://wallet.nuri.com/v1/pay`):

```json
{"action":"pay","wallet_key":"npw1_...","to":"https://router.nuri.com/v1/credits","max_amount":"1.05","request_id":"router-credit-1"}
```

2. **Point any OpenAI-compatible harness** at `router.nuri.com/v1` with the returned `credit_key`:

```sh
export OPENAI_BASE_URL="https://router.nuri.com/v1"
export OPENAI_API_KEY="<credit_key>"
```

- Debits **exact reported input/output tokens** from the 1 USDC remainder on BOTH `stream: true` (realtime SSE + trailing `event: credit`) and `stream: false` (JSON + `X-Credit-Charged-USDC` / `X-Credit-Balance-USDC` headers).
- Check remaining balance anytime: `GET https://router.nuri.com/v1/credits` with `Authorization: Bearer <credit_key>`.
- **Thinking levels work identically to OpenRouter / OpenAI / Anthropic:** defaults to `reasoning_effort: "max"` and full context (`1M` on frontier models, `65536` max output tokens) unless you pass `reasoning_effort`, OpenRouter `reasoning: {"effort":"..."}`, or Anthropic `thinking: {"type":"enabled","budget_tokens":...}`.
- **Friend/coworker API keys (`nuri_sk_*`):** bearer keys created via `router-auth key add <name>` (or `/v1/internal/keys`) bypass 402 on `/v1/chat/completions` (JSON + realtime SSE), `/v1/auto/chat/completions`, and `/mcp`, track per-key request/token usage, and fail closed (`401`) on invalid/revoked keys.
- **Strict availability & smart auto-routing:** explicit models on the public paid and API-key paths enforce strict availability (`fallbackOnQuota: false`) — cooled-down or unreachable models are hidden from `/v1/models`, return `429`/`503` with `reset_at` instead of silently downgrading, and auto-reappear within 60s once `reset_at` passes. The internal bearer endpoint `/v1/internal/chat/completions` fails over by default to the next healthy model when the requested one is exhausted (the answer carries `X-Router-Model`); send `X-No-Fallback: 1` for the strict per-model answer. Use **`POST /v1/auto/chat/completions`** (or `"model": "auto"`) for deterministic task-based tier routing (`fast` / `balanced` / `frontier`) across healthy models (`X-Router-Model`, `X-Router-Auto-Tier`, `X-Router-Auto-Reason`). Healthy `minimax-m4` is always first; the remaining candidates follow `autoTierOrder`.
- **No rate limits on the request path:** the router imposes no outstanding-quote, concurrency or per-payer cap on chat generation — an upstream's own quota (`429` with the provider's message) is passed through, never a router throttle.

## Quickstart 2 — Connect MCP or dispatch a job (pay per call, no credit needed)

### MCP (`https://router.nuri.com/mcp` or `https://router.nuri.com/mcp/`)

```sh
codex mcp add nuri-router --url https://router.nuri.com/mcp
codex mcp add nuri-wallet --url https://wallet.nuri.com/mcp
```

Or add to any Streamable HTTP MCP client (`Claude Code`, `Goose`, `OpenCode`, `Cline`, `Cursor`, `Hermes`):

```json
{
  "mcpServers": {
    "nuri-router": { "type": "http", "url": "https://router.nuri.com/mcp" },
    "nuri-wallet": { "type": "http", "url": "https://wallet.nuri.com/mcp" }
  }
}
```

Tools exposed on `/mcp` (and `/mcp/`): `list_models` (free), `quote` (free), `chat` (paid x402/L402, supports `reasoning_effort`, `reasoning`, `thinking`, `max_completion_tokens`), `ask_expert` (paid x402 or owner token on `/mcp/expert`), plus `create_job`, `list_jobs`, `get_job_runs`, and `delete_job` (for prepaid credits).

### Recurring scheduled jobs (`POST /v1/jobs`) & autonomous sandboxes (`POST /v1/orbs`, 0.05 USDC)

- **Recurring jobs (`jobs.mjs`, `/v1/jobs`):** Schedule 5-field UTC cron jobs billed per run from your `prepaid_accounts` balance (`Bearer <credit_key>` or `L402 <token>:<preimage>`), with optional `owner_address` EOA / Safe `isOwner` / ERC-1271 signature listing, run inspection (`/v1/jobs/{id}/runs`), `/v1/jobs/{id}/rebind` top-up recovery, and automatic `paused_insufficient_credit` pause when balance runs low.
- **Flat `$0.05` Orbs (`/v1/orbs`):** Hardened to `300s` / `25` steps on fast models (`glm-5.3-flash`, `glm-4.5-air`); poll `GET /v1/orbs/{id}/result` with the returned per-orb token.

## Current models & pricing (`GET /v1/models`, tariff `beta-3`)

See [Provider map and runtime behavior](docs/PROVIDERS.md) for every configured upstream, wrapper, and payment path.

Every catalog entry carries `upstream_billing`: `subscription` for models served from a flat-rate plan (Z.ai Coding Plan, Kimi Coding, MiniMax M Plan), `tokens` for models the operator pays per token upstream (the AllModels catalog, including `kimi-k3.1-pro`), and `x402` for caller-paid models. See [Billing classes](#billing-classes) for the third class and who may call what. The website's status table shows the same label for each model.

| Tier / Upstream | Models | Context | Price (USDC: in / out per 1M + req fee) |
| --- | --- | --- | --- |
| **Smart Auto** | `POST /v1/auto/chat/completions` or `model: "auto"` (`router/auto`, `best`) — routes `fast` / `balanced` / `frontier` across healthy models | Active model max (up to 1M) | Selected model's tariff |
| **Pro / Coding** | `glm-5.4`, `k3.1-pro`, `k3.1-pro-highspeed` | 1M | `$2 / $8 + $0.002` |
| **Workhorse** | `k3`, `k3-256k`, `kimi-for-coding`, `kimi-for-coding-highspeed`, `glm-5.3`, `glm-5.2`, `glm-5.1`, `glm-5`, `glm-5-turbo` | 1M (256K on `-256k` / `-highspeed`) | `$0.80 / $2.50 + $0.002` |
| **Fast / Economy** | `glm-5.3-flash`, `glm-4.7`, `glm-4.6`, `glm-4.5`, `glm-4.5-air` | 1M | `$0.20 / $0.60 + $0.001` |
| **AllModels (+2% margin)** | `glm-5.3-flash-abliterated` | 1M | `$0.161415 / $0.53805 + $0.001` |
| **AllModels (+2% margin)** | `deepseek-v4.1-flash-abliterated`, `deepseek-v4.1-flash-uncensored` | 1M | `$0.32283 / $1.29132 + $0.001` |
| **AllModels (+2% margin)** | `kimi-k3.1-pro` | 1M | `$1.61415 / $3.2283 + $0.002` |
| **MiniMax M4 (+2% margin)** | `minimax-m4` | 1M | `$0.816 / $3.162 + $0.002` |
| **AllModels (+2% margin)** | `glm-5.3-abliterated` (1M), `qwen3.8-27b-abliterated` (256K) | 1M / 256K | `$3.2283 / $5.3805` · `$2.1522 / $8.6088` (`+$0.002`) |

No OpenRouter, direct Anthropic, or Codex accounts are used. Operators manage auth & friend keys on the server via `router-auth kimi|kimi-key|minimax-key|zai-key|key|status`.

## Logs

- [CHANGELOG.md](CHANGELOG.md) — Code-Änderungen, Entscheidungen, Releases (SHA + Datum)
- [PROMPTLOG.md](PROMPTLOG.md) — wer was gesagt hat, destilliert (Datum + Quelle)

## Simplest path: ask an expert

Give a small model just one tool:

```text
ask_expert({"question":"Check my solution. Here are the task, code, and error: …"})
```

The router chooses the first available configured expert (`k3.1-pro`, `glm-5.4`). It can switch once after a confirmed unpaid upstream failure when another expert is available, never after issuing an invoice or submitting payment. Responses contain the answer, model, payment mode, actual charge, and private recovery ID. Questions are limited to 32,768 characters and answers request at most 2,048 output tokens.

**With an access token:** connect to `https://router.paymentrequired.com/mcp/expert` with `Authorization: Bearer …`. This endpoint exposes only `ask_expert`. The token is transport configuration, never a tool argument. The caller is not charged, but provider credits are consumed. An invalid token fails closed; it never triggers paid fallback.

```sh
# Set ASK_EXPERT_TOKEN through your host's secret manager, not in chat.
codex mcp add nuri-expert --url https://router.paymentrequired.com/mcp/expert \
  --bearer-token-env-var ASK_EXPERT_TOKEN
```

**For automatic x402 payments:** run the included [stdio bridge](clients/README.md) as `node /absolute/path/to/clients/ask-expert.mjs`. Its owner configures a dedicated wallet and explicit per-call/total spending caps once. The model sees only `question`; the bridge signs, records the request privately, validates receipts, and recovers without paying again. The bridge also supports token access. It returns the answer as plain tool text and reuses the saved answer for an identical question.

A generic MCP connection alone does not add a wallet. Use the bridge or an x402-aware MCP client for paid expert calls. Native clients should retain `request_id`; the bridge manages it automatically. Allow slightly more than 400 seconds for a bridge call.

## Advanced: explicit model discovery

```sh
curl -fsS https://router.paymentrequired.com/v1/models
```

Use an exact `data[].id` from that response. Availability changes with upstream health; a configured model is not necessarily available. Read each model's `payment.pricing`, not a historical model count or a guessed provider name.

For Pi and other clients that need every configured ID, including temporarily unavailable models and virtual `auto`, use `GET /v1/models?all=1`. This read-only view does not change the healthy-only default or MCP `list_models`. The included [Pi provider extension](clients/README.md#pi-live-model-discovery) refreshes this full catalog when Pi starts or its model picker opens.

### Connect Codex

```sh
codex mcp add nuri-router --url https://router.paymentrequired.com/mcp
```

This connects the **Codex client** to the router's MCP tools. `list_models` and `quote` are free. Paying for `chat` still requires an x402-capable wallet/signing integration; adding the endpoint does not give Codex payment support.

For other Streamable HTTP MCP clients:

```json
{
  "mcpServers": {
    "nuri-router": {
      "type": "http",
      "url": "https://router.paymentrequired.com/mcp"
    }
  }
}
```

Client configuration formats vary; select Streamable HTTP, not legacy SSE.

## Payment flow

1. Choose an available model and create a private random UUID for `Idempotency-Key` (HTTP) or `request_id` (MCP).
2. Submit the request without payment. The router generates and retains the answer, meters actual provider usage, and returns an exact invoice. **The buyer is not charged, but this consumes provider compute.**
3. Have your wallet inspect and sign the returned x402 requirements. Verify network, asset, seller, and amount. Keep the private invoice URL unchanged.
4. Repeat the identical request with the same recovery key and payment. The router verifies and settles once before returning the retained answer and receipt.

HTTP carries the invoice in `PAYMENT-REQUIRED`, payment in `PAYMENT-SIGNATURE`, and receipt in `PAYMENT-RESPONSE`. MCP returns the invoice as an `isError` tool result with structured content; submit its payment payload through `params._meta["x402/payment"]`.

Example **unsigned** request; choose a currently available model first:

```sh
REQUEST_ID="$(node -e 'console.log(crypto.randomUUID())')"
curl -i https://router.paymentrequired.com/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $REQUEST_ID" \
  -d '{"model":"k3.1-pro","messages":[{"role":"user","content":"Explain a safe retry in one sentence."}],"max_tokens":64}'
```

Expected: HTTP `402`, not an answer. Do not paste a real invoice token, payment, recovery key, or prompt into a public issue.

### Prices and recovery

- Model-level tariffs are published in `/v1/models`. The default tariff is **1 USDC/M input tokens + 3 USDC/M output tokens + 0.002 USDC per answer**. Per-model overrides are supported.
- **1 USDC is the maximum invoice allowed by this deployment, not a flat price.** The wallet signs the exact invoice amount. Over-ceiling usage is refused without settlement.
- Unpaid x402 invoices expire after **10 minutes**. Completed answers can be recovered using the same body and private recovery key, without a new payment. Recovery is supported for at least 24 hours; this runtime does not automatically purge completed journal rows.
- Identical concurrent keyed generations are refused with `409` until the first finishes. Retry with the same body/key. Competing payment nonces cannot both claim one invoice.
- On `settlement_unknown`, retain the request ID and original payment for reconciliation. **Do not sign a fresh payment.** There is no automatic refund or atomic pay-and-deliver guarantee.

## Public API

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/models` | Health-filtered model IDs, per-model prices, payment metadata; add `?all=1` for every configured ID |
| `GET /healthz` | Process/build metadata and `orbs_healthy` reachability; not a guarantee every provider is available |
| `GET /v1/model-tests` | All configured paid and token-only models, prices where published, sanitized status and reset timestamps |
| `POST /v1/model-tests` | Fixed mini-test; send only `{"model":"MODEL_ID"}`. Free for visitors; consumes operator provider credits |
| `POST /v1/chat/completions` | Strict explicit model chat: `nuri_sk_*` API keys (SSE/JSON), 1 USDC prepaid credit keys (SSE/JSON), or exact-after-answer x402/L402/MPP |
| `POST /v1/auto/chat/completions` | Deterministic smart task-tier router (`fast` / `balanced` / `frontier`) across healthy models (`X-Router-Tier` / `routing_mode` override) |
| `POST /mcp` | Stateless Streamable HTTP MCP with JSON responses |
| `POST /mcp/expert` | Only `ask_expert`: automatic model choice, token access or native x402 |
| `GET /llms.txt` | Short integration guide |

MCP tools:

| Tool | Behavior |
| --- | --- |
| `ask_expert` | One required `question`; automatic expert selection. Token access or x402, with optional private UUIDv4 `request_id` |
| `list_models` | Free current discovery; an empty list means no fresh availability evidence |
| `quote` | Free **non-payable** estimate for a currently available model; no inference |
| `chat` | Text messages, explicit model, optional `max_tokens` and private `request_id`; invoice followed by paid answer |

The paid HTTP path preserves supported upstream fields, while MCP is text-only. Provider capabilities differ: accepting HTTP fields does not guarantee every model supports images or tools. Paid responses are buffered JSON; `stream:true` does not enable paid SSE. HTTP JSON parsing is capped at 100 MB; models retain their own context/output limits. Two concurrent unpaid generations and eight outstanding unexpired quotes bound admission, not total provider spending.

## Billing classes

Every catalog entry publishes `upstream_billing`: the class says who funds the upstream, and therefore who may call the model.

| Class | Who funds the upstream | x402 paid request | Bearer / free access |
| --- | --- | --- | --- |
| `subscription` | the operator's flat-rate plan quota | yes | yes, while the plan still has quota |
| `tokens` | the operator's prepaid credit | yes | yes, while the balance is above zero |
| `x402` | the caller, per call | yes — the upstream's own `402` is relayed | **never** — a bearer token receives `402` |

The `x402` class is caller-funded, so it never runs dry and is never free: the router relays the upstream challenge and never floats the cost. Only models that can answer right now are advertised in `GET /v1/models`; `GET /v1/models?all=1` lists every configured id and makes no availability claim.

## Access tokens (skip x402)

Endpoint: `POST https://router.paymentrequired.com/v1/chat/completions` (alias host `https://router.nuri.com`).

An owner-issued key of the form `nuri_sk_<48 hex>` in `Authorization: Bearer` skips the `402` and is served from the operator's own supply:

```sh
curl -sS https://router.paymentrequired.com/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer nuri_sk_...' \
  --data-raw '{"model":"MODEL_ID_FROM_CATALOG","messages":[{"role":"user","content":"Say hello."}],"max_tokens":64,"stream":false}'
```

Measured on the live deployment: no token answers `402`, a valid token answers `200` with `x-router-auth: api_key`, an invalid token answers `401`. The key also works on `/v1/auto/chat/completions` and `/mcp`.

What a token covers:

- **Free to the caller, not free to the operator.** It consumes operator supply: plan quota on a `subscription` model, prepaid credit on a `tokens` model. Per-key request and token counters are tracked.
- **It never reaches an `x402`-class model.** A bearer token on a caller-paid model answers `402`; only a paid request is served.
- **It fails closed.** An invalid or revoked key answers `401` and never triggers a paid fallback.

Keys are issued, listed and revoked three ways — the secret is shown once at creation and only its SHA-256 hash is stored:

```sh
# 1. On the box
router-auth key add <name>
router-auth key list
router-auth key revoke <id>

# 2. From a laptop, against the same HTTP API
ROUTER_URL=https://router.paymentrequired.com INTERNAL_BEARER=... \
  node bin/router-auth.mjs key add <name>      # also: key list, key revoke <id>

# 3. REST, with the internal bearer
curl -sS -X POST https://router.paymentrequired.com/v1/internal/keys \
  -H "Authorization: Bearer $INTERNAL_BEARER" -H 'Content-Type: application/json' \
  -d '{"name":"alice"}'
curl -sS https://router.paymentrequired.com/v1/internal/keys \
  -H "Authorization: Bearer $INTERNAL_BEARER"
curl -sS -X DELETE https://router.paymentrequired.com/v1/internal/keys/key_0123456789ab \
  -H "Authorization: Bearer $INTERNAL_BEARER"
```

Never commit a key, put one in a prompt, or paste one into an issue. This repository ships only the placeholder `nuri_sk_...`.

## Optional BlockRun upstream

`blockrun/*` model IDs can route non-stream chat through **l402.space → BlockRun**. The router pays the upstream x402/USDC receipt with a Nuri wallet and invoices the customer that exact receipt plus **2%**, rounded upward. This is cost-plus billing, not token-tariff billing. Existing models and payment flows are unchanged; prepaid streaming is disabled for BlockRun models.

Enable explicitly in deployment config with `blockrunModelIds` (also included in `modelIds`) and inject `BLOCKRUN_WALLET_KEY` as a secret. Upstream spend is capped at 0.9 USDC per call. Live verification on 2026-11-20: a paid `openai/gpt-6-luna` call succeeded through l402.space. No BlockRun route is enabled by default.

## Internal operations

These routes exist only when `INTERNAL_BEARER` is configured and require that bearer:

- `/v1/internal/models`: health-filtered internal catalog.
- `/v1/internal/quota` (`/v1/internal/health`): per-bucket and per-model quota state + `reset_at` ISO timestamps.
- `/v1/internal/keys` (`POST`, `GET`, `DELETE /:id`): create, list (hashes never exposed, includes usage counters), and immediately revoke `nuri_sk_*` API keys.
- `/v1/internal/chat/completions`: upstream passthrough, including realtime SSE; no router payment. This is **not public free inference** and can consume provider credits.
- `/internal/health/credits`: cached provider health. `?probe=1` performs inference; do not treat it as a read-only check.

Internal streaming, model shaping, optional OpenRouter free-model routing, and immediate quota feedback are preserved. Removed provider IDs are absent from every catalog and receive the normal unknown-model response. Private credentials never belong in the public config, repository, screenshots, or logs.

### Retired upstreams

**Claude (all four IDs) is retired and must stay out of the catalog.** The CPA auth file
`claude-727724a9` still exists, but the upstream answers **503 `auth_unavailable`** with
`permission_error: OAuth authentication currently not allowed for this organization` —
there is no working Claude subscription behind it. A listed model that can never answer
is worse than a shorter list, so `claude-fable-5-1`, `claude-haiku-5-5`,
`claude-opus-5-5` and `claude-sonnet-5-5` are gone from every catalog set: `modelIds`,
`expertModelIds`, `adaptiveThinkingModelIds` (now empty — Claude was the only
adaptive-thinking family) and `answerableModelIds`. The paid catalog is 17 IDs. The
expert slot moved to `k3.1-pro`, and `deployment.test.mjs` asserts that no
`claude-*` id reappears in any of the four sets.

The maps are deliberately pruned too: `MODEL_CONTEXT` no longer carries the four 1M
context entries (they would be dead configuration) and Claude never had a
`MODEL_TARIFFS` override, so it keeps billing on the base tariff at the shared 1-USDC
ceiling. Re-enabling is one line per ID in `modelIds` (plus the expert slot and the
`MODEL_CONTEXT` rows) once the upstream answers again — no schema, journal or billing
change is involved, and old invoices stay readable because the tariff fallback is
model-independent.

### Kimi Coding

The configured IDs `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding`, and `kimi-for-coding-highspeed` use Kimi Coding's native OpenAI-compatible endpoint directly. Inject the existing coding-subscription API key as `KIMI_API_KEY` through the server's secret configuration; never commit it. Startup refuses these IDs without a valid key. No OAuth session or refresh token needs to be copied to the server, and the loopback CPA configuration is unchanged.

The same provider route serves paid chat, internal token access (including SSE), expert calls when Kimi is configured in `expertModelIds` (the default expert is `k3.1-pro`), health probes, and public mini-tests. Prices and the 1-USDC ceiling remain the router's published tariffs, not a claim about Kimi's own pricing. Kimi consumes the operator's subscription allowance; unavailable models remain visible in the status table and unknown resets stay unknown.

### MiniMax M4 (M Plan)

`minimax-m4` is MiniMax's `MiniMax-M4` (released 2026-12-03, 1M context, text, image and video input) on the operator's MiniMax M Plan through the plan's OpenAI-compatible endpoint `https://api.minimax.io/v1`. Inject the plan's API key (prefix `sk-cp-`) as `MINIMAX_API_KEY` through the server's secret configuration; never commit it. Startup refuses the ID without a valid key. M4 always reasons and cannot switch thinking off: the router sends `reasoning_effort: max` unless the caller sets `low`, `medium`, `high` or `xhigh`, and `low` for probes and the public mini-tests. The route serves paid chat, internal token access (including SSE), health probes and public mini-tests; healthy `minimax-m4` is first in every automatic tier and the first fallback, followed by the remaining `autoTierOrder`. Prices are the router's published tariff (MiniMax's M4 API price plus 2% margin), not a claim about MiniMax's own pricing. The model consumes the operator's shared plan quota.

### Abliterated allmodels models (CPA)

`glm-5.3-abliterated`, `glm-5.3-flash-abliterated` and `qwen3.8-27b-abliterated` are
served by allmodels.io through the same loopback CPA as the other paid models; they
need no extra key and no GPU start. The CPA payload override pins a provider order per
ID (abliteration → experiential → refuseless for `glm-5.3-abliterated`, experiential →
refuseless for the flash variant, `audn` only for qwen), so a deploy must ship that
override together with these IDs or the upstream answers `model_not_found`.

Only the two reasoning tiers are priced above the base tariff, following the measured
upstream cost: **`glm-5.3-abliterated` 10 / 12.5** and **`qwen3.8-27b-abliterated`
6.7 / 20** USDC per million input/output tokens. **`glm-5.3-flash-abliterated` stays
on the base tariff, 1 / 3** — it is the cheap, image-capable 1M-context entry, not a
reasoning tier. Request fee is 0.002 USDC for all three, and the context windows
published by `/v1/models` are the provider-reported 1048576 / 1048576 / 262144.

The signed 1-USDC ceiling is unchanged and, with the request fee deducted, allows
roughly **99,800 glm**, **998,000 flash** and **148,955 qwen** input tokens per request.
Billing runs after the answer on the provider's reported usage, so a request that would
bill above 1 USDC fails closed with **502 and no settlement** — the same rule as every
other model here.

**`qwen3.8-27b-abliterated` remains configured.** The 2026-11-09 empty-provider/502
outage was historical, not a reason to remove the paid ID: authenticated internal
inference on 2026-11-10 returned **HTTP 200** with `PING` and finish reason `stop`
(21.45 s). Availability remains health-filtered, and the paid catalog stays at 17
configured IDs.

It remains the fragile one: `audn` is its only provider (single
provider, no fallback, provider-reported `uptime_1d` was 50.2% at probe time), that
provider is not zero-data-retention, and real wall-clock throughput is around
**0.5 tok/s** — the nominal per-token timings are far rosier. Treat it as a
background/batch model, not a latency tier. `glm-5.3-flash-abliterated` is the only
image-capable one.

## Private Abliterated GPU

[CLI, MCP, startup progress and 21-minute shutdown](docs/ABLITERATED.md).

The optional [GPU control page](https://router.paymentrequired.com/abliterated/)
uses the existing internal router bearer, kept only in browser memory. Set
`ABLITERATED_CONFIG=./abliterated.config.json` and inject
`ABLITERATED_VAST_KEY` server-side to enable this integration.

- Model: `abliterated/qwen3.8-27b`, via `/v1/internal/chat/completions`.
- **Start** permits authorized on-demand inference and creates the Vast
  Serverless endpoint/workergroup. Provisioning and loading can take minutes.
- **Off** persists a restart prohibition, aborts active requests, and deletes
  this endpoint and its workers, including their temporary model storage.
  Off is confirmed only after removal checks. Failed cleanup remains visible
  and is retried every 30 seconds; do not assume zero costs while it is pending.
- After 21 idle minutes with no active router requests, the endpoint is deleted.
  Auto mode remains armed; the next authorized inference recreates it. Vast
  also has zero load/cold-worker floors and a one-worker maximum as a fallback.
- Public health, public model tests, the paid path and background credit probes
  cannot start this model. The authenticated internal catalog lists it only while
  manually enabled, with `on_demand: true`; manual Off hides it and inference
  returns 409. It never enters the public catalog.

GPU loading and the idle grace period cost money. The current template limits
matching GPU offers to $2.50/hour before separate disk, transfer and tax charges.
Pi's token-cost display is not GPU billing. No standalone volume is created.
The existing router server remains separately billed even when the GPU is off.
Do not use disposable workers to store unique work. Model/runtime compatibility
and final removal must be verified with a bounded real session before claiming
end-to-end readiness.

The implementation reuses native Vast Serverless rather than the old SSH wake
script. `abliterated_state` is separate from payment tables. Keep this router
single-process; its lifecycle serialization is not a distributed lock.

## Live status and public model tests

The website refreshes read-only status metadata every 30 seconds while visible. The table includes unavailable models, last observation time, reset time and remaining time when reported. Unknown resets remain unknown; reaching a reset time does not turn a model green until a new healthy observation arrives. Failed refreshes mark retained data unconfirmed. Token-only models appear in the table, but their public mini-test button is disabled.

Status refresh does not run inference. Existing operator/background probes supply the observations. Configured model IDs are authoritative: never invent a Kimi alias or reset time from another deployment's model list.

The website's **Test selected model** button sends only `Reply with exactly OK.` with a 64-token limit and a 20-second timeout. It does not connect a wallet, issue an invoice, or charge a customer. Empty responses are not successful text answers; a failed tiny test is not proof that a larger request cannot work.

Public checks share a durable limit of **20 new tests per rolling hour**, two simultaneous tests, and a **60-second result cache**. Cached results show their original timestamp and duration. Repeated clicks cannot change the prompt or token budget. Operator/background probes have their existing separate limits. Page loading performs no inference.

## Website

`public/index.html` is served by the router itself (`express.static` on `public/`) at **https://router.paymentrequired.com**; **https://router.nuri.com** is the documented alias for the same deployment. There is no build step: the files in `public/` are the shipped files.

The page loads exactly one script, `public/site.mjs`, and one stylesheet, `public/site.css`. No CDN, no external script or stylesheet, and no CSP header is involved; this is a payments page, so nothing is fetched from a third party. The architecture diagram is a committed, pre-rendered inline `<svg>` — there is no Mermaid runtime and the figure renders with JavaScript off. Its Mermaid source stays editable in a `<details>` block directly under the figure; edit the source, re-render, and commit the SVG.

The canonical URL is `https://router.paymentrequired.com/` (`<link rel="canonical">`, plus `og:` and `twitter:` share metadata). There is no `og:image`: no such asset exists yet, and claiming one would advertise a capability the site does not have.

`website.test.mjs` guards the static page: unique element ids, working fragment targets, the five status-table column headers, no invented model names, share metadata without `og:image`, a single local script, and the uniquely prefixed diagram ids.

## Develop and verify

Use Node **22.22.3** (or a compatible newer version). Dependencies are pinned in `package-lock.json`.

```sh
npm ci --ignore-scripts
npm test
npm run test:inspector
```

`npm test` uses local fixtures. `test:inspector` runs the official **MCP Inspector 2.8.0** against loopback fixtures: initialization, strict schemas, discovery, model quote, unpaid challenge, fixture payment, free recovery, and invalid input. It downloads the pinned Inspector via `npx` if needed. No real wallet or settlement is used.

Preview the Solarized layout with real production metadata, without inference or payment:

```sh
node scripts/preview.mjs
# Open http://127.0.0.1:8405 — read-only production status, never simulated.
# Public model-test POSTs are disabled in this local preview.
```

Free live Inspector check:

```sh
npx @modelcontextprotocol/inspector@2.8.0 --cli \
  https://router.paymentrequired.com/mcp --transport http \
  --stored-auth-only --method tools/list --strict --format json
```

For the Inspector web UI, run `npx @modelcontextprotocol/inspector@2.8.0`, choose Streamable HTTP, and connect to the MCP URL. Calling `chat` consumes inference; do not attach a funded signer without explicit spending approval.

To start the actual router, supply `UPSTREAM_KEY` through your runtime secret store and select the correct public config:

```sh
CONFIG_FILE=./deployment-direct.json node server.mjs
```

Additional environment names: `DB_PATH`, `BUILD_SHA`, `BUILT_AT`, `BUILT_BY`, `INTERNAL_BEARER`, `EXPERT_BEARER`, `PROBE_TIMEOUT_MS`, `CREDIT_PROBE_INTERVAL_MS`, `KIMI_API_KEY`, `MINIMAX_API_KEY`, `UPSTREAM_KEY`, `ORBD_URL`, `NUMES_API_KEY`, `NUMES_MODELS`, `NUMES_CURRENCY`, `NUMES_MANAGEMENT_KEY`, `NUMES_MARGIN_BPS`, `NUMES_LOW_BALANCE_WARN`. Background probing is opt-in and uses provider compute. Without fresh health evidence the public catalog starts empty (except configured pay-per-call routes such as `numes/*`, which stay out of background probes and track live upstream health instead).

### Numes AI upstream (optional prepaid float)

Set `NUMES_API_KEY` (`sk-*`) and comma-separated `NUMES_MODELS` (prefixed with `numes/`, e.g. `numes/openai/gpt-6-luna`) to expose Numes models over post-priced `exact-after-answer` and prepaid SSE streaming. Calls fund from your Numes prepaid USD or Bitcoin/sats float and bill callers `usage.cost` + margin (`NUMES_MARGIN_BPS`, default `10200` = `+2%`, rounded up to atomic USDC; set `NUMES_CURRENCY=btc` to convert Numes satoshi costs via the BTC/USD oracle). Optional owner-only endpoints under `INTERNAL_BEARER`: `GET /v1/internal/numes/credits` (uses `NUMES_MANAGEMENT_KEY` `mk-*` on `/credits` or falls back to `/key`, comparing against `NUMES_LOW_BALANCE_WARN`, default `5` USD / `5000` sats) and `GET /v1/internal/numes/models`.

The owner can set a separate `EXPERT_BEARER` for expert-only token access. If omitted, the existing internal bearer is accepted for trusted operator clients. Do not distribute the broader internal bearer to untrusted clients. Configure one or two `expertModelIds` in the deployment JSON. The additive `expert_requests` table pins model selection and stores free-answer recovery; existing payment hashes/tables remain unchanged.

## Deployment boundary

The live router host is **`paymentrequired-tools` / `46.225.135.119`** (serving both `router.nuri.com` and `router.paymentrequired.com` via nginx TLS), container `llm-x402-direct-prepaid` sharing a network namespace with `cliproxyapi` (`127.0.0.1:8317`), publishing only loopback `127.0.0.1:8404`. Auth & key management: `ssh root@paymentrequired router-auth kimi|kimi-key|minimax-key|zai-key|key|status`.

Before deployment: confirm DNS and the current image, back up the SQLite journal, check in-flight/uncertain payments, retain a rollback image, and obtain explicit approval. Preserve runtime secret injection, configured model IDs and shaping lists, private internal routes, and the state volume. Do not run historical deployment commands blindly. The earlier `opus55-37` snapshot was not a Git SHA; read the current `/healthz` revision and container image before every release.

[Verification notes](docs/VERIFICATION.md) · [Changelog](CHANGELOG.md) · [Credit-health contract](docs/CREDIT-HEALTH.md)
