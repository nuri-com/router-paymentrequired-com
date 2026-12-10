// Operator CLI for the router's bearer-gated /v1/internal/keys endpoints.
// Mirrors the on-box `router-auth key` verbs over HTTP so tokens can be issued from a
// laptop without SSH. The server side already exists; this file only talks to it.
import { pathToFileURL } from 'node:url';

export const DEFAULT_ROUTER_URL = 'https://router.paymentrequired.com';

// The CLI validates names/ids itself so a typo costs no request and no server round-trip.
const NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const NAME_MAX_LENGTH = 64;
const ID_PATTERN = /^key_[0-9a-f]{12}$/;

// Any full key that shows up where it should not (an error body echoed by a proxy, a
// future server change) is masked before it reaches a stream. Only `key add` prints the
// real secret, once, on purpose.
const SECRET_PATTERN = /nuri_sk_[0-9a-f]{48}/g;
const redactSecrets = text => String(text ?? '').replace(SECRET_PATTERN, 'nuri_sk_[redacted]');

export const USAGE = `Usage: router-auth <command>

Commands:
  key add <name>    Issue a new nuri_sk_* access key (the secret is shown once)
  key list          List keys with state, prefix and usage counters
  key revoke <id>   Revoke a key immediately
  help              Show this text

Environment:
  ROUTER_URL        Router base URL (default ${DEFAULT_ROUTER_URL})
  INTERNAL_BEARER   Internal bearer token for /v1/internal/keys (required)
`;

const padEnd = (value, width) => String(value).padEnd(width);
const padStart = (value, width) => String(value).padStart(width);

// Column widths are fixed so the table stays readable in a narrow terminal. The prefix
// column fits the server's `key_prefix` shape (first 16 characters plus "...").
const WIDTHS = { id: 16, state: 8, prefix: 20, requests: 9, input: 13, output: 14 };

const toCounter = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

/**
 * Parse argv (without node/script) into a plain descriptor. Never throws: a bad value is
 * reported as `{ kind: 'error', message }` so the caller can exit 2 before any network call.
 */
export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.map(arg => String(arg)) : [];
  const [verb, action, value, ...rest] = args;

  if (args.length === 0 || verb === 'help' || verb === '-h' || verb === '--help') {
    return { kind: 'help' };
  }
  if (verb !== 'key') {
    return { kind: 'error', message: `Unknown command: ${verb}` };
  }
  if (action === undefined) {
    return { kind: 'error', message: 'Missing key action: expected add, list or revoke' };
  }

  if (action === 'list') {
    if (value !== undefined) return { kind: 'error', message: 'key list takes no arguments' };
    return { kind: 'list' };
  }

  if (action === 'add') {
    if (value === undefined) return { kind: 'error', message: 'key add requires <name>' };
    if (rest.length > 0) return { kind: 'error', message: 'key add takes exactly one <name>' };
    if (value.length < 1) return { kind: 'error', message: 'Key name must not be empty' };
    if (value.length > NAME_MAX_LENGTH) {
      return { kind: 'error', message: `Key name must be at most ${NAME_MAX_LENGTH} characters` };
    }
    if (!NAME_PATTERN.test(value)) {
      return { kind: 'error', message: 'Key name may only contain letters, digits, dot, underscore and hyphen' };
    }
    return { kind: 'add', name: value };
  }

  if (action === 'revoke') {
    if (value === undefined) return { kind: 'error', message: 'key revoke requires <id>' };
    if (rest.length > 0) return { kind: 'error', message: 'key revoke takes exactly one <id>' };
    if (!ID_PATTERN.test(value)) {
      return { kind: 'error', message: 'Key id must look like key_<12 lowercase hex>' };
    }
    return { kind: 'revoke', id: value };
  }

  return { kind: 'error', message: `Unknown key action: ${action}` };
}

/** Header line for `key list`, aligned with formatKeyRow(). */
export function formatKeyHeader() {
  return [
    padEnd('ID', WIDTHS.id),
    padEnd('STATE', WIDTHS.state),
    padEnd('KEY PREFIX', WIDTHS.prefix),
    padStart('REQUESTS', WIDTHS.requests),
    padStart('INPUT TOKENS', WIDTHS.input),
    padStart('OUTPUT TOKENS', WIDTHS.output),
    'NAME',
  ].join(' ');
}

/**
 * Render one list entry. Only the prefix, state and counters are read, so a full key or a
 * key hash can never reach the terminal even if the server ever sent one.
 */
export function formatKeyRow(entry = {}) {
  const revoked = entry.revoked_at != null || entry.active === false;
  return [
    padEnd(entry.id ?? '', WIDTHS.id),
    padEnd(revoked ? 'revoked' : 'active', WIDTHS.state),
    padEnd(entry.key_prefix ?? '', WIDTHS.prefix),
    padStart(toCounter(entry.request_count), WIDTHS.requests),
    padStart(toCounter(entry.input_tokens), WIDTHS.input),
    padStart(toCounter(entry.output_tokens), WIDTHS.output),
    String(entry.name ?? ''),
  ].join(' ');
}

function resolveConfig(env) {
  const bearer = typeof env.INTERNAL_BEARER === 'string' ? env.INTERNAL_BEARER.trim() : '';
  // Trailing slashes are stripped so path joining never produces `//v1/...`.
  const baseUrl = String(env.ROUTER_URL || DEFAULT_ROUTER_URL).replace(/\/+$/, '');
  return { bearer, baseUrl };
}

async function readBody(response) {
  try {
    return typeof response.text === 'function' ? await response.text() : '';
  } catch {
    return '';
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Run the CLI and return an exit code (0 ok, 1 server/network failure, 2 usage/config error).
 * Streams and fetch are injected so tests never touch the network.
 */
export async function run(argv, { fetchImpl = globalThis.fetch, env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const write = (stream, text) => stream.write(text.endsWith('\n') ? text : text + '\n');
  const parsed = parseArgs(argv);

  if (parsed.kind === 'error') {
    write(stderr, `router-auth: ${parsed.message}`);
    write(stderr, USAGE);
    return 2;
  }
  if (parsed.kind === 'help') {
    write(stdout, USAGE);
    return 0;
  }

  const { bearer, baseUrl } = resolveConfig(env);
  if (!bearer) {
    write(stderr, 'router-auth: INTERNAL_BEARER is not set; export it before running any key command');
    return 2;
  }

  const method = parsed.kind === 'add' ? 'POST' : parsed.kind === 'list' ? 'GET' : 'DELETE';
  const path = parsed.kind === 'add' || parsed.kind === 'list'
    ? '/v1/internal/keys'
    : `/v1/internal/keys/${parsed.id}`;
  const body = parsed.kind === 'add' ? JSON.stringify({ name: parsed.name }) : undefined;

  let response;
  try {
    response = await fetchImpl(baseUrl + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + bearer,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    write(stderr, `router-auth: ${method} ${path} failed: ${redactSecrets(error?.message ?? error)}`);
    return 1;
  }

  const rawBody = await readBody(response);
  const status = Number(response?.status);

  if (!Number.isFinite(status) || status < 200 || status > 299) {
    if (status === 401) {
      write(stderr, `router-auth: the internal bearer was refused (HTTP 401); check INTERNAL_BEARER for ${baseUrl}`);
    } else {
      write(stderr, `router-auth: ${method} ${path} returned HTTP ${status}`);
    }
    // The body is echoed for debugging, but only after masking anything key-shaped.
    write(stderr, redactSecrets(rawBody));
    return 1;
  }

  const payload = parseJson(rawBody);

  if (parsed.kind === 'add') {
    const apiKey = payload?.api_key;
    if (typeof apiKey !== 'string' || apiKey.length === 0) {
      write(stderr, 'router-auth: server response did not contain an api_key; nothing was issued');
      return 1;
    }
    write(stdout, `id:         ${redactSecrets(payload.id ?? '')}`);
    write(stdout, `name:       ${redactSecrets(payload.name ?? parsed.name)}`);
    write(stdout, `key_prefix: ${redactSecrets(payload.key_prefix ?? '')}`);
    write(stdout, `created_at: ${redactSecrets(payload.created_at ?? '')}`);
    write(stdout, 'API key (shown once — copy it now, it cannot be retrieved again):');
    write(stdout, apiKey); // The one and only place the secret is written.
    return 0;
  }

  if (parsed.kind === 'list') {
    const entries = Array.isArray(payload?.data) ? payload.data : [];
    write(stdout, formatKeyHeader());
    if (entries.length === 0) write(stdout, '(no keys)');
    for (const entry of entries) write(stdout, redactSecrets(formatKeyRow(entry)));
    return 0;
  }

  if (payload?.revoked !== true) {
    write(stderr, 'router-auth: server did not confirm the revocation');
    return 1;
  }
  write(stdout, payload.already_revoked === true
    ? `key ${parsed.id} was already revoked at ${payload.revoked_at ?? 'an earlier time'}`
    : `key ${parsed.id} revoked at ${payload.revoked_at ?? 'now'}`);
  return 0;
}

// Importing this module must not run the CLI.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run(process.argv.slice(2));
}
