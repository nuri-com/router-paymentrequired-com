# Prepaid realtime streaming

`POST /v1/chat/completions` with `stream:true` uses prepaid credits. Non-stream requests retain the existing exact-after-answer flow.

1. Send an unsigned streaming request. HTTP 402 contains an x402 `$1` exact challenge and, when configured, an L402 BOLT11 challenge. No inference occurs.
2. Pay through either rail.
   - **x402:** submit `PAYMENT-SIGNATURE` to `POST /v1/credits`; save the returned `credit_key`.
   - **L402/pi402:** retry the original streaming request with `Authorization: L402 <macaroon>:<preimage>`. The paid retry immediately returns SSE; the same credential reuses the remainder.
3. x402 requests use `Authorization: Bearer <credit_key>` on subsequent streaming requests.

Both hosts use the same resource identity after DNS/Caddy cutover: `https://router.paymentrequired.com/v1/credits` or `https://router.nuri.com/v1/credits`. Payment signatures are host-bound; buy and stream through the same host.

```bash
curl -N https://router.nuri.com/v1/chat/completions \
  -H "Authorization: Bearer $CREDIT_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"k3.1-pro","messages":[{"role":"user","content":"Hello"}],"stream":true,"stream_options":{"include_usage":true}}'
```

Upstream `reasoning_content`, `content`, `tool_calls`, `finish_reason` and `usage` pass through. The terminal `event: credit` reports actual model-tariff debit and reusable remainder. `GET /v1/credits` with the credential returns the durable balance. One credit permits one active stream; concurrent use returns 409. A failed upstream or missing final usage debits nothing and is labelled in the credit event. Caddy must keep response buffering disabled (`flush_interval -1`).

Secrets are bearer credentials: never log or commit them. Deployment needs `SPARK_WALLET_MNEMONIC` for L402; x402 remains available if invoice creation fails. Production cutover still requires live-source reconciliation, backup, payment quiescence, human deployment and rollback verification.
