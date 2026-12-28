import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { Factory, StageRun, StageSpec, Task, TaskMessage } from "../../src/contracts.ts";
import { startEngine, testFactory } from "../support/engine.ts";
import type { FakeReply, FakeRequest } from "../support/fake-model.ts";

const stage = (name: string, worker: string, to: StageSpec["to"], more: Partial<StageSpec> = {}): StageSpec => ({ name, worker, prompt: `Do ${name}`, gates: [], to, ...more });

const makeFactory = (url: string, stages: StageSpec[], more: Partial<Factory> = {}): Factory =>
	testFactory(url, { start: stages[0]!.name, stages, workers: { foreman: "foreman", builder: "implement" }, maxStageVisits: 8 }, more);

const setup = (t: TestContext, reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>, build: (url: string) => Factory, more: { redact?: (text: string) => string } = {}) =>
	startEngine(t, reply, build, { dirPrefix: "tw-messages-", timeoutMs: 15_000, stopWhenIdle: true, ...more });

const by = { id: "person-1", name: "Ada" };

function defer() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

describe("messages and traces", { concurrency: true }, () => {
	test("an idle task refuses a message, validates its text, and create records who added it", async (t) => {
		const { world } = await setup(t, () => "ok", (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		world.engine.setPaused(true);
		const task = world.engine.create({ prompt: "Go", createdBy: by });
		assert.deepEqual(task.createdBy, by);
		const status = (error: unknown) => (error as { status?: number }).status;
		await assert.rejects(world.engine.message(task.id, "hello", by), (error) => status(error) === 409 && /No agent is working/.test(String(error)));
		await assert.rejects(world.engine.message(task.id, "", by), (error) => status(error) === 400);
		await assert.rejects(world.engine.message(task.id, "x".repeat(8001), by), (error) => status(error) === 400 && /8000/.test(String(error)));
		assert.equal(world.store.list("message", task.id).length, 0, "a refused message leaves no record");
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
	});


	test("a message steers a working agent by name, is stored, and leaves the engine's wait intact", async (t) => {
		const held = defer();
		let first = true;
		const { world, ended, until, model } = await setup(
			t,
			async ({ last, toolResults }): Promise<FakeReply> => {
				if (last.includes("Message from a person")) return "Acknowledged the note";
				if (first) {
					first = false;
					await held.promise;
					return { tool: "write", args: { path: "hello.txt", content: "hi\n" } };
				}
				if (last.includes("Do build") || toolResults.length > 0) return "initial";
				return "ok";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const run = await until("the agent to start working", () => model.requests.length > 0 && world.store.list("stageRun", id).find((item) => item.status === "working" && item.conversationId));
		const sent = await world.engine.message(id, "Please check the tests too", by);
		assert.equal(sent.taskId, id);
		assert.equal(sent.stageRunId, run.id);
		assert.deepEqual(sent.by, by);
		assert.equal(sent.text, "Please check the tests too");
		assert.equal(world.store.list("message", id).length, 1);
		held.release();
		const task = await ended(id);
		assert.equal(task.status, "done", task.result);
		assert.equal(task.result, "Acknowledged the note");
		const steered = model.requests.find((request) => request.last.includes("Message from a person (Ada):"));
		assert.ok(steered, "the worker was given the message");
		assert.match(steered.last, /Please check the tests too/);
		const transcript = await world.engine.transcript(run.id);
		assert.ok(transcript.some((item) => item.role === "user" && item.text.includes("Message from a person (Ada):") && item.text.includes("Please check the tests too")));
		assert.ok(transcript.some((item) => item.role === "assistant" && item.text.includes("Acknowledged the note")));
	});

	test("several working agents need the stage visit named", async (t) => {
		const server = defer();
		const client = defer();
		const started = { server: false, client: false };
		const { world, ended, until, model } = await setup(
			t,
			async ({ last }): Promise<FakeReply> => {
				if (last.includes("Message from a person")) return "steered";
				if (last.includes("Do server")) {
					if (!started.server) {
						started.server = true;
						await server.promise;
					}
					return "server ok";
				}
				if (last.includes("Do client")) {
					if (!started.client) {
						started.client = true;
						await client.promise;
					}
					return "client ok";
				}
				return "ok";
			},
			(url) =>
				testFactory(
					url,
					{
						start: "build",
						stages: [
							{ name: "build", worker: "foreman", gates: [], to: [{ stage: "end" }], start: [{ stage: "server" }, { stage: "client" }], parallel: { mode: "branches" } },
							stage("server", "builder", [{ stage: "end" }], { parent: "build" }),
							stage("client", "builder", [{ stage: "end" }], { parent: "build" }),
						],
						workers: { foreman: "foreman", builder: "implement" },
						maxStageVisits: 8,
					},
				),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const working = await until("both branches to be working", () => {
			const runs = world.store.list("stageRun", id).filter((run) => run.status === "working" && run.conversationId);
			return model.requests.length >= 2 && runs.length === 2 && runs.map((run) => run.stage).sort().join(",") === "client,server" && runs;
		});
		const status = (error: unknown) => (error as { status?: number }).status;
		await assert.rejects(world.engine.message(id, "hello", by), (error) => status(error) === 409 && /Several agents are working/.test(String(error)));
		const target = working.find((run) => run.stage === "server")!;
		const sent = await world.engine.message(id, "for the server only", by, target.id);
		assert.equal(sent.stageRunId, target.id);
		server.release();
		client.release();
		const task = await ended(id);
		assert.equal(task.status, "done", task.result);
	});

	test("trace lists model spend and redacted tool calls with only recorded durations", async (t) => {
		let calls = 0;
		const { world, ended, model } = await setup(
			t,
			({ toolResults }): FakeReply => {
				calls++;
				if (calls === 1) return { tool: "write", args: { path: "s.txt", content: "TOPSECRET value" } };
				if (calls === 2) return { tool: "bash", args: { command: "exit 1" } };
				return "done";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
			{ redact: (text) => text.replaceAll("TOPSECRET", "[secret]") },
		);
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		assert.equal(task.status, "done", task.result);
		const run = world.store.list("stageRun", task.id)[0]!;
		const trace = await world.engine.trace(run.id);
		const models = trace.filter((item) => item.kind === "model");
		assert.equal(models.length, model.requests.length);
		for (const item of models) {
			assert.equal(typeof item.inputTokens, "number");
			assert.equal(typeof item.outputTokens, "number");
			assert.equal(typeof item.cachedTokens, "number");
			assert.equal(typeof item.costUsd, "number");
			assert.equal(typeof item.startedAt, "number");
		}
		const write = trace.find((item) => item.kind === "tool" && item.name === "write")!;
		assert.ok(write);
		assert.match(write.detail!, /s\.txt/);
		assert.doesNotMatch(write.detail!, /TOPSECRET/);
		assert.match(write.detail!, /\[secret\]/);
		assert.equal(typeof write.durationMs, "number");
		assert.equal(write.isError, false);
		const bash = trace.find((item) => item.kind === "tool" && item.name === "bash")!;
		assert.equal(bash.isError, true);
		assert.equal(typeof bash.durationMs, "number");
	});

	test("a named visit that is no longer working is refused, never replaced by another visit of the same worker", async (t) => {
		const { world } = await setup(t, () => "ok", (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		world.engine.setPaused(true);
		const task: Task = world.store.put("task", {
			id: "seeded", title: "Seeded", prompt: "Go", source: "user", status: "running",
			factoryRevision: "r1", createdAt: 1, costUsd: 0, tokens: 0,
		});
		const run = (id: string, status: StageRun["status"], conversationId: string): StageRun =>
			world.store.put("stageRun", { id, taskId: task.id, visit: 1, stage: "build", worker: "builder", status, attempts: 1, startedAt: 1, waitMs: 0, costUsd: 0, tokens: 0, conversationId });
		const old = run("seeded.1", "done", "999");
		run("seeded.2", "working", "999");
		const status = (error: unknown) => (error as { status?: number }).status;
		await assert.rejects(world.engine.message(task.id, "for the old visit", by, old.id), (error) => status(error) === 409);
		// A visit that stops between the lookup and the submit is caught too, and the refused message leaves no record.
		const live = run("seeded.3", "working", "999");
		let flipped = false;
		const off = world.store.onChange(({ kind, record }) => {
			if (kind === "message" && !flipped) {
				flipped = true;
				world.store.patch("stageRun", live.id, { status: "done" });
			}
		});
		await assert.rejects(world.engine.message(task.id, "too late", by, live.id), (error) => status(error) === 409);
		off();
		assert.equal(world.store.list("message", task.id).length, 0);
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
	});

	test("a pending message for a working visit is sent after a restart, and one already delivered is not sent twice", async (t) => {
		const held = defer();
		let first = true;
		let seen = 0;
		const { world, ended, until, open, close, model } = await setup(
			t,
			async ({ last }): Promise<FakeReply> => {
				if (last.includes("Message from a person")) {
					seen++;
					return "Acknowledged";
				}
				if (first) {
					first = false;
					await held.promise;
					return "initial";
				}
				return "ok";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const run = await until("the agent to start working", () => model.requests.length > 0 && world.store.list("stageRun", id).find((item) => item.status === "working" && item.conversationId));
		// A stop after storing the message but before submitting it leaves only the message and its pending mark.
		const pending: TaskMessage = {
			id: "m-pending", taskId: id, stageRunId: run.id, by: { id: "person-1", name: "Ada" },
			text: "Do not lose this note", at: Date.now(),
		};
		world.store.put("message", pending);
		world.store.put("flag", { id: `message-pending:${pending.id}`, on: true });
		await close();
		await open();
		held.release();
		assert.equal((await ended(id)).status, "done");
		assert.ok(seen >= 1, "the worker was given the pending message");
		assert.ok(model.requests.some(({ last }) => last.includes("Do not lose this note")));
		assert.equal(world.store.list("message", id).length, 1);
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);

		// A stop after delivery but before clearing the pending mark must not deliver it a second time.
		const delivered = world.store.list("message", id)[0]!;
		const before = seen;
		world.store.put("flag", { id: `message-pending:${delivered.id}`, on: true });
		await close();
		await open();
		await until("nothing more to do", () => world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length === 0);
		assert.equal(seen, before, "the delivered message was not sent again");
		assert.equal(world.store.get("message", delivered.id)?.text, delivered.text);
	});

	test("a pending message whose visit is no longer working is removed at the next start", async (t) => {
		const { world, ended, open, close } = await setup(t, () => "ok", (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		const task = await ended(world.engine.create({ prompt: "Go" }).id);
		const run = world.store.list("stageRun", task.id)[0]!;
		const pending: TaskMessage = {
			id: "m-stale", taskId: task.id, stageRunId: run.id, by: { id: "person-1", name: "Ada" },
			text: "Too late", at: Date.now(),
		};
		world.store.put("message", pending);
		world.store.put("flag", { id: `message-pending:${pending.id}`, on: true });
		await close();
		await open();
		assert.equal(world.store.get("message", pending.id), undefined);
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
	});

	test("a message writes its pending flag first and removes the message before the flag on failure, and a lone flag is cleared", async (t) => {
		const { world, open, close } = await setup(t, () => "ok", (url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]));
		world.engine.setPaused(true);
		const task: Task = world.store.put("task", {
			id: "seeded-order", title: "Seeded", prompt: "Go", source: "user", status: "running",
			factoryRevision: "r1", createdAt: 1, costUsd: 0, tokens: 0,
		});
		const run = world.store.put("stageRun", {
			id: "seeded-order.1", taskId: task.id, visit: 1, stage: "build", worker: "builder", status: "working",
			attempts: 1, startedAt: 1, waitMs: 0, costUsd: 0, tokens: 0, conversationId: "999",
		});
		const changes: string[] = [];
		let flipped = false;
		const off = world.store.onChange(({ kind, record }) => {
			if (kind === "flag" && record.id.startsWith("message-pending:")) changes.push(`flag:${world.store.get("flag", record.id) ? "set" : "cleared"}`);
			if (kind === "message" && record.taskId === task.id) {
				changes.push(`message:${world.store.get("message", record.id) ? "set" : "removed"}`);
				if (!flipped) {
					flipped = true;
					world.store.patch("stageRun", run.id, { status: "done" });
				}
			}
		});
		const status = (error: unknown) => (error as { status?: number }).status;
		await assert.rejects(world.engine.message(task.id, "too late", by), (error) => status(error) === 409);
		off();
		assert.deepEqual(changes, ["flag:set", "message:set", "message:removed", "flag:cleared"]);
		assert.equal(world.store.list("message", task.id).length, 0);
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);

		world.store.put("flag", { id: "message-pending:ghost", on: true });
		await close();
		await open();
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
	});

	test("a pending message whose durable submission was withdrawn is removed at the next start", async (t) => {
		const held = defer();
		let first = true;
		const { world, until, open, close } = await setup(
			t,
			async (): Promise<FakeReply> => {
				if (first) {
					first = false;
					await held.promise;
					return { status: 400, error: "bad request" };
				}
				return "ok";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const run = await until("the agent to start working", () => world.store.list("stageRun", id).find((item) => item.status === "working" && item.conversationId));
		const sent = await world.engine.message(id, "Do not keep this", by, run.id);
		held.release();
		await until("task to end", () => {
			const task = world.store.get("task", id)!;
			return task.finishedAt !== undefined && task;
		});
		world.store.put("flag", { id: `message-pending:${sent.id}`, on: true });
		await close();
		await open();
		assert.equal(world.store.get("message", sent.id), undefined);
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
	});

	test("a pending message the agent was given stays, even when its run failed before an answer", async (t) => {
		const held = defer();
		let given = false;
		const { world, until, open, close, model } = await setup(
			t,
			async ({ last }): Promise<FakeReply> => {
				if (last.includes("Message from a person")) {
					given = true;
					return { status: 400, error: "bad request" };
				}
				await held.promise;
				return "initial";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const run = await until("the agent to start working", () => model.requests.length > 0 && world.store.list("stageRun", id).find((item) => item.status === "working" && item.conversationId));
		const sent = await world.engine.message(id, "You did get this", by, run.id);
		held.release();
		await until("task to end", () => world.store.get("task", id)!.finishedAt !== undefined);
		assert.equal(given, true, "the model saw the message");
		world.store.put("flag", { id: `message-pending:${sent.id}`, on: true });
		await close();
		await open();
		assert.equal(world.store.get("message", sent.id)?.text, "You did get this");
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
	});

	test("a pending message still queued for a working visit is kept across a restart", async (t) => {
		const held = defer();
		let first = true;
		const { world, ended, until, open, close, model } = await setup(
			t,
			async ({ last }): Promise<FakeReply> => {
				if (last.includes("Message from a person")) return "Acknowledged";
				if (first) {
					first = false;
					await held.promise;
					return "initial";
				}
				return "ok";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const run = await until("the agent to start working", () => model.requests.length > 0 && world.store.list("stageRun", id).find((item) => item.status === "working" && item.conversationId));
		const sent = await world.engine.message(id, "Keep this queued", by, run.id);
		world.store.put("flag", { id: `message-pending:${sent.id}`, on: true });
		await close();
		await open();
		assert.equal(world.store.get("message", sent.id)?.text, "Keep this queued");
		assert.ok(world.store.get("flag", `message-pending:${sent.id}`), "the pending flag stays while the submission is queued");
		held.release();
		assert.equal((await ended(id)).status, "done");
	});

	test("a pending message still queued for a stopped visit is withdrawn and removed at the next start", async (t) => {
		const held = defer();
		let first = true;
		const { world, until, open, close, model } = await setup(
			t,
			async (): Promise<FakeReply> => {
				if (first) {
					first = false;
					await held.promise;
				}
				return "ok";
			},
			(url) => makeFactory(url, [stage("build", "builder", [{ stage: "end" }])]),
		);
		const { id } = world.engine.create({ prompt: "Go" });
		const run = await until("the agent to start working", () => model.requests.length > 0 && world.store.list("stageRun", id).find((item) => item.status === "working" && item.conversationId));
		const sent = await world.engine.message(id, "Withdraw this queued note", by, run.id);
		world.store.put("flag", { id: `message-pending:${sent.id}`, on: true });
		world.store.patch("stageRun", run.id, { status: "done" });
		await close();
		await open();
		assert.equal(world.store.get("message", sent.id), undefined);
		assert.equal(world.store.list("flag").filter((flag) => flag.id.startsWith("message-pending:")).length, 0);
		held.release();
	});
});
