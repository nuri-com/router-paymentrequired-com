# Nuri Router — how the service works

**Nuri connects an AI client to a model and handles payment when required.**
You can ask an expert, select a specific model, or use the experimental GPU service. Pi is not required.

[Website](https://router.paymentrequired.com/) · [Model catalog](https://router.paymentrequired.com/v1/models) · [MCP](https://router.paymentrequired.com/mcp) · [Agent instructions](https://router.paymentrequired.com/llms.txt)

**Documentation and security review: September 29, 2026. Application version: `0.3.0`.**
This README describes the reviewed router code. It is not a security certification or an availability guarantee. The repository remains private until explicitly approved for publication. No open-source license has been selected.

## The one-minute overview

1. **Your client asks a question.** The router forwards it to a model provider or a temporary GPU.
2. **With an approved tester key, expert and GPU questions are free to the caller.** The operator still pays the provider or GPU costs.
3. **Without that key, an answer is generated first and withheld.** Your wallet receives an invoice based on the actual reported tokens. You receive the answer only after payment is confirmed.
4. **The GPU does not run permanently.** It starts for permitted requests and is deleted after inactivity. Manual Off prevents further starts.
5. **You can inspect the code and evidence.** Source files are mapped to their responsibilities; a local verifier compares 43 files with a documented observation of the running container.

### Jump to a section

- [Architecture: what runs where?](#architecture-what-runs-where)
- [Usage and access permissions](#usage-and-access-permissions)
- [Payment: from request to answer](#payment-from-request-to-answer)
- [GPU: startup, progress, and deletion](#gpu-startup-progress-and-deletion)
- [Security review and publication](#security-review-and-publication)

<a id="architecture-what-runs-where"></a>
## Architecture: what runs where?

```mermaid
flowchart TB
    subgraph Device["Your device"]
        Client["MCP or HTTP client"]
        Wallet["Optional wallet: signs locally"]
    end
    subgraph VPS["Router server: router.paymentrequired.com"]
        TLS["HTTPS front end"]
        Router["Node.js router in a Docker container"]
        Journal[("SQLite: answers, invoices, GPU state")]
        Gateway["Private provider gateway: loopback 8317"]
    end
    subgraph External["External services"]
        Providers["Model providers, Kimi, OpenRouter"]
        Vast["Vast Serverless: provisioning and routing"]
        GPU["Temporary vLLM worker with model weights"]
        PayAI["PayAI: verification and settlement"]
        Base["Base: USDC payment"]
    end
    Client -->|"HTTPS: question or status"| TLS
    TLS --> Router
    Router <--> Journal
    Router --> Gateway
    Gateway --> Providers
    Router -->|"Direct Kimi or OpenRouter route"| Providers
    Router --> Vast
    Vast --> GPU
    Router -->|"Inference through the Vast proxy"| GPU
    Wallet -->|"Approved payment authorization"| Client
    Router -->|"Verify and redeem authorization"| PayAI
    PayAI --> Base
```

### Your device

Your MCP or HTTP client runs here. An MCP client might be an agent that can call tools. **MCP is the tool protocol, not the model or the wallet.**

A standard MCP connection can discover and call tools. It cannot automatically pay USDC. The client needs a compatible wallet integration for that. Private wallet keys stay with the user and must not appear in questions or tool arguments.

`clients/ask-expert.mjs` is an optional local bridge for `ask_expert`. It handles spending limits, signatures, and recovery. It is **not a general GPU bridge** and does not implement GPU polling. In contrast, `clients/abliterated.mjs` is an optional local tool for the operator. Neither is required for a direct remote MCP connection.

### The router server

The documented observation from September 28 covers:

| Component | Location and purpose |
| --- | --- |
| Public address | `router.paymentrequired.com`, observed IP `46.225.27.102` |
| Server | `ubuntu-4gb-nbg1-1` |
| Router process | Container `llm-x402-direct`, application at `/app`, `server.mjs` |
| Internal listener | `127.0.0.1:8404`, behind the HTTPS front end |
| Configuration and data | `deployment-direct.json`; persistent SQLite state under `/state` |

The host mounts `/opt/llmgateway/x402-direct/state` as `/state`. Replacing a container must not replace this data. It contains payment receipts, stored answers, and the state that determines whether the GPU must remain off.

The existing provider gateway at `127.0.0.1:8317` is a **separate service**. Its complete operation and the external model providers are outside this repository. Kimi Coding is called directly through `https://api.kimi.com/coding/v1/chat/completions`; optionally configured OpenRouter models use OpenRouter directly.

### The temporary GPU

Vast provisions the worker. It runs vLLM, not the payment router. Model weights are downloaded to temporary storage and are not included in the repository.

| Setting | Documented value |
| --- | --- |
| Router model name | `abliterated/qwen3.8-27b` |
| Weights | `OBLITERATUS/Qwen3.8-27B-OBLITERATED` |
| Model revision | `a58c3b53b3ce71551eafde2ed5ec8df48e0f4ff8` |
| GPU image | `vastai/vllm:v0.30.0-cuda-13.0` |
| Temporary storage | 200 GB; no separately provisioned persistent volume |

The [Vast template](docs/abliterated-vast-template.json) and [GPU configuration](abliterated.config.json) describe the startup parameters. The model revision and worker source revision are pinned. However, the GPU image tag is **not an immutable image digest**. This does not establish fully reproducible GPU binaries.

### Do not confuse this with other services

`paymentrequired.com` without `router.` is a different service at `195.201.123.221`. `abliterated.cloud` is a separate static website, not the inference process. A router release must not replace these services.

GitHub `main` is not automatically the production revision either. It may contain different payment paths and configurations. **The selected configuration here enables Base USDC, x402 v2 `exact`, and PayAI — not Gateway or Lightning.**

## Which file does what?

### Requests, models, and payment

| File | Responsibility |
| --- | --- |
| [`server.mjs`](server.mjs) | Starts the service and selects the payment mode from configuration. |
| [`postpriced.mjs`](postpriced.mjs) | Shared core for provider routing, invoices, verification, settlement, and answer release. |
| [`mcp.mjs`](mcp.mjs) | MCP transport, tool schemas, and permissions derived from the bearer token. |
| [`expert.mjs`](expert.mjs) | Expert selection, private request IDs, stored answers, and asynchronous GPU jobs. |
| [`metering.mjs`](metering.mjs), [`tariff.mjs`](tariff.mjs) | Read token usage and calculate charges using the published tariff. |

### Operations, interface, and verification

| File | Responsibility |
| --- | --- |
| [`abliterated.mjs`](abliterated.mjs) | GPU provisioning, active requests, deadlines, persistent Off, and deletion verification. |
| [`credit-health.mjs`](credit-health.mjs), [`public-model-tests.mjs`](public-model-tests.mjs) | Provider observations and explicitly triggered, bounded model tests. |
| [`public/`](public/) | Website, status display, and `llms.txt`; loading the website does not generate a model answer. |
| [`Dockerfile`](Dockerfile), [`package-lock.json`](package-lock.json) | Container build and pinned package versions. |
| [`scripts/verify-runtime.mjs`](scripts/verify-runtime.mjs) | Compares local files with the documented SHA-256 hashes of the observed container. |

<a id="usage-and-access-permissions"></a>
## Usage and access permissions

### Start with read-only checks: no inference or payment

```sh
curl -fsS https://router.paymentrequired.com/healthz
curl -fsS https://router.paymentrequired.com/v1/models
```

`/healthz` shows process and build metadata. It does not prove that a particular model answers requests. `/v1/models` shows the models currently offered and their prices. An empty catalog is not a reason to invent a model name. Historical model counts do not guarantee availability.

### Ask an expert

The simple connection URL is `https://router.paymentrequired.com/mcp/expert`. It exposes only one tool:

```json
{"question":"Review my approach. Here are the task, code, and error message: …"}
```

These are arguments for the `ask_expert` tool. The router selects the first available configured expert, defaulting to `claude-opus-5-5`, then `gpt-5.5`. A confirmed unpaid provider failure allows a switch to the second expert. Once an invoice has been issued, or payment status is unknown, the billed model is not switched.

The question may contain at most 32,768 characters. The model request asks for at most 2,048 output tokens. Do not include credentials in the question.

With a tester key supplied by the operator:

```sh
# Set ASK_EXPERT_TOKEN through your client's secret management first.
codex mcp add nuri-expert --url https://router.paymentrequired.com/mcp/expert \
  --bearer-token-env-var ASK_EXPERT_TOKEN
```

The key is sent in the `Authorization` header, not as a tool argument. Invalid keys are rejected; the router does not silently fall back to paid access.

For automatic payments, use the [expert bridge](clients/README.md). It requires a dedicated wallet and explicit per-request and overall spending limits. The client must allow slightly more than 400 seconds for a bridge call.

### Discover all remote tools

```sh
codex mcp add nuri-router --url https://router.paymentrequired.com/mcp
```

This configures the MCP connection, **not a wallet**. Other clients use the same URL and **Streamable HTTP**, not the old SSE transport. The exact configuration syntax depends on the client.

| Tool | Behavior |
| --- | --- |
| `list_models` | Reads the offered catalog without inference. |
| `quote` | Returns a nonbinding estimate, not a payable invoice. |
| `chat` | Queries an explicitly selected model; uses x402 even when a tester key is present. |
| `ask_expert` | Selects an expert; tester key or x402. |
| `ask_abliterated` | Starts or polls a GPU job; tester key or x402, only when GPU operation is enabled. |

`gpu_status` reads GPU state. Only the owner key additionally exposes `gpu_start` and `gpu_stop`. All GPU tools depend on the GPU integration being enabled.

### The three roles

```mermaid
flowchart TD
    Request["Remote MCP request"] --> Header{"Authorization present?"}
    Header -->|"No"| Public["Public tools; inference through x402"]
    Header -->|"Yes"| Valid{"Which configured key?"}
    Valid -->|"Invalid"| Reject["401: no paid fallback"]
    Valid -->|"Tester key"| Tester["ask_expert and ask_abliterated without customer payment"]
    Valid -->|"Owner key"| Owner["Also allows global GPU controls"]
    Public --> Limits["Model availability, Off, and applicable limits still apply"]
    Tester --> Limits
    Owner --> Limits
```

| Role | Permitted | What this does not mean |
| --- | --- | --- |
| No key | Discovery, status, and preparation of paid answers | No free access to withheld answers; no global GPU start/stop. |
| `EXPERT_BEARER` | Expert and GPU access free to the caller | No personal customer account, individual billing, or admin role. |
| `INTERNAL_BEARER` | Internal inference and owner controls | Never distribute this key as an ordinary tester key. |

The tester key is currently a **shared service key**. Its users do not have separate accounts. If a dedicated `EXPERT_BEARER` is absent, expert access accepts the internal bearer for trusted operator clients. Therefore, configure a **separate, different tester key** before distributing access.

The `confirm_paid: true` and `confirm_delete: true` arguments do not replace human approval in the agent client. A model can set those values itself. Do not expose owner tools to an agent following unreviewed external instructions.

<a id="payment-from-request-to-answer"></a>
## Payment: from request to answer

**“Exact-after-answer” means: generate first, bill the exact amount, then release the stored answer.**

```mermaid
sequenceDiagram
    autonumber
    participant Client as Client with local wallet
    participant Router as Router and SQLite journal
    participant Model as Model provider or GPU
    participant PayAI as PayAI facilitator
    participant Chain as Base USDC
    Client->>Router: Unpaid request with private request ID
    Router->>Model: Inference at the operator's expense
    Model-->>Router: Answer and actual token usage
    Router->>Router: Store answer and calculate invoice
    Router-->>Client: x402 invoice, no answer yet
    Note over Router,Model: Operator costs have already been incurred
    Client->>Client: Check amount and recipient, approve and sign payment
    Client->>Router: Identical request with payment authorization
    Router->>PayAI: Verify authorization
    PayAI-->>Router: Verification result
    Router->>Router: Durably reserve invoice and nonce
    Router->>PayAI: Request settlement once
    PayAI->>Chain: Submit USDC transfer
    PayAI-->>Router: Settlement result
    alt Confirmed success and stored receipt
        Router->>Router: Store receipt atomically
        Router-->>Client: Stored answer and payment receipt
    else Unknown outcome or receipt not safely stored
        Router-->>Client: Stop for reconciliation, no new payment
    end
```

Nuri does not hold customer balances. This payment path does not require a Circle Gateway deposit. PayAI verifies the payment authorization and handles settlement. The wallet must support x402 v2 `exact`, EIP-3009, and Base USDC.

### Pricing and transport

- Default tariff: **1 USDC per million input tokens**, **3 USDC per million output tokens**, plus **0.002 USDC per answer**. Model-specific overrides appear in the catalog.
- **1 USDC is the invoice ceiling, not a flat price or an operator spending limit.** The wallet signs the actual invoice amount, not an `upto` authorization for the entire ceiling.
- Unpaid invoices expire after **10 minutes**. The amount is checked only after model work. Excessive or unmeasurable usage results in rejection without a customer payment.
- HTTP uses `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, and `PAYMENT-RESPONSE`. MCP returns the invoice as an `isError` tool result with structured data; the payment belongs in `params._meta["x402/payment"]`.
- Paid answers are buffered JSON. `stream: true` does not turn them into a public real-time stream. Internal, authenticated inference can forward SSE.

Base network: `eip155:8453`. USDC: `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`. Before signing, the client must also check the expected recipient, amount, and expiration. Never sign a nonbinding `quote` as a payment request.

### Retry without paying again

Ordinary HTTP requests use a private random UUID as `Idempotency-Key`; ordinary MCP requests use `request_id`. The GPU assigns its own ID on the first call.

Keep the same ID and content for recovery. A successfully paid, stored answer can be retrieved without new inference or payment. If the state is `settlement_unknown`, the client must not create a new signature with a different nonce. Reconcile the existing operation first. Payment and answer delivery are not an atomic blockchain operation; automatic refunds are not promised.

**Important limitation:** Ordinary unpaid chat requests can trigger model work again after an invoice expires and is pruned. They are not free status polls. The GPU path, by contrast, refuses regeneration for a job whose invoice was already issued and has expired.

Private request IDs and invoice URLs are part of access protection. Do not put them in public issues, screenshots, analytics, or logs. A publicly visible blockchain receipt alone is not a substitute for them.

<a id="gpu-startup-progress-and-deletion"></a>
## GPU: startup, progress, and deletion

### The remote client workflow

1. The owner enables operation with `gpu_start({"confirm_paid":true})`. **Remotely, this only arms the service; no GPU is rented yet.**
2. The user calls `ask_abliterated({"question":"What is 17 times 23?"})`. Omit `request_id` on the first call.
3. The router immediately returns a private `request_id`. The client polls the same job with the same question and ID roughly every **15 seconds**. Without the ID, it would be a new job.
4. Once the answer is ready, a tester key receives it directly. An anonymous caller receives an x402 invoice and needs a wallet to unlock the answer.
5. The inactivity countdown then runs. Status queries, invoice queries, and retrieval of stored answers do not extend it.

`gpu_status` reports phases such as provisioning, image download, or model loading. A percentage is shown only when provider telemetry supplies one; it may describe image download, for example, rather than overall progress. A running container does not prove that the model can produce a usable answer.

A cold start may take **15–30 minutes or fail**. Closing the remote client does not cancel an accepted background job. The local CLI behaves differently: its start command creates the endpoint and also sends a fixed response probe.

### States and deletion

```mermaid
stateDiagram-v2
    [*] --> Off
    Off --> Armed: Owner allows automatic starts
    Armed --> Starting: New permitted model request
    Starting --> Ready: Actual answer generated
    Ready --> Ready: Further permitted inference
    Ready --> Cleanup: 21 minutes without active inference
    Starting --> Cleanup: Failure, owner Off, or session deadline
    Ready --> Cleanup: Failure, owner Off, or session deadline
    Armed --> Cleanup: Owner Off
    Cleanup --> Cleanup: Deletion unconfirmed or provider error
    state AfterVerification <<choice>>
    Cleanup --> AfterVerification: Removal verified
    AfterVerification --> Armed: Automatic starts still permitted
    AfterVerification --> Off: Manual Off, failure, or session end
    note right of Off
        Ordinary requests cannot override Off.
    end note
```

**Off does not mean “paused at Vast.”** The integration deletes the endpoint, associated workers, and their temporary storage. It reports `zero_resources_verified: true` only after removal checks. Successfully sending a delete command is not enough.

Automatic idle cleanup leaves the service armed. The next permitted new request can provision compute again. Manual Off, an inference failure, or the session deadline prevents that until the owner enables operation again. Deletion failures initially remain `cleanup_pending`; the router retries cleanup every 30 seconds.

### GPU trial limits

| Limit | Value and meaning |
| --- | --- |
| Active requests | At most two; at most one Vast worker. |
| New remote questions | 16 per rolling 24 hours, shared across all users; at most 16 KiB per question and 2,048 output tokens. |
| New GPU sessions | Two per rolling 24 hours; failed endpoint creation attempts also consume a slot. |
| Session duration | 2,700 seconds, or 45 minutes, from the endpoint creation attempt, not from model readiness. |
| Request and inactivity | 30-minute request deadline; 21 minutes of inactivity after inference finishes, checked every 30 seconds. |

Active requests prevent **idle deletion**, not expiration of the **45-minute session**. A session includes model loading and subsequent operation. Native worker restarts within that session are not counted as separate sessions.

These limits are **not a provider-enforced dollar guarantee**. If the router fails or Vast throttles the API, deletion may be delayed. Loading, inference, waiting, temporary storage, and transfer can incur charges. The offer limit of USD 2.50 per GPU-hour does not automatically cover all additional costs. The router server is billed independently.

This model is deliberately excluded from the ordinary public model catalog and its test buttons. Public health probes must not start it. Explicit GPU MCP calls and authorized internal inference are separate access paths.

## API, status, and operator access

### Public HTTP endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Process and build metadata, no inference. |
| `GET /v1/models` | Offered models with prices and availability observations. |
| `GET /v1/model-tests` | Status of all configured entries, including unavailable and token-only models. |
| `POST /v1/chat/completions` | Ordinary inference with an exact invoice after generation. |
| `POST /v1/model-tests` | Explicit bounded model test; consumes operator resources. |

`POST /mcp` and `POST /mcp/expert` are the remote tool endpoints. The transport is stateless and uses JSON responses. `GET /llms.txt` provides brief agent instructions; the client must implement the wallet support described there.

The website reads status data approximately every 30 seconds while visible. Page loads do not generate model answers. Only the explicit test button sends `Reply with exactly OK.` with at most 64 output tokens and a 20-second timeout. Shared limits are 20 new tests per rolling hour, two concurrent tests, and a 60-second result cache.

Unknown reset times remain unknown. An expired cooldown does not prove that a model works again. Names such as `codex-auto-review` are router aliases, not guarantees of a particular underlying model version. Native `/v1/responses` compatibility is not offered.

### Owner bearer required

| Endpoint | Purpose |
| --- | --- |
| `/v1/internal/models` | Internal catalog, including the optional GPU. |
| `/v1/internal/chat/completions` | Internal provider inference, with SSE where applicable; no router payment. |
| `/internal/health/credits` | Cached provider observations; `?probe=1` instead triggers actual model work. |
| `/internal/abliterated` | Owner GPU state and diagnostics; `?progress=1` reads provider telemetry. |
| `/internal/abliterated/start` and `/internal/abliterated/stop` | Endpoint startup or persistent Off and deletion. |

The [GPU control page](https://router.paymentrequired.com/abliterated/) requires the owner bearer. Provider keys such as `UPSTREAM_KEY`, `KIMI_API_KEY`, `OPENROUTER_KEY`, and `ABLITERATED_VAST_KEY` remain server-side. `EXPERT_BEARER` and `INTERNAL_BEARER` serve different access roles.

## Data, trust, and retention

Questions go to the selected provider or GPU worker. **Nuri is not an end-to-end encrypted channel that hides content from the model provider.** The router processes answers and stores answer text, token usage, and invoice state in SQLite for payment and recovery. Free expert answers and private request IDs may also be stored there.

Completed records are not currently deleted automatically. File permissions are not encryption at rest. The database, backups, and local client journals must therefore remain private. A backup containing real customer data is not an example dataset for a public repository.

Payment states and receipts are recorded durably before or after external effects, as appropriate. Unknown settlement outcomes do not trigger automatic repayment. These rules assume **one router process** for inference and lifecycle coordination. Additional replicas are not protected without distributed coordination.

Model answers are untrusted input. They must not automatically authorize commands, payments, or owner actions in the agent client. The router application itself does not execute returned tool calls as arbitrary code.

<a id="security-review-and-publication"></a>
## Security review and publication

### Summary

**Publishing the source is possible in principle. However, the current public service should not be considered sufficiently hardened.** There are concrete cost and availability risks. They exist even without publication; readable source makes them easier to understand but does not fix them.

The review dated **September 29, 2026** is a targeted local code review with isolated fixtures, not a full penetration test. It triggered no production requests, GPU starts, or payments. The issues below are **documented, not fixed**. Runtime code and the server were not changed during this documentation work.

### Three concrete technical findings

#### 1. High: unpaid inference can consume operator budgets

**Evidence:** [`prepareUnpaid`](postpriced.mjs#L291-L348) calls the provider before checking the invoice ceiling. [`validateBody`](server.mjs#L47-L55) does not enforce its own output-token ceiling for ordinary HTTP chat. Two concurrent generations and eight outstanding invoices limit occupancy, not total resource consumption over time.

A customer can have an answer prepared and never pay the invoice. Usage above the invoice ceiling can even cause provider work followed by rejection without an outstanding invoice. **The 1-USDC ceiling therefore does not protect the operator's account.**

Local reproduction: two unpaid fixture requests above this ceiling caused **two generations, zero invoices, and zero facilitator calls**. No real provider was contacted.

**Before broader public operation:** Reserve a durable operator budget before inference, enforce clear input/output limits, and restrict anonymous usage or tie it to payment eligibility verified in advance. Checking availability only after generation or merely counting invoices is insufficient. Such changes affect the product contract and require an explicit decision.

The GPU path has additional daily and session limits. Anonymous usage can still consume the shared allowance and lock out users willing to pay.

#### 2. High: public GPU status loads the control-plane API

**Evidence:** Public `gpu_status` in [`mcp.mjs`](mcp.mjs#L197-L219) calls `gpuStatus`. In [`postpriced.mjs`](postpriced.mjs#L489-L499), this leads to [`progress`](abliterated.mjs#L190-L208). When an endpoint exists, every call reads the Vast worker inventory; there is no server-side status cache or coalescing of concurrent queries on this path.

Local reproduction: **20 concurrent status queries produced 20 provider inventory calls.** This does not start a GPU, but it is not without side effects. Repeated calls can consume provider API limits. The same control-plane API is needed for deletion checks, so throttling can delay the removal of billable resources.

The September 28 live trial did encounter HTTP 429 during deletion. **The cause of that 429 has not been established; it is not evidence of an attack.**

**Remediation:** Briefly cache status, coalesce concurrent inventory queries, and rate-limit public queries. Cleanup needs an independent, monitored safety path and sufficient API capacity.

#### 3. High: large JSON bodies are processed before access checks

**Evidence:** [`postpriced.mjs`](postpriced.mjs#L500-L508) parses internal JSON requests before checking the bearer. The general parser for public chat and MCP requests also permits `100mb`, approximately 100 MiB ([source](postpriced.mjs#L574-L585)). The smaller 256-KiB limit on `/mcp/expert` does not protect the general `/mcp` path.

An unauthorized request, or one rejected later, can therefore consume CPU and memory during parsing. A small local reproduction with no bearer and malformed JSON received **400 from the parser before a possible 401 access rejection**. No load test was performed and no production outage was induced.

**Remediation:** Authenticate internal requests before parsing bodies, use smaller per-route limits, and apply upstream request/connection limits. The deployed proxy configuration was not rechecked during this local review; any protection it may provide is not established here.

### Reproduce the three findings locally

After installing the pinned dependencies, run the reproduction without production access:

```sh
node scripts/review-security.mjs
```

The script uses a local HTTP fixture, an in-memory database, and a fake facilitator. Network destinations outside `127.0.0.1` are rejected; GPU inventory is a local function. Output includes `known_risks_reproduced` and `security_clearance: false`. **Exit code 0 means the documented risks were reproduced — not that the application is secure.** Reassess the reproduction after fixing the issues.

### Other relevant limitations

- **Shared keys and agent permissions:** A stolen tester key permits resource consumption within the allowed scope. There are no individual accounts or individual revocation. An owner key additionally permits global actions. Separate keys, rotation, and real approval rules in the agent client are necessary.
- **Data and logs:** Answers, invoices, and recovery data are stored. Managed retention, private backups, and log redaction are not established as a complete, verified operational guarantee. `PAYMENT-SIGNATURE`, private invoice URLs, and `Idempotency-Key` must also stay out of public proxy logs.
- **GPU dependencies:** Router failure, provider throttling, or a changed image tag can cause charges or different behavior. Provider-side limits, independent deletion checks, and immutable image digests would reduce these risks.
- **One process and dependent services:** In-memory locks are not distributed locks. The provider gateway, facilitator, wallet client, and model runtime remain additional trust boundaries not fully covered by this review.
- **Model and provider rights:** Publishing the router code does not grant rights to model weights or third-party APIs. Whether a subscription permits resale is a separate contractual/licensing review, not a consequence of passing tests.

### Were credentials found in the repository?

**No production key was confirmed in the checks performed. This is not a guarantee that the entire history is free of secrets.**

| Check | Result and limitation |
| --- | --- |
| Earlier check of the prepared export against configured runtime secrets | 63 files, no matches; documented September 28 snapshot. |
| Local Git heuristic on September 29 | 113 reachable commits, 436 blob objects; pattern checks and comparison with the local owner key. |
| Review of candidate matches | The 13 remaining pattern matches were test values or a development default; no production secret was confirmed. |
| Dependency audit | `npm audit --omit=dev` reported zero known vulnerabilities on September 29. This does not rule out unknown vulnerabilities. |
| Not fully checked | Git refs unavailable locally, GitHub attachments, CI logs, releases, external backups, third-party services, and every possible secret format. |

Public domains, IP addresses, model names, commit IDs, and SHA-256 hashes are not access keys. They do describe the infrastructure. If these details should not be disclosed, prepare a publication version accordingly without making false claims about actual operation.

### What must not be published

Do not publish `.env` files, API/wallet keys, SQLite databases, customer content, private invoice URLs, or raw `docker inspect` output. Review old commit versions, branches, tags, and attachments as well.

**`.gitattributes` protects only archives produced with the relevant export rules.** The `export-ignore` entry for `docs/archive/` removes private historical notes from `git archive` snapshots. It does **not** remove them from the Git repository or its history. Simply switching the existing repository to public would bypass that protection.

The proposed approach is therefore a separately reviewed source snapshot without private Git history. Content and licensing must be explicitly approved before actual publication. If a real key is found: revoke or rotate it first, then clean up published copies. Deleting only the current file is not enough.

## Verify it yourself: which sources match the deployment?

```mermaid
flowchart LR
    Runtime["Observed container"] -->|"Operator collects files"| Record["Dated report: revision and SHA-256 hashes"]
    Snapshot["Local source snapshot"] --> Checker["verify-runtime.mjs"]
    Record --> Checker
    Checker --> Result["Match or identified difference"]
    Health["Public healthz"] --> Identity["Operator-reported build identity"]
    Identity -.->|"Compare with observation"| Record
```

The [September 28 observation](docs/runtime-observation-2026-09-28.json) identifies runtime commit `8fd8587736f04ae1567ec4dc0ce53b21e301afd0`. At that time, 43 files in the running container were compared byte-for-byte with that commit. These documentation changes do not replace those runtime files.

**This is operator evidence, not independent remote attestation.** An operator can provide false metadata; the verifier does not prove what a remote server actually runs at a later time. It also does not attest dependencies, provider binaries, or secret values.

### Local checks without paid services

Use Node **22.22.3** or a compatible newer version. Work in a local checkout without production credentials. **Do not run tests inside the live production container.**

```sh
npm ci --ignore-scripts
npm test
node --test scripts/verify-runtime.test.mjs
node scripts/verify-runtime.mjs
npm audit --omit=dev
```

The application suite contains 209 tests using local provider/facilitator fixtures and unfunded test signers. The separate verifier test also checks tampered digests and unsafe paths. `verify-runtime.mjs` requires no network and does not start a model.

Optional: `npm run test:inspector` checks the MCP protocol using the official pinned Inspector against loopback fixtures. If needed, `npx` downloads the Inspector; no real wallet payment occurs. Preview the local interface with `node scripts/preview.mjs`. It reads production metadata but refuses model-test POSTs.

### What the live trial actually proved

[September 28 result](docs/abliterated-remote-verification-2026-09-28.json):

- Remote MCP started a real GPU session and returned a job that could be polled while it ran.
- After approximately 22 minutes, an x402 invoice for **0.002041 USDC** was created. The answer remained withheld. This invoice was **not paid**.
- A separate tester key received **391** for “17 times 23,” without a customer payment. Cached replay worked.
- The first stop failed with a provider 429. Subsequent cleanup reached Off; independent inventory confirmed zero instances, endpoints, and workergroups.
- **Not proved:** a complete 21-minute idle deletion cycle in production, an actual customer payment for this GPU path, reliable repeated cold starts, or a Pi tool-call round trip.

The earlier [private streaming test](docs/abliterated-chat-verification-2026-09-27.json) provides additional evidence with a different scope. Historical evidence must not be combined into an unproven overall approval.

## Operations and changes

The production startup command uses `CONFIG_FILE=./deployment-direct.json`; provider and owner credentials are injected outside the repository. Relevant variable names are `DB_PATH`, `BUILD_SHA`, `BUILT_AT`, `BUILT_BY`, `UPSTREAM_KEY`, `INTERNAL_BEARER`, `EXPERT_BEARER`, `KIMI_API_KEY`, `OPENROUTER_KEY`, `ABLITERATED_CONFIG`, and `ABLITERATED_VAST_KEY`.

Background probes can be explicitly enabled through `CREDIT_PROBE_INTERVAL_MS` and consume provider resources. Neither a startup command nor a GPU live trial is a free documentation check. Use `clients/check-gpu-live.mjs` only with separate spending approval.

Before each deployment: verify the target server and DNS, identify the current build, back up the payment journal, and account for unresolved or active operations. Preserve the state mount, secrets, model configuration, and rollback container. Rolling back the application must not overwrite newer payments with an older payment database.

**This README change is neither a public release nor a server deployment.** The technical security findings require a separate fix-and-test step before broader operational approval.

[Detailed architecture map](docs/ARCHITECTURE.md) · [GPU contract](docs/ABLITERATED.md) · [Dated verification](docs/VERIFICATION.md) · [Changelog](CHANGELOG.md)
