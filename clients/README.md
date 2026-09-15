# NuriRouter — local MCP bridge

`nuri-router-mcp.mjs` is a stdio MCP server that puts the router in front of an
agent and pays for it from the operator's own wallet.

It exists because of a hard limit: a plain MCP client cannot sign an x402
payment. The router's hosted `/mcp` therefore lets any client *see* the paid
`chat` tool but never pay it. This bridge runs next to the agent and settles the
call through the `circle` CLI, so the money comes from the operator's Circle
agent wallet and never from a shared server key.

## Tools

| tool | money | what it does |
| --- | --- | --- |
| `router_models` | none | lists the 130 sold models, tariff and limits |
| `router_balance` | none | Gateway + vanilla USDC of the funding wallet |
| `router_chat` | **0.01 USDC per answer** | asks a model and settles one Gateway-rail payment |

`router_chat` spends real money on every call. There is no free retry: one call,
one settlement.

## Wiring it into Hermes

```bash
hermes mcp add NuriRouter \
  --command "$(command -v node)" \
  --args /absolute/path/to/clients/nuri-router-mcp.mjs
hermes mcp test NuriRouter
```

Use an **absolute** path for the script. Hermes stores the argument verbatim and
a relative path resolves against whatever directory a later session happens to
start in.

## Configuration

| variable | default | meaning |
| --- | --- | --- |
| `NURI_ROUTER_ORIGIN` | `https://router.paymentrequired.com` | router to talk to |
| `CIRCLE_WALLET_ADDRESS` | `0x6f3aeb141dada22a3f84263fe66b60c019355be2` | wallet that pays |
| `CIRCLE_WALLET_CHAIN` | `BASE` | chain of that wallet |
| `NURI_ROUTER_MAX_USDC` | `0.01` | per-call ceiling handed to the CLI |
| `CIRCLE_BIN` | `circle` | path to the Circle CLI |

No key material is read, stored or forwarded here; the wallet is named by
address only and the CLI signs under the operator's own session.

## Funding

`router_chat` uses the Gateway rail, so it needs a Circle **Gateway** balance,
not just on-chain USDC. `router_balance` reports both and tells you how many
calls are left. When a payment is submitted but the answer never arrives, the
CLI writes the details to `~/.circle-cli/payments/` — reconcile that file rather
than repeating the call.
