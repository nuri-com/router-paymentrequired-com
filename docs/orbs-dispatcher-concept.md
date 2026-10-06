# Orbs — isolated Hermes-CLI dispatch on router.paymentrequired.com

Status: **implemented as [`orbs/`](../orbs/README.md)** (v0.1.0, 2026-10-06). This file is the original concept and is kept as written below; where the two differ, `orbs/README.md` is the truth. The main differences: each orb is a gVisor container (not a bare process with a scratch `HERMES_HOME`); orbs have no network and reach the router only through a per-orb gateway token; it runs on the agent box as its own origin, not under `router.paymentrequired.com`; it is a free trial with no x402 gate yet.

## Problem

We want to let a caller dispatch a bounded unit of agentic work (an "orb")
without any state, memory, or context leaking between callers or between
successive jobs from the same caller. The router currently serves LLM
completions; this proposes serving isolated agent runs alongside it.

## Concept

An **orb** = one fully isolated Hermes CLI session:

- Fresh `HOME` / `HERMES_HOME` per orb (`/tmp/orb-<uuid>/`), created empty.
- No memory file, no skills directory inherited from any other orb or from
  the host's default profile.
- Tools reduced to an explicit allowlist per job (`hermes tools disable`
  for everything not required — memory, cronjob, delegation,
  session_search, and any messaging/browser tool not needed for the task).
- Context passed in only via the task prompt at spawn time — never read
  from persistent state.
- **Per-orb model selection**: each job picks its own model from the
  router's canary list at dispatch time (e.g. `subs/gpt-6-astra` for one
  orb, `subs/gpt-5.6-luna` for another). Model choice is a field on the
  job request, not a fixed global default — an orb is configured to call
  `router.paymentrequired.com/v1/chat/completions` (or the internal
  Bearer-token router) with the caller-specified model id, so different
  jobs can run cheap/fast vs. stronger models side by side without
  touching each other's config.
- Process torn down and its directory deleted after the job completes or
  times out. Nothing persists across orbs by default.

This gives per-job isolation comparable to a fresh container, but using
plain Hermes CLI processes — no extra infra beyond the existing VPS.

## Dispatcher

A small service sitting next to the router that:

1. Accepts a job: `POST /orb {task, context, tools_allowed, model, timeout_s}`.
2. Creates a scratch profile dir, writes a minimal `config.yaml` with the
   requested tools enabled, everything else off, and `model.default` set
   to the requested per-job model (routed through the x402/internal
   router, not a hardcoded host default).
3. Spawns `hermes chat -q "<task + context>"` as a subprocess with
   `HERMES_HOME` pointed at the scratch dir, under the given timeout.
4. Captures stdout/stderr as the job result.
5. Kills the process (if still running) and deletes the scratch dir,
   regardless of success or failure.
6. Returns `{status, output, model_used, duration_s}` to the caller.

Because each orb is a brand-new process with a brand-new empty home
directory, there is no shared memory file, no shared skills folder, and no
way for one orb's output to become another orb's input except through the
dispatcher's own response — which the caller controls explicitly.

## Why a full Hermes install is enough

No new agent runtime is needed. `hermes chat -q` already runs a single
bounded turn and exits; pointing `HERMES_HOME` at a fresh directory per
call already gives full isolation (config, skills, memory, session store
all live under that path). The dispatcher is orchestration, not a new
agent core.

## Open questions

- Concurrency limits: how many orbs run in parallel before resource
  pressure (CPU/RAM) on the VPS.
- Result size / streaming: whether jobs can stream partial output back or
  only return on completion.
- Auth: is `/orb` gated the same way as the rest of the router (x402 per
  job, or a separate internal-only surface)?
- Failure handling: what happens to a job that exceeds its timeout —
  partial output returned, or hard fail.
- Per-orb model billing: since each orb can pick its own router model,
  cost needs to be attributed per job, not averaged across a batch.

## Non-goals (for this proposal)

- Not proposing new billing/pricing for orb jobs yet — pricing model to be
  decided separately once the isolation mechanics are agreed.
- Not touching the existing `/v1/chat/completions`, `/v1/gateway/*`, or
  `/mcp` LLM-serving paths — orbs would be an additional surface, not a
  replacement.
