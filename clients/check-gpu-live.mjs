// Explicit paid smoke only: never part of npm test. Always remove trial resources.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { setTimeout as delay } from 'node:timers/promises';

if (!process.argv.includes('--confirm-paid-trial')) throw new Error('Requires --confirm-paid-trial');
const minutes = Number(process.env.GPU_TEST_MINUTES ?? 30);
if (!Number.isInteger(minutes) || minutes < 1 || minutes > 30) throw new Error('GPU_TEST_MINUTES must be an integer from 1 to 30.');
const client = new Client({ name: 'gpu-owner-acceptance', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('./abliterated.mjs', import.meta.url).pathname, 'mcp'], stderr: 'inherit' }));
async function call(name, args = {}) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 150000 });
  if (response.isError) throw new Error(response.content[0].text);
  return JSON.parse(response.content[0].text);
}
try {
  console.log('TOOLS', JSON.stringify((await client.listTools()).tools.map(tool => tool.name)));
  const deadline = Date.now() + minutes * 60000;
  console.log('START', JSON.stringify(await call('gpu_start', { confirm_paid: true })));
  let verified = false;
  while (Date.now() < deadline) {
    const state = await call('gpu_status');
    console.log('STATUS', new Date().toISOString(), JSON.stringify(state));
    if (state.boot_check?.state === 'verified') { verified = true; break; }
    if (!state.enabled || state.boot_check?.state === 'failed') break;
    await delay(5000);
  }
  console.log('VERIFIED', verified);
  if (!verified) process.exitCode = 1;
} finally {
  try { console.log('STOP', JSON.stringify(await call('gpu_stop', { confirm_delete: true }))); }
  finally { await client.close(); }
}
