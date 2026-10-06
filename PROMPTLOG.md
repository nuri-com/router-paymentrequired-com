# Promptlog

Who said what, distilled. Newest first, grouped by date then person. Every line carries a SHA or a PR link; `(direkt)` marks a pure spoken instruction with no code behind it.

## 2026-10-06 — emino

- **Regel:** Geld-Pfad-Review der Orbs (3×P1, P2, P3) auf beiden Orbs-Branches fixen, mit Tests, ohne Deploy. — 40cc901
- **Regel:** Orbs unter router.paymentrequired.com: öffentlich x402-gegated, mit meinem Bearer gratis, Rechenlast bleibt auf der Agent-Box. — 6401703
- **Frage:** Welches Harness läuft in den Orbs, und wie testet man MCP-Tools darin? Antwort: Hermes Agent 0.15.2 (`hermes -z`); MCP braucht ein Gateway zur Sandbox-MCP, noch nicht gebaut. — 4925d1ec
- **Ziel:** Orbs für sich selbst benutzen, um den MCP und den Dispatcher besser zu bauen: zwei Reviews und die Fixes liefen als Orbs. — 4925d1ec
- **Regel:** die Orb-Seite im Solarized-Theme, nicht in eigenen Farben. — 1ee32145
- **Regel:** Orbs auch mit x402 gaten, mit meinem Bearer gratis und praktisch ohne Limit (500 Schritte). — 1ee32145 (x402-Gate in Arbeit, siehe PR #18)
- **Ziel:** Orbs selbst benutzen, um Hermes und den MCP besser zu bauen. — 1ee32145
- **Frage:** Orbs gehören unter router.paymentrequired.com. — https://github.com/nuri-com/router-paymentrequired-com/pull/18
- **Ziel:** Orbs öffentlich machen, damit Leute sie testen können. — 8769222a
- **Regel:** nach dem Test alles updaten, nochmal testen, auch alle Modelle. — 8769222a
- **Regel:** /logs-update inklusive der Website und llms.txt. — 8769222a
- **Modell:** die Modellwahl pro Orb ist frei; Default step-5, nicht gpt-6. — 8769222a
- **Regel:** Orbs vom Chat aus delegieren, so viele wie möglich in der Cloud. — direkt (noch nicht gebaut, siehe `orbs/README.md` Not built)

## 2026-09-22 — emino

- **Konzept:** Orbs = isolierte Hermes-CLI-Sessions, dispatchbar, neben dem Router, ohne Memory. — https://github.com/nuri-com/router-paymentrequired-com/pull/18
- **Ort:** die phoneuseagent-Box nehmen, dort alles platt machen, dann Orbs installieren. — direkt (Box-Cleanup, kein Repo-Commit)
- **Wunsch:** später ein starker Browser-Orb mit Jev, Mobile und Desktop, vor allem für app.nuri.com. — direkt (nicht gebaut)
