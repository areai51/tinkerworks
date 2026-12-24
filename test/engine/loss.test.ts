/** Ways work was lost, misreported or left running when something went wrong around parallel stages and faults. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { describe, test, type TestContext } from "node:test";
import type { Factory, StageSpec, Task, Validator } from "../../src/contracts.ts";
import { fakeCloud, startEngine, testFactory } from "../support/engine.ts";
import type { FakeReply, FakeRequest } from "../support/fake-model.ts";

const leaf = (name: string, to: StageSpec["to"], more: Partial<StageSpec> = {}): StageSpec => ({ name, worker: "builder", prompt: `Do ${name}`, gates: [], to, ...more });
const end = [{ stage: "end" }];
const split = (name: string, child: string, more: Partial<StageSpec> = {}): StageSpec => ({ name, worker: "lead", gates: [], to: end, start: [{ stage: child }], parallel: { mode: "split", maxParts: 2 }, ...more });
const flat = [split("build", "code"), leaf("code", end, { parent: "build" })];
const nested = [split("build", "inner"), split("inner", "code", { parent: "build" }), leaf("code", end, { parent: "inner" })];

const parts = (...titles: string[]) => JSON.stringify({ parts: titles.map((title) => ({ title, prompt: `Write ${title}` })) });
const isSplit = (last: string) => last.includes("Divide the work of this stage");
const partIn = (last: string) => /Do only this part: (\w+)/.exec(last)?.[1];
const bash = (command: string): FakeReply => ({ tool: "bash", args: { command } });
/** Two parts, each writing a file of its own name. */
const two = ({ last, toolResults }: FakeRequest): FakeReply => {
	if (isSplit(last)) return parts("one", "two");
	const part = partIn(last);
	return part && toolResults.length === 0 ? bash(`echo ${part} > ${part}.txt`) : "ok";
};
const check: Validator = { slug: "v", description: "", stages: ["code"], mode: "blocking", origin: "human", timeoutSeconds: 5, script: "exit 0", fixtures: { good: {}, bad: {} } };

async function setup(
	t: TestContext,
	reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>,
	stages: StageSpec[],
	hooks: Parameters<typeof fakeCloud>[1],
	more: Partial<Factory> = {},
	setupCommands: string[] = [],
) {
	const cloud = await fakeCloud(t, hooks);
	const factory = (url: string) =>
		testFactory(url, { start: stages[0]!.name, stages, workers: { foreman: "foreman", lead: "spec", builder: "implement" }, maxStageVisits: 9 }, {
			runners: { here: { name: "here", provider: "instabox", setupCommands } },
			...more,
		});
	const started = await startEngine(t, reply, factory, { dirPrefix: "tw-loss-", timeoutMs: 20_000, cloud: cloud.provider });
	return { ...started, ...cloud };
}

/** A promise a test never has to settle itself. */
function hold(t: TestContext) {
	let release!: () => void;
	const held = new Promise<void>((resolve) => { release = resolve; });
	t.after(() => release());
	return held;
}

const unfinished = (runs: { finishedAt?: number }[]) => runs.filter((run) => run.finishedAt === undefined).length;

describe("nothing is lost", { concurrency: true }, () => {
	test("stopping right after the merge does not lose the work", async (t) => {
		let removals = 0;
		let hit!: () => void;
		const cut = new Promise<void>((resolve) => { hit = resolve; });
		const { world, open, close, ended, workspace } = await setup(
			t,
			two,
			flat,
			{
				// The first removal is the fork making room. A later one is cut off half way, as the server stops.
				before: async (command) => {
					const copies = /^rm -rf (\S+\.branches\/1)$/.exec(command)?.[1];
					if (!copies || ++removals !== 2) return;
					execFileSync("find", [`${copies}/1`, "-mindepth", "1", "-delete"]);
					hit();
					await new Promise((resolve) => setTimeout(resolve, 300));
				},
			},
			{},
			["echo keep > keep.txt"],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		if ((await Promise.race([cut.then(() => "cut"), ended(id).then(() => "ended")])) === "cut") {
			await close();
			await open();
		}
		const task = await ended(id);
		assert.equal(task.status, "done", task.result);
		assert.deepEqual((await readdir(workspace(id))).filter((name) => name.endsWith(".txt")).sort(), ["keep.txt", "one.txt", "two.txt"]);
	});

	test("a merge that fails once is tried again", async (t) => {
		let failures = 0;
		const { world, ended } = await setup(t, two, flat, {
			before: (command) => {
				if (command.includes("branch-index") && command.includes("read-tree") && failures++ === 0) throw new Error("connection lost");
			},
		});
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
	});

	for (const [name, stages, broken] of [
		["", flat, /--git-dir=\S+\.branches\/\d+\/store-/],
		// Only the merge inside the branch: its fork lies in the folder of the outer one.
		[" in a nested stage", nested, /--git-dir=\S+\.branches\/\d+\/\d+\.branches\/\d+\/store-/],
	] as const) {
		test(`a merge that keeps failing${name} keeps the machine and collects no patch`, async (t) => {
			const reply = (request: FakeRequest): FakeReply => {
				if (name !== "" && isSplit(request.last)) return request.last.includes("# Stage: inner") ? parts("i1", "i2") : parts("a");
				return two(request);
			};
			const { world, ended, released } = await setup(t, reply, [...stages], {
				before: (command) => {
					if (command.includes("branch-index") && command.includes("read-tree") && broken.test(command)) throw new Error("connection lost");
				},
			});
			const task = await ended(world.engine.create({ prompt: "Go" }).id);
			assert.equal(task.status, "failed", task.result);
			assert.match(task.result!, new RegExp(`still in the instabox sandbox ${task.id}`));
			assert.deepEqual(released, []);
			assert.equal(await world.engine.readPatch(task.id), "");
			assert.equal(unfinished(world.store.list("stageRun", task.id)), 0);
		});
	}

	test("a marker check that cannot run is an error, not a fault", async (t) => {
		const { world, until } = await setup(
			t,
			({ last, toolResults }) => (isSplit(last) ? parts("one", "two") : partIn(last) && toolResults.length === 0 ? bash(`echo ${partIn(last)} > same.txt`) : "ok"),
			flat,
			{
				before: (command) => {
					if (command.includes("grep -qE")) throw new Error("connection lost");
				},
			},
		);
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the question", () => world.store.list("gate", id)[0]);
		assert.deepEqual(world.store.list("check", id).map((result) => result.outcome), ["fail", "error"]);
	});

	/** One stage whose check cannot reach the machine: the phase throws and the durable task faults. */
	async function faulting(t: TestContext, broken: { once: boolean }, before?: (command: string) => Promise<void>) {
		let armed = false;
		const started = await setup(
			t,
			({ toolResults }) => (toolResults.length === 0 ? bash("echo work > work.txt") : "ok"),
			[leaf("code", end)],
			{
				before,
				reach: () => {
					if (!armed) return;
					if (broken.once) armed = false;
					throw new Error("REAL CAUSE");
				},
			},
			{ validators: { v: check } },
		);
		started.world.store.onChange(({ kind, record }) => {
			if (kind === "stageRun" && "status" in record && record.status === "checking") armed = true;
		});
		return started;
	}

	test("a task that faults has its patch saved and its machine released", async (t) => {
		const { world, ended, released } = await faulting(t, { once: true });
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, /REAL CAUSE/);
		assert.match(await world.engine.readPatch(task.id), /\+work/);
		assert.deepEqual(released, [task.id]);
		assert.ok(world.store.list("release")[0]!.done);
	});

	test("a task that faults keeps its machine when the work cannot be collected", async (t) => {
		const { world, ended, released } = await faulting(t, { once: false });
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${task.id}`));
		assert.deepEqual(released, []);
	});

	test("a stop while a faulted task is being cleared up does not leave its machine running", async (t) => {
		let collecting = false;
		let hit!: () => void;
		const cut = new Promise<void>((resolve) => { hit = resolve; });
		const { world, open, close, ended, released } = await faulting(t, { once: true }, async (command) => {
			if (collecting || !command.includes("tw-patch-")) return;
			collecting = true;
			hit();
			await new Promise((resolve) => setTimeout(resolve, 300));
		});
		const { id } = world.engine.create({ prompt: "Go" });
		if ((await Promise.race([cut.then(() => "cut"), ended(id).then(() => "ended")])) === "cut") {
			await close();
			await open();
		}
		const task = await ended(id);
		assert.equal(task.status, "failed");
		assert.match(await world.engine.readPatch(id), /\+work/);
		assert.deepEqual(released, [id]);
	});

	test("a task that faults while its branches are at work keeps its machine", async (t) => {
		const { world, ended, released } = await setup(t, two, flat, {});
		world.store.onChange(({ kind, record }) => {
			if (kind === "stageRun" && "status" in record && record.status === "branching") throw new Error("boom");
		});
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${task.id}`));
		assert.deepEqual(released, []);
	});

	test("a branch that faults is named as the cause, and leaves no visit open", async (t) => {
		let armed = false;
		const held = hold(t);
		const { world, ended } = await setup(
			t,
			async ({ last }) => {
				if (isSplit(last)) return parts("one", "two");
				if (partIn(last) === "one") await held;
				return "ok";
			},
			flat,
			{
				reach: (cwd) => {
					if (!armed || !cwd.endsWith("/2")) return;
					armed = false;
					throw new Error("REAL CAUSE");
				},
			},
			{ validators: { v: check } },
		);
		world.store.onChange(({ kind, record }) => {
			if (kind === "stageRun" && "part" in record && record.part === "two" && record.status === "checking") armed = true;
		});
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, /The part "two" failed: .*REAL CAUSE/);
		assert.equal(unfinished(world.store.list("stageRun", task.id)), 0);
	});

	test("cancelling keeps the finished pieces of a nested parallel stage", async (t) => {
		const held = hold(t);
		const { world, until } = await setup(
			t,
			async ({ last, toolResults }) => {
				if (isSplit(last)) return last.includes("# Stage: inner") ? parts("i1", "i2") : parts("a");
				const part = partIn(last);
				if (part === "i2") await held;
				return part === "i1" && toolResults.length === 0 ? bash("echo done > i1.txt") : "ok";
			},
			nested,
			{},
		);
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the first piece", () => world.store.list("stageRun", id).some((run) => run.part === "i1" && run.status === "done"));
		await world.engine.cancel(id);
		assert.match(await world.engine.readPatch(id), /i1\.txt/);
	});

	/** Cancelling must not cost the only copy: the machine stays, and the task says where it is. */
	const keptOnCancel = ({ world, released }: Awaited<ReturnType<typeof setup>>, task: Task) => {
		assert.equal(task.status, "cancelled");
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${task.id}`));
		assert.deepEqual(released, []);
		assert.equal(unfinished(world.store.list("stageRun", task.id)), 0);
	};

	for (const [name, stages, broken] of [
		["the open parallel stage", flat, /--git-dir=\S+\.branches\/\d+\/store-/],
		["a nested parallel stage", nested, /--git-dir=\S+\.branches\/\d+\/\d+\.branches\/\d+\/store-/],
	] as const) {
		test(`cancelling keeps the machine when ${name} cannot be merged`, async (t) => {
			const held = hold(t);
			const started = await setup(
				t,
				async ({ last, toolResults }) => {
					if (isSplit(last)) return last.includes("# Stage: inner") ? parts("i1", "i2") : parts("a", "b");
					const part = partIn(last);
					if (part === "b" || part === "i2") await held;
					return part && toolResults.length === 0 ? bash(`echo ${part} > ${part}.txt`) : "ok";
				},
				[...stages],
				{
					before: (command) => {
						if (command.includes("branch-index") && command.includes("read-tree") && broken.test(command)) throw new Error("connection lost");
					},
				},
			);
			const { world, until } = started;
			const { id } = world.engine.create({ prompt: "Go" });
			await until("the first piece", () => world.store.list("stageRun", id).some((run) => (run.part === "a" || run.part === "i1") && run.status === "done"));
			keptOnCancel(started, await world.engine.cancel(id));
		});
	}

	test("cancelling keeps the machine when the work cannot be collected", async (t) => {
		const held = hold(t);
		let working = false;
		const started = await setup(
			t,
			async ({ toolResults }) => {
				if (toolResults.length === 0) return bash("echo work > work.txt");
				working = true;
				await held;
				return "ok";
			},
			[leaf("code", end)],
			{
				before: (command) => {
					if (command.includes("tw-patch-")) throw new Error("connection lost");
				},
			},
		);
		const { id } = started.world.engine.create({ prompt: "Go" });
		await started.until("the work", () => working);
		keptOnCancel(started, await started.world.engine.cancel(id));
	});
});
