## v0.2.0 — 2026-09-18

- SHA: `321ba32` (deployed als Docker-Image `llm-x402-direct:final` auf yardimci, revision `cpa-8317-final`)
- **Was drin ist:**
  - Free Endpoint `/v1/internal` 1:1 OpenRouter: echtes SSE-Streaming, 100mb Body, keine Feld-/Token-/Message-Limits
  - Reasoning-Merge `reasoning_content` → `content` (buffered + stream) — Atria liefert jetzt Inhalt
  - Credit-Filter: `/v1/models` zeigt nur Modelle mit live Credit (Hintergrund-Prober, 5-min)
  - 19-Modell-Katalog (alle CPA-Modelle), `context_length` pro Modell
- **Was kaputt gehen kann:**
  - `CREDIT_PROBE_INTERVAL_MS` muss gesetzt sein (300000), sonst kein Hintergrund-Prober und der Filter bleibt fail-open
  - `gpt-5.6-luna` + `muse-spark-1.1` sind ohne Credit und werden nicht mehr gelistet (Reset bringt sie automatisch zurück)
  - Bezahl-Pfad unverändert (20kb/16-Messages/512-Token Limits bleiben)
