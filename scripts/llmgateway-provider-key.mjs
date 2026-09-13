#!/usr/bin/env node
/**
 * llmgateway-provider-key.mjs
 *
 * Reproduce the LLM Gateway provider-key credential codec offline, so an
 * operator can repair (or prepare) a `provider_key` row without shelling into
 * the running gateway container.
 *
 * The codec implemented here is the runtime's own storage format, verified
 * against the deployed `llmgateway-unified` source, NOT invented:
 *
 *   packages/actions/src/provider-key/crypto.ts     (encrypt/decrypt, format)
 *   packages/actions/src/provider-key/read.ts       (readProviderKey, scope)
 *   packages/shared/src/api-key-hash.ts             (keyring, key id, HMAC)
 *   packages/shared/src/mask-token.ts               (token_masked)
 *
 * Byte-identical copies of those four files are vendored under
 * vendor/llmgateway-runtime/ (see vendor/llmgateway-runtime/PROVENANCE.md) and
 * scripts/llmgateway-provider-key.test.mjs asserts this module's output is
 * accepted by the runtime's own `readProviderKey`.
 *
 * Format (crypto.ts:24-26, 70-100):
 *   token_ciphertext = llmgw:v2:<kid>:<iv>:<ct>:<tag>
 *     kid = hex(HKDF-SHA256(secret, salt="", info="gateway-secret-key-id:v1", 4))
 *     key = HKDF-SHA256(secret, salt="", info="provider-key-token:v1", 32)
 *     AES-256-GCM, 12-byte IV, AAD = "provider_key|<row id>|<org scope>"
 *     iv/ct/tag are base64url without padding
 *   token_masked = maskToken(token)              (mask-token.ts)
 *   token_hash   = hex(HMAC-SHA256(secret, token)) (api-key-hash.ts)
 *
 * Secret handling: the plaintext provider key is read from a file, stdin or an
 * environment variable, and is NEVER printed. The full ciphertext and the full
 * gateway secret are never printed either. Stdout carries only the runtime's own
 * public-derived fields: the masked token (same value the gateway itself stores in
 * token_masked, first 12 chars visible), the keyring key id, lengths and prefixes —
 * the credential triplet itself goes only into an operator-only SQL file created
 * with mode 600.
 *
 * Usage:
 *   # 1. find the row id + organization id (no secrets touched)
 *   node scripts/llmgateway-provider-key.mjs --discovery
 *
 *   # 2. build the repair SQL (key comes from 1Password, never from argv)
 *   op read "op://Development/LLMGateway.io DevPass API Key/credential" \
 *     | node scripts/llmgateway-provider-key.mjs \
 *         --row-id <provider_key.id> --org-id <organizationId> \
 *         --key-stdin --secret-file /etc/llmgateway/runtime.env \
 *         --sql-out /tmp/devpass-repair.sql
 *
 *   # 3. prove the stored ciphertext decrypts back to the same key
 *   node scripts/llmgateway-provider-key.mjs --verify <llmgw:v2:...> \
 *     --row-id <id> --org-id <org> --secret-file /etc/llmgateway/runtime.env \
 *     --expect-key-file /dev/stdin
 */

import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

export const FORMAT_PREFIX_V1 = "llmgw:v1:";
export const FORMAT_PREFIX_V2 = "llmgw:v2:";

/**
 * AAD organization scope for platform-managed credentials, which have no
 * owning organization (read.ts:22).
 */
export const MANAGED_PROVIDER_KEY_ORG_SCOPE = "llmgateway:managed";

export const API_KEY_HASH_SECRET_ENV = "GATEWAY_API_KEY_HASH_SECRET";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HKDF_INFO_PROVIDER_KEY_TOKEN = "provider-key-token:v1";
const SECRET_KEY_ID_HKDF_INFO = "gateway-secret-key-id:v1";
const SECRET_KEY_ID_BYTES = 4;

// mask-token.ts:1-12
const MIN_MASKED_CHARS = 4;
const MAX_MASK_BULLETS = 5;

const DEFAULT_SQL_OUT = "provider-key-repair.sql";
const DEFAULT_PROVIDER_NAME = "llmgateway-devpass";

/** read.ts:26 — organization id, or the managed sentinel when there is none. */
export function providerKeyEncryptionScope(organizationId) {
	return organizationId ?? MANAGED_PROVIDER_KEY_ORG_SCOPE;
}

/** api-key-hash.ts:43-52 — the keyring, newest secret first. */
export function parseKeyring(rawSecretValue) {
	return String(rawSecretValue ?? "")
		.split(",")
		.map((secret) => secret.trim())
		.filter(Boolean);
}

function assertKeyring(secrets) {
	if (secrets.length === 0) {
		throw new Error(
			`${API_KEY_HASH_SECRET_ENV} is required: no keyring secret was provided (the runtime refuses to encrypt provider keys without it too)`,
		);
	}
}

/** api-key-hash.ts:60-70 */
export function deriveSecretKeyId(secret) {
	return Buffer.from(
		hkdfSync(
			"sha256",
			Buffer.from(secret, "utf8"),
			Buffer.alloc(0),
			Buffer.from(SECRET_KEY_ID_HKDF_INFO, "utf8"),
			SECRET_KEY_ID_BYTES,
		),
	).toString("hex");
}

/** crypto.ts:48-58 */
function deriveDataKey(secret) {
	return Buffer.from(
		hkdfSync(
			"sha256",
			Buffer.from(secret, "utf8"),
			Buffer.alloc(0),
			Buffer.from(HKDF_INFO_PROVIDER_KEY_TOKEN, "utf8"),
			KEY_BYTES,
		),
	);
}

/** crypto.ts:59-61 */
function buildAad(rowId, organizationId) {
	return Buffer.from(`provider_key|${rowId}|${organizationId}`, "utf8");
}

function encodeBase64UrlNoPad(buf) {
	return buf
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function decodeBase64UrlNoPad(input) {
	const padded = input + "==".slice(0, (4 - (input.length % 4)) % 4);
	return Buffer.from(padded.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** api-key-hash.ts:72-80 */
export function fingerprintToken(token, secret) {
	// lgtm[js/insufficient-password-hash]
	return createHmac("sha256", secret).update(token).digest("hex");
}

/** mask-token.ts:17-41 */
export function maskToken(token, visibleChars = 12, trailingChars = 0) {
	if (token.length === 0) {
		return "";
	}
	const effectiveTrailing = Math.max(
		0,
		Math.min(trailingChars, token.length - MIN_MASKED_CHARS),
	);
	const effectiveVisible = Math.max(
		0,
		Math.min(visibleChars, token.length - effectiveTrailing - MIN_MASKED_CHARS),
	);
	const maskedLength = Math.max(
		token.length - effectiveVisible - effectiveTrailing,
		MIN_MASKED_CHARS,
	);
	return `${token.substring(0, effectiveVisible)}${"\u2022".repeat(
		Math.min(maskedLength, MAX_MASK_BULLETS),
	)}${token.substring(token.length - effectiveTrailing)}`;
}

/** crypto.ts:70-100 — always encrypts with the current (first) keyring secret. */
export function encryptProviderKey(plaintext, rowId, organizationId, secret) {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv(ALGORITHM, deriveDataKey(secret), iv);
	cipher.setAAD(buildAad(rowId, organizationId));
	const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return [
		FORMAT_PREFIX_V2.slice(0, -1),
		deriveSecretKeyId(secret),
		encodeBase64UrlNoPad(iv),
		encodeBase64UrlNoPad(ct),
		encodeBase64UrlNoPad(tag),
	].join(":");
}

function decryptWithSecret(secret, parts, aad) {
	const decipher = createDecipheriv(ALGORITHM, deriveDataKey(secret), parts.iv);
	decipher.setAAD(aad);
	decipher.setAuthTag(parts.tag);
	return Buffer.concat([decipher.update(parts.ct), decipher.final()]).toString(
		"utf8",
	);
}

/**
 * crypto.ts:150-200 — the runtime's decrypt path, including the legacy
 * llmgw:v1 trial-decrypt branch, so `--verify` accepts exactly what the
 * gateway accepts.
 */
export function decryptProviderKey(ciphertext, rowId, organizationId, secrets) {
	assertKeyring(secrets);
	const aad = buildAad(rowId, organizationId);

	if (ciphertext.startsWith(FORMAT_PREFIX_V2)) {
		const parts = ciphertext.split(":");
		if (parts.length !== 6) {
			throw new Error(
				`provider_key ${rowId}: malformed ciphertext (expected 6 colon-separated parts, got ${parts.length})`,
			);
		}
		const kid = parts[2];
		const candidates = secrets.filter((s) => deriveSecretKeyId(s) === kid);
		if (candidates.length === 0) {
			throw new Error(
				`provider_key ${rowId}: encrypted with key id ${kid}, which is not in the ${API_KEY_HASH_SECRET_ENV} keyring (was the old secret removed before re-encrypting?)`,
			);
		}
		return trialDecrypt(rowId, candidates, parts.slice(3), aad);
	}

	if (ciphertext.startsWith(FORMAT_PREFIX_V1)) {
		const parts = ciphertext.split(":");
		if (parts.length !== 5) {
			throw new Error(
				`provider_key ${rowId}: malformed ciphertext (expected 5 colon-separated parts, got ${parts.length})`,
			);
		}
		return trialDecrypt(rowId, secrets, parts.slice(2), aad);
	}

	throw new Error(
		`provider_key ${rowId}: unknown ciphertext version (expected ${FORMAT_PREFIX_V1} or ${FORMAT_PREFIX_V2} prefix)`,
	);
}

function trialDecrypt(rowId, secrets, [ivB64, ctB64, tagB64], aad) {
	const iv = decodeBase64UrlNoPad(ivB64);
	const ct = decodeBase64UrlNoPad(ctB64);
	const tag = decodeBase64UrlNoPad(tagB64);
	if (iv.length !== IV_BYTES) {
		throw new Error(
			`provider_key ${rowId}: invalid iv length ${iv.length}, expected ${IV_BYTES}`,
		);
	}
	if (tag.length !== TAG_BYTES) {
		throw new Error(
			`provider_key ${rowId}: invalid tag length ${tag.length}, expected ${TAG_BYTES}`,
		);
	}
	for (const secret of secrets) {
		try {
			return decryptWithSecret(secret, { iv, ct, tag }, aad);
		} catch {
			// GCM tag mismatch — wrong keyring entry, tampering, or wrong AAD
			// scope; indistinguishable here, so try the next candidate.
		}
	}
	throw new Error(
		`provider_key ${rowId}: decryption failed with all ${secrets.length} keyring secret(s) (rotated-out secret, tampered ciphertext, or wrong row/org scope)`,
	);
}

/**
 * The complete encrypted-at-rest credential (read.ts:60-75).
 */
export function buildProviderKeyCredential({
	token,
	secrets,
	rowId,
	organizationId,
}) {
	assertKeyring(secrets);
	const secret = secrets[0];
	return {
		tokenCiphertext: encryptProviderKey(
			token,
			rowId,
			providerKeyEncryptionScope(organizationId),
			secret,
		),
		tokenMasked: maskToken(token),
		tokenHash: fingerprintToken(token, secret),
	};
}

export function constantTimeEquals(a, b) {
	const bufA = Buffer.from(String(a), "utf8");
	const bufB = Buffer.from(String(b), "utf8");
	if (bufA.length !== bufB.length) {
		return false;
	}
	return timingSafeEqual(bufA, bufB);
}

function sqlLiteral(value) {
	return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * The repair SQL. `token` MUST be NULL once token_ciphertext is set:
 * provider_key_token_xor (packages/db/src/schema.ts:1989-1992) is
 * `(token IS NULL) <> (token_ciphertext IS NULL)` — exactly one storage form.
 * readProviderKey keys off token_ciphertext alone (read.ts:33-41).
 */
export function buildRepairSql({
	rowId,
	organizationId,
	providerName = DEFAULT_PROVIDER_NAME,
	tokenCiphertext,
	tokenMasked,
	tokenHash,
}) {
	return `-- Generated by scripts/llmgateway-provider-key.mjs on ${new Date().toISOString()}
-- Provider-key repair for custom provider "${providerName}".
-- Contains no plaintext credential: token_ciphertext is AES-256-GCM under the
-- gateway keyring secret, bound (AAD) to this row id + organization id.
-- Keep this file operator-only (mode 600) and delete it after the update.

BEGIN;

-- Pre-flight: confirm this is the row you mean, and note the current storage form.
SELECT id,
       provider,
       name,
       base_url,
       organization_id,
       managed,
       status,
       (token IS NULL)            AS token_is_null,
       (token_ciphertext IS NULL) AS ciphertext_is_null,
       token_masked
  FROM provider_key
 WHERE name = ${sqlLiteral(providerName)}
   AND status <> 'deleted'
 ORDER BY created_at;

-- Repair: move the credential to the runtime's encrypted-at-rest columns.
-- token -> NULL is required by provider_key_token_xor, and is safe: every
-- runtime read path resolves the token through readProviderKey()/token_ciphertext.
UPDATE provider_key
   SET token            = NULL,
       token_ciphertext = ${sqlLiteral(tokenCiphertext)},
       token_masked     = ${sqlLiteral(tokenMasked)},
       token_hash       = ${sqlLiteral(tokenHash)},
       updated_at       = now()
 WHERE id = ${sqlLiteral(rowId)}
   AND organization_id = ${sqlLiteral(organizationId)}
   AND status <> 'deleted';

-- Post-flight: exactly one storage form, ciphertext present, mask + hash set.
SELECT id,
       name,
       (token IS NULL)            AS token_is_null,
       (token_ciphertext IS NULL) AS ciphertext_is_null,
       substring(token_ciphertext from 1 for 9) AS ciphertext_prefix,
       token_masked,
       (token_hash IS NULL)       AS hash_is_null
  FROM provider_key
 WHERE id = ${sqlLiteral(rowId)};

COMMIT;
`;
}

/** Row discovery SQL — no secrets involved, safe to print. */
export function buildDiscoverySql({
	providerName = DEFAULT_PROVIDER_NAME,
} = {}) {
	return `-- Find the DevPass custom provider row and the ids the codec needs.
-- token_ciphertext must be NULL here today (that is the bug being repaired),
-- while token holds the raw key and token_masked wrongly duplicates it.
SELECT k.id                AS "row-id",
       k.organization_id   AS "org-id",
       k.name,
       k.provider,
       k.base_url,
       k.options,
       k.custom_models_only,
       k.status,
       (k.token IS NULL)            AS token_is_null,
       (k.token_ciphertext IS NULL) AS ciphertext_is_null,
       length(k.token_masked)       AS masked_len,
       (SELECT count(*) FROM custom_model m WHERE m.provider_key_id = k.id) AS custom_models
  FROM provider_key k
 WHERE k.name = ${sqlLiteral(providerName)}
   AND k.status <> 'deleted'
 ORDER BY k.created_at;
`;
}

function readSecretSource(args, secretEnv) {
	if (args.secretFile) {
		return readFileSync(args.secretFile, "utf8");
	}
	if (process.env[secretEnv] === undefined) {
		return "";
	}
	return process.env[secretEnv];
}

function readResource({ file, envName, stdinLabel }) {
	if (file === "-" || stdinLabel) {
		return readFileSync(0, "utf8");
	}
	if (file) {
		return readFileSync(file, "utf8");
	}
	if (envName) {
		const value = process.env[envName];
		if (!value) {
			throw new Error(`environment variable ${envName} is not set`);
		}
		return value;
	}
	throw new Error(
		"no secret source given (use --key-file, --key-stdin, --key-env, --secret-file, --secret-env)",
	);
}

/**
 * The secret value may be handed over as a bare secret, as `NAME=value`
 * (an env file line) or as a whole env file containing the
 * GATEWAY_API_KEY_HASH_SECRET line — the VPS keeps it in the runtime env file.
 */
export function extractSecretValue(raw) {
	const trimmed = String(raw).trim();
	if (trimmed === "") {
		return "";
	}
	const lines = trimmed.split(/\r?\n/);
	const assignment = lines.find((line) =>
		new RegExp(`^\\s*(export\\s+)?${API_KEY_HASH_SECRET_ENV}\\s*=`).test(line),
	);
	const source = assignment ?? (lines.length === 1 ? lines[0] : "");
	if (!source) {
		throw new Error(
			`secret input is neither a bare value nor an env file holding ${API_KEY_HASH_SECRET_ENV}`,
		);
	}
	return source
		.replace(new RegExp(`^\\s*(export\\s+)?${API_KEY_HASH_SECRET_ENV}\\s*=`), "")
		.trim()
		.replace(/^["']/, "")
		.replace(/["']$/, "");
}

const USAGE = `llmgateway-provider-key — offline codec for LLM Gateway provider_key credentials

Modes:
  (default)                 encrypt a provider key and write repair SQL
  --verify <ciphertext>     decrypt an existing ciphertext (never prints it)
  --discovery               print the SQL that finds row id + org id

Options:
  --row-id <id>             provider_key.id                  (required to encrypt)
  --org-id <id>             provider_key.organization_id      (required to encrypt)
  --key-file <path|->       raw provider key (or '-' for stdin)
  --key-stdin               read the raw provider key from stdin
  --key-env <VAR>           read the raw provider key from $VAR
  --secret-file <path|->    GATEWAY_API_HASH secret value or the env file holding it
  --secret-env <VAR>        read the keyring secret from $VAR (default: ${API_KEY_HASH_SECRET_ENV})
  --expect-key-file <path|-> with --verify: assert the ciphertext decrypts to this key
  --sql-out <path>          where to write the repair SQL (default ${DEFAULT_SQL_OUT}, mode 600)
  --provider-name <name>    custom provider name (default ${DEFAULT_PROVIDER_NAME})
  --json                    print the summary as JSON (default)
  --help                    this text
`;

export function parseArgs(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		switch (arg) {
			case "--help":
			case "-h":
				out.help = true;
				break;
			case "--verify":
				out.verify = argv[++i];
				break;
			case "--discovery":
				out.discovery = true;
				break;
			case "--key-stdin":
				out.keyStdin = true;
				break;
			case "--row-id":
				out.rowId = argv[++i];
				break;
			case "--org-id":
				out.orgId = argv[++i];
				break;
			case "--key-file":
				out.keyFile = argv[++i];
				break;
			case "--key-env":
				out.keyEnv = argv[++i];
				break;
			case "--secret-file":
				out.secretFile = argv[++i];
				break;
			case "--secret-env":
				out.secretEnv = argv[++i];
				break;
			case "--expect-key-file":
				out.expectKeyFile = argv[++i];
				break;
			case "--sql-out":
				out.sqlOut = argv[++i];
				break;
			case "--provider-name":
				out.providerName = argv[++i];
				break;
			case "--json":
				out.json = true;
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	return out;
}

/**
 * Defensive: nothing this tool prints may contain the plaintext key or the
 * keyring secret.
 */
function assertSecretFree(text, secrets) {
	for (const value of secrets) {
		if (value && text.includes(value)) {
			throw new Error("internal error: refusing to print a secret");
		}
	}
}

export function run(argv, { stdinIsPipe = !process.stdin.isTTY } = {}) {
	const args = parseArgs(argv);

	if (args.help) {
		return { stdout: USAGE, exitCode: 0 };
	}

	if (args.discovery) {
		return {
			stdout: buildDiscoverySql({ providerName: args.providerName }),
			exitCode: 0,
		};
	}

	const secretEnv = args.secretEnv ?? API_KEY_HASH_SECRET_ENV;
	const secretRaw = readSecretSource(args, secretEnv);
	const secrets = parseKeyring(extractSecretValue(secretRaw));
	assertKeyring(secrets);

	if (args.verify) {
		if (!args.rowId || !args.orgId) {
			throw new Error("--verify needs --row-id and --org-id (AAD binding)");
		}
		const plaintext = decryptProviderKey(
			args.verify,
			args.rowId,
			args.orgId,
			secrets,
		);
		const summary = {
			mode: "verify",
			rowId: args.rowId,
			organizationId: args.orgId,
			decrypts: true,
			keyringKeyId: deriveSecretKeyId(secrets[0]),
			ciphertextPrefix: args.verify.slice(0, 9),
			ciphertextLength: args.verify.length,
		};
		if (args.expectKeyFile) {
			const expected =
				args.expectKeyFile === "-"
					? readFileSync(0, "utf8").trim()
					: readFileSync(args.expectKeyFile, "utf8").trim();
			summary.matchesExpectedKey = constantTimeEquals(expected, plaintext);
			summary.plaintextPrinted = false;
			if (!summary.matchesExpectedKey) {
				return { stdout: JSON.stringify(summary, null, 2), exitCode: 1 };
			}
		}
		return { stdout: JSON.stringify(summary, null, 2), exitCode: 0 };
	}

	if (!args.rowId || !args.orgId) {
		throw new Error(
			`--row-id and --org-id are required to encrypt (the AAD binds the ciphertext to both). Run --discovery to find them.\n\n${buildDiscoverySql(
				{ providerName: args.providerName },
			)}`,
		);
	}

	const tokenRaw = readResource({
		file: args.keyFile === "-" ? "-" : args.keyFile,
		envName: args.keyEnv,
		stdinLabel: args.keyStdin || (args.keyFile === "-" && stdinIsPipe)
			? true
			: undefined,
	});
	const token = tokenRaw.trim();
	if (!token) {
		throw new Error("the provider key read from the given source is empty");
	}

	const credential = buildProviderKeyCredential({
		token,
		secrets,
		rowId: args.rowId,
		organizationId: args.orgId,
	});

	const sql = buildRepairSql({
		rowId: args.rowId,
		organizationId: args.orgId,
		providerName: args.providerName,
		...credential,
	});

	const sqlOut = args.sqlOut ?? DEFAULT_SQL_OUT;
	writeFileSync(sqlOut, sql, { mode: 0o600 });
	chmodSync(sqlOut, 0o600);

	const summary = JSON.stringify(
		{
			mode: "encode",
			rowId: args.rowId,
			organizationId: args.orgId,
			providerName: args.providerName ?? DEFAULT_PROVIDER_NAME,
			keyringKeyId: deriveSecretKeyId(secrets[0]),
			keyringSecretCount: secrets.length,
			ciphertextPrefix: FORMAT_PREFIX_V2.slice(0, -1),
			ciphertextLength: credential.tokenCiphertext.length,
			tokenMasked: credential.tokenMasked,
			tokenHashLength: credential.tokenHash.length,
			sqlOut,
			sqlMode: "600",
			secretsPrinted: false,
		},
		null,
		2,
	);
	assertSecretFree(summary, [...secrets, token]);
	return { stdout: summary, exitCode: 0 };
}

function main() {
	try {
		const { stdout, exitCode } = run(process.argv.slice(2));
		process.stdout.write(`${stdout}\n`);
		process.exitCode = exitCode;
	} catch (error) {
		process.stderr.write(`error: ${error.message}\n`);
		process.exitCode = 2;
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main();
}
