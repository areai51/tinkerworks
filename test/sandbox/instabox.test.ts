import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import type { Runner } from "../../src/contracts.ts";
import { instaboxSandboxes } from "../../src/sandbox/instabox.ts";
import type { SandboxRef } from "../../src/sandbox/types.ts";
import { API_KEY, event, exit, fakeInstabox } from "./fake-instabox.ts";

const runner: Runner = { name: "r", provider: "instabox", setupCommands: [] };

type Fake = Awaited<ReturnType<typeof fakeInstabox>>;

async function withFake(
	use: (fake: Fake, provider: ReturnType<typeof instaboxSandboxes>, sleeps: number[]) => Promise<void>,
): Promise<void> {
	const fake = await fakeInstabox();
	const sleeps: number[] = [];
	const provider = instaboxSandboxes({
		apiKey: API_KEY,
		baseUrl: fake.url,
		sleep: async (ms) => void sleeps.push(ms),
	});
	try {
		await use(fake, provider, sleeps);
	} finally {
		fake.close();
	}
}

/** A sandbox, its environment, and the requests made after it was created. */
async function withMachine(
	use: (env: ExecutionEnv, fake: Fake, ref: SandboxRef, sleeps: number[]) => Promise<void>,
): Promise<void> {
	await withFake(async (fake, provider, sleeps) => {
		const ref = await provider.create("task", runner);
		const env = await provider.env(ref, { GREETING: "hi", LEAK: `x${API_KEY}` });
		fake.state.requests.length = 0;
		sleeps.length = 0;
		await use(env, fake, ref, sleeps);
	});
}

const execs = (fake: Fake) => fake.calls(/POST \/v1\/machines\/[^/]+\/exec$/);
const bodyOf = (request: { body: Buffer }) => JSON.parse(request.body.toString());

async function run(env: ExecutionEnv, command = "true", timeout?: number) {
	let stdout = "";
	let stderr = "";
	const result = await env.exec(
		command,
		{
			...(timeout === undefined ? {} : { timeout }),
			onOutput: (text, _context, info) => {
				if (info.stream === "stdout") stdout += text;
				else stderr += text;
			},
		},
		context,
	);
	return { result, stdout, stderr };
}

const message = (result: Awaited<ReturnType<typeof run>>["result"]) => (result.ok ? "ok" : result.error.message);

test("without a key the provider says what is missing and calls nothing", async () => {
	const provider = instaboxSandboxes({ apiKey: "", fetch: () => assert.fail("no request expected") });
	assert.equal(provider.unavailable(), "Set INSTABOX_API_KEY");
	await assert.rejects(provider.create("k", runner), /Set INSTABOX_API_KEY/);
	await assert.rejects(provider.destroy({ provider: "instabox", id: "m_1", cwd: "/" }), /Set INSTABOX_API_KEY/);
});

test("create sizes a machine, waits for its operation and makes the workspace", () =>
	withFake(async (fake, provider) => {
		const ref = await provider.create("task-1", { ...runner, image: "instabox:herdr", vcpus: 2, memoryGb: 4 });
		assert.deepEqual(ref, { provider: "instabox", id: ref.id, cwd: "/data/home/workspace" });
		const [post] = fake.calls(/^POST \/v1\/machines$/);
		assert.ok(post?.headers["idempotency-key"]);
		assert.partialDeepStrictEqual(bodyOf(post), { templateId: "herdr", vcpus: 2, memMiB: 4096 });
		assert.ok(fake.calls(/GET \/v1\/operations/).length >= 2);
		assert.equal(bodyOf(execs(fake)[0] as never).cmd, "mkdir -p '/data/home/workspace'");
	}));

test("create with the same key finds the same machine, even when the list lags", () =>
	withFake(async (fake, provider) => {
		const first = await provider.create("task-1", runner);
		assert.equal((await provider.create("task-1", runner)).id, first.id);
		assert.equal(fake.calls(/^POST \/v1\/machines$/).length, 1);
		fake.state.hideFromList = true;
		assert.equal((await provider.create("task-1", runner)).id, first.id);
		assert.equal(fake.state.machines.size, 1);
		assert.notEqual((await provider.create("task-2", runner)).id, first.id);
	}));

test("a key whose machine was deleted, or whose create failed, gets a new one", () =>
	withFake(async (fake, provider) => {
		const first = await provider.create("task", runner);
		await provider.destroy(first);
		const second = await provider.create("task", runner);
		assert.notEqual(second.id, first.id);
		await provider.destroy(second);

		fake.state.createFailures.push("no_capacity");
		await provider.create("other", runner);
		assert.equal(fake.state.machines.size, 1);

		fake.state.createFailures.push("no_capacity", "no_capacity", "no_capacity");
		await assert.rejects(provider.create("third", runner), /create failed: no_capacity/);
		assert.equal(fake.state.machines.size, 1);
	}));

test("create refuses docker images and passes on refusals", () =>
	withFake(async (fake, provider) => {
		await assert.rejects(provider.create("k", { ...runner, image: "node:22" }), /instabox:<templateId>/);
		assert.equal(fake.state.requests.length, 0);
		fake.state.faults.push({
			match: /^POST \/v1\/machines$/,
			status: 429,
			error: { code: "quota_exceeded", message: "1 sandbox on the free plan", retryable: false },
		});
		await assert.rejects(provider.create("k", runner), /free plan/);
		assert.equal(fake.calls(/^POST \/v1\/machines$/).length, 1);
	}));

test("output is assembled from events split anywhere in the stream", () =>
	withMachine(async (env, fake) => {
		for (const chunk of [1, 7, 4096]) {
			fake.state.onExec = () => ({
				chunk,
				sse: `${event("stdout", { data: "héllo 🎉\n" })}: ping\n\n${event("stderr", { data: "warn" })}${event("stdout", { data: "bye" })}${exit(3)}`,
			});
			const { result, stdout, stderr } = await run(env, "cmd");
			assert.equal(getOrThrow(result).exitCode, 3);
			assert.equal(stdout, "héllo 🎉\nbye");
			assert.equal(stderr, "warn");
		}
		const [request] = execs(fake);
		assert.deepEqual(bodyOf(request as never), {
			cmd: "cmd",
			cwd: "/data/home/workspace",
			envs: { GREETING: "hi" },
			timeoutSeconds: 600,
		});
	}));

test("a paused machine is resumed and a stopped one started, then the command is sent again", () =>
	withMachine(async (env, fake, ref) => {
		const machine = fake.state.machines.get(ref.id) as { state: string };
		for (const [state, action] of [
			["suspended", "resume"],
			["stopped", "start"],
		]) {
			machine.state = state as string;
			fake.state.requests.length = 0;
			assert.equal(getOrThrow((await run(env)).result).exitCode, 0);
			assert.equal(fake.calls(new RegExp(`/${action}$`)).length, 1);
			assert.equal(execs(fake).length, 2);
		}
		machine.state = "suspended";
		getOrThrow(await env.writeFile("a.txt", "x", context));
		assert.equal(fake.state.files.get("/data/home/workspace/a.txt")?.toString(), "x");
	}));

test("refusals before the start are retried as Retry-After says", () =>
	withMachine(async (env, fake, _ref, sleeps) => {
		fake.state.faults.push({
			match: /exec$/,
			status: 429,
			error: { code: "quota_exceeded", message: "busy", retryable: true },
			headers: { "Retry-After": "7" },
		});
		assert.equal(getOrThrow((await run(env)).result).exitCode, 0);
		assert.deepEqual(sleeps, [7000]);
		assert.equal(execs(fake).length, 2);
	}));

test("a command that may have started is never sent again", () =>
	withMachine(async (env, fake) => {
		fake.state.faults.push({
			match: /exec$/,
			status: 503,
			error: { code: "host_unavailable", message: "restarted", retryable: true },
		});
		assert.match(message((await run(env)).result), /host_unavailable/);
		assert.equal(execs(fake).length, 1);

		fake.state.onExec = () => ({ sse: event("stdout", { data: "half" }), cut: true });
		const cut = await run(env);
		assert.equal(cut.result.ok, false);
		assert.equal(cut.stdout, "half");
		assert.equal(execs(fake).length, 2);

		fake.state.onExec = () => ({ sse: event("stdout", { data: "x" }) });
		assert.match(message((await run(env)).result), /may have run/);

		fake.state.onExec = () => ({ sse: event("error", { error: { code: "host_unavailable", message: "lost" } }) });
		assert.match(message((await run(env)).result), /lost/);
		assert.equal(execs(fake).length, 4);
	}));

test("timeouts are whole seconds up to 600, and a longer command says so", () =>
	withMachine(async (env, fake) => {
		fake.state.onExec = () => ({ sse: exit(124, true) });
		const short = await run(env, "sleep", 1.5);
		assert.ok(!short.result.ok && short.result.error.code === "timeout");
		const long = await run(env, "sleep", 3600);
		assert.match(message(long.result), /timed out after 600 seconds/);
		assert.deepEqual(
			execs(fake).map((request) => bodyOf(request).timeoutSeconds),
			[2, 600],
		);
	}));

test("an abort closes the stream", () =>
	withMachine(async (env, fake) => {
		const controller = new AbortController();
		fake.state.onExec = () => {
			setImmediate(() => controller.abort());
			return { hang: true };
		};
		const result = await env.exec("sleep", undefined, withAbortSignal(controller.signal, context));
		assert.ok(!result.ok && result.error.code === "aborted");
		while (fake.state.closed === 0) await new Promise((resolve) => setImmediate(resolve));
	}));

test("files are transferred whole and their errors keep their meaning", () =>
	withMachine(async (env, fake) => {
		const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
		getOrThrow(await env.writeFile("dir/a b&c?.bin", bytes, context));
		assert.deepEqual(getOrThrow(await env.readBinaryFile("dir/a b&c?.bin", context)), bytes);
		const missing = await env.readTextFile("nope", context);
		assert.ok(!missing.ok && missing.error.code === "not_found");
		fake.state.faults.push({
			match: /^PUT/,
			status: 409,
			error: { code: "not_a_file", message: "a directory", retryable: false },
		});
		const directory = await env.writeFile("dir", "x", context);
		assert.ok(!directory.ok && directory.error.code === "is_directory");
		fake.state.faults.push({ match: /^PUT/, status: 503, error: { code: "host_unavailable", retryable: true } });
		getOrThrow(await env.writeFile("again", "x", context));
	}));

test("destroy confirms the delete and succeeds when the machine is already gone", () =>
	withFake(async (fake, provider) => {
		const ref = await provider.create("task", runner);
		fake.state.faults.push({
			match: /^DELETE/,
			status: 409,
			error: { code: "operation_conflict", message: "busy", retryable: true },
		});
		await provider.destroy(ref);
		assert.equal(fake.state.machines.size, 0);
		const [first, second] = fake.calls(/^DELETE/);
		assert.equal(second?.headers["x-confirm-delete"], ref.id);
		assert.equal(first?.headers["idempotency-key"], second?.headers["idempotency-key"]);
		await provider.destroy(ref);
	}));

test("the API key never appears in errors or in a command's environment", async () => {
	await withMachine(async (env, fake) => {
		fake.state.faults.push({
			match: /exec$/,
			status: 400,
			error: { code: "bad_request", message: `echoed ${API_KEY}`, retryable: false },
		});
		const { result } = await run(env);
		assert.match(message(result), /echoed \[api key\]/);
		await run(env);
		assert.ok(!execs(fake).some((request) => request.body.includes(API_KEY)));
	});
	const offline = instaboxSandboxes({
		apiKey: API_KEY,
		fetch: async () => {
			throw new TypeError(`bad header "Bearer ${API_KEY}"`);
		},
		sleep: async () => {},
	});
	await assert.rejects(offline.create("k", runner), (error: Error) => {
		assert.ok(!`${error.message}${error.stack}${String(error.cause)}`.includes(API_KEY));
		return /bad header/.test(error.message);
	});
});
