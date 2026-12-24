import assert from "node:assert/strict";
import { crew } from "../test/support/crew.ts";
import { connect, startServer, until } from "./server.ts";

const { reply } = crew();
let held = false;
let killed = false;
const server = await startServer(async (request) => {
	// The first parts hang, so the process dies while several models are answering.
	if (request.last.includes("# Stage: Code") && !killed) {
		held = true;
		await new Promise(() => undefined);
	}
	return reply(request);
});
try {
	let call = await connect(await server.start());
	const { id } = await call("POST", "/api/tasks", { prompt: "Make out.txt" });
	await until("the build to start", async () => held);
	await server.stop("SIGKILL");
	killed = true;

	call = await connect(await server.start());
	const gate = await until("the question after the restart", async () => (await call("GET", "/api/overview")).openGates[0], 30_000);

	// And once more while everything waits for the person.
	await server.stop("SIGKILL");
	call = await connect(await server.start());
	await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept" });
	const detail = await until("the end", async () => {
		const view = await call("GET", `/api/tasks/${id}`);
		return view.task.finishedAt && view;
	});
	assert.equal(detail.task.status, "done", detail.task.result);
	assert.deepEqual(detail.stageRuns.map((run: { stage: string }) => run.stage), ["plan", "build", "code", "code", "review", "build", "code", "code", "review", "handoff"]);
	assert.equal(server.model.requests.filter((request) => request.last.includes("# Stage: Plan")).length, 1, "the finished plan ran again");
	assert.equal(detail.gates.length, 1);
	assert.equal(detail.hasPatch, true);
	console.log("Killed twice, finished once.");
} finally {
	await server.cleanup();
}
process.exit(0);
