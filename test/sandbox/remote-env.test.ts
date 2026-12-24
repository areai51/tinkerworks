import assert from "node:assert/strict";
import { readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow, type Result } from "@earendil-works/pi-durable/env";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { RemoteShellEnv } from "../../src/sandbox/remote-env.ts";
import { shellTransport, withShellEnv } from "./shell-transport.ts";

const code = (result: Result<unknown, { code: string }>) => (result.ok ? "ok" : result.error.code);

async function run(env: ExecutionEnv, command: string | string[], options: Parameters<ExecutionEnv["exec"]>[1] = {}) {
	let output = "";
	const result = await env.exec(command, { onOutput: (text) => (output += text), ...options }, context);
	return { result, output };
}

const NAMES = [
	"with space.txt",
	"it's \"quoted\".txt",
	"new\nline.txt",
	"-rf",
	"--help",
	"ünïcødé 名前 🎉.txt",
	"$(touch pwned);`touch pwned`*?[a].txt",
	"back\\slash",
	"trailing newline\n",
	" leading and trailing ",
];

test("every file operation takes hostile names literally", () =>
	withShellEnv(async (env) => {
		const dir = "-d 'q' $x\ny";
		for (const name of NAMES) {
			const path = `${dir}/${name}`;
			getOrThrow(await env.writeFile(path, "one\n", context));
			getOrThrow(await env.appendFile(path, "two\n", context));
			assert.equal(getOrThrow(await env.readTextFile(path, context)), "one\ntwo\n", name);
			assert.deepEqual(getOrThrow(await env.readTextLines(path, undefined, context)), ["one", "two"]);
			assert.partialDeepStrictEqual(getOrThrow(await env.fileInfo(path, context)), { name, kind: "file", size: 8 });
			getOrThrow(await env.truncateFile(path, 3, context));
			getOrThrow(await env.flushFile(path, context));
			assert.equal(getOrThrow(await env.canonicalPath(path, context)), join(env.cwd, dir, name));
		}
		getOrThrow(await env.flushDir(dir, context));
		const listed = getOrThrow(await env.listDir(dir, context)).map((entry) => entry.name);
		assert.deepEqual(listed.sort(), [...NAMES].sort());
		for (const name of NAMES) {
			getOrThrow(await env.renameFile(`${dir}/${name}`, `${dir}/${name}~`, context));
			getOrThrow(await env.remove(`${dir}/${name}~`, undefined, context));
		}
		assert.deepEqual(getOrThrow(await env.listDir(dir, context)), []);
		assert.equal(getOrThrow(await env.exists("pwned", context)), false);
		// A relative name with a leading dash is a file, not an option.
		getOrThrow(await env.createDir("-p", undefined, context));
		getOrThrow(await env.remove("-p", { recursive: true }, context));
	}));

test("failures carry the right codes", () =>
	withShellEnv(async (env) => {
		getOrThrow(await env.writeFile("file", "x", context));
		getOrThrow(await env.createDir("dir", undefined, context));
		assert.equal(code(await env.readTextFile("missing", context)), "not_found");
		assert.equal(code(await env.readTextFile("dir", context)), "is_directory");
		assert.equal(code(await env.fileInfo("missing", context)), "not_found");
		assert.equal(code(await env.fileInfo("file/below", context)), "not_directory");
		assert.equal(code(await env.listDir("file", context)), "not_directory");
		assert.equal(code(await env.flushDir("file", context)), "not_directory");
		assert.equal(code(await env.truncateFile("missing", 0, context)), "not_found");
		assert.equal(code(await env.truncateFile("file", -1, context)), "invalid");
		assert.equal(code(await env.canonicalPath("missing", context)), "not_found");
		assert.equal(code(await env.remove("missing", undefined, context)), "not_found");
		assert.equal(code(await env.remove("missing", { force: true }, context)), "ok");
		assert.equal(code(await env.remove("dir", undefined, context)), "is_directory");
		assert.equal(code(await env.renameFile("missing", "x", context)), "not_found");
		assert.equal(code(await env.renameFile("file", "dir", context)), "is_directory");
		assert.equal(code(await env.writeFile("a\0b", "x", context)), "invalid");
		assert.equal(code(await env.fileInfo("a\0b", context)), "invalid");
		assert.equal(code(await env.watch()), "not_supported");
		const controller = new AbortController();
		controller.abort();
		assert.equal(code(await env.fileInfo("file", withAbortSignal(controller.signal, context))), "aborted");
	}));

test("links are reported as links, renamed over, and removed without their targets", () =>
	withShellEnv(async (env) => {
		getOrThrow(await env.writeFile("dir/inner", "x", context));
		await symlink("dir", join(env.cwd, "link"));
		assert.equal(getOrThrow(await env.fileInfo("link", context)).kind, "symlink");
		assert.equal(getOrThrow(await env.canonicalPath("link", context)), join(env.cwd, "dir"));
		assert.deepEqual(getOrThrow(await env.listDir("link", context)).map((entry) => entry.name), ["inner"]);
		getOrThrow(await env.writeFile("new", "y", context));
		getOrThrow(await env.renameFile("new", "link", context));
		assert.equal(getOrThrow(await env.fileInfo("link", context)).kind, "file");
		assert.equal(getOrThrow(await env.readTextFile("dir/inner", context)), "x");
		await symlink("dir", join(env.cwd, "link2"));
		getOrThrow(await env.remove("link2", { recursive: true }, context));
		assert.equal(getOrThrow(await env.exists("dir/inner", context)), true);
	}));

test("temporary files are fresh and empty", () =>
	withShellEnv(async (env) => {
		const file = getOrThrow(await env.createTempFile({ prefix: "a b'", suffix: ".log" }, context));
		assert.match(file, /\/tmp-[^/]+\/a b'[0-9a-f-]+\.log$/);
		assert.equal(await readFile(file, "utf8"), "");
		const dir = getOrThrow(await env.createTempDir("pre fix-", context));
		assert.equal(getOrThrow(await env.fileInfo(dir, context)).kind, "directory");
		getOrThrow(await env.remove(dir, { recursive: true }, context));
		getOrThrow(await env.remove(join(file, ".."), { recursive: true }, context));
	}));

test("commands see the variables, and `~` is the given home", () =>
	withShellEnv(
		async (env) => {
			assert.equal((await run(env, 'printf "%s %s" "$A" "$B"', { env: { B: "it's" } })).output, "a it's");
			const bare = await run(env, 'printf "%s|%s" "$A" "${TMPDIR-unset}"', { inheritEnv: false });
			assert.equal(bare.output, "a|unset");
			assert.equal(getOrThrow(await env.absolutePath("~/x", context)), "/data/home/x");
			assert.equal(code((await run(env, "true", { env: { "BAD NAME": "x" } })).result), "spawn_error");
			assert.equal(getOrThrow((await run(env, ["sh", "-c", "exit 127"])).result).exitCode, 127);
			const thrown = await env.exec(
				"echo x; sleep 5",
				{
					onOutput: () => {
						throw new Error("boom");
					},
				},
				context,
			);
			assert.equal(code(thrown), "callback_error");
		},
		{ variables: { A: "a" }, home: "/data/home" },
	));

test("long output is spilled to a file, also when the command times out", () =>
	withShellEnv(async (env) => {
		const spill = { afterBytes: 100, afterLines: 3 };
		const small = await run(env, "echo a", { spill });
		assert.equal(getOrThrow(small.result).spillPath, undefined);
		const big = await run(env, "seq 1 10", { spill });
		const path = getOrThrow(big.result).spillPath as string;
		assert.equal(await readFile(path, "utf8"), big.output);
		const late = await run(env, "seq 1 10; sleep 5", { spill, timeout: 0.3 });
		assert.ok(!late.result.ok && late.result.error.code === "timeout" && late.result.error.spillPath);
		for (const file of [path, late.result.error.spillPath]) {
			getOrThrow(await env.remove(join(file, ".."), { recursive: true }, context));
		}
	}));

test("a command past the sandbox's limit says so, and cleanup stops commands", async () => {
	const env = new RemoteShellEnv(shellTransport, { cwd: "/", maxTimeoutSeconds: 0.2 });
	for (const timeout of [undefined, 900]) {
		const result = await env.exec("sleep 5", timeout === undefined ? undefined : { timeout }, context);
		assert.ok(!result.ok);
		assert.match(result.error.message, /timed out after 0\.2 seconds/);
	}
	const running = new RemoteShellEnv(shellTransport, { cwd: "/" });
	const pending = running.exec("sleep 5", undefined, context);
	await running.cleanup(context);
	assert.equal(code(await pending), "aborted");
});

test("the harness's write, edit, read and bash tools work on it", () =>
	withShellEnv(async (env) => {
		let output = "";
		const api = {
			env,
			output: (text: string) => (output += text),
			retainedOutput: () => ({ text: output, truncated: false }),
			diagnostic: () => {},
			agent: async () => ({}),
			models: {},
		} as never;
		await createWriteTool().execute({ path: "sub/a.txt", content: "hello\nworld\n" }, api, context);
		await createEditTool().execute({ path: "sub/a.txt", edits: [{ oldText: "world", newText: "there" }] }, api, context);
		const read = await createReadTool().execute({ path: "sub/a.txt" }, api, context);
		assert.equal(read.structuredOutput, "hello\nthere\n");
		const bash = await createBashTool().execute({ command: "cat sub/a.txt; exit 2" }, api, context);
		assert.equal(bash.isError, true);
		assert.equal(output, "hello\nthere\n");
	}));
