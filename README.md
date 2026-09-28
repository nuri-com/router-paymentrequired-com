# Nuri Router

**One question. A stronger LLM. Token access or an exact x402 invoice.**

[Website](https://router.paymentrequired.com/) · [Available models and prices](https://router.paymentrequired.com/v1/models) · [MCP endpoint](https://router.paymentrequired.com/mcp) · [Agent guide](https://router.paymentrequired.com/llms.txt)

[How it works and where code runs](docs/ARCHITECTURE.md) · [Dated verification](docs/VERIFICATION.md) · [GPU access](docs/ABLITERATED.md)

Application version: **0.3.0**. Documentation reviewed by the Nuri operator on **2026-09-28**.
For the running source commit, read `/healthz.revision`; do not assume this branch or GitHub `main` is deployed.
The repository is currently private. Preparing these files does not expose private history or grant an open-source license.

Nuri Router exposes a private model upstream through public MCP and OpenAI-style chat-completions HTTP. Discovery needs no account or API key. Paid answers use **Base USDC, x402 v2 `exact`, and the PayAI facilitator**. Your wallet approves the actual invoice; the router does not hold a customer balance.

> This branch preserves the running service's model IDs, upstream, $1 authorization ceiling, health filtering, internal streaming, and existing invoice hashes. GitHub `main` contains a different deployment with Gateway and Lightning code. Those rails are **not enabled by this runtime**. Do not deploy one branch's configuration onto the other.

## Simplest path: ask an expert

Give a small model just one tool:

```text
ask_expert({"question":"Check my solution. Here are the task, code, and error: …"})
```

The router chooses the first available configured expert (`claude-opus-5-5`, then `gpt-5.5`). It can switch once after a confirmed unpaid upstream failure, never after issuing an invoice or submitting payment. Responses contain the answer, model, payment mode, actual charge, and private recovery ID. Questions are limited to 32,768 characters and answers request at most 2,048 output tokens.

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

### Connect Codex

```sh
codex mcp add nuri-router --url https://router.paymentrequired.com/mcp
```

This connects the **Codex client** to the router's MCP tools. `list_models` and `quote` are free. Paying for `chat` still requires an x402-capable wallet/signing integration; adding the endpoint does not give Codex payment support.

The **model ID** `codex-auto-review` is already configured and was advertised by the live service during verification. Use it only while `list_models` includes it. It is a router alias, not a claim about an underlying OpenAI model version. Native `/v1/responses` compatibility is not provided.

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

This sequence covers ordinary HTTP chat and expert calls. The GPU tool instead
returns its own recovery ID on the first call; follow its polling flow below.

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
  -d '{"model":"codex-auto-review","messages":[{"role":"user","content":"Explain a safe retry in one sentence."}],"max_tokens":64}'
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
| `GET /v1/models` | Health-filtered model IDs, per-model prices, payment metadata |
| `GET /healthz` | Process/build metadata; not a guarantee every provider is available |
| `GET /v1/model-tests` | All configured paid and token-only models, prices where published, sanitized status and reset timestamps |
| `POST /v1/model-tests` | Fixed mini-test; send only `{"model":"MODEL_ID"}`. Free for visitors; consumes operator provider credits |
| `POST /v1/chat/completions` | Buffered JSON answer with exact-after-answer x402 billing |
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
| `ask_abliterated` | Optional GPU integration: submit one question, then poll the returned private ID; token access or x402 |
| `gpu_status` | Passive GPU phases, rates, limits and verified deletion; no inference |
| `gpu_start`, `gpu_stop` | Owner-authenticated connections only; arm operation or disable and delete shared compute |

The paid HTTP path preserves supported upstream fields, while MCP is text-only. Provider capabilities differ: accepting HTTP fields does not guarantee every model supports images or tools. Paid responses are buffered JSON; `stream:true` does not enable paid SSE. HTTP JSON parsing is capped at 100 MB; models retain their own context/output limits. Two concurrent unpaid generations and eight outstanding unexpired quotes bound admission, not total provider spending.

## Internal operations

These routes exist only when `INTERNAL_BEARER` is configured and require that bearer:

- `/v1/internal/models`: health-filtered internal catalog.
- `/v1/internal/chat/completions`: upstream passthrough, including realtime SSE; no router payment. This is **not public free inference** and can consume provider credits.
- `/internal/health/credits`: cached provider health. `?probe=1` performs inference; do not treat it as a read-only check.

Internal streaming, model shaping, optional OpenRouter free-model routing, and immediate quota feedback are preserved. Private credentials never belong in the public config, repository, screenshots, or logs.

### Kimi Coding

The configured IDs `k3`, `k3-256k`, `kimi-for-coding`, and `kimi-for-coding-highspeed` use Kimi Coding's native OpenAI-compatible endpoint directly. Inject the existing coding-subscription API key as `KIMI_API_KEY` through the server's secret configuration; never commit it. Startup refuses these IDs without a valid key. No OAuth session or refresh token needs to be copied to the server, and the loopback CPA configuration is unchanged.

The same provider route serves paid chat, internal token access (including SSE), expert calls when Kimi is configured in `expertModelIds`, health probes, and public mini-tests. The default expert order remains unchanged. Prices and the 1-USDC ceiling remain the router's published tariffs, not a claim about Kimi's own pricing. Kimi consumes the operator's subscription allowance; unavailable models remain visible in the status table and unknown resets stay unknown.

## On-demand Abliterated GPU trial

[Remote MCP, owner controls, progress and shutdown](docs/ABLITERATED.md).
This is a bounded trial, not a reliable always-available model or a public SLA.

Connect to `/mcp`; no Pi or local GPU CLI is required. Call
`ask_abliterated({"question":"What is 17 times 23?"})` once, retain its private
`request_id`, and repeat the identical question with that ID every 15 seconds.
`gpu_status` reports startup phases. Cold startup can take 15–30 minutes or fail.
A valid tester key avoids a customer charge; anonymous callers receive an x402
invoice after generation. A wallet integration is still required to pay it.

Only the owner can enable automatic operation or stop shared compute. The remote
`gpu_start` arms operation without renting; the first accepted question starts it.
The local CLI's Start also submits a response probe. Do not share the owner key.
Off is intentional after bounded tests; inspect status rather than assuming the
model is available.

The optional [GPU control page](https://router.paymentrequired.com/abliterated/)
uses the existing internal router bearer, kept only in browser memory. Set
`ABLITERATED_CONFIG=./abliterated.config.json` and inject
`ABLITERATED_VAST_KEY` server-side to enable this integration.

- Model: `abliterated/qwen3.8-27b`, through remote `ask_abliterated` or the owner's `/v1/internal/chat/completions`.
- **Start** permits authorized on-demand inference and creates the Vast
  Serverless endpoint/workergroup. Provisioning and loading can take minutes.
- **Off** persists a restart prohibition, aborts active requests, and deletes
  this endpoint and its workers, including their temporary model storage.
  Off is confirmed only after removal checks. Failed cleanup remains visible
  and is retried every 30 seconds; do not assume zero costs while it is pending.
- After 21 idle minutes with no active router requests, the endpoint is deleted.
  Auto mode remains armed; the next authorized inference recreates it. Vast
  also has zero load/cold-worker floors and a one-worker maximum as a fallback.
- Public health, public model tests, ordinary paid chat and background credit
  probes cannot start this model. Only the explicit GPU tool and authorized
  internal inference can. It is excluded from the ordinary public model catalog.
- Trial limits: two simultaneous requests, 16 new remote questions per rolling
  24 hours, two GPU sessions per rolling 24 hours and 45 minutes per session.
  The session deadline can abort active work and requires owner re-enablement.
  Router downtime or provider failures can delay cleanup; these are not dollar caps.

The operator pays Vast even when an anonymous caller never pays its invoice.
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

## Develop and verify

Use Node **22.22.3** (or a compatible newer version). Dependencies are pinned in `package-lock.json`.
Run checks in a local checkout without production credentials, never inside the live router container.

```sh
npm ci --ignore-scripts
npm test
npm run test:inspector
node scripts/verify-runtime.mjs
```

The runtime verifier compares 43 files with the [dated container observation](docs/runtime-observation-2026-09-28.json), without network access. A matching hash is operator-published evidence, not remote attestation. See [verification limits and live results](docs/VERIFICATION.md).

`npm test` uses local fixtures. `test:inspector` runs the official **MCP Inspector 2.8.0** against loopback fixtures: initialization, strict schemas, discovery, Codex quote, unpaid challenge, fixture payment, free recovery, and invalid input. It downloads the pinned Inspector via `npx` if needed. No real wallet or settlement is used.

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

Additional environment names: `DB_PATH`, `BUILD_SHA`, `BUILT_AT`, `BUILT_BY`, `INTERNAL_BEARER`, `EXPERT_BEARER`, `PROBE_TIMEOUT_MS`, `CREDIT_PROBE_INTERVAL_MS`, `OPENROUTER_KEY`. Background probing is opt-in and uses provider compute. Without fresh health evidence the public catalog starts empty.

The owner can set a separate `EXPERT_BEARER` for non-admin expert and GPU token access. If omitted, the existing internal bearer is accepted for trusted operator clients. Do not distribute the broader internal bearer to untrusted clients. Configure one or two `expertModelIds` in the deployment JSON. The additive `expert_requests` table pins model selection and stores free-answer recovery; existing payment hashes/tables remain unchanged.

## Deployment boundary

The observed router host is **`ubuntu-4gb-nbg1-1` / `46.225.27.102`**, container `llm-x402-direct`, loopback port `8404`, upstream loopback `8317`. The root `paymentrequired.com` service is a different machine. Never replace its services as part of a router release.

Before deployment: confirm DNS and the current image, back up the SQLite journal, check in-flight/uncertain payments, retain a rollback image, and obtain explicit approval. Preserve runtime secret injection, configured model IDs and shaping lists, private internal routes, and the state volume. Do not run historical deployment commands blindly. The earlier `opus55-37` snapshot was not a Git SHA; read the current `/healthz` revision and container image before every release.

[Verification notes](docs/VERIFICATION.md) · [Changelog](CHANGELOG.md) · [Credit-health contract](docs/CREDIT-HEALTH.md)
