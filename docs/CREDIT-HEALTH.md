# Credit-probe health catalog, internal bearer endpoint, per-model tariffs

Local-only feature work in `feat/x402-postpriced` (worktree `~/Developer/.worktrees/llm-x402-postpriced`).
No deploy. Payment settlement is never mocked; the x402 journal is untouched by the new surface.

## What was added

### 1. Credit-probe health catalog — `credit-health.mjs`

Classifies the structured quota signals the loopback upstream (CLIProxyAPI,
`127.0.0.1:8317`) actually emits, and exposes them as a per-model health catalog:

| upstream signal | health status | severity |
| --- | --- | --- |
| `429 {error:{type:"usage_limit_reached", plan_type, resets_at, resets_in_seconds}}` | `quota_subscription` | warn |
| `429 {error:{code:"model_cooldown", last_upstream_error}}` | `quota_cooldown` | warn |
| other `429` | `quota_unknown` | warn |
| `402` | `payment_required` | down |
| `403` | `forbidden` | down |
| `2xx` with no error | `healthy` | ok |
| anything else | `upstream_error` / `unreachable` | down |

- **Probe costs nothing**: one loopback call, `max_tokens: 1`, the router's own
  upstream key, no payer. It is asserted in tests that the probe body carries
  `max_tokens: 1`.
- The probe is **never** on the payment path: no `PAYMENT-REQUIRED` header, no
  journal row, no settlement. Tests assert the payment tables stay empty
  (`postpriced_invoices` / `postpriced_nonces` counts 0) after probing.
- Catalog entries carry `expires_at` / `stale_after` and live `stale`/`expired`
  flags; probes are deduped inside `minProbeIntervalMs` and concurrency-capped.
  A probe failure is recorded (`unreachable`), never thrown.

### 2. Internal bearer endpoint — `GET /internal/health/credits`

- Registered **only** when `INTERNAL_BEARER` is configured (`createPostpricedCore`,
  `createApp`, and the `server.mjs` entrypoint all pass it through). Without it the
  route does not exist at all (404).
- `Authorization: Bearer <token>`, constant-time comparison, token pattern
  `^[A-Za-z0-9._-]{16,256}$`.
- `?probe=1` triggers a loopback probe, `?probe=1&force=1` ignores the TTL cache,
  `?model=<id>` scopes it to one priced model (unknown model → 404).
- A valid internal bearer grants access to **health metadata only**, never to an
  answer and never to a settlement.

### 3. Per-model tariff map — `tariff.mjs`

- `MODEL_TARIFFS` overrides input/output per-million and request fee per model id;
  an unmapped model falls back to the shared base tariff (`metering.mjs`), so no
  price can change by accident.
- Rates are held as **atomic USDC per million tokens** (not per token), so a
  sub-dollar rate like `0.5` stays exact; division by `1_000_000` happens only with
  the reported token counts and truncates, never rounds a price up.
- The signed authorization ceiling (`MAX_AUTHORIZED_ATOMIC`, 0.01 USDC) is identical
  for every model; only the per-request billing rates differ.
- `postpriced.mjs` now bills with `billUsageForModel(model, usage)` and publishes
  per-model `pricing`, `priceUSDC` and a new top-level catalog `tariffs` array.

Sample bills for 10 input + 20 output tokens:

| model | atomic | USDC |
| --- | --- | --- |
| `subs/gpt-6-astra` | 2070 | 0.00207 (base tariff, unchanged) |
| `subs/gpt-5.6-luna` | 3140 | 0.00314 |
| `subs/gpt-6.5-think` | 6280 | 0.00628 |
| `subs/gpt-5.5-flash` | 1035 | 0.001035 |

## Tests — `node --test`, all green

| suite | tests |
| --- | --- |
| `credit-health.test.mjs` (new) | 29 |
| `postpriced.test.mjs` | 24 |
| `mcp.test.mjs` | 14 |
| `test.mjs` | 56 |
| `circle-signer.test.mjs` | 3 |

`npm test` now runs all five suites (126 tests). Two `postpriced` expectations were
updated because the per-model tariff changes what a model costs: luna now bills
`0.00314` instead of `0.00207`, and the three-turn budget test totals `0.00728`
(astra + luna + astra). The deployment-wide base tariff (`pricing`, version
`beta-1`) is still published unchanged; per-model pricing is versioned `beta-2`.

Every test uses a loopback mock upstream on `127.0.0.1` with controlled error types
and a stub facilitator that only records verify/settle calls. No real payment, no
real upstream money, no settlement, no deploy.
