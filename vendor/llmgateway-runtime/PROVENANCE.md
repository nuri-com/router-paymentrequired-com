# Vendored LLM Gateway provider-key codec (runtime snapshot)

These four files are **byte-identical copies of the credential codec that ships
inside the deployed private gateway image**. They are vendored so the test suite
can execute *the runtime's own code* instead of a re-implementation — the
runtime's `@llmgateway/*` packages are not published to npm and are not present
in `node_modules`, so there is nothing to import from there.

## Provenance

Source image: `ghcr.io/theopenco/llmgateway-unified:latest`
(OCI image index `sha256:6e1a02cf7e45eef9f5e0f5298a111153fc8c2a9eff00cc884b5134071e86a38f`,
linux/amd64 manifest `sha256:9213e876f96ae50e153f13fe483a7de7099612f0b14110c0fcf9c9e6ea33994b`)

Upstream repository: <https://github.com/theopenco/llmgateway>
Revision recorded in the image labels
(`org.opencontainers.image.revision`): `1267015607e1cdb9979cfde99d85be0f5b51604e`
(`org.opencontainers.image.version` = `main`).

App source layer:
`sha256:f314f36d06a837dd3e7e662965ad157e8cc15158dba9d3f26ec2c36057a5ac57`
(105,425,999 bytes), files extracted from `/app/…` inside that layer.

| Vendored path | Path inside the image | sha256 |
| --- | --- | --- |
| `provider-key/crypto.ts` | `/app/packages/actions/src/provider-key/crypto.ts` | `aa896f7b0b8234a5b8476bcfe61c09993bad58d3bea0694567cbcfdc3c992d0c` |
| `provider-key/read.ts` | `/app/packages/actions/src/provider-key/read.ts` | `cd17873d81caf9848716581f3fe1ab351d3145232af486543ca6db6a975f6456` |
| `shared/api-key-hash.ts` | `/app/packages/shared/src/api-key-hash.ts` | `31a52ceb7c86502c1fee8ac875abae9307c1bc97d37016b17e8a55ed8b3c60c1` |
| `shared/mask-token.ts` | `/app/packages/shared/src/mask-token.ts` | `5e301c1cbae290dac08e4187aa0dd9316dac2e67ba3e49c48e9559ee67547a78` |

`scripts/llmgateway-provider-key.test.mjs` recomputes these digests on every run
and fails if a vendored byte changed.

## How they were extracted (reproducible)

The image is public, so an anonymous pull is enough — no credentials involved:

```sh
docker pull ghcr.io/theopenco/llmgateway-unified:latest
docker create --name llmgw-snapshot ghcr.io/theopenco/llmgateway-unified:latest
docker cp llmgw-snapshot:/app/packages/actions/src/provider-key/crypto.ts .
docker cp llmgw-snapshot:/app/packages/actions/src/provider-key/read.ts .
docker cp llmgw-snapshot:/app/packages/shared/src/api-key-hash.ts .
docker cp llmgw-snapshot:/app/packages/shared/src/mask-token.ts .
docker rm llmgw-snapshot
shasum -a 256 crypto.ts read.ts api-key-hash.ts mask-token.ts
```

(Equivalently, read the OCI manifest for `latest`, take the linux/amd64 manifest,
and untar the app-source layer `sha256:f314f36d06a837dd3e7e662965ad157e8cc15158dba9d3f26ec2c36057a5ac57`
from the registry — the layer sizes above identify it: 105,425,999 bytes.)

## Why the test rewrites import specifiers

The runtime executes these TypeScript sources directly (`tsx`, no build step;
the image contains no compiled copy), so Node 22's type stripping can run them
as-is — **except** for module specifiers: the sources import
`@llmgateway/shared/api-key-hash` (a workspace package) and `./crypto.js` (a
path that only exists after a TS build). The test copies the files to a temp
directory and rebinds *only* those specifiers to relative `./*.ts` paths,
asserting the exact number of substitutions per file. No other byte differs, and
the digests above are checked before the rewrite.

## Do not edit these files

They are a snapshot of a deployed artifact, not code we own. Update the whole
directory (and the digests above) only when the gateway image revision changes.
