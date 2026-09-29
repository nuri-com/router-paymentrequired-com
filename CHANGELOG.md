## 2026-09-29 — README, Mermaid, and targeted security review

- The README explains architecture, source responsibilities, roles, payment flows, GPU states, and verification in detail. Documentation and all five Mermaid diagrams are in English; the diagrams were syntax-checked with Mermaid 11.17.2.
- Three local reproductions confirm unresolved operational risks: unpaid provider work before the invoice ceiling is checked, uncached public GPU inventory queries, and JSON parsing before internal authentication. `scripts/review-security.mjs` reproduces these findings without external network calls; successful execution does not grant security clearance.
- A heuristic review of 113 locally reachable commits and 436 Git blobs confirmed no production key. The 13 remaining pattern matches were identified as test/development values. History unavailable locally and external attachments are not cleared by this check.
- The dependency audit reported zero known vulnerabilities. No changes to runtime code, the production server, repository visibility, or licensing; the documented risks remain unresolved.

## 2026-09-28 — Remote GPU trial and verifiable runtime — Nuri operator

Application version: `0.3.0`. Observed deployment: `8fd8587736f04ae1567ec4dc0ce53b21e301afd0`.

- Added bounded remote GPU questions through the existing MCP and exact-after-answer billing paths. Tester-key calls are free to the caller; only the owner can arm or stop shared compute.
- Live trial produced a 0.002041-USDC invoice and a tester-key answer of 391. No customer wallet signed or settled. Startup took about 22 minutes; the full idle cycle remains unverified.
- The first stop call hit a provider HTTP 429. Periodic cleanup subsequently removed all workers, endpoints and groups, independently verified at 15:34:48 UTC. The GPU remains disabled.
- Added an architecture/source map, dated evidence and a runnable verifier for 43 observed runtime files. These documentation changes do not replace the running application.
- Archived superseded design/operator notes and excluded that directory from `git archive` exports. Removed a credential fingerprint from the archived prompt log. Private Git history and repository visibility are unchanged; public release and licensing still require approval.

Earlier entries below are historical observations, not the current deployment contract.

## 2026-09-20 — StepFun upstream and catalog cap of 40 — emino
- `223c2ec` Added StepFun (subscription, api.stepfun.ai/step_plan/v1) as a CPA openai-compatibility upstream; four chat models live: step-3.5-flash, step-3.5-flash-2603, step-3.7-flash, step-5-preview. Bare /v1 returns quota_exceeded; only /step_plan/v1 is usable.
- `223c2ec` Increased the normalizeModelIds cap from 32 to 40 (catalog now 36 paid + 20 free).
- `223c2ec` classifyProbe: 2xx + finish_reason=length + completion_tokens>0 = healthy. Reasoning models (StepFun) return empty content for max_tokens:1 probes; token usage demonstrates available credit. Added one test (140 passing).
- Fix: .dockerignore now allows *.mjs. The old list omitted postpriced.mjs, causing the container to crash with ERR_MODULE_NOT_FOUND.
- Deployed to router.paymentrequired.com (hermes-vps 46.225.27.102, Docker llm-x402-direct:stepfun-36c). Rollback handle: llm-x402-direct-rollback-stepfun (health-501d582). Evidence: healthz OK, unpaid 402, /v1/internal step-5-preview returned OK, public catalog listed all four models.

## 2026-09-18 — Live feedback: an actual 429 immediately hides the model from the catalog
- `ae98cda` Free and paid paths immediately reclassify non-2xx upstream responses in the health catalog instead of waiting for the five-minute probe. Gemini RPM limits fluctuate faster than the prober (one token, sequential) detects them: the model appeared OK, an actual request received 429, and Hermes used a fallback. The model now disappears immediately. Deployed to router.paymentrequired.com (yardimci 46.225.27.102, Docker llm-x402-direct:livefeed3, revision cpa-8317-livefeed3).
- `ae98cda` classifyProbe recognizes numeric `code:429` capacity-exhausted responses as quota_unknown (warn). Added two tests (response shape and live feedback removing the model from the servable set).

## 2026-09-18 — [RELEASE] v0.3.0 — emino
- `b46b686` Added version, built_at, and built_by to `/healthz` from package.json and environment variables. Deployed to router.paymentrequired.com (yardimci 46.225.27.102, Docker llm-x402-direct:versioned, revision cpa-8317-versioned).

## 2026-09-18 — Removed reasoning_content merging because reasoning appeared as the answer
- `b46b686` Removed merging in all three paths (buffered/stream/paid), leaving pure passthrough. Otherwise, Atria displayed chain-of-thought fragments ("The", "ed", "Analyze the Request") as the answer.
- `b46b686` servable(): expiration no longer forces visibility; only severity determines it. Previously, the 60-second TTL made almost everything "expired", leaking warn/down models into the catalog.

## 2026-09-18 — [DECISION] Three-file model and /log-update skill
- `285d084` README as llms.txt (Mermaid architecture, components and paths, flows/journeys); PROMPTLOG records who is speaking (emino). Rejected: four files with separate DECISIONS/RELEASE_NOTES, and PROJECT_MEMORY instead of PROMPTLOG.
- `2ea53e9` Renamed PROJECT_MEMORY to PROMPTLOG (Emin's distilled prompts), retaining the three-file model.
- `18e3d76` Three-file model: CHANGELOG (log) + PROJECT_MEMORY (rules), alongside README; removed DECISIONS/RELEASE_NOTES.

## 2026-09-18 — [RELEASE] v0.2.0
- `321ba32` Free endpoint matching OpenRouter (real streaming, 100mb, no limits), reasoning merge, credit filter, 19-model catalog, and context_length per model. Deployed as `llm-x402-direct:final` on yardimci.

## 2026-09-18 — [DECISION] /v1/models only shows models with credit
- `321ba32` Lists only `ok` models; hides warn/down models (usage_limit, cooldown, forbidden). A background prober keeps the catalog current. Rejected: filtering only `down`, which would leave warn models visible.

## 2026-09-18 — [DECISION] Free endpoint matches OpenRouter; paid path retains limits
- `321ba32` Free endpoint (`/v1/internal`) uses a separate router before the 20kb parser: streaming, no field/token/message limits. The paid path retains 20kb/16-message/512-token limits to protect against unpaid generation. Rejected: removing limits everywhere.

## 2026-09-18 — [DECISION] One endpoint instead of five duplicates
- `321ba32` Removed providers muse-spark, atria, gemini-pro, codex, and cliproxy; only `402 Router` (19 models) remains. Rejected: keeping every provider separately, which caused confusion and automatic switching in the picker.

## 2026-09-18 — [DECISION] Reasoning models: merge reasoning_content into content
- `321ba32` Merged in both paths (buffered and SSE stream). Atria returned `content=None` despite producing an answer. Rejected: merging only buffered responses, which would have left streaming empty.

## 2026-09-18 — Free endpoint with OpenRouter parity, streaming, and credit filter
- `321ba32` Free endpoint matching OpenRouter: real SSE, 100mb, no limits.
- `321ba32` Merged reasoning_content into content (buffered and stream); Atria answers were no longer empty.
- `321ba32` Credit filter in `/v1/models` and `/v1/internal/models`.
- `321ba32` 19-model catalog, context_length per model.
- `321ba32` Forwarded probeTimeoutMs (60 seconds); the previous eight-second probe incorrectly reported DOWN.

## 2026-09-18 — Credit-probe health catalog and internal bearer
- `0f07e2c` Credit health catalog (probe per model, max_tokens:1, `reasoning_effort:low`), internal bearer endpoint `/internal/health/credits`.
- `0f07e2c` Per-model tariffs (beta-2), exact-after-answer billing on Base mainnet.
