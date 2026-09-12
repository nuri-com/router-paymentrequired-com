# LLM x402 router

Isolated x402-v2 testnet payment proxy for the existing self-hosted LLMGateway. Task: https://github.com/nuri-com/emino-swarm-board/issues/53.

```
Buyer -> x402 Circle Gateway -> private LLMGateway -> Codex subscription -> response
```

## Current scope

- Default remains Base Sepolia (`eip155:84532`). An explicitly selected, isolated Polygon mainnet canary (`eip155:137`) is configured in `deployment-mainnet.json` following user approval. Official `@circle-fin/x402-batching@3.4.0` verifies and settles signatures; no hand-written signing or verification in the server.
- One priced text model: `subs/gpt-6-astra`. Fixed canary price: 0.001 USDC per request (test USDC on Base Sepolia; real USDC on Polygon). Input <=16 KiB; <=16 text messages; output <=512 tokens. JSON and SSE supported. This is not commercial/token-based pricing.
- Only the configured test payer may spend test USDC, to prevent anonymous testnet-faucet users exhausting the real subscription. Even this payer must supply a valid x402 payment; no free bypass key.
- Only `/v1/chat/completions` executes inference. `/v1/models` and `/healthz` are free discovery endpoints. Other routes are rejected.
- L402, all-model rollout, automatic refunds and local Codex account changes are outside this slice. The mainnet proof is one explicitly approved payment, not a public commercial launch.

## Run and test

Node 22.22.3; dependencies locked in `package-lock.json`; Docker base pinned by digest.

```sh
npm ci --ignore-scripts
npm test
# Provide UPSTREAM_KEY from the private LLMGateway key via an environment file.
node --env-file=.env server.mjs
# Against the configured public endpoint; no valid signature or payment:
node check-unpaid.mjs
```

`UPSTREAM_KEY` is a private backend credential, never a caller payment bypass. The seller's private key stays in 1Password and is not required by the server. `deployment.json` contains only public test configuration. The default proxy binds `127.0.0.1:8402`; selecting `CONFIG_FILE=./deployment-mainnet.json` starts the separate mainnet instance on `127.0.0.1:8403`. Use a separate SQLite state directory/container for each. Caddy terminates HTTPS. The upstream is restricted to host/container traffic.

## Payment and failure semantics

The official SDK first calls `BatchFacilitatorClient.verify()` with server-owned requirements. Only a verified signature can reserve a durable nonce; this prevents forged envelopes from poisoning the journal. A successful verification authenticates `authorization.from`; optional payer metadata falls back to that verified identity. `BatchFacilitatorClient.settle()` then calls Circle's real `/v1/x402/settle` API. This deliberately adds verification before settlement to protect the durable journal, rather than using the lower-latency settle-only path. This implements Circle Gateway batched x402, not vanilla on-chain `exact`; buyers need Gateway-supported signing and a deposited Gateway balance. Deposit is a separate on-chain operation.

A SQLite nonce journal is persisted before settlement. A previously accepted/in-flight/uncertain nonce returns 409 rather than executing or paying again. A definite settlement rejection clears the reservation: that nonce was not consumed and may be retried after the underlying problem is fixed. A regression proves rejection -> one successful execution -> replay denied, never two executions. Verification failures write no journal row; transport-unknown settlement outcomes remain blocked for reconciliation. The journal stores request hashes, request IDs, settlement receipts and statuses, not prompts or model content.

Settlement occurs before inference. Upstream failure can therefore consume the quoted test payment. The server returns the receipt and a request ID; it does not automatically retry, recharge, or refund. A crash after settlement also requires reconciliation. These limitations, single-payer test restriction and absence of real paid E2E proof prohibit calling this production-ready.

## Proof levels

`npm test` uses isolated fake facilitator/upstream fixtures to check control flow. It is not payment or model-execution proof. `check-unpaid.mjs` tests the public endpoint and Circle's rejection of an all-zero invalid signature; it never pays. The final paid E2E needs separate approval and must include a real model result plus an independently queried transfer record. Gateway acceptance is not an on-chain transaction: report `received`/`batched`/`completed` separately and never invent a chain hash.

## Operations

The existing LLMGateway image is unchanged. The subscription proxy now binds loopback. Initial rollback config: `/opt/llmgateway/backups/x402-20260912T124453Z/`. Keep the proxy private when rolling back this payment service. Stop only `llm-x402` and remove its Caddy host if this canary fails; do not expose the raw subscription service.
