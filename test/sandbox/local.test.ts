import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { sandboxProviders } from "../../src/sandbox/index.ts";

const runner = { name: "r", provider: "local" as const, setupCommands: [] };

test("local commands cannot see the server's variables, and destroy stays inside the workspaces", async () => {
	const data = await mkdtemp(join(tmpdir(), "tw-local-"));
	const before = process.env.ANTHROPIC_API_KEY;
	process.env.ANTHROPIC_API_KEY = "sk-secret";
	try {
		const { local } = sandboxProviders(data);
		const ref = await local.create("task", runner);
		const env = await local.env(ref, { GIVEN: "yes" });
		let output = "";
		const script = 'printf "%s %s\\n" "${ANTHROPIC_API_KEY-unset}" "$GIVEN"; env';
		// The bash tool asks to inherit the environment; that must not mean the server's.
		getOrThrow(await env.exec(script, { inheritEnv: true, onOutput: (text) => (output += text) }, context));
		assert.match(output, /^unset yes\n/);
		assert.ok(!output.includes("sk-secret"));

		for (const cwd of [data, join(data, "workspaces"), join(ref.cwd, "..", ".."), "/tmp"]) {
			await assert.rejects(local.destroy({ ...ref, cwd }), /Refusing to delete/);
		}
		await local.destroy(ref);
		await local.destroy(ref);
		await assert.rejects(stat(ref.cwd));
		await stat(join(data, "workspaces"));
	} finally {
		if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = before;
		await rm(data, { recursive: true, force: true });
	}
});

test("providers that are not built yet say so", async () => {
	const { boat, cloudflare } = sandboxProviders("/nowhere");
	for (const [name, provider] of Object.entries({ boat, cloudflare })) {
		const why = provider.unavailable() as string;
		assert.match(why, /phase 2/);
		await assert.rejects(provider.create("k", runner), { message: why });
		assert.throws(() => provider.env({ provider: "boat", id: name, cwd: "/" }, {}), { message: why });
	}
});
