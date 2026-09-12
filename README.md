# LLM Wallet Router

Proof of concept: choose a model, pay its actual input/output usage with your own wallet, receive the answer. No router account, router API key, subscription or mandatory Gateway deposit.

## Live endpoints

- Landing and setup: https://x402-direct.46-225-27-102.sslip.io/
- Native Streamable HTTP MCP: https://x402-direct.46-225-27-102.sslip.io/mcp
- OpenAI-style base URL: https://x402-direct.46-225-27-102.sslip.io/v1
- Free model/tariff catalog: https://x402-direct.46-225-27-102.sslip.io/v1/models
- Paid proof: https://x402-direct.46-225-27-102.sslip.io/proof.json

MCP tools: free `list_models`, free non-payable `quote`, paid `chat`. Ordinary OpenAI/MCP clients need an x402-aware transport or wallet bridge; a URL alone does not sign payments.

## Real paid result

Three related Circle-wallet turns completed over MCP, HTTP, MCP, using `subs/gpt-6-astra` and `subs/gpt-5.6-luna`. Actual usage: 1,674 input tokens, 335 output tokens. Total **0.008679 USDC**, three confirmed Base transactions, three identical paid-answer replays with **zero extra charge**. Transaction gas was paid by the facilitator, not the buyer. Public evidence: `public/proof.json`.

Tested payment code: `4116d99f49675e5fe8994a18c4215e959edf3deb`. `npm test`: 100/100 local fixture tests. These are separate from the real payments and model answers.

## Billing

```text
request -> answer prepared privately -> actual-token invoice
        -> exact x402 wallet payment -> answer + receipt
```

Base USDC, official x402 v2 `exact` / EIP-3009, PayAI facilitator. Exact means the signed invoice amount, not a flat per-call price. Beta-1: 1 USDC/million input tokens + 3 USDC/million output tokens + 0.002 USDC/request; ceiling 0.01 USDC/request. This is a selling tariff, not supplier-cost pass-through. Details and failure/recovery contract: [BILLING.md](BILLING.md).

An unsigned chat prepares bounded real upstream work but withholds the answer. The provider bears that unpaid compute in this PoC. Unknown settlements require reconciliation and never auto-charge again. Text-only non-streaming subset, not full OpenAI feature parity.

## Run and test

Node 22.22.3; pinned dependencies and Docker base digest.

```sh
npm ci --ignore-scripts
npm test
# UPSTREAM_KEY is a private server credential, not a customer API key.
CONFIG_FILE=./deployment-direct.json node --env-file=.env server.mjs
# Free live discovery only; no signatures or transfers:
node check-conversation.mjs
```

`check-conversation.mjs --pay` is an explicit real-money operator test, never a routine smoke check. It records one-shot intents, requires a fresh `POC_RUN`, caps three payments at 0.03 USDC total, checks each chain receipt, and stops on ambiguity. Do not rerun a stopped paid run before reconciliation. Circle signs remotely; no wallet private key is extracted.

## Deployment and legacy canaries

VPS `46.225.27.102`: `llm-x402-direct` binds loopback 8404 behind Caddy HTTPS; private LLMGateway inference remains on 4001, CLIProxyAPI on 8317. Runtime image excludes client scripts, proofs/private signatures and Git history.

The default `deployment.json` remains the isolated Base Sepolia Gateway canary on 8402. `deployment-mainnet.json` remains the separately funded, payer-restricted Polygon Gateway canary on 8403. They were not replaced or used for this direct-wallet proof. The retired Base `upto` code remains regression-tested but is not selected by `deployment-direct.json`.

Task: https://github.com/nuri-com/llm-x402-router/issues/5. Coordination: https://github.com/nuri-com/emino-swarm-board/issues/53. This is a technical PoC, not a production service guarantee.
