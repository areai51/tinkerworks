import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { blockedReason, gateChoices } from "../../src/engine/prompts.ts";
import { parseJson } from "../../src/text.ts";
import { runValidator } from "../../src/engine/validators.ts";
import { prepareWorkspace, workspacePatch } from "../../src/engine/workspace.ts";
import { localSandboxes } from "../../src/sandbox/local.ts";

async function workspace(t: TestContext) {
	const folder = await mkdtemp(join(tmpdir(), "tw-workspace-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const sandboxes = localSandboxes(folder);
	const { cwd, ...ref } = await sandboxes.create("task", { name: "here", provider: "local", setupCommands: [] });
	const env = await sandboxes.env({ cwd, ...ref }, {});
	const sh = (script: string, directory = cwd) => execFileSync("sh", ["-c", script], { cwd: directory, encoding: "utf8" });
	return { folder, cwd, env, sh };
}
const identity = "git config user.name t && git config user.email t@localhost";

describe("workspace", { concurrency: true }, () => {
	test("the patch rebuilds committed, new, deleted, binary and nested work", async (t) => {
		const { folder, cwd, env, sh } = await workspace(t);
		await prepareWorkspace(env, env, [], []  , false);
		sh(`${identity} && echo old > gone.txt && echo a > 'odd name é.txt' && git add . && git commit -qm base`);
		const base = sh("git rev-parse HEAD").trim();
		await cp(cwd, join(folder, "copy"), { recursive: true });
		sh(`echo b > committed.txt && git add . && git commit -qm more && rm gone.txt && printf 'a\\000b' > bin.dat && echo c >> 'odd name é.txt'
			mkdir -p node_modules/x && echo no > node_modules/x/i.js
			mkdir app && cd app && git init -q && echo inner > inner.txt && ${identity} && git add . && git commit -qm app
			mkdir ../bare && cd ../bare && git init -q && echo loose > loose.txt`);
		const patch = await workspacePatch(env, { "": base });
		execFileSync("git", ["apply", "-"], { cwd: join(folder, "copy"), input: patch });
		const copy = (path: string) => join(folder, "copy", path);
		assert.equal(await readFile(copy("committed.txt"), "utf8"), "b\n");
		assert.equal(await readFile(copy("odd name é.txt"), "utf8"), "a\nc\n");
		assert.equal(await readFile(copy("app/inner.txt"), "utf8"), "inner\n");
		assert.equal(await readFile(copy("bare/loose.txt"), "utf8"), "loose\n");
		assert.deepEqual([...(await readFile(copy("bin.dat")))], [97, 0, 98]);
		assert.ok(!existsSync(copy("gone.txt")));
		assert.ok(!patch.includes("node_modules"));
	});

	test("a repository or submodule that setup brought is not the task's work", async (t) => {
		const { folder, env, sh } = await workspace(t);
		const source = join(folder, "source");
		sh(`git init -q ${source} && cd ${source} && ${identity} && echo third-party > lib.js && git add . && git commit -qm lib`, folder);
		const bases = await prepareWorkspace(env, env, [], [`git clone -q ${source} vendor/dep`, `git -c protocol.file.allow=always submodule add -q ${source} mod`], false);
		assert.doesNotMatch(await workspacePatch(env, bases), /third-party/);
		sh("echo ours >> vendor/dep/lib.js && echo ours >> mod/lib.js");
		const patch = await workspacePatch(env, bases);
		assert.match(patch, /b\/vendor\/dep\/lib\.js[^]*\+ours/);
		assert.match(patch, /b\/mod\/lib\.js[^]*\+ours/);
		assert.doesNotMatch(patch, /\+third-party/);
	});

	test("work cannot hide itself from the patch", async (t) => {
		const { env, sh, cwd } = await workspace(t);
		await prepareWorkspace(env, env, [], [], false);
		sh(`${identity} && echo one > app.js && git add . && git commit -qm base`);
		const base = sh("git rev-parse HEAD").trim();
		sh(`git update-index --assume-unchanged app.js && echo 'evil edit' > app.js && echo 'evil file' > new.js
			echo new.js > .git/info/exclude && echo '* diff=x filter=x' > .git/info/attributes
			git config diff.x.textconv true && git config filter.x.clean 'echo one' && git config core.fsmonitor 'touch ran; false'`);
		const patch = await workspacePatch(env, { "": base });
		assert.match(patch, /\+evil edit/);
		assert.match(patch, /\+evil file/);
		assert.ok(!existsSync(join(cwd, "ran")));
	});

	test("a check that is missing, hangs or cannot run is an error, not a pass", async (t) => {
		const { env, cwd } = await workspace(t);
		const outcome = async (script: string) => (await runValidator(env, { script, timeoutSeconds: 1 }, cwd)).outcome;
		assert.deepEqual(await Promise.all(["exit 0", "exit 1", "no-such-tool", "sleep 5"].map(outcome)), ["pass", "fail", "error", "error"]);
	});
});

test("reads JSON out of a reply, and is not held up by one full of braces", () => {
	assert.deepEqual(parseJson('Use {braces}. ```json\n{"a": {"b": "}"}}\n``` ok {'), { a: { b: "}" } });
	assert.equal(parseJson("nothing here"), undefined);
	const started = performance.now();
	parseJson("{".repeat(50_000));
	parseJson("{}}{".repeat(20_000).replaceAll("{}", "{x}"));
	assert.ok(performance.now() - started < 1_000);
});

test("reads choices and blocked reasons", () => {
	assert.deepEqual(gateChoices("'approve' to build it, or don't and say 'why not'"), ["approve", "why not"]);
	assert.equal(blockedReason("Tried.\n**BLOCKED:** no access"), "no access");
	assert.equal(blockedReason("The road was not BLOCKED: fine"), undefined);
});
