# Owner GPU controls

Run from this repository with its existing dependencies installed. The owner's
local installation also provides `abliterated status`,
`abliterated start --confirm-paid` and `abliterated stop --confirm-delete`
through `~/.local/bin`.
Credentials
come from `ABLITERATED_ROUTER_KEY` or the private, owner-only file
`~/.pi/agent/abliterated-router.key`. Never supply the Vast account key.

```sh
npm run gpu -- status
npm run gpu -- status --json
npm run gpu -- start --confirm-paid
npm run gpu -- status --watch
npm run gpu -- stop --confirm-delete
```

Start enables the endpoint and sends one fixed, short inference test. The CLI
waits up to 30 minutes for a nonempty model answer while printing status to stderr.
A real trial loaded the model after 18 minutes, but the native benchmark was still
running when the former 20-minute request deadline aborted it. This startup
limit is separate from the 21-minute idle threshold. It does not
automatically repeat failed paid starts. Stop blocks restarts, destroys the
endpoint's workers and temporary storage, and reads back removal. Unique files
must not be kept on disposable workers.

## MCP

Use the installed MCP SDK through the same local client, not the public paid
`/mcp` endpoint. Example client configuration:

```json
{
  "mcpServers": {
    "abliterated": {
      "command": "node",
      "args": ["/absolute/path/to/repository/clients/abliterated.mjs", "mcp"]
    }
  }
}
```

Tools:

- `gpu_status`: passive status, startup phase and idle countdown.
- `gpu_start({"confirm_paid":true})`: requires owner approval; starts a bounded
  response test in the background. Poll `gpu_status` while it boots.
- `gpu_stop({"confirm_delete":true})`: requires approval to delete the temporary
  workers and their storage. Wait for `zero_resources_verified=true`.

Keep the MCP process connected during its startup test. Closing it aborts that
request; the router handles failed-request cleanup. No credentials enter tool
results and no public-wallet payment route is used.

## Progress and shutdown

Provider image-download percentages are reported only when supplied in provider
telemetry, with `scope=image_download`. Other phases have `percent=null`: no
invented overall percentage. The client's `boot_check.percent=100` means its
actual model-response test succeeded, not a model-quality evaluation.

The idle threshold is **1260 seconds (21 minutes)** after the last completed
request, checked every 30 seconds. Active requests prevent idle cleanup. Status
polls do not reset the idle deadline. Automatic idle cleanup leaves authorized
wake-up armed; manual Off blocks it until explicitly enabled again. Native Vast
also has zero minimum load/cold workers and a one-worker maximum.

Removal must be confirmed before claiming no further worker costs. Loading,
inference, idle grace, temporary disk and transfer are billable; the existing
router server remains separately billed. API outages can delay cleanup.

## Startup failure found on 2026-09-27

The engine log identified `No space left on device (os error 28)` during model
reconstruction. The original 100 GB temporary disk was insufficient for image,
weights and download staging. The template and workergroup now request 200 GB.
This remains temporary storage, removed with the worker. A runtime change or a
different model is not required merely to fix that disk-capacity failure.

## Failure diagnostics

`abliterated status --json` and MCP status expose `last_failure`: the most recent
startup or inference failure, with timestamp, phase and endpoint ID. This record
survives successful cleanup and router restarts. Cleanup errors do not replace it;
the separate `error` field reports current operational errors. Off with a historical
failure still means deletion was verified, not that compute remains active.

The CLI preserves the router's error detail instead of only reporting a generic
startup failure. The router also writes structured `abliterated_failure` events
to its container log, including cleanup failures. Prompts and response bodies are
not logged; known router and Vast credentials are redacted. This does not recover
previously discarded errors or automatically archive the GPU engine's own logs.
No diagnostic query starts a GPU or extends its idle period.

## Verification boundary

[The successful chat trial](abliterated-chat-verification-2026-09-27.json) verified
MCP startup, a real streamed model answer and immediate full deletion. Cold start
took about 15 minutes. Asked for 17 times 23, the model answered 391 through the
private router endpoint in 24 content chunks. Final independent inventory contained
zero instances, owned endpoints and owned workergroups. Inference while manually
Off returned HTTP 409 without waking compute.

The 21-minute threshold passed clock-based tests; a full 21-minute live idle
cycle and a Pi tool round trip have not been completed. This remains owner-only,
not a public paid model. Existing expert and Kimi changes were preserved.
[Earlier startup-only evidence](abliterated-verification-2026-09-27.json) remains
as historical evidence, not the current inference verdict.

A separate explicitly approved paid acceptance run can use:

```sh
GPU_TEST_MINUTES=30 node clients/check-gpu-live.mjs --confirm-paid-trial
```

This test starts one fixed response probe and calls destructive Off in `finally`.
It is deliberately excluded from `npm test`. Keep an independent provider/server
safety deadline for a paid trial; a killed client process cannot guarantee cleanup.
