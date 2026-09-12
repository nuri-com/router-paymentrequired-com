# Security review disposition

Reviewed base: `8db55b72420585b812846fdd9790748080a4f658`. All reproductions use isolated facilitator/upstream fixtures; no funded payments, VPS writes or real inference in the regression suite.

Five targeted checks failed against the base and passed after the fix. Full suite: 19 tests passed.

1. **F1: partly accepted.** Circle `settle` is itself an authorization boundary; absence of a separate `verify` is not an inference-auth bypass. The demonstrated problem is durable reservation of unverified envelopes when settlement has an unknown outcome. Fix: official SDK `verify` before inserting a journal row; verification false/error writes no row and submits no settlement. The extra network round trip protects the local journal.
2. **F2: accepted.** `payer` is optional metadata. After successful signature verification, derive payer from the verified response or its authenticated `authorization.from`; omitted settlement payer then uses that verified identity. Explicit mismatches still fail closed. Regression covers omitted payer in settlement alone and in both responses.
3. **F3: not a replay vulnerability.** Definite settlement rejection consumes no payment and executes no inference. Clearing that reservation permits a later legitimate first execution. A regression asserts rejection -> one success -> 409, with exactly one inference. Unknown outcomes, successful payments and in-flight submissions remain non-replayable. Never infer that a generic SDK transport error is a definite rejection.
4. **F4/F7: accepted.** Preserve parser 4xx status (including unsupported charset 415) and safely import without `process.argv[1]`. Both have regression checks.
5. **F5/F6: tightened.** A public payer address is not a secret authorization mechanism, but the catalog need not expose the allowlist; publish only `restrictedTestnet: true`. Payment-header application limit is now 8192 bytes, below Node's default aggregate header cap; test exercises it.

Still intentional: settle before inference, no automatic refund/result replay, reconciliation for unknown outcomes, one payer/model, Base Sepolia only. These limits are documented; no production readiness or funded E2E claim is made.
