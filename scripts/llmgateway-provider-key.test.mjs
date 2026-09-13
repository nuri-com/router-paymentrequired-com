/**
 * scripts/llmgateway-provider-key.test.mjs
 *
 * Round-trips scripts/llmgateway-provider-key.mjs against the RUNTIME'S OWN
 * credential codec. The decrypt side is never re-implemented here: the tests
 * execute the byte-identical vendored runtime sources
 * (vendor/llmgateway-runtime/…, see PROVENANCE.md) with Node's TypeScript type
 * stripping, so "our ciphertext is accepted" means the gateway's own
 * readProviderKey() accepted it.
 *
 * Everything in here is fake: a labelled fake provider key and fake keyring
 * secrets. No real credential is read, written or asserted on.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, beforeEach, describe, test } from "node:test";

import {
	API_KEY_HASH_SECRET_ENV,
	FORMAT_PREFIX_V2,
	MANAGED_PROVIDER_KEY_ORG_SCOPE,
	buildDiscoverySql,
	buildProviderKeyCredential,
	buildRepairSql,
	decryptProviderKey,
	deriveSecretKeyId,
	encryptProviderKey,
	extractSecretValue,
	fingerprintToken,
	maskToken,
	parseKeyring,
	run,
} from "./llmgateway-provider-key.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const TOOL = join(HERE, "llmgateway-provider-key.mjs");
const VENDOR_ROOT = join(HERE, "..", "vendor", "llmgateway-runtime");

/** Fake fixtures — never real credentials. */
const FAKE_KEY = "fake-devpass-key-DO-NOT-USE-3f9a2c7b1e5d";
const FAKE_SECRET_NEW = "fake-keyring-secret-NEW-DO-NOT-USE-8b1c";
const FAKE_SECRET_OLD = "fake-keyring-secret-OLD-DO-NOT-USE-4e7f";
const ROW_ID = "pkrow_fake_devpass_0001";
const ORG_ID = "org_fake_devpass_0001";

/** sha256 of the vendored runtime bytes (vendor/llmgateway-runtime/PROVENANCE.md). */
const VENDORED_DIGESTS = {
	"provider-key/crypto.ts":
		"aa896f7b0b8234a5b8476bcfe61c09993bad58d3bea0694567cbcfdc3c992d0c",
	"provider-key/read.ts":
		"cd17873d81caf9848716581f3fe1ab351d3145232af486543ca6db6a975f6456",
	"shared/api-key-hash.ts":
		"31a52ceb7c86502c1fee8ac875abae9307c1bc97d37016b17e8a55ed8b3c60c1",
	"shared/mask-token.ts":
		"5e301c1cbae290dac08e4187aa0dd9316dac2e67ba3e49c48e9559ee67547a78",
};

/**
 * The ONLY edit applied to the runtime sources before executing them: rebinding
 * module specifiers that cannot resolve outside the monorepo. Counts are
 * asserted so an upstream change cannot silently turn this into a rewrite.
 */
const SPECIFIER_REBINDS = [
	{
		from: '"@llmgateway/shared/api-key-hash"',
		to: '"./api-key-hash.ts"',
		perFile: { "provider-key/crypto.ts": 1, "provider-key/read.ts": 1 },
	},
	{
		from: '"@llmgateway/shared/mask-token"',
		to: '"./mask-token.ts"',
		perFile: { "provider-key/read.ts": 1 },
	},
	{
		from: '"./crypto.js"',
		to: '"./crypto.ts"',
		perFile: { "provider-key/read.ts": 1 },
	},
	{
		from: '"./mask-token.js"',
		to: '"./mask-token.ts"',
		perFile: { "shared/api-key-hash.ts": 1 },
	},
];

let runtime;

function countOccurrences(haystack, needle) {
	return haystack.split(needle).length - 1;
}

/** Materialises the vendored runtime codec (specifier-rebound) and imports it. */
async function loadRuntimeCodec() {
	const dir = mkdtempSync(join(tmpdir(), "llmgw-codec-"));
	writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');

	for (const relativePath of Object.keys(VENDORED_DIGESTS)) {
		const source = readFileSync(join(VENDOR_ROOT, relativePath), "utf8");
		let rewritten = source;
		for (const rebind of SPECIFIER_REBINDS) {
			const expected = rebind.perFile[relativePath] ?? 0;
			assert.equal(
				countOccurrences(rewritten, rebind.from),
				expected,
				`unexpected occurrence count for ${rebind.from} in ${relativePath}`,
			);
			rewritten = rewritten.split(rebind.from).join(rebind.to);
		}
		writeFileSync(join(dir, relativePath.split("/").pop()), rewritten);
	}

	const read = await import(pathToFileURL(join(dir, "read.ts")).href);
	const crypto = await import(pathToFileURL(join(dir, "crypto.ts")).href);
	const apiKeyHash = await import(
		pathToFileURL(join(dir, "api-key-hash.ts")).href
	);
	const mask = await import(pathToFileURL(join(dir, "mask-token.ts")).href);
	return { read, crypto, apiKeyHash, mask, dir };
}

before(async () => {
	runtime = await loadRuntimeCodec();
});

after(() => {
	if (runtime?.dir) {
		rmSync(runtime.dir, { recursive: true, force: true });
	}
});

beforeEach(() => {
	process.env[API_KEY_HASH_SECRET_ENV] = FAKE_SECRET_NEW;
});

describe("vendored runtime codec", () => {
	test("the four vendored files are the bytes recorded in PROVENANCE.md", () => {
		for (const [relativePath, expected] of Object.entries(VENDORED_DIGESTS)) {
			const actual = createHash("sha256")
				.update(readFileSync(join(VENDOR_ROOT, relativePath)))
				.digest("hex");
			assert.equal(actual, expected, `${relativePath} changed`);
		}
	});

	test("the executed module really is the runtime's readProviderKey", () => {
		assert.equal(typeof runtime.read.readProviderKey, "function");
		assert.equal(typeof runtime.crypto.encryptProviderKey, "function");
		assert.match(
			readFileSync(join(VENDOR_ROOT, "provider-key/read.ts"), "utf8"),
			/Provider key ciphertext is missing/,
		);
		assert.match(
			readFileSync(join(VENDOR_ROOT, "provider-key/crypto.ts"), "utf8"),
			/FORMAT_PREFIX_V2 = "llmgw:v2:"/,
		);
	});

	test("every vendored import is either a node builtin or relative", () => {
		for (const relativePath of Object.keys(VENDORED_DIGESTS)) {
			const source = readFileSync(join(VENDOR_ROOT, relativePath), "utf8");
			const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map(
				(match) => match[1],
			);
			assert.ok(Array.isArray(specifiers));
			for (const specifier of specifiers) {
				assert.ok(
					specifier.startsWith("node:") ||
						specifier.startsWith("./") ||
						specifier.startsWith("@llmgateway/"),
					`unexpected specifier ${specifier} in ${relativePath}`,
				);
			}
			const workspaceSpecifiers = specifiers.filter((s) =>
				s.startsWith("@llmgateway/"),
			).length;
			const declared = SPECIFIER_REBINDS.filter((rebind) =>
				rebind.from.includes("@llmgateway/"),
			).reduce((sum, rebind) => sum + (rebind.perFile[relativePath] ?? 0), 0);
			assert.equal(
				workspaceSpecifiers,
				declared,
				`${relativePath}: declared rebinds do not cover its workspace imports`,
			);
		}
	});
});

describe("codec parity with the deployed gateway", () => {
	test("credential the tool builds is accepted by the runtime's readProviderKey", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});

		const row = {
			id: ROW_ID,
			organizationId: ORG_ID,
			tokenCiphertext: credential.tokenCiphertext,
		};
		assert.equal(runtime.read.readProviderKey(row), FAKE_KEY);
	});

	test("ciphertext is llmgw:v2 stamped with the runtime's own key id", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		const parts = credential.tokenCiphertext.split(":");
		assert.equal(parts.length, 6);
		assert.equal(parts[0], "llmgw");
		assert.equal(parts[1], "v2");
		assert.equal(parts[2], runtime.apiKeyHash.getSecretKeyId(FAKE_SECRET_NEW));
		assert.equal(parts[2], deriveSecretKeyId(FAKE_SECRET_NEW));
		assert.equal(parts[2].length, 8);
		assert.ok(credential.tokenCiphertext.startsWith(FORMAT_PREFIX_V2));
	});

	test("token_masked equals the runtime's maskToken", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		assert.equal(credential.tokenMasked, runtime.mask.maskToken(FAKE_KEY));
		assert.equal(maskToken(FAKE_KEY), runtime.mask.maskToken(FAKE_KEY));
		// Masked form: first 12 chars visible, the hidden part is bullets only.
		assert.equal(credential.tokenMasked.startsWith(FAKE_KEY.slice(0, 12)), true);
		assert.equal(credential.tokenMasked.endsWith("\u2022"), true);
		assert.equal(credential.tokenMasked.includes(FAKE_KEY.slice(12, 20)), false);
	});

	test("token_hash equals the runtime's getApiKeyFingerprint", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		assert.equal(credential.tokenHash, runtime.apiKeyHash.getApiKeyFingerprint(FAKE_KEY));
		assert.equal(credential.tokenHash, fingerprintToken(FAKE_KEY, FAKE_SECRET_NEW));
		assert.match(credential.tokenHash, /^[0-9a-f]{64}$/);
	});

	test("the tool decrypts what the runtime encrypts (both directions)", () => {
		const runtimeCiphertext = runtime.crypto.encryptProviderKey(
			FAKE_KEY,
			ROW_ID,
			ORG_ID,
		);
		assert.equal(
			decryptProviderKey(runtimeCiphertext, ROW_ID, ORG_ID, [FAKE_SECRET_NEW]),
			FAKE_KEY,
		);
	});

	test("readProviderKeyMask accepts the tool's mask (runtime gate)", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		assert.equal(
			runtime.read.readProviderKeyMask({
				tokenMasked: credential.tokenMasked,
			}),
			credential.tokenMasked,
		);
	});

	test("AAD binding: a ciphertext for another row/organization is rejected", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		for (const row of [
			{ id: `${ROW_ID}-other`, organizationId: ORG_ID },
			{ id: ROW_ID, organizationId: `${ORG_ID}-other` },
			{ id: ROW_ID, organizationId: null },
		]) {
			assert.throws(() =>
				runtime.read.readProviderKey({
					id: row.id,
					organizationId: row.organizationId,
					tokenCiphertext: credential.tokenCiphertext,
				}),
			);
			assert.throws(() =>
				decryptProviderKey(credential.tokenCiphertext, row.id, row.organizationId, [
					FAKE_SECRET_NEW,
				]),
			);
		}
	});

	test("managed scope: a null organization id uses the runtime sentinel", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: null,
		});
		assert.equal(
			runtime.read.readProviderKey({
				id: ROW_ID,
				organizationId: null,
				tokenCiphertext: credential.tokenCiphertext,
			}),
			FAKE_KEY,
		);
		assert.equal(MANAGED_PROVIDER_KEY_ORG_SCOPE, "llmgateway:managed");
	});

	test("tampered ciphertext is rejected by the runtime", () => {
		const { tokenCiphertext } = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		const parts = tokenCiphertext.split(":");
		parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
		assert.throws(() =>
			runtime.read.readProviderKey({
				id: ROW_ID,
				organizationId: ORG_ID,
				tokenCiphertext: parts.join(":"),
			}),
		);
	});

	test("the parent's broken row reproduces the exact runtime failure", () => {
		// token + token_masked set, no ciphertext: this is the live DB state the
		// repair exists for. read.ts:35 is the forcing code.
		assert.throws(
			() =>
				runtime.read.readProviderKey({
					id: ROW_ID,
					organizationId: ORG_ID,
					tokenCiphertext: null,
					tokenMasked: FAKE_KEY,
				}),
			(error) => {
				assert.equal(error.message, "Provider key ciphertext is missing");
				return true;
			},
		);
	});

	test("an unknown ciphertext version is rejected by the runtime", () => {
		assert.throws(() =>
			runtime.read.readProviderKey({
				id: ROW_ID,
				organizationId: ORG_ID,
				tokenCiphertext: "llmgw:v3:aaa:bbb:ccc",
			}),
		);
	});

	test("legacy llmgw:v1 rows still verify (rotation safety)", () => {
		// Mirrors crypto.spec.ts's reimplementation of the retired v1 write path.
		const dataKey = Buffer.from(
			hkdfSync(
				"sha256",
				Buffer.from(FAKE_SECRET_OLD, "utf8"),
				Buffer.alloc(0),
				Buffer.from("provider-key-token:v1", "utf8"),
				32,
			),
		);
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
		cipher.setAAD(Buffer.from(`provider_key|${ROW_ID}|${ORG_ID}`, "utf8"));
		const ct = Buffer.concat([cipher.update(FAKE_KEY, "utf8"), cipher.final()]);
		const tag = cipher.getAuthTag();
		const b64 = (buf) =>
			buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
		const v1 = ["llmgw:v1", b64(iv), b64(ct), b64(tag)].join(":");

		process.env[API_KEY_HASH_SECRET_ENV] = `${FAKE_SECRET_NEW},${FAKE_SECRET_OLD}`;
		assert.equal(runtime.crypto.decryptProviderKey(v1, ROW_ID, ORG_ID), FAKE_KEY);
		assert.equal(
			decryptProviderKey(v1, ROW_ID, ORG_ID, [FAKE_SECRET_NEW, FAKE_SECRET_OLD]),
			FAKE_KEY,
		);
	});

	test("rotation: only the current (first) keyring secret is used to encrypt", () => {
		const secrets = [FAKE_SECRET_NEW, FAKE_SECRET_OLD];
		const { tokenCiphertext } = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets,
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		assert.equal(
			tokenCiphertext.split(":")[2],
			runtime.apiKeyHash.getSecretKeyId(FAKE_SECRET_NEW),
		);

		process.env[API_KEY_HASH_SECRET_ENV] = secrets.join(",");
		assert.equal(
			runtime.read.readProviderKey({
				id: ROW_ID,
				organizationId: ORG_ID,
				tokenCiphertext,
			}),
			FAKE_KEY,
		);
	});

	test("keyring parsing and env-file extraction match the runtime's split", () => {
		assert.deepEqual(parseKeyring(" a , ,b "), ["a", "b"]);
		assert.deepEqual(parseKeyring(""), []);
		assert.equal(
			extractSecretValue(`${API_KEY_HASH_SECRET_ENV}=bare-secret-value`),
			"bare-secret-value",
		);
		assert.equal(extractSecretValue("bare-secret-value"), "bare-secret-value");
		assert.equal(
			extractSecretValue(`NODE_ENV=production\n${API_KEY_HASH_SECRET_ENV}="q1,q2"\nPORT=4001`),
			"q1,q2",
		);
	});
});

describe("repair SQL", () => {
	test("token must be NULL when the ciphertext is set (xor constraint)", () => {
		const credential = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		const sql = buildRepairSql({
			rowId: ROW_ID,
			organizationId: ORG_ID,
			...credential,
		});
		assert.match(sql, /SET token\s+= NULL/);
		assert.match(sql, /token_ciphertext = 'llmgw:v2:/);
		assert.match(sql, /token_masked     = '/);
		assert.match(sql, /token_hash       = '[0-9a-f]{64}'/);
		assert.ok(sql.includes(`WHERE id = '${ROW_ID}'`));
		assert.ok(sql.includes(`AND organization_id = '${ORG_ID}'`));
		assert.ok(sql.includes("BEGIN;") && sql.includes("COMMIT;"));
		assert.equal(sql.includes(FAKE_KEY), false);
		assert.equal(sql.includes(FAKE_SECRET_NEW), false);
	});

	test("discovery SQL needs no secret and names the provider row", () => {
		const sql = buildDiscoverySql();
		assert.match(sql, /FROM provider_key k/);
		assert.ok(sql.includes("'llmgateway-devpass'"));
		assert.match(sql, /custom_model/);
	});
});

describe("CLI", () => {
	function runTool(args, { input, env } = {}) {
		return execFileSync(process.execPath, [TOOL, ...args], {
			input,
			env: {
				...process.env,
				[API_KEY_HASH_SECRET_ENV]: env?.[API_KEY_HASH_SECRET_ENV] ?? FAKE_SECRET_NEW,
				...(env ?? {}),
			},
			encoding: "utf8",
		});
	}

	function workDir() {
		return mkdtempSync(join(tmpdir(), "llmgw-cli-"));
	}

	test("encode writes mode-600 SQL and prints no secret or ciphertext", () => {
		const dir = workDir();
		const sqlOut = join(dir, "repair.sql");
		try {
			const stdout = runTool(
				[
					"--row-id",
					ROW_ID,
					"--org-id",
					ORG_ID,
					"--key-stdin",
					"--sql-out",
					sqlOut,
				],
				{ input: `${FAKE_KEY}\n` },
			);

			const summary = JSON.parse(stdout);
			assert.equal(summary.mode, "encode");
			assert.equal(summary.rowId, ROW_ID);
			assert.equal(summary.organizationId, ORG_ID);
			assert.equal(summary.ciphertextPrefix, "llmgw:v2");
			assert.equal(summary.keyringKeyId, runtime.apiKeyHash.getSecretKeyId(FAKE_SECRET_NEW));
			assert.equal(summary.secretsPrinted, false);
			assert.equal(typeof summary.tokenMasked, "string");

			const sql = readFileSync(sqlOut, "utf8");
			assert.equal(statSync(sqlOut).mode & 0o777, 0o600);

			// Nothing sensitive on stdout.
			assert.equal(stdout.includes(FAKE_KEY), false);
			assert.equal(stdout.includes(FAKE_SECRET_NEW), false);
			const ciphertext = /token_ciphertext = '([^']+)'/.exec(sql)[1];
			assert.equal(stdout.includes(ciphertext), false);

			// End-to-end: the ciphertext the CLI wrote to disk is accepted by the
			// runtime's own readProviderKey.
			assert.equal(
				runtime.read.readProviderKey({
					id: ROW_ID,
					organizationId: ORG_ID,
					tokenCiphertext: ciphertext,
				}),
				FAKE_KEY,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("verify confirms the ciphertext decrypts to the expected key", () => {
		const dir = workDir();
		const sqlOut = join(dir, "repair.sql");
		const keyFile = join(dir, "expected.key");
		try {
			runTool(
				["--row-id", ROW_ID, "--org-id", ORG_ID, "--key-stdin", "--sql-out", sqlOut],
				{ input: FAKE_KEY },
			);
			const ciphertext = /token_ciphertext = '([^']+)'/.exec(
				readFileSync(sqlOut, "utf8"),
			)[1];

			writeFileSync(keyFile, `${FAKE_KEY}\n`, { mode: 0o600 });
			chmodSync(keyFile, 0o600);

			const ok = JSON.parse(
				runTool(["--verify", ciphertext, "--row-id", ROW_ID, "--org-id", ORG_ID, "--expect-key-file", keyFile]),
			);
			assert.equal(ok.decrypts, true);
			assert.equal(ok.matchesExpectedKey, true);
			assert.equal(ok.plaintextPrinted, false);

			writeFileSync(keyFile, "a-different-fake-key", { mode: 0o600 });
			let mismatch;
			try {
				runTool(["--verify", ciphertext, "--row-id", ROW_ID, "--org-id", ORG_ID, "--expect-key-file", keyFile]);
			} catch (error) {
				mismatch = JSON.parse(error.stdout);
			}
			assert.equal(mismatch.matchesExpectedKey, false);

			// Wrong row scope fails closed.
			assert.throws(() =>
				runTool(["--verify", ciphertext, "--row-id", "other-row", "--org-id", ORG_ID]),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("--verify never prints the plaintext", () => {
		const { tokenCiphertext } = buildProviderKeyCredential({
			token: FAKE_KEY,
			secrets: [FAKE_SECRET_NEW],
			rowId: ROW_ID,
			organizationId: ORG_ID,
		});
		const stdout = runTool([
			"--verify",
			tokenCiphertext,
			"--row-id",
			ROW_ID,
			"--org-id",
			ORG_ID,
		]);
		assert.equal(stdout.includes(FAKE_KEY), false);
		assert.equal(stdout.includes(FAKE_SECRET_NEW), false);
		assert.equal(JSON.parse(stdout).decrypts, true);
	});

	test("encode without a keyring secret fails closed with no SQL file", () => {
		const dir = workDir();
		const sqlOut = join(dir, "repair.sql");
		try {
			assert.throws(() => {
				execFileSync(
					process.execPath,
					[TOOL, "--row-id", ROW_ID, "--org-id", ORG_ID, "--key-stdin", "--sql-out", sqlOut],
					{
						input: FAKE_KEY,
						env: { ...process.env, [API_KEY_HASH_SECRET_ENV]: "" },
						encoding: "utf8",
					},
				);
			}, /GATEWAY_API_KEY_HASH_SECRET is required/);
			assert.equal(statSync(sqlOut, { throwIfNoEntry: false }), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("encode without row id prints the discovery SQL and refuses", () => {
		assert.throws(
			() =>
				runTool(["--key-stdin"], { input: FAKE_KEY }),
			(error) => {
				assert.equal(error.status, 2);
				assert.match(error.stderr, /--row-id and --org-id are required/);
				assert.match(error.stderr, /FROM provider_key k/);
				return true;
			},
		);
	});

	test("--discovery prints id lookup SQL without touching a secret", () => {
		const stdout = runTool(["--discovery"], { env: { [API_KEY_HASH_SECRET_ENV]: "" } });
		assert.match(stdout, /organization_id\s+AS "org-id"/);
		assert.ok(stdout.includes("'llmgateway-devpass'"));
	});

	test("run() writes the SQL and returns a secret-free summary", () => {
		const dir = workDir();
		try {
			const secretFile = join(dir, "runtime.env");
			const keyFile = join(dir, "provider.key");
			const sqlOut = join(dir, "repair.sql");
			writeFileSync(
				secretFile,
				`NODE_ENV=production\n${API_KEY_HASH_SECRET_ENV}=${FAKE_SECRET_NEW}\n`,
				{ mode: 0o600 },
			);
			writeFileSync(keyFile, `${FAKE_KEY}\n`, { mode: 0o600 });

			const { stdout, exitCode } = run([
				"--row-id",
				ROW_ID,
				"--org-id",
				ORG_ID,
				"--key-file",
				keyFile,
				"--secret-file",
				secretFile,
				"--sql-out",
				sqlOut,
			]);

			assert.equal(exitCode, 0);
			assert.equal(stdout.includes(FAKE_KEY), false);
			assert.equal(stdout.includes(FAKE_SECRET_NEW), false);
			assert.equal(JSON.parse(stdout).sqlOut, sqlOut);
			assert.equal(statSync(sqlOut).mode & 0o777, 0o600);
			const ciphertext = /token_ciphertext = '([^']+)'/.exec(
				readFileSync(sqlOut, "utf8"),
			)[1];
			assert.equal(
				runtime.read.readProviderKey({
					id: ROW_ID,
					organizationId: ORG_ID,
					tokenCiphertext: ciphertext,
				}),
				FAKE_KEY,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("--help documents every mode", () => {
		const stdout = runTool(["--help"]);
		assert.match(stdout, /--verify/);
		assert.match(stdout, /--discovery/);
		assert.match(stdout, /--sql-out/);
		assert.equal(stdout.includes(FAKE_KEY), false);
	});
});
