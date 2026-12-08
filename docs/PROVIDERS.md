# Provider map and runtime behavior

This is the current router architecture after the Antigravity removal. It describes configured routes, not a claim that every upstream is healthy at every moment.

## Configured model providers

The deployment has 44 catalog entries: virtual `auto` plus 43 concrete models. Eighteen concrete models consume flat-rate subscriptions; 25 consume per-token upstream credit.

| Provider | Count and model IDs | Router path | Upstream billing |
| --- | --- | --- | --- |
| Z.ai Coding Plan | 11: `glm-4.5`, `glm-4.5-air`, `glm-4.6`, `glm-4.7`, `glm-5`, `glm-5-turbo`, `glm-5.1`, `glm-5.2`, `glm-5.3`, `glm-5.3-flash`, `glm-5.4` | CLIProxyAPI on loopback port 8317 | Subscription quota |
| AllModels | 25: `deepseek-v4.1-flash-abliterated`, `deepseek-v4.1-flash-ultrafast`, `deepseek-v4.1-flash-uncensored`, `ergo-abliterated`, `glm-5.3-abliterated`, `glm-5.3-flash-abliterated`, `glm-5.3-flash-ultrafast`, `kimi-k3.1-pro`, `qwen3.8-27b-abliterated`, plus the `-floor` and `-nitro` variants where configured | Same CLIProxyAPI wrapper; provider selection stays upstream | Per token |
| Kimi Coding | 6: `k3`, `k3-256k`, `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding`, `kimi-for-coding-highspeed` | Direct OpenAI-compatible Kimi Coding endpoint | Subscription quota |
| MiniMax M Plan | 1: `minimax-m4`, mapped upstream to `MiniMax-M4` | Direct OpenAI-compatible MiniMax endpoint | Subscription quota |
| Virtual auto | `auto`, plus aliases `router/auto` and `best` | No upstream of its own; selects concrete healthy candidates | Selected model's tariff |

CLIProxyAPI is a wrapper, not a model provider by itself. The router container shares its network namespace and sends wrapped models to `http://127.0.0.1:8317/v1/chat/completions`. Kimi and MiniMax bypass that wrapper. No active Google Antigravity model, credential alias, tariff, compatibility redirect, or quota bucket remains in the router configuration.

## Optional wrappers currently off or separate

| Integration | Current state |
| --- | --- |
| OpenRouter free models | Code exists for explicit free-only routes; no IDs configured. It never enters the paid route. |
| Direct Abliteration.ai | Optional direct API wrapper; no IDs configured. Distinct from AllModels IDs containing `abliterated`. |
| BlockRun | Optional paid `blockrun/*` wrapper through l402.space; no IDs configured. |
| Numes | Optional prepaid-float wrapper; no IDs configured in the deployment and none advertised by live health. Environment configuration can add IDs explicitly. |
| Private Vast GPU | Separate on-demand expert/GPU lifecycle, not an ordinary public catalog model or a background health target. |
| ORBs | Separate fixed-price sandbox service, not an LLM upstream. It uses `glm-5.3-flash` and `glm-4.5-air` through the router's internal route. |

## Request and payment flow

1. Discovery is read-only. `GET /v1/models` returns currently healthy models; `GET /v1/models?all=1` returns every configured ID without making an availability claim. MCP `list_models` deliberately keeps the healthy-only behavior.
2. Background health probes use bounded provider requests. Real upstream failures also update health immediately. Explicit public model requests fail closed instead of silently changing models.
3. Automatic routing uses only healthy candidates. Healthy `minimax-m4` is first for every smart tier and for generic auto fallback. The rest follow `autoTierOrder`; paid recovery stays pinned to the already generated answer instead of rerouting it.
4. Post-priced requests generate and meter an answer first. The answer stays private while the router returns an exact Base USDC invoice through PayAI. A paid identical retry verifies and settles once, then releases the stored answer. Invoice recovery never generates a second answer.
5. Lightning L402 and MPP use the same withheld answer and metering. Prepaid credits support realtime SSE and JSON with actual usage debited. Owner/internal and friend API keys bypass customer settlement but still consume operator provider supply.
6. Recurring jobs spend prepaid credit. ORBs are separately priced at 0.05 USDC per sandbox and have their own queue and execution limits.

## Operational ORBs finding

On 8 December 2026, router liveness was okay but `orbs_healthy` was false. Both authenticated and unauthenticated checks failed during TLS negotiation with `ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR`; no HTTP response or authentication decision occurred. The configured endpoint is an sslip.io name on the separate ORBs agent box. Repair belongs at that box's Caddy/certificate layer, not in payment code or credential rotation. An owned hostname is the durable alternative if shared sslip.io certificate issuance remains unavailable.
