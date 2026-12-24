import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Factory, StageSpec, Validator } from "../../src/contracts.ts";
import { localSandboxes } from "../../src/sandbox/local.ts";
import type { SandboxProvider } from "../../src/sandbox/types.ts";
import { startEngine, testFactory } from "../support/engine.ts";
import type { FakeReply, FakeRequest } from "../support/fake-model.ts";

const stage = (name: string, worker: string, to: StageSpec["to"], more: Partial<StageSpec> = {}): StageSpec => ({ name, worker, prompt: `Do ${name}`, gates: [], to, ...more });

const makeFactory = (url: string, stages: StageSpec[], more: Partial<Factory> = {}): Factory =>
	testFactory(url, { start: stages[0]!.name, stages, workers: { foreman: "foreman", builder: "implement" }, maxStageVisits: 6 }, more);

const validator = (script: string, mode: Validator["mode"] = "blocking"): Validator => ({
	slug: "has-file", description: "", stages: ["build"], mode, origin: "human", timeoutSeconds: 10, script, fixtures: { good: {}, bad: {} },
});

const setup = (t: TestContext, reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>, build: (url: string) => Factory, more: { cloud?: SandboxProvider; secrets?: Record<string, string>; redact?: (text: string) => string } = {}) =>
	startEngine(t, reply, build, { dirPrefix: "tw-engine-", timeoutMs: 10_000, stopWhenIdle: true, ...more });

// Each test has its own server, folder and engine, so they run side by side.
describe("engine", { concurrency: true }, () => {
	test("runs stages, routes on a condition, uses tools and keeps the patch", async (t) => {
		const { world, ended, dataDir, model } = await setup(
			t,
			({ last, toolResults }) => {
				if (last.includes("Decide where")) return 'Sure: {"to": "end", "why": "It is built."}';
				if (toolResults.length > 0) return "Wrote hello.txt";
				return { tool: "write", args: { path: "hello.txt", content: "hi\n" } };
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "build", when: "It is broken" }, { stage: "end", when: "It works" }])]),
		);
		const task = await ended(world.engine.create({ prompt: "Say hello" }).id);
		assert.equal(task.status, "done", task.result);
		assert.equal(task.result, "Wrote hello.txt");
		const [run] = world.store.list("stageRun", task.id);
		assert.equal(run!.nextStage, "end");
		assert.equal(run!.nextReason, "It is built.");
		assert.match(await world.engine.readPatch(task.id), /\+hi/);
		assert.ok(existsSync(join(dataDir, "workspaces", task.id, "hello.txt")));
		assert.equal(task.tokens, model.requests.length * 120);
		const transcript = await world.engine.transcript(run!.id);
		assert.ok(transcript.some((item) => item.role === "tool" && item.tool === "write"));
		assert.ok(transcript.at(-1)!.text.includes("Wrote hello.txt"));
	});

	test("a secret at the cut of a long tool call or result does not show in part", async (t) => {
		const secret = "SECRETVALUE";
		// Each places the secret across the point where the transcript cuts the middle out.
		const content = "0".repeat(2_000 - `{"path":"s.txt","content":"`.length - 5) + secret + "0".repeat(5_000);
		const command = `printf '%09995d' 0; printf ${secret}; printf '%015000d' 0`;
		const calls: FakeReply[] = [{ tool: "write", args: { path: "s.txt", content } }, { tool: "bash", args: { command } }];
		const { world, ended } = await setup(
			t,
			({ toolResults }) => calls[toolResults.length] ?? "ok",
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
			{ redact: (text) => text.replaceAll(secret, "[secret]") },
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		const transcript = await world.engine.transcript(world.store.list("stageRun", task.id)[0]!.id);
		assert.ok(transcript.some((item) => item.role === "tool" && item.text.includes("characters left out")));
		assert.doesNotMatch(JSON.stringify(transcript), /SECRE|VALUE/);
	});

	test("a failing blocking check sends the work back with its output, then lets it through", async (t) => {
		const { world, ended, model } = await setup(
			t,
			({ last, toolResults }) => (last.includes("checks failed") && toolResults.length === 0 ? { tool: "bash", args: { command: "touch done.txt" } } : "ok"),
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])], { validators: { "has-file": validator("test -f done.txt || { echo 'done.txt is missing'; exit 1; }") } }),
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		assert.deepEqual(world.store.list("check", task.id).map((check) => check.outcome), ["fail", "pass"]);
		assert.equal(world.store.list("stageRun", task.id)[0]!.attempts, 2);
		assert.ok(model.requests.some((request) => request.last.includes("done.txt is missing")));
	});

	test("asks a person when checks keep failing; a check that cannot run is not a pass; stop ends the task", async (t) => {
		const { world, ended, until } = await setup(t, () => "ok", (url) =>
			makeFactory(url, [stage("build", "builder", [{ stage: "end" }])], { validators: { "has-file": validator("no-such-command-here") } }));
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the checks gate", () => world.store.list("gate", id)[0]);
		assert.equal(gate.name, "checks");
		assert.equal(world.store.list("check", id)[0]!.outcome, "error");
		assert.equal(world.store.get("task", id)!.status, "waiting");
		await world.engine.answer(gate.id, "stop");
		assert.equal((await ended(id)).status, "failed");
		await assert.rejects(world.engine.answer(gate.id, "accept"), /already answered/);
	});

	test("a shadow check records a failure and never stops work", async (t) => {
		const { world, ended } = await setup(t, () => "ok", (url) =>
			makeFactory(url, [stage("build", "builder", [{ stage: "end" }])], { validators: { "has-file": validator("exit 1", "shadow") } }));
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done");
		assert.equal(world.store.list("check", task.id)[0]!.outcome, "fail");
	});

	test("a gate survives a restart and its answer reaches the next stage", async (t) => {
		const { world, ended, until, open, close, model } = await setup(t, () => "result", (url) =>
			makeFactory(url, [
				stage("build", "builder", [{ stage: "ship" }], { gates: [{ name: "signoff", prompt: "Good?", outputs: "'approved' or 'revise'" }] }),
				stage("ship", "foreman", [{ stage: "end" }]),
			]));
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the gate", () => world.store.list("gate", id)[0]);
		assert.deepEqual(gate.choices, ["approved", "revise"]);
		await close();
		await open();
		assert.equal(world.store.get("task", id)!.status, "waiting");
		await world.engine.answer(gate.id, "approved, but be quick");
		assert.equal((await ended(id)).status, "done");
		assert.ok(model.requests.some((request) => request.last.includes("Do ship") && request.last.includes("approved, but be quick")));
		assert.ok(world.store.list("stageRun", id)[0]!.waitMs > 0);
	});

	test("work interrupted by a shutdown goes on after a restart without repeating finished stages", async (t) => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		let shipping = 0;
		const { world, ended, until, open, close, model } = await setup(
			t,
			async ({ last }) => {
				if (last.includes("Do ship") && ++shipping === 1) await held;
				return "result";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "ship" }]), stage("ship", "foreman", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the second stage", () => shipping === 1);
		await close();
		release();
		await open();
		assert.equal((await ended(id)).status, "done");
		assert.equal(model.requests.filter((request) => request.last.includes("Do build")).length, 1);
		assert.equal(world.store.list("stageRun", id).length, 2);
	});

	test("BLOCKED asks a person and passes the guidance on", async (t) => {
		const { world, ended, until } = await setup(t, ({ last }) => (last.includes("use the blue one") ? "Done with blue" : "Two options.\nBLOCKED: which colour?"), (url) =>
			makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		const { id } = world.engine.create({ prompt: "Paint it" });
		const gate = await until("the question", () => world.store.list("gate", id)[0]);
		assert.match(gate.prompt, /which colour\?/);
		await world.engine.answer(gate.id, "use the blue one");
		assert.equal((await ended(id)).result, "Done with blue");
	});

	test("nested scopes, loops and the visit limit", async (t) => {
		const { world, ended } = await setup(t, ({ last }) => (last.includes("Decide where") ? '{"to":"build","why":"again"}' : "result"), (url) =>
			makeFactory(url, [
				{ name: "make", worker: "foreman", gates: [], to: [{ stage: "end" }], start: [{ stage: "build" }] },
				stage("build", "builder", [{ stage: "build", when: "not good yet" }, { stage: "end", when: "good" }], { parent: "make" }),
			]));
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, /going in circles/);
		assert.equal(world.store.list("stageRun", task.id).length, 6);
	});

	test("limits work in progress, pauses the line, and cancels", async (t) => {
		const { world, ended, until } = await setup(t, () => "result", (url) => {
			const factory = makeFactory(url, [stage("build", "builder", [{ stage: "end" }], { gates: [{ name: "ok", prompt: "?", outputs: "yes" }] })]);
			return { ...factory, settings: { ...factory.settings, maxActiveTasks: 1 } };
		});
		world.engine.setPaused(true);
		const { id } = world.engine.create({ prompt: "Go" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(world.store.get("task", id)!.status, "queued");
		world.engine.setPaused(false);
		await until("the gate", () => world.store.list("gate", id)[0]);
		const cancelled = await world.engine.cancel(id);
		assert.equal(cancelled.status, "cancelled");
		assert.equal(world.store.list("gate", id)[0]!.status, "cancelled");
		const retried = world.engine.retry(id);
		assert.notEqual(retried.id, id);
		const gate = await until("the second gate", () => world.store.list("gate", retried.id)[0]);
		await world.engine.answer(gate.id, "yes");
		assert.equal((await ended(retried.id)).status, "done");
	});

	test("scores finished stages beside the work", async (t) => {
		const { world, ended, until } = await setup(t, ({ last }) => (last.includes("# Rubric") ? '{"why":"Fine.","label":"good"}' : "result"), (url) =>
			makeFactory(url, [stage("build", "builder", [{ stage: "end" }])], {
				scorers: { quality: { slug: "quality", name: "Quality", stages: ["build"], wholeTask: false, labels: [{ value: "good", score: 1 }, { value: "bad", score: 0 }], passingScore: 0.5, samplingRate: 100, model: "fake/model", rubric: "Is it good?" } },
			}));
		const { id } = await ended(world.engine.create({ prompt: "Go" }).id);
		const score = await until("the score", () => world.store.list("score", id)[0]);
		assert.equal(score.passed, true);
		assert.equal(score.stage, "build");
	});

	test("a model that refuses the request fails the task with its reason", async (t) => {
		const { world, ended } = await setup(t, () => ({ status: 401, error: "bad key" }), (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, /bad key/);
	});

	/** Behaves like a cloud provider: machines are destroyed, and the test sees when. */
	const cloud = (over: Partial<SandboxProvider> = {}) => {
		const machines = new Map<string, string>();
		const local = localSandboxes(join(tmpdir(), `tw-cloud-${process.pid}-${Math.random().toString(36).slice(2)}`));
		const provider: SandboxProvider = {
			unavailable: () => undefined,
			async create(key, runner) {
				const ref = await local.create(key, runner);
				machines.set(key, ref.cwd);
				return { ...ref, provider: "instabox" };
			},
			env: (ref, variables) => local.env(ref, variables),
			async destroy(ref) {
				await local.destroy(ref);
				machines.delete(ref.id);
			},
			...over,
		};
		return { provider, machines };
	};
	const inCloud = (url: string, stages = [stage("build", "builder", [{ stage: "end" }])], setupCommands: string[] = []) =>
		makeFactory(url, stages, { runners: { here: { name: "here", provider: "instabox", setupCommands } } });

	test("a task cancelled while it starts stays cancelled", async (t) => {
		const { world } = await setup(t, () => "result", (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		const { id } = world.engine.create({ prompt: "Go" });
		await world.engine.cancel(id);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(world.store.get("task", id)!.status, "cancelled");
	});

	test("cancelling during setup removes the machine", async (t) => {
		const { provider, machines } = cloud();
		const { world, until } = await setup(t, () => "result", (url) => inCloud(url, undefined, ["sleep 1"]), { cloud: provider });
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the machine", () => machines.size === 1);
		await world.engine.cancel(id);
		assert.equal(machines.size, 0);
	});

	test("a machine that could not be removed does not spoil the work and is removed at the next start", async (t) => {
		const { provider, machines } = cloud();
		const { destroy } = provider;
		provider.destroy = async () => { throw new Error("offline"); };
		const { world, ended, open, close } = await setup(t, () => "result", (url) => inCloud(url), { cloud: provider });
		assert.equal((await ended(world.engine.create({ prompt: "Go" }).id)).status, "done");
		assert.equal(machines.size, 1);
		await close();
		provider.destroy = destroy;
		await open();
		for (let i = 0; i < 100 && machines.size > 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(machines.size, 0);
	});

	test("setup commands do not see the clone token", async (t) => {
		const { world, ended } = await setup(t, () => "result", (url) => {
			const factory = inCloud(url, undefined, ['test -z "$GITHUB_TOKEN"']);
			factory.workers.builder!.secrets = ["GITHUB_TOKEN"];
			return factory;
		}, { cloud: cloud().provider, secrets: { GITHUB_TOKEN: "not-a-real-token" } });
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
	});

	test("blocking checks still hold while the factory files are broken", async (t) => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		const { world, until, model } = await setup(t, () => held.then(() => "result"), (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the build", () => model.requests.length > 0);
		// Promoted while the task runs, then a typo elsewhere.
		world.factory = { ...world.factory, validators: { "has-file": validator("exit 1") } };
		world.broken = true;
		release();
		assert.equal((await until("the checks gate", () => world.store.list("gate", id)[0])).name, "checks");
	});

	test("stop ends the task at any gate", async (t) => {
		const { world, ended, until } = await setup(t, () => "result", (url) =>
			makeFactory(url, [stage("build", "builder", [{ stage: "ship" }], { gates: [{ name: "deploy", prompt: "Deploy?", outputs: "'yes'" }] }), stage("ship", "foreman", [{ stage: "end" }])]));
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the gate", () => world.store.list("gate", id)[0]);
		await world.engine.answer(gate.id, "Stop");
		assert.equal((await ended(id)).status, "failed");
		assert.equal(world.store.list("stageRun", id).length, 1);
	});
});
