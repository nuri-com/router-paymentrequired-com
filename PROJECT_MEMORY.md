# Project Memory

Aktive Regeln für dieses Repo. Kein Log (siehe CHANGELOG.md) — das hier gilt JETZT, bis Emin es ändert.

## Regeln (aktiv)

- **Immer:** Docs nach jeder Session mit SHA + Datum syncen (versioned-docs). — Ursprung: `321ba32` (2026-09-18)
- **Immer:** `/v1/models` nur Modelle mit live Credit listen, warn/down ausblenden. — Ursprung: `321ba32` (2026-09-18)
- **Mach nicht:** mehrere Hermes-Provider auf denselben Pool zeigen lassen (Duplikate → Auto-Switchen). — Ursprung: `321ba32` (2026-09-18)
- **Mach nicht:** Free Endpoint (`/v1/internal`) mit Limits belegen — er bleibt 1:1 OpenRouter (Streaming, keine Feld-/Token-/Message-Limits). — Ursprung: `321ba32` (2026-09-18)
- **Bezahlt-Pfad behält Limits:** 20kb/16-Messages/512-Token als Schutz gegen unbezahlte Generationen, nie aufheben. — Ursprung: `321ba32` (2026-09-18)
- **Immer:** reasoning_content → content mergen (buffered + stream), sonst liefern Reasoning-Modelle leere Antworten. — Ursprung: `321ba32` (2026-09-18)
- **Immer:** `context_length` pro Modell in `/v1/models` ausliefern, sonst probt Hermes auf 256k herunter. — Ursprung: `321ba32` (2026-09-18)
- **Immer:** `probeTimeoutMs` (60s) bis zum Probe durchreichen, sonst fällt er nach 8s um. — Ursprung: `321ba32` (2026-09-18)

## Zurueckgezogen

- _(keine)_
