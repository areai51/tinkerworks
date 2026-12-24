import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { Factory, StageSpec } from "../../src/contracts.ts";
import { type Engine, openEngine } from "../../src/engine/engine.ts";
import { buildModels } from "../../src/engine/models.ts";
import { localSandboxes } from "../../src/sandbox/local.ts";
import { Store } from "../../src/store.ts";
import { type FakeReply, type FakeRequest, startFakeModel } from "../support/fake-model.ts";

const leaf = (name: string, to: StageSpec["to"], more: Partial<StageSpec> = {}): StageSpec => ({ name, worker: "builder", prompt: `Do ${name}`, gates: [], to, ...more });
const end = [{ stage: "end" }];
const split = (maxParts = 4): StageSpec => ({ name: "build", worker: "lead", gates: [], to: [{ stage: "ship" }], start: [{ stage: "code" }], parallel: { mode: "split", maxParts } });

/** build (parallel) -> ship */
const factoryOf = (url: string, stages: StageSpec[], more: Partial<Factory> = {}): Factory => {
	const worker = (name: string, role: string) => ({ name, role, model: "fake/model", runner: "here", secrets: [], prompt: `You are ${name}.`, skills: {} });
	return {
		root: "/nowhere", revision: "r1", name: "Test", repositories: [],
		blueprint: { worker: "foreman", start: [{ stage: "build" }], stages: Object.fromEntries([leaf("ship", end, { worker: "foreman" }), ...stages].map((stage) => [stage.name, stage])) },
		workers: { foreman: worker("foreman", "foreman"), lead: worker("lead", "spec"), builder: worker("builder", "implement") },
		runners: { here: { name: "here", provider: "local", setupCommands: [] } },
		scorers: {}, automations: {}, validators: {},
		settings: {
			providers: [{ id: "fake", baseUrl: url, api: "openai-completions", models: [{ id: "model", contextWindow: 100_000, maxTokens: 4_000 }] }],
			maxActiveTasks: 2, maxFixAttempts: 2, maxStageVisits: 9, improveModel: "fake/model",
		},
		...more,
	};
};

const parts = (...titles: string[]) => JSON.stringify({ parts: titles.map((title) => ({ title, prompt: `Write ${title}` })) });
const isSplit = (last: string) => last.includes("Divide the work of this stage");
const partIn = (last: string) => /Do only this part: (\w+)/.exec(last)?.[1];
const write = (path: string, content: string): FakeReply => ({ tool: "write", args: { path, content } });

async function setup(t: TestContext, reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>, stages: StageSpec[], more: Partial<Factory> = {}) {
	const model = await startFakeModel(reply);
	const dataDir = await mkdtemp(join(tmpdir(), "tw-parallel-"));
	const factory = factoryOf(model.url, stages, more);
	const world = { engine: undefined as unknown as Engine, store: undefined as unknown as Store };
	const local = localSandboxes(dataDir);
	const open = async () => {
		world.store = new Store(join(dataDir, "factory.sqlite"));
		world.engine = await openEngine({
			dataDir, store: world.store, sandboxes: { local, instabox: local, boat: local, cloudflare: local },
			factory: () => factory, lastGood: () => factory, redact: (text) => text,
			models: () => buildModels(factory.settings.providers), secret: () => undefined,
		});
	};
	const close = async () => {
		await world.engine.close();
		world.store.close();
	};
	await open();
	t.after(async () => {
		await close();
		await model.close();
		await rm(dataDir, { recursive: true, force: true });
	});
	const until = async <T>(what: string, probe: () => T | undefined | false): Promise<T> => {
		for (const start = Date.now(); Date.now() - start < 20_000; ) {
			const value = probe();
			if (value) return value;
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		assert.fail(`Timed out waiting for ${what}: ${JSON.stringify({ tasks: world.store.list("task"), runs: world.store.list("stageRun"), gates: world.store.list("gate") }, null, 1)}`);
	};
	const ended = (id: string) => until("the end", () => { const task = world.store.get("task", id)!; return task.finishedAt !== undefined && task; });
	const workspace = (id: string, path = "") => join(dataDir, "workspaces", id, path);
	return { world, model, dataDir, until, ended, open, close, workspace };
}

/** Lets nobody through before `count` have arrived: only work that overlaps gets past it. */
function meeting(count: number) {
	let arrived = 0;
	let open!: () => void;
	const all = new Promise<void>((resolve) => { open = resolve; });
	return () => {
		if (++arrived === count) open();
		return all;
	};
}

describe("parallel stages", { concurrency: true }, () => {
	test("split: several agents work at the same time in separate copies, and their files come together", async (t) => {
		const meet = meeting(3);
		const { world, ended, model, workspace } = await setup(
			t,
			async ({ last, toolResults }) => {
				if (isSplit(last)) return parts("api", "web", "docs");
				const part = partIn(last);
				if (!part) return "shipped";
				if (toolResults.length === 0) {
					await meet();
					return write(`${part}.txt`, part);
				}
				// Nobody sees the files of the others.
				if (toolResults.length === 1) return { tool: "bash", args: { command: "ls *.txt" } };
				return `built ${part}, saw ${toolResults[1]!.trim()}`;
			},
			[split(), leaf("code", end, { parent: "build" })],
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		for (const name of ["api", "web", "docs"]) assert.equal(await readFile(workspace(task.id, `${name}.txt`), "utf8"), name);
		assert.ok(!existsSync(`${workspace(task.id)}.branches/1`), "the copies are gone after a clean merge");
		const patch = await world.engine.readPatch(task.id);
		assert.ok(patch.includes("+api") && patch.includes("+web") && patch.includes("+docs"));

		const runs = world.store.list("stageRun", task.id);
		const code = runs.filter((run) => run.stage === "code");
		assert.deepEqual(code.map((run) => run.part).sort(), ["api", "docs", "web"]);
		assert.deepEqual(code.map((run) => run.visit), [2, 2, 2]);
		assert.equal(new Set(code.map((run) => run.conversationId)).size, 3);
		for (const run of code) assert.equal(run.output, `built ${run.part}, saw ${run.part}.txt`);
		assert.equal(runs.find((run) => run.stage === "ship")!.visit, 3);
		// The next stage gets one report made of all parts, and every token is counted once.
		assert.ok(model.requests.some(({ last }) => last.includes("Do ship") && last.includes("### api\nbuilt api") && last.includes("### docs\nbuilt docs")));
		assert.equal(task.tokens, model.requests.length * 120);
		assert.equal(runs.reduce((sum, run) => sum + run.tokens, 0), task.tokens);
	});

	test("branches: fixed stages run side by side, each with the stages that follow it", async (t) => {
		const meet = meeting(2);
		const { world, ended } = await setup(
			t,
			async ({ last }) => {
				if (last.includes("Do server") || last.includes("Do client")) await meet();
				return "ok";
			},
			[
				{ name: "build", worker: "lead", gates: [], to: [{ stage: "ship" }], start: [{ stage: "server", when: "always" }, { stage: "client", when: "always" }], parallel: { mode: "branches" } },
				leaf("server", [{ stage: "migrate" }], { parent: "build" }),
				leaf("migrate", end, { parent: "build" }),
				leaf("client", end, { parent: "build" }),
			],
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		const at = Object.fromEntries(world.store.list("stageRun", task.id).map((run) => [run.stage, [run.branch, run.visit]]));
		assert.deepEqual(at, { build: [undefined, 1], server: ["1-1", 2], client: ["1-2", 2], migrate: ["1-1", 3], ship: [undefined, 4] });
	});

	test("parts that clash go back to the stage's worker, which sees both sides", async (t) => {
		const { world, ended, workspace, model } = await setup(
			t,
			({ last, toolResults }) => {
				if (isSplit(last)) return parts("one", "two");
				if (last.includes("Automatic checks failed")) return toolResults.length === 0 ? write("same.txt", "one and two\n") : "Combined them.";
				const part = partIn(last);
				return part && toolResults.length === 0 ? write("same.txt", `${part}\n`) : "ok";
			},
			[split(), leaf("code", end, { parent: "build" })],
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		assert.equal(await readFile(workspace(task.id, "same.txt"), "utf8"), "one and two\n");
		assert.ok(!existsSync(`${workspace(task.id)}.branches`), "the copies are gone once the task is done");
		const checks = world.store.list("check", task.id);
		assert.deepEqual(checks.map((check) => [check.validator, check.outcome]), [["merge conflicts", "fail"], ["merge conflicts", "pass"]]);
		assert.match(checks[0]!.output, /^- same\.txt \(clash when part 2 came in/m);
		const fix = model.requests.find(({ last }) => last.includes("Automatic checks failed"))!;
		assert.match(fix.system, /You are lead/);
		assert.match(world.store.list("stageRun", task.id)[0]!.output!, /### two\nok[\s\S]*### After merging\nCombined them\./);
	});

	test("conflict markers that stay stop the work and ask the person", async (t) => {
		const { world, until } = await setup(
			t,
			({ last, toolResults }) => (isSplit(last) ? parts("one", "two") : partIn(last) && toolResults.length === 0 ? write("same.txt", `${partIn(last)}\n`) : "Looks fine to me."),
			[split(), leaf("code", end, { parent: "build" })],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the question", () => world.store.list("gate", id)[0]);
		assert.equal(gate.name, "checks");
		assert.match(gate.context, /same\.txt/);
	});

	test("a question in one branch leaves the others working, survives a restart, and its answer reaches that branch", async (t) => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		const { world, ended, until, open, close, model } = await setup(
			t,
			async ({ last }) => {
				if (isSplit(last)) return parts("asks", "works");
				if (last.includes("The person in charge says")) return "answered";
				if (partIn(last) === "asks") return "BLOCKED: which colour?";
				if (partIn(last) === "works") await held;
				return "ok";
			},
			[split(), leaf("code", end, { parent: "build" })],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the question", () => world.store.list("gate", id)[0]);
		assert.equal(world.store.get("task", id)!.status, "running", "the other branch still works");
		release();
		await until("the other branch", () => world.store.get("task", id)!.status === "waiting");
		await close();
		await open();
		await world.engine.answer(gate.id, "green");
		assert.equal((await ended(id)).status, "done");
		assert.ok(model.requests.some(({ last }) => last.includes("The person in charge says: green")));
		assert.equal(model.requests.filter(({ last }) => partIn(last) === "works").length, 1, "finished branches do not run again");
	});

	test("a restart in the middle of the branches loses and repeats nothing that was finished", async (t) => {
		let restarted = false;
		const { world, ended, until, open, close, workspace } = await setup(
			t,
			async ({ last, toolResults }) => {
				if (isSplit(last)) return parts("one", "two");
				const part = partIn(last);
				if (!part) return "ok";
				if (toolResults.length === 0) return write(`${part}.txt`, part);
				if (!restarted) await new Promise((resolve) => setTimeout(resolve, 300_000).unref());
				return "ok";
			},
			[split(), leaf("code", end, { parent: "build" })],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		await until("both files", () => existsSync(`${workspace(id)}.branches/1/1/one.txt`) && existsSync(`${workspace(id)}.branches/1/2/two.txt`));
		await close();
		restarted = true;
		await open();
		assert.equal((await ended(id)).status, "done");
		assert.equal(await readFile(workspace(id, "one.txt"), "utf8"), "one");
		assert.equal(await readFile(workspace(id, "two.txt"), "utf8"), "two");
		assert.equal(world.store.list("stageRun", id).length, 4);
	});

	test("a part that fails ends the task, says which, stops the others and keeps what was done", async (t) => {
		const { world, ended } = await setup(
			t,
			async ({ last, toolResults }) => {
				if (isSplit(last)) return parts("good", "bad");
				if (toolResults.length === 0) return partIn(last) === "good" ? write("good.txt", "good\n") : { tool: "bash", args: { command: "sleep 1" } };
				if (partIn(last) === "bad") return "BLOCKED: no";
				await new Promise((resolve) => setTimeout(resolve, 300_000).unref());
				return "never";
			},
			[split(), leaf("code", end, { parent: "build" })],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		for (;;) {
			const gate = world.store.list("gate", id)[0];
			if (gate) {
				await world.engine.answer(gate.id, "stop");
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		const task = await ended(id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, /The part "bad" failed: Stopped by you/);
		assert.deepEqual(Object.fromEntries(world.store.list("stageRun", id).map((run) => [run.part ?? run.stage, run.status])), { build: "failed", good: "cancelled", bad: "failed" });
		assert.match(await world.engine.readPatch(id), /\+good/);
	});

	test("cancelling stops every branch", async (t) => {
		const meet = meeting(2);
		let working = false;
		const { world, until } = await setup(
			t,
			async ({ last }) => {
				if (isSplit(last)) return parts("one", "two");
				await meet();
				working = true;
				await new Promise((resolve) => setTimeout(resolve, 300_000).unref());
				return "never";
			},
			[split(), leaf("code", end, { parent: "build" })],
		);
		const { id } = world.engine.create({ prompt: "Go" });
		await until("both to work", () => working);
		assert.equal((await world.engine.cancel(id)).status, "cancelled");
		assert.ok(world.store.list("stageRun", id).every((run) => run.status === "cancelled"));
	});

	test("parallel stages nest", async (t) => {
		const { world, ended, workspace } = await setup(
			t,
			({ last, toolResults }) => {
				if (isSplit(last)) return last.includes("# Stage: inner") ? parts(`${partIn(last)}1`, `${partIn(last)}2`) : parts("a", "b");
				const part = /Do only this part: (\w+)/.exec(last)?.[1];
				return part && toolResults.length === 0 ? write(`${part}.txt`, part) : "ok";
			},
			[
				{ ...split(), start: [{ stage: "inner" }] },
				{ name: "inner", worker: "builder", parent: "build", gates: [], to: end, start: [{ stage: "code" }], parallel: { mode: "split", maxParts: 2 } },
				leaf("code", end, { parent: "inner" }),
			],
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		for (const name of ["a1", "a2", "b1", "b2"]) assert.equal(await readFile(workspace(task.id, `${name}.txt`), "utf8"), name);
		const code = world.store.list("stageRun", task.id).filter((run) => run.stage === "code");
		assert.deepEqual(code.map((run) => run.branch).sort(), ["1-1.2-1", "1-1.2-2", "1-2.2-1", "1-2.2-2"]);
	});

	test("a later stage sends the work round again: the second division starts from the merged result", async (t) => {
		let shipped = 0;
		const { world, ended, workspace, model } = await setup(
			t,
			({ last, toolResults }) => {
				if (last.startsWith("Decide where")) return shipped < 2 ? '{"to":"build","why":"line two is missing"}' : '{"to":"end","why":"good"}';
				if (isSplit(last)) return parts("one", "two");
				const part = partIn(last);
				if (!part) return `shipped ${++shipped}`;
				return toolResults.length === 0 ? { tool: "bash", args: { command: `echo line >> ${part}.txt` } } : "ok";
			},
			[split(), leaf("code", end, { parent: "build" }), leaf("ship", [{ stage: "build", when: "Something is missing" }, { stage: "end", when: "It is good" }], { worker: "foreman" })],
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		assert.equal(await readFile(workspace(task.id, "one.txt"), "utf8"), "line\nline\n");
		assert.deepEqual(world.store.list("stageRun", task.id).filter((run) => run.stage !== "code").map((run) => [run.stage, run.visit]), [["build", 1], ["ship", 3], ["build", 4], ["ship", 6]]);
		assert.ok(model.requests.some(({ last }) => isSplit(last) && last.includes("line two is missing")), "the split knows why it runs again");
	});

	test("a worker that cannot divide the work is asked again, then the task fails", async (t) => {
		const { world, ended, model } = await setup(t, () => parts("a", "b", "c"), [split(2), leaf("code", end, { parent: "build" })]);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "failed");
		assert.match(task.result!, /did not divide the work/);
		assert.equal(model.requests.length, 3);
	});
});
