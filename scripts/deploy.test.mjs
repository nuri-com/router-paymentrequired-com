// Exercises scripts/deploy.sh against a stub docker/curl pair. No real daemon,
// no network, no money. Proves secret inheritance, mount/network/hardening
// reuse, the health-revision gate, the unpaid-402 gate and image pruning.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';

const SCRIPT = new URL('./deploy.sh', import.meta.url).pathname;
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const SHORT = SHA.slice(0, 7);

const DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
cmd=$1; shift || true
case "$cmd" in
  inspect)
    if [ "$1" = "-f" ]; then
      case "$2" in
        *Config.Env*) printf 'PATH=/usr/bin\\nNODE_ENV=production\\nBUILD_SHA=oldsha\\nINTERNAL_BEARER=fixture-bearer\\n';;
        *Mounts*) printf -- '--mount type=bind,source=/fixture/state,destination=/state\\n--mount type=bind,source=/etc/ssl/certs,destination=/etc/ssl/certs,readonly\\n\\n';;
        *NetworkMode*) echo container:cliproxyapi;;
        *RestartPolicy*) echo unless-stopped;;
        *ReadonlyRootfs*) echo true;;
        *CapDrop*) echo ALL;;
        *SecurityOpt*) echo no-new-privileges:true;;
        *{{.Name}}*) echo /cliproxyapi;;
      esac
    fi
    ;;
  run)
    while [ $# -gt 0 ]; do
      if [ "$1" = "--env-file" ]; then
        { echo 'ENVFILE-BEGIN'; cat "$2"; echo 'ENVFILE-END'; } >> "$STUB_LOG"
      fi
      shift
    done
    ;;
  images) printf 'prepaid-oldsha\\nprepaid-%s\\n' "$STUB_SHORT";;
  build|stop|rm|logs|image|rmi) : ;;
esac
`;

const CURL = `#!/usr/bin/env bash
echo "curl $*" >> "$STUB_LOG"
for arg in "$@"; do
  case "$arg" in
    *127.0.0.1*/healthz) printf '{"status":"ok","revision":"%s"}' "$STUB_LOCAL_REV"; exit 0;;
    *router.paymentrequired.com/healthz) printf '{"status":"ok","revision":"%s"}' "$STUB_PUBLIC_REV"; exit 0;;
  esac
done
case " $* " in *' -X POST '*) printf '%s' "$STUB_POST_CODE"; exit 0;; esac
exit 1
`;

function run(overrides = {}, prepare = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'router-deploy-test-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(dir, 'log');
  writeFileSync(log, '');
  prepare(dir);
  for (const [name, body] of [['docker', DOCKER], ['curl', CURL]]) {
    const path = join(bin, name);
    writeFileSync(path, body);
    chmodSync(path, 0o755);
  }
  const result = spawnSync('bash', [SCRIPT, SHA], {
    env: {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      ROUTER_LOCK: join(dir, 'deploy.lock'),
      ROUTER_ENV_DIR: join(dir, 'env.d'),
      STUB_LOG: log,
      STUB_SHORT: SHORT,
      STUB_LOCAL_REV: SHORT,
      STUB_PUBLIC_REV: SHORT,
      STUB_POST_CODE: '402',
      ROUTER_HEALTH_ATTEMPTS: '2',
      ROUTER_HEALTH_DELAY: '0',
      GITHUB_REPOSITORY: 'nuri-com/router-paymentrequired-com',
      GITHUB_RUN_ID: '42',
      ...overrides,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
  return { result, log: readFileSync(log, 'utf8'), dir };
}

test('deploy inherits secrets, mounts, network and hardening, proves the revision, prunes old images', () => {
  const { result, log, dir } = run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(dir, 'deploy.lock')), 'the deploy mutex is created at its configured path');
  assert.ok(!/Permission denied/.test(result.stderr), 'no writable access to the production root is needed');
  assert.match(log, /docker run -d --name llm-x402-direct-prepaid --network container:cliproxyapi --restart unless-stopped --read-only --cap-drop ALL --security-opt no-new-privileges:true --env-file/);
  assert.match(log, /destination=\/state(?!,readonly)/, 'the writable state mount stays writable');
  assert.match(log, /--mount type=bind,source=\/etc\/ssl\/certs,destination=\/etc\/ssl\/certs,readonly/, 'readonly mounts keep their flag');
  assert.match(log, new RegExp(`llm-x402-direct:prepaid-${SHORT}`));
  assert.match(log, new RegExp(`certs,readonly llm-x402-direct:prepaid-${SHORT}\\n`), 'no empty mount argument sits between the mounts and the image');
  const env = log.split('ENVFILE-BEGIN')[1].split('ENVFILE-END')[0];
  assert.match(env, /INTERNAL_BEARER=fixture-bearer/, 'injected secrets survive the cutover');
  assert.match(env, new RegExp(`BUILD_SHA=${SHORT}`));
  assert.ok(!env.includes('BUILD_SHA=oldsha'), 'old build identity is replaced');
  assert.match(env, /BUILT_BY=github-actions:nuri-com\/router-paymentrequired-com:42/);
  assert.match(log, /docker rmi llm-x402-direct:prepaid-oldsha/, 'previous image is pruned, no rollback container is kept');
  assert.ok(!/docker ps/.test(log), 'no rollback container is created');
  assert.match(result.stdout, /unpaid chat is 402/);
  assert.match(log, /"max_tokens":256/, 'the unpaid proof grants a budget that reasoning models can answer within');
});

test('a wrong local health revision fails the deploy instead of claiming success', () => {
  const { result, log } = run({ STUB_LOCAL_REV: 'deadbee' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected 'abcdef0'/);
  assert.ok(!log.includes('router.paymentrequired.com/healthz'), 'public proof is skipped when local health is wrong');
});

test('an unpaid response other than 402 fails the proof', () => {
  const { result } = run({ STUB_POST_CODE: '200' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected 402/);
});

test('a second deploy waits for the lock held elsewhere and gives up with a clear error', async () => {
  // Root running the script by hand and the runner running it from Actions must
  // serialise on one mutex although neither can write the other's files.
  const dir = mkdtempSync(join(tmpdir(), 'router-deploy-lock-'));
  const lock = join(dir, 'deploy.lock');
  writeFileSync(lock, '');
  chmodSync(lock, 0o666);
  const holder = spawn('flock', [lock, '-c', 'sleep 8'], { stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    const { result, log } = run({ ROUTER_LOCK: lock, ROUTER_LOCK_WAIT: '1' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /another deploy holds/);
    assert.ok(!log.includes('docker run '), 'a deploy that cannot take the lock never cuts over');
  } finally {
    holder.kill('SIGKILL');
  }
});

test('operator env.d additions follow the inherited env and never carry comments or a stale build identity', () => {
  const { result, log } = run({}, dir => {
    mkdirSync(join(dir, 'env.d'));
    writeFileSync(join(dir, 'env.d', 'minimax.env'), '# new provider key\n\nMINIMAX_API_KEY=fixture-plan-key-value\nBUILD_SHA=stale\n');
    writeFileSync(join(dir, 'env.d', 'notes.txt'), 'IGNORED=1\n');
  });
  assert.equal(result.status, 0, result.stderr);
  const env = log.split('ENVFILE-BEGIN')[1].split('ENVFILE-END')[0];
  const inherited = env.indexOf('INTERNAL_BEARER=fixture-bearer');
  const added = env.indexOf('MINIMAX_API_KEY=fixture-plan-key-value');
  const identity = env.indexOf(`BUILD_SHA=${SHORT}`);
  assert.ok(inherited !== -1 && added > inherited, 'the addition follows the inherited secrets');
  assert.ok(identity > added, 'the build identity is still written last');
  assert.ok(!env.includes('IGNORED') && !env.includes('BUILD_SHA=stale') && !env.includes('# new provider key'), 'non-env files, comments, blank lines and stale identities are skipped');
});
