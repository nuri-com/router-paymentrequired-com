# Actual-token billing: exact invoice after answer preparation

## Current PoC contract

`deployment-direct.json` selects `paymentMode: exact-after-answer`, Base USDC and the official x402 v2 exact/EIP-3009 SDK with PayAI. Model selection, HTTP and MCP use one billing core (`postpriced.mjs`) and durable SQLite journal.

Beta-1 selling tariff: **1 USDC per million input tokens**, **3 per million output tokens**, plus **0.002 USDC per completed request**. Maximum bill **0.01 USDC**. Integer calculation in atomic USDC: `2000 + input_tokens + 3 * output_tokens`. Missing/invalid provider usage or over-cap bills cause no settlement. The exact signed invoice amount is reported separately from the client budget; no estimated ceiling is charged as if it were actual usage.

## One paid response

1. Discover model and tariff for free. `quote` is a non-payable estimate, not an invoice. The client sets its budget.
2. Send the bounded text request unsigned. Generate and persist the real answer privately; meter actual provider-reported input/output tokens. Return a native HTTP/MCP 402 with the exact invoice amount, withholding the answer.
3. The buyer checks the invoice and signs precisely that amount. The payment resource contains an opaque private invoice URL. The server binds it to the exact model/body/price and verifies via the official facilitator before reserving any nonce.
4. Atomically claim both invoice and payment nonce, rechecking expiry after awaited verification. Persist `settlement_unknown` before external settlement. Save a valid receipt before releasing the answer.
5. Preserve the private recovery key/invoice capability. A confirmed paid response replays with the same answer/receipt and zero new charge. Unknown/pending settlement never automatically resettles.

## Recovery and failure

Use a private random UUIDv4 as HTTP `Idempotency-Key` or MCP `request_id`. Preserve it across retries. Invoice URLs and recovery keys are private capabilities, not router accounts or permanent API keys. Never publish them. On-chain signatures alone are public calldata and cannot locate an answer without the private invoice capability.

A repeated same-body unpaid request with the private recovery key returns the paid cached answer. A repeated original payment plus its private invoice URL also recovers it. Different bodies cannot reuse an invoice. Both nonce and invoice locks prevent double billing even when distinct signed nonces race for the same answer.

Verification failure submits no settlement. Definite settlement rejection retains the answer and rejection details. Transport loss, `settlement_pending`, ambiguous hashes, malformed receipts and receipt mismatches stay blocked for manual reconciliation. No automatic refunds or atomic delivery guarantee: settlement can succeed before a process/network failure; a retained answer and exact chain receipt enable reconciliation, not blind re-payment.

## PoC limits

Text messages only, <=16 messages, <=16 KiB request, <=512 output tokens. The direct path buffers JSON and does not offer live token streaming. Unsupported OpenAI features are outside this slice.

Unpaid generation costs the provider compute. Admission caps: two concurrent generations and eight outstanding unpaid invoices including in-flight reservations; unpaid invoices expire after ten minutes. This mitigates but does not eliminate unpaid-compute abuse. No commercial availability or unrestricted scale claim.

The exact EIP-3009 path requires no token allowance or Gateway deposit. An earlier bounded 0.05-USDC Permit2 allowance was prepared for the failed `upto` experiment; it is not consumed or needed by this path. The two old failed authorizations were checked unused and expired. No facilitator top-up, new Gateway deposit, merchant-credit purchase or subscription upgrade was performed.

## Verified owned-wallet run

Payment code `4116d99f49675e5fe8994a18c4215e959edf3deb`: three related turns (MCP, HTTP, MCP), two selected models, **1,674 input + 335 output tokens**, costs **0.002592 + 0.002906 + 0.003181 = 0.008679 USDC**. Each exact invoice equals the buyer's on-chain USDC debit and seller's credit. Three confirmed replays cost zero. Buyer transaction gas: 0 ETH; facilitator transactions paid the gas.

Machine-readable public answers, token counts and transaction hashes: `public/proof.json`. Private signing/recovery evidence is excluded from Git and the Docker image. Local fixture suite: 156/156 at this revision, distinct from this live proof. Legacy Polygon Gateway/testnet deployments remain isolated and unchanged.
