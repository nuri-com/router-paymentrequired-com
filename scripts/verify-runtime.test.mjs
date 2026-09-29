import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('runtime source verification passes the recorded snapshot and rejects changed digests and unsafe paths', t => {
  const script = fileURLToPath(new URL('./verify-runtime.mjs', import.meta.url));
  const run = path => spawnSync(process.execPath, [script, ...(path ? [path] : [])], { encoding: 'utf8' });
  const good = run(); assert.equal(good.status, 0, good.stderr); assert.match(good.stdout, /43\/43/);
  const directory = mkdtempSync(join(tmpdir(), 'runtime-manifest-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'observation.json');
  const manifest = JSON.parse(readFileSync(new URL('../docs/runtime-observation-2026-09-28.json', import.meta.url)));
  manifest.source_sha256['server.mjs'] = '0'.repeat(64);
  writeFileSync(path, JSON.stringify(manifest));
  const changed = run(path); assert.equal(changed.status, 1); assert.match(changed.stderr, /MISMATCH server.mjs/);
  manifest.source_sha256 = { '../outside': '0'.repeat(64) };
  writeFileSync(path, JSON.stringify(manifest));
  assert.match(run(path).stderr, /Invalid source path or digest/);
});
