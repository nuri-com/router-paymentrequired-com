# LLM x402 router

Payment router in front of a private LLM upstream. Two surfaces: a **paid x402 path** (exact-after-answer, Base mainnet) for external callers, and a **free internal path** (own bearer) that is a 1:1 OpenRouter-style passthrough for our own machines. Live at `https://router.paymentrequired.com`. Task history: `nuri-com/biletci`.

## Architektur

```mermaid
flowchart LR
  subgraph External
    A[Buyer / x402 client]
  end
  subgraph Internal
    H[Hermes / our machines]
  end
  A -->|PAYMENT-SIGNATURE| R
  H -->|INTERNAL_BEARER, free| R
  R[router<br/>postpriced.mjs] -->|loopback :8317| C[CPA CLIProxyAPI]
  C --> S[Subscriptions<br/>Gemini · Claude · Codex · Muse · Atria]
  R --> F[PayAI facilitator<br/>exact x402]
  R --> D[(SQLite state<br/>postpriced_invoices)]
```

- **Paid path** `/v1/chat/completions`: answer-first — generate → meter actual usage → exact 402 invoice → settle via PayAI → release answer. Hard limits (20kb/16 msgs/512 tokens) protect against unpaid generations.
- **Free path** `/v1/internal/chat/completions`: own bearer, real SSE streaming, 100mb, no limits. Never journals/settles/402.
- **Credit filter**: both `/v1/models` surfaces list only models whose probe reports live credit (`ok`); `warn`/`down` hidden until reset.

## Bausteine (Code-Navigation)

| Baustein | Datei | Rolle |
|---|---|---|
| Router-Kern | `postpriced.mjs` | exact-after-answer Billing, Free Endpoint, Katalog, Credit-Prober |
| Server/Validierung | `server.mjs` | `createApp`, `validateBody`, Netzwerk-Policies |
| Credit-Health | `credit-health.mjs` | Probe-Katalog (`/internal/health/credits`), `servable()` Filter |
| Metering | `metering.mjs` | usage → atomare USDC-Rechnung, `readUsage`, `billUsage` |
| Tarife | `tariff.mjs` | Per-Model-Raten (`billUsageForModel`, `tariffForModel`) |
| MCP | `mcp.mjs` | MCP-Tool `/mcp`, Paid-Tool |
| Deployment | `deployment-direct.json` | Base mainnet Config (seller, modelIds, upstream) |
| Checks | `check-unpaid.mjs`, `check-conversation.mjs` | Manuelle Endpoint-Proben |

## Flows

**Agent flow (Hermes → Modell):**
```mermaid
sequenceDiagram
  participant H as Hermes
  participant R as Router
  participant C as CPA
  H->>R: POST /v1/internal/chat/completions (stream)
  R->>C: POST /v1/chat/completions (loopback)
  C-->>R: SSE stream
  R-->>H: SSE stream (reasoning_content→content)
```

**User flow (bezahlt, x402):**
```mermaid
sequenceDiagram
  participant B as Buyer
  participant R as Router
  participant F as PayAI
  B->>R: POST /v1/chat/completions (kein Payment)
  R->>R: generiere Antwort, meter usage
  R-->>B: 402 + exakte Rechnung
  B->>F: settle (signierte Zahlung)
  F-->>R: settlement ok
  R-->>B: Antwort + Receipt
```

## Endpoints

| Route | Wer | Rolle |
|---|---|---|
| `GET /v1/models` | public | Credit-gefilterter Katalog + Tarife + `context_length` |
| `POST /v1/chat/completions` | external, paid | x402 exact-after-answer, harte Limits |
| `GET /v1/internal/models` | own bearer | Credit-gefilterter Katalog |
| `POST /v1/internal/chat/completions` | own bearer | frei, Streaming, keine Limits |
| `GET /internal/health/credits` | own bearer | Probe-Status pro Modell (`?probe=1` re-probt) |
| `GET /healthz` | public | Service-Status + Revision |

## Run

Node 22.22.3; deps gelockt in `package-lock.json`; Docker-Base per Digest gepinnt.

```sh
npm ci --ignore-scripts
npm test
node --env-file=.env server.mjs
```

Env: `UPSTREAM_KEY` (privater CPA-Key), `INTERNAL_BEARER` (Free-Path-Token), `PROBE_TIMEOUT_MS` (60000), `CREDIT_PROBE_INTERVAL_MS` (300000), `SPARK_WALLET_MNEMONIC` (Seller-Signing). Seller-Key in 1Password. `deployment-direct.json` = öffentliche Config. Caddy terminiert HTTPS. Upstream nur loopback.

## Logs & Doku

- `CHANGELOG.md` — chronologischer Log: Code-Änderungen, `[DECISION]`/`[RELEASE]`, SHA + Datum.
- `PROMPTLOG.md` — wer was gesagt hat, destilliert (~10 Wörter/Bullet), mit Quelle + Datum.
- `BILLING.md`, `PRODUCT.md`, `REVIEW.md` — Billing-Modell, Produktspec, Review-Notizen.

## Status

- Live: `https://router.paymentrequired.com` (Docker `llm-x402-direct`, yardimci `46.225.27.102`, Port 8404).
- Deployed SHA: `321ba32` (v0.2.0). 19 Modelle; 2 ohne Credit aktuell ausgeblendet.
