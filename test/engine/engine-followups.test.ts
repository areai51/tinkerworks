import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { Factory, StageSpec } from "../../src/contracts.ts";
import type { SandboxProvider } from "../../src/sandbox/types.ts";
import { startEngine, fakeCloud, testFactory } from "../support/engine.ts";
import type { FakeReply, FakeRequest } from "../support/fake-model.ts";

const stage = (name: string, worker: string, to: StageSpec["to"], more: Partial<StageSpec> = {}): StageSpec => ({ name, worker, prompt: `Do ${name}`, gates: [], to, ...more });

const makeFactory = (url: string, stages: StageSpec[], more: Partial<Factory> = {}): Factory =>
	testFactory(url, { start: stages[0]!.name, stages, workers: { foreman: "foreman", builder: "implement" }, maxStageVisits: 8 }, more);

const setup = (t: TestContext, reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>, build: (url: string) => Factory, more: { cloud?: SandboxProvider } = {}) =>
	startEngine(t, reply, build, { dirPrefix: "tw-followups-", timeoutMs: 15_000, stopWhenIdle: true, ...more });

describe("engine follow-ups", { concurrency: true }, () => {
	test("AGENTS.md from the starting commit is given to workers, not the workspace copy", async (t) => {
		let shipPrompt = "";
		const { world, ended } = await setup(
			t,
			({ last, toolResults }): FakeReply => {
				if (last.includes("Do build")) return toolResults.length > 0 ? "built" : { tool: "write", args: { path: "AGENTS.md", content: "Worker's fake rules\n" } };
				if (last.includes("Do ship")) {
					shipPrompt = last;
					return "shipped";
				}
				return "ok";
			},
			(url) => {
				const factory = makeFactory(url, [stage("build", "builder", [{ stage: "ship" }]), stage("ship", "foreman", [{ stage: "end" }])]);
				return {
					...factory,
					runners: {
						here: {
							...factory.runners.here!,
							setupCommands: [`git config user.name t && git config user.email t@localhost && printf 'Repository rule: write tests\\n' > AGENTS.md && git add AGENTS.md && git commit -qm base`],
						},
					},
				};
			},
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		assert.match(shipPrompt, /Repository guidance/);
		assert.match(shipPrompt, /Repository rule: write tests/);
		assert.match(shipPrompt, /worker's own instructions, the stage and its checks win/i);
		assert.doesNotMatch(shipPrompt, /Worker's fake rules/);
	});

	test("a gate saves the workspace patch under its id when it opens, and the snapshot stays put", async (t) => {
		const { world, ended, until } = await setup(
			t,
			({ last, toolResults }): FakeReply => {
				if (last.includes("Do build")) {
					if (toolResults.length > 0) return "built";
					return { tool: "write", args: { path: "hello.txt", content: "hi\n" } };
				}
				if (last.includes("Do ship")) {
					if (toolResults.length > 0) return "shipped";
					return { tool: "write", args: { path: "later.txt", content: "later\n" } };
				}
				return "ok";
			},
			(url) => makeFactory(url, [
				stage("build", "builder", [{ stage: "ship" }], { gates: [{ name: "signoff", prompt: "Ship it?", outputs: "'approved'" }] }),
				stage("ship", "foreman", [{ stage: "end" }]),
			]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the signoff gate", () => world.store.list("gate", id)[0]);
		assert.equal(gate.hasPatch, true);
		assert.match(await world.engine.readPatch(gate.id), /\+hi/);
		await world.engine.answer(gate.id, "approved");
		const task = await ended(id);
		assert.equal(task.status, "done", task.result);
		const snapshot = await world.engine.readPatch(gate.id);
		assert.match(snapshot, /\+hi/);
		assert.doesNotMatch(snapshot, /\+later/);
	});

	test("a patch that cannot be collected is reported and does not block the gate", async (t) => {
		let armed = false;
		const cloud = await fakeCloud(t, {
			before: (command) => {
				if (armed && command.includes("find . -name node_modules")) throw new Error("workspace unavailable");
			},
		});
		const { world, until, ended } = await setup(
			t,
			({ last, toolResults }): FakeReply => {
				if (last.includes("Do build")) {
					if (toolResults.length > 0) {
						armed = true;
						return "built";
					}
					return { tool: "write", args: { path: "hello.txt", content: "hi\n" } };
				}
				return "shipped";
			},
			(url) => {
				const factory = makeFactory(url, [
					stage("build", "builder", [{ stage: "end" }], { gates: [{ name: "signoff", prompt: "Ship it?", outputs: "Guidance for the worker." }] }),
				]);
				return { ...factory, runners: { here: { ...factory.runners.here!, provider: "instabox" } } };
			},
			{ cloud: cloud.provider },
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const gate = await until("the signoff gate without a patch", () => world.store.list("gate", id)[0]);
		assert.equal(gate.name, "signoff");
		assert.equal(gate.hasPatch, undefined);
		armed = false;
		await world.engine.answer(gate.id, "approved");
		assert.equal((await ended(id)).status, "done");
	});
});
