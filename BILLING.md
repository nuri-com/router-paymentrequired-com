# Completion billing and MCP

Status: implementation branch for #3; not a deployment claim.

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

The existing canary accepts Polygon Circle Gateway `GatewayWalletBatched`, not every vanilla x402 wallet. It still requires Gateway funds and its configured payer. Do not remove that restriction silently or describe it as no-prepay. Direct-wallet public access remains #2; retain the exact live compatibility in model/quote discovery and the handoff.
