# Auto-deploy from GitHub main

Push to `main` runs `.github/workflows/deploy.yml`:

1. `test`: `npm ci --ignore-scripts`, `npm run test` on a GitHub-hosted runner.
2. `deploy`: on the self-hosted runner labelled `router-vps`, `scripts/deploy.sh <sha>`.

The deploy script inherits the running container's environment (secrets), bind
mounts, network mode and hardening, builds `llm-x402-direct:prepaid-<short-sha>`,
proves the exact start command against docker while the old container still
runs (a throwaway container with the same flags, mounts and env, running only
`node --version`), cuts over behind the deploy mutex in
`/run/lock/llm-x402-direct-deploy.lock` (shared by manual root deploys and the
runner), then proves the release:

- loopback `/healthz` `revision` equals the short commit SHA,
- public `https://router.paymentrequired.com/healthz` reports the same revision,
- an unpaid chat request returns HTTP 402.

A new image that does not report its revision on loopback is replaced by the
previous image at once, with that image's own build identity; the deploy still
fails so the cause gets fixed. Each bind mount is passed as `--mount` plus its
spec: the two joined into one argument made docker refuse the start on
2026-12-05, after the old container was already removed.

Per Emin's decision (2026-12-04) there are **no SQLite backups on the server and
no rollback containers**. Old `llm-x402-direct` images are pruned after a green
proof. The payment journal stays in its existing state mount, untouched.

## Adding a secret (new provider key)

The script inherits the environment from the running container, so a brand-new
key must be written once by root as a `*.env` file under
`/etc/llm-x402-direct/env.d` (directory `root:runner 750`, file `root:runner 640`,
one `NAME=value` per line). Every deploy appends those files, in name order,
after the inherited env and before the build identity. Later lines win, so a
rotated key replaces the inherited one. From the next deploy on the key is also
part of the inherited env.

## Rollback

Actions → `deploy` → Run workflow → enter the previous commit SHA. The same
pipeline rebuilds and redeploys that commit. No backup container is involved.

## One-time runner setup on the VPS

The runner is a dedicated, password-locked user with Docker access and nothing
else. The production root `/opt/llmgateway` stays `700 root`; the script never
writes there, which is why the deploy mutex lives in `/run/lock` and is opened
read-only before `flock`.

The registration token comes from the API as a repo admin and expires after one
hour:

```
gh api -X POST repos/nuri-com/router-paymentrequired-com/actions/runners/registration-token --jq .token
```

On the VPS, as root:

```
useradd -m -d /opt/actions-runner -s /bin/bash runner && passwd -l runner
usermod -aG docker runner
# unpack actions-runner-linux-x64-<version>.tar.gz into /opt/actions-runner,
# verify the sha256 published in the actions/runner release, chown -R runner:runner
cd /opt/actions-runner
runuser -u runner -- ./config.sh --url https://github.com/nuri-com/router-paymentrequired-com \
  --token <registration-token> --name router-vps --labels router-vps --work _work --unattended
chmod 600 .credentials .runner
./svc.sh install runner && ./svc.sh start
```

A systemd drop-in (`…router-vps.service.d/override.conf`) sets
`Restart=on-failure` so the listener comes back after a crash.

The workflow only triggers on pushes to `main` and manual dispatch, never on
pull requests, because a runner with Docker access is root-equivalent on this host.

The deploy job also declares `environment: production`, so required reviewers
can be switched on in the repo settings if a manual gate is wanted later.

## Local verification

`scripts/deploy.test.mjs` runs the real script against a stub `docker`/`curl`
pair: secret inheritance, mount and network reuse, the preflight before the
cutover, the health-revision gate with the automatic restore of the previous
image, the unpaid-402 gate, image pruning and the cross-user deploy mutex. It is part
of `npm run test` and uses no daemon, network or funds. Each unattended run is
its own cutover proof; the repo's Actions history holds them.
