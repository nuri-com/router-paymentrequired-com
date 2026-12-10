# Migration plan: kill CLIProxyAPI, rebuild on the Weave Router core

Status: **plan only**. Nothing here is executed. Written 2026-12-10.

Goal, in the operator's words:

1. Remove CLIProxyAPI **100%** — it "destroyed a lot and got me banned". Replace it with
   safe, performant, direct solutions.
2. Use the **open-source Weave Router** as the routing core instead of our own, rebuild
   `router.paymentrequired.com` around it (including auto routing), so we can both use it
   and contribute upstream.

---

## 0. Facts this plan is built on (measured, not assumed)

### Our side

- `deployment-direct.json` has 60 model ids. **36 of them route through CLIProxyAPI**
  (`upstreamUrl = http://127.0.0.1:8317/v1/chat/completions`): every `glm-*` (Z.ai Coding
  Plan), every AllModels id (deepseek / ergo / qwen / abliterated variants) and
  `kimi-k3.1-pro`. Direct today: 6 Kimi Coding, 1 MiniMax, 16 Weave (currently unservable,
  Weave credits are off for the organisation).
- CLIProxyAPI also holds the **Google Antigravity OAuth account**
  (`/opt/cliproxyapi/auth/antigravity-*.json`) — the most likely source of the ban.
- Both wrapped providers are callable **directly with a key**:
  `https://api.z.ai/api/coding/paas/v4` and `https://api.allmodels.io/oai`.
- The router container runs with `network=container:cliproxyapi`; **CLIProxyAPI is what
  publishes `127.0.0.1:8404`** that nginx proxies to. Removing it means the router must
  publish 8404 itself. `scripts/deploy.sh` inherits the container contract from the running
  container, so this is a one-time manual recreation.
- Production host `paymentrequired-tools` (46.225.135.119): 2 vCPU, 3 GB RAM, 11 GB free,
  **no node, npm, go, psql or make on the host** (the router runs in Docker; the Actions
  runner bundles its own node). It already runs ~25 containers, nginx and two runners.

### Their side (weave-os/router)

- Licence is **Apache-2.0** (not MIT). We already have a fork: `eminogrande/router`.
- It is a Go proxy that selects a model per request, with an **HMM classifier policy** for
  auto routing, failover, session pinning, streaming, tool calls and vision.
- It already speaks **all three inbound dialects**: `POST /v1/messages` (Anthropic),
  `POST /v1/chat/completions` (OpenAI), `POST /v1beta/models/:action` (Gemini), plus
  `POST /v1/route` (decision only, no upstream call), `POST /v1/route/usage`,
  `GET /v1/sessions/:id/cost` (committed cost in USD micros), `/livez`, `/readyz`, `/validate`.
- Providers are env-configured: `OPENROUTER_BASE_URL` (any OpenAI-compatible endpoint),
  `OPENAI_BASE_URL`, `ANTHROPIC_GATEWAY_BASE_URL/TOKEN`, `OPENAI_GATEWAY_BASE_URL/TOKEN`,
  native `MINIMAX_API_KEY`, `GOOGLE_API_KEY`, Wafer, Concentrate.
- **Self-hosting is not "run our fork".** `docs/SELF_HOSTED.md` says the supported path is
  `deploy/selfhosted/docker-compose.yml` (the root compose file is a local dev stack with a
  stub classifier and fixed credentials — "don't deploy it"). It runs the **managed router
  image pinned by digest**, a **prod classifier-service image**, `policy`, `migrate`,
  `postgres` and a `pubsub-emulator`. The routing graph comes from
  `policyctl serving export-selfhosted` against their managed `prod/stable` activation, and
  **the router's boot check rejects any image digest production did not serve**.
- The classifier needs **embeddings from Gemini or a Vertex AI project** — an extra
  dependency and an extra cost.
- It has a spend/402 model (BYOK fee, delegated session tokens with spend caps, credits
  gate) but **no x402, no L402, no prepaid credits, no `nuri_sk_` friend keys, no MCP paid
  tools, no ORBs**.

### The consequence we must design around

"Self-host their router" and "run our own fork so we can contribute" are **in tension**:
the supported self-host path boots their pinned production image, so our own commits would
not be reflected in a self-hosted deployment unless we build and run our own image and
defeat or replace the digest boot check. That is real engineering, not configuration.

---

## 1. Target architecture

```
client (OpenAI / Anthropic / Gemini shape)
   │
   ▼
our edge  ── x402 USDC · L402 Lightning · nuri_sk_ tokens · metering · 402 challenge
   │        (thin: auth, payment, usage→invoice; no routing logic)
   ▼
Weave Router core (self-hosted) ── HMM auto routing · failover · protocol translation
   │
   ▼
providers: Z.ai Coding · AllModels · MiniMax · Kimi Coding · Anthropic · OpenRouter …
```

We keep the part nobody else has — **crypto-native pay-per-call** — and we stop maintaining
routing, auto-selection, failover and protocol translation.

Rejected alternative: full replacement (drop the edge). Simpler, but deletes x402, L402,
prepaid credits and friend tokens — the whole revenue model.

---

## 2. Phases

Each phase is independently shippable and independently revertible. No phase starts before
the previous one is verified in production.

### Phase 1 — Direct provider adapters (kills the CPA dependency, not CPA yet)

- Add direct routes for **Z.ai Coding Plan** and **AllModels** next to the existing Kimi and
  MiniMax branches in `routeForModel`.
- Keys via operator env files (`/etc/llm-x402-direct/env.d/zai.env`, `allmodels.env`) —
  `scripts/deploy.sh` already appends every `*.env` there.
- Keep CPA in place; the new routes are selected by a config flag so both can be compared.
- **Acceptance:** every one of the 36 ids answers through the direct route with identical
  model id, usage and health classification; `npm test` green; `/v1/models` unchanged.
- **Rollback:** flip the flag back to the loopback route.

### Phase 2 — Repoint, republish, remove CLIProxyAPI

- Point `upstreamUrl` off `127.0.0.1:8317` (no model routes to it any more).
- Recreate the router container so it publishes `127.0.0.1:8404` **itself**
  (`network=bridge` + `-p 127.0.0.1:8404:8404`); nginx keeps pointing at 8404, unchanged.
- Stop and remove the `cliproxyapi` container; delete `/opt/cliproxyapi` including the
  **Antigravity OAuth account** and all `config.yaml.bak.*` copies.
- Update `scripts/deploy.sh` expectations and `docs/PROVIDERS.md`.
- **Acceptance:** router healthy without CPA, public `/healthz` revision matches, unpaid
  chat is 402, a token call is 200, no process or container references 8317.
- **Rollback:** restore the CPA container and the previous container contract (keep the
  image until the phase is proven).

### Phase 3 — Stand up the Weave Router core

- Decide **supported self-host (their pinned images)** vs **our own fork build** (see §4).
- Provision Postgres 15, the pubsub emulator, `migrate`, `policy`, the classifier and the
  router on a host that can carry them — **not** `paymentrequired-tools` (2 vCPU / 3 GB).
- Obtain the `policyctl serving export-selfhosted` graph, or build our own routing policy.
- Provide classifier embeddings (Gemini key or Vertex project).
- **Acceptance:** `POST /v1/chat/completions`, `POST /v1/messages` and `POST /v1/route`
  answer on the self-hosted instance with a provider key; `/livez`, `/readyz` and
  `/validate` green.

### Phase 4 — The payments edge

- Rewrite our router as a **thin edge** in front of the Weave core: keep
  `postpriced.mjs` payment flow, `l402.mjs`, `api-keys.mjs`, `tariff.mjs`, `metering.mjs`,
  the x402 class rules from 0.4.0, and the MCP paid surface.
- Delete our routing: `auto-router.mjs`, `routeForModel` provider branches, the health
  prober's model classification, `expert.mjs` model selection.
- Metering source: prefer the upstream response `usage` (we already require it and refuse to
  bill without it). `GET /v1/sessions/:id/cost` is available as a cross-check, but its price
  book is theirs, not ours.
- The edge must stay dialect-agnostic: it forwards the client's dialect and lets the core
  translate.
- **Acceptance:** unpaid → 402 with an exact invoice; paid retry settles once; friend key →
  200; x402-class models still refuse free access; streaming still debits prepaid credit.

### Phase 5 — Model migration and auto routing

- Map our 60 ids onto the core's provider config; drop ids with no working upstream.
- Use their HMM auto routing for `auto`; keep our strict availability semantics for an
  explicitly requested model (fail closed, never silently downgrade).
- Keep `upstream_billing` (subscription / tokens / x402) as **our** edge metadata — the core
  does not model it.
- **Acceptance:** `auto` picks a healthy model; an explicit dead model fails closed with a
  status; the three billing classes still publish correctly.

### Phase 6 — Cleanup, docs, release

- Remove dead modules and tests; update `README.md`, `docs/PROVIDERS.md`, `public/llms.txt`
  and the website; ship a CHANGELOG entry and a release.
- Decide the fate of ORBs, the expert GPU path and the public model tester.

---

## 3. Risks

| # | Risk | Mitigation |
|---:|---|---|
| 1 | Phase 2 breaks production routing | Phase 1 proves direct parity first; CPA image kept until proven; rollback is a container restore |
| 2 | The router cannot publish 8404 after CPA removal | Explicit one-time container recreation, verified with a loopback health check before nginx is relied on |
| 3 | Self-host boots only their pinned image, so our fork changes do not apply | Decide in §4 before Phase 3; the fork path needs its own build and a boot-check workaround |
| 4 | Classifier needs Gemini/Vertex embeddings | Budget it, or run without auto routing (explicit models only) until it exists |
| 5 | Two services to operate (edge + core) | Edge is stateless; core is the stateful one; keep the edge's deploy simple |
| 6 | Losing Antigravity means losing whatever it served | It is already dead (`503 auth_unavailable`); nothing depends on it |
| 7 | Their cost model differs from our tariff | Meter from response `usage` with our own tariff; use their cost endpoint only as a cross-check |

---

## 4. Open decisions (blocking Phase 3)

1. **Supported self-host vs our own fork build.** Their documented path runs their pinned
   production image and rejects anything else; contributing upstream does not change what a
   self-hosted deployment runs. Fork-build gives us our changes but needs its own image and a
   boot-check workaround.
2. **Where the core runs.** Not `paymentrequired-tools`. Candidates: `code.emin.de`
   (178.105.82.203, smartcard-only — not yet inspected) or a new host.
3. **Classifier embeddings**: Gemini key or Vertex project, and who pays.
4. **Auto routing**: their HMM policy, or our `autoTierOrder` kept for determinism.
5. **Fate of ORBs, the expert GPU path and the public model tester** in the new shape.

## 5. Contribution strategy

- Fork is already in place (`eminogrande/router` → `weave-os/router`), Apache-2.0.
- Realistic first contributions: **x402 as a payment method** inside their spend-cap /
  delegated-token model; a self-host path that allows a locally built image; documentation
  fixes found while deploying.
- Keep our edge thin so upstream changes do not fork our payment logic.
