# Self-healing router + billing classes + native-protocol plan

Decisions locked with Emin, 2026-12-10. Base branch: `cleanup/provider-discovery-auto`
(= `origin/main` + 8 unmerged commits; merging it to `main` is a fast-forward).
Production runs `origin/main` = `0ae9cc7`.

Principle: **never advertise or serve a model that cannot actually answer right now.**
A model is servable only when it is simultaneously (a) reachable, (b) callable, and
(c) funded under the rule of its billing class. Anything else is hidden from
`/v1/models` and fails closed with a machine-readable `status`.

## 1. Three billing classes (`upstream_billing`)

| Class | Who funds it | Cap | Free/bearer access | Servable when |
| --- | --- | --- | --- | --- |
| `subscription` | operator plan (Z.ai Coding, Kimi Coding, MiniMax M Plan) | plan quota | yes | reachable and quota not exhausted |
| `tokens` | operator prepaid credit (AllModels, Numes float, any credit upstream) | money balance | yes | reachable and balance > 0 |
| `x402` | the caller, per call | none (unbounded) | **no** (relay the upstream 402) | upstream reachable |

`subscription` and `tokens` share one shape: a bounded operator pool that needs
**remaining**, **refill/reset**, and **callable-now**. Only the accounting source and
the top-up path differ. `x402` is caller-funded: never runs dry, always sellable, but
never free.

### Access matrix

| Request path | subscription | tokens | x402 |
| --- | --- | --- | --- |
| x402 paid (`/v1/chat/completions`, MCP `chat`) | yes | yes | yes — relay the upstream 402 to the caller |
| bearer / free (`nuri_sk_*`, internal bearer, MCP free) | yes if servable | yes if funded | **no → 402** |

## 2. Availability + self-healing

Today (`credit-health.mjs`):

- Status vocabulary: `healthy` (=severity `ok`), `quota_subscription`, `quota_cooldown`,
  `quota_unknown` (severity `warn`), `payment_required`, `forbidden`, `unreachable`,
  `upstream_error` (severity `down`).
- `servable(models)` = `severity === 'ok' && !stale`. Only these are advertised.
- `noteUpstream()` reclassifies on a real call's 429/402/403/5xx immediately.
- Background sweep `warmCredits()` (opt-in via `CREDIT_PROBE_INTERVAL_MS`) probes due
  models every 4 min (ok) / 15 min (failed); `warmDueResets()` re-probes after `reset_at`.

Gaps to close:

1. **On-demand subscription probes.** Subscription pools count every `max_tokens:1`
   probe as a real request. Timer-probing all of them burns plan quota and is a suspect
   for the current `quota_unknown` on Z.ai/Kimi.
   - Change: exclude `subscription` models from the periodic `warmCredits` sweep (today
     only `ZAI_MODELS` are excluded). Give them a long `staleMsFor` (e.g. 30 min).
   - Keep one probe at startup so discovery still lists them.
   - Add a lazy refresh in the request path: when a requested `subscription` model's
     entry is stale/never-probed, `await health.probe(model)` once before serving. The
     request is still the cheapest real signal; a failure hides the model until
     `reset_at`.
2. **Billing class on every catalog entry.** `upstreamBillingOf(id)` becomes
   three-valued and is published as `upstream_billing` on both the full (`?all=1`) and
   servable catalogs.
3. **Per-model availability in the full catalog.** `?all=1` must not imply availability:
   add `availability` (from `publicAvailability(entry)`: `status`, `checked_at`, `stale`,
   `resets_at_ms`) to every entry. The servable catalog stays healthy-only.
4. **Durable self-healing worker (can write config).** A separate long-lived worker:
   - Polls `GET /internal/health/credits` (bearer) and `/v1/models`.
   - Alerts when a model flips down or a `tokens` balance is low/empty, with `reset_at`.
   - Writes a quarantine/disable overlay the router reads, so a model the operator has
     decided to drop is dropped on the next deploy too.
   - The router's in-process prober stays the single serving authority; the worker only
     observes and writes config, never gates a request.
5. **Budget/quota "how much is left".** Where the upstream exposes it (Numes has a
   credits endpoint today), query it and set `payment_required` when dry. Where it does
   not, best-effort parse `reset_at`/remaining from the 429 body (already partly done in
   `credit-health.mjs`).

## 3. Per-model native protocol

Today the router speaks only OpenAI Chat Completions and normalizes every model to one
`/v1/chat/completions` upstream call.

Evidence:

- MiniMax M4 answers on both `https://api.minimax.io/v1/chat/completions` (OpenAI) and
  `https://api.minimax.io/anthropic/v1/messages` (Anthropic, HTTP 200) with the M-Plan key.
- CLIProxyAPI (loopback 8317) serves **no** `/v1/messages`; it has only a Google
  Antigravity OAuth account plus zai/kimi/allmodels OpenAI providers.
- Weave (https://router.weaveos.com) serves 14 `claude-*` on both `/v1/messages` and
  `/v1/chat/completions`.

Decision: **per-model native protocol, both protocols inbound.**

| Models | Native protocol |
| --- | --- |
| `minimax-m4` | Anthropic `/anthropic/v1/messages` (keep OpenAI as fallback) |
| `claude-*` (via Weave) | Anthropic `/v1/messages` |
| `glm-*`, `kimi-*` | OpenAI `/v1/chat/completions` |
| `gemini`/antigravity, `gpt`/codex, AllModels, abliterated | OpenAI `/v1/chat/completions` |

- New pure module `protocol.mjs`: `nativeProtocolOf(model)`, request/response translation
  between canonical (OpenAI) and Anthropic, `readAnthropicUsage`.
- `routeForModel` carries `protocol` + the native URL; a single `callUpstream()` builds
  the POST per protocol (`Authorization: Bearer` vs `x-api-key` +
  `anthropic-version: 2023-06-01`) and returns canonical JSON so `validCompletion`,
  `readUsage` and metering are unchanged.
- Thinking shaping (`withDefaultThinkingControls`) stays on the canonical body; translate
  once inside `callUpstream`.
- Add inbound `POST /v1/messages` (Anthropic) next to `/v1/chat/completions`.
- Preserve `cache_read_input_tokens` / `prompt_tokens_details.cached_tokens` in stored
  usage and headers; do not bill cached tokens as fresh input unless a cached-rate is
  added to `tariff.mjs`.
- Provider override via `protocolOverrides` in the deployment JSON, so ops flips a model
  without a code change.

## 4. Weave as a first-class upstream

- New `weave-upstream.mjs` mirroring `numes-upstream.mjs` (thin registry + direct route;
  token-billed by the router's own tariff, not upstream-cost metering).
- Key via operator file `/etc/llm-x402-direct/env.d/weave.env` as `WEAVE_API_KEY`
  (already auto-appended by `scripts/deploy.sh`); no deploy-script change.
- Route IDs: keep bare `claude-*`; map `-high` labels to the base id.
  Restores the live-dead `claude-opus-5-5-high` / `claude-sonnet-5-5-high` plus the
  retired ids, and adds the current Weave catalog.
- `deployment-direct.json`: add `weaveModelIds`; extend `modelIds`; add claude ids to
  `adaptiveThinkingModelIds`; **not** to `subscriptionModelIds` (they are `tokens` class).
- Prefer first-class over CLIProxyAPI: the key stays in `env.d`, ids stay reviewable in
  the deployment JSON, health stays per-model, tests stay in-repo.

## 5. Access tokens (already live)

Server-side everything exists: `api-keys.mjs` store, `/v1/internal/keys` (bearer-gated
CRUD), friend keys `nuri_sk_[0-9a-f]{48}` bypass settlement on `/v1/chat/completions`,
`/v1/auto/chat/completions`, and `/mcp`; invalid/revoked → `401` (fail closed).
On the box: `router-auth key add <name>|list|revoke <id>`.

Remaining work is small: a repo-local `bin/router-auth.mjs` for parity, and docs.

## 6. Website + docs

`public/index.html` is served by the router (`express.static`) at
`router.paymentrequired.com` and `router.nuri.com`; the only script is `public/site.mjs`
(no CDN, no CSP header). Add:

- a "How it works" section: discovery, prepare → meter → exact invoice → settle, the two
  free reads, the three rails, MCP surface, honest limits, and the three billing classes
  with the access matrix;
- a Mermaid architecture diagram, **pre-rendered to a static SVG** (no runtime Mermaid,
  no CDN, works with JS off), fenced source kept in a `<details>`;
- a prominent GitHub link in the hero and footer;
- canonical + Open Graph/Twitter meta (no `og:image` until a real asset exists);
- README section + CHANGELOG entry.

## 7. Deploy

Source of truth is git → GitHub Actions (`deploy.yml`, self-hosted `router-vps`), never
hand-edited containers (read-only rootfs, rebuilt every deploy). Only
`/etc/llm-x402-direct/env.d/*.env`, `/opt/cliproxyapi/config.yaml`, the `/state` mount and
nginx survive a deploy. Rollback = re-run the workflow on the previous SHA.

## Slices (each: code + tests + CHANGELOG, no deploy until green)

| # | Slice | Acceptance |
| --- | --- | --- |
| 0 | This plan doc | merged |
| 1 | Billing classes: `x402ModelIds` config, three-valued `upstreamBillingOf`, availability on `?all=1` | catalog shows `upstream_billing` + `availability`; config validated; tests green |
| 2 | Free-path gate: `x402` class refuses bearer/free with `402` | friend key on an `x402` model → 402; subscription/tokens unchanged |
| 3 | On-demand subscription probes (exclude from sweep, startup probe, lazy refresh, long stale) | no timer probe for subscription; still listed; dead model hides |
| 4 | Weave upstream (module + env + config + aliases + tests) | `claude-*` healthy and served; free + paid both answer |
| 5 | Native protocol `protocol.mjs` + `callUpstream` + inbound `/v1/messages` | minimax/claude use Anthropic upstream; glm/kimi unchanged; cache/thinking preserved |
| 6 | x402 pass-through: detect upstream 402, relay challenge, no operator float | x402 model always sellable; free access 402 |
| 7 | Durable worker: alerts + config quarantine | model down/quota-empty alerts; quarantine survives deploy |
| 8 | Website + README + CHANGELOG | diagram, GitHub link, share meta, tests green |

## Open decisions

- Slice 3 lazy-probe latency: acceptable to add one `max_tokens:1` probe to the first
  request for a stale `subscription` model, or prefer optimistic listing + hide on first
  real failure?
- Slice 6 relay details: forward the upstream `402`/`WWW-Authenticate`/`PAYMENT-REQUIRED`
  verbatim, or re-wrap in the router's own challenge pointing at the upstream resource?
