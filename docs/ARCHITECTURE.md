# Architecture: one small service, one machine

This document is the map of what actually runs. Two kinds of fact are
used and labelled: facts measured from the live machine (marked
*live*) and facts from the files in this repository (marked with the
file name). Nothing here is from memory.

## The whole thing on one page

```mermaid
flowchart TB
    Agent[Agent + own wallet] -->|HTTPS| Caddy[Caddy TLS]
    Caddy -->|loopback :8404| Router[llm-x402-direct]
    Router --> Journal[(SQLite journal)]
    Router --> LLM[llmgateway :4001]
    LLM --> CLI[CLIProxyAPI :8317]
    LLM --> Keys[subs + DevPass + direct keys]
    Router -->|verify + settle| PayAI[PayAI facilitator]
    Router -->|BOLT11| Spark[Spark issuer wallet]
    classDef money stroke-dasharray:5 5
    class PayAI,Spark money
```

```text
            your agent, with its own wallet
                        |
                        |  HTTPS  (TLS ends here)
                        v
        +-----------------------------+
        |  Caddy                      |  router.paymentrequired.com canon.
        |  TLS + one hostname -> 8404 |  402.paymentrequired.com   alias
        +-----------------------------+
                        |
                        |  plain HTTP, loopback only
                        v
        +-----------------------------+
        |  llm-x402-direct            |  THE PRODUCT: one container
        |  127.0.0.1:8404             |  answers, metering, invoices, MCP
        +-----------------------------+
             |                 |
             |                 +-->  SQLite journal (durable)
             |                       /opt/llmgateway/x402-direct/state
             v
        +-----------------------------+
        |  llmgateway                 |  private inference 127.0.0.1:4001
        |  container                  |  admin 127.0.0.1:4002
        +-----------------------------+
                        |
                        v
        +-----------------------------+
        |  CLIProxyAPI (systemd)      |  subscription upstream :8317
        +-----------------------------+
                        |
                        v
                 the model (subs/gpt-6-astra, subs/gpt-5.6-luna)

  Payment leaves this chain: the buyer's wallet signs an x402
  authorization and a facilitator verifies and settles it.
  Direct rail -> PayAI facilitator.  Fixed rail -> Circle Gateway.
  This service holds no wallet key and no money.
```

## What each box does for you, in plain words

- **Your wallet** pays. Nothing is topped up inside this service and no
  account is created. You can stop at any time and keep the money.
- **Caddy** is the doorman. It holds the HTTPS certificate for both
  hostnames and forwards the request to the local app. Nothing else on
  the machine is reachable from the internet through it.
- **llm-x402-direct** is the product. It checks the request, has the
  answer written, counts the real tokens, writes the invoice, waits for
  proof of payment, and only then hands over the answer. It also serves
  the free pages (`/v1/models`, `/docs`, `/proof.json`).
- **The SQLite journal** is the memory. It stores the prepared answer,
  its exact price, and later the payment receipt — so a retry can show
  the same answer again without charging twice.
- **llmgateway** is the private gateway to the models. It is not exposed
  to the internet and speaks only to loopback.
- **CLIProxyAPI** is how a subscription-backed model is reached. It is
  private too.
- **The model** writes the answer. The customer never sees our private
  upstream credentials, and we never see the customer's wallet key.
- **The facilitator** (PayAI on the direct rail, Circle Gateway on the
  fixed rail) is the third party that checks the signed authorization
  and moves the USDC. It confirms; it does not decide the price.

## The machine and its services

- Host `ubuntu-4gb-nbg1-1`, `46.225.27.102` (*live*).
- Docker containers (*live*): `llm-x402-direct` (this service, revision
  `5b9045d`, loopback `8404`, state in
  `/opt/llmgateway/x402-direct/state`); `llmgateway`
  (`ghcr.io/theopenco/llmgateway-unified:latest`, private inference
  `4001`, admin `4002`); `llm-x402` and `llm-x402-mainnet` are preserved
  legacy canaries — do not touch.
- systemd: `cliproxyapi` on loopback `8317` (*live*).
- Caddy terminates TLS for both hostnames (*live*).

Ports, and who may reach them:

| Port | What | Reachable from |
| --- | --- | --- |
| 443 | Caddy HTTPS | internet |
| 8404 | `llm-x402-direct` app | loopback/Caddy |
| 4001 | `llmgateway` inference | loopback only |
| 4002 | `llmgateway` admin | loopback only |
| 8317 | `CLIProxyAPI` | loopback only |
| 8402 | legacy Base Sepolia canary | loopback; legacy alias only |
| 8403 | legacy Polygon canary | loopback; legacy alias only |

The app binds loopback and nothing else: `server.mjs` starts
`app.listen(port, '127.0.0.1')` and derives the port from the pinned
policy (`8404` for the direct deployment; `8402`/`8403` for the legacy
canaries). The container image sets `DB_PATH=/state/payments.sqlite`
(`Dockerfile`) and runs as the unprivileged `node` user.

## Which file does what

- `server.mjs` — entry point, request validation, model catalog,
  network/payment policies, legacy exact + `upto` paths.
- `postpriced.mjs` — the direct-wallet core: prepare, meter, invoice,
  verify, settle, replay. Owns `postpriced_*` tables.
- `gateway-chat.mjs` — the fixed-price Circle Gateway route. Owns
  `gateway_chat*` tables. Never writes the direct rail's rows.
- `metering.mjs` — token reading and integer atomic-USDC arithmetic.
- `mcp.mjs` — the MCP surface. Free `list_models`/`quote`, paid `chat`;
  it only translates wire formats and calls the same core, so there is
  exactly one settlement path.
- `circle-signer.mjs`, `check-conversation.mjs`, `check-unpaid.mjs` —
  operator tools; not shipped in the runtime image (`.dockerignore`).
- `public/` — landing page, API docs page, `llms.txt`, `openapi.json`,
  published proofs.
- `deployment*.json` — the pinned payment policy per deployment.
- `Dockerfile`, `.dockerignore` — how the one container is built.

## A request, step by step

Direct-wallet rail (`postpriced.mjs`, `paymentMode:
exact-after-answer`):

1. Free `GET /v1/models`: models, tariffs, limits, payment requirements.
2. The caller sends the text request unsigned. The service generates the
   answer privately against loopback inference and meters the tokens the
   provider reported.
3. The service persists the answer and returns HTTP `402` with an exact
   x402 `exact` invoice for the metered amount. The answer is withheld.
   The `resource.url` is a private invoice URL carrying an opaque token.
4. The wallet signs that exact amount; the facilitator verifies it
   before any nonce is reserved. A verified payer is derived from the
   verification result, not trusted from the request.
5. The invoice and the payment nonce are claimed atomically in one
   SQLite transaction, a `settlement_unknown` marker is written before
   any external settlement, and the receipt is stored before the answer
   is released.
6. Repeating the same body with the same private idempotency key returns
   the stored answer and receipt with a charge of zero.

Fixed rail (`/v1/gateway/chat/completions`): the official Circle
middleware negotiates x402, the answer is produced after verification
and before settlement, an empty or failed answer aborts settlement, and
the fixed 0.010000 USDC is charged once per completed answer.

## Data: the durable journal

One SQLite file (WAL mode, 5 s busy timeout). The state directory on the
machine is `/opt/llmgateway/x402-direct/state` (*live*); the container
sees it at `/state` and writes `payments.sqlite` there, because the image
sets `DB_PATH=/state/payments.sqlite` (`Dockerfile`).

- `postpriced_invoices` — one row per prepared answer: private token
  hash, request hash, optional private key hash, model, the withheld
  response, usage, exact atomic amount, state, receipt, expiry. Unpaid
  quotes expire after ten minutes; completed invoices are kept.
- `postpriced_nonces` — one row per on-chain authorization
  (`eip155:8453:<payer>:<nonce>`), so a signature can pay exactly one
  invoice, ever.
- `gateway_chat` / `gateway_chat_nonces` — the same idea for the fixed
  rail: one row per private idempotency key and one per authorization.
- States used in code: direct-rail invoices are `quoted`, `completed`,
  `settlement_unknown`, `rejected`, `paid_unexpected`; direct-rail nonces
  start at `settling` and end in one of those outcomes; the fixed rail
  adds `generating`, `payment_rejected` and `upstream_failed`. Old
  payment rows from the canaries live in separate tables and are never
  touched by the new code.

Back up the state directory, not the container: the money-relevant truth
is the journal plus the on-chain records.

## Money: who touches what

- Seller address that receives every paid amount:
  `0xb36322bF12b2d0260d2700fdDf7328774f88722E`
  (`deployment-direct.json`; published in every 402 challenge).
- Direct rail: PayAI facilitator `https://facilitator.payai.network`,
  Base mainnet USDC, EIP-3009, ceiling 0.01 USDC per answer.
- Fixed rail: Circle Gateway facilitator `https://gateway-api.circle.com`,
  fixed 0.010000 USDC, networks as published by Circle.
- This service never holds a wallet private key, never signs a payment
  and never custodies funds. Buyer gas on the direct rail was 0 ETH
  (facilitator paid); see `public/proof.json`.

## Naming and hostnames

The repo used to be `llm-x402-router`. The product and repo
name going forward is **`router-paymentrequired-com`**, because the
platform is MCP + x402 under `paymentrequired.com` with one subdomain
per service: `router.` = this x402 + LLM router service (canonical),
`402.` = its first hostname, kept as an alias; later services/MCPs get
their own.

Both names serve the **same** service: same VPS, same revision
`5495e30`, one container, one database. `router.paymentrequired.com` is canonical since the deliberate
re-point; `402.` stays as an alias — no client's URL is swapped
silently.

Operators (*live*): the active Caddy config has SHA-256
`6d629f799e222e55ab4eca216b1d9fd64a7e28eea24dc21e2e6b37a28916769c`;
rollback file for the alias step is
`/opt/llmgateway/x402-direct/backups/router-domain-issue11/Caddyfile.before`.

## Legacy canaries: preserved, isolated, not the product

- `deployment.json` — Base Sepolia Gateway canary (`eip155:84532`,
  0.001 USDC fixed, allowlisted test payer, loopback 8402).
- `deployment-mainnet.json` — Polygon Gateway canary (`eip155:137`,
  0.001 USDC fixed, allowlisted payer, loopback 8403).
- Retired Base `upto`/Permit2 code remains regression-tested but is not
  selected by `deployment-direct.json`.

They are kept so the working proofs are not lost, and they are never
part of a customer's path.

## Where the operational recipe lives

This file describes what runs and where. The from-clean-checkout build,
run and rollback recipe is the deployment document produced by the
deployment packet in `docs/`, built on `Dockerfile` and
`.dockerignore` here. Payment semantics are in
[docs/PAYMENTS.md](PAYMENTS.md); the front page is the
[README](../README.md).
