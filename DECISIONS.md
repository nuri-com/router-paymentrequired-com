## 2026-09-18 — Free Endpoint = 1:1 OpenRouter, Bezahl-Pfad behält Limits
- **Was:** Free Endpoint (`/v1/internal`, interner Bearer) als eigener Router VOR dem 20kb-Parser — echtes Streaming, keine Feld-/Token-/Message-Limits. Bezahl-Pfad (`/v1/chat/completions`) behält 20kb/16-Messages/512-Token als Schutz gegen unbezahlte Generationen.
- **Wer:** Emin
- **Warum:** Hermes nutzt den Free Endpoint und braucht Streaming + lange Kontexte. Die Limits waren nur für den x402-Bezahl-Pfad gedacht, blockierten aber auch den internen Zugang.
- **Stattdessen verworfen:** alle Limits überall aufheben — hätte die unbezahlte-Generations-Abwehr entfernt.
- **SHA:** `321ba32`

## 2026-09-18 — /v1/models zeigt nur Modelle mit Credit
- **Was:** Katalog-Filter über den Credit-Health-Prober: nur `ok`-Modelle werden gelistet, `warn`/`down` ausgeblendet. Hintergrund-Prober (CREDIT_PROBE_INTERVAL_MS) hält den Katalog warm.
- **Wer:** Emin
- **Warum:** "wenn es ohne Credit ist, sollte der Endpoint den gar nicht erst anzeigen" — Modell ohne Quota darf im Selector nicht auftauchen.
- **Stattdessen verworfen:** nur `down` filtern (warn = quota exhausted bleibt sichtbar) — hätte Modelle ohne Credit weiter angezeigt.
- **SHA:** `321ba32`

## 2026-09-18 — Ein Endpoint statt fünf Duplikaten in Hermes
- **Was:** Provider `muse-spark`, `atria`, `gemini-pro`, `codex`, `cliproxy` gelöscht. Nur `402 Router` (19 Modelle) bleibt. Fallback-Kette ohne den toten `muse-spark`.
- **Wer:** Emin
- **Warum:** fünf Provider zeigten auf denselben Pool → Picker bündelt nach URL → Auto-Switchen zwischen "Muse Spark" und "402 Router".
- **Stattdessen verworfen:** alle einzeln behalten — war die Chaos-Quelle.
- **SHA:** `321ba32` (Hermes-Config, nicht im Repo — Konvention gilt trotzdem)

## 2026-09-18 — Reasoning-Modelle: reasoning_content → content
- **Was:** Atria liefert Antwort in `reasoning_content`, `content` bleibt leer; Hermes liest nur `content`. Merge in beide Pfade (buffered + SSE-Stream).
- **Wer:** Emin
- **Warum:** Atria-Antworten kamen leer an (content=None), obwohl das Modell antwortete.
- **Stattdessen verworfen:** nur buffered mergen — Streaming wäre weiter leer geblieben.
- **SHA:** `321ba32`
