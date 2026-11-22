import assert from 'node:assert/strict';
import test from 'node:test';
import { BLOCKRUN_CHAT_URL, addMargin, createBlockrunClient, createNuriWalletPayer, upstreamModelId, usdcToAtomic } from './blockrun-upstream.mjs';

test('model prefix and exact USDC conversion', () => {
  assert.equal(upstreamModelId('blockrun/google/gemini-4-neon'), 'google/gemini-4-neon');
  assert.equal(usdcToAtomic('0.15099 USDC'), 150990n);
  assert.equal(usdcToAtomic('0.000001'), 1n);
  assert.throws(() => usdcToAtomic('0.1234567 USDC'));
});

test('2% margin rounds upward', () => {
  assert.equal(addMargin(6188n), 6312n);
  assert.equal(addMargin(150990n), 154010n);
  assert.equal(addMargin(1n), 2n);
});

test('paid completion returns real body, cost and marked-up charge', async () => {
  let call;
  const client = createBlockrunClient({ pay: async args => {
    call = args;
    return {
      status: 'done', http_status: 200,
      resource: { body: JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      receipt: { amount: '0.006188 USDC', tx: '0xabc' },
    };
  } });
  const result = await client.complete({ model: 'blockrun/openai/gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(call.to, BLOCKRUN_CHAT_URL);
  assert.equal(call.prefer, 'usdc');
  assert.equal(JSON.parse(call.body).model, 'openai/gpt-6-luna');
  assert.equal(JSON.parse(call.body).stream, false);
  assert.match(call.request_id, /^blockrun-/);
  assert.equal(result.costAtomic, 6188n);
  assert.equal(result.chargeAtomic, 6312n);
  assert.equal(result.completion.choices[0].message.content, 'ok');
});

test('failed wallet payment never fabricates a completion', async () => {
  const client = createBlockrunClient({ pay: async () => ({ status: 'failed', error: 'insufficient funds' }) });
  await assert.rejects(client.complete({ model: 'google/gemini-4-neon', messages: [] }), /insufficient funds/);
});

test('Nuri wallet payer keeps wallet_key in Authorization header only', async () => {
  let request;
  const pay = createNuriWalletPayer({ walletKey: 'npw1_test', fetchImpl: async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ status: 'done' }) };
  } });
  await pay({ to: 'https://example.com', request_id: 'r1' });
  assert.equal(request.options.headers.Authorization, 'Bearer npw1_test');
  const body = JSON.parse(request.options.body);
  assert.equal(body.wallet_key, undefined);
  assert.equal(body.action, 'pay');
});
