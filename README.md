# Nuri Router – so funktioniert der Dienst

**Nuri verbindet einen KI-Client mit einem Modell und wickelt bei Bedarf die Bezahlung ab.**
Du kannst einen Experten fragen, ein bestimmtes Modell auswählen oder den experimentellen GPU-Dienst verwenden. Dafür ist Pi nicht erforderlich.

[Website](https://router.paymentrequired.com/) · [Modellkatalog](https://router.paymentrequired.com/v1/models) · [MCP](https://router.paymentrequired.com/mcp) · [Agent-Anleitung](https://router.paymentrequired.com/llms.txt)

**Dokumentations- und Security-Review: 29. September 2026. Anwendungsversion: `0.3.0`.**
Diese README beschreibt den geprüften Router-Code. Sie ist kein Sicherheitszertifikat und keine Verfügbarkeitsgarantie. Das Repository bleibt bis zur ausdrücklichen Freigabe privat. Es wurde keine Open-Source-Lizenz gewählt.

## In einer Minute

1. **Dein Client stellt eine Frage.** Der Router leitet sie an einen Modellanbieter oder an eine temporäre GPU weiter.
2. **Mit einem freigegebenen Tester-Key sind Experten- und GPU-Fragen für den Aufrufer kostenlos.** Die Anbieter- beziehungsweise GPU-Kosten trägt trotzdem der Betreiber.
3. **Ohne diesen Key wird zuerst eine Antwort erzeugt und zurückgehalten.** Deine Wallet erhält eine Rechnung über die tatsächlich gemeldeten Tokens. Erst nach bestätigter Zahlung bekommst du die Antwort.
4. **Die GPU läuft nicht dauerhaft.** Sie wird bei erlaubten Anfragen gestartet und nach Inaktivität gelöscht. Ein manuelles Off verbietet weitere Starts.
5. **Du kannst Code und Nachweise prüfen.** Die Quellen sind nach Aufgaben zugeordnet; ein lokaler Prüfer vergleicht 43 Dateien mit einer dokumentierten Beobachtung des laufenden Containers.

### Direkt zum passenden Abschnitt

- [Architektur: Was läuft wo?](#architektur-was-lauft-wo)
- [Benutzung und Zugriffsrechte](#benutzung-und-zugriffsrechte)
- [Bezahlung: vom Auftrag bis zur Antwort](#bezahlung-vom-auftrag-bis-zur-antwort)
- [GPU: Start, Fortschritt und Löschung](#gpu-start-fortschritt-und-loschung)
- [Security-Review und Veröffentlichung](#security-review-und-veroffentlichung)

<a id="architektur-was-lauft-wo"></a>
## Architektur: Was läuft wo?

```mermaid
flowchart TB
    subgraph Device["Dein Gerät"]
        Client["MCP- oder HTTP-Client"]
        Wallet["Optionale Wallet: signiert lokal"]
    end
    subgraph VPS["Router-Server: router.paymentrequired.com"]
        TLS["HTTPS-Front-End"]
        Router["Node.js-Router im Docker-Container"]
        Journal[("SQLite: Antworten, Rechnungen, GPU-Zustand")]
        Gateway["Privates Provider-Gateway: Loopback 8317"]
    end
    subgraph External["Externe Dienste"]
        Providers["Modellanbieter, Kimi, OpenRouter"]
        Vast["Vast Serverless: Bereitstellung und Routing"]
        GPU["Temporärer vLLM-Worker mit Modellgewichten"]
        PayAI["PayAI: Verifikation und Settlement"]
        Base["Base: USDC-Zahlung"]
    end
    Client -->|"HTTPS: Frage oder Status"| TLS
    TLS --> Router
    Router <--> Journal
    Router --> Gateway
    Gateway --> Providers
    Router -->|"Direkte Kimi- oder OpenRouter-Route"| Providers
    Router --> Vast
    Vast --> GPU
    Router -->|"Inferenz über Vast-Proxy"| GPU
    Wallet -->|"Freigegebene Zahlungsautorisierung"| Client
    Router -->|"Autorisierung prüfen und einlösen"| PayAI
    PayAI --> Base
```

### Dein Gerät

Hier läuft dein MCP- oder HTTP-Client. Ein MCP-Client ist beispielsweise ein Agent, der Werkzeuge aufrufen kann. **MCP ist das Werkzeugprotokoll, nicht das Modell und nicht die Wallet.**

Ein normaler MCP-Anschluss kann Werkzeuge finden und aufrufen. Er kann nicht automatisch USDC bezahlen. Dafür braucht der Client eine passende Wallet-Integration. Private Wallet-Schlüssel bleiben beim Nutzer und gehören weder in Fragen noch in Werkzeugargumente.

`clients/ask-expert.mjs` ist eine optionale lokale Brücke für `ask_expert`. Sie übernimmt Zahlungsgrenzen, Signaturen und Wiederherstellung. Sie ist **keine allgemeine GPU-Brücke** und implementiert nicht die GPU-Abfragefolge. `clients/abliterated.mjs` ist dagegen ein optionales lokales Werkzeug für den Betreiber. Beide sind für einen direkten Remote-MCP-Anschluss nicht erforderlich.

### Der Router-Server

Die dokumentierte Beobachtung vom 28. September betrifft:

| Bestandteil | Ort und Aufgabe |
| --- | --- |
| Öffentliche Adresse | `router.paymentrequired.com`, beobachtete IP `46.225.27.102` |
| Server | `ubuntu-4gb-nbg1-1` |
| Router-Prozess | Container `llm-x402-direct`, Anwendung unter `/app`, `server.mjs` |
| Interner Listener | `127.0.0.1:8404`; davor liegt das HTTPS-Front-End |
| Konfiguration und Daten | `deployment-direct.json`; persistenter SQLite-Zustand unter `/state` |

Der Host bindet `/opt/llmgateway/x402-direct/state` als `/state` ein. Ein Containerwechsel darf diese Daten nicht ersetzen. In diesem Zustand liegen Zahlungsbelege, gespeicherte Antworten und die Information, ob die GPU ausgeschaltet bleiben muss.

Das vorhandene Provider-Gateway auf `127.0.0.1:8317` ist ein **separater Dienst**. Sein vollständiger Betrieb und die externen Modellanbieter sind nicht Bestandteil dieses Repositorys. Kimi Coding wird über `https://api.kimi.com/coding/v1/chat/completions` direkt angesprochen; optional konfigurierte OpenRouter-Modelle verwenden OpenRouter direkt.

### Die temporäre GPU

Vast stellt den Worker bereit. Dort läuft vLLM, nicht der Zahlungsrouter. Die Modellgewichte werden auf temporären Speicher geladen und sind nicht im Repository enthalten.

| Einstellung | Dokumentierter Wert |
| --- | --- |
| Router-Modellname | `abliterated/qwen3.8-27b` |
| Gewichte | `OBLITERATUS/Qwen3.8-27B-OBLITERATED` |
| Modellrevision | `a58c3b53b3ce71551eafde2ed5ec8df48e0f4ff8` |
| GPU-Image | `vastai/vllm:v0.30.0-cuda-13.0` |
| Temporärer Speicher | 200 GB; kein separat angelegtes dauerhaftes Volume |

Die [Vast-Vorlage](docs/abliterated-vast-template.json) und [GPU-Konfiguration](abliterated.config.json) beschreiben die Startparameter. Modellrevision und Worker-Quellrevision sind festgelegt. Der GPU-Image-Tag ist jedoch **kein unveränderlicher Image-Digest**. Vollständig reproduzierbare GPU-Binaries sind damit nicht bewiesen.

### Nicht mit anderen Diensten verwechseln

`paymentrequired.com` ohne `router.` ist ein anderer Dienst auf `195.201.123.221`. `abliterated.cloud` ist eine separate statische Website, nicht der Inferenzprozess. Ein Router-Release darf diese Dienste nicht ersetzen.

Auch GitHub `main` ist nicht automatisch der Produktionsstand. Dort können andere Zahlungswege und Konfigurationen liegen. **Die ausgewählte Konfiguration aktiviert hier Base USDC, x402 v2 `exact` und PayAI – nicht Gateway oder Lightning.**

## Welche Datei macht was?

### Anfrage, Modell und Bezahlung

| Datei | Verantwortung |
| --- | --- |
| [`server.mjs`](server.mjs) | Startet den Dienst und wählt anhand der Konfiguration den Zahlungsmodus. |
| [`postpriced.mjs`](postpriced.mjs) | Gemeinsamer Kern für Provider-Routing, Rechnungen, Verifikation, Settlement und Antwortfreigabe. |
| [`mcp.mjs`](mcp.mjs) | MCP-Transport, Werkzeugschemas und aus dem Bearer abgeleitete Rechte. |
| [`expert.mjs`](expert.mjs) | Expertenauswahl, private Anfrage-IDs, gespeicherte Antworten und asynchrone GPU-Aufträge. |
| [`metering.mjs`](metering.mjs), [`tariff.mjs`](tariff.mjs) | Lesen Tokenverbrauch und berechnen den veröffentlichten Tarif. |

### Betrieb, Oberfläche und Prüfbarkeit

| Datei | Verantwortung |
| --- | --- |
| [`abliterated.mjs`](abliterated.mjs) | GPU-Bereitstellung, aktive Anfragen, Fristen, persistentes Off und Löschprüfung. |
| [`credit-health.mjs`](credit-health.mjs), [`public-model-tests.mjs`](public-model-tests.mjs) | Anbieterbeobachtungen und ausdrücklich ausgelöste, begrenzte Modelltests. |
| [`public/`](public/) | Website, Statusanzeige und `llms.txt`; die Website erzeugt beim Laden keine Modellantwort. |
| [`Dockerfile`](Dockerfile), [`package-lock.json`](package-lock.json) | Containeraufbau und festgelegte Paketversionen. |
| [`scripts/verify-runtime.mjs`](scripts/verify-runtime.mjs) | Vergleicht lokale Dateien mit den dokumentierten SHA-256-Werten des beobachteten Containers. |

<a id="benutzung-und-zugriffsrechte"></a>
## Benutzung und Zugriffsrechte

### Zuerst nur nachsehen: keine Inferenz und keine Zahlung

```sh
curl -fsS https://router.paymentrequired.com/healthz
curl -fsS https://router.paymentrequired.com/v1/models
```

`/healthz` zeigt Prozess- und Build-Metadaten. Es beweist nicht, dass ein bestimmtes Modell antwortet. `/v1/models` zeigt aktuell angebotene Modelle und deren Preise. Ein leerer Katalog ist kein Anlass, sich einen Modellnamen auszudenken. Historische Modellzahlen sind keine Verfügbarkeitszusage.

### Einen Experten fragen

Der einfache Anschluss lautet `https://router.paymentrequired.com/mcp/expert`. Er zeigt nur ein Werkzeug:

```json
{"question":"Prüfe meinen Lösungsansatz. Hier sind Aufgabe, Code und Fehlermeldung: …"}
```

Diese Argumente gehören zum Werkzeug `ask_expert`. Der Router wählt den ersten verfügbaren konfigurierten Experten, standardmäßig `claude-opus-5-5`, danach `gpt-5.5`. Ein bestätigter unbezahlter Providerfehler erlaubt einen Wechsel auf den zweiten Experten. Nach Ausstellung einer Rechnung oder bei unbekanntem Zahlungsstatus wird das abgerechnete Modell nicht gewechselt.

Die Frage darf höchstens 32.768 Zeichen enthalten. Die Modellanfrage fordert höchstens 2.048 Ausgabe-Tokens an. Zugangsdaten gehören nicht in die Frage.

Mit einem vom Betreiber bereitgestellten Tester-Key:

```sh
# ASK_EXPERT_TOKEN vorher über die Secret-Verwaltung des Clients setzen.
codex mcp add nuri-expert --url https://router.paymentrequired.com/mcp/expert \
  --bearer-token-env-var ASK_EXPERT_TOKEN
```

Der Key wird im `Authorization`-Header übermittelt, nicht als Werkzeugargument. Ungültige Keys werden abgelehnt; der Router versucht nicht stillschweigend eine kostenpflichtige Alternative.

Für automatische Zahlungen kann die [Experten-Brücke](clients/README.md) verwendet werden. Sie benötigt eine dedizierte Wallet sowie ausdrückliche Grenzen pro Anfrage und insgesamt. Für einen Brückenaufruf muss der Client etwas mehr als 400 Sekunden erlauben.

### Alle Remote-Werkzeuge sehen

```sh
codex mcp add nuri-router --url https://router.paymentrequired.com/mcp
```

Das richtet den MCP-Anschluss ein, **keine Wallet**. Für andere Clients gelten dieselbe URL und der Transport **Streamable HTTP**, nicht das alte SSE-Verfahren. Die konkrete Konfigurationssyntax hängt vom Client ab.

| Werkzeug | Verhalten |
| --- | --- |
| `list_models` | Liest den angebotenen Katalog ohne Inferenz. |
| `quote` | Liefert eine unverbindliche Schätzung, keine zahlbare Rechnung. |
| `chat` | Fragt ein ausdrücklich gewähltes Modell an; nutzt x402 auch bei vorhandenem Tester-Key. |
| `ask_expert` | Wählt einen Experten; Tester-Key oder x402. |
| `ask_abliterated` | Startet beziehungsweise fragt einen GPU-Auftrag ab; Tester-Key oder x402, nur bei freigegebenem GPU-Betrieb. |

`gpu_status` liest den GPU-Zustand. Nur mit dem Owner-Key werden zusätzlich `gpu_start` und `gpu_stop` angeboten. Alle GPU-Werkzeuge sind von der aktivierten GPU-Integration abhängig.

### Die drei Rollen

```mermaid
flowchart TD
    Request["Remote-MCP-Anfrage"] --> Header{"Authorization vorhanden?"}
    Header -->|"Nein"| Public["Öffentliche Werkzeuge; Inferenz über x402"]
    Header -->|"Ja"| Valid{"Welcher konfigurierte Key?"}
    Valid -->|"Ungültig"| Reject["401: kein kostenpflichtiger Fallback"]
    Valid -->|"Tester-Key"| Tester["ask_expert und ask_abliterated ohne Kundenzahlung"]
    Valid -->|"Owner-Key"| Owner["Zusätzlich globale GPU-Steuerung"]
    Public --> Limits["Modellverfügbarkeit, Off und jeweilige Limits gelten"]
    Tester --> Limits
    Owner --> Limits
```

| Rolle | Erlaubt | Nicht daraus ableiten |
| --- | --- | --- |
| Ohne Key | Discovery, Status und Vorbereitung kostenpflichtiger Antworten | Kein kostenloser Zugriff auf zurückgehaltene Antworten; kein globales GPU-Start/Stop. |
| `EXPERT_BEARER` | Kostenloser Experten- und GPU-Zugang für den Aufrufer | Kein persönliches Kundenkonto, keine individuelle Kostenabrechnung oder Adminrolle. |
| `INTERNAL_BEARER` | Interne Inferenz und Owner-Steuerung | Diesen Key niemals als gewöhnlichen Tester-Key weitergeben. |

Der Tester-Key ist derzeit ein **gemeinsamer Service-Key**. Seine Nutzer sind nicht voneinander getrennte Konten. Fehlt ein eigener `EXPERT_BEARER`, akzeptiert der Expertenzugang den internen Bearer für vertrauenswürdige Betreiber-Clients. Deshalb muss vor der Weitergabe ein **separater, anderer Tester-Key** eingerichtet werden.

Die `confirm_paid: true`- und `confirm_delete: true`-Argumente ersetzen keine menschliche Freigabe im Agent-Client. Ein Modell kann solche Werte selbst setzen. Owner-Werkzeuge sollten nicht einem Agenten mit ungeprüften fremden Anweisungen überlassen werden.

<a id="bezahlung-vom-auftrag-bis-zur-antwort"></a>
## Bezahlung: vom Auftrag bis zur Antwort

**„Exact-after-answer“ bedeutet: zuerst generieren, dann den genauen Betrag abrechnen, dann die gespeicherte Antwort freigeben.**

```mermaid
sequenceDiagram
    autonumber
    participant Client as Client mit lokaler Wallet
    participant Router as Router und SQLite-Journal
    participant Model as Modellanbieter oder GPU
    participant PayAI as PayAI-Facilitator
    participant Chain as Base USDC
    Client->>Router: Anfrage ohne Zahlung, private Anfrage-ID
    Router->>Model: Inferenz im Auftrag des Betreibers
    Model-->>Router: Antwort und tatsächlicher Tokenverbrauch
    Router->>Router: Antwort speichern und Rechnung berechnen
    Router-->>Client: x402-Rechnung, noch keine Antwort
    Note over Router,Model: Betreiberkosten sind bereits entstanden
    Client->>Client: Betrag und Empfänger prüfen, Zahlung freigeben und signieren
    Client->>Router: Identische Anfrage mit Zahlungsautorisierung
    Router->>PayAI: Autorisierung verifizieren
    PayAI-->>Router: Verifikationsergebnis
    Router->>Router: Rechnung und Nonce dauerhaft reservieren
    Router->>PayAI: Settlement einmalig anfordern
    PayAI->>Chain: USDC-Transfer einreichen
    PayAI-->>Router: Settlement-Ergebnis
    alt Bestätigter Erfolg und gespeicherter Beleg
        Router->>Router: Beleg atomar speichern
        Router-->>Client: Gespeicherte Antwort und Zahlungsbeleg
    else Ergebnis unbekannt oder Beleg nicht sicher gespeichert
        Router-->>Client: Zur Abstimmung stoppen, keine neue Zahlung
    end
```

Nuri hält kein Kundenguthaben. Für diesen Zahlungsweg ist keine Einzahlung in Circle Gateway nötig. PayAI prüft die Zahlungsautorisierung und wickelt das Settlement ab. Die Wallet muss x402 v2 `exact`, EIP-3009 und Base USDC unterstützen.

### Preise und Transport

- Standardtarif: **1 USDC pro Million Input-Tokens**, **3 USDC pro Million Output-Tokens**, dazu **0,002 USDC pro Antwort**. Modellabhängige Überschreibungen stehen im Katalog.
- **1 USDC ist die Rechnungsobergrenze, kein Pauschalpreis und kein Limit für Betreiberkosten.** Die Wallet signiert den tatsächlichen Rechnungsbetrag, nicht eine `upto`-Freigabe über den gesamten Höchstbetrag.
- Unbezahlte Rechnungen verfallen nach **10 Minuten**. Die Betragsprüfung erfolgt erst nach der Modellarbeit. Zu hohe oder nicht zuverlässig messbare Nutzung führt zu einer Ablehnung ohne Kundenzahlung.
- HTTP verwendet `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` und `PAYMENT-RESPONSE`. MCP liefert die Rechnung als `isError`-Werkzeugergebnis mit strukturierten Daten; die Zahlung gehört in `params._meta["x402/payment"]`.
- Bezahlte Antworten sind gepuffertes JSON. `stream: true` macht daraus keinen öffentlichen Echtzeit-Stream. Interne, authentifizierte Inferenz kann dagegen SSE weiterreichen.

Base-Netzwerk: `eip155:8453`. USDC: `0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`. Vor dem Signieren muss der Client zusätzlich den erwarteten Empfänger, Betrag und Ablauf prüfen. Eine unverbindliche `quote` darf niemals als Zahlungsanforderung signiert werden.

### Wiederholen, ohne erneut zu bezahlen

Normale HTTP-Anfragen verwenden eine private zufällige UUID als `Idempotency-Key`; gewöhnliche MCP-Anfragen verwenden `request_id`. Die GPU vergibt ihre ID selbst beim ersten Aufruf.

Für Wiederherstellung dieselbe ID und denselben Inhalt aufbewahren. Eine erfolgreich bezahlte, gespeicherte Antwort kann ohne neue Inferenz oder Zahlung abgerufen werden. Bei `settlement_unknown` darf der Client keine neue Signatur mit anderer Nonce erstellen. Erst den vorhandenen Vorgang klären. Zahlung und Antwortzustellung sind keine atomare Blockchain-Operation; eine automatische Rückerstattung wird nicht versprochen.

**Wichtige Grenze:** Normale unbezahlte Chat-Anfragen können nach Ablauf und Bereinigung einer Rechnung wieder Modellarbeit auslösen. Sie sind kein kostenloser Status-Poll. Der GPU-Pfad verweigert dagegen erneute Generierung für einen bereits ausgestellten und abgelaufenen Auftrag.

Private Anfrage-IDs und Rechnungs-URLs sind Teil des Zugriffsschutzes. Sie gehören nicht in öffentliche Issues, Screenshots, Analytics oder Logs. Ein öffentlich sichtbarer Blockchain-Beleg allein ist kein Ersatz dafür.

<a id="gpu-start-fortschritt-und-loschung"></a>
## GPU: Start, Fortschritt und Löschung

### Der konkrete Ablauf im Remote-Client

1. Der Owner erlaubt den Betrieb mit `gpu_start({"confirm_paid":true})`. **Remote bedeutet das nur Scharfschalten; es wird noch keine GPU gemietet.**
2. Der Nutzer ruft `ask_abliterated({"question":"Was ist 17 mal 23?"})` auf. Beim ersten Aufruf lässt er `request_id` weg.
3. Der Router gibt sofort einen privaten `request_id` zurück. Der Client fragt denselben Auftrag mit derselben Frage und ID ungefähr alle **15 Sekunden** ab. Ohne ID wäre es ein neuer Auftrag.
4. Bei fertiger Antwort erhält ein Tester-Key die Antwort direkt. Ein anonymer Aufrufer erhält eine x402-Rechnung und benötigt seine Wallet, um die Antwort freizuschalten.
5. Danach läuft die Inaktivitätsfrist. Statusabfragen, Rechnungsabfragen und das Abrufen gespeicherter Antworten verlängern sie nicht.

`gpu_status` zeigt Phasen wie Bereitstellung, Image-Download oder Modellladen. Ein Prozentsatz wird nur verwendet, wenn die Provider-Telemetrie ihn liefert; er beschreibt dann beispielsweise den Image-Download, nicht den Gesamtfortschritt. Ein laufender Container ist noch kein Beweis für eine nutzbare Modellantwort.

Der Kaltstart kann **15–30 Minuten dauern oder fehlschlagen**. Das Schließen des Remote-Clients beendet einen bereits angenommenen Hintergrundauftrag nicht. Die lokale CLI hat einen anderen Ablauf: Ihr Start-Befehl legt den Endpoint an und sendet zusätzlich eine feste Antwortprobe.

### Zustände und Löschung

```mermaid
stateDiagram-v2
    [*] --> Off
    Off --> Armed: Owner erlaubt automatische Starts
    Armed --> Starting: Neue erlaubte Modellanfrage
    Starting --> Ready: Tatsächliche Antwort erzeugt
    Ready --> Ready: Weitere erlaubte Inferenz
    Ready --> Cleanup: 21 Minuten ohne aktive Inferenz
    Starting --> Cleanup: Fehler, Owner-Off oder Sitzungsfrist
    Ready --> Cleanup: Fehler, Owner-Off oder Sitzungsfrist
    Armed --> Cleanup: Owner-Off
    Cleanup --> Cleanup: Löschung noch unbestätigt oder Providerfehler
    state NachPruefung <<choice>>
    Cleanup --> NachPruefung: Entfernung geprüft
    NachPruefung --> Armed: Automatik weiterhin erlaubt
    NachPruefung --> Off: Manuelles Off, Fehler oder Sitzungsende
    note right of Off
        Normale Anfragen dürfen Off nicht aufheben.
    end note
```

**Off heißt nicht „bei Vast pausiert“.** Die Integration löscht Endpoint, zugehörige Worker und deren temporären Speicher. Erst nach den Entfernungskontrollen wird `zero_resources_verified: true` gemeldet. Ein erfolgreich abgesendeter Löschbefehl reicht nicht.

Automatisches Idle-Cleanup lässt den Dienst scharfgeschaltet. Die nächste erlaubte neue Anfrage kann wieder Compute anlegen. Manuelles Off, ein Inferenzfehler oder das Sitzungsende verhindern das, bis der Owner erneut freigibt. Fehler beim Löschen bleiben zunächst `cleanup_pending`; der Router versucht die Bereinigung alle 30 Sekunden erneut.

### Grenzen des GPU-Tests

| Grenze | Wert und Bedeutung |
| --- | --- |
| Aktive Anfragen | Höchstens zwei; maximal ein Vast-Worker. |
| Neue Remote-Fragen | 16 pro rollierenden 24 Stunden, gemeinsam für alle Nutzer; maximal 16 KiB Frage und 2.048 Ausgabe-Tokens. |
| Neue GPU-Sitzungen | Zwei pro rollierenden 24 Stunden; auch fehlgeschlagene Endpoint-Erstellungsversuche verbrauchen einen Platz. |
| Sitzungsdauer | 2.700 Sekunden beziehungsweise 45 Minuten ab Endpoint-Erstellungsversuch, nicht erst ab Modellbereitschaft. |
| Anfrage und Inaktivität | 30 Minuten Anfragefrist; 21 Minuten Inaktivität nach beendeter Inferenz, geprüft im 30-Sekunden-Takt. |

Aktive Anfragen verhindern die **Idle-Löschung**, nicht den Ablauf der **45-Minuten-Sitzung**. Eine Sitzung umfasst Modellladen und anschließenden Betrieb. Native Worker-Neustarts innerhalb dieser Sitzung sind keine separat gezählten Sitzungen.

Diese Grenzen sind **keine providerseitige Dollar-Garantie**. Wenn der Router ausfällt oder Vast die API drosselt, kann sich eine Löschung verzögern. Laden, Inferenz, Wartezeit, temporärer Speicher und Transfer können Kosten verursachen. Das Angebotslimit von 2,50 USD pro GPU-Stunde umfasst nicht automatisch alle Nebenkosten. Der Router-Server wird unabhängig davon weiter bezahlt.

Das Modell steht absichtlich nicht im gewöhnlichen öffentlichen Modellkatalog und nicht hinter dessen Testknöpfen. Öffentliche Health-Probes dürfen es nicht starten. Der explizite GPU-MCP-Aufruf und die autorisierte interne Inferenz sind eigene Zugangswege.

## API, Status und Betreiberzugang

### Öffentliche HTTP-Schnittstellen

| Endpoint | Zweck |
| --- | --- |
| `GET /healthz` | Prozess- und Build-Metadaten, keine Inferenz. |
| `GET /v1/models` | Angebotene Modelle mit Preisen und Verfügbarkeitsbeobachtungen. |
| `GET /v1/model-tests` | Status aller konfigurierten Einträge, auch nicht verfügbarer und Token-only-Modelle. |
| `POST /v1/chat/completions` | Gewöhnliche Inferenz mit exakter Rechnung nach Generierung. |
| `POST /v1/model-tests` | Expliziter begrenzter Modelltest; verbraucht Betreiberressourcen. |

`POST /mcp` und `POST /mcp/expert` sind die Remote-Werkzeuganschlüsse. Der Transport ist stateless und verwendet JSON-Antworten. `GET /llms.txt` liefert eine kurze Agent-Anleitung; die dort beschriebene Wallet-Unterstützung muss im Client vorhanden sein.

Die Website liest Statusdaten ungefähr alle 30 Sekunden, wenn sie sichtbar ist. Seitenaufrufe erzeugen keine Modellantwort. Nur der ausdrückliche Testknopf sendet `Reply with exactly OK.` mit höchstens 64 Ausgabe-Tokens und 20 Sekunden Timeout. Dafür gelten gemeinsam 20 neue Tests pro rollierender Stunde, zwei parallele Tests und 60 Sekunden Ergebniscache.

Unbekannte Reset-Zeitpunkte bleiben unbekannt. Eine abgelaufene Sperrfrist ist kein Beweis dafür, dass ein Modell wieder funktioniert. Modellnamen wie `codex-auto-review` sind Router-Aliase, keine Garantie für eine bestimmte dahinterliegende Modellversion. Native `/v1/responses`-Kompatibilität wird nicht angeboten.

### Nur mit Owner-Bearer

| Endpoint | Zweck |
| --- | --- |
| `/v1/internal/models` | Interner Katalog einschließlich optionaler GPU. |
| `/v1/internal/chat/completions` | Interne Provider-Inferenz, gegebenenfalls mit SSE; keine Router-Zahlung. |
| `/internal/health/credits` | Gecachte Providerbeobachtungen; `?probe=1` erzeugt dagegen echte Modellarbeit. |
| `/internal/abliterated` | Owner-GPU-Zustand und Diagnose; `?progress=1` liest Provider-Telemetrie. |
| `/internal/abliterated/start` und `/internal/abliterated/stop` | Endpoint-Start beziehungsweise persistentes Off und Löschung. |

Die [GPU-Kontrollseite](https://router.paymentrequired.com/abliterated/) benötigt den Owner-Bearer. Provider-Schlüssel wie `UPSTREAM_KEY`, `KIMI_API_KEY`, `OPENROUTER_KEY` und `ABLITERATED_VAST_KEY` bleiben serverseitig. `EXPERT_BEARER` und `INTERNAL_BEARER` dienen unterschiedlichen Zugriffsrollen.

## Daten, Vertrauen und Speicherung

Fragen gehen an den gewählten Anbieter beziehungsweise GPU-Worker. **Nuri ist kein Ende-zu-Ende-verschlüsselter Kanal gegenüber dem Modellanbieter.** Der Router verarbeitet Antworten und speichert für Zahlung und Wiederherstellung Antworttext, Tokenverbrauch und Rechnungszustand in SQLite. Freie Expertenantworten und private Anfrage-IDs können ebenfalls dort gespeichert werden.

Abgeschlossene Datensätze werden derzeit nicht automatisch gelöscht. Dateirechte sind keine Verschlüsselung im Ruhezustand. Deshalb müssen Datenbank, Backups und lokale Client-Journale privat bleiben. Eine Sicherung mit echten Kundendaten ist kein Beispiel-Datensatz für ein öffentliches Repository.

Zahlungszustände und Belege werden dauerhaft festgehalten, bevor beziehungsweise nachdem externe Effekte auftreten. Unbekannte Settlement-Ergebnisse werden nicht automatisch erneut bezahlt. Diese Regeln setzen für Inferenz- und Lifecycle-Koordination **einen Router-Prozess** voraus. Zusätzliche Replikate sind ohne verteilte Koordination nicht abgesichert.

Modellantworten sind untrusted input. Sie dürfen im Agent-Client nicht automatisch Befehle, Zahlungen oder Owner-Aktionen autorisieren. Die Router-Anwendung selbst führt zurückgegebene Tool-Calls nicht als beliebigen Programmcode aus.

<a id="security-review-und-veroffentlichung"></a>
## Security-Review und Veröffentlichung

### Kurzurteil

**Offener Quellcode ist grundsätzlich möglich. Den vorhandenen öffentlichen Betrieb würde ich aber nicht als ausreichend gehärtet freigeben.** Es gibt konkrete Kosten- und Verfügbarkeitsrisiken. Sie existieren schon ohne Veröffentlichung; lesbarer Code macht sie leichter nachvollziehbar, behebt sie aber nicht.

Der Review vom **29. September 2026** ist eine gezielte lokale Codeprüfung mit isolierten Fixtures, kein vollständiger Penetrationstest. Es wurden dafür keine Produktionsanfragen, GPU-Starts oder Zahlungen ausgelöst. Die folgenden Probleme sind **dokumentiert, nicht behoben**. Laufzeitcode und Server wurden in diesem Dokumentationsschritt nicht verändert.

### Drei konkrete technische Befunde

#### 1. Hoch: Unbezahlte Inferenz kann Betreiberbudgets verbrauchen

**Beleg:** [`prepareUnpaid`](postpriced.mjs#L291-L348) ruft zuerst den Provider auf und prüft erst danach die Rechnungsobergrenze. [`validateBody`](server.mjs#L47-L55) erzwingt für gewöhnliches HTTP-Chat keine eigene Ausgabe-Token-Obergrenze. Zwei gleichzeitige Generierungen und acht offene Rechnungen begrenzen die Belegung, nicht den Gesamtverbrauch über Zeit.

Ein Kunde kann eine Antwort vorbereiten lassen und die Rechnung nie bezahlen. Bei Nutzung oberhalb der Rechnungsobergrenze entstehen sogar Providerarbeit und anschließend eine Ablehnung ohne offene Rechnung. **Die 1-USDC-Grenze schützt daher nicht das Betreiberkonto.**

Lokale Gegenprobe: Zwei unbezahlte Fixture-Anfragen oberhalb dieser Grenze führten zu **zwei Generierungen, null Rechnungen und null Facilitator-Aufrufen**. Kein echter Anbieter wurde kontaktiert.

**Vor größerem öffentlichen Betrieb:** Ein dauerhaftes Betreiberbudget vor der Inferenz reservieren, klare Eingabe-/Ausgabegrenzen anwenden und anonyme Nutzung begrenzen beziehungsweise an eine vorab geprüfte Zahlungsberechtigung binden. Verfügbarkeit erst nach der Generierung zu prüfen oder nur Rechnungen zu zählen genügt nicht. Solche Änderungen betreffen den Produktvertrag und benötigen eine ausdrückliche Entscheidung.

Der GPU-Pfad hat zusätzliche Tages- und Sitzungsgrenzen. Auch dort kann anonyme Nutzung das gemeinsame Kontingent verbrauchen und zahlungswillige Nutzer aussperren.

#### 2. Hoch: Öffentlicher GPU-Status belastet die Steuerungs-API

**Beleg:** Öffentliches `gpu_status` in [`mcp.mjs`](mcp.mjs#L197-L219) ruft `gpuStatus` auf. Dieses führt in [`postpriced.mjs`](postpriced.mjs#L489-L499) zu [`progress`](abliterated.mjs#L190-L208). Bei vorhandenem Endpoint liest jeder Aufruf die Vast-Worker-Inventur; ein serverseitiger Statuscache oder eine Zusammenführung paralleler Abfragen fehlt dort.

Lokale Gegenprobe: **20 parallele Statusabfragen erzeugten 20 Provider-Inventuraufrufe.** Das startet keine GPU, ist aber nicht wirkungslos. Viele Aufrufe können Providerlimits belasten. Dieselbe Steuerungs-API wird für Löschkontrollen benötigt; Drosselung kann deshalb das Beenden kostenpflichtiger Ressourcen verzögern.

Im Live-Test vom 28. September trat beim Löschen tatsächlich HTTP 429 auf. **Die Ursache dieses 429 ist nicht nachgewiesen; es ist kein Beleg für einen Angriff.**

**Abhilfe:** Status kurz cachen, parallele Inventurabfragen zusammenführen und öffentliche Abfrageraten begrenzen. Cleanup benötigt einen unabhängigen, überwachten Sicherheitsweg und ausreichende API-Kapazität.

#### 3. Hoch: Große JSON-Bodies werden vor Zugangskontrollen verarbeitet

**Beleg:** [`postpriced.mjs`](postpriced.mjs#L500-L508) parst interne JSON-Anfragen vor der Bearer-Prüfung. Der allgemeine Parser für öffentliche Chat- und MCP-Anfragen erlaubt ebenfalls `100mb`, ungefähr 100 MiB ([Quelle](postpriced.mjs#L574-L585)). Die kleinere `/mcp/expert`-Grenze von 256 KiB schützt nicht den allgemeinen `/mcp`-Pfad.

Dadurch kann bereits eine nicht autorisierte oder später abgelehnte Anfrage CPU und Speicher für das Parsing beanspruchen. Eine kleine lokale Gegenprobe mit fehlendem Bearer und ungültigem JSON erhielt **400 vom Parser vor einer möglichen 401-Zugangsablehnung**. Es wurde kein Lasttest durchgeführt und kein produktiver Ausfall provoziert.

**Abhilfe:** Interne Authentifizierung vor Body-Parsing, kleinere pfadspezifische Limits und vorgeschaltete Mengen-/Verbindungsgrenzen. Die tatsächlich eingesetzte Proxy-Konfiguration wurde in diesem lokalen Review nicht neu überprüft; ihre möglichen Schutzmaßnahmen sind hier nicht belegt.

### Die drei Befunde lokal nachvollziehen

Nach Installation der festgelegten Abhängigkeiten lässt sich die Gegenprobe ohne Produktionszugang ausführen:

```sh
node scripts/review-security.mjs
```

Das Skript verwendet eine lokale HTTP-Fixture, eine In-Memory-Datenbank und einen Fake-Facilitator. Netzwerkziele außerhalb von `127.0.0.1` werden abgewiesen; die GPU-Inventur ist eine lokale Funktion. Die Ausgabe enthält `known_risks_reproduced` und `security_clearance: false`. **Exit-Code 0 bedeutet hier: Die beschriebenen Risiken wurden reproduziert – nicht: Die Anwendung ist sicher.** Nach einer Behebung muss die Gegenprobe entsprechend neu bewertet werden.

### Weitere relevante Grenzen

- **Gemeinsame Keys und Agent-Rechte:** Ein gestohlener Tester-Key erlaubt Ressourcenverbrauch im erlaubten Umfang. Es gibt keine Einzelkonten oder individuellen Widerruf. Ein Owner-Key erlaubt zusätzlich globale Aktionen. Getrennte Keys, Rotation und echte Freigaberegeln im Agent-Client sind notwendig.
- **Daten und Logs:** Antworten, Rechnungen und Wiederherstellungsdaten werden gespeichert. Eine geregelte Aufbewahrung, private Backups und Log-Redaktion fehlen als vollständiger überprüfter Betriebsnachweis. Auch `PAYMENT-SIGNATURE`, private Rechnungs-URLs und `Idempotency-Key` dürfen nicht in öffentlichen Proxy-Logs landen.
- **GPU-Abhängigkeiten:** Ein Routerausfall, eine Providerdrosselung oder ein veränderter Image-Tag kann Kosten beziehungsweise anderes Verhalten verursachen. Providerseitige Limits, unabhängige Löschkontrolle und unveränderliche Image-Digests würden diese Risiken verringern.
- **Ein Prozess und abhängige Dienste:** In-Memory-Sperren sind keine verteilten Sperren. Provider-Gateway, Facilitator, Wallet-Client und Modellruntime bleiben zusätzliche Vertrauensgrenzen, die dieser Review nicht vollständig abdeckt.
- **Modell- und Anbieterrechte:** Die Veröffentlichung des Router-Codes erteilt keine Rechte an Modellgewichten oder fremden APIs. Ob ein Abonnement weiterverkauft werden darf, ist eine gesonderte Vertrags-/Lizenzprüfung, kein Ergebnis eines bestandenen Tests.

### Wurden Zugangsdaten im Repository gefunden?

**In den vorgenommenen Prüfungen wurde kein produktiver Schlüssel bestätigt. Das ist keine Garantie, dass die gesamte Historie geheimnisfrei ist.**

| Prüfung | Ergebnis und Grenze |
| --- | --- |
| Frühere Prüfung des vorbereiteten Exports gegen konfigurierte Runtime-Secrets | 63 Dateien, keine Treffer; dokumentierter Stand vom 28. September. |
| Lokale Git-Heuristik vom 29. September | 113 erreichbare Commits, 436 Blob-Objekte; Musterprüfung und Abgleich mit dem lokalen Owner-Key. |
| Prüfung der Verdachtsstellen | 13 verbliebene Musterstellen waren Testwerte beziehungsweise ein Entwicklungs-Default; kein Produktiv-Secret bestätigt. |
| Dependency-Audit | `npm audit --omit=dev` meldete am 29. September null bekannte Schwachstellen. Unbekannte Lücken sind damit nicht ausgeschlossen. |
| Nicht vollständig geprüft | Nicht lokal vorhandene Git-Refs, GitHub-Anhänge, CI-Logs, Releases, externe Backups, fremde Dienste und sämtliche denkbaren Secret-Formate. |

Öffentliche Domains, IP-Adressen, Modellnamen, Commit-IDs und SHA-256-Digests sind keine Zugangsschlüssel. Sie beschreiben aber die Infrastruktur. Wer diese Details nicht offenlegen möchte, muss eine Veröffentlichungsversion entsprechend gestalten, ohne falsche Aussagen über den tatsächlichen Betrieb zu machen.

### Was nicht veröffentlicht werden darf

Keine `.env`-Dateien, API-/Wallet-Schlüssel, SQLite-Datenbanken, Kundeninhalte, privaten Rechnungs-URLs oder Roh-Ausgaben von `docker inspect` veröffentlichen. Auch alte Commit-Versionen, Branches, Tags und Anhänge gehören zur Prüfung.

**`.gitattributes` schützt nur entsprechend erzeugte Archive.** Das `export-ignore` für `docs/archive/` entfernt private historische Notizen aus `git archive`-Snapshots. Es entfernt sie **nicht** aus dem Git-Repository oder dessen Historie. Das bestehende Repository einfach auf öffentlich umzuschalten würde diesen Schutz umgehen.

Der vorgeschlagene Weg ist daher ein separat geprüfter Quellcode-Snapshot ohne private Git-Historie. Vor einer tatsächlichen Veröffentlichung müssen Inhalt und Lizenz ausdrücklich freigegeben werden. Falls dabei ein echter Schlüssel gefunden wird: zuerst sperren beziehungsweise rotieren, danach veröffentlichte Kopien bereinigen. Nur das Löschen einer aktuellen Datei reicht nicht.

## Selbst prüfen: Welche Quellen entsprechen dem Betrieb?

```mermaid
flowchart LR
    Runtime["Beobachteter Container"] -->|"Operator erfasst Dateien"| Record["Datierter Bericht: Revision und SHA-256-Werte"]
    Snapshot["Lokaler Quellcode-Snapshot"] --> Checker["verify-runtime.mjs"]
    Record --> Checker
    Checker --> Result["Übereinstimmung oder benannte Abweichung"]
    Health["Öffentliches healthz"] --> Identity["Vom Betreiber gemeldete Build-Identität"]
    Identity -.->|"Mit Beobachtung vergleichen"| Record
```

Die [Beobachtung vom 28. September](docs/runtime-observation-2026-09-28.json) nennt Runtime-Commit `8fd8587736f04ae1567ec4dc0ce53b21e301afd0`. Damals wurden 43 Dateien im laufenden Container bytegenau mit diesem Commit verglichen. Die Dokumentationsänderungen ersetzen diese Laufzeitdateien nicht.

**Das ist Operator-Evidenz, keine unabhängige Remote Attestation.** Ein Betreiber kann falsche Metadaten liefern; der Prüfer beweist nicht, was ein fremder Server zu einem späteren Zeitpunkt wirklich ausführt. Abhängigkeiten, Provider-Binaries und Secret-Werte werden damit ebenfalls nicht attestiert.

### Lokale, kostenlose Prüfungen

Node **22.22.3** oder eine kompatible neuere Version verwenden. In einem lokalen Checkout ohne Produktionszugangsdaten arbeiten. **Nicht im laufenden Produktionscontainer testen.**

```sh
npm ci --ignore-scripts
npm test
node --test scripts/verify-runtime.test.mjs
node scripts/verify-runtime.mjs
npm audit --omit=dev
```

Die Anwendungssuite enthält 209 Tests mit lokalen Provider-/Facilitator-Fixtures und ungedeckten Testsignern. Der zusätzliche Verifier-Test prüft auch manipulierte Digests und unerlaubte Pfade. `verify-runtime.mjs` benötigt kein Netzwerk und startet kein Modell.

Optional: `npm run test:inspector` prüft das MCP-Protokoll mit dem offiziellen, festgelegten Inspector gegen Loopback-Fixtures. Falls nötig lädt `npx` den Inspector herunter; eine echte Wallet-Zahlung erfolgt dabei nicht. Die lokale Oberfläche kann mit `node scripts/preview.mjs` betrachtet werden. Sie liest Produktionsmetadaten, verweigert aber Modelltest-POSTs.

### Was der Live-Test tatsächlich bewiesen hat

[Ergebnis vom 28. September](docs/abliterated-remote-verification-2026-09-28.json):

- Remote MCP startete eine echte GPU-Sitzung und gab währenddessen einen abfragbaren Auftrag zurück.
- Nach ungefähr 22 Minuten entstand eine x402-Rechnung über **0,002041 USDC**. Die Antwort blieb zurückgehalten. Diese Rechnung wurde **nicht bezahlt**.
- Ein separater Tester-Key erhielt auf „17 mal 23“ die Antwort **391**, ohne Kundenzahlung. Gespeicherte Wiederholung funktionierte.
- Der erste Stop scheiterte an einem Provider-429. Anschließende Bereinigung erreichte Off; unabhängige Inventur bestätigte null Instanzen, Endpoints und Workergroups.
- **Nicht bewiesen:** vollständige 21-Minuten-Idle-Löschung im Livebetrieb, echte Kundenzahlung für diesen GPU-Pfad, verlässliche wiederholte Kaltstarts und eine Pi-Tool-Rundreise.

Der frühere [private Streaming-Test](docs/abliterated-chat-verification-2026-09-27.json) ist zusätzliche, anders abgegrenzte Evidenz. Historische Nachweise dürfen nicht zu einer unbewiesenen Gesamtfreigabe zusammengefasst werden.

## Betrieb und Änderungen

Das produktive Startkommando verwendet `CONFIG_FILE=./deployment-direct.json`; Provider- und Owner-Zugangsdaten werden außerhalb des Repositorys injiziert. Relevante Variablennamen sind `DB_PATH`, `BUILD_SHA`, `BUILT_AT`, `BUILT_BY`, `UPSTREAM_KEY`, `INTERNAL_BEARER`, `EXPERT_BEARER`, `KIMI_API_KEY`, `OPENROUTER_KEY`, `ABLITERATED_CONFIG` und `ABLITERATED_VAST_KEY`.

Hintergrund-Probes sind über `CREDIT_PROBE_INTERVAL_MS` ausdrücklich aktivierbar und verbrauchen Providerressourcen. Weder ein Startkommando noch ein GPU-Live-Test ist ein kostenloser Dokumentationscheck. `clients/check-gpu-live.mjs` darf nur mit gesonderter Ausgabenfreigabe verwendet werden.

Vor jedem Deployment: Zielserver und DNS prüfen, aktuellen Build identifizieren, Zahlungsjournal sichern und ungeklärte/aktive Vorgänge beachten. State-Mount, Secrets, Modellkonfiguration und Rollback-Container erhalten. Ein Rollback des Programms darf nicht einfach eine alte Zahlungsdatenbank über neuere Zahlungen schreiben.

**Diese README-Änderung ist keine öffentliche Veröffentlichung und kein Server-Deployment.** Die technischen Security-Befunde benötigen einen eigenen Fix- und Testschritt vor einer breiteren Betriebsfreigabe.

[Ausführliche Architekturzuordnung](docs/ARCHITECTURE.md) · [GPU-Vertrag](docs/ABLITERATED.md) · [Datierte Verifikation](docs/VERIFICATION.md) · [Changelog](CHANGELOG.md)
