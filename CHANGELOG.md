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
