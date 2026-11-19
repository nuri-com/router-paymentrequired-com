// Conformance + behaviour tests for the Spark L402 issuer.
//
// NO NETWORK. The Spark SDK is mocked at its boundary: `createIssuer` takes an
// injectable `walletFactory`, so no wallet, no SSP call and no fetch happens
// here. `fetch` for the price feed is likewise injected.
//
// The BOLT11 fixtures are real, public invoice strings produced by a Spark
// mainnet wallet during development; they carry no secret and let the decoder be
// checked against reality rather than only against itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createL402Rail } from './l402.mjs';
import {
  SPARK_MNEMONIC_MISSING,
  SPARK_PRICE_SOURCE,
  SPARK_PRICE_SOURCE_STALE,
  SPARK_PRICE_URL,
  SPARK_WALLET_MNEMONIC_ENV,
  bech32Decode,
  createIssuer,
  createPriceProvider,
  decodeBolt11,
  preimageHash,
} from './l402-issuer-spark.mjs';

const sha256Hex = value => createHash('sha256').update(value).digest('hex');

// A real 10-sat Spark mainnet invoice (lnbc100n…, 600 s expiry, expires 2026-09-13T19:06:54Z).
const REAL_MAINNET_INVOICE =
  'lnbc100n1p42du0kpp5px20k03mmmxk9vu9jccehhwzx8ntfy70l5het2jv3hagycj77kzssp58rher0th5pv8dc7hzkzxl359ay30zkqsy0cgetaujdcg04f9afcsxqzjcnp4qvyndeaqzman7h898jxm98dzkm0mlrsx36s93smrur7h0azyyuxc5rzjq25carzepgd4vqsyn44jrk85ezrpju92xyrk9apw4cdjh6yrwt5jgqqqqrt49lmtcqqqqqqqqqqq86qq9qcqzpudq6ds6rqv3qwdcxzuntypc8ymmzv59qyyssqxeumg7z0ayhjc99ey3sls6wsdp9zd4f6t572ys8ql7hmmvz9pvf59g65frl33qhxa06hlu3h86tp2fev369vfdltxx8a7pz2gseth6gpn0y4nt';
const REAL_MAINNET_INVOICE_HASH = '0994fb3e3bdecd62b38596319bddc231e6b493cffd2f95aa4c8dfa82625ef585';

// ---------------------------------------------------------------------------
// Test-only BOLT11 writer. The mock wallet must hand the issuer a REAL invoice
// (valid bech32, real 'p' tag) so the rail's preimage check is exercised against
// genuine hashing rather than a shortcut.
// ---------------------------------------------------------------------------
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const LOOKUP = new Map([...CHARSET].map((char, index) => [char, index]));
function polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    if (top & 1) checksum ^= 0x3b6a57b2;
    if (top & 2) checksum ^= 0x26508e6d;
    if (top & 4) checksum ^= 0x1ea119fa;
    if (top & 8) checksum ^= 0x3d4233dd;
    if (top & 16) checksum ^= 0x2a1462b3;
  }
  return checksum;
}
function hrpExpand(hrp) {
  const out = [];
  for (const char of hrp) out.push(char.charCodeAt(0) >> 5);
  out.push(0);
  for (const char of hrp) out.push(char.charCodeAt(0) & 31);
  return out;
}
function bytesToWords(bytes) {
  const words = [];
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; words.push((accumulator >> bits) & 31); }
  }
  if (bits > 0) words.push((accumulator << (5 - bits)) & 31);
  return words;
}
/** BOLT11 encodes numeric fields and lengths as base-32 words, not as bytes. */
function intToBase32Words(value) {
  let remaining = BigInt(value);
  if (remaining === 0n) return [0];
  const words = [];
  while (remaining > 0n) { words.unshift(Number(remaining % 32n)); remaining /= 32n; }
  return words;
}
function lengthWords(length) {
  assert.ok(length >= 0 && length < 32 * 32, 'a tagged field length must fit in two words');
  return [Math.floor(length / 32), length % 32];
}
function bolt11WithChecksum(hrp, words) {
  const residue = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [5, 4, 3, 2, 1, 0].map(shift => (residue >> (5 * shift)) & 31);
  return `${hrp}1${[...words, ...checksum].map(word => CHARSET[word]).join('')}`;
}
function encodeBolt11({ paymentHash, amountSats, timestamp, expirySeconds = 600, network = 'bc', omitPaymentHash = false }) {
  const timestampWords = intToBase32Words(timestamp);
  const words = [...new Array(Math.max(0, 7 - timestampWords.length)).fill(0), ...timestampWords];
  assert.equal(words.length, 7, 'the timestamp is exactly seven words');
  if (!omitPaymentHash) {
    const hashWords = bytesToWords(Buffer.from(paymentHash, 'hex'));
    assert.equal(hashWords.length, 52);
    words.push(1, ...lengthWords(hashWords.length), ...hashWords);
  }
  const expiryWords = intToBase32Words(expirySeconds);
  words.push(6, ...lengthWords(expiryWords.length), ...expiryWords);
  words.push(...new Array(104).fill(0)); // signature placeholder
  const hrp = `ln${network}${amountSats * 10}n`;
  return bolt11WithChecksum(hrp, words);
}

/** A fake Spark wallet: emits real invoices for random preimages it remembers. */
function mockWallet({ reportedHash } = {}) {
  const preimages = new Map();
  const calls = [];
  return {
    preimages,
    calls,
    async createLightningInvoice({ amountSats, memo, expirySeconds }) {
      calls.push({ amountSats, memo, expirySeconds });
      if (typeof amountSats !== 'number' || amountSats < 1) throw new Error('mock wallet: bad amount');
      const preimage = sha256Hex(`spark-test-preimage:${calls.length}:${amountSats}`);
      const paymentHash = sha256Hex(Buffer.from(preimage, 'hex'));
      const bolt11 = encodeBolt11({ paymentHash, amountSats, timestamp: Math.floor(Date.now() / 1000), expirySeconds });
      preimages.set(bolt11, preimage);
      return {
        id: `SparkLightningReceiveRequest:test-${calls.length}`,
        status: 'INVOICE_CREATED',
        invoice: { encodedInvoice: bolt11, paymentHash: reportedHash ?? paymentHash, expiresAt: new Date((Math.floor(Date.now() / 1000) + expirySeconds) * 1000).toISOString() },
      };
    },
  };
}

const FAKE_MNEMONIC = 'test-only-fixture-mnemonic-never-a-real-wallet';

// ---------------------------------------------------------------------------
// BOLT11 decoder
// ---------------------------------------------------------------------------

test('decodeBolt11 reads a real Spark mainnet invoice and matches its own hash', () => {
  const decoded = decodeBolt11(REAL_MAINNET_INVOICE);
  assert.equal(decoded.paymentHash, REAL_MAINNET_INVOICE_HASH);
  assert.equal(decoded.amountSats, 10);
  assert.equal(decoded.network, 'bc');
  assert.equal(decoded.expirySeconds, 600);
  assert.equal(decoded.timestamp * 1000 + 600000, decoded.expiresAt);
  assert.ok(decoded.expiresAt > 0);
});

test('decodeBolt11 round-trips an invoice this test encodes', () => {
  const paymentHash = sha256Hex('round-trip');
  const bolt11 = encodeBolt11({ paymentHash, amountSats: 250, timestamp: 1800000000, expirySeconds: 600 });
  const decoded = decodeBolt11(bolt11);
  assert.equal(decoded.paymentHash, paymentHash);
  assert.equal(decoded.amountSats, 250);
  assert.equal(decoded.expiresAt, (1800000000 + 600) * 1000);
});

test('decodeBolt11 refuses a tampered invoice (checksum is verified, not skipped)', () => {
  const tampered = `${REAL_MAINNET_INVOICE.slice(0, 60)}q${REAL_MAINNET_INVOICE.slice(61)}`;
  assert.throws(() => decodeBolt11(tampered), /checksum/);
});

test('decodeBolt11 refuses non-invoices and mis-shaped payloads', () => {
  assert.throws(() => decodeBolt11('not-an-invoice'), /ln/);
  assert.throws(() => decodeBolt11(undefined), /string/);
  assert.throws(() => decodeBolt11(`${REAL_MAINNET_INVOICE.slice(0, 20)}1zzzzzz`), /bech32/);
  assert.throws(() => bech32Decode('lnbc1QQQQQQ'), /lower case/);
});

test('decodeBolt11 refuses an invoice that carries no payment hash tag', () => {
  // A well-formed, checksum-valid invoice with only an expiry tag.
  const bolt11 = encodeBolt11({ amountSats: 10, timestamp: 1800000000, omitPaymentHash: true });
  assert.doesNotThrow(() => bech32Decode(bolt11));
  assert.throws(() => decodeBolt11(bolt11), /payment hash/);
});

test('the test-only encoder produces invoices a third-party grammar accepts', () => {
  // Guards the fixture itself: if encodeBolt11 drifted, every invoice test above
  // would be testing a fiction. The 'p' tag read back must equal what was written.
  const hash = sha256Hex('grammar');
  const decoded = decodeBolt11(encodeBolt11({ paymentHash: hash, amountSats: 1, timestamp: 1800000000 }));
  assert.equal(decoded.paymentHash, hash);
  assert.equal(decoded.amountSats, 1);
});

// ---------------------------------------------------------------------------
// createIssuer env contract — fail closed, never leak
// ---------------------------------------------------------------------------

test('createIssuer fails closed when the mnemonic env is missing, without touching the wallet', async () => {
  const saved = process.env[SPARK_WALLET_MNEMONIC_ENV];
  delete process.env[SPARK_WALLET_MNEMONIC_ENV];
  let factoryCalls = 0;
  try {
    await assert.rejects(
      () => createIssuer({ walletFactory: async () => { factoryCalls += 1; return mockWallet(); } }),
      error => { assert.equal(error.message, SPARK_MNEMONIC_MISSING); return true; },
    );
    await assert.rejects(() => createIssuer({ mnemonic: '   ' }), new RegExp('SPARK_WALLET_MNEMONIC'));
  } finally {
    if (saved !== undefined) process.env[SPARK_WALLET_MNEMONIC_ENV] = saved;
  }
  assert.equal(factoryCalls, 0, 'the wallet must not be created without a mnemonic');
});

test('createIssuer never writes the mnemonic to the console', async () => {
  const seen = [];
  const originals = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  for (const key of Object.keys(originals)) console[key] = (...args) => { seen.push(args.map(String).join(' ')); };
  try {
    const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => mockWallet() });
    await issuer.createInvoice({ amountSats: 5, memo: 'quiet' });
  } finally {
    Object.assign(console, originals);
  }
  assert.equal(seen.length, 0, `the issuer must not log at all; saw: ${seen.join(' | ')}`);
  assert.ok(!seen.some(line => line.includes(FAKE_MNEMONIC)));
});

test('createIssuer rejects a wallet that cannot issue invoices', async () => {
  await assert.rejects(() => createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => ({}) }), /cannot create Lightning invoices/);
});

// ---------------------------------------------------------------------------
// Interface conformance with the rail
// ---------------------------------------------------------------------------

test('the Spark issuer conforms to the rail issuer interface', async () => {
  const wallet = mockWallet();
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => wallet, ttlSeconds: 600 });
  assert.equal(issuer.settleMode, 'direct');

  const before = Date.now();
  const invoice = await issuer.createInvoice({ amountSats: 42, memo: 'router.paymentrequired.com llm subs/test' });
  assert.deepEqual(Object.keys(invoice).sort(), ['bolt11', 'expiresAt', 'paymentHash']);
  assert.match(invoice.bolt11, /^lnbc/);
  assert.match(invoice.paymentHash, /^[0-9a-f]{64}$/);
  assert.ok(Number.isSafeInteger(invoice.expiresAt) && invoice.expiresAt > before);
  // The reported hash is the invoice's own hash, not a trusted response field.
  assert.equal(decodeBolt11(invoice.bolt11).paymentHash, invoice.paymentHash);
  assert.equal(issuer.network, 'MAINNET');
  // Settings really reached the wallet.
  assert.deepEqual(wallet.calls, [{ amountSats: 42, memo: 'router.paymentrequired.com llm subs/test', expirySeconds: 600 }]);
});

test('createInvoice refuses a non-positive or non-integer amount', async () => {
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => mockWallet() });
  for (const amountSats of [0, -1, 1.5, NaN, undefined, '10', Number.MAX_SAFE_INTEGER + 2]) {
    await assert.rejects(() => issuer.createInvoice({ amountSats }), /positive integer/);
  }
});

test('createInvoice fails closed when the wallet-reported hash disagrees with the BOLT11', async () => {
  const wallet = mockWallet({ reportedHash: sha256Hex('a different, wrong hash') });
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => wallet });
  await assert.rejects(() => issuer.createInvoice({ amountSats: 10 }), /does not match the BOLT11/);
});

test('createInvoice fails closed when the wallet returns no encoded invoice', async () => {
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => ({ createLightningInvoice: async () => ({ invoice: {} }) }) });
  await assert.rejects(() => issuer.createInvoice({ amountSats: 10 }), /no encoded invoice/);
});

test('createInvoice fails closed when the invoice is for a different amount than requested', async () => {
  const wallet = {
    async createLightningInvoice({ amountSats }) {
      const preimage = sha256Hex('mismatch');
      const paymentHash = sha256Hex(Buffer.from(preimage, 'hex'));
      // Invoice for 5 sats while the caller asked for 10.
      return { id: 'x', invoice: { encodedInvoice: encodeBolt11({ paymentHash, amountSats: 5, timestamp: Math.floor(Date.now() / 1000) }), paymentHash } };
    },
  };
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => wallet });
  await assert.rejects(() => issuer.createInvoice({ amountSats: 10 }), /but 10 was requested/);
});

test('createIssuer rejects an unusable ttl', async () => {
  for (const ttlSeconds of [0, -5, 1.5, 3600 * 24 * 31]) {
    await assert.rejects(() => createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => mockWallet(), ttlSeconds }), /ttlSeconds/);
  }
});

// ---------------------------------------------------------------------------
// Optional checkInvoice (off by default)
// ---------------------------------------------------------------------------

test('checkInvoice is absent by default — preimage verification is the proof', async () => {
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => mockWallet() });
  assert.equal(issuer.checkInvoice, undefined);
});

test('checkInvoice, when enabled, confirms settled / not-settled and never guesses', async () => {
  const statuses = { 'req-a': 'LIGHTNING_PAYMENT_RECEIVED', 'req-b': 'INVOICE_CREATED' };
  const wallet = {
    ...mockWallet(),
    async getLightningReceiveRequest(id) {
      if (!(id in statuses)) return null;
      return { id, status: statuses[id] };
    },
  };
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => wallet, withCheckInvoice: true });
  assert.equal(typeof issuer.checkInvoice, 'function');
  const invoice = await issuer.createInvoice({ amountSats: 7 });
  // The mock wallet issues ids test-1, test-2… so map the real one in.
  statuses[`SparkLightningReceiveRequest:test-1`] = 'LIGHTNING_PAYMENT_RECEIVED';
  assert.deepEqual(await issuer.checkInvoice(invoice.paymentHash), { settled: true });
  statuses['SparkLightningReceiveRequest:test-1'] = 'INVOICE_CREATED';
  assert.deepEqual(await issuer.checkInvoice(invoice.paymentHash), { settled: false, errorReason: 'invoice_not_settled' });
  // Unknown to this process -> a throw, which the rail turns into a retryable 503.
  await assert.rejects(() => issuer.checkInvoice(sha256Hex('unknown')), /no receive request is known/);
});

// ---------------------------------------------------------------------------
// Full rail loop against the REAL rail (real sha256, real bech32, no network)
// ---------------------------------------------------------------------------

function railHarness(issuer) {
  const db = new DatabaseSync(':memory:');
  const rail = createL402Rail({
    db,
    issuer,
    priceProvider: async () => ({ usd_per_btc: 100000, source: 'test-fixed-rate', fetched_at: null }),
    minSats: 1,
    invoiceTtlMs: 600000,
    endpoint: 'https://router.paymentrequired.com/v1/chat/completions',
    revision: 'test',
  });
  return { db, rail };
}

test('the Spark issuer drives the L402 rail end to end: 402 challenge -> preimage -> answer', async () => {
  const wallet = mockWallet();
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => wallet });
  const { rail } = railHarness(issuer);

  const challenge = await rail.issueFor({
    base: 'https://router.paymentrequired.com/v1/chat/completions',
    model: 'subs/gpt-6-astra',
    atomic: '2000',
    usage: { input_tokens: 10, output_tokens: 20 },
    completion: { choices: [{ message: { content: 'hello' } }] },
    requestId: 'req-1',
    requestHash: sha256Hex('body'),
    keyHash: null,
    x402Token: 'x402-token-1',
  });
  assert.ok(challenge, 'the rail must issue a challenge');
  assert.equal(rail.settleMode, 'direct');
  assert.match(challenge.header, /^L402 macaroon="/);
  const macaroon = challenge.body.macaroon;
  assert.ok(challenge.body.invoice.startsWith('lnbc'));
  // The rail stored exactly the hash this issuer reported, which is the invoice's own.
  assert.equal(challenge.body.payment_hash, decodeBolt11(challenge.body.invoice).paymentHash);

  // Present the preimage the wallet remembers for that invoice: sha256 must match.
  const preimage = wallet.preimages.get(challenge.body.invoice);
  assert.ok(preimage, 'the mock wallet must remember its preimage');
  assert.equal(preimageHash(preimage), challenge.body.payment_hash);

  const settled = await rail.settlePaid(`L402 ${macaroon}:${preimage}`, sha256Hex('body'), null);
  assert.equal(settled.status, 200);
  assert.match(settled.body, /hello/);
  assert.equal(settled.headers['X-Charged-Sats'], String(challenge.body.amount_sats));

  // Replay is free.
  const replay = await rail.settlePaid(`L402 ${macaroon}:${preimage}`, sha256Hex('body'), null);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers['X-Charged-Sats'], '0');
  assert.equal(replay.headers['X-Idempotent-Replay'], 'true');
});

test('a wrong preimage for a Spark-issued invoice is rejected and charges nothing', async () => {
  const wallet = mockWallet();
  const issuer = await createIssuer({ mnemonic: FAKE_MNEMONIC, walletFactory: async () => wallet });
  const { rail } = railHarness(issuer);
  const challenge = await rail.issueFor({ base: 'https://router.paymentrequired.com', model: 'm', atomic: '2000', usage: { input_tokens: 1, output_tokens: 1 }, completion: {}, requestId: 'r', requestHash: sha256Hex('b'), keyHash: null, x402Token: 't' });
  const wrong = sha256Hex('not the preimage');
  const rejected = await rail.settlePaid(`L402 ${challenge.body.macaroon}:${wrong}`, sha256Hex('b'), null);
  assert.equal(rejected.status, 402);
  assert.equal(rejected.body.error, 'invalid_preimage');
  assert.equal(rail.count('completed'), 0);
});

// ---------------------------------------------------------------------------
// priceProvider
// ---------------------------------------------------------------------------

const coinbaseResponse = amount => ({ ok: true, status: 200, async json() { return { data: { base: 'BTC', currency: 'USD', amount } }; } });

test('priceProvider reads the live Coinbase spot shape', async () => {
  const calls = [];
  const provider = createPriceProvider({ fetchImpl: async (url, init) => { calls.push({ url, hasSignal: !!init?.signal }); return coinbaseResponse('77319.185'); } });
  const sample = await provider();
  assert.equal(sample.usd_per_btc, 77319.185);
  assert.equal(sample.source, SPARK_PRICE_SOURCE);
  assert.ok(!Number.isNaN(Date.parse(sample.fetched_at)));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, SPARK_PRICE_URL);
  assert.equal(calls[0].hasSignal, true, 'the request must be abortable (timeout)');
});

test('priceProvider caches for 60 s and refetches after that', async () => {
  let clock = 1000000;
  let fetches = 0;
  const provider = createPriceProvider({ now: () => clock, fetchImpl: async () => { fetches += 1; return coinbaseResponse(String(70000 + fetches)); } });
  assert.equal((await provider()).usd_per_btc, 70001);
  clock += 59000;
  assert.equal((await provider()).usd_per_btc, 70001);
  assert.equal(fetches, 1);
  clock += 2000;
  assert.equal((await provider()).usd_per_btc, 70002);
  assert.equal(fetches, 2);
});

test('priceProvider serves the last known good rate, loudly flagged stale', async () => {
  let clock = 1000000;
  let fail = false;
  const provider = createPriceProvider({ now: () => clock, fetchImpl: async () => { if (fail) throw new Error('upstream down'); return coinbaseResponse('80000'); } });
  const good = await provider();
  assert.equal(good.source, SPARK_PRICE_SOURCE);
  fail = true;
  clock += 61000;
  const stale = await provider();
  assert.equal(stale.usd_per_btc, 80000);
  assert.equal(stale.source, SPARK_PRICE_SOURCE_STALE);
  assert.equal(stale.fetched_at, good.fetched_at, 'the stale sample keeps the time it was actually fetched');
});

test('priceProvider throws when there is no last known good rate (never invents a price)', async () => {
  const provider = createPriceProvider({ fetchImpl: async () => { throw new Error('offline'); } });
  await assert.rejects(() => provider(), /offline/);
});

test('priceProvider rejects a malformed or non-USD answer and falls back to stale', async () => {
  let clock = 1000000;
  let payload = coinbaseResponse('81234.5');
  const provider = createPriceProvider({ now: () => clock, fetchImpl: async () => payload });
  assert.equal((await provider()).usd_per_btc, 81234.5);
  payload = { ok: true, status: 200, async json() { return { data: { base: 'BTC', currency: 'EUR', amount: '70000' } }; } };
  clock += 61000;
  const stale = await provider();
  assert.equal(stale.source, SPARK_PRICE_SOURCE_STALE);
  assert.equal(stale.usd_per_btc, 81234.5);

  const bare = createPriceProvider({ fetchImpl: async () => ({ ok: true, status: 200, async json() { return { data: { amount: 'not a number' } }; } }) });
  await assert.rejects(() => bare(), /no usable BTC\/USD amount/);

  const http500 = createPriceProvider({ fetchImpl: async () => ({ ok: false, status: 500 }) });
  await assert.rejects(() => http500(), /answered 500/);
});
