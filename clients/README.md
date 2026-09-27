# NuriRouter local MCP bridge

`nuri-router-mcp.mjs` exposes stdio MCP tools and delegates paid Gateway requests
to the operator's installed Circle CLI. The bridge does not read Circle session
or configuration files, wallet private keys, or tokens.

## Tools

| Tool | Payment behavior | Purpose |
| --- | --- | --- |
| `router_models` | None; no wallet configuration | Lists current catalog model ids and published pricing, with an optional case-insensitive substring filter. The catalog may include models unavailable on the Gateway route. |
| `router_balance` | Read-only; requires a configured wallet | Reads Circle Gateway and on-chain USDC balances. |
| `router_chat` | A new request ID can spend real USDC up to the configured cap | Calls the Gateway route with text input and 1–128 output tokens. Reusing the same ID and body performs zero-payment recovery only. |
| `router_recover` | Zero payment; no wallet configuration required | Posts the journaled body to the original origin with the original private `Idempotency-Key`. Never invokes Circle or sends `PAYMENT-SIGNATURE`. |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `NURI_ROUTER_ORIGIN` | `https://router.paymentrequired.com` | Bare HTTPS router origin; HTTP is permitted only on loopback for local testing. |
| `CIRCLE_WALLET_ADDRESS` | None | Required funding wallet address for new paid requests and balance reads. |
| `CIRCLE_WALLET_CHAIN` | `BASE` | Wallet chain passed to Circle. |
| `NURI_ROUTER_MAX_USDC` | `0.01` | Positive per-request payment ceiling, with at most six decimal places. This is a cap, not a receipt. |
| `NURI_ROUTER_STATE_DIR` | `~/.local/state/nuri-router-mcp` | Dedicated private, durable journal directory. Use the same directory across restarts and clients. |
| `CIRCLE_BIN` | `circle` | Installed Circle CLI executable. |

The CLI's HTTP timeout is explicitly 120 seconds, above the gateway's 60-second
inference timeout. The subprocess remains bounded at 300 seconds. Recovery has
a 90-second HTTP timeout. A timeout is not proof that no payment occurred.
The paid route needs Circle Gateway funds; on-chain USDC alone is insufficient.

## Request identity and recovery

Generate a random UUIDv4 in the caller (for example, `crypto.randomUUID()`), save
it before calling, and supply it as `request_id`:

```json
{
  "request_id": "<private random UUIDv4 saved by the caller>",
  "prompt": "Explain this in one sentence.",
  "model": "subs/gpt-6-astra",
  "max_tokens": 64
}
```

The bridge uses that exact UUID, normalized to lowercase, as the HTTP
`Idempotency-Key`. It is a private bearer capability for answer recovery, not
the public server request ID. Do not publish it or place it in shared logs.
The original body, origin, wallet address, chain and UUID are persisted before
the CLI starts. Journal files use mode `0600`; the directory uses `0700`.
Existing permissive files/directories or symlinks are rejected. The bridge
stores no wallet private keys, tokens, payment signatures, raw CLI errors or
raw payment envelopes. The journal does contain the prompt and system text.

Each request ID is claimed exclusively and the file and directory are synced
before payment. Claims are immutable: even a crash before starting Circle
leaves the ID recovery-only. Concurrent bridge processes sharing the directory
cannot start two payments for that ID. A changed body or origin is a conflict.

After a lost response or any ambiguous failure, call `router_recover` with
only the original `request_id`, or repeat `router_chat` with the identical
arguments. Both use unsigned HTTP, the original body and the private UUID.
Explicit recovery uses the stored origin even if current configuration changed.
No recovery response, including HTTP 402, triggers another payment.

| Status | Meaning and next action |
| --- | --- |
| `completed` | The CLI succeeded and the answer and settlement receipt passed validation. `paid_usdc` comes from validated settlement metadata, not the configured price. |
| `recovered` | The gateway returned a settled cached answer and receipt. This call paid zero; `original_paid_usdc` reports the original amount. |
| `recovery_required` | Delivery, settlement, or recovery is unconfirmed, pending, expired, or malformed. Retry only recovery or reconcile manually. |
| `not_recoverable` | Recovery returned HTTP 402. This does not establish that no payment occurred. Reconcile before considering a new ID. |
| `unpaid_error` | The gateway explicitly reports that the prior upstream attempt submitted no payment. The local ID still remains recovery-only. |
| `request_conflict` | The ID is bound to a different body/origin, or the gateway reports a body conflict. Use the original request. |
| `unknown_request` | This state directory has no record of that ID. Locate the original journal. No payment was attempted. |
| `error` | Input, configuration, journal, or read-only operation failed. No automatic retry occurred. |

Only `completed` and `recovered` are successful chat results; other statuses set
MCP `isError`. CLI failures are rejected even if stdout contains plausible JSON.
Malformed answers or receipts never produce a fabricated paid-success result.
Gateway answer retention is 24 hours; local claims are kept indefinitely to
prevent accidental repayment. Do not delete a journal or switch state directories
to retry an ambiguous request. A new ID is a new payment authorization and must
never be generated automatically as a recovery strategy.

## Wiring it into Hermes

Configure the variables above in the environment inherited by the MCP process,
then register an absolute script path:

```bash
hermes mcp add NuriRouter \
  --command "$(command -v node)" \
  --args /absolute/path/to/clients/nuri-router-mcp.mjs
hermes mcp test NuriRouter
```

## Local tests

```bash
node --test clients/nuri-router-mcp.test.mjs
```

The tests use real stdio MCP initialization, discovery and tool calls, a fake
Circle executable, isolated temporary journals, and a loopback HTTP fixture.
They make no external requests and never use a real wallet or payment.
Loopback listening must be permitted by the local sandbox.

To include this suite in the parent-owned `package.json`, append
`clients/nuri-router-mcp.test.mjs` to the existing `scripts.test` command's
`node --test` file list. No dependency changes are needed.
