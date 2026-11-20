# Lightning (L402 and Payment)

The paid HTTP and MCP chat flow can offer Lightning beside USDC without generating a second answer. An unsigned request prepares and meters one answer, then returns the x402 requirements and, when configured, a BOLT11 invoice for the same answer.

## Buyer flow

1. Send the normal request and retain its private `Idempotency-Key` and exact body.
2. Read `WWW-Authenticate`. Pay the BOLT11 invoice with a Lightning wallet and retain the preimage.
3. Repeat the identical HTTP request with `Authorization: L402 <macaroon>:<preimage>`.
4. MCP clients instead put that credential in `params._meta["l402/authorization"]`.

The response includes `X-Charged-Sats`, the usage, BTC/USD price source and receipt. Replaying the proof or private idempotency key returns the retained answer with zero new charge. The `Payment` authentication scheme is also emitted for compatible MPP clients.

For MPP Lightning charge, the base64url request uses `amount` as a decimal string and `currency: "BTC"`. A paid MPP response also carries `Payment-Receipt`, whose base64url JSON contains `method: "lightning"`, the challenge ID, payment-hash reference, `status: "success"`, and settlement timestamp. It never contains the preimage. MPP credentials must echo the complete issued challenge, and responses carrying `Payment-Receipt` use `Cache-Control: private`; 402 challenges retain `Cache-Control: no-store`.

## Operator configuration

`deployment-direct.json` selects `./l402-issuer-nuri.mjs` and a 340-sat minimum. Lightning invoices are issued through the public LNURL-pay address **emino@nuri.com**, so no wallet mnemonic or private wallet credential is needed. The adapter verifies the LNURL identity, HTTPS callback, BOLT11 amount and payment hash. Its configured minimum matches the account's currently advertised 340,000 msat minimum.

x402 payments use **emino.nuri.eth**, pinned to its independently verified resolution `0xd353663587c3eFbeF566cbA5527D755D624E0205`. The same resolved address is pinned in the expert client's payment policy.

The issuer decodes and validates every BOLT11 invoice, including its amount and payment hash. BTC/USD conversion uses cached Coinbase spot prices and rounds up to whole sats. If the wallet or initial price feed is unavailable, the request retains its USDC payment option rather than inventing a Lightning invoice.

## Payment safety

Both rails share one SQLite journal. A Lightning payment retires the corresponding USDC quote atomically; USDC settlement also checks the Lightning row before claiming. One withheld answer can therefore be delivered only once. Uncertain settlement states never trigger automatic repayment.

Before production deployment, back up the journal, verify the destination Arkade Nuri wallet, perform an operator-approved small mainnet payment, test replay/recovery, and confirm monitoring. The unit and MCP fixtures do not move real bitcoin and are not evidence of mainnet settlement.

## Current verification boundary

The full local suite passes **221/221** tests. An independent `mppx@0.19.0` client parsed the actual Express endpoint's MPP challenge, submitted its own serialized credential against a fixture-paid stub invoice, and parsed the returned receipt; zero-charge replay passed. This proves the tested HTTP wire interaction only, not a real MPP Lightning payment.

Two separately approved real Arkade Intents payments each debited 342 sats (340-sat invoice plus 2-sat solver fee) for real invoices issued by the actual local router. In the first attempt, the paid retry occurred after quote expiry and the router returned 409; no expiry state was altered and that invoice was not repaid. In the second attempt, the solver reported paid, the persisted swap revealed a preimage whose SHA-256 matched payment hash `9f4aa0b8d85f7236a8659242033c6d3445d5106658f1e2fb204bd7ce260b8bdf`, and the actual router returned 200 with the withheld answer and `X-Charged-Sats: 340`. The same L402 credential then returned 200 with `X-Charged-Sats: 0` and `X-Idempotent-Replay: true`.

An independent `mppx@0.19.0` client subsequently presented an MPP credential containing that real paid preimage to the actual router. It received the answer with zero new charge and parsed the Lightning receipt, verifying MPP replay with a real payment proof.

A third separately approved 342-sat payment then verified **initial settlement through the MPP credential path**. The solver reported paid, the stored preimage matched payment hash `57a3a457d040dc5066fa7847d4734ab85f4d4e2c8243ece89eb3b7fed8588281`, and the official client's first MPP credential presentation returned 200 with the withheld answer, `X-Charged-Sats: 340`, `X-Idempotent-Replay: false`, `Cache-Control: private`, and a valid Lightning receipt. Replaying that MPP credential returned 200 with zero sats charged. Total testing debit across the expired attempt, successful L402 verification, and successful MPP verification was **1,026 sats**. No production deployment or restart occurred.
