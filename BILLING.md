# Completion billing and MCP

Status: fixed-price implementation/test scaffold for #3; not a deployment claim. **Superseded as the product tariff by the user correction: choose a model and charge actual input/output token usage via x402.** See PRODUCT.md. Do not deploy this fixed-price branch or run the pending paid test as proof of token billing. The new metering/upto flow still needs implementation and verification.

## Customer contract

The introductory price is **0.001 USDC per completed bounded model response**. One text conversation (up to 16 KiB / 16 messages) and up to 512 output tokens; no unpriced tools, multimodal inputs, `n`, or other OpenAI options. This is a fixed beta price, not usage-based pricing or a profitability claim. Actual reported input/output token usage remains in the OpenAI response for later tariff work.

Free: MCP initialization, tool discovery, model list and price quote. HTTP and MCP call the same payment/inference core, with no second paid HTTP hop. Wallet signing stays in the caller's wallet; never send a wallet private key as a tool argument.

1. Validate the complete request and authenticate the exact payment authorization using the official facilitator.
2. Reserve the request and generate a complete bounded response. An upstream HTTP error, malformed response, empty answer, interrupted stream or timeout before settlement incurs no payment.
3. Persist the generated answer before submitting settlement. Settle exactly once, then return the answer with a receipt and request ID.
4. A replay of the same signed payment and request returns its cached answer/receipt without another inference or payment. An optional `Idempotency-Key` also ties fresh authorizations to one logical request, scoped to the verified payer. Reusing a key or payment for a different body is an error.
5. Keep unknown settlement outcomes blocked for reconciliation. Do not retry them with a new payment automatically. A network failure after settlement can occur; retain the successful response for authenticated recovery for 24 hours, with payment tombstones retained beyond response expiry.

SSE responses are buffered and checked for a complete terminal event before charging, then returned in SSE format. This is **not realtime token streaming**. A true usage-based/realtime tariff requires a separately tested authorization-ceiling and final-settlement design; neither partial chunks nor HTTP retries are billing units.

## Supplier risk

Generation happens after a valid payment verification but before settlement. The payer may spend/withdraw funds during generation; settlement can fail and the service absorbs that bounded generation cost. Keep one active generation per verified payer, four globally, with the existing input/output/timeout bounds. No automatic paid-provider fallback. A definitive settlement rejection retains the generated answer so an authenticated retry can settle without regenerating. Ambiguous outcomes never auto-settle again.

## Compatibility

The new separate Base-mainnet deployment accepts standard x402 v2 EIP-3009 USDC directly from the payer's wallet, through the official x402 SDK and PayAI facilitator. It has no payer allowlist, router account/API key, or Gateway deposit requirement. Original Polygon Gateway/testnet canaries stay unchanged.

Direct payment signatures appear in public transaction calldata. To recover a direct-payment response, clients must supply a **private random UUIDv4** in HTTP `Idempotency-Key` or MCP `request_id`, preserve it across retries, and not publish it in receipts/logs. Only its hash is journaled. The key is a per-request recovery capability, not a router account or persistent API key. A public on-chain payment signature alone cannot recover an answer. Requests without a recovery key can still pay normally but cannot recover their response automatically; repeated used payments remain blocked rather than charged again.

The installed Circle CLI was checked with a **zero-USDC signature only**: the Base smart account returned ERC-1271 `0x1626ba7e` for its USDC typed-data signature. That establishes signer compatibility, not a paid settlement proof.

PayAI's documented free tier is up to **1,000 lifetime settlements per receiving wallet**, also subject to a shared-host/IP pool. Minimum payment is **0.001 USDC**. Beyond that, merchant credits cost **0.001 per transaction**, which would consume the entire beta price. This deployment supplies no merchant key and never buys credits, funds an operator wallet, or upgrades automatically. A commercial model/token tariff must cover supplier costs, settlement fees and margin before scaling beyond this capped beta. Sources: https://docs.payai.network/x402/facilitators/pricing.md and live https://facilitator.payai.network/supported.

A `settlement_pending` response, or a failure response carrying a transaction hash, is ambiguous: retain its receipt/answer and block re-settlement until on-chain reconciliation. Do not treat every `success:false` as a terminal unpaid outcome.
