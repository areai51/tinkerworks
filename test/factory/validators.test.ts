import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadFactory } from "../../src/factory/load.ts";
import { tempDir, writeTree } from "./helpers.ts";

const { factory } = await loadFactory(fileURLToPath(new URL("../../factory", import.meta.url)));
assert.ok(factory);

async function run(script: string, workspace: Record<string, string>): Promise<{ code: number; output: string }> {
	const dir = await tempDir();
	const scriptDir = await tempDir();
	await writeTree(dir, workspace);
	await writeTree(scriptDir, { "check.sh": script });
	return new Promise((resolve) => {
		execFile("sh", [join(scriptDir, "check.sh")], { cwd: dir, timeout: 10_000 }, (error, stdout, stderr) =>
			resolve({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
		);
	});
}

describe("example validators", { concurrency: true }, () => {
	for (const validator of Object.values(factory.validators)) {
		it(`${validator.slug} passes its good fixtures`, async () => {
			assert.deepEqual(await run(validator.script, validator.fixtures.good), { code: 0, output: "" });
		});
		it(`${validator.slug} fails its bad fixtures`, async () => {
			assert.equal((await run(validator.script, validator.fixtures.bad)).code, 1);
		});
	}

	const secrets = factory.validators["no-committed-secrets"]!.script;
	it("finds provider keys and private keys without printing them", async () => {
		// Assembled here so that no file in this repository holds a key-shaped string.
		const aws = "AKIA" + "Q".repeat(16);
		const pem = "-----BEGIN " + "PRIVATE KEY-----";
		const { code, output } = await run(secrets, { ".env": `KEY=${aws}\n`, "a/key.pem": `${pem}\n` });
		assert.equal(code, 1);
		assert.match(output, /\.env:1/);
		assert.match(output, /key\.pem:1/);
		assert.ok(!output.includes(aws));
	});

	it("cannot be passed by a file name, a comment, a NUL byte or a build folder", async () => {
		const key = "AKIA" + "Q".repeat(16);
		const spots = { "check.sh": key, "a.js": `const password = "correct-horse-battery" // example`, "b.bin": `\0${key}`, "dist/app.js": key };
		for (const [path, content] of Object.entries(spots)) assert.equal((await run(secrets, { [path]: `${content}\n` })).code, 1, path);
		assert.equal((await run(secrets, { "a.js": 'const password = "example-password"\n' })).code, 0);
	});

	const placeholders = factory.validators["no-placeholder-code"]!.script;
	it("catches common stand-ins and ignores dependencies and ordinary prose", async () => {
		for (const line of ["# ... existing code ...", "// TODO: implement retry", "raise NotImplementedError('not implemented')", "todo!(\"not yet implemented\")", "/* your code here */"])
			assert.equal((await run(placeholders, { "a.py": `${line}\n` })).code, 1, line);
		const clean = { "a.ts": "// TODO: faster lookup later\n// Keeps the existing code path.\n", "node_modules/x/i.js": "// your code here\n", "README.md": "your code here\n" };
		assert.equal((await run(placeholders, clean)).code, 0);
	});
});
