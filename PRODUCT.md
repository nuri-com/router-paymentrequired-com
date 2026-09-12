# Product contract: registration-free LLM router

## User goal

Build an OpenRouter alternative that customers can use without a router account, email signup, router API key, or mandatory prepaid service balance. Customers keep funds in their own wallet and pay per request. Finish the x402 path first. MCP is an additional agent interface; L402/Lightning follows later. L402 already uses Lightning invoices and payment proofs, not a separate third payment rail.

## Current state versus target

The direct-wallet PoC is live on Base: three related Circle-wallet turns across native MCP and HTTP, two models, actual token billing, 0.008679 USDC total, no Gateway deposit. Every payment matched its actual token invoice on chain; confirmed response recovery charged zero. Evidence: public/proof.json. The older 0.001-USDC Polygon Gateway proof remains a separate historical canary, not the no-prepay product.

The direct PoC implements a bounded OpenAI-style subset: GET /v1/models and POST /v1/chat/completions, text messages and max_tokens, plus native MCP. Paid JSON responses were verified end to end. The response-first path is non-streaming; legacy streaming has fixture coverage, not a paid direct-wallet streaming proof. Tool calling, the Responses API and full OpenAI option/model coverage are not yet implemented. An ordinary OpenAI client needs an x402-aware HTTP transport; changing base_url alone does not add payment handling.

## Architecture decisions

1. Keep one canonical OpenAI-style HTTP API and one routing/payment/metering core. Private upstream credentials stay server-side; customer wallet secrets never reach the router or enter MCP tool arguments.
2. Make direct-wallet x402 the required public default. For EVM fixed-price calls, standard exact can debit wallet USDC via a supported authorization scheme without a Circle Gateway deposit. Verify wallet and facilitator support before choosing the precise integration. Existing Gateway batching may remain an explicit optional path, never a required signup/top-up funnel.
3. Required customer billing is per-model actual input/output token usage, not a flat price per call or response. Expose the model and input/output tariffs before authorization. The caller chooses a maximum budget. In the user-approved response-first PoC, prepare the answer privately, read actual usage, issue an exact x402 invoice, then release that same answer after payment. For a future authorization-before-generation path, use x402 upto with a signed ceiling. Include tariff version, actual provider usage and a receipt; never invent missing usage or double-count cached/reasoning tokens. API-backed provider costs and subscription-backed model tariffs are different: subscriptions have no fixed marginal token purchase price, so their selling tariff must be explicitly chosen. Verify real wallet/facilitator support, streaming settlement and idempotency before rollout. An exact actual-usage invoice fulfills usage pricing because its amount is calculated before signing. A flat fixed-price fallback does not.
4. Add a thin MCP interface over the same core, not a second router or second charge. Free model/price discovery, paid inference; MCP initialization and tool discovery remain free. Use an x402-aware MCP client or a wallet-side bridge. Generic MCP support alone does not mean automatic payment support.
5. Add L402 later. Per-request Lightning invoices and suitably scoped payment-bound access tokens can avoid a prepaid router account. Preserve this as a later milestone while x402 is completed.

## Next x402 acceptance slice

- A fresh, non-allowlisted customer wallet can discover model/price and obtain a paid completion without creating a router/Circle account or depositing into router/Circle Gateway credit.
- Wallet -> bounded model request -> privately prepared answer -> actual-token exact invoice -> payment -> answer and verifiable receipt, with no automatic double charge on retries or failures.
- Publish accurate model capabilities, model-specific limits and pricing; broaden OpenAI compatibility with executable tests. Inventory upstream quota, availability and public-service eligibility per provider rather than treating private subscriptions as automatically equivalent to resale APIs.
- Preserve the working canaries while developing/testing direct payments. Do not silently remove the payer restriction, move remaining Gateway funds, or spend beyond a separately bounded live-test authorization.

## Deployment map

The public router is deployed on `hermes-vps`, `46.225.27.102`, not served from the Mac.

- Docker: `llmgateway` (private routing/admin stack), `llm-x402` (testnet), `llm-x402-mainnet` (Polygon mainnet canary), `llm-x402-direct` (Base direct-wallet PoC on loopback 8404).
- System services: CLIProxyAPI subscription upstream on loopback 8317; Caddy HTTPS front end. Paid canaries bind loopback 8402/8403; raw upstream access is private.
- Direct-wallet PoC: `https://x402-direct.46-225-27-102.sslip.io/v1/chat/completions` and `/mcp`. Legacy Polygon Gateway: `https://x402-mainnet.46-225-27-102.sslip.io/v1/chat/completions`.
- Local source/tests: `/Users/eminmahrt/Developer/llm-x402-router`. The Mac's separate original CLIProxyAPI/Codex setup still exists; it is not the public VPS routing process.

## Verified protocol references

- Direct EVM exact: https://raw.githubusercontent.com/coinbase/x402/main/specs/schemes/exact/scheme_exact_evm.md
- Usage-based upto: https://docs.x402.org/schemes/upto.md
- MCP integration: https://docs.x402.org/guides/mcp-server-with-x402.md
- L402: https://docs.lightning.engineering/the-lightning-network/l402.md
