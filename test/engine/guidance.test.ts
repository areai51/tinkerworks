import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { prepareWorkspace, repositoryGuidance } from "../../src/engine/workspace.ts";
import { localSandboxes } from "../../src/sandbox/local.ts";

async function workspace(t: TestContext) {
	const folder = await mkdtemp(join(tmpdir(), "tw-guidance-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const sandboxes = localSandboxes(folder);
	const { cwd, ...ref } = await sandboxes.create("task", { name: "here", provider: "local", setupCommands: [] });
	const env = await sandboxes.env({ cwd, ...ref }, {});
	const sh = (script: string, directory = cwd) => execFileSync("sh", ["-c", script], { cwd: directory, encoding: "utf8" });
	return { env, sh };
}

const identity = "git config user.name t && git config user.email t@localhost";

describe("repository guidance", { concurrency: true }, () => {
	test("reads AGENTS.md from the starting commit, never the working tree, and bounds the size", async (t) => {
		const { env, sh } = await workspace(t);
		await prepareWorkspace(env, env, [], [], false);
		sh(`${identity} && printf 'Original rule\\n' > AGENTS.md && git add AGENTS.md && git commit -qm base`);
		const base = sh("git rev-parse HEAD").trim();
		sh("printf 'Changed by a worker\\n' > AGENTS.md");
		const guidance = await repositoryGuidance(env, { "": base });
		assert.match(guidance, /Original rule/);
		assert.doesNotMatch(guidance, /Changed by a worker/);
		assert.match(guidance, /Repository guidance/);
		assert.match(guidance, /own instructions.*win/i);

		sh(`git reset --hard -q ${base} && head -c 40000 /dev/zero | tr '\\0' 'x' > AGENTS.md && git add AGENTS.md && git commit -qm huge`);
		const huge = sh("git rev-parse HEAD").trim();
		const capped = await repositoryGuidance(env, { "": huge });
		const body = capped.split("### ./AGENTS.md\n")[1]!.split("\n--- End repository guidance ---")[0]!;
		assert.equal(body.length, 32768);
	});

	test("a linked AGENTS.md is not followed and a missing file adds nothing", async (t) => {
		const { env, sh } = await workspace(t);
		await prepareWorkspace(env, env, [], [], false);
		sh(`${identity} && printf 'no\n' > AGENTS.md && git add AGENTS.md && git commit -qm base`);
		const present = sh("git rev-parse HEAD").trim();
		sh("git rm -q AGENTS.md && git commit -qm gone");
		const gone = sh("git rev-parse HEAD").trim();
		assert.match(await repositoryGuidance(env, { "": present }), /no/);
		assert.equal(await repositoryGuidance(env, { "": gone }), "");

		sh("printf 'TOP SECRET\\n' > private.txt && ln -s private.txt AGENTS.md && git add . && git commit -qm link");
		const linked = sh("git rev-parse HEAD").trim();
		const guidance = await repositoryGuidance(env, { "": linked });
		assert.equal(guidance, "");
	});
});
