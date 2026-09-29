# Model availability candidate — review before deployment

Task: nuri-com/router-paymentrequired-com#15. Local patch only. No SSH, production mutation, inference, signing, or payment was performed. Public GETs and authenticated health GETs did not include `probe=1`.

## Source identity

- Root checkout `/Users/eminmahrt/Developer/llm-x402-router` is on old `feat/x402-testnet` at `7fbe9de770af5c68f4f7664dbb38bf497ac0bc9d`, with unrelated dirty files. It is not the live source.
- Open PRs #4, #7, #10 were inspected first; none carries this health fix. `origin/main` is `458d8d6` and predates the health module.
- Relevant implementation is committed on `origin/feat/x402-postpriced`, base `1eb5ed76a3002309881541f1c0f7e8d5560133f2`. Candidate isolated worktree: `/Users/eminmahrt/Developer/.worktrees/router-model-health-availability`, branch `fix/model-health-availability`.
- Live `/healthz` reports mode `exact-after-answer`, version `0.3.0`, revision `cpa-8317-ceiling1b`, built_at `2026-09-18T18:25:00Z`. This is an environment string, not proof of Git SHA.
- Live authenticated health GET confirms first-hop upstream `127.0.0.1:8317/v1/chat/completions` (CPA).
- Reported runtime image `llm-x402-direct:codex-1`, port 8404, and build directory `/opt/llmgateway/x402-direct/build-claude1` cannot be verified without the parent-approved server read. Never replace live code with this entire checkout blindly; its checked-in deployment JSON is a stale two-model template.

## Observed live behavior

See `health-live-readonly.json`, captured 2026-09-20T09:16:53Z. Counts are a time-stamped observation, not a stable inventory:

- 47 advertised: 27 priced + 20 free. Health contains 32 configured priced models only: 26 ok, 4 warn, 1 down, 1 unknown.
- `claude-sonnet-4-6` is never-probed yet advertised.
- `gemini-3.1-pro-low` has stale successful evidence yet remains advertised.
- Free models have no health entries at all.
- Earlier read showed Atria down with `auth_unavailable: no auth available (providers=openai-compatible-atria, model=atria-dawn-preview; last upstream error: upstream_error: Inference request failed.)`; later background health marked it healthy and it reappeared. No active inference was initiated for this investigation.
- Haiku is down with `thinking.enabled.budget_tokens: Input should be greater than or equal to 1024` — evidence the universal tiny probe is incompatible with at least one route.

## Route and billing facts

All priced models reach CPA at the first-hop endpoint above; the public selling tariff is NOT the upstream account billing mode. Public metadata at capture:

| Model IDs | Router customer price | Upstream attribution |
|---|---|---|
| `atria-dawn-preview` | 1 USDC/M input + 3/M output + 0.002/request; 1 USDC ceiling | Health error proves `openai-compatible-atria`; skill records API-key integration with api.atria-asi.ai, but live upstream base/key mode still requires config readback. |
| `deepseek-chat`, `deepseek-reasoner` | Same base selling tariff | First hop CPA proven. Skill/issue describes a credits/API-key account; exact current compatibility block not read. |
| `claude-sonnet-4-6`, `claude-opus-4-6-thinking`, `claude-sonnet-5`, `claude-opus-5`, `claude-fable-5-1`, `claude-opus-4-8` | Same base selling tariff | First hop CPA proven. Historical Claude OAuth and Antigravity may overlap; model-name prefix cannot identify which credential is actually selected. |
| `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6-astra`, `codex-auto-review` | Same base selling tariff | First hop CPA proven. Historical Codex Pro subscription is not exact current route evidence; confirm CPA configuration/credential selection. |
| Configured OpenRouter `:free` IDs | No router payment metadata; internal bearer inference only | Separate `https://openrouter.ai/api/v1/chat/completions` route in source, using OpenRouter key; not CPA. |

Bare IDs use the default tariff. The overrides in `tariff.mjs` apply only to literal `subs/*` IDs; for example `subs/gpt-5.6-luna` has a different rate than live bare `gpt-5.6-luna`. No tariff was changed.

## Fix prepared

- Fail-closed advertisement: unknown, warn/down, and success older than `staleMs` (default five minutes) are hidden. Passing the 60-second cache expiry alone never re-enables failure.
- Direct `probeModel()` contains both fetch/header and body-read timeout failures; catalog also contains errors. Default direct timeout is aligned to 60 seconds.
- Concurrency-cap rejection no longer leaves a permanently cached resolved `inflight` promise. This could strand a model in never-probed or stale state indefinitely.
- Late successful probes cannot overwrite a newer real-request failure.
- Forced refresh retains the prior classification until its replacement arrives.
- Free models use the same filtering and health endpoint, dispatched with the correct OpenRouter key/URL; invalid free/paid overlaps and missing free-route credentials fail configuration.
- Paid incomplete/transport failures and internal buffered/non-2xx failures update health; OpenRouter failures are no longer exempt. Valid buffered responses refresh success.
- Internal SSE source errors have a listener, invalidate health, close the response, and do not become uncaught stream errors. Client disconnect destroys the source.
- MCP `list_models` uses current paid availability and supports an empty catalog. Configured accepted IDs remain in its input schema for recovery compatibility.
- Background sweep cannot overlap itself; all configured paid/free models participate. Probing remains opt-in via `CREDIT_PROBE_INTERVAL_MS`, so merely starting tests cannot spend upstream credit.
- Probe cost metadata now truthfully distinguishes no router payment from possible upstream quota/credit usage.

## Verification and limits

Baseline: 128/128. Candidate: 137/137, three consecutive full runs. Six deliberate mutations each turned their relevant regression red, then were restored: availability filter, late-probe ordering, direct timeout containment, free feedback, SSE error containment, MCP catalog selection. See `health-verification.json`.

This does NOT prove the reported production TimeoutError crash has the same origin. The existing catalog wrapper already catches rejected probes, while the raw exported probe and SSE error path were uncontained. The exact live source and stack must be captured before attributing the crash.

Strict healthy classification now requires nonempty text content, so `max_tokens:1` probes will conservatively hide reasoning models that exhaust that budget. The current probe budget was not silently increased: larger probes can spend actual upstream money. Before deployment, approve a bounded probe budget and calibrate per-route request shape (especially Claude thinking) using real inference evidence. Content-bearing tool-only responses and HTTP-200 SSE error frames are not fully normalized by this small patch; stream transport failure is covered, semantic SSE inspection is not. Catalog health remains evidence with a freshness window, never a guarantee that the next upstream call succeeds.

## Parent deployment prerequisites

1. Approve read-only SSH. Inspect Caddy's actual port, `docker inspect` image ID/revision/mounts/env *names and non-secret values*, exact crash log, and hashes of `/app/{credit-health,postpriced,server,mcp,tariff}.mjs`, package/lock files and live deployment JSON. Inspect the CPA compatibility/provider/alias mapping without printing secrets; do not guess Claude/GPT account billing from IDs.
2. Diff recovered live source against this base; carry only reviewed changes forward. Preserve live paid and free catalog arrays and current payment rails. Determine whether other runtime patches are not in Git.
3. Approve probe resource budget and route-specific token/reasoning options. Keep inference disabled during read-only review. Set sweep cadence within the freshness window and size it for the full list with concurrency four; a slow sweep must not render most entries permanently stale.
4. Review exact-head server/money boundary diff. Rerun the full suite from the recovered build base. Confirm independent failure tests still bite, especially body timeout and SSE process survival.
5. Only after parent approval: staged full build, immutable image tag/revision, existing state/keys/mounts preserved, stopped rollback container retained; never use the checked-in two-model config over live config.
6. Verify deployment by image digest/source hashes and route content, not stale BUILD_SHA env. Health GET, paid/free counts and availability reasons, authenticated full health snapshot, and approved bounded inference proofs. An unpaid POST in `exact-after-answer` still generates upstream work; it is not a no-spend smoke test.
