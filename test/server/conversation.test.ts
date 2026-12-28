import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { startApp } from "../support/app.ts";
import type { FakeReply, FakeRequest } from "../support/fake-model.ts";

const simple = async (root: string) => {
	const path = join(root, "factory.yaml");
	const manifest = parse(await readFile(path, "utf8"));
	manifest.blueprint = {
		worker: "foreman",
		start: { to: "build" },
		stages: {
			build: {
				displayName: "Build",
				worker: "builder",
				outputs: "What changed and how it was checked.",
				prompt: { file: "stages/build.md" },
				gates: { accept: { prompt: "Is this work finished?", outputs: "'accept' to finish, or what still needs to change" } },
				to: "end",
			},
		},
	};
	await writeFile(path, stringify(manifest));
	await rm(join(root, "x-tinkerworks"), { recursive: true, force: true });
};

function defer() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

const flow = (options: { holdFirst?: boolean } = {}) => {
	const held = defer();
	let first = true;
	const reply = async ({ last, toolResults }: FakeRequest): Promise<FakeReply> => {
		if (last.includes("# Rubric")) return '{"why":"ok","label":"none"}';
		if (last.includes("Message from a person")) return "Built with your note.";
		if (last.includes("# Stage: Build")) {
			if (options.holdFirst && first) {
				first = false;
				await held.promise;
				return toolResults.length > 0 ? "Built." : { tool: "write", args: { path: "out.txt", content: "hello\n" } };
			}
			return toolResults.length > 0 ? "Built." : { tool: "write", args: { path: "out.txt", content: "hello\n" } };
		}
		return "ok";
	};
	return { reply, held };
};

async function start(t: TestContext, options: { holdFirst?: boolean } = {}) {
	const script = flow(options);
	return { ...(await startApp(t, script.reply, simple)), held: script.held };
}

describe("conversation routes", { concurrency: true }, () => {
	test("gate snapshot downloads, and review comments travel with the answer", async (t) => {
		const { app, call, until } = await start(t);
		const { data: task } = await call("POST", "/api/tasks", { prompt: "Say hello" });
		const gate = await until("the accept gate", async () => (await call("GET", `/api/tasks/${task.id}`)).data.gates.find((item: { status: string }) => item.status === "open"));
		assert.equal(gate.hasPatch, true);
		const patch = await call("GET", `/api/gates/${gate.id}/patch`);
		assert.equal(patch.status, 200);
		assert.match(patch.headers.get("content-type")!, /text\/x-patch/);
		assert.match(patch.data, /\+\+\+ b\/out\.txt/);

		const comment = await call("POST", `/api/tasks/${task.id}/comments`, { body: "Looks good, ship it", anchor: { kind: "task" } });
		assert.equal(comment.status, 201);
		const answered = await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept", commentIds: [comment.data.id] });
		assert.equal(answered.status, 200);
		assert.equal(answered.data.status, "answered");
		assert.deepEqual(answered.data.answeredBy, { id: "owner", name: "Owner" });
		assert.match(answered.data.feedback, /Owner on task/);
		assert.match(answered.data.feedback, /Looks good, ship it/);
		const discussion = await call("GET", `/api/tasks/${task.id}/discussion`);
		assert.equal(discussion.data.comments[0].sentWith, gate.id);
		await until("the task to end", async () => (await call("GET", `/api/tasks/${task.id}`)).data.task.finishedAt);
		assert.equal(app.store.get("task", task.id)!.status, "done");
	});

	test("messages need a working agent, are stored and shown, and trace lists the run", async (t) => {
		const { app, call, until, model, held } = await start(t, { holdFirst: true });
		app.engine.setPaused(true);
		const { data: task } = await call("POST", "/api/tasks", { prompt: "Say hello" });
		const idle = await call("POST", `/api/tasks/${task.id}/message`, { text: "hello" });
		assert.equal(idle.status, 409);
		assert.match(idle.data.error, /No agent is working/);
		app.engine.setPaused(false);

		const run = await until("the build to be held", async () => {
			if (model.requests.length === 0) return undefined;
			const detail = (await call("GET", `/api/tasks/${task.id}`)).data;
			return detail.stageRuns.find((item: { stage: string; status: string }) => item.stage === "build" && item.status === "working");
		});
		assert.equal((await call("POST", "/api/tasks/" + task.id + "/message", { text: "" })).status, 400);
		assert.equal((await call("POST", "/api/tasks/" + task.id + "/message", { text: "x".repeat(8001) })).status, 400);
		const sent = await call("POST", `/api/tasks/${task.id}/message`, { text: "Please check the tests", stageRunId: run.id });
		assert.equal(sent.status, 201);
		assert.equal(sent.data.taskId, task.id);
		assert.equal(sent.data.stageRunId, run.id);
		assert.equal(sent.data.text, "Please check the tests");
		assert.deepEqual(sent.data.by, { id: "owner", name: "Owner" });
		held.release();

		const gate = await until("the accept gate", async () => (await call("GET", `/api/tasks/${task.id}`)).data.gates.find((item: { status: string }) => item.status === "open"));
		assert.ok(gate);
		const [discussion, people, transcript, trace] = await Promise.all([
			call("GET", `/api/tasks/${task.id}/discussion`),
			call("GET", "/api/people"),
			call("GET", `/api/stage-runs/${run.id}/transcript`),
			call("GET", `/api/stage-runs/${run.id}/trace`),
		]);
		assert.equal(discussion.data.messages[0].text, "Please check the tests");
		assert.ok(people.data.activity.some((item: { action: string }) => item.action === "messaged a worker"));
		assert.ok(transcript.data.some((item: { role: string; text: string }) => item.role === "user" && item.text.includes("Message from a person (Owner):") && item.text.includes("Please check the tests")));
		const models = trace.data.filter((item: { kind: string }) => item.kind === "model");
		assert.ok(models.length >= 2);
		for (const item of models) {
			assert.equal(typeof item.inputTokens, "number");
			assert.equal(typeof item.outputTokens, "number");
			assert.equal(typeof item.cachedTokens, "number");
			assert.equal(typeof item.costUsd, "number");
		}
		const write = trace.data.find((item: { kind: string; name: string }) => item.kind === "tool" && item.name === "write");
		assert.ok(write);
		assert.match(write.detail, /out\.txt/);
		assert.equal(typeof write.durationMs, "number");
		assert.equal((await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept" })).status, 200);
		await until("the task to end", async () => (await call("GET", `/api/tasks/${task.id}`)).data.task.finishedAt);
		const after = await call("POST", `/api/tasks/${task.id}/message`, { text: "too late" });
		assert.equal(after.status, 409);
		assert.equal((await call("GET", "/api/stage-runs/none/trace")).status, 404);
	});
});
