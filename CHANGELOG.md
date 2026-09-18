## 2026-09-18 — OpenRouter-Parity Free Endpoint, Streaming, Credit Filter
- `321ba32` Free Endpoint (`/v1/internal`) jetzt 1:1 OpenRouter: echtes SSE-Streaming, 100mb Body, keine Feld-/Token-/Message-Limits
- `321ba32` Reasoning-Merge: `reasoning_content` → `content` (buffered + stream), behebt leere Atria-Antworten
- `321ba32` `/v1/models` + `/v1/internal/models` zeigen nur Modelle mit live Credit (Hintergrund-Prober, 5-min Intervall)
- `321ba32` Katalog auf 19 Modelle erweitert (alle CPA-Modelle inkl. gemini flash-lite, claude-opus-thinking, gemini-pro-agent)
- `321ba32` `context_length` pro Modell in `/v1/models`, Hermes probt nicht mehr auf 256k herunter
- `321ba32` `probeTimeoutMs` (60s) durchgereicht — vorher fiel der Probe nach 8s um und meldete fälschlich DOWN

## 2026-09-18 — Credit-Probe Health Catalog + Interner Bearer
- `0f07e2c` Credit-Health-Catalog (Probe pro Modell, max_tokens:1, `reasoning_effort:low`), interner Bearer-Endpoint `/internal/health/credits`
- `0f07e2c` Per-Model-Tarife (beta-2), exact-after-answer Billing auf Base mainnet
