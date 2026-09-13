# Payments: the honest rail contract

One service, three ways to pay, one charge per answer. Rails A and B are
live. Rail C (L402 over Lightning) is wired end to end and fully covered by
the fixture suite, and it now has a real receive side
(`l402-issuer-spark.mjs`, a Spark mainnet wallet — see "Spark issuer" below),
but **no rail C payment has been taken yet**: no sats have moved, the rail is
not enabled on the live deployment, and the tests still run against the stub
issuer. This is the payment contract as the
code enforces it (`postpriced.mjs`, `l402.mjs`, `gateway-chat.mjs`,
`metering.mjs`, `mcp.mjs`) plus the live facts already verified for this
wave. Where a number is an authorization limit rather than a price, it
says so.

Naming: the repo is `nuri-com/router-paymentrequired-com` and the product
name is `router-paymentrequired-com` (platform: MCP + x402 under
`paymentrequired.com`, one subdomain per service). Machine and hostname
detail: [ARCHITECTURE.md](ARCHITECTURE.md).

## The short version

- **Rail A, direct wallet.** You keep USDC in your own wallet on Base.
  The answer is written first, its real tokens are counted, and your
  wallet signs exactly that amount. No signup, no deposit, no router
  key.
- **Rail B, Circle Gateway.** A flat **0.010000 USDC** per completed
  answer, multi-network, from a funded Circle Gateway balance. Fixed
  price, no token counting.
- **Rail C, L402 over Lightning (in rollout).** The same metered answer,
  paid in sats. The `402` carries a BOLT11 invoice next to the x402
  requirement, and the invoice's preimage is the payment proof — no node
  call, no account, no waiting.
- No rail ever charges twice for the same answer, and no rail needs a
  router account.

## Rail A — direct wallet, actual tokens

| Item | Value |
| --- | --- |
| Path | `POST /v1/chat/completions`, paid MCP `chat` on `/mcp` |
| Network | `eip155:8453` (Base mainnet) |
| Asset | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Scheme | x402 v2 `exact`, EIP-3009 (`assetTransferMethod: eip3009`) |
| Facilitator | `https://facilitator.payai.network` |
| Payee | `0xb36322bF12b2d0260d2700fdDf7328774f88722E` |
| Ceiling | 0.01 USDC per answer (authorization limit, not a price) |
| Tariff | `beta-1`: 1/M input tokens, 3/M output tokens, 0.002/request |
| Models | `subs/gpt-6-astra`, `subs/gpt-5.6-luna` |

The tariff is integer atomic USDC (6 decimals) and is all that decides
the amount (`metering.mjs`):

```text
atomic = 2000 + input_tokens * 1 + output_tokens * 3
```

`2000` atomic is the 0.002 USDC request fee. If the provider reports no
usage, a malformed count, or a bill above the ceiling, nothing is
settled and the answer is not released. A cached answer replay shows
`charged_usdc: 0` while the original amount stays visible.

Amounts paid are the *selling tariff*. They are not presented anywhere
as the provider's cost.

### What one paid answer looks like

1. `GET /v1/models` (free) publishes models, payment requirements,
   tariff and limits. The `quote` MCP tool is a non-payable estimate.
2. The caller sends the bounded text request unsigned. The service
   writes the answer against private loopback inference and meters the
   token usage the provider reported.
3. The service persists the answer and returns HTTP `402` with
   `PAYMENT-REQUIRED`: an exact x402 `exact` invoice for the metered
   amount, `maxTimeoutSeconds: 600`, `max_cost_usdc: 0.01`, and
   `resource.url` = the endpoint plus a private `?invoice=<48 hex>`
   token. The answer is withheld.
4. The wallet signs that exact amount. The facilitator verifies the
   authorization *before* any nonce is reserved. The payer identity is
   taken from the verified result (or its authenticated
   `authorization.from`); an unexpected payer fails closed.
5. In one SQLite transaction the invoice and the nonce are claimed
   atomically (expiry rechecked), the `settlement_unknown` marker is
   written before the external settlement call, and the receipt is
   stored before the answer is released.
6. The answer comes back with its receipt. The same nonce can never pay
   a second invoice, and two different signed nonces racing for the same
   answer cannot both settle.

### Recovery and idempotency

- Pass a private random UUIDv4 as `Idempotency-Key` (HTTP) or
  `request_id` (MCP). HTTP accepts 8–128 characters of `A-Z a-z 0-9 . _
  -`.
- A repeated same-body request with that private key returns the stored
  answer and receipt with `X-Charged-USDC: 0` and
  `X-Idempotent-Replay: true`.
- While an invoice is still unpaid, the private key also returns the
  same invoice again — so the key, not the public signature, is the
  recovery capability. The invoice token expires after ten minutes; the
  model catalog advertises 24-hour response recovery.
- Different bodies cannot reuse an invoice. The invoice URL and the
  idempotency key are private capabilities, not an account and not a
  permanent API key. Never publish them: on-chain signatures are public
  calldata and cannot locate an answer on their own.

### Failure semantics (rail A)

- `400` — invalid request, unpriced model, or a malformed idempotency
  key. Nothing was charged.
- `402 invalid_invoice` — unknown, malformed or already-expired invoice,
  or a paid resource that is not this endpoint/MCP path.
- `402 invalid_payment` / `unexpected_verified_payer` — the signed
  authorization does not match the invoice amount, payee, asset, domain
  or verified payer. No settlement submitted.
- `402 <reason>` — a definite settlement rejection; the answer and the
  rejection details are retained. This consumes no payment.
- `409` — the invoice already produced an answer, the invoice expired,
  the nonce is bound to another invoice, or a payment is already pending
  for that nonce. Nothing new was charged.
- `429` — too many unpaid quotes outstanding (8) or generation capacity
  reached (2 concurrent). Nothing was charged.
- `502` — private upstream failed, the answer was incomplete, usage was
  malformed, the bill exceeded the ceiling, or the settlement receipt did
  not match expectations. No answer released.
- `503` — verification unavailable, or the settlement outcome is unknown
  (`settlement_unknown`). The answer is retained for reconciliation and
  is never re-settled automatically.

Headline success headers: `PAYMENT-RESPONSE` (base64 JSON receipt),
`X-Request-ID`, `X-Charged-USDC`, `X-Idempotent-Replay`, `X-Invoice`,
`X-Usage-Input-Tokens`, `X-Usage-Output-Tokens`.

### What the buyer needs

A Base mainnet USDC balance, an x402 v2 `exact` / EIP-3009 capable
client or MCP wallet bridge, and a budget. No token allowance and no
Gateway deposit are involved — an earlier 0.05 USDC Permit2 allowance
was prepared for the abandoned `upto` experiment, was verified unused,
and has expired. No facilitator top-up, Gateway deposit or subscription
upgrade was ever needed for this rail.

## Rail B — Circle Gateway, fixed price

| Item | Value |
| --- | --- |
| Path | `POST /v1/gateway/chat/completions` |
| Price | 0.010000 USDC fixed per completed answer |
| Atomic | `10000` |
| Facilitator | `https://gateway-api.circle.com` |
| Middleware | official `@circle-fin/x402-batching` |
| Models | `subs/gpt-6-astra`, `subs/gpt-5.6-luna` |
| Networks | whatever Circle publishes for Gateway-batched USDC |

The service deliberately ships **no** hand-copied network list: the
middleware is created without a `networks` option, so every network
Circle currently publishes is accepted and the challenge lists the real,
current set. The official client resolves Circle's signing domain and
validity window; this is not plain EIP-3009 USDC signing.

Flow: the request is validated, the answer is prepared *after* the
facilitator verified the authorization but *before* any settlement side
effect, and a failed or empty answer aborts settlement — nobody pays for
nothing. A fixed 0.010000 USDC is then settled once per completed
answer.

Limits: 1–16 text messages, 16384-byte request, requested `max_tokens`
1–128 (default 64), `stream` must be false, stored answers up to 1 MiB
for 24 hours, two concurrent upstream calls with an eight-deep queue and
no paid fallback provider.

Recovery: one private random UUIDv4 `Idempotency-Key` per logical
request, echoed back as `X-Idempotency-Key`, with
`X-Charged-USDC: 0` and `X-Idempotent-Replay: true` on a recovery.

Errors (exact values): `invalid_request` 400, `idempotency_key_reused`
400, `Missing accepted requirements in payment` 400,
`Network <network> not accepted` 400, `invalid_payment` 402,
`Payment verification failed` 402, `Payment settlement failed` 402,
`authorization_already_used` 409, `request_in_flight` 409,
`recovery_requires_private_key` 409, `upstream_failed` 502,
`settlement_unknown` 503, `payment_processing_unavailable` 503.

Receipt caveat: `PAYMENT-RESPONSE` carries an opaque Circle transfer ID
which is not necessarily a blockchain transaction hash. Check it at
`https://gateway-api.circle.com/v1/x402/transfers/<transfer-id>`;
accepted, batched and completed are different states.

Honest scope note: the seller endpoint is declared and verified at
seller level, and the rail has fixture coverage, but paid per-network
runs have not all been executed. Only transaction-backed runs are
published as proof.

## Rail C — L402 (Lightning), in rollout

| Item | Value |
| --- | --- |
| Path | `POST /v1/chat/completions`, and the paid MCP `chat` tool |
| Network | Lightning — whatever the configured issuer serves |
| Unit | sats |
| Challenge | `WWW-Authenticate: L402 macaroon="<48 hex>", invoice="<bolt11>"` |
| Paid | `Authorization: L402 <48 hex macaroon>:<64 hex preimage>` |
| MCP paid field | `params._meta["l402/authorization"]` = `"<macaroon>:<preimage>"` |
| Price source | an injected `priceProvider`, never a baked-in rate |
| Status | implemented and fixture-tested; real Spark receive side exists, **no rail C payment taken, no sats moved, not enabled live** |

### What one paid answer looks like

1. The caller sends the bounded text request with no payment at all. The
   answer is written against private loopback inference and the token usage
   the provider reported is metered — the same generation, the same tariff
   and the same withheld answer as rail A.
2. The metered atomic-USDC amount is converted to sats (below) and a BOLT11
   invoice is requested from the injected issuer for exactly that amount.
3. The single `402` carries **both** challenges: the x402 `PAYMENT-REQUIRED`
   header and `WWW-Authenticate: L402 ...`, with the same invoice repeated in
   the body as `l402: { macaroon, invoice, payment_hash, amount_sats, ... }`.
   Pick either rail; the answer stays withheld either way.
4. The payer pays the invoice with any Lightning wallet and learns the
   preimage. They repeat the identical request with
   `Authorization: L402 <macaroon>:<preimage>`.
5. The service checks `sha256(preimage)` against the `payment_hash` of the
   invoice it issued and that the macaroon selects an open quote in the
   journal. **Possession of the preimage is the payment proof**: no node RPC,
   no polling, no invoice-status lookup in the hot path.
6. The answer is released with its L402 receipt. Presenting the same proof
   again returns the same answer with `X-Charged-Sats: 0`.

### Sats conversion, honestly

The metered amount is USDC, and it stays atomic USDC in the journal. Only the
conversion to sats is rail C's own step:

```text
sats = ceil( atomic_usdc * 1e8 / round(usd_per_btc * 1e6) )
```

It is integer arithmetic and always rounds **up**, so rounding can never put
the invoice below the metered value. The price comes from a `priceProvider`
injected as a plain async function, so a cached HTTP oracle or a signed price
feed has the same shape to the rail as the PoC constant. The ticker of record
is stored on every row and every receipt as `usd_per_btc` + `price_source`,
so a mispriced invoice stays identifiable afterwards.

The PoC ships one hard-coded constant (100,000 USD/BTC, source
`static-poc-constant-not-a-market-price`) so the whole state machine can be
tested offline with zero network calls. It is **not a market price**, and it
must be replaced before any real deployment: `server.mjs` refuses to enable
rail C unless the issuer module also exports a real `priceProvider`, so the
constant cannot reach a deployment by accident.

`minSats` (default 1) is the smallest invoice a deployment will issue — raise
it to match a corridor minimum, and say so, because the metered amount can
then sit below the invoice amount. No overpay-credit scheme is implemented:
overpayment is simply not modelled.

### State machine

The same four states as rail A, in two new tables (`l402_invoices`,
`l402_preimages`) in the same SQLite journal. No x402 row is rewritten except
through the one cross-rail rule below.

| State | Where | Meaning | What the next attempt does |
| --- | --- | --- | --- |
| `quoted` | `l402_invoices` | answer withheld, invoice issued, payable | releases the answer |
| `settlement_unknown` | `l402_invoices` | quote claimed; completion not yet written | `503`, never auto-resettled |
| `settling` | `l402_preimages` | a preimage is claimed, completion not written | `409`, never a second charge |
| `completed` | both | answer released, receipt stored | replay, `X-Charged-Sats: 0` |

Rail A writes its "a settlement may have happened" marker into the invoice row
itself, and rail C does the same: a claimed Lightning quote becomes
`settlement_unknown` until the receipt is stored, so a crash mid-release can
never be mistaken for an unpaid invoice.

The preimage row is the single-use claim: quote and preimage are claimed in
one `BEGIN IMMEDIATE` transaction with the expiry rechecked, and the
`settlement_unknown` marker is written before anything that could outlive the
process. Identical preimages racing each other therefore settle once, and a
rejected proof consumes nothing.

Rail C failures: `400` when the rail is not enabled on the deployment,
`402 invalid_l402` (unknown macaroon, malformed header, oversized proof),
`402 invalid_preimage`, `402 invoice_not_settled`, `409` for expired / already
delivered / already pending, `429` for the caps, `503` for an unknown outcome.
A `402` that is not the plain challenge carries no new payment requirement, so
repeating it cannot settle anything.

### Issuer interface — the swap-in point

Rail C owns no keys, no node connection and no money. Everything
Lightning-specific sits behind one injected object:

```js
const issuer = {
  settleMode: 'hold' | 'direct',
  async createInvoice({ amountSats, memo }) {
    return { bolt11, paymentHash, expiresAt };
  },
  async checkInvoice?(paymentHash) {                 // optional; off in the PoC
    return { settled: true } | { settled: false, errorReason };
  },
};
```

- `bolt11` must be a well-formed invoice string for `amountSats`,
  `paymentHash` is 64 hex characters, `expiresAt` is epoch milliseconds.
- `settleMode` is carried verbatim into every invoice and receipt. `hold`
  means the receive side holds the value until it is claimed; `direct` means
  it settles on payment.
- `checkInvoice` is optional and **unused by the PoC**: with it absent,
  release is pure preimage verification with zero issuer calls in the hot
  path. An issuer that genuinely needs server-side confirmation can expose it
  and the rail will confirm **before claiming anything** — a throw there is a
  retryable `503` (the quote stays `quoted`, no preimage is reserved), a
  definite "not settled" is a `402 invoice_not_settled` and the quote stays
  payable for a later retry.
- The rail trusts the issuer's returned `paymentHash`. The precise contract is
  `sha256(bytes-from-hex(preimage)) === paymentHash`; a stricter issuer should
  re-derive that hash from its own BOLT11 rather than trust the caller.
- Both `createInvoice` and `priceProvider` are bounded by `issuerTimeoutMs`
  (default 15 s). A timeout is treated exactly like an unavailable issuer, so a
  hung node can never hold one of the two generation slots open.

`l402-issuer-stub.mjs` implements exactly this interface for the tests: fake
BOLT11 strings, deterministic preimages and a genuinely matching `sha256`
payment hash, so the tests exercise real hashing rather than a shortcut. The
real receive side (our Arkade wallet) drops in behind the same object with no
change to `l402.mjs`.

A deployment enables rail C by naming an issuer module in its config
(`l402IssuerModule`) that exports `createIssuer()` and a real
`priceProvider()`. With no module configured the service serves exactly the
x402 response it served before, and `/healthz` reports `rails: ["x402"]`.

### Spark issuer — the real receive side

`l402-issuer-spark.mjs` is the first real implementation of that interface: a
Spark (buildonspark) mainnet receive wallet. Nothing is held and no node is run
by us — Spark settles the inbound payment as it arrives, so `settleMode` is
`direct` and the rail still releases on the preimage proof alone.

| Item | Value |
| --- | --- |
| Module | `l402-issuer-spark.mjs` |
| Wallet seed | env `SPARK_WALLET_MNEMONIC` (required, never logged, never in a file) |
| Network | `MAINNET` (Spark SDK `options.network`) |
| Settlement | `direct` |
| Invoice lifetime | 600 s by default (`SPARK_INVOICE_TTL_SECONDS`), matching the rail's 10-minute quote TTL |
| Price source | Coinbase spot `https://api.coinbase.com/v2/prices/BTC-USD/spot`, 5 s timeout, 60 s cache |
| Stale rate | served from the last known good sample with `source = "coinbase-spot (stale, last known good)"` |
| SDK | `@buildonspark/spark-sdk`, pinned exact |

Two rules this module holds to, because the rail's whole payment check rests on
them:

1. **The mnemonic is never logged.** It is read from the environment, passed
   straight to the SDK and returned nowhere. A missing or blank
   `SPARK_WALLET_MNEMONIC` is a hard startup failure — the issuer refuses to
   start rather than serve an invoice it cannot back.
2. **The `paymentHash` is read out of the BOLT11 itself.** `decodeBolt11()`
   verifies the invoice's own bech32 checksum and reads the `p` tag; the hash the
   SDK reports in `invoice.paymentHash` is only used as a cross-check, and a
   mismatch (or an invoice whose amount differs from the requested `amountSats`)
   is refused outright. A hash we could not derive from the invoice bytes would
   turn `sha256(preimage) === payment_hash` into a no-op.

The verified SDK mapping, read from the pinned package:

- `wallet.createLightningInvoice({ amountSats, memo, expirySeconds })` →
  `Promise<LightningReceiveRequest>` — declared at
  `node_modules/@buildonspark/spark-sdk/dist/wallet-config-C8SQnz7U.d.ts:3243`
  (the service-level twin is at `:2265`).
- `LightningReceiveRequest.invoice.encodedInvoice` is the BOLT11 string, and
  `invoice.paymentHash` / `invoice.expiresAt` ride alongside it — the `Invoice`
  interface is at `.../wallet-config-C8SQnz7U.d.ts:969`; the JSON mapping
  (`invoice_encoded_invoice`, `invoice_payment_hash`) is in
  `dist/sdk-types-BVKOR-1b.js:549`.
- `SparkWallet.initialize({ mnemonicOrSeed, options: { network } })` returns
  `{ wallet, mnemonic }` (`.../wallet-config-C8SQnz7U.d.ts:2630`).
- A receive-status query **does** exist: `wallet.getLightningReceiveRequest(id)`
  → `Promise<LightningReceiveRequest | null>`
  (`.../wallet-config-C8SQnz7U.d.ts:3709`, returning `status` from the
  `LightningReceiveRequestStatus` enum at `:980`). Note that it is keyed by the
  opaque SSP request id, **not** by the payment hash.

`checkInvoice` is therefore **off by default**. It is implemented, but exposed
only when `SPARK_CHECK_INVOICE=1`: with no durable store the issuer can only map
a payment hash to a request id inside one process, so a server-side gate would
add a call to every paid retry and produce a false "not settled" the moment the
SSP status lags or the process restarts — while the preimage proof already
establishes payment for a direct-settle issuer. When it is enabled, a settled
status confirms (`settled: true`), a pending status is a definite
`settled: false`, and anything the issuer cannot confirm throws, which the rail
turns into a retryable `503` that claims nothing.

Measured on mainnet while developing this module (invoice creation only — **no
invoice was paid and no sats moved**): cold start of `SparkWallet.initialize`
≈ 3.5 s; one `createLightningInvoice` ≈ 1.5 s; smallest invoice accepted 1 sat
(1, 2, 5, 10 and 100 sats all issued). Because the wallet claims inbound payments
through its own background stream, the process must stay alive after issuing an
invoice — it is a long-lived wallet, not a one-shot signer.

`npm test` covers this module with `l402-issuer-spark.test.mjs` (24 tests, no
network): the decoder against a real mainnet invoice fixture, the env/fail-closed
contract, the full interface, the optional status query, and a real end-to-end
run of `l402.mjs` — challenge → preimage → answer → free replay — using genuine
bech32 invoices and genuine `sha256` hashing. The suite is **208 tests, all
passing**.

### MPP interop (draft-httpauth-payment-00)

The same 402 also carries an MPP `Payment` challenge next to the L402 one
(one `WWW-Authenticate` header, `L402 …, Payment id=…`): `id` is the macaroon,
`realm` the public host, `method="lightning"`, `intent="charge"`, and the
BOLT11 lives base64url'd inside `request.methodDetails.invoice`. An MPP client
(e.g. claw-cash `cash pay`) pays the invoice and retries with
`Authorization: Payment <base64url(JCS({challenge, payload:{preimage}}))>`.
The rail binds the echoed challenge (`id` = macaroon, echoed invoice = the
row's BOLT11) and reuses the same `sha256(preimage) === payment_hash` check —
no second crypto, no second journal. Verified against the claw-cash client's
own parsing grammar (split on the `Payment` boundary, auth-param regex, JCS
credential echo); `Authorization: Payment …` reaches the rail through the same
header-presence negotiation as `L402`.

## One answer, one charge — the rules the rails share

- The paid answer, its exact amount and its receipt are stored before
  release, so a retry can return the same thing without a second
  settlement.
- A confirmed paid answer replays at zero cost; an unknown or pending
  settlement is never automatically re-settled.
- There is no automatic refund and no atomic pay-and-deliver guarantee:
  settlement can succeed while delivery fails. What you get instead is a
  retained answer plus the exact on-chain receipt, which makes manual
  reconciliation possible rather than blind re-payment.
- Rail A and rail C share the journal and the withheld answer of one unpaid
  call, so a buyer who cannot decide which rail to use still cannot buy the
  same answer twice: whichever rail settles first retires the other rail's
  invoice for that answer, and the second rail answers `409` instead of
  charging. Rail B is a separate endpoint with its own middleware and its own
  settlement path.
- Both rails in the shared journal live in the same app, so a buyer who
  discovers a model through the free catalog sees the identical answer and the
  identical amount on either rail.

## Provider economics: cost private, tariff public

- The public tariff is an explicitly chosen **selling** tariff. It is
  never described as supplier-cost pass-through, and the published
  proof says so in its own scope text.
- Subscription-backed models (`subs/...`) have no fixed marginal token
  purchase price, so a selling tariff has to be chosen deliberately —
  that is the tariff you see.
- What we pay a provider is private, server-side information. Provider
  credentials come from 1Password at the runtime boundary; no key value
  is in git, in the image, or in this document. Only environment
  *names* appear (`CONFIG_FILE`, `UPSTREAM_KEY`, `DB_PATH`, `BUILD_SHA`).

### DevPass provider status: in progress, not sold

`LLMGateway.io DevPass` (provider row name `llmgateway-devpass`,
base_url `https://api.llmgateway.io/v1`, options `{"provider":"openai"}`)
is groundwork, not a live tariff. Verified so far:

- The DevPass key held in 1Password works: 128 models visible, one real
  completion returned (`gpt-4o-mini`, provider-reported cost about
  `4.5e-06` USD).
- Catalogue rows exist for `gpt-4o-mini`, `gpt-4.1-mini`,
  `gpt-4.1-nano` and `kimi-k3`, intended for explicit selection as
  `llmgateway-devpass/<model>`.
- Routing through the gateway is **not working yet**: it fails at
  `readProviderKey` with "Provider key ciphertext is missing", because
  the stored row holds the raw key in `token_masked` instead of the
  encrypted `token_ciphertext` format (`llmgw:v2:...`) the runtime
  expects. Fixing that row is tracked separately.

Consequence, stated plainly: no model sold today is DevPass-backed. The
two priced models are subscription-backed. DevPass must not be
advertised as available until a real completion routes through the
gateway and its tariff is published.

When it lands, LLMGateway.io upstreams report per-completion
`usage.cost_details` (prompt/completions/total cost). That cost detail
stays private/server-side; the public side remains the chosen selling
tariff.

## Unpaid compute: bounded, and said out loud

An unsigned request still costs one real generation. That is bounded,
not free:

- Rail A: at most 2 concurrent generations, at most 8 outstanding unpaid
  invoices (in-flight reservations included), unpaid invoices expire
  after 10 minutes.
- Rail C: exactly the same generation and the same caps, because it is the
  same response — one unpaid call produces one answer and one invoice per
  rail, so 8 outstanding invoices means at most 8 withheld answers.
- Rail B: at most 2 concurrent upstream calls with an 8-deep queue, and
  no alternative paid fallback provider.
- Rail B does no model work at all before the payment is verified.

These limits reduce unpaid-compute abuse; they do not eliminate it, and
no commercial availability or unrestricted-scale claim is made.

## Verified paid evidence

From `public/proof.json` (direct rail, actual on-chain turns):

- Turn 1 — MCP, `subs/gpt-6-astra`, 394 in + 66 out,
  `0.002592` USDC, tx `0x80028dbefc384b090de0d413441659015f72d7e4f3763b86b65808d544b16845`,
  block `51229854`, replay cost `0`.
- Turn 2 — HTTP, `subs/gpt-6-astra`, 555 in + 117 out,
  `0.002906` USDC, tx `0x97d7f2fae8f5236ddf09d4b37afb922baabee27d3ef05f42220f9915d819f765`,
  block `51229859`, replay cost `0`.
- Turn 3 — MCP, `subs/gpt-5.6-luna`, 725 in + 152 out,
  `0.003181` USDC, tx `0x8302fc767b3c666fa152d8999bc8a52ac66f9c1c8ec94bcdbbf5dc92c1f630b3`,
  block `51229863`, replay cost `0`.
- Totals: 1,674 input + 335 output tokens, `0.008679` USDC, three
  confirmed Base transactions, no extra charge on any replay. Buyer gas
  `0` ETH; the facilitator paid (about `0.00000228437653168` ETH in
  fees). Tested payment revision
  `4116d99f49675e5fe8994a18c4215e959edf3deb`.

One further paid turn in `public/text-only-proof.json`:
`subs/gpt-6-astra`, 634 in + 581 out, `0.004377` USDC, tx
`0xdd4d9898e25ac6cb739d46b6033a76ae42faccf2db39674f7596580724858384`.

Local fixture suite: 156 → **179/179** (`npm test`), of which 23 are the rail
C state-machine tests. Fixtures and live payments are separate things and are
never mixed in a claim. No rail C payment is published as proof: none has
happened.

## Not built yet

- No paid live streaming proof: the direct path buffers JSON and
  refuses `stream: true`. Legacy streaming has fixture coverage only.
- No tool calling, no Responses API, no image input, no full OpenAI
  option coverage.
- `upto` / Permit2 authorization-before-generation stays retired and
  regression-tested only.
- Rail C / L402 has **no live payment proof**: the receive side is now a real
  Spark mainnet wallet module (`l402-issuer-spark.mjs`) and the full loop is
  covered offline, but no invoice has been paid, no sats have moved, and rail C
  is not enabled on the live deployment (it is a third rail in rollout, not a
  third rail being sold).
- No router account, no prepaid balance and no custody are planned or
  implemented.

Related reading: [BILLING.md](../BILLING.md) (rail A detail),
[PRODUCT.md](../PRODUCT.md) (product contract),
[ARCHITECTURE.md](ARCHITECTURE.md) (machine and container map).
Support: <support@nuri.com>. Send the request or transfer ID, never
wallet keys or payment signatures.
