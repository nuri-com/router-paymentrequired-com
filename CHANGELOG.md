## 2026-10-28 — Review: x402-Retry und BOLT11-Betrag härtisiert, nicht deployed — emino

- `5b9e6cf` Definitiv abgelehnte Nonce darf mit identischer Signatur erneut settlen (`rejected` → `settlement_unknown`), statt 409 zu blockieren. Amountless BOLT11 wird am Adapter und am Quote verworfen. Regressionstests für beide Fälle; 251/251 grün.

## 2026-10-28 — [DECISION] L402 ausschließlich über Nuri Arkade, Spark verworfen — emino

- `4198040` Spark-SDK, Mnemonic und Config vollständig entfernt. `l402-issuer-arkade.mjs` ruft Nuris vorhandenen `/api/arkade/receive/invoice` auf; Router hält keinen Seed. Passkey bleibt Admin/Recovery/Claim, Receive-Grant nur inbound. Solver-Minimum und produktiver Invoice-Empfang bleiben Live-Gates.
- `4198040` Verifiziert: Clean-Install ohne Spark, 249/249 Tests, Mermaid + Negativkontrolle. Nicht deployed, keine echte Arkade-Invoice oder Zahlung.

## 2026-10-28 — [RELEASE] live-2026-10-28-1690130: ChatGPT/Codex-Modelle aus dem Router-Katalog entfernt — emino

- Deployed commit `1690130`: `gpt-6.1-sol` und `codex-auto-review` aus `modelIds` und Kontext-Tabelle entfernt; Daybreak war im Live-Katalog nicht vorhanden. Bezahlte konfigurierte IDs 20 → 18. ChatGPT-Fallback aus der Expert-Defaultliste sowie Website-/Dokumentationshinweise entfernt.
  Deploy: router.paymentrequired.com (46.225.27.102, Docker `llm-x402-direct:1690130`, Port 8404), 2026-10-28T12:18Z, vorher `30baaf8`. Cutover-Skript: Inflight-Gate leer, Watchdog gestoppt/gestartet, etwa 12 s Cutover-Fenster.
  Proof: `/healthz` revision `1690130`, `orbs: true`. Öffentlicher Chat ohne Bezahlung → 402; unbezahlte Orbs → 402, 50000 atomic. Entfernte Modelle (`gpt-6.1-sol`, `codex-auto-review`, `gpt-daybreak-blue-latest`) antworten mit HTTP 400. 18 bezahlte IDs im Katalog.
  Rollback-Handle: Container `llm-x402-direct-rollback-20261028T121759Z` (gestoppt), DB-Backup `state/before-1690130.sqlite`. PR: https://github.com/nuri-com/router-paymentrequired-com/pull/31.

## 2026-10-28 — Germany-Tendersuche mit x402 + L402/MPP, nicht deployed — emino

- `7458731` `POST /v1/tenders/search` bereitet ein Germany-JSON über Sell to State vor und verkauft es fix für 0,01 USDC auf Base oder gerundete Sats über L402/MPP. Eine SQLite-Quote verhindert Cross-Rail-Doppelzahlungen; UUIDv4-Recovery, Owner-Bypass, Spark-Issuer, Coinbase-Preis und Dark Mode ohne `SELLTOSTATE_API_KEY`. Keine täglichen E-Mail-Alerts.
- `7458731` Verifiziert: Clean-Install, 248/248 Tests, 2 Mermaid-Blöcke plus Negativkontrolle. Nicht verifiziert: Deploy, echte Sell-to-State-Abfrage mit Produktions-Key, echte x402-/Lightning-Zahlung. Basis: Live-SHA `1690130`.

## 2026-10-12 — [RELEASE] live-2026-10-12-67a1174: Muse Wonder 1.0 statt Muse Spark 1.3 — emino

- `67a1174` Katalog: `muse-wonder-1.0` + `muse-wonder-1.0-contributor` neu (Kontext 1048576), `muse-spark-1.3` + `muse-spark-1.3-contributor` entfernt. Orbs-Modelle: `mimo-v2.6-flash`, `muse-wonder-1.0`, `gpt-5.6-luna`. 4 Dateien, +8/-8. Tarif unverändert (Basis-Tarif, kein Override).
  Deploy: router.paymentrequired.com (46.225.27.102, Docker `llm-x402-direct:67a1174`, Port 8404), 2026-10-12T20:01Z, vorher `8d7dabb` (Live-`/app` md5-gleich mit git). Cutover-Skript: Gate leer, Watchdog gestoppt/gestartet, etwa 12 s ohne Router.
  Upstream: CPA 7.3.16 lädt `muse-wonder-*` aus `router-for-me/models` (Commit `e11df623`), nach `systemctl restart cliproxyapi`. Abo-Credential Meta (support@nuri.com).
  orbd (178.105.82.203): `ORB_PUBLIC_MODELS` auf `muse-wonder-1.0`, Backup `orbd.service.before-muse-wonder`.
  Proof: `npm test` 236/236 (Basis 236/236). `/healthz` revision `67a1174`. `/v1/internal`: beide Wonder-IDs antworten `WONDER-OK`, `muse-spark-1.3` → 404. Öffentlicher Chat ohne Zahlung → 402. Unbezahlte Orbs → 402, 50000 atomic. `/v1/models`: 26 IDs inkl. beider Wonder-IDs.
  Rollback: Container `llm-x402-direct-rollback-20261012T200141Z` (gestoppt), DB-Kopie `state/before-67a1174.sqlite`.

## 2026-10-06 — Abliteration-Upstream auf der Live-Linie (`8d7dabb`), live — emino

- `b804916` `abliterated-model-large-v2` über eigenen abliteration.ai-Upstream (`abliteratedModelIds`, `ABLITERATED_API_KEY` aus Env).
- `8d7dabb` Merge auf die Live-Linie (Orbs) und Durchreichen der `createApp`-Argumente. Deploy: router.paymentrequired.com, Docker `llm-x402-direct:8d7dabb`, 2026-10-06T14:55Z. (Nachgetragen am 2026-10-12.)

## 2026-10-06 — Paid orbs are live on router.paymentrequired.com (`de28b5e`)

- `de28b5e` Deployed to `46.225.27.102` at 2026-10-06T04:41Z; previous revision `ad6c41c` (the live line, byte-identical to the container that ran before, 43 files md5-checked). Cutover by script (flock on `deploy.lock`, watchdog timer stopped and restarted by trap, in-flight and GPU gate, SQLite online backup with integrity check): about 12 s without a router. Env for the new container is rebuilt from the old one plus `ORBD_URL`; no secret is in git.
  Proof from the public domain (not loopback): `/healthz` reports `revision de28b5e` and `orbs true`; three unpaid `POST /v1/orbs` answer 402 with a 12-network challenge, every entry 50000 atomic USDC to the one seller address, and the orbd row count stayed 246 (no compute for unpaid calls); the owner route created an orb through router and orbd and it answered `ROUTER_ORB_OK`; the per-orb token route answers 200 for the right token and 404 for no token, a wrong token, `?token=` and the owner bearer; `/v1/internal` completions still work; public paid chat is still 402. All 35 paid models are in `/v1/models` before and after; three `:free` models are absent because their live probes fail upstream (Nvidia ResourceExhausted and overload, one 429), which is the availability filter doing its job.
  Rollback: container `llm-x402-direct-rollback-20261006T044129Z` (stopped), database copy `state/before-de28b5e.sqlite`.
  Not proven: a real paid orb (needs one 0.05 USDC Circle Gateway payment and the owner's OK) and whether a rejected Gateway settlement is visible synchronously.

## 2026-10-06 — Orbs gate: money-path review fixes (3×P1, P2, P3a-e), not deployed — emino
- `e8fe1b2` P1-2: antwortet orbd 200 mit gültiger `orb_id`, aber kaputtem Token/falschem Modell/ttl/max_calls, killt der Router den Orb (DELETE mit Owner-Bearer) bevor er ablehnt; kein Settle. Timeout/verlorene Antwort: Journal `unpaid_error` + Vermerk `orbd_create: outcome_unknown` in der Spalte `receipt` (kein Schema-Change); der Orb läuft max. ttl (600 s) / 100 Schritte aus.
- `e8fe1b2` P1-3: `guard` fängt Fehler nach dem Settle (Journal-Read, Antwort) ab → 503 `settlement_unknown` mit requestId, nie roher 500, nie unhandled rejection; keine internen Fehlertexte in der Antwort.
- `e8fe1b2` P2: vor dem Create `GET /healthz` (Owner-Bearer); `counts.queued >= orbs.maxQueued` (neu, Default 4, in `deployment-direct.json`) oder healthz kaputt → 503 `orbs_busy`, `Retry-After: 120`, kein Create, kein Settle, Journal `unpaid_error`.
- `e8fe1b2` P3: `?token=` entfernt (nur `Authorization: Bearer`); Kill-Fehler nach abgelehntem Settle → `payment_rejected_kill_failed`; `receipt.amount` wird geprüft, wenn vorhanden; `X-Orb-Public` entfernt (orbd ist bearer-only); orbd-Antworten max. 1 MB.
- Verified: `npm test` 236/236 (vorher 224/224). Die 12 neuen Tests schlagen gegen den alten Gate-Code fehl (14 not ok inkl. 3 angepasster). Nicht verifiziert: kein bezahlter Orb, nichts deployed.

## 2026-10-06 — Paid orbs transplanted onto the live line (ad6c41c), not deployed — emino
- `0d40f8b` `orbs-gate.mjs` + 12 Tests unverändert aus PR #26 (`6401703`): `POST /v1/orbs` fix 0.05 USDC über Circle Gateway (x402 v2 exact, GatewayWalletBatched). Unsigned → 402, kein orbd-Call. Nach verify: Orb mit Owner-Bearer und `max_calls: 100`, dann settle; orbd-Fehler settlet nichts, abgelehntes Settlement killt den Orb. Status/Result/Delete nur mit Per-Orb-Token (falsch → 404). `/v1/internal/orbs*` = Owner-Route. +1 Test: Orbs aus → 404; Orbs an → unsigned POST 402, null orbd-Calls, kein verify/settle.
- `0d40f8b` server.mjs/postpriced.mjs: nur die Orbs-Hunks. Orbs werden nur gemountet, wenn `ORBD_URL` und `INTERNAL_BEARER` beide gesetzt sind (Env, nie Git), sonst Log `orbs: disabled`. Mount vor `/v1/internal` und dem 100mb-Parser. `/healthz` bekommt `orbs: true` nur wenn an.
- `993e60d` `deployment-direct.json`: nur Block `orbs` (0.05, mimo-v2.6-flash / muse-spark-1.3 / gpt-5.6-luna, 600 s, 100 Schritte). Live-Katalog unverändert (Sonnet 5.5, GPU, probe-budget).
- `d0928ad` `public/llms.txt`: Orbs-Endpunkte; nur Host router.paymentrequired.com, kein Trial-Host.
- `b122981` `orbs/` (orbd-Quellen, Smoke, Evidence) für die Akte, nicht im Router-Image.
- Verified: `npm test` 224/224 (Basis ad6c41c 211/211, Failure-Set leer vorher und nachher). Nicht verifiziert: kein bezahlter Orb, nichts deployed.

## 2026-10-06 — [DECISION] Paid orbs use the fixed-price Gateway rail, not the after-answer rail
- `6401703` Der After-Answer-Rail arbeitet zuerst und rechnet danach ab; ein unsigned Call würde einen Sandbox-Lauf für niemanden starten. Der Gateway-Rail beantwortet unsigned Calls nur mit 402, der Orb entsteht zwischen verify und settle. Verworfen: Orbs auf der Router-Box; ein neues Zahlprotokoll.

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
