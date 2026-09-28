# How Nuri Router works

Scope: the `router.paymentrequired.com` runtime, application version `0.3.0`.
Prepared by the Nuri operator on 2026-09-28. A version number is not a deployment
identity: read `/healthz.revision` for the exact source commit. See
[verification evidence](VERIFICATION.md) for dated results and limitations.

## Where the code runs

```text
Your MCP or HTTP client
  |
  | HTTPS; optional access token or approved x402 payment
  v
router.paymentrequired.com
  TLS front end -> Node.js router in Docker -> SQLite journal
                    |
                    +-- ordinary models -> private provider gateway / provider APIs
                    |
                    +-- on-demand GPU -> Vast Serverless -> temporary vLLM worker
                    |
                    +-- payment verification and settlement -> PayAI -> Base USDC
```

- **Your device:** an MCP client or an OpenAI-style HTTP client. Pi is optional.
  `clients/ask-expert.mjs` is an optional local expert/payment bridge; it is not
  required to connect to remote MCP and does not implement the GPU polling flow.
  Wallet signing stays on your device. A generic MCP client cannot pay without a
  compatible wallet integration.
- **Router server:** `router.paymentrequired.com`, observed at `46.225.27.102`,
  hostname `ubuntu-4gb-nbg1-1`. Container `llm-x402-direct` runs `server.mjs` from
  `/app`, behind HTTPS, listening on loopback port `8404`. Configuration is
  `deployment-direct.json`; persistent SQLite state is mounted at `/state` from
  `/opt/llmgateway/x402-direct/state`. Runtime secrets are not public configuration.
- **Ordinary model providers:** most configured models use a separate private
  gateway on loopback `8317`. That gateway and upstream provider implementations
  are not built by this repository. Kimi Coding uses its provider API directly;
  optional OpenRouter models use OpenRouter directly. The public catalog reports
  availability observations, not ownership of those providers or guaranteed capacity.
- **GPU worker:** rented through Vast only when enabled and requested. A disposable
  worker runs `vastai/vllm:v0.30.0-cuda-13.0`, downloads the pinned model revision,
  and serves inference. Weights are not in this repository. The router owns the
  lifecycle; clients never receive the Vast credential. See the
  [template](abliterated-vast-template.json) and [GPU contract](ABLITERATED.md).
- **Other websites/services:** `abliterated.cloud` is a separate static website,
  not the inference process. The apex `paymentrequired.com` runs a different
  service at `195.201.123.221`. Neither is replaced by a router deployment.

## Source map

| Responsibility | Files |
| --- | --- |
| Startup, configuration and payment-mode selection | [`server.mjs`](../server.mjs), [`deployment-direct.json`](../deployment-direct.json) |
| Canonical exact-after-answer billing, provider dispatch and HTTP routes | [`postpriced.mjs`](../postpriced.mjs) |
| MCP transport, tool schemas and bearer-derived roles | [`mcp.mjs`](../mcp.mjs) |
| Expert selection, request identity, cached answers and background GPU jobs | [`expert.mjs`](../expert.mjs) |
| Token accounting and prices | [`metering.mjs`](../metering.mjs), [`tariff.mjs`](../tariff.mjs) |
| GPU provisioning, deadlines, persistent Off and verified deletion | [`abliterated.mjs`](../abliterated.mjs), [`abliterated.config.json`](../abliterated.config.json) |
| Provider observations and explicit public mini-tests | [`credit-health.mjs`](../credit-health.mjs), [`public-model-tests.mjs`](../public-model-tests.mjs) |
| Website and agent-facing guide | [`public/`](../public/), [`public/llms.txt`](../public/llms.txt) |
| Container contents and dependency versions | [`Dockerfile`](../Dockerfile), [`package-lock.json`](../package-lock.json) |

The selected runtime uses Base mainnet, x402 v2 `exact`, EIP-3009 and PayAI.
Gateway/testnet code present elsewhere in the source is not evidence that it is
active. The repository's default branch can differ from the deployed runtime;
never deploy `main` merely because it is the default.

## Follow one request

### Ordinary paid inference

1. Discover a model and its prices without inference.
2. Submit a bounded request with a private recovery ID. The router generates and
   retains the answer, reads actual provider token usage, and issues an invoice.
   The operator has already consumed provider resources; the caller has not paid.
3. Your wallet checks the network, USDC asset, seller, exact amount and expiry,
   then signs. Private keys never go to Nuri.
4. The router verifies and settles through PayAI, journals the result, and releases
   the retained answer and receipt. Recovery does not generate or charge again.
   An unknown settlement outcome blocks another payment pending reconciliation.

### On-demand GPU inference

An owner first enables automatic operation. `ask_abliterated` accepts a question
and immediately returns a private request ID. Repeating that question with the
same ID polls existing work, not a new GPU request. `gpu_status` reports phases
without renting or extending the idle period. The GPU model deliberately does not
appear in the ordinary model catalog or public model-test buttons.

A configured tester key returns the answer without customer payment. An anonymous
caller receives the same exact-after-answer invoice flow as ordinary paid chat.
Unpaid abandoned requests still cost the operator Vast credit. No wallet payment
can be inferred from a successful unsigned invoice test.

After 21 idle minutes the router deletes the worker, temporary disk and endpoint,
then verifies removal. Automatic idle deletion leaves operation enabled; manual
Off forbids wake-up. Session limits can stop active work sooner. Router downtime
or provider API failures can delay deletion; these are not provider-enforced
monetary caps. Failure, expiry and polling must not silently start another job.

## Roles and data boundaries

- **Anonymous:** read discovery/status and request paid inference while GPU operation
  is enabled. No global GPU start/stop privilege.
- **Tester (`EXPERT_BEARER`):** free-to-caller expert and GPU inference. This is a
  shared scoped service key, not separate customer accounts or per-customer budgets.
- **Owner (`INTERNAL_BEARER`):** internal inference and global GPU lifecycle control.
  Do not distribute this key to testers.
- **Provider credentials:** remain on the server. Customer wallet keys remain with
  the customer. Neither belongs in prompts, tool arguments, source or examples.
- **Stored content:** prompts go to the selected provider. The router stores answers,
  usage and payment/recovery records in SQLite; it does not automatically purge
  completed records. Private recovery IDs and invoice URLs must not be published.
  Filesystem permissions are not encryption at rest.

## What readers can verify

Start with passive commands. These do not call a model or pay:

```sh
curl -fsS https://router.paymentrequired.com/healthz
curl -fsS https://router.paymentrequired.com/v1/models
```

Record `revision`, `built_at`, `network` and `mode`. The review snapshot includes
[a dated runtime observation](runtime-observation-2026-09-28.json). Confirm that
its revision matches the runtime you intend to inspect. In the reviewed snapshot,
with no production credentials in the environment, run:

```sh
npm ci --ignore-scripts
npm test
node scripts/verify-runtime.mjs
```

The verifier compares 43 observed runtime files without network access. It fails
on a missing or changed file. Documentation-only additions do not require changing
the deployed application. With repository access, you can also inspect the exact
commit named by `/healthz.revision`; never assume a moving branch is that commit.

Local tests use provider/facilitator fixtures and unfunded signers. They do not
prove that a live model starts reliably or that a real settlement completed.
Never run `clients/check-gpu-live.mjs` as a free smoke test: it rents compute.

An operator with server access can additionally compare the running container's
image digest, OCI revision label, source-file hashes and effective non-secret
configuration against the selected commit. Preserve the journal, secrets and
rollback image when deploying; never publish a raw `docker inspect` result.

**Verification limits:** `/healthz` is an operator-reported identity, not remote
attestation. A matching revision alone does not prove the server has no uncommitted
changes; source-file hashes provide an additional operator check, not independent
hardware attestation. Provider code and private runtime secrets are outside this
repository. The GPU image is pinned by tag, not an immutable image digest, so
byte-for-byte GPU reproducibility is not established. Read the dated evidence,
including failures, rather than treating tests or documentation as a guarantee.

## Publication boundary

The source repository was private when this guide was prepared. Public HTTP/MCP
access does not make its GitHub source public. A release requires an explicit
visibility decision, review of the files being published and a license decision.
Do not expose the entire private Git history merely to share the current runtime.
Historical design notes are archived separately and are not current API contracts.
