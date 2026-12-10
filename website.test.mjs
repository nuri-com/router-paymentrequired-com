import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readModels, filterModels, price, unsignedCommand, copyText, initSite, availabilityStatus, upstreamBilling } from './public/site.mjs';

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('./public/site.css', import.meta.url), 'utf8');
const fixture = { data: [
  { id: 'other-model', payment: { scheme: 'exact', network: 'eip155:8453', pricing: { currency: 'USDC', input_per_million: '4', output_per_million: '12', request_fee: '0.006', max_authorized_usdc: '1' } } },
  { id: 'kimi-for-coding', context_length: 128000, payment: { scheme: 'exact', network: 'eip155:8453', pricing: { currency: 'USDC', input_per_million: '1', output_per_million: '3', request_fee: '0.002', max_authorized_usdc: '1' } } },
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
  const intervals = new Map();
  let nextTimer = 0;
  return {
    hidden: false, listeners: {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    defaultView: {
      intervals, listeners: {},
      setInterval(callback, delay) { assert.equal(delay, 30000); intervals.set(++nextTimer, callback); return nextTimer; },
      clearInterval(id) { intervals.delete(id); },
      addEventListener(name, callback) { this.listeners[name] = callback; },
    },
    getElementById: id => nodes.get(id), createElement: tag => new Element(tag), querySelectorAll: () => [],
  };
}
const response = body => ({ ok: true, json: async () => body });

test('discovery documentation distinguishes full configuration from health and stays read-only', () => {
  assert.match(html, /GET \/v1\/models\?all=1/);
  assert.match(html, /Default discovery lists healthy models/);
  assert.match(html, /Catalog reads never run inference or create payments/);
});

test('catalog validates shape, preserves exact IDs, sorts by ID and filters coding models', () => {
  assert.throws(() => readModels({ models: [] }), /model list/);
  const models = readModels({ data: [...fixture.data, null, { id: '' }, fixture.data[0], { id: '<unsafe-model>' }] });
  assert.equal(models.length, 4);
  assert.deepEqual(readModels({ data: [{ id: 'other-model' }, { id: 'kimi-for-coding' }] }).map(model => model.id), ['kimi-for-coding', 'other-model']);
  assert.deepEqual(filterModels(models, ' KIMI ', 'coding').map(model => model.id), ['kimi-for-coding']);
  assert.deepEqual(filterModels(models, 'other', 'coding'), []);
  assert.equal(price(undefined), 'Not published');
  assert.equal(price(null), 'Not published');
  assert.equal(price('0'), '0 USDC');
  assert.equal(price('0.000001'), '0.000001 USDC');
  assert.equal(price('1', 'OTHER'), 'Not published');
});

test('the upstream basis names all three billing classes', () => {
  assert.equal(upstreamBilling('subscription'), 'Subscription', 'a flat-rate plan with plan quota');
  assert.equal(upstreamBilling('tokens'), 'Per token', 'the operator pays per token upstream');
  assert.equal(upstreamBilling('x402'), 'Per call (x402)', 'the caller pays the upstream per call');
  assert.equal(upstreamBilling(undefined), 'Not published', 'a missing basis is never presented as any of them');
});

test('status table includes unavailable models, safe labels, observations and due resets', async () => {
  const now = Date.now();
  const statuses = ['healthy', 'quota_subscription', 'quota_cooldown', 'quota_unknown', 'payment_required', 'forbidden', 'unreachable', 'upstream_error', 'never_probed', 'private-error'];
  const data = statuses.map(status => ({ id: status, availability: {
    status, stale: false, checked_at: now, resets_at_ms: status === 'quota_subscription' ? now + 90000 : status === 'quota_cooldown' ? now - 1000 : null,
  } }));
  const previousYear = new Date(now);
  previousYear.setFullYear(previousYear.getFullYear() - 1);
  data.find(model => model.id === 'forbidden').availability.checked_at = previousYear.getTime();
  data.find(model => model.id === 'healthy').upstream_billing = 'subscription';
  data.find(model => model.id === 'forbidden').upstream_billing = 'tokens';
  const doc = documentFixture();
  await initSite(doc, async path => response(path === '/v1/model-tests' ? { data } : { status: 'ok' }));
  const rows = doc.getElementById('model-status-rows').children;
  assert.equal(rows.length, data.length);
  const row = id => rows.find(node => node.children[0].textContent === id);
  assert.equal(row('healthy').children[1].textContent, 'Available');
  assert.equal(row('payment_required').children[1].textContent, 'Funding required');
  assert.equal(row('forbidden').children[1].textContent, 'Unavailable');
  assert.equal(row('never_probed').children[1].textContent, 'Unknown / stale');
  assert.equal(row('private-error').children[1].textContent, 'Unknown / stale');
  assert.match(row('quota_subscription').textContent, /~2 min/);
  assert.match(row('quota_cooldown').textContent, /Waiting.*Recheck due/);
  assert.equal(row('quota_cooldown').children[1].attributes['aria-label'], 'Waiting for reset / cooldown');
  assert.match(row('quota_cooldown').children[3].attributes.title, /recovery remains unconfirmed/);
  assert.equal(row('quota_unknown').children[3].textContent, 'Unknown');
  assert.equal(row('healthy').children[0].attributes.scope, 'row');
  assert.equal(row('healthy').children[4].textContent, 'Subscription', 'the table names the upstream basis: plan quota');
  assert.equal(row('forbidden').children[4].textContent, 'Per token', 'the table names the upstream basis: per token');
  assert.equal(row('quota_unknown').children[4].textContent, 'Not published', 'a missing basis is never presented as either');
  const checked = row('healthy').children[2].children[0];
  assert.equal(checked.attributes.datetime, new Date(now).toISOString());
  assert.equal(checked.textContent, new Date(now).toLocaleString(undefined, { hour: '2-digit', minute: '2-digit' }));
  assert.equal(checked.attributes['aria-label'], new Date(now).toLocaleString());
  assert.equal(row('forbidden').children[2].children[0].textContent, previousYear.toLocaleString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }));
  assert.deepEqual(availabilityStatus({ status: 'healthy', checked_at: now, stale: true }), ['unknown', 'Unknown / stale']);
  assert.deepEqual(availabilityStatus({ status: 'healthy', checked_at: null, stale: false }), ['unknown', 'Unknown / stale']);
});

test('automatic refresh is read-only, retains selection and filters, and marks failures stale', async () => {
  const doc = documentFixture();
  const get = id => doc.getElementById(id);
  const data = fixture.data.map(model => ({ ...model, availability: { status: 'healthy', stale: false, checked_at: Date.now(), resets_at_ms: null } }));
  let fail = false;
  const paths = [];
  await initSite(doc, async (path, options) => {
    paths.push(path);
    assert.equal(options.method, undefined);
    if (fail) throw new Error('Offline');
    return response(path === '/v1/model-tests' ? { data } : { status: 'ok' });
  });
  get('model-select').value = 'other-model';
  get('model-select').listeners.change();
  const tick = [...doc.defaultView.intervals.values()][0];
  fail = true;
  await tick();
  assert.equal(get('model-status-rows').children.length, data.length);
  assert.ok(get('model-status-rows').children.every(row => row.children[1].textContent === 'Unknown / stale'));
  assert.match(get('models-status').textContent, /Refresh failed.*stale \/ unconfirmed/);
  assert.equal(get('model-select').value, 'other-model');
  get('model-search').value = 'KIMI';
  get('model-filter').value = 'coding';
  get('model-search').listeners.input();
  fail = false;
  await tick();
  assert.equal(get('model-search').value, 'KIMI');
  assert.equal(get('model-filter').value, 'coding');
  assert.equal(get('model-select').value, 'kimi-for-coding');
  assert.equal(get('model-status-rows').children.length, 1);
  assert.equal(get('model-status-rows').children[0].children[1].textContent, 'Available');
  assert.deepEqual(paths, ['/v1/model-tests', '/healthz', '/v1/model-tests', '/v1/model-tests']);
});

test('refresh timer deduplicates initialization and requests, pauses hidden and cleans up on pagehide', async () => {
  const doc = documentFixture();
  const timers = doc.defaultView;
  let calls = 0;
  let release;
  const fetcher = async path => {
    if (path === '/healthz') return response({ status: 'ok' });
    calls++;
    if (release) await release;
    return response(fixture);
  };
  const ready = initSite(doc, fetcher);
  assert.equal(initSite(doc, fetcher), ready);
  await ready;
  assert.equal(timers.intervals.size, 1);
  let finish;
  release = new Promise(resolve => { finish = resolve; });
  const tick = [...timers.intervals.values()][0];
  const pending = tick();
  assert.equal(tick(), pending);
  assert.equal(doc.getElementById('models-retry').listeners.click(), pending);
  doc.hidden = true;
  doc.listeners.visibilitychange();
  assert.equal(timers.intervals.size, 0);
  assert.equal(tick(), undefined);
  doc.hidden = false;
  doc.listeners.visibilitychange();
  doc.listeners.visibilitychange();
  assert.equal(timers.intervals.size, 1);
  assert.equal(calls, 2);
  finish(); await pending;
  release = null;
  assert.equal(doc.getElementById('models-retry').disabled, false);
  timers.listeners.pagehide();
  assert.equal(timers.intervals.size, 0);
  timers.listeners.pageshow();
  timers.listeners.pageshow();
  assert.equal(timers.intervals.size, 1);
  doc.hidden = true;
  doc.listeners.visibilitychange();
  timers.listeners.pageshow();
  assert.equal(timers.intervals.size, 0);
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
  assert.equal(get('model-id').textContent, 'kimi-for-coding');
  assert.match(get('model-rates').textContent, /Input \/ 1M tokens1 USDC/);
  assert.match(get('health-status').textContent, /Service reports: degraded/);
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
  get('model-search').value = 'kimi';
  get('model-search').listeners.input();
  assert.equal(get('catalog').hidden, false);
  assert.equal(get('model-id').textContent, 'kimi-for-coding');
});

test('loading, failed refresh, retry and an empty catalog stay truthful', async () => {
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
  assert.equal(get('models-retry').disabled, false);
  fail = false;
  await get('models-retry').listeners.click();
  assert.equal(get('catalog').hidden, false);
  fail = true;
  await get('models-retry').listeners.click();
  assert.equal(get('catalog').hidden, false);
  assert.match(get('models-status').textContent, /stale \/ unconfirmed/);
  assert.match(get('model-status-rows').textContent, /Unknown \/ stale/);
  fail = false;
  catalogResult = { data: [] };
  await get('models-retry').listeners.click();
  assert.match(get('models-status').textContent, /No models returned/);
  catalogResult = { data: [fixture.data[0]] };
  await get('models-retry').listeners.click();
  assert.equal(get('model-id').textContent, 'other-model');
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
  let result = { model: 'kimi-for-coding', status: 'healthy', answered: true, answer: 'OK', cached: true, checked_at: Date.now(), latency_ms: 12 };
  let status = 200;
  let release;
  await initSite(doc, async (path, options) => {
    if (options.method !== 'POST') return response(path === '/v1/model-tests' ? fixture : { status: 'ok' });
    calls++;
    assert.deepEqual(JSON.parse(options.body), { model: 'kimi-for-coding' });
    if (release) await release;
    return { ok: status === 200, status, json: async () => result };
  });
  assert.equal(calls, 0);
  await get('model-test').listeners.click();
  assert.match(get('test-result').textContent, /Answer received.*Cached.*Reply: OK/);
  const tick = [...doc.defaultView.intervals.values()][0];
  await tick();
  assert.match(get('test-result').textContent, /Answer received.*Cached.*Reply: OK/);
  assert.equal(calls, 1, 'metadata refresh must not repeat a test');
  status = 429; result = { retry_after_seconds: 120 };
  await get('model-test').listeners.click();
  assert.match(get('test-result').textContent, /Retry in 2 minute/);
  status = 200; result = { model: 'kimi-for-coding', status: 'no_answer', answered: false, checked_at: Date.now(), latency_ms: 20 };
  await get('model-test').listeners.click();
  assert.match(get('test-result').textContent, /No text answer/);
  let finish;
  release = new Promise(resolve => { finish = resolve; });
  const pending = get('model-test').listeners.click();
  assert.equal(get('model-test').disabled, true);
  await tick();
  assert.match(get('test-result').textContent, /Testing kimi-for-coding/);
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

test('the how-it-works section explains the gateway, free reads, the paid path, rails, classes and limits', () => {
  const section = html.slice(html.indexOf('<section id="how-it-works"'), html.indexOf('<section id="expert"'));
  assert.ok(section.length > 0, 'the section must sit immediately before #expert');
  assert.match(html, /<section id="how-it-works" aria-labelledby="how-it-works-title">/);
  assert.match(section, /id="how-it-works-title"/);
  assert.match(section, /OpenRouter-compatible gateway/);
  assert.match(section, /No account, no subscription and no prepaid balance/);
  assert.match(section, /GET \/v1\/models<\/code> lists only models with recent healthy observations/);
  assert.match(section, /GET \/v1\/models\?all=1<\/code> lists every configured ID and makes no availability claim/);
  assert.match(section, /never runs inference and never creates a payment/);
  assert.match(section, /meters the usage the provider reports/);
  assert.match(section, /invoice for exactly that usage/);
  assert.match(section, /settles once and then releases the withheld answer/);
  assert.match(section, /1 USDC<\/strong> authorization ceiling is a limit on what a signature may authorize, not a price/);
  assert.match(section, /Base USDC via x402/);
  assert.match(section, /Lightning via L402 \/ MPP/);
  assert.match(section, /Access tokens/);
  for (const [name, funding] of [['subscription', 'plan quota'], ['tokens', 'prepaid credit'], ['x402', 'The caller, per call']]) {
    assert.match(section, new RegExp(`<th scope="row">${name}</th><td>[^<]*${funding}`), `${name} row`);
  }
  assert.match(section, /Never free: a bearer token receives 402/);
  assert.match(section, /list_models<\/code> and <code>quote<\/code>, both free/);
  assert.match(section, /\/mcp\/expert<\/code> exposes a single <code>ask_expert<\/code>/);
  assert.match(section, /A configured model may be unavailable right now/);
  assert.match(section, /expires after 10 minutes/);
  assert.match(section, /Settlement unknown/);
  assert.match(section, /Do not pay again/);
});

test('the how-it-works token block shows a copyable token call with a placeholder key', () => {
  const section = html.slice(html.indexOf('<section id="how-it-works"'), html.indexOf('<section id="expert"'));
  const block = section.slice(section.indexOf('<h3>Use an access token</h3>'), section.indexOf('<h3>Honest limits</h3>'));
  assert.ok(block.length > 0, 'the token block sits between the billing classes and the honest limits');
  assert.match(block, /<pre id="token-command"/);
  assert.match(block, /data-copy="token-command"/);
  assert.match(block, /curl -sS https:\/\/router\.paymentrequired\.com\/v1\/chat\/completions/);
  assert.match(block, /-H 'Authorization: Bearer nuri_sk_\.\.\.'/, 'the example uses a placeholder, never a usable key');
  assert.match(block, /free to you and spends the operator’s provider supply/);
  assert.match(block, /subscription and tokens models answer, an x402 model answers 402 even with a key/);
  assert.match(block, /stops the request with 401/);
});

test('no file under public/ contains a real nuri_sk_ key literal', () => {
  const root = new URL('./public/', import.meta.url);
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(new URL(`${entry.name}/`, dir)) : [new URL(entry.name, dir)]);
  const files = walk(root);
  assert.ok(files.length >= 4, 'the shipped site files are all scanned');
  for (const file of files) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /nuri_sk_[0-9a-f]{48}/, `real key literal in ${file.pathname}`);
  }
  // The placeholder itself must stay visible, otherwise the docs stop being copyable.
  assert.match(html, /nuri_sk_\.\.\./);
});

test('the GitHub repository is linked from the hero action row and the footer nav', () => {
  const repo = 'https://github.com/nuri-com/router-paymentrequired-com';
  const hero = html.slice(html.indexOf('<div class="actions">'), html.indexOf('<div class="endpoint copy-area">'));
  assert.ok(hero.includes(`href="${repo}"`), 'hero action row links the repository');
  const footer = html.slice(html.indexOf('<footer>'));
  assert.ok(footer.includes(`href="${repo}"`), 'footer nav links the repository');
  assert.match(html, /<a href="#how-it-works">How it works<\/a>/);
});

test('share metadata is present, canonical is set and no og:image is claimed', () => {
  const head = html.slice(0, html.indexOf('</head>'));
  const description = head.indexOf('<meta name="description"');
  const canonical = head.indexOf('<link rel="canonical" href="https://router.paymentrequired.com/">');
  assert.ok(description !== -1 && canonical > description, 'canonical follows the existing description');
  for (const [tag, value] of [
    ['og:type', 'website'], ['og:site_name', 'Nuri Router'], ['og:title', 'Nuri Router — Ask a stronger LLM.'],
    ['og:url', 'https://router.paymentrequired.com/'], ['twitter:card', 'summary'],
  ]) assert.match(head, new RegExp(`<meta (?:property|name)="${tag}" content="${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));
  assert.match(head, /<meta property="og:description" content="[^"]{40,}">/);
  assert.match(head, /<meta name="twitter:title" content="[^"]+">/);
  assert.match(head, /<meta name="twitter:description" content="[^"]{40,}">/);
  assert.doesNotMatch(html, /og:image|twitter:image/);
});

test('the page loads exactly one local script and no external script or stylesheet', () => {
  const sources = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(([, src]) => src);
  assert.deepEqual(sources, ['/site.mjs']);
  const stylesheets = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/g)].map(match => match[0]);
  assert.equal(stylesheets.length, 1);
  assert.match(stylesheets[0], /href="\/site\.css"/);
  // Anchors may point anywhere; nothing the browser executes or fetches for layout may.
  const external = [...html.matchAll(/<(?:script|img|iframe)\b[^>]*\bsrc="https?:\/\/[^"]*"|<link\b[^>]*\brel="stylesheet"[^>]*\bhref="https?:\/\/[^"]*"/g)];
  assert.deepEqual(external.map(match => match[0]), []);
});

test('the architecture diagram is a committed inline SVG with uniquely prefixed ids and editable source', () => {
  assert.match(html, /<figure class="diagram">/);
  const svg = html.slice(html.indexOf('<svg class="diagram-svg"'), html.indexOf('</svg>'));
  assert.ok(svg.length > 0, 'the figure contains an inline SVG');
  assert.doesNotMatch(html, /<img\b[^>]*diagram/);
  assert.match(svg, /role="img" aria-labelledby="diagram-title diagram-desc"/);
  assert.match(svg, /<title id="diagram-title">/);
  assert.match(svg, /<desc id="diagram-desc">/);
  const svgIds = [...svg.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id);
  assert.ok(svgIds.length >= 10);
  assert.ok(svgIds.every(id => id.startsWith('diagram-')), 'every diagram id carries the diagram- prefix');
  assert.equal(new Set(svgIds).size, svgIds.length, 'diagram ids are unique');
  // Every upstream named in the figure must exist in the committed source.
  for (const label of ['CLIProxyAPI :8317', 'Kimi Coding API', 'MiniMax M Plan', 'Goose sandboxes', 'wallet.nuri.com', 'POST /mcp']) {
    assert.ok(svg.includes(label), `diagram labels ${label}`);
  }
  assert.doesNotMatch(html, /mermaid(?:\.min)?\.js|cdn\./i);
  const source = html.slice(html.indexOf('<details class="diagram-source">'), html.indexOf('</details>', html.indexOf('<details class="diagram-source">')));
  assert.match(source, /```mermaid\nflowchart LR/);
  assert.match(source, /subgraph R\[Router core - one deployment, two public hosts\]/);
  assert.match(source, /P --> S/);
});

test('static page keeps no-JS documentation, working fragment targets and accessible contrast', () => {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => id);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of html.matchAll(/(?:href="#|data-copy=")([^" ]+)"/g)) assert.ok(ids.includes(id), `Missing target: ${id}`);
  assert.match(html, /<noscript>/);
  assert.match(html, /codex mcp add nuri-router --url https:\/\/router.paymentrequired.com\/mcp/);
  assert.doesNotMatch(html, /codex-auto-review|gpt-6\.1-sol|gpt-daybreak-blue-latest/);
  assert.match(html, /1 USDC/);
  assert.match(html, /Unknown settlement\? Stop. Do not pay again./);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(html, /<table[^>]+aria-describedby="status-help"/);
  assert.match(html, /<caption>Configured model status<\/caption>/);
  assert.equal((html.match(/<th scope="col">/g) || []).length, 5);
  assert.match(css, /\.model-status-table \{ width: 100%; table-layout: fixed;/);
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
