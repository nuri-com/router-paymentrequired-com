// Compare a clean source snapshot with the operator's dated runtime observation.
// This is source-file verification, not remote attestation or a provider test.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(process.argv[2] ?? resolve(root, 'docs/runtime-observation-2026-09-28.json'), 'utf8'));
if (!/^[a-f0-9]{40}$/.test(manifest.revision) || !manifest.source_sha256 || typeof manifest.source_sha256 !== 'object' || Array.isArray(manifest.source_sha256)) throw new Error('Invalid runtime observation');
const entries = Object.entries(manifest.source_sha256);
if (!entries.length) throw new Error('Empty runtime observation');
let failures = 0;
for (const [path, expected] of entries) {
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split('/').some(part => part.startsWith('.')) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid source path or digest');
  let actual;
  try { actual = createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex'); }
  catch { actual = null; }
  if (actual !== expected) { console.error(`MISMATCH ${path}`); failures++; }
}
console.log(`${entries.length - failures}/${entries.length} files match observed runtime ${manifest.revision}.`);
console.log('This compares published source hashes, not independent remote attestation.');
process.exitCode = failures ? 1 : 0;
