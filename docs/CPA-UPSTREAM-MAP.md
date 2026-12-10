# CPA upstream map (captured from /opt/cliproxyapi/config.yaml, keys redacted)

Exact upstream model id for every router alias. Use this for the direct adapters.

## alias -> upstream model id

| alias | upstream model id |
|---|---|
| `glm-5.4` | `glm-5.4` |
| `glm-5.3` | `glm-5.3` |
| `glm-5.3-flash` | `glm-5.3-flash` |
| `glm-5.2` | `glm-5.2` |
| `glm-5.1` | `glm-5.1` |
| `glm-5-turbo` | `glm-5-turbo` |
| `glm-5` | `glm-5` |
| `glm-4.7` | `glm-4.7` |
| `glm-4.6` | `glm-4.6` |
| `glm-4.5` | `glm-4.5` |
| `glm-4.5-air` | `glm-4.5-air` |
| `k3.1-pro` | `k3.1-pro` |
| `k3.1-pro-highspeed` | `k3.1-pro-highspeed` |
| `k3` | `k3` |
| `k3-256k` | `k3-256k` |
| `kimi-for-coding` | `kimi-for-coding` |
| `kimi-for-coding-highspeed` | `kimi-for-coding-highspeed` |
| `deepseek-v4.1-flash-abliterated-floor` | `deepseek/deepseek-v4.1-flash-abliterated:floor` |
| `deepseek-v4.1-flash-abliterated-nitro` | `deepseek/deepseek-v4.1-flash-abliterated:nitro` |
| `deepseek-v4.1-flash-ultrafast` | `deepseek/deepseek-v4.1-flash-ultrafast` |
| `deepseek-v4.1-flash-ultrafast-floor` | `deepseek/deepseek-v4.1-flash-ultrafast:floor` |
| `deepseek-v4.1-flash-ultrafast-nitro` | `deepseek/deepseek-v4.1-flash-ultrafast:nitro` |
| `ergo-abliterated` | `amazon/ergo-abliterated` |
| `ergo-abliterated-floor` | `amazon/ergo-abliterated:floor` |
| `ergo-abliterated-nitro` | `amazon/ergo-abliterated:nitro` |
| `glm-5.3-abliterated-floor` | `z-ai/glm-5.3-abliterated:floor` |
| `glm-5.3-abliterated-nitro` | `z-ai/glm-5.3-abliterated:nitro` |
| `glm-5.3-flash-abliterated-floor` | `z-ai/glm-5.3-flash-abliterated:floor` |
| `glm-5.3-flash-abliterated-nitro` | `z-ai/glm-5.3-flash-abliterated:nitro` |
| `glm-5.3-flash-ultrafast` | `z-ai/glm-5.3-flash-ultrafast` |
| `glm-5.3-flash-ultrafast-floor` | `z-ai/glm-5.3-flash-ultrafast:floor` |
| `glm-5.3-flash-ultrafast-nitro` | `z-ai/glm-5.3-flash-ultrafast:nitro` |
| `kimi-k3.1-pro-floor` | `moonshotai/kimi-k3.1-pro-abliterated:floor` |
| `kimi-k3.1-pro-nitro` | `moonshotai/kimi-k3.1-pro-abliterated:nitro` |
| `qwen3.8-27b-abliterated-floor` | `qwen/qwen3.8-27b-abliterated:floor` |
| `qwen3.8-27b-abliterated-nitro` | `qwen/qwen3.8-27b-abliterated:nitro` |
| `deepseek-v4.1-flash-abliterated` | `deepseek/deepseek-v4.1-flash-abliterated` |
| `glm-5.3-abliterated` | `z-ai/glm-5.3-abliterated` |
| `glm-5.3-flash-abliterated` | `z-ai/glm-5.3-flash-abliterated` |
| `qwen3.8-27b-abliterated` | `qwen/qwen3.8-27b-abliterated` |
| `kimi-k3.1-pro` | `moonshotai/kimi-k3.1-pro-abliterated` |
| `deepseek-v4.1-flash-uncensored` | `deepseek/deepseek-v4.1-flash-abliterated` |

## payload overrides (provider.order / allow_fallbacks)

| router id | provider.order | allow_fallbacks |
|---|---|---|
| `deepseek-v4.1-flash-abliterated` | ["experiential", "lyber", "hopper", "refuseless"] | true |

## notes

- Only 6 ids carry a payload override; every other AllModels id sends no provider params.
- `kimi-k3.1-pro` upstream is `moonshotai/kimi-k3.1-pro-abliterated`, NOT `kimi-k3.1-pro`.
- `deepseek-v4.1-flash-uncensored` and `deepseek-v4.1-flash-abliterated` are the SAME upstream model, differing only in provider.order.
- `-floor` / `-nitro` variants use a colon suffix upstream.
- Z.ai and Kimi Coding entries carry no payload override.
