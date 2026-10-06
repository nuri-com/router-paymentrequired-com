# 402 LLM Router — bring a wallet, get an answer

A paid text LLM router with no signup and no router account. Your money
stays in your own wallet, and a request is paid once, for the tokens the
model actually used.

- Live service: <https://router.paymentrequired.com/>
- Repo: `nuri-com/router-paymentrequired-com`
- Product name: `router-paymentrequired-com`

## Logs

- [CHANGELOG.md](CHANGELOG.md) — code changes, decisions, releases (SHA + date)
- [PROMPTLOG.md](PROMPTLOG.md) — who said what, distilled (date + source)

## What it is

An agent sends a short text request. A model writes the answer. The
agent's own wallet pays for that answer in USDC. Nothing is signed up
for, there is no router API key and no prepaid router balance.

The bigger plan is an MCP + x402 platform under `paymentrequired.com`,
where every service gets its own subdomain. `router.` is the canonical
hostname of this x402 + LLM router service. `402.` was the first hostname
and stays as an alias of the same service. Later services and MCPs get
their own subdomains.

## Payment rails

Pick one rail per request. They never both charge, and the same service
origin serves both live rails.

```mermaid
flowchart LR
    A[Agent + wallet] -->|POST model + messages| B[Router :8404]
    B -->|private completion| C[llmgateway :4001]
    C -->|subs + DevPass keys| D[Models]
    B -->|meter actual tokens| E[exact invoice]
    E -->|402: x402 + L402| A
    A -->|sign USDC / pay sats| B
    B -->|answer + receipt| A
```

**Rail A — direct wallet, actual tokens.**
Base mainnet USDC (`eip155:8453`, USDC
`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`). The answer is prepared
first, its real token usage is metered, and the wallet signs exactly that
amount with x402 v2 `exact` / EIP-3009 through the PayAI facilitator.
No token allowance, no Gateway deposit, no account. Beta-1 selling
tariff: 1 USDC per million input tokens + 3 per million output tokens +
0.002 USDC per completed answer, capped at 0.01 USDC per answer (the
cap is an authorization limit, not a price). Text only, buffered JSON,
not streaming. Reached over HTTP and over native MCP.

**Rail B — Circle Gateway, fixed price.**
Exactly **0.010000 USDC** per completed answer through Circle Gateway,
built on the official `@circle-fin/x402-batching` middleware. The caller
needs a funded Gateway balance on a network that Circle actually
publishes for Gateway-batched USDC (the live 402 challenge lists them;
the service hard-codes no network list). Same text limits, requested
`max_tokens` 1–128, default 64.

**Rail C — L402 over Lightning, live.**
The same metered answer as rail A, priced in sats. The same `402`
carries a real BOLT11 invoice next to the x402 requirement
(`WWW-Authenticate: L402 macaroon="…", invoice="…"`, plus an MPP
`Payment` challenge for `cash pay`-style clients), issued by our own
Spark wallet; the invoice's preimage — presented as
`Authorization: L402 <token>:<preimage>` — is the whole payment proof.
Live paid proof: 4 sats, answer released, replay free
([/l402-proof.json](https://router.paymentrequired.com/l402-proof.json)).

Full contract, recovery rules and failure semantics:
[docs/PAYMENTS.md](docs/PAYMENTS.md).

## Endpoints

Free, no wallet needed:

- `GET /` — the landing page (text only: no images, no web fonts, no
  tracking; one small inline script progressively loads the live model
  list and the proof, and every fact is also on the page without it).
- `GET /v1/models` — priced models, payment requirements, tariff, limits.
- `GET /healthz` — status, revision, network, payment mode.
- `GET /openapi.json` (also `/.well-known/openapi.json`) — OpenAPI 3.1
  for the Gateway rail. Every response also carries a `Link` header
  pointing at it and at `/docs`.
- `GET /docs` — operator/agent API documentation page.
- `GET /llms.txt` — short agent guide.
- `GET /proof.json`, `GET /text-only-proof.json` — published payment
  evidence (real answers, token counts, transaction hashes).

Paid:

- `POST /v1/chat/completions` — rail A over HTTP. Sign the returned
  exact invoice (HTTP `402` carries it in `PAYMENT-REQUIRED`) and repeat
  the identical call with `PAYMENT-SIGNATURE`. Where rail C is enabled,
  the same `402` also carries a BOLT11 invoice in `WWW-Authenticate`
  (`L402 macaroon="…", invoice="…"`); pay it with any Lightning wallet
  and repeat the identical call with `Authorization: L402
  <token>:<preimage>` instead. Either way the answer is the same one.
- `POST /mcp` — native Streamable HTTP MCP, JSON responses, POST only.
  Tools: `list_models` (free), `quote` (free, non-payable estimate),
  `chat` (paid). Payment travels inside the tool call as
  `params._meta["x402/payment"]`, or over Lightning as
  `params._meta["l402/authorization"] = "<token>:<preimage>"`. Calling an
  unpaid `chat` returns both challenges when rail C is enabled.
  Registering the server pays nothing.
- `POST /v1/gateway/chat/completions` — rail B, fixed 0.010000 USDC.
- `POST /v1/orbs` — one paid orb on rail B, fixed 0.05 USDC (see
  [Paid orbs](#paid-orbs)). `GET /v1/orbs/{id}`, `GET /v1/orbs/{id}/result`
  and `DELETE /v1/orbs/{id}` are free with the per-orb token; `GET
  /v1/orbs/limits` is free.

An ordinary OpenAI or MCP client still needs something that can sign an
x402 payment; changing a `base_url` alone does not add payment handling.

## Paid orbs

An orb is one throwaway Hermes CLI sandbox (no network, no memory) that
runs one task and is deleted. Compute runs on the agent box behind
`orbd` ([orbs/README.md](orbs/README.md)); the router never runs an orb.
Code: [`orbs-gate.mjs`](orbs-gate.mjs), tests:
[`orbs-gate.test.mjs`](orbs-gate.test.mjs).

**Rail.** Orbs reuse rail B, the fixed-price Circle Gateway pattern of
`gateway-chat.mjs` (official `createGatewayMiddleware().require(price)`),
not rail A. Rail A (`postpriced.mjs`) does the work first and invoices the
metered amount afterwards, so an unsigned call already costs a generation;
for an orb that would mean starting a sandbox for nobody. Rail B answers an
unsigned call with the 402 from the middleware and nothing else, and its
`onAfterVerify` hook is exactly the place to do paid work after the
payment is verified and before it is settled. An orb's price is fixed
(the caps bound the cost), so there is nothing to meter.

```mermaid
sequenceDiagram
    participant A as Agent + Gateway wallet
    participant R as router.paymentrequired.com
    participant F as Circle Gateway facilitator
    participant D as orbd (agent box)
    A->>R: POST /v1/orbs {task, model, ttl_s}
    R-->>A: 402 PAYMENT-REQUIRED (no call to orbd)
    A->>A: sign the 0.05 USDC authorization
    A->>R: same POST + PAYMENT-SIGNATURE + Idempotency-Key
    R->>F: verify
    F-->>R: valid
    R->>D: POST /v1/orbs (owner bearer, max_calls 100)
    D-->>R: orb_id + per-orb token
    R->>F: settle (only if the orb exists)
    F-->>R: receipt
    R-->>A: 200 {orb_id, token, x402}
    A->>R: GET /v1/orbs/{id}/result (Bearer token)
    R->>D: same, with that token only
    D-->>A: output
```

Rules the code keeps:

- One payment, at most one orb. The authorization nonce and the private
  `Idempotency-Key` are claimed atomically in `orb_payments` before orbd is
  called. Same key + same body returns the same `orb_id` and token at zero
  charge; the payment signature alone (public calldata) never does.
- orbd refuses or is down: nothing is settled (`502 orb_create_failed`).
  Settlement definitively rejected: the orb is killed, no token is
  returned. Settlement unknown: the orb and receipt stay for
  reconciliation (`503`), never charged again automatically.
- Public body is only `{task, model, ttl_s}`; models, time and step cap
  come from `deployment-direct.json` (`orbs`: `priceUSDC` 0.05, `models`,
  `maxTtlS` 600, `maxCalls` 100, `maxQueued` 4). Before the create the router
  reads orbd `/healthz` with the owner bearer; `counts.queued >= maxQueued` (or
  no counts) answers 503 `orbs_busy` with `Retry-After: 120`, nothing settled.
  No client header is forwarded to orbd.
- Token routes forward only the caller's per-orb token, read only from
  `Authorization: Bearer` (no `?token=`); the owner bearer is never used
  there, and presenting it is a 404. orbd is bearer-only, no tier header.
- `/v1/internal/orbs*` (`POST`, `GET` list, `GET /{id}`, `GET
  /{id}/result`, `DELETE /{id}`) is the owner's free route: the
  `INTERNAL_BEARER` opens it, it is forwarded to orbd as admin (any model,
  files, 500 steps). Not advertised in OpenAPI or `llms.txt`.

Deploy env (router container, never in git): `ORBD_URL` (orbd's HTTPS
origin, today the agent box edge), `INTERNAL_BEARER` (the owner bearer;
must equal orbd's `ORB_ROUTER_KEY`, which orbd accepts as admin). Without
both, the routes are not mounted. orbd needs the `max_calls` change in
this PR deployed first.

## Naming and hostnames

- The repo used to be `llm-x402-router`. The product and the
  repository going forward is **`router-paymentrequired-com`**.
- The platform is MCP + x402 under `paymentrequired.com`, one subdomain
  per service. `router.` is this service (x402 + LLM router), and later
  services/MCPs get their own subdomains.
- `router.paymentrequired.com` is the only public hostname. One service,
  one machine.
- Operators: the name terminates TLS in Caddy and forwards to the one
  app on `127.0.0.1:8404`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## What is live and verified

- Live revision `5b9045d`, text-only landing, one running service.
- Circle seller score **100/100 runtimeVerified** —
  discovery 30/30, payment 40/40, agent 30/30.
- Three real paid direct-wallet turns, `public/proof.json`: MCP, HTTP,
  MCP; two models; 1,674 input + 335 output tokens; three invoices of
  0.002592, 0.002906 and 0.003181 USDC, together **0.008679 USDC**;
  three paid answers replayed at zero extra charge; buyer gas 0 ETH
  (the facilitator paid it). Tested payment revision
  `4116d99f49675e5fe8994a18c4215e959edf3deb`.
- One further paid turn, `public/text-only-proof.json`: 0.004377 USDC,
  634 input + 581 output tokens.
- Test suite: **179/179** (`npm test`), fixture-only — no wallet, no
  money, no real inference, no Lightning node. Verified on this branch's
  base, Node 22.22.3. 23 of those tests are the L402 rail's state machine.

## Honest limits

- Text-only, non-streaming subset: at most 16 messages, 16 KiB request,
  512 output tokens (128 on the Gateway rail). No tools, images,
  multiple choices, Responses API or other OpenAI options.
- An unsigned call still costs the provider one generation. That unpaid
  compute is bounded — two concurrent generations, eight outstanding
  unpaid invoices, ten-minute expiry — but it is not free and it is not
  claimed to be free.
- No automatic refunds and no atomic pay-and-deliver guarantee. An
  unknown settlement outcome is retained for manual reconciliation and is
  never charged again automatically.
- Rail B is verified as a seller product and by fixture tests; paid
  per-network runs are not all executed, and only transaction-backed runs
  are published as payment proof.
- Rail C (L402) is implemented and fixture-tested, but against a **stub
  issuer**: no Lightning node, no sats, no live payment proof, and its
  USDC→sats price is a labelled PoC constant until a real price feed is
  wired in. It is in rollout, not on sale.
- Paid orbs (`POST /v1/orbs`) are implemented and fixture-tested only:
  no paid orb has been bought, so there is no payment proof, and the route
  is off until `ORBD_URL` and `INTERNAL_BEARER` are set on the router. The
  sandbox runs on the agent box; the router only sells and proxies. A paid
  orb is not refunded when its model fails, times out or is killed; only
  "no orb could be created" or a rejected settlement charge nothing. The
  router calls orbd over HTTPS with the owner bearer, so whoever holds
  `INTERNAL_BEARER` can also use orbd's admin tier directly. The free
  trial on the agent box (`orbs/`) stays as before, with smaller caps.
- Legacy canaries are preserved but isolated: `llm-x402` (Base Sepolia
  Gateway, loopback 8402) and `llm-x402-mainnet` (payer-restricted
  Polygon Gateway, loopback 8403) still exist and are not part of this
  product; the retired Base `upto` code stays regression-tested but is
  not selected. Do not touch them.

## Run it

Node 22.22.3; pinned dependencies and a pinned Docker base digest.

```sh
npm ci --ignore-scripts
npm test
CONFIG_FILE=./deployment-direct.json node server.mjs
```

`deployment-direct.json` pins the payment policy: Base mainnet, PayAI
facilitator, `paymentMode: exact-after-answer`, 0.01 USDC ceiling, and
the priced model ids `subs/gpt-6-astra`, `subs/gpt-5.6-luna`. The process
refuses to start on any mismatch. It binds `127.0.0.1:8404` and expects
private, loopback-only inference upstream.

Configuration is by environment **names** only — values never live in
git: `CONFIG_FILE` (which deployment file), `UPSTREAM_KEY` (a private
server credential, not a customer API key), `DB_PATH` (SQLite journal),
`BUILD_SHA` (revision stamp), and for paid orbs `ORBD_URL` (orbd's HTTPS
origin) plus `INTERNAL_BEARER` (owner bearer). Provider credentials come from 1Password
at the runtime boundary.

Container build and the from-clean-checkout deployment recipe:
`Dockerfile` + `.dockerignore` here, with the operator recipe in the
deployment document produced by the deployment packet under `docs/`.

## Operator-only real-money check

```sh
node check-conversation.mjs            # discovery only, signs nothing
POC_RUN=<new-run-name> node check-conversation.mjs --pay
```

The first form is the routine check and moves no money. The `--pay` form
is an explicit, one-shot operator test: it refuses to run if a previous
run left an unreconciled intent, caps payments at 0.03 USDC total, checks
each Base receipt, and stops on any ambiguity. Never rerun a stopped paid
run before its rows and transactions are reconciled. Circle signs
remotely; no wallet private key is extracted or stored here.

## Docs map

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — machine, container,
  ports, data and the naming decision, with a plain diagram.
- [docs/PAYMENTS.md](docs/PAYMENTS.md) — the two-rail payment contract,
  recovery, failure semantics and provider economics.
- [orbs/README.md](orbs/README.md) — **orbs**: isolated, memoryless
  Hermes CLI sandboxes dispatched over HTTP (separate service on the
  agent box, free trial, not part of the router image).
- [docs/orbs-dispatcher-concept.md](docs/orbs-dispatcher-concept.md) — the
  original concept the orbs implementation grew from.
- [PRODUCT.md](PRODUCT.md) — the product contract and target state.
- [BILLING.md](BILLING.md) — rail A billing detail.
- [REVIEW.md](REVIEW.md) — security review disposition of the legacy
  canary base.
- `deployment.json`, `deployment-mainnet.json`,
  `deployment-direct.json` — pinned payment policies per deployment.

References: issue
[#11](https://github.com/nuri-com/router-paymentrequired-com/issues/11),
predecessor issue
[#5](https://github.com/nuri-com/router-paymentrequired-com/issues/5),
coordination board
[#53](https://github.com/nuri-com/emino-swarm-board/issues/53). Support:
<support@nuri.com>. This is a bounded technical proof of concept, not a
production availability guarantee.
