## 2026-10-05 — [RELEASE] v0.3.0 Probe-Budget (Katalog 34 → 35 paid, 0 free sichtbar wegen OpenRouter-Tageslimit) — emino

```mermaid
flowchart LR
  T[Sweep alle 60s] --> D{probeDue?}
  D -- paid ok 4min --> P[Probe]
  D -- paid failed 15min --> P
  D -- free 60min --> P
  D -- nicht fällig --> S[skip]
```

- `77a5713` Ursache „Router geht wieder nicht“: Hintergrund-Prober testete alle 66 IDs jede Minute (~2280 CPA-Calls/h; OpenRouter-Free 20×1440 = 28.800/Tag gegen 1000/Tag Account-Cap). Free-Tier war nach ~50 min tot, jeden Tag. Jetzt nur fällige Modelle: paid ok alle 4 min, paid failed alle 15 min, free stündlich, free-stale 75 min. Gemessen: 38 → 9 CPA-Calls/min.
- `77a5713` `z-ai/glm-5.2:free` entfernt (OpenRouter 404 „unavailable for free“).
- `fc5c3ec` 5 weitere tote Free-IDs entfernt (deepseek-v4-flash-0731, ling-3.0-flash-fin, ling-3.0-flash-vl, nex-n2.5-mini, nex-n2.5-pro: alle 404). Free 20 → 14.
- `ad6c41c` `catalog.probe()` gab `answerable`/`thinkingConsuming` nicht an `probeModel` weiter. `claude-haiku-4-5-20251001` bekam 1-Token-`reasoning_effort`-Probe → CPA `thinking.budget_tokens<1024` → 400 → flappte aus `/v1/models`. Fix + Haiku in `answerableModelIds`. 211 Tests grün.
- Bewusst NICHT im Katalog (Upstream-Grund, kein Code-Bug): Gemini 3.x/pro-agent (Antigravity `eminhenri@gmail.com` quota cooldown ~70h), zai-glm-* (Z.ai Coding-Plan quota, ~12 min Fenster), deepseek-chat/-reasoner (DeepSeek `Insufficient Balance`), 14 OpenRouter `:free` (Tageslimit 1000 erschöpft, Reset 00:00 UTC).
- Deploy: router.paymentrequired.com (hermes-vps 46.225.27.102, Docker `llm-x402-direct:ad6c41c`, Port 8404). Rollback: `llm-x402-direct-rollback-20261005T143217Z` (Image `7d5df64`). Proofs: healthz revision ad6c41c, unpaid 402, `/v1/internal` claude-opus-5-5 + haiku → `ROUTER-OK`, Katalog 35 stabil über 2 Sweeps.
- Git-Drift behoben: Live-Commit `7d5df64` lag auf keinem GitHub-Branch → `feat/sonnet-5-5` gepusht. Live-Linie (48 Commits) und `main` (40 Commits) divergieren mit 12 Konfliktdateien — Merge offen.

## 2026-09-20 — StepFun-Upstream + Katalog-Cap 40 — emino
- `223c2ec` StepFun (Subscription, api.stepfun.ai/step_plan/v1) als CPA openai-compatibility Upstream; 4 Chat-Modelle live: step-3.5-flash, step-3.5-flash-2603, step-3.7-flash, step-5-preview. Bare /v1 antwortet quota_exceeded — nur /step_plan/v1 nutzbar.
- `223c2ec` normalizeModelIds Cap 32 → 40 (Katalog jetzt 36 paid + 20 free).
- `223c2ec` classifyProbe: 2xx + finish_reason=length + completion_tokens>0 = healthy — Reasoning-Modelle (StepFun) liefern bei max_tokens:1-Probes leeren content, Token-Usage beweist Credit. +1 Test (140 grün).
- Fix: .dockerignore whitelistet jetzt *.mjs — die alte Liste ließ postpriced.mjs weg, Container crashte mit ERR_MODULE_NOT_FOUND.
- Deploy: router.paymentrequired.com (hermes-vps 46.225.27.102, Docker llm-x402-direct:stepfun-36c). Rollback-Handle: llm-x402-direct-rollback-stepfun (health-501d582). Proofs: healthz ok, unpaid 402, /v1/internal step-5-preview → OK, öffentlicher Katalog listet alle 4.

## 2026-09-18 — Live-Feedback: echter 429 blendet Modell sofort aus dem Katalog
- `ae98cda` Free+Paid-Pfad reklassifizieren non-2xx Upstream sofort in den Health-Katalog (nicht erst beim 5-Min-Probe). Gemini-RPM-Limit flattert schneller als der Prober (1 Token, seriell) es sieht — Modell stand als ok, echter Request bekam 429, Hermes fiel auf Fallback. Jetzt verschwindet es sofort. Deploy: router.paymentrequired.com (yardimci 46.225.27.102, Docker llm-x402-direct:livefeed3, revision cpa-8317-livefeed3).
- `ae98cda` classifyProbe erkennt numerischen `code:429` capacity-exhausted als quota_unknown (warn). +2 Tests (Shape + Live-Feedback entfernt Modell aus servable).

## 2026-09-18 — [RELEASE] v0.3.0 — emino
- `b46b686` Version + built_at + built_by auf `/healthz` (aus package.json + Env). Deploy: router.paymentrequired.com (yardimci 46.225.27.102, Docker llm-x402-direct:versioned, revision cpa-8317-versioned).

## 2026-09-18 — reasoning_content-Merge entfernt (Denkprozess war als Antwort sichtbar)
- `b46b686` Merge in allen drei Pfaden (buffered/stream/paid) entfernt — reines Passthrough. Atria zeigte sonst Chain-of-Thought ("The", "ed", "Analyze the Request") als Antwort.
- `b46b686` servable(): expiry erzwingt kein Sichtbar mehr — nur severity entscheidet. Vorher: 60s TTL → fast alles "expired" → warn/down-Modelle leckten in den Katalog.

## 2026-09-18 — [DECISION] 3-Datei-Modell + /log-update Skill
- `285d084` README als llms.txt (Mermaid-Architektur, Bausteine+Pfade, Flows/Journeys); PROMPTLOG mit "wer spricht" (emino). Verworfen: 4 Dateien (DECISIONS/RELEASE_NOTES separat) und PROJECT_MEMORY statt PROMPTLOG.
- `2ea53e9` PROJECT_MEMORY → PROMPTLOG (Emin's Prompts destilliert), 3-Datei-Modell.
- `18e3d76` 3-File-Modell: CHANGELOG (Log) + PROJECT_MEMORY (Regeln), DECISIONS/RELEASE_NOTES gestrichen.

## 2026-09-18 — [RELEASE] v0.2.0
- `321ba32` Free Endpoint 1:1 OpenRouter (echtes Streaming, 100mb, keine Limits), Reasoning-Merge, Credit-Filter, 19-Modell-Katalog, context_length pro Modell. Deployed als `llm-x402-direct:final` auf yardimci.

## 2026-09-18 — [DECISION] /v1/models zeigt nur Modelle mit Credit
- `321ba32` nur `ok`-Modelle gelistet, warn/down (usage_limit, cooldown, forbidden) ausgeblendet. Hintergrund-Prober hält Katalog warm. Verworfen: nur `down` filtern (warn wäre weiter sichtbar).

## 2026-09-18 — [DECISION] Free Endpoint 1:1 OpenRouter, Bezahl-Pfad behält Limits
- `321ba32` Free Endpoint (`/v1/internal`) als eigener Router vor dem 20kb-Parser: Streaming, keine Feld-/Token-/Message-Limits. Bezahl-Pfad behält 20kb/16-Messages/512-Token als Schutz gegen unbezahlte Generationen. Verworfen: alle Limits überall aufheben.

## 2026-09-18 — [DECISION] Ein Endpoint statt fünf Duplikaten
- `321ba32` Provider muse-spark, atria, gemini-pro, codex, cliproxy gelöscht — nur `402 Router` (19 Modelle) bleibt. Verworfen: alle einzeln behalten (war die Chaos-Quelle, Auto-Switchen im Picker).

## 2026-09-18 — [DECISION] Reasoning-Modelle: reasoning_content → content
- `321ba32` Merge in beide Pfade (buffered + SSE-Stream). Atria lieferte `content=None` trotz Antwort. Verworfen: nur buffered mergen (Streaming wäre leer geblieben).

## 2026-09-18 — OpenRouter-Parity Free Endpoint, Streaming, Credit Filter
- `321ba32` Free Endpoint 1:1 OpenRouter: echtes SSE, 100mb, keine Limits
- `321ba32` reasoning_content → content (buffered + stream), Atria-Antworten nicht mehr leer
- `321ba32` Credit-Filter in `/v1/models` + `/v1/internal/models`
- `321ba32` 19-Modell-Katalog, context_length pro Modell
- `321ba32` probeTimeoutMs (60s) durchgereicht — vorher 8s-Probe, fälschlich DOWN

## 2026-09-18 — Credit-Probe Health Catalog + Interner Bearer
- `0f07e2c` Credit-Health-Catalog (Probe pro Modell, max_tokens:1, `reasoning_effort:low`), interner Bearer-Endpoint `/internal/health/credits`
- `0f07e2c` Per-Model-Tarife (beta-2), exact-after-answer Billing auf Base mainnet
