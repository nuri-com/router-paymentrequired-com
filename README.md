# LLM x402 router

An isolated x402 testnet payment proxy for the existing LLMGateway deployment. Task: https://github.com/nuri-com/emino-swarm-board/issues/53.

## Scope

Buyer -> x402 v2 Circle Gateway nanopayment -> private LLMGateway -> subscription upstream -> real model response.

Only Base Sepolia test USDC. Initial model: `subs/gpt-6-astra`. L402, all-model rollout, commercial pricing, mainnet and changes to the local Codex account are out of this slice. No public bearer-only inference bypass.

Implementation and real payment evidence are pending. A model catalog listing, successful install, or HTTP 200 health response does not prove paid inference.
