# Nuri Router — wallet-paid model access

An MCP and HTTP router for metered model answers. Free discovery needs no account. Payment uses a caller-controlled wallet; the router does not maintain a prepaid customer balance.

> **Release boundary:** this branch is based on GitHub main `458d8d6`, not the runtime observed at `router.paymentrequired.com`. The observed live service uses a separate branch, different model IDs, internal streaming, and a 1-USDC ceiling. This code's direct-payment ceiling is 0.01 USDC. Do not deploy it over the running service without compatibility review. The live-preserving Solarized candidate is in branch `fix/live-router-solarized` in the separate `router-paymentrequired-live-fix` workspace.

## Payment paths in this code

### Direct USDC: default

`POST /v1/chat/completions` prepares a buffered text answer, meters actual provider usage, and returns an x402 v2 `exact` invoice. PayAI verifies and settles Base USDC using EIP-3009. The caller signs the exact invoice, not a token allowance or the full spending ceiling.

Tariff: 1 USDC per million input tokens + 3 USDC per million output tokens + 0.002 USDC per answer. The maximum invoice is 0.01 USDC, not a fixed price.

1. Discover a model with `GET /v1/models`.
2. Submit an unsigned request with a private UUIDv4 `Idempotency-Key`. This consumes provider compute but does not charge the buyer.
3. Inspect the `PAYMENT-REQUIRED` header and sign its exact requirements. Preserve its private invoice resource URL.
4. Repeat the identical body and key with `PAYMENT-SIGNATURE`. Receive the answer and `PAYMENT-RESPONSE` receipt after settlement.

### Lightning: explicitly selected, when configured

Select **`Payment-Rail: l402` before preparation**. The router returns only the Lightning invoice, in `WWW-Authenticate` and the JSON body's `l402` field. It does not also issue a payable x402 challenge for the same new answer.

Pay the BOLT11 invoice, then repeat the request with `Authorization: L402 <macaroon>:<preimage>` or its MPP `Payment` proof. A valid proof remains recoverable after the quote expires. Expired issued invoices and answers are retained; expiry does not prove a Lightning invoice was unpaid. Retention requires operator storage monitoring and reconciliation.

New requests default to `x402`; `Payment-Rail: x402` is optional. Existing keyed requests remain bound to their selected rail. Switching rails returns 409. An unavailable Lightning issuer returns 503, not a silent x402 fallback. Retrying the same key does not regenerate the answer.

Legacy dual invoices require special care: persisted Lightning twins block new x402 settlement, even if Lightning issuance is later disabled. A proof for a legacy answer already paid through x402 can recover the answer without replacing its x402 receipt. Historical double payments require manual reconciliation; this release does not undo them or issue refunds.

### Circle Gateway: separate fixed-price route

`POST /v1/gateway/chat/completions` uses official Circle middleware and costs 0.010000 USDC per completed answer. It requires a funded Circle Gateway balance. Supported networks come from the facilitator, not a hardcoded chain list.

Use a private UUIDv4 `Idempotency-Key`. Recovery requires the original key and body; a public on-chain signature is not sufficient. The [local MCP bridge](clients/README.md) journals the private request before payment and uses unsigned HTTP for recovery. It is intended only for deployments that actually expose this Gateway route.

## MCP

The endpoint is `POST /mcp`, using stateless Streamable HTTP with JSON responses.

- `list_models`: free model and price discovery.
- `quote`: free, non-payable estimate; does not generate an answer.
- `chat`: paid text completion. Pass `model`, `messages`, optional `max_tokens`, and private `request_id`.

For direct USDC, call `chat` unsigned, inspect the returned `isError` payment challenge, then repeat with `params._meta["x402/payment"]` containing the signed payload.

For Lightning, set `payment_rail: "l402"` before preparation. The challenge contains `structuredContent.l402`, without x402 `accepts`. Repeat with `params._meta["l402/authorization"] = "<macaroon>:<preimage>"`. Keep the same arguments and request ID. A generic MCP client does not gain wallet signing by registering this server.

## Limits and failure handling

- Public text requests: 16 messages, 16 KiB JSON, up to 512 requested output tokens; no streaming, tools, images, multiple choices, or Responses API. Gateway allows 1–128 output tokens, default 64.
- Preparation admission: two concurrent generations and eight active quotes. Concurrent same-key/body calls share one generation in the single-process deployment. Adding multiple writer processes requires durable preparation claims.
- x402 invoices expire after ten minutes; paid answers and uncertain settlement records remain in SQLite. Issued Lightning rows remain for late proof recovery.
- `settlement_unknown`: retain the original request and payment for reconciliation. Never create a new authorization automatically. No atomic payment-and-delivery or automatic refund guarantee.
- Private invoice URLs and recovery keys are bearer capabilities. Do not publish them in logs, issues, screenshots, or examples.

## Develop

```sh
npm ci --ignore-scripts
npm test
```

Use Node 22.22.3 or a compatible newer version. Tests use loopback upstreams, fixture facilitators/issuers, unfunded local signers, and a fake Circle executable. They do not move funds.

```sh
CONFIG_FILE=./deployment-direct.json node server.mjs
```

Runtime credentials are supplied outside git. Relevant names: `UPSTREAM_KEY`, `DB_PATH`, `BUILD_SHA`, `CONFIG_FILE`; the configured Spark issuer also needs `SPARK_WALLET_MNEMONIC`. The checked-in direct config expects a private loopback upstream and a compatible model namespace. Source configuration is not proof those models are available on the public service.

This branch adds a backward-compatible `payment_rail` column to the existing invoice table. Back up the database before an approved deployment. Old tokens, request hashes, and receipts are preserved. Do not deploy a historical version over the new database without reviewing its payment behavior: old code can again issue dual invoices or prune recoverable Lightning rows.

The operator must verify the target host, live revision, configuration, secret injection, in-flight payments, backup, and rollback plan. Real paid smoke tests require explicit spending approval. The payment design under `docs/PAYMENTS.md` contains historical rollout material; this README describes the repaired rail-selection contract.
