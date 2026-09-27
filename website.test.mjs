import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readModels, filterModels, price, unsignedCommand, copyText, initSite } from './public/site.mjs';

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('./public/site.css', import.meta.url), 'utf8');
const fixture = { data: [
  { id: 'other-model', payment: { scheme: 'exact', network: 'eip155:8453', pricing: { currency: 'USDC', input_per_million: '4', output_per_million: '12', request_fee: '0.006', max_authorized_usdc: '1' } } },
  { id: 'codex-auto-review', context_length: 128000, payment: { scheme: 'exact', network: 'eip155:8453', pricing: { currency: 'USDC', input_per_million: '1', output_per_million: '3', request_fee: '0.002', max_authorized_usdc: '1' } } },
  { id: 'unpriced-model', free: true },
] };

// Minimal DOM boundary for behavior tests. Browser layout and native controls
// still need visual/keyboard verification in a real browser.
function documentFixture() {
  class Element {
    constructor(tag = '') { this.tag = tag; this.children = []; this.listeners = {}; this.value = ''; this.hidden = false; this.disabled = false; this.attributes = {}; this.ownText = ''; }
    set textContent(value) { this.ownText = String(value); this.children = []; }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.ownText = ''; this.children = children; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    setAttribute(key, value) { this.attributes[key] = value; }
    closest() { return { querySelector: () => status }; }
  }
  const status = new Element();
  const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  nodes.get('model-filter').value = 'all';
  return { getElementById: id => nodes.get(id), createElement: tag => new Element(tag), querySelectorAll: () => [] };
}
const response = body => ({ ok: true, json: async () => body });

test('catalog validates shape, preserves exact IDs, prioritizes Codex and filters by name', () => {
  assert.throws(() => readModels({ models: [] }), /model list/);
  const models = readModels({ data: [...fixture.data, null, { id: '' }, fixture.data[0], { id: '<unsafe-model>' }] });
  assert.equal(models.length, 4);
  assert.equal(models[0].id, 'codex-auto-review');
  assert.deepEqual(filterModels(models, ' CODEX ', 'coding').map(model => model.id), ['codex-auto-review']);
  assert.deepEqual(filterModels(models, 'other', 'coding'), []);
  assert.equal(price(undefined), 'Not published');
  assert.equal(price(null), 'Not published');
  assert.equal(price('0'), '0 USDC');
  assert.equal(price('0.000001'), '0.000001 USDC');
  assert.equal(price('1', 'OTHER'), 'Not published');
});

test('rendering uses per-model prices, handles filters, and never calls inference', async () => {
  const doc = documentFixture();
  const get = id => doc.getElementById(id);
  const calls = [];
  await initSite(doc, async (path, options) => {
    calls.push(path);
    assert.equal(options.method, undefined);
    assert.equal(options.credentials, 'omit');
    return response(path === '/v1/model-tests' ? fixture : { status: 'degraded' });
  });
  assert.deepEqual(calls.sort(), ['/healthz', '/v1/model-tests']);
  assert.equal(get('model-id').textContent, 'codex-auto-review');
  assert.match(get('model-rates').textContent, /Input \/ 1M tokens1 USDC/);
  assert.match(get('health-status').textContent, /Service reports: degraded/);
  assert.match(get('codex-status').textContent, /Listed/);
  get('model-select').value = 'other-model';
  get('model-select').listeners.change();
  assert.match(get('model-rates').textContent, /Input \/ 1M tokens4 USDC/);
  assert.match(get('model-rates').textContent, /Request fee0.006 USDC/);
  assert.match(get('chat-command').textContent, /"model":"other-model"/);
  get('model-select').value = 'unpriced-model';
  get('model-select').listeners.change();
  assert.match(get('model-rates').textContent, /Not published/);
  assert.match(get('model-route').textContent, /does not mean public free inference/);
  assert.match(get('chat-command').textContent, /MODEL_ID_FROM_CATALOG/);
  get('model-search').value = 'no-match';
  get('model-search').listeners.input();
  assert.equal(get('catalog').hidden, true);
  assert.match(get('models-status').textContent, /No matching/);
  get('model-search').value = 'codex';
  get('model-search').listeners.input();
  assert.equal(get('catalog').hidden, false);
  assert.equal(get('model-id').textContent, 'codex-auto-review');
});

test('loading, failed refresh, retry, empty catalog and absent Codex stay truthful', async () => {
  const doc = documentFixture();
  const get = id => doc.getElementById(id);
  let catalogResult = fixture;
  let fail = true;
  const initial = initSite(doc, async path => {
    if (fail) throw new Error('Offline');
    return response(path === '/v1/model-tests' ? catalogResult : { status: 'ok' });
  });
  assert.equal(get('models-retry').disabled, true);
  assert.equal(get('model-controls').attributes['aria-busy'], 'true');
  await initial;
  assert.match(get('models-status').textContent, /Could not load models/);
  assert.match(get('health-status').textContent, /status unavailable/);
  assert.match(get('codex-status').textContent, /could not be checked/);
  assert.equal(get('models-retry').disabled, false);
  fail = false;
  await get('models-retry').listeners.click();
  assert.equal(get('catalog').hidden, false);
  fail = true;
  await get('models-retry').listeners.click();
  assert.equal(get('catalog').hidden, true);
  assert.match(get('chat-command').textContent, /MODEL_ID_FROM_CATALOG/);
  fail = false;
  catalogResult = { data: [] };
  await get('models-retry').listeners.click();
  assert.match(get('models-status').textContent, /No models returned/);
  assert.match(get('codex-status').textContent, /availability is not confirmed/);
  catalogResult = { data: [fixture.data[0]] };
  await get('models-retry').listeners.click();
  assert.equal(get('model-id').textContent, 'other-model');
  assert.match(get('codex-status').textContent, /Not returned/);
});

test('model IDs are literal text and shell examples preserve hostile IDs without expansion', async () => {
  const id = "odd'$(printf INJECTED)`printf ALSO`<img src=x>\nmodel";
  const doc = documentFixture();
  await initSite(doc, async path => response(path === '/v1/model-tests' ? { data: [{ ...fixture.data[0], id }] } : { status: 'ok' }));
  assert.equal(doc.getElementById('model-id').textContent, id);
  const command = unsignedCommand(id);
  const argument = command.slice(command.indexOf('--data-raw ') + '--data-raw '.length);
  const parsed = execFileSync('/bin/sh', ['-c', `set -- ${argument}; printf '%s' "$1"`], { encoding: 'utf8' });
  assert.equal(JSON.parse(parsed).model, id);
  assert.doesNotMatch(command, /PAYMENT-SIGNATURE/);
  assert.match(command, /crypto.randomUUID\(\)/);
});

test('model button tests only on click, marks cached results, handles limits and ignores stale selection', async () => {
  const doc = documentFixture();
  const get = id => doc.getElementById(id);
  let calls = 0;
  let result = { model: 'codex-auto-review', status: 'healthy', answered: true, answer: 'OK', cached: true, checked_at: Date.now(), latency_ms: 12 };
  let status = 200;
  let release;
  await initSite(doc, async (path, options) => {
    if (options.method !== 'POST') return response(path === '/v1/model-tests' ? fixture : { status: 'ok' });
    calls++;
    assert.deepEqual(JSON.parse(options.body), { model: 'codex-auto-review' });
    if (release) await release;
    return { ok: status === 200, status, json: async () => result };
  });
  assert.equal(calls, 0);
  await get('model-test').listeners.click();
  assert.match(get('test-result').textContent, /Answer received.*Cached.*Reply: OK/);
  status = 429; result = { retry_after_seconds: 120 };
  await get('model-test').listeners.click();
  assert.match(get('test-result').textContent, /Retry in 2 minute/);
  status = 200; result = { model: 'codex-auto-review', status: 'no_answer', answered: false, checked_at: Date.now(), latency_ms: 20 };
  await get('model-test').listeners.click();
  assert.match(get('test-result').textContent, /No text answer/);
  let finish;
  release = new Promise(resolve => { finish = resolve; });
  const pending = get('model-test').listeners.click();
  assert.equal(get('model-test').disabled, true);
  get('model-select').value = 'other-model'; get('model-select').listeners.change();
  finish(); await pending;
  assert.equal(get('test-result').textContent, 'No text-answer test yet.');
  assert.equal(get('model-test').disabled, false);
});

test('clipboard success and denial provide usable feedback and selection', async () => {
  const status = {};
  let copied;
  let selected = false;
  const target = { textContent: 'exact-model-id', focus() {}, ownerDocument: {
    createRange: () => ({ selectNodeContents: node => assert.equal(node, target) }),
    getSelection: () => ({ removeAllRanges() {}, addRange() { selected = true; } }),
  } };
  await copyText(target, status, { writeText: async text => { copied = text; } });
  assert.equal(copied, target.textContent);
  assert.equal(status.textContent, 'Copied.');
  await copyText(target, status, { writeText: async () => { throw new Error('Denied'); } });
  assert.equal(selected, true);
  assert.match(status.textContent, /Text selected/);
  await copyText({ textContent: 'still visible' }, status, {});
  assert.match(status.textContent, /copy it manually/);
});

test('static page keeps no-JS documentation, working fragment targets and accessible contrast', () => {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of html.matchAll(/(?:href="#|data-copy=")([^" ]+)"/g)) assert.ok(ids.includes(id), `Missing target: ${id}`);
  assert.match(html, /<noscript>/);
  assert.match(html, /codex mcp add nuri-router --url https:\/\/router.paymentrequired.com\/mcp/);
  assert.match(html, /1 USDC/);
  assert.match(html, /Unknown settlement\? Stop. Do not pay again./);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  const luminance = hex => hex.match(/../g).map(value => parseInt(value, 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  const color = name => css.match(new RegExp(`--${name}: #([a-f0-9]{6})`))[1];
  for (const foreground of ['ink', 'heading', 'link-text', 'muted-text']) {
    for (const background of ['bg', 'panel']) {
      const ratio = (luminance(color(background)) + 0.05) / (luminance(color(foreground)) + 0.05);
      assert.ok(ratio >= 4.5, `${foreground} on ${background}: ${ratio}`);
    }
  }
});
