# Promptlog

Sammlung aller dauerhaften Emin-Aussagen, runtergebrochen auf ~10 Wörter / 2–3 Bullets. Log, kein deduplizierter Regelsatz — alte Einträge bleiben, Widerrufe kriegen eine neue Zeile.

## 2026-09-18

- **Modell:** README + CHANGELOG + PROMPTLOG — 3 Dateien, nie mehr. — Emin
- **Regel:** docs nach JEDER Session automatisch syncen, nicht auf Zuruf warten. — Emin
- **Regel:** Promptlog = Sammlung aller Prompts, auf ~10 Wörter runtergebrochen. — Emin
- **Regel:** Promptlog ist "vielleicht besser als memory". — Emin
- **Mach nicht:** mehrere Hermes-Provider auf denselben Pool zeigen lassen (Auto-Switchen). — `321ba32`
- **Mach nicht:** Free Endpoint (`/v1/internal`) mit Limits belegen — bleibt 1:1 OpenRouter. — `321ba32`
- **Immer:** `/v1/models` nur Modelle mit live Credit listen, warn/down ausblenden. — `321ba32`
- **Immer:** reasoning_content → content mergen (buffered + stream), sonst leere Reasoning-Antworten. — `321ba32`
- **Bezahlt-Pfad behält Limits** (20kb/16-Messages/512-Token), nie aufheben. — `321ba32`
- **Router = ein Endpoint**, keine Duplikate im Hermes-Selector. — `321ba32`
- **context_length + probeTimeoutMs(60s)** korrekt durchreichen, sonst probe-down/falsch DOWN. — `321ba32`
