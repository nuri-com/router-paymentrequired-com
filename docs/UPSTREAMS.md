# Upstream providers in our private llmgateway (DevPass / LLMGateway.io credits)

Scope: how a paid upstream provider becomes selectable inside **our private
llmgateway** (`ghcr.io/theopenco/llmgateway-unified`, VPS `ubuntu-4gb-nbg1-1`,
inference on loopback 4001 / admin 4002), using **DevPass (LLMGateway.io
Credits)** as the first instance. Written for issue #11 and the Wave-1 packets.

Everything below is read out of the deployed runtime's own source — the four
credential-codec files are vendored in `vendor/llmgateway-runtime/` and the rest
is cited by `path:line` inside the image (`/app/…`). Nothing here is inferred
from behaviour we have not read.

Codec provenance: image `llmgateway-unified:latest`, OCI index
`sha256:6e1a02cf7e45eef9f5e0f5298a111153fc8c2a9eff00cc884b5134071e86a38f`,
linux/amd64 manifest `sha256:9213e876f96ae50e153f13fe483a7de7099612f0b14110c0fcf9c9e6ea33994b`,
app-source layer `sha256:f314f36d06a837dd3e7e662965ad157e8cc15158dba9d3f26ec2c36057a5ac57`.
The image's `org.opencontainers.image.revision` label is
**`1267015607e1cdb9979cfde99d85be0f5b51604e`**, and all four vendored files are
byte-identical to that commit (sha256 checked in
`scripts/llmgateway-provider-key.test.mjs`).

---

## 1. The provider model: a custom provider key, not a catalogue provider

`provider_key` (schema `packages/db/src/schema.ts:1878-2004`) is the credential
row. A BYOK row has `provider = 'custom'`, a `name`, a `base_url` and
`organization_id` (non-null; `managed = false`, enforced by
`provider_key_managed_org_scope`, `schema.ts:1995-1998`).

Our DevPass row (parent-authored, name `llmgateway-devpass`):

| column | value |
| --- | --- |
| `provider` | `custom` |
| `name` | `llmgateway-devpass` |
| `base_url` | **must be `https://api.llmgateway.io`** — see §3, the current `/v1` suffix is wrong |
| `options` | `{"provider":"openai"}` — inert: `ProviderKeyOptions` (`schema.ts:1808-1855`) has no `provider` key, so nothing reads it |
| `allowed_models` | **must stay NULL** — the API rejects it on custom providers (`apps/api/src/routes/keys-provider.ts:210`) |
| `custom_models_only` | recommended `true` once the catalogue rows exist |
| `status` | `active` (`findCustomProviderKey` filters on it, `cached-queries.ts:487`) |

Model catalogue rows live in `custom_model` (`schema.ts:2010-2066`), one per
`provider_key_id`: `model_name` is the id used after the provider prefix,
`input_price` / `output_price` / … are **USD per token as text** ("3.0e-6"), and
`context_size` / `max_output` / capability flags are enforced before the request
is forwarded.

Why the catalogue matters: without a matching row the request still works but is
**unbilled** (`apps/docs/content/features/custom-providers.mdx`, "Cost
attribution"), so our 4 rows (`gpt-4o-mini`, `gpt-4.1-mini`, `gpt-4.1-nano`,
`kimi-k3`) are the mechanism that turns upstream usage into invoiceable cost. With
`custom_models_only = true` an unknown model is a 400 instead of a silent
zero-cost request.

## 2. Model selection syntax (what a caller sends)

```
"model": "llmgateway-devpass/gpt-4o-mini"
```

`apps/gateway/src/chat/tools/parse-model-input.ts:67-80`: the segment before `/`
is looked up in the provider catalogue; if it is not a known provider id it becomes
`customProviderName` with `requestedProvider = "custom"` and the remainder is the
model name (passed through verbatim for custom providers,
`parse-model-input.ts:91-94`). The custom name must match
`/^[a-z]+(-[a-z]+)*$/` (`packages/shared/src/custom-providers.ts:3`) —
`llmgateway-devpass` qualifies.

Resolution is org-scoped: `findCustomProviderKey(project.organizationId, name)`
(`apps/gateway/src/lib/cached-queries.ts:472-504`) requires
`status = 'active' AND provider = 'custom' AND name = ? AND organization_id = ?`,
so the caller's API key must belong to a project in the organization that owns the
row; otherwise the request fails with
`Provider '<name>' not found.` (`apps/gateway/src/chat/chat.ts:3315-3325`).
The model id after the prefix is matched exactly against
`custom_model.model_name` (`cached-queries.ts:512+`).

## 3. Base URL: the gateway appends the endpoint itself  ⚠️

`packages/actions/src/get-provider-endpoint.ts:632-637` uses the row's `base_url`
as-is for `custom`, and `:1061` returns

```
`${url}/v1/chat/completions`
```

So the row must store **`https://api.llmgateway.io`**. With today's value
`https://api.llmgateway.io/v1` the upstream URL becomes
`https://api.llmgateway.io/v1/v1/chat/completions`. The same rule is stated
(and enforced with `PROVIDER_BASE_URL_ENDPOINT_PATH_MESSAGE`) in
`packages/shared/src/custom-providers.ts:20-28` /
`apps/api/src/routes/airside.ts:1950`. Fix (parent's call, one line):

```sql
UPDATE provider_key
   SET base_url = 'https://api.llmgateway.io', updated_at = now()
 WHERE name = 'llmgateway-devpass' AND base_url = 'https://api.llmgateway.io/v1';
```

## 4. Credential boundary (encryption at rest)

The gateway never stores a provider token in plaintext for new rows:
`token_ciphertext`, `token_masked`, `token_hash` (`schema.ts:1887-1900`), with

```sql
check ("provider_key_token_xor", (token IS NULL) <> (token_ciphertext IS NULL))
```

(`schema.ts:1989-1992`) — **exactly one** storage form per row. `readProviderKey`
keys off `token_ciphertext` alone and throws `Provider key ciphertext is missing`
when it is NULL (`packages/actions/src/provider-key/read.ts:33-41` — that throw is
line 35, the exact failure the parent hit; the gateway calls it for the request
token at `apps/gateway/src/chat/chat.ts:5731`, `:5876` and
`apps/gateway/src/chat/tools/resolve-provider-context.ts:632`, `:674`).

Ciphertext format (`packages/actions/src/provider-key/crypto.ts`):

```
llmgw:v2:<kid>:<iv>:<ct>:<tag>
  kid = hex(HKDF-SHA256(secret, info="gateway-secret-key-id:v1", 4 bytes))   # :60-70 api-key-hash
  key = HKDF-SHA256(secret, salt="", info="provider-key-token:v1", 32 bytes) # crypto.ts:48-58
  AES-256-GCM, 12-byte IV, 16-byte tag, base64url without padding
  AAD = "provider_key|<row id>|<org scope>"                                  # crypto.ts:59-61
  org scope = organization_id, or "llmgateway:managed" when NULL             # read.ts:22-28
```

Consequences worth stating plainly:

- The ciphertext is **bound to the row id and organization id**. It cannot be
  copied to another row or org (GCM verification fails) and it cannot be moved
  later — a re-home means a fresh encode.
- `token_masked` comes from `packages/shared/src/mask-token.ts:17-41` (first 12
  chars + up to 5 bullets) and `token_hash` is
  `hex(HMAC-SHA256(current secret, token))` (`api-key-hash.ts:72-80`). Both are
  derived, not the credential; only `token_hash` + `token_masked` are shown in
  the admin UI.
- The keyring is the env var `GATEWAY_API_KEY_HASH_SECRET` (`api-key-hash.ts:5`),
  comma-separated, **newest first**; the first entry encrypts new rows, older
  entries keep old ciphertexts decryptable (`api-key-hash.ts:15-46`). A v2
  ciphertext whose `kid` is absent from the keyring fails with "encrypted with key
  id …, which is not in the keyring" (`crypto.ts:150-200`). Do not drop the old
  secret before re-encrypting.
- Where the material lives: the **raw DevPass key** in 1Password, Development
  item `6tlmt6a7wxccjsq2mqmz6ohque` ("LLMGateway.io DevPass API Key"); the
  **keyring secret** in the VPS gateway runtime env (`GATEWAY_API_KEY_HASH_SECRET`)
  — the same value the unified container is started with. Neither ever enters git,
  a log, an issue or a public surface. Our tool reads the key from 1Password/stdin
  and the secret from the env file, and writes only mode-600 SQL.

## 5. Repairing the broken row

`scripts/llmgateway-provider-key.mjs` reproduces the codec offline and emits the
UPDATE (it never prints the key, the secret or the ciphertext to stdout).

```sh
cd <worktree>
# 1. find the real ids (no secrets touched)
node scripts/llmgateway-provider-key.mjs --discovery        # run in psql

# 2. build the repair SQL: key from 1Password via stdin, keyring from the env file
op read "op://Development/LLMGateway.io DevPass API Key/credential" \
  | node scripts/llmgateway-provider-key.mjs \
      --row-id <provider_key.id> --org-id <organization_id> \
      --key-stdin --secret-file /path/to/runtime.env \
      --sql-out /tmp/devpass-repair.sql        # mode 600, delete after use

# 3. prove it before/after the UPDATE
node scripts/llmgateway-provider-key.mjs --verify "$(grep -oP "token_ciphertext = '\K[^']+" /tmp/devpass-repair.sql)" \
  --row-id <id> --org-id <org> --secret-file /path/to/runtime.env \
  --expect-key-file <(op read "op://Development/LLMGateway.io DevPass API Key/credential")
```

The generated SQL sets `token = NULL` (required by the XOR check, and safe:
every read path resolves through `token_ciphertext`), `token_ciphertext`,
`token_masked`, `token_hash`, and prints pre/post-flight SELECTs so the operator
sees that exactly one storage form remains.

## 6. Provider-reported cost

Upstream responses carry `usage.cost_details`
(`apps/docs/content/features/cost-breakdown.mdx:75-78`):

| field | meaning |
| --- | --- |
| `upstream_inference_prompt_cost` | upstream prompt cost, USD |
| `upstream_inference_completions_cost` | upstream completion cost, USD |
| `upstream_inference_cost` | prompt + completion |
| `total_cost` | what our gateway billed (LLM Gateway's own field) |

The gateway parses/forwards them (`apps/gateway/src/chat/chat.ts:1468`,
`apps/gateway/src/chat/tools/transform-response-to-openai.ts:156`).

Privacy rule for this product: `upstream_inference_*` is **our** cost of goods —
it feeds the invoice/ledger privately (internal only). Public surfaces (landing,
proofs, receipts, paid responses) may show our own price and the completion; they
must never expose the upstream split or the credential that produced it. The
provider key label is likewise never surfaced to a tenant that happens to fall
back onto managed credits (`read.ts:78-97`, "THE SECURITY GATE FOR CREDENTIAL
LABELS LIVES HERE").

## 7. Verification status of this document

- Codec parity: 27 tests in `scripts/llmgateway-provider-key.test.mjs`, run with
  `node --test scripts/llmgateway-provider-key.test.mjs` (also wired into
  `npm test`). They execute the vendored runtime sources and assert the runtime's
  own `readProviderKey` / `readProviderKeyMask` accept the tool's output, that
  `token_masked` / `token_hash` equal the runtime's `maskToken` /
  `getApiKeyFingerprint`, that AAD/row/org binding and tamper detection hold, and
  that the CLI's on-disk SQL ciphertext decrypts back to the exact key.
- Not verified here (out of packet, needs SSH + live service): that the running
  container reports revision `126701560…` (`docker inspect … | grep revision`),
  that the row's `base_url` and catalogue rows are as documented, and that
  `llmgateway-devpass/gpt-4o-mini` completes end-to-end. Those remain the parent's
  live steps.
