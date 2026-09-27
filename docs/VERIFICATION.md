# Router verification and release boundary

## Expert/status feature candidate

The expert/status feature is integrated with live runtime `86860d0af4a3e9c0d028ed904421070475b93374`, preserving the newer owner-only Abliterated integration. Deployment is approved. The combined suite passes **194 tests**, plus the read-only preview regression test. The earlier evidence below is retained as historical evidence.

The compact table reads only actual provider observations. The local layout preview now relays production metadata and fails closed when it cannot fetch that data; it never fabricates status or reset times and refuses inference POSTs.

At the operator's request, bounded direct tests of `kimi-k3`, `kimi-k3-fast`, and `llmgateway-devpass/kimi-k3` against the configured upstream each returned HTTP 400, `model_not_found`, with `unknown provider for model`. This proves the current route lacks those mappings, not that the operator's Kimi subscription has exhausted credit.

- `npm test`: **187 passing tests**, all local fixtures. This includes real stdio clients against the actual native expert and payment core in token and x402 modes, using unfunded signers and fixture settlement only.
- `/mcp/expert` exposes exactly `ask_expert`, with only `question` required. `/mcp` retains its existing tools and adds the expert. Scoped token access never falls back to paid access; signed retries and recovery keep their invoiced model even when availability changes.
- `expert_requests` is an additive table. Existing payment tables and request hashes are unchanged. Expert selection uses at most two configured models, with one fallback only before a payable invoice exists. Token-answer recovery survives restart; interrupted token work is not silently repeated.
- The stdio bridge requires either an access token or a dedicated wallet with explicit per-call and lifetime caps. It persists identity and reservations before payment, performs unsigned-only recovery, validates receipt bindings, and returns answer text only. Tests cover real stdio transports, crash locks, concurrent callers, malformed receipts, budget limits, and private journal permissions.
- The table includes configured paid and token-only models. Read-only refresh runs every 30 seconds while visible, preserves selection, and marks failed refreshes unconfirmed. Reset times are reported or derived from the observation's relative reset; unknown values stay unknown, and a past reset never implies availability.
- Read-only production discovery found no Kimi ID in the deployed router configuration or its current upstream catalog. The different GitHub-main deployment lists `llmgateway-devpass/kimi-*` models. No Kimi alias, upstream mapping, or reset date was invented or added to this candidate.
- Independent review found no actionable new correctness/security issue; it exercised 12 tests plus an in-memory core fixture. Full disk/stdio suites were exercised by the implementation check, not independently by that reviewer. New layout changes have not received a separate manual browser/screen-reader certification.

Release requires a fresh backup and identity check, preservation of payment state and secret injection, and post-deployment verification. Do not interrupt an active owner GPU request during cutover. Prefer a separate `EXPERT_BEARER` over distributing the broader internal bearer. No real inference or payment was used to verify this feature.

## Candidate identity

This work uses the existing live-runtime branch at `5e137a66d52ee9357bb8d9b08014bbb060c1102e`, not GitHub main `458d8d617907a9ca2a08db2eb742dc802f0940cc`.

- Candidate workspace: `router-paymentrequired-live-fix`, branch `fix/live-router-solarized`.
- Observed host: `ubuntu-4gb-nbg1-1`, `46.225.27.102`.
- Observed container/image: `llm-x402-direct`, `llm-x402-direct:opus55-37`.
- Observed public health: version `0.3.0`, revision `opus55-37`, Base mainnet, `exact-after-answer`.
- The running `postpriced.mjs`, `mcp.mjs`, `metering.mjs`, `tariff.mjs`, credit-health and stream-health modules match the starting local runtime branch. One live-only server correction raised the actual model limit from 40 to 64; the candidate preserves it with a startup-config test.

GitHub main has a different model namespace, a 0.01-USDC ceiling, and Gateway/Lightning code. The live runtime uses bare model IDs, a 1-USDC ceiling, loopback upstream port 8317, internal streaming, and health-filtered discovery. Replacing it with main would be a functional regression.

## Public live checks

The following checks used official `@modelcontextprotocol/inspector@2.8.0`, Streamable HTTP, `--stored-auth-only`, and JSON output. All exited 0:

1. `initialize`: protocol `2025-11-25`, tools capability advertised.
2. `tools/list --strict`: `list_models`, `quote`, `chat`; no schema errors or warnings.
3. `tools/call --tool-name list_models`: 34 models in the observed response.
4. `tools/call --tool-name quote --tool-args-json '{"model":"codex-auto-review"}'`: non-payable Base USDC estimate, per-model tariff, 1-USDC ceiling.

`codex-auto-review` is already configured and advertised. A separate authenticated **cached** health read reported it healthy; no `probe=1` was sent. This does not establish native Responses API support or a particular underlying provider model version.

The live root page and model catalog were fetched read-only. The ClickPesa root page was used only as a Solarized Light design reference. No live inference, funded signer, payment, database mutation, restart, or deployment was performed.

## Local regression proof

Baseline: 146 existing tests passed before edits.

Five new payment regression tests failed against the original runtime and passed after the fixes:

- Concurrent same-key preparation generates one answer, not two plus a UNIQUE-constraint HTTP 500.
- Two different verified nonces cannot both settle one invoice.
- Expiry is rechecked after awaited verification, before any settlement.
- Outstanding quote capacity includes in-flight generations.
- Payable challenges publish the selected model's tariff, matching actual billing.

The configured 41-model list now passes the model-count validator and retains `codex-auto-review`. Existing paid recovery body hashing, per-model billing, health behavior, upstream shaping, and private SSE tests remain in the suite.

An independent review also found a receipt-persistence gap: invoice and nonce completion were separate writes. Both are now committed in one transaction. A trigger-induced write failure reproduces the old partial state and verifies the repaired 503/reconciliation behavior without a second settlement.

`npm test`: **161 passing tests** at verification, including deployment and website coverage.

`npm run test:inspector`: official Inspector against a loopback application, loopback inference fixture, unfunded ephemeral signer, and fixture facilitator. Covers initialization, strict schemas, model discovery, Codex quote, unpaid invoice, paid fixture response, unsigned free recovery, and rejected model. Exactly one fixture inference, verification, and settlement. No money moves.

## Website verification

- Solarized Light palette based on ClickPesa, with darker text variants where needed for WCAG AA contrast.
- Model-specific prices; no hardcoded available-model count; explicit Codex discovery and client setup.
- No external fonts, trackers, UI framework, or runtime dependency added.
- The page performs only two initial reads: `/v1/model-tests` (all configured paid models, including unavailable ones) and `/healthz`. Initial loading never starts inference or payment.
- The explicit Test button sends a fixed 64-token mini-request, bounded by a durable rolling limit of 20 new public tests per hour across all visitors, two concurrent tests, a 20-second timeout, and a 60-second result cache. No customer is charged. Provider credits are consumed. Existing operator/background probes are separate from this public allowance.
- Empty reasoning-only responses are not reported as successful text answers. Public results omit provider errors, account details, and credentials. Tests cover fixed prompts, invalid input, cross-origin rejection, concurrent deduplication, quota classification, cache reuse, handler recreation, and budget expiry.
- Tests cover live/empty/error/retry states, model filtering, exact ID preservation, shell-safe examples, clipboard failures, contrast, and static fallback navigation.
- Owned headless Chrome rendered the local preview at **320, 390, and 1440 CSS pixels**. The model catalog loaded and selected Codex. Document width equaled viewport width at each size; no horizontal overflow was observed.
- Desktop and mobile screenshots were inspected. Browser testing used local fixture data, not live availability claims. Manual end-to-end keyboard and screen-reader certification is not claimed.

Reproduce the local preview with `node scripts/preview.mjs`; it binds only `127.0.0.1:8405`. Its Test button returns a labeled local fixture, never a provider call or payment.

## Separate GitHub-main repairs

A different workspace, `router-paymentrequired-improvements` on branch `fix/router-payments-solarized`, contains repairs for code that exists on GitHub main but is not running in the observed service:

- Explicit payment-rail selection before issuing a payable invoice, including the MCP adapter.
- Late Lightning proof recovery and preservation of issued invoice rows.
- Protection against x402 settlement of legacy Lightning-linked invoices.
- Concurrent keyed preparation deduplication.
- The local Circle bridge's private request journal, explicit timeout, receipt validation, and unsigned recovery.

The separate branch also fixes Lightning key-only recovery metadata, recovery after a legacy definitive x402 rejection, and atomic completion writes. Its suite passes **234 tests**, including the bridge's real stdio MCP tests with a fake CLI.

Those changes are deliberately not mixed into the live deployment candidate. New rails require a separate compatibility and release decision. In particular, do not install the Gateway bridge against the current live runtime: that endpoint is absent.

## Before release

The operator approved publication and deployment, then approved the bounded public Test button. Preserve the live-runtime boundary and the rollback container during release.

1. Recheck `router.paymentrequired.com` DNS and the live image identity. Confirm the intended host is `46.225.27.102`, not the root-domain host.
2. Back up the SQLite journal using its online backup API; preserve the state mount, secret injection, configured models, and upstream shaping lists.
3. Check generating/settling/unknown work before restart. Payment journal tables and request-hash normalization are unchanged. An additive `public_model_tests` table persists the public test allowance and cached results; older images safely ignore it.
4. Build a uniquely identified candidate image. Keep the currently running image/container configuration for rollback. Do not disturb upstream or legacy canary services.
5. After approved cutover, repeat free live Inspector and discovery checks. A real paid inference needs separate spending approval and reconciliation on ambiguity.
