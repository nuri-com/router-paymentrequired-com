# Promptlog

## 2026-11-10 — emino

- **Choice:** “both local harnesses and router cleanup, implement+PR+live deploy”; PR #36 merged as `7f50b07`, release `live-2026-11-10-7f50b07`. — https://github.com/nuri-com/router-paymentrequired-com/pull/36
- **Ziel:** Nur die vier nachweislich toten Free-IDs entfernen; Gemma-Free und alle Paid-IDs behalten; GPU-internen Katalog bei Off ausblenden und bei On mit `on_demand` listen. — `68ff36d`
- **Regel:** Neuer Worktree von Live-Linie `05622ae`, Live-Vorfahre `9b0fc69` und `live..base` zuerst prüfen; historische Evidence, Tarife, Orbs, Payments und Provider-Credentials unverändert; keine lokalen Tests wegen Cloud-only, Ready-PR ohne Merge/Deploy. — emino (direkt)

## 2026-11-09 — emino

- **Ziel:** „record the live router release and correct the expert-empty docs with tag and GitHub release" — Release `live-2026-11-09-9b0fc69` in CHANGELOG/PROMPTLOG/README festhalten, den irreführenden `expertModelIds`-Kommentar korrigieren, Tag und GitHub-Release setzen.
- **Regel:** Docs-Branch exakt ab dem deployed Commit `9b0fc69`, Tag annotiert auf `9b0fc69` (nicht auf den Docs-Head), Release `--latest`, PR gegen die Live-Linie, volle `npm test`, kein Deploy, keine Subagenten.

## 2026-11-09 — emino

- **Ziel:** Claude stilllegen und dasselbe Release wie PR #33 vorbereiten — „Remove the four dead Claude models safely from the abliterated release and prove the 17-paid-model catalog."
- **Regel:** Eigener Worktree exakt ab `541bd09`, nichts resetten/mergen/forcen, die drei neuen abliterierten IDs + freie Liste + Tarife unverändert, `expertModelIds` → `['k3.1-pro']`, tote Katalogkonfiguration mit entfernen, Ursache und Rückbauweg dokumentieren, Assertion gegen jedes `claude-*`, volle Tests + Negativkontrolle, PR ohne Deploy.

## 2026-10-30 — emino

- **Ziel:** „add the other abliterated models from allmodels please to router" + „go" — die drei in der Live-Probe bewiesenen IDs auf Live-Basis `1690130`.
- **Regel:** Nur aus `1690130` bauen, kein Default-Modell/Orbs/Expert ändern, Tarif kostenbewusst wie deepseek, PR ohne Deploy/Merge.

## 2026-10-28 — emino

- **Ziel:** Daybreak und alle ChatGPT/Codex-backed Modelle aus Router und lokalem Hermes entfernen. — Live-Basis `30baaf8`, emino (direkt)
- **Deployment & Hermes:** Review ohne Blocker; PR #31 erstellt; exact Commit `1690130` via `cutover-orbs.sh` auf VPS deployed (Rollback: `llm-x402-direct-rollback-20261028T121759Z`); Hermes Config/Cron/Fallback/Compression bereinigt.

## 2026-10-12 — emino

- **Ziel:** Router und lokales Hermes auf das neue Muse Wonder updaten, Muse Spark 1.3 abschalten. — `67a1174`
- **Frage:** Hat der Router ein eigenes Repo, und gibt es zu jedem Stand Release Notes? Antwort: ja, Repo `nuri-com/router-paymentrequired-com`. Releases fehlten seit 2026-09-27, wurden nachgezogen. — `67a1174`

## 2026-10-06 — emino

- **Ziel:** Orbs vernünftig online deployen, mit dem eigenen Bearer gratis und mit x402 für alle anderen. — `de28b5e`
- **Frage:** Einem Orb sagen können: nutz Modell x und MCP y und tue z. Antwort: Modell und Aufgabe ja, MCP noch nicht (Image ohne `mcp`-Paket, kein Netz zum MCP-Server). — `de28b5e`
- **Regel:** Geld-Pfad-Review der Orbs (3×P1, P2, P3) auf beiden Orbs-Branches fixen, mit Tests, ohne Deploy. — `e8fe1b2`
- **Regel:** Orbs unter router.paymentrequired.com: öffentlich x402-gegated, mit meinem Bearer gratis, Rechenlast bleibt auf der Agent-Box. — `6401703`, `0d40f8b`
- **Regel:** Orbs auch mit x402 gaten, mit meinem Bearer gratis und praktisch ohne Limit (500 Schritte). — `1ee3214`, https://github.com/nuri-com/router-paymentrequired-com/pull/26
- **Frage:** Orbs gehören unter router.paymentrequired.com. — https://github.com/nuri-com/router-paymentrequired-com/pull/18
- **Ziel:** Orbs öffentlich machen, damit Leute sie testen können. — `8769222`

## 2026-10-05 — emino

- "check router.paymentrequired.com, fix die models, warum geht der schon wieder nicht" — `77a5713`, `fc5c3ec`, `ad6c41c`
- **Regel:** Änderungen auf dem Server 100% auf GitHub, mit CHANGELOG + /logs-update. — `feat/sonnet-5-5` gepusht, `fix/probe-budget`
- Sucht Kolibri (Aleph Alpha) im LLM Gateway: nicht im Router, nicht auf llmgateway.io, nicht auf OpenRouter. — emino (direkt)

## 2026-09-20 — emino

- "add stepfun.ai here in hermes and also to my router.paymentrequired.com" — Key XcAc…F2x (Subscription, /step_plan/v1).


Sammlung aller dauerhaften Aussagen, wer sie gesagt hat, destilliert auf ~10 Wörter / 2–3 Bullets. Log, kein deduplizierter Regelsatz — alte Einträge bleiben, Widerrufe kriegen eine neue Zeile.

## 2026-09-18 — emino

- **Regel:** Version + Timestamp + wer auf ALLEM (README, CHANGELOG, Release Notes, Website, App-Health). — `b46b686`
- **Regel:** App `/healthz` liefert `version` + `built_at` + `built_by` + `revision`. — `b46b686`
- **Regel:** echter 429 vom Upstream blendet Modell sofort aus — nicht erst beim 5-Min-Probe. — `ae98cda`
- **Regel:** Modell das 429 wirft darf gar nicht erst anschreibbar sein. — `ae98cda`
- **Modell:** README + CHANGELOG + PROMPTLOG — 3 Dateien, nie mehr.
- **Regel:** docs nach JEDER Session automatisch syncen (Skill `/logs-update`).
- **Regel:** immer fragen wer spricht, sonst keine saubere Promptlog-Quelle.
- **Regel:** README = perfekte llms.txt — Mermaid-Architektur, Bausteine+Pfade, Flows/Journeys.
- **Regel:** Promptlog = Sammlung aller Prompts, ~10 Wörter / 2–3 Bullets, mit Datum + wer.
- **Mach nicht:** mehrere Hermes-Provider auf denselben Pool zeigen lassen (Auto-Switchen). — `321ba32`
- **Mach nicht:** Free Endpoint (`/v1/internal`) mit Limits belegen — bleibt 1:1 OpenRouter. — `321ba32`
- **Immer:** `/v1/models` nur Modelle mit live Credit listen, warn/down ausblenden. — `321ba32`
- **Immer:** reasoning_content → content mergen (buffered + stream), sonst leere Reasoning-Antworten. — `321ba32`
- **WIDERRUFEN:** kein reasoning_content→content-Merge — Denkprozess wurde als Antwort sichtbar, reines Passthrough. — `b46b686`
- **Bezahlt-Pfad behält Limits** (20kb/16-Messages/512-Token), nie aufheben. — `321ba32`
- **Router = ein Endpoint**, keine Duplikate im Hermes-Selector. — `321ba32`
- **context_length + probeTimeoutMs(60s)** korrekt durchreichen, sonst probe-down/falsch DOWN. — `321ba32`
