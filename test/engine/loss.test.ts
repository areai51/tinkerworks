/** Ways work was lost, misreported or left running when something went wrong around parallel stages and faults. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, renameSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { describe, test, type TestContext } from "node:test";
import type { Factory, StageSpec, Task, Validator } from "../../src/contracts.ts";
import type { Change } from "../../src/store.ts";
import { fakeCloud, startEngine, testFactory } from "../support/engine.ts";
import type { FakeReply, FakeRequest } from "../support/fake-model.ts";
import { end, isSplit, leaf, partIn, parts } from "../support/parallel.ts";

const split = (name: string, child: string, more: Partial<StageSpec> = {}): StageSpec => ({ name, worker: "lead", gates: [], to: end, start: [{ stage: child }], parallel: { mode: "split", maxParts: 2 }, ...more });
const flat = [split("build", "code"), leaf("code", end, { parent: "build" })];
const nested = [split("build", "inner"), split("inner", "code", { parent: "build" }), leaf("code", end, { parent: "inner" })];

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
		let stopped = false;
		const { world, open, close, ended, workspace } = await setup(
			t,
			two,
			flat,
			{
				// The first removal is the fork making room. A later one is cut off half way, as the server stops.
				before: async (command) => {
					const copies = /^rm -rf (\S+\.branches)(?:\/1)?$/.exec(command)?.[1];
					if (!copies || ++removals !== 2) return;
					execFileSync("find", [`${copies}/1/1`, "-mindepth", "1", "-delete"]);
					hit();
					await new Promise((resolve) => setTimeout(resolve, 300));
				},
			},
			{},
			["echo keep > keep.txt"],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		if ((await Promise.race([cut.then(() => "cut"), ended(id).then(() => "ended")])) === "cut") {
			stopped = true;
			await close();
			await open();
		}
		assert.ok(stopped, "the server stopped while the copies were being removed");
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
		let stopped = false;
		if ((await Promise.race([cut.then(() => "cut"), ended(id).then(() => "ended")])) === "cut") {
			stopped = true;
			await close();
			await open();
		}
		assert.ok(stopped, "the server stopped while the work was being collected");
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

	/** A promise and the way to settle it: the moment a test waits for. */
	function moment() {
		let hit!: () => void;
		const came = new Promise<void>((resolve) => { hit = resolve; });
		return { came, hit };
	}
	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	/**
	 * A kill at the first change `at` picks: once the task has ended, the data folder is put back as it was then and the
	 * server starts on it again. The machine is as the whole first run left it.
	 */
	async function killedAt(started: Awaited<ReturnType<typeof setup>>, at: (change: Change) => boolean) {
		const { world, dataDir, until, ended, released, open, close } = started;
		const copy = `${dataDir}-then`;
		let taken = false;
		world.store.onChange((change) => {
			if (taken || !at(change)) return;
			taken = true;
			cpSync(dataDir, copy, { recursive: true });
		});
		const { id } = world.engine.create({ prompt: "Go" });
		return {
			id,
			async restart(watch?: (change: Change) => void) {
				await until("the moment to be killed at", () => taken);
				await ended(id);
				await close();
				rmSync(dataDir, { recursive: true, force: true });
				renameSync(copy, dataDir);
				released.length = 0;
				await open(watch);
			},
		};
	}

	/**
	 * Restarts and waits for the handler that was cut off to run again: `close` let it finish its work, but not its commit.
	 * The second restart waits for that run to be over.
	 */
	async function ranAgain({ until, open, close }: Awaited<ReturnType<typeof setup>>, restart = async (watch: (change: Change) => void) => (await close(), open(watch))) {
		let changed = false;
		await restart(({ kind }) => { changed ||= kind === "task"; });
		await until("the handler to run again", () => changed);
		await close();
		await open();
	}

	const triple = [split("build", "mid"), split("mid", "inner", { parent: "build" }), split("inner", "code", { parent: "mid" }), leaf("code", end, { parent: "inner" })];
	/** The inner parts write files; every level above has one part. */
	const deep = ({ last, toolResults }: FakeRequest): FakeReply => {
		if (isSplit(last)) return last.includes("# Stage: inner") ? parts("i1", "i2") : last.includes("# Stage: mid") ? parts("m") : parts("a");
		const part = partIn(last);
		return part?.startsWith("i") && toolResults.length === 0 ? bash(`echo ${part} > ${part}.txt`) : "ok";
	};
	/** How many forks lie around the one a merge command reads. */
	const depthOfMerge = (command: string) => (command.includes("branch-index") && command.includes("read-tree") ? /--git-dir=(\S+)\/store-/.exec(command)![1]!.split(".branches").length - 1 : 0);

	test("a restart while a nested merge failure is on its way up keeps the machine", async (t) => {
		const started = await setup(t, deep, [split("build", "inner"), split("inner", "code", { parent: "build" }), leaf("code", end, { parent: "inner" })], {
			before: (command) => {
				if (depthOfMerge(command) === 2) throw new Error("connection lost");
			},
		});
		// The outer stage has looked at its branches and ended their records, and nothing more.
		const run = await killedAt(started, ({ kind, record }) => kind === "stageRun" && "status" in record && !("branch" in record) && record.status === "checking");
		await run.restart();
		const task = await started.ended(run.id);
		assert.equal(task.status, "failed", task.result);
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${run.id}`));
		assert.deepEqual(started.released, []);
	});

	test("cancelling during the middle merge of three levels keeps what the innermost could not merge", async (t) => {
		const middle = moment();
		let slow = false;
		const started = await setup(t, deep, triple, {
			before: async (command) => {
				if (depthOfMerge(command) === 3) throw new Error("connection lost");
				if (depthOfMerge(command) === 2 && !slow) {
					slow = true;
					middle.hit();
					await pause(500);
				}
			},
		});
		const { id } = started.world.engine.create({ prompt: "Go" });
		await Promise.race([middle.came, started.ended(id)]);
		assert.ok(slow, "the middle merge was under way");
		keptOnCancel(started, await started.world.engine.cancel(id));
	});

	/** The inner stage faults as it divides, so its parts are never merged and no handler of it runs. */
	const faultsAsItDivides = (world: Awaited<ReturnType<typeof setup>>["world"]) =>
		world.store.onChange(({ kind, record }) => {
			if (kind === "stageRun" && "branch" in record && "status" in record && record.status === "branching") throw new Error("boom");
		});

	test("a branch that faults with parts of its own keeps the machine", async (t) => {
		const started = await setup(t, deep, [split("build", "inner"), split("inner", "code", { parent: "build" }), leaf("code", end, { parent: "inner" })], {});
		faultsAsItDivides(started.world);
		const task = await started.ended(started.world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed", task.result);
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${task.id}`));
		assert.deepEqual(started.released, []);
	});

	test("cancelling after a branch with parts of its own faulted keeps the machine", async (t) => {
		const held = hold(t);
		const beside = moment();
		const stopping = moment();
		let working = 0;
		let slow = false;
		const started = await setup(
			t,
			async ({ last, toolResults }) => {
				const part = partIn(last);
				if (isSplit(last)) {
					if (!last.includes("# Stage: inner")) return parts("a", "b");
					// The part that will fault waits until the one beside it has parts of its own at work.
					if (part === "a") await beside.came;
					return parts(`${part}1`, `${part}2`);
				}
				if (toolResults.length === 0) return bash(`echo ${part} > ${part}.txt`);
				if (++working === 2) beside.hit();
				await held;
				return "ok";
			},
			[split("build", "inner"), split("inner", "code", { parent: "build" }), leaf("code", end, { parent: "inner" })],
			{
				// The part beside is stopped because of the fault; the outer stage cannot look at its branches before that is over.
				before: async (command) => {
					if (depthOfMerge(command) !== 2 || slow) return;
					slow = true;
					stopping.hit();
					await pause(500);
				},
			},
		);
		started.world.store.onChange(({ kind, record }) => {
			if (kind === "stageRun" && "branch" in record && record.branch === "1-1" && record.status === "branching") throw new Error("boom");
		});
		const { id } = started.world.engine.create({ prompt: "Go" });
		await Promise.race([stopping.came, started.ended(id)]);
		assert.ok(slow, "the part beside the faulted one was being stopped");
		keptOnCancel(started, await started.world.engine.cancel(id));
	});

	test("a cancel handled twice says again why the machine was kept", async (t) => {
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
		const run = await killedAt(started, ({ kind, record }) => kind === "task" && "result" in record && /still in/.test(String(record.result)));
		await started.until("the work", () => working);
		void started.world.engine.cancel(run.id);
		await ranAgain(started, run.restart);
		const task = started.world.store.get("task", run.id)!;
		assert.equal(task.status, "cancelled");
		assert.match(task.result!, /could not be collected/);
		assert.deepEqual(started.released, []);
	});

	/** A machine that is really gone once removed, and a server that stops as that happens. */
	const gone = (removal: ReturnType<typeof moment>) => {
		let first = true;
		return async (cwd: string) => {
			rmSync(cwd, { recursive: true, force: true });
			if (!first) return;
			first = false;
			removal.hit();
			await pause(300);
		};
	};

	test("a cancel handled again after the machine went does not say the work is still there", async (t) => {
		const held = hold(t);
		let working = false;
		const removal = moment();
		let stopped = false;
		const started = await setup(
			t,
			async ({ toolResults }) => {
				if (toolResults.length === 0) return bash("echo work > work.txt");
				working = true;
				await held;
				return "ok";
			},
			[leaf("code", end)],
			{ destroy: gone(removal) },
		);
		const { id } = started.world.engine.create({ prompt: "Go" });
		await started.until("the work", () => working);
		const cancelling = started.world.engine.cancel(id).catch(() => undefined);
		await Promise.race([removal.came.then(() => (stopped = true)), cancelling]);
		assert.ok(stopped, "the server stopped as the machine was removed");
		await ranAgain(started);
		const task = started.world.store.get("task", id)!;
		assert.equal(task.status, "cancelled");
		assert.equal(task.result, undefined);
		assert.match(await started.world.engine.readPatch(id), /\+work/);
	});

	for (const [name, at] of [["collected", "collect"], ["released", "release"]] as const) {
		test(`stopping while the work of a finished task is ${name} loses nothing`, async (t) => {
			const here = moment();
			let first = true;
			let stopped = false;
			const started = await setup(t, ({ toolResults }) => (toolResults.length === 0 ? bash("echo work > work.txt") : "ok"), [leaf("code", end)], {
				before: async (command) => {
					if (at !== "collect" || !first || !command.includes("tw-patch-")) return;
					first = false;
					here.hit();
					await pause(300);
				},
				...(at === "release" && { destroy: gone(here) }),
			});
			const { id } = started.world.engine.create({ prompt: "Go" });
			await Promise.race([here.came.then(() => (stopped = true)), started.ended(id)]);
			assert.ok(stopped, "the server stopped at that point");
			await ranAgain(started);
			const task = await started.ended(id);
			assert.equal(task.status, "done", task.result);
			assert.match(await started.world.engine.readPatch(id), /\+work/);
			assert.ok(started.released.includes(id));
			await started.until("the release", () => started.world.store.list("release").every((record) => record.done));
		});
	}

	test("cancelling a task whose fault is being cleared up does not drop the note about its machine", async (t) => {
		const collecting = moment();
		let at = false;
		const started = await faulting(t, { once: true }, async (command) => {
			if (!command.includes("tw-patch-")) return;
			at = true;
			collecting.hit();
			await pause(300);
			throw new Error("connection lost");
		});
		const { id } = started.world.engine.create({ prompt: "Go" });
		await Promise.race([collecting.came, started.ended(id)]);
		assert.ok(at, "the work was being collected");
		const task = await started.world.engine.cancel(id);
		assert.equal(task.status, "failed", task.result);
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${id}`));
		assert.deepEqual(started.released, []);
	});

	test("a cancel under way when the server closes does not hang", async (t) => {
		const held = hold(t);
		let working = false;
		const { world, until, close, open } = await setup(t, async () => ((working = true), await held, "ok"), [leaf("code", end)], {});
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the worker", () => working);
		const cancelling = world.engine.cancel(id).then(() => true, () => true);
		await close();
		assert.ok(await Promise.race([cancelling, pause(5_000).then(() => false)]));
		await open();
	});

	test("cancelling tries a merge that fails once again", async (t) => {
		const held = hold(t);
		let cancelling = false;
		let failures = 0;
		const { world, until, released } = await setup(
			t,
			async ({ last, toolResults }) => {
				if (isSplit(last)) return parts("one", "two");
				if (partIn(last) === "two") await held;
				return toolResults.length === 0 ? bash("echo one > one.txt") : "ok";
			},
			flat,
			{
				before: (command) => {
					if (cancelling && depthOfMerge(command) === 1 && failures++ === 0) throw new Error("connection lost");
				},
			},
		);
		const { id } = world.engine.create({ prompt: "Go" });
		await until("the first piece", () => world.store.list("stageRun", id).some((run) => run.part === "one" && run.status === "done"));
		cancelling = true;
		const task = await world.engine.cancel(id);
		assert.ok(failures > 0, "the merge failed once");
		assert.equal(task.result, undefined);
		assert.deepEqual(released, [id]);
		assert.match(await world.engine.readPatch(id), /\+one/);
	});

	/** Both parts change the same text and binary file, and make a repository in the same place. */
	const clashing = ({ last, toolResults }: FakeRequest): FakeReply => {
		if (isSplit(last)) return parts("one", "two");
		const part = partIn(last);
		if (!part || toolResults.length > 0) return "ok";
		return bash(`echo ${part} > same.txt; printf '${part}\\0' > bin.dat; mkdir app; cd app; git init -q; echo ${part} > a.txt`);
	};
	const secondSideKept = async ({ world }: Awaited<ReturnType<typeof setup>>, task: Task) => {
		const patch = await world.engine.readPatch(`${task.id}.1-2`);
		assert.match(patch, /app\/a\.txt[\s\S]*\+two/);
		assert.match(patch, /bin\.dat/);
		for (const file of ["same.txt", "bin.dat", "app"]) assert.ok(task.result!.includes(file), `${file} is named in: ${task.result}`);
	};

	test("a task that fails over clashing parts keeps each side and names the files", async (t) => {
		const started = await setup(t, clashing, flat, {});
		const { id } = started.world.engine.create({ prompt: "Go" });
		const gate = await started.until("the question", () => started.world.store.list("gate", id)[0]);
		await started.world.engine.answer(gate.id, "stop");
		const task = await started.ended(id);
		assert.equal(task.status, "failed", task.result);
		await secondSideKept(started, task);
	});

	test("cancelling a task with clashing parts keeps each side and names the files", async (t) => {
		const started = await setup(t, clashing, flat, {});
		const { id } = started.world.engine.create({ prompt: "Go" });
		await started.until("the question", () => started.world.store.list("gate", id)[0]);
		const task = await started.world.engine.cancel(id);
		assert.equal(task.status, "cancelled");
		await secondSideKept(started, task);
	});

	test("cancelling before the parts were merged keeps each side of a clash and names the files", async (t) => {
		const held = hold(t);
		const started = await setup(
			t,
			async (request) => {
				if (isSplit(request.last)) return parts("one", "two", "three");
				if (partIn(request.last) === "three") await held;
				return clashing(request);
			},
			[split("build", "code", { parallel: { mode: "split", maxParts: 3 } }), leaf("code", end, { parent: "build" })],
			{},
		);
		const { id } = started.world.engine.create({ prompt: "Go" });
		await started.until("two pieces", () => started.world.store.list("stageRun", id).filter((run) => run.stage === "code" && run.status === "done").length === 2);
		await secondSideKept(started, await started.world.engine.cancel(id));
	});

	/** Both parts write the same file. Saving what the second one had fails. */
	async function unsavable(t: TestContext, stages: StageSpec[], { resolve = false, held: waiting = false } = {}) {
		const held = hold(t);
		const save = { failed: 0 };
		const inner = stages.some((stage) => stage.name === "inner");
		const started = await setup(
			t,
			async ({ last, toolResults }) => {
				if (isSplit(last)) {
					if (inner && !last.includes("# Stage: inner")) return parts("a");
					return waiting ? parts("one", "two", "three") : parts("one", "two");
				}
				if (resolve && last.includes("Automatic checks failed")) return toolResults.length === 0 ? bash("echo both > same.txt") : "Combined them.";
				const part = partIn(last);
				if (part === "three") await held;
				return (part === "one" || part === "two") && toolResults.length === 0 ? bash(`echo ${part} > same.txt`) : "ok";
			},
			stages,
			{
				before: (command, cwd) => {
					if (!command.includes("tw-patch-") || !/\.branches\/\d+\/2$/.test(cwd)) return;
					save.failed++;
					throw new Error("connection lost");
				},
			},
		);
		const { id } = started.world.engine.create({ prompt: "Go" });
		const question = () => started.until("the question", () => started.world.store.list("gate", id)[0]);
		/** Waits until two parts are done and the third is still at work. */
		const twoDone = () => started.until("two pieces", () => started.world.store.list("stageRun", id).filter((run) => run.stage === "code" && run.status === "done").length === 2);
		return { ...started, id, save, question, twoDone };
	}

	const three = { parallel: { mode: "split", maxParts: 3 } } as const;
	const flatOfThree = [split("build", "code", three), leaf("code", end, { parent: "build" })];

	const keptForTheClash = ({ released, save }: Awaited<ReturnType<typeof unsavable>>, task: Task, status: Task["status"]) => {
		assert.ok(save.failed > 0, "saving the clash failed");
		assert.equal(task.status, status, task.result);
		assert.match(task.result!, /clash in same\.txt could not be saved/);
		assert.match(task.result!, new RegExp(`still in the instabox sandbox ${task.id}`));
		assert.deepEqual(released, []);
	};

	for (const [name, stages] of [["", flat], [" inside a nested stage", nested]] as const) {
		test(`a task that fails over a clash${name} with a side that could not be saved keeps the machine`, async (t) => {
			const started = await unsavable(t, stages);
			const gate = await started.question();
			await started.world.engine.answer(gate.id, "stop");
			keptForTheClash(started, await started.ended(started.id), "failed");
		});

		test(`cancelling at a clash${name} with a side that could not be saved keeps the machine`, async (t) => {
			const started = await unsavable(t, stages);
			await started.question();
			keptForTheClash(started, await started.world.engine.cancel(started.id), "cancelled");
		});
	}

	for (const [name, stages] of [["", flatOfThree], [" of a nested stage", [split("build", "inner"), split("inner", "code", { parent: "build", ...three }), leaf("code", end, { parent: "inner" })]]] as const) {
		test(`cancelling before the parts${name} were merged keeps the machine if a clash cannot be saved`, async (t) => {
			const started = await unsavable(t, [...stages], { held: true });
			await started.twoDone();
			keptForTheClash(started, await started.world.engine.cancel(started.id), "cancelled");
		});
	}

	test("a clash that was resolved lets the machine go, though a side could not be saved", async (t) => {
		const started = await unsavable(t, flat, { resolve: true });
		const task = await started.ended(started.id);
		assert.ok(started.save.failed > 0, "saving the clash failed");
		assert.equal(task.status, "done", task.result);
		assert.deepEqual(started.released, [task.id]);
	});
});
