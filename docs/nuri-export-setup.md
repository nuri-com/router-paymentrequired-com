# Nuri Export — MCP + Coding Assistant Setup

Dieses Repo ist bereits das Export-Paket für einen zweiten "perfekten
Nuri"-Assistenten (MCP-Ops + Coding). Kein Secret ist im Git enthalten;
alles Sensible steht in `env.example` als Platzhalter-Liste.

## Was drin ist

- **SOUL.md** — Persona, Schreibstil, Gruppen-Regeln, Chat-Isolation.
  Direkt übernehmbar, ggf. Gruppen-/Nummern-Referenzen anpassen.
- **skills/productivity/nuri-*** — alle Nuri-MCP-Skills
  (`nuri-mcp`, `nuri-x402`, `nuri-wallet-mcp`, `nuri-wirex-mcp`,
  `nuri-agent-wallet`, `nuri-remit`, `nuri-arkade-debugging`,
  `nuri-daily-brief`, `nuri-agent-ready-check`).
- **skills/software-development/github*** — Coding-Workflow
  (PR-Lifecycle, Code Review, Issue-to-PR, TDD, systematic-debugging).
- **skills/autonomous-ai-agents/hermes-agent** — Hermes selbst
  konfigurieren/erweitern.
- **config.example.yaml** — Modell-Routing-Vorlage (402-Router als
  Default, Fallback-Provider, Alias-Modelle). Keine echten Keys.
- **env.example** — Liste der benötigten Env-Variablen (Namen only,
  keine Werte): `GITHUB_TOKEN`, `FAL_KEY`, `ORCA_API_KEY`,
  `ZAI_API_KEY`, `WHATSAPP_*`, etc.

## Setup auf dem neuen Hermes

1. Repo klonen (oder Skills-Ordner selektiv kopieren) in
   `$HERMES_HOME/skills/`.
2. `config.example.yaml` nach `config.yaml` kopieren, Modelle/Provider
   nach Bedarf anpassen (eigene Keys, nicht diese hier).
3. `env.example` als Checkliste nutzen, `.env` mit EIGENEN Secrets
   befüllen (niemals Werte aus diesem Repo/Chat übernehmen).
4. MCP-Server für `agent.nuri.com` (12 `nuri_*`-Tools) und
   `router.paymentrequired.com/mcp` neu registrieren — Zugangsdaten
   sind account-gebunden, nicht portabel zwischen Instanzen.
5. `hermes doctor` laufen lassen, danach `hermes model` zum Prüfen des
   aktiven Providers.

## Nicht mitgeliefert (bewusst)

- Keine API-Keys, Tokens oder Wallet-Adressen — jede Instanz braucht
  eigene Credentials.
- Keine Chat-/Session-Historie, kein `memories/`-Inhalt — Memory ist
  instanzspezifisch und wird nicht cross-portiert.
- Gruppen-/Kontakt-Referenzen in SOUL.md sind Beispiele aus der
  ursprünglichen Instanz und sollten für die neue Instanz ersetzt
  werden.
