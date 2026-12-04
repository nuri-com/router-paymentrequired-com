# Auto-deploy from GitHub main

Push to `main` runs `.github/workflows/deploy.yml`:

1. `test`: `npm ci --ignore-scripts`, `npm run test` on a GitHub-hosted runner.
2. `deploy`: on the self-hosted runner labelled `router-vps`, `scripts/deploy.sh <sha>`.

The deploy script inherits the running container's environment (secrets), bind
mounts, network mode and restart policy, builds `llm-x402-direct:<short-sha>`,
cuts over behind the existing deploy lock, then proves the release:

- loopback `/healthz` `revision` equals the short commit SHA,
- public `https://router.paymentrequired.com/healthz` reports the same revision,
- an unpaid chat request returns HTTP 402.

Per Emin's decision (2026-12-04) there are **no SQLite backups on the server and
no rollback containers**. Old `llm-x402-direct` images are pruned after a green
proof. The payment journal stays in its existing state mount, untouched.

## Rollback

Actions → `deploy` → Run workflow → enter the previous commit SHA. The same
pipeline rebuilds and redeploys that commit. No backup container is involved.

## One-time runner setup on the VPS

The runner needs Docker access and the existing router container, nothing else:

```
# as a user with docker access on the router VPS
mkdir -p ~/actions-runner && cd ~/actions-runner
# download the current runner release from the repo's
# Settings → Actions → Runners → New self-hosted runner page, then:
./config.sh --url https://github.com/nuri-com/router-paymentrequired-com \
  --token <registration-token> --labels router-vps --unattended
sudo ./svc.sh install && sudo ./svc.sh start
```

The deploy job also declares `environment: production`, so required reviewers
can be switched on in the repo settings if a manual gate is wanted later.

## Local verification

`scripts/deploy.test.mjs` runs the real script against a stub `docker`/`curl`
pair: secret inheritance, mount and network reuse, the health-revision gate,
the unpaid-402 gate and image pruning. It is part of `npm run test` and uses no
daemon, network or funds. The script has not yet run against the live host; the
first real run is the cutover proof itself.
