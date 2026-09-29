# What is verified, and what is not

Application version: **0.3.0**. Prepared by the Nuri operator on **2026-09-28**.
This is dated evidence, not an uptime guarantee. Read current `/healthz` metadata
before making a claim about the running deployment.

## Observed deployment

- Origin: `https://router.paymentrequired.com`.
- Source revision: `8fd8587736f04ae1567ec4dc0ce53b21e301afd0`.
- Host/container: `ubuntu-4gb-nbg1-1` / `46.225.27.102` / `llm-x402-direct`.
- Payment mode: Base mainnet, `exact-after-answer`, PayAI. No Gateway or Lightning
  route is enabled by this runtime.
- At **15:34:48 UTC**, the running container's 43 application/configuration files
  matched the same Git revision byte for byte. See the
  [source hashes and image digest](runtime-observation-2026-09-28.json).

The review snapshot adds documentation and verification scripts; it does not
change those 43 observed runtime files. Repository visibility remains private.
Publishing documentation is not proof that GitHub `main` or another image is live.

## Live remote GPU trial

[Machine-readable results](abliterated-remote-verification-2026-09-28.json).
One approved session began at **15:08:31 UTC**, with an independent server safety
timer and no customer wallet signer.

**Passed:**

- Anonymous and tester connections cannot invoke global start/stop. Owner arming
  creates no provider resources. The first real question starts compute and
  returns a background request ID through remote MCP.
- At **15:30:22 UTC**, actual GPU inference produced an x402 invoice for
  **0.002041 USDC**, with the answer withheld. This verifies invoice creation,
  not on-chain settlement.
- At **15:30:37 UTC**, a separate tester-key request answered **391** for 17 × 23,
  with zero customer charge. Cached recovery returned the answer without a new
  generation. Cold preparation took approximately **22 minutes**.
- After manual Off and cleanup reconciliation, independent provider inventory
  confirmed **zero instances, endpoints and workergroups**, with no next page.
  The router remained disabled. Only then was the safety timer stopped.

**Incomplete or failed gates:**

- The first stop call encountered provider **HTTP 429** while reading workers.
  Deletion was not immediate. The periodic cleanup process subsequently verified
  removal. Never interpret a submitted deletion as completed removal.
- The 21-minute live idle cycle did not fit the remaining approved trial window.
  The test requested manual Off instead of extending spending or starting again.
  Idle boundaries have local clock-based tests, not a completed live-cycle proof.
- No wallet signed or paid this GPU invoice. Real customer settlement, repeated
  startup reliability and a Pi tool-call round trip are not established by this run.

The earlier [private streaming trial](abliterated-chat-verification-2026-09-27.json)
is separate evidence. It does not prove today's remote payment or idle gates.

## Reproduce the safe checks

Use Node **22.22.3** or a compatible newer version in a local checkout **without
production credentials**. Do not run the test suite inside a live router container.

```sh
npm ci --ignore-scripts
npm test
node --test scripts/verify-runtime.test.mjs
node scripts/verify-runtime.mjs
npm audit --omit=dev
```

The application suite passes **209 tests** using mocked providers/facilitators and
unfunded signers. The separate source-verification test checks the observed file
hashes and proves that a changed digest or unsafe path fails. No paid GPU trial is
part of these commands. The deployed image also passed **14 focused tests** in a
separate container with networking disabled before cutover.

`npm audit --omit=dev` reported **zero known vulnerabilities** at this review.
The 63 files in the deployed source archive were checked against the configured
runtime secret values with **no matches**. These checks are not a full security
audit, a guarantee against unknown vulnerabilities or a review of private Git history.

## What the hashes mean

The observation contains SHA-256 digests gathered from `/app` in the running
container. The verifier compares the local snapshot against those digests. It
performs no network calls, starts no model and reads no credentials.

This is operator-published evidence, **not independent remote attestation**.
Dependencies, the private provider gateway, provider binaries, GPU image contents
and undisclosed server changes are outside that proof. A future deployment needs
a new dated observation; do not update old evidence to make a new build look tested.

## Release boundary

The source snapshot is prepared for review, not declared production-ready GPU
infrastructure. Before public publication, choose visibility and licensing and
review the exported files. The private repository has no source-license grant;
public readability alone would not make it licensed open-source software.

Use `git archive`, not a clone of private history, for a separately approved public
snapshot. `.gitattributes` excludes `docs/archive/`, including historical operator
notes. Keep secrets, SQLite databases, private recovery IDs, invoice URLs and raw
container inspection output out of release artifacts. No repository visibility
change or public release is implied by this documentation work.

[Architecture and trust boundaries](ARCHITECTURE.md) ·
[GPU client and owner contract](ABLITERATED.md)

Historical operator notes remain in the private repository and are intentionally
omitted from exported public snapshots.
