# Payments: the honest two-rail contract

One service, two ways to pay, one charge per answer. This is the payment
contract as the code enforces it (`postpriced.mjs`, `gateway-chat.mjs`,
`metering.mjs`, `mcp.mjs`) plus the live facts already verified for this
wave. Where a number is an authorization limit rather than a price, it
says so.

Naming: the repo is `nuri-com/llm-x402-router` today and the product
name is `402-llm-router-paymentrequired` (platform: MCP + x402 under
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
- Neither rail ever charges twice for the same answer, and neither rail
  needs a router account.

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

## One answer, one charge — the rules both rails share

- The paid answer, its exact amount and its receipt are stored before
  release, so a retry can return the same thing without a second
  settlement.
- A confirmed paid answer replays at zero cost; an unknown or pending
  settlement is never automatically re-settled.
- There is no automatic refund and no atomic pay-and-deliver guarantee:
  settlement can succeed while delivery fails. What you get instead is a
  retained answer plus the exact on-chain receipt, which makes manual
  reconciliation possible rather than blind re-payment.
- Both rails live in the same app and share the SQLite journal, so a
  buyer who discovers a model through the free catalog cannot be charged
  twice by mixing interfaces: only one settlement path exists.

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

Local fixture suite: 129/129 (`npm test`). Fixtures and live payments
are separate things and are never mixed in a claim.

## Not built yet

- No paid live streaming proof: the direct path buffers JSON and
  refuses `stream: true`. Legacy streaming has fixture coverage only.
- No tool calling, no Responses API, no image input, no full OpenAI
  option coverage.
- `upto` / Permit2 authorization-before-generation stays retired and
  regression-tested only.
- L402 / Lightning is a later milestone with its own invoices and
  payment proofs, not a third rail today.
- No router account, no prepaid balance and no custody are planned or
  implemented.

Related reading: [BILLING.md](../BILLING.md) (rail A detail),
[PRODUCT.md](../PRODUCT.md) (product contract),
[ARCHITECTURE.md](ARCHITECTURE.md) (machine and container map).
Support: <support@nuri.com>. Send the request or transfer ID, never
wallet keys or payment signatures.
