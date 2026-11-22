# Prepaid realtime streaming

`POST /v1/chat/completions` with `stream:true` uses prepaid credits. Non-stream requests retain the existing exact-after-answer flow.

1. Send an unsigned streaming request. HTTP 402 contains an x402 `$1` exact challenge and, when configured, an L402 BOLT11 challenge. No inference occurs.
2. Pay through either rail.
   - **x402:** submit `PAYMENT-SIGNATURE` to `POST /v1/credits`; save the returned `credit_key`.
   - **L402/pi402:** retry the original streaming request with `Authorization: L402 <macaroon>:<preimage>`. The paid retry immediately returns SSE; the same credential reuses the remainder.
3. x402 requests use `Authorization: Bearer <credit_key>` on subsequent streaming requests.

Each host uses its own resource identity: `https://router.paymentrequired.com/v1/credits` or `https://router.nuri.com/v1/credits`. Payment signatures are host-bound; buy and stream through the same host.

```bash
curl -N https://router.nuri.com/v1/chat/completions \
  -H "Authorization: Bearer $CREDIT_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"k3.1-pro","messages":[{"role":"user","content":"Hello"}],"stream":true,"stream_options":{"include_usage":true}}'
```

Upstream `reasoning_content`, `content`, `tool_calls`, `finish_reason` and `usage` pass through. The terminal `event: credit` reports actual model-tariff debit and reusable remainder. `GET /v1/credits` with the credential returns the durable balance. One credit permits one active stream; concurrent use returns 409. A failed upstream or missing final usage debits nothing and is labelled in the credit event. The new-host nginx proxy must disable response buffering (`proxy_buffering off`).

Secrets are bearer credentials: never log or commit them. The merged production configuration retains `./l402-issuer-nuri.mjs`; the optional Spark issuer and `SPARK_WALLET_MNEMONIC` are not required for this deployment. **This prepaid-streaming branch is local and undeployed.** Cutover still requires private-upstream migration, a fresh consistent backup, payment quiescence, explicit approval, and deployment/rollback verification.
