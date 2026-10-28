# Germany tender search with x402 and L402/MPP

Status: candidate on live base `1690130`, 2026-10-28, emino. Not deployed. No real payment has been made.

## Scope

`POST /v1/tenders/search` prepares one Germany tender-search JSON result through Sell to State and withholds it behind one fixed 0.01 USDC quote. The buyer settles the same quote with direct-wallet x402 on Base or Lightning through L402/MPP. `GET /v1/tenders/limits` is free. Daily email alerts and saved-search subscriptions are not part of this slice.

```mermaid
sequenceDiagram
  participant B as Buyer
  participant R as Tender gate
  participant S as Sell to State
  participant P as x402 or Lightning
  B->>R: Search body + private Idempotency-Key
  R->>S: Germany tender search
  S-->>R: JSON result
  R-->>B: 402, x402 + L402/MPP quote
  B->>P: Pay 0.01 USDC or quoted sats
  P-->>R: Authorization or preimage
  R-->>B: Withheld JSON + receipt
```

## Request and payment

Allowed JSON fields: `q`, `sector`, `lifecycle`, `lifecycle_mode`, `published_days`, `sort`, `page`, `per_page`. The gate forces `scope=tenders` and `country=Germany`; `per_page` is capped at 50. A private random UUIDv4 `Idempotency-Key` is required and recovers a completed result without another charge.

The 402 carries `PAYMENT-REQUIRED` plus, when Lightning is configured, one `WWW-Authenticate` header with both L402 and MPP `Payment` challenges. Retry the identical body and key with `PAYMENT-SIGNATURE`, `Authorization: L402 <macaroon>:<preimage>`, or the MPP credential. One SQLite quote enforces one settlement across both rails.

## Configuration

- `SELLTOSTATE_API_KEY`: mounts the routes. Without it the router remains unchanged.
- `OWNER_TOKEN`: optional timing-safe owner bypass. Unset means no bypass.
- `ARKADE_RECEIVE_URL`, `ARKADE_CRED_ID`, `ARKADE_CLIENT_PK33`: optional Nuri Arkade receive-service identity. The router holds no wallet seed and calls `/api/arkade/receive/invoice`.
- `ARKADE_RECEIVE_GRANT`: optional inbound-only bearer grant for that service. Grant issuance/revocation belongs to the passkey-protected Nuri wallet admin path.
- `tenders` in `deployment-direct.json`: fixed price, quote TTL and unpaid-quote cap.

The Arkade invoice expiry is clamped to the quote TTL. BTC/USD conversion uses cached Coinbase spot and rounds sats up. Issuer or price-feed failure degrades a new quote to x402-only. Lightning preimage proof releases the JSON; claiming the resulting Arkade VTXO remains a separate Nuri wallet operation. Public solver-card minimums can reject micro-invoices, so production activation must prove the quoted amount against the configured solver or use our own solver corridor.

## Verification boundary

`tender-search.test.mjs` covers x402, L402, MPP, replay, concurrency, cross-rail double-charge prevention, invalid proofs, upstream failure, owner bypass and dark Lightning degradation with fixtures. These tests are not chain or real-money evidence. Live activation still requires the upstream API key, the Arkade receive identity, deployment, an x402 purchase and a separate Lightning purchase with delivered JSON.
