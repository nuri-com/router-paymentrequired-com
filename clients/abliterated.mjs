#!/usr/bin/env node
// Owner-only controls. No Vast key, wallet, public paid route, or automatic retry.
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { constants, openSync, fstatSync, readFileSync, closeSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const ORIGIN = 'https://router.paymentrequired.com';
function credential() {
  if (process.env.ABLITERATED_ROUTER_KEY) return process.env.ABLITERATED_ROUTER_KEY.trim();
  const fd = openSync(resolve(homedir(), '.pi/agent/abliterated-router.key'), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Router key must be owned by this user with mode 0600.');
    return readFileSync(fd, 'utf8').trim();
  } finally { closeSync(fd); }
}

export function createGpuClient({ key, origin = ORIGIN }) {
  const url = new URL(origin);
  if (origin !== ORIGIN && !(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/' && !url.search && !url.username && !url.password)) throw new Error('Unsupported router origin.');
  if (!key || /[\r\n]/.test(key)) throw new Error('Missing or invalid router credential.');
  let boot, cancellation, verification;
  function call(path, body, timeout = 30000, signal) {
    return new Promise((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(new URL(path, url), {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      }, response => {
        let data = '';
        response.on('data', chunk => {
          data += chunk;
          if (data.length > 1048576) request.destroy(new Error('Router response exceeded the limit.'));
        });
        response.on('error', reject);
        response.on('end', () => {
          let result;
          try { result = JSON.parse(data); }
          catch { if (response.statusCode === 200) return reject(new Error('Invalid router response.')); }
          if (response.statusCode !== 200) {
            const detail = result?.error?.message ?? result?.error;
            const reason = typeof detail === 'string' ? ` ${detail.replaceAll(key, '[redacted]').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1000)}` : '';
            return reject(new Error(`Router returned HTTP ${response.statusCode}.${reason} Inspect status; do not automatically retry paid startup.`));
          }
          resolve(result);
        });
      });
      request.on('error', reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function status() {
    const state = await call('/internal/abliterated?progress=1');
    return { ...state, ...(verification && (state.enabled || verification.state === 'failed') ? { boot_check: verification } : {}) };
  }
  async function start(confirmPaid) {
    if (confirmPaid !== true) throw new Error('Explicit paid-start approval is required.');
    if (boot) return status();
    await call('/internal/abliterated/start', {});
    cancellation = new AbortController();
    verification = { state: 'checking', percent: null };
    boot = call('/v1/internal/chat/completions', {
      model: 'abliterated/qwen3.8-27b', messages: [{ role: 'user', content: 'Reply with exactly GPU_OK.' }],
      max_tokens: 32, stream: false,
    }, 1850000, cancellation.signal).then(answer => {
      if (!answer.choices?.some(choice => choice.message?.content?.trim())) throw new Error('Model returned no text.');
      verification = { state: 'verified', percent: 100 };
    }).catch(async error => {
      verification = { state: 'failed', percent: null, error: error.message };
      if (!cancellation.signal.aborted) await call('/internal/abliterated/stop', {}, 120000).catch(() => {});
    }).finally(() => { boot = null; });
    return status();
  }
  async function stop(confirmDelete) {
    if (confirmDelete !== true) throw new Error('Confirm deletion of this endpoint’s workers and temporary storage.');
    cancellation?.abort();
    // A transient deletion response is not proof of failure or success. Read back state.
    await call('/internal/abliterated/stop', {}, 120000).catch(() => {});
    for (let attempt = 0; attempt < 25; attempt++) {
      const state = await status();
      if (!state.enabled && state.zero_resources_verified) return state;
      if (attempt < 24) await delay(5000);
    }
    throw new Error('Removal is not confirmed. Inspect the provider; charges may continue.');
  }
  return { status, start, stop, wait: async () => { await boot; if (verification?.state !== 'verified') throw new Error(`Startup test failed: ${verification?.error ?? 'No verified model answer.'} Inspect status and keep Off.`); return status(); }, close: () => cancellation?.abort() };
}

export function createGpuMcp(client) {
  const server = new McpServer({ name: 'abliterated-controls', version: '1.0.0' });
  const run = action => async args => {
    try { const state = await action(args); return { content: [{ type: 'text', text: JSON.stringify(state) }] }; }
    catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
  };
  server.registerTool('gpu_status', { description: 'Read passive GPU startup and cleanup status. Does not wake compute or extend idle time.', inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true } }, run(() => client.status()));
  server.registerTool('gpu_start', { description: 'Owner-approved paid startup with one fixed model-response test. Returns while booting; poll gpu_status. No automatic paid retry.', inputSchema: z.object({ confirm_paid: z.literal(true) }).strict(), annotations: { readOnlyHint: false, destructiveHint: false } }, run(args => client.start(args.confirm_paid)));
  server.registerTool('gpu_stop', { description: 'Block automatic restart and delete this endpoint’s workers and temporary storage. Unique files will be lost. Requires owner approval.', inputSchema: z.object({ confirm_delete: z.literal(true) }).strict(), annotations: { readOnlyHint: false, destructiveHint: true } }, run(args => client.stop(args.confirm_delete)));
  server.server.onclose = () => client.close();
  return server;
}

export function formatStatus(state) {
  const failure = state.boot_check?.state === 'failed' ? state.boot_check.error : !state.enabled ? state.last_failure?.message : null;
  const diagnostic = failure ? ` Letzter Fehler: ${failure}` : '';
  if (!state.enabled && state.zero_resources_verified) return 'Aus. Worker und temporärer Speicher: Entfernung bestätigt.' + diagnostic;
  const percent = state.boot_check?.percent ?? state.progress?.percent;
  const progress = percent == null ? 'Prozent nicht messbar' : `${percent}% (${state.boot_check?.percent === 100 ? 'Modellantwort geprüft' : state.progress?.scope})`;
  const idle = state.idle_remaining_seconds == null ? 'pausiert' : `${state.idle_remaining_seconds}s`;
  return `${state.progress?.phase ?? state.state} | ${progress} | Automatik: ${state.enabled ? 'an' : 'aus'} | Leerlauf-Frist: ${idle}${diagnostic}`;
}

async function main() {
  const [action, ...flags] = process.argv.slice(2);
  if (!['status', 'start', 'stop', 'mcp'].includes(action) || flags.some(flag => !['--watch', '--json', '--confirm-paid', '--confirm-delete'].includes(flag))) throw new Error('Usage: abliterated.mjs status [--watch] | start --confirm-paid | stop --confirm-delete | mcp');
  const client = createGpuClient({ key: credential() });
  const display = state => flags.includes('--json') ? JSON.stringify(state) : formatStatus(state);
  if (action === 'mcp') return createGpuMcp(client).connect(new StdioServerTransport());
  try {
    if (action === 'start') {
      await client.start(flags.includes('--confirm-paid'));
      let previous, polling = false;
      const timer = setInterval(() => {
        if (polling) return;
        polling = true;
        client.status().then(state => { const line = display(state); if (line !== previous) console.error(line); previous = line; }).catch(() => {}).finally(() => { polling = false; });
      }, 5000);
      try { console.log(display(await client.wait())); } finally { clearInterval(timer); }
    } else if (action === 'stop') console.log(display(await client.stop(flags.includes('--confirm-delete'))));
    else do { console.log(display(await client.status())); if (flags.includes('--watch')) await delay(5000); } while (flags.includes('--watch'));
  } finally { client.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
