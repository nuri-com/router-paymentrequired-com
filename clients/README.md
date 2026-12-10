# Router clients

## Pi live model discovery

`pi-provider.mjs` registers the existing `paymentrequired` provider with Pi's native `refreshModels` hook. Each refresh performs one unauthenticated `GET https://router.paymentrequired.com/v1/models?all=1`. It never calls chat, public model tests, quotes, MCP tools, credit probes, or a payment endpoint.

Keep the chat endpoint and credential in `~/.pi/agent/models.json`; the extension deliberately does not replace them. Remove the provider's static `models` array so retired entries cannot survive as an offline fallback. For owner access, the provider configuration has this shape:

```json
{
  "providers": {
    "paymentrequired": {
      "baseUrl": "https://router.paymentrequired.com/v1/internal",
      "api": "openai-completions",
      "apiKey": "$ROUTER_INTERNAL_KEY"
    }
  }
}
```

For a friend API key, use `https://router.paymentrequired.com/v1` and that key instead. Store credentials through Pi or the host secret manager, never in the extension or a prompt.

Load the extension with `pi -e /absolute/path/to/clients/pi-provider.mjs` for a one-off check. For persistent use, add that absolute path to the `extensions` array in `~/.pi/agent/settings.json`. Run `/reload` in an active session. Opening `/model`, starting Pi, or running `pi update --models` refreshes the live catalog.

The full catalog is a configuration view, not an availability claim. Ordinary `GET /v1/models` and MCP `list_models` remain health-filtered. Explicit unavailable models still fail closed; automatic routing selects only healthy candidates.

## Tiny-model expert bridge

Run `node clients/ask-expert.mjs` as a stdio MCP server using Node 22.6 or newer and the repository's installed dependencies. The local model sees exactly one tool, `ask_expert({ question })`, and receives the answer as text. The bridge owns authentication, request UUIDs, payment policy, and recovery. Stdout contains MCP messages only.

## Owner configuration

Configure secrets through your MCP host's environment/secret settings. Do not put secrets in prompts, command arguments, committed configuration, or shell history. The bridge loads its credential at runtime and removes it from `process.env`; the signer/token remains in process memory for use. It does not print credentials. JavaScript strings and the official signer's internal copies cannot be reliably zeroized; this is not a hardware-backed key store.

Choose exactly one mode:

| Environment variable | Token mode | Paid mode |
| --- | --- | --- |
| `ASK_EXPERT_TOKEN` | Required access token | Unset |
| `ASK_EXPERT_PRIVATE_KEY` | Unset | Required dedicated EVM private key |
| `ASK_EXPERT_MAX_USDC` | Unused | Required positive per-call cap, e.g. `0.01` |
| `ASK_EXPERT_TOTAL_USDC` | Unused | Required positive lifetime journal cap, e.g. `0.10` |
| `ASK_EXPERT_STATE_DIR` | Optional private journal directory | Same |

Amounts are decimal strings with at most six fractional digits. There are no default paid budgets. The total includes completed payments and every ambiguous reservation; it never resets automatically. An unfunded wallet can sign but cannot settle. Use an unfunded wallet for setup, then fund a dedicated wallet only when you intend to pay. No Circle CLI, Gateway deposit, RPC provider, or custom signing implementation is used.

Token mode sends `Authorization: Bearer …` only to the configured remote transport. A rejected token returns an error; it never falls back to paid mode. Configuring both credentials fails startup.

The command always connects to `https://router.paymentrequired.com/mcp/expert`; there is no endpoint environment override. It sends `question` and its persisted UUIDv4 `request_id`. Payments are attached by the official SDK helper to `params._meta['x402/payment']`.

## Fixed payment policy

The bridge uses the installed official `@x402/evm` exact client with EIP-3009. Before signing it requires x402 v2, exactly one offer, scheme `exact`, Base `eip155:8453`, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, and seller `0xd353663587c3eFbeF566cbA5527D755D624E0205`. The public seller is pinned from `deployment-direct.json`; deployment changes require reviewing this client policy.

Only same-origin `/mcp?invoice=…` or `/mcp/expert?invoice=…` resources with one 48-character lowercase hexadecimal invoice are accepted. The shared production core currently issues `/mcp` invoices. Redirects, other paths/origins, changed assets/sellers/networks/schemes, Permit2, extensions, and unexpected signing domains are rejected. Authorization lifetime is at most 600 seconds. The exact amount must fit both owner budgets and the deployment's 1 USDC ceiling.

Paid success requires an answer and model, matching request UUID and payment mode, a successful SDK settlement receipt, matching Base network and payer, a transaction hash, and the exact reserved charge. Receipt amount and billing metadata must agree when present. Recovery requires a zero charge and `replayed: true`. The optional quoted model must match. Receipt verification checks the trusted endpoint's assertions and local reservation; it does not independently query chain finality. The current native receipt does not always carry an amount, asset, or seller; those are bound by the validated offer and signed authorization. Receipts and request IDs remain in the private journal, outside the tiny model's output.

## Durable recovery and cache scope

The default directory is `~/.local/state/ask-expert`, owned by the current user with mode 0700. Files use 0600. Symlinks for the directory/files and hard-linked journal files are rejected. Keep the directory on a local filesystem supporting exclusive create, atomic rename, and fsync; permissions are not encryption at rest. Questions, answers, invoice URLs, and recovery UUIDs are sensitive.

The journal is bound to the endpoint and token identity or wallet address. Requests use the SHA-256 of the exact question text. Identical questions in that journal reuse the same UUID forever, including after restart. A completed identical question returns its saved answer without contacting the server. Whitespace differences create different requests. There is no refresh, eviction, or budget-reset tool. A new journal, deleted journal, changed identity, or changed question does not inherit this duplicate-payment protection. Never change these to retry an ambiguous payment.

The UUID is durably saved before any upstream call. The entire exact payment amount is durably reserved before signing or sending. A reserved request can only recover unsigned; no second signature or payment is created even if the first attempt failed before sending. This deliberately sacrifices availability and budget after uncertain failures to prevent double spending. The unsigned recovery always repeats the original question and UUID. The bridge does not persist a signature or private key.

One exclusive lock protects the entire journal. Same-process identical calls coalesce; another concurrent call/process receives a safe busy error and can retry. A hard crash leaves a lock with the owning PID. **The owner must first confirm that process is gone, then remove only the stale `lock` file while retaining `journal.json`.** Never steal a live lock or delete reservations. Repeat the identical question afterward; payment stays recovery-only. If the server has no cached answer, stop and reconcile the payment externally instead of changing the question to force repayment.

Each call has a 400-second total deadline covering connection, upstream processing (up to 180 seconds plus one fallback), payment, and recovery. A failed attempt may make one unsigned recovery call within the remaining time. If no time remains, the next identical tool call can recover. No signed retransmission is automatic. The MCP host should allow slightly more than 400 seconds for the local tool call.

The store is deliberately one atomically replaced JSON file and one global lock. It grows with distinct questions and retains secrets indefinitely. This is suitable for a small owner-operated bridge; high-volume deployments need a transactional store and an explicit retention/reconciliation design.

## Tests

```sh
node --test clients/ask-expert.test.mjs
```

These tests launch real stdio MCP child processes against loopback Streamable HTTP fixtures. Paid fixtures generate random unfunded signers and verify the official SDK's signatures offline. They do not call the production origin, providers, a blockchain, or a facilitator, and do not make real payments. The import-only loopback endpoint and shorter deadline options exist for these fixtures; the normal CLI has no such configuration.

Coverage includes token and paid success, both spending caps, changed payment policy, 401 without fallback, lost paid response, persistent ambiguous reservations and cached answers across restarts, hard-crash lock reconciliation, duplicate/concurrent questions across processes, receipt/charge/request binding, a bounded timeout, and private journal permissions.
