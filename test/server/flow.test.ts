import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { startApp } from "../support/app.ts";
import { crew, draft, GOOD_SCRIPT } from "../support/crew.ts";

describe("whole factory", { concurrency: true }, () => {
	test("plans, builds, is sent back by review, and ends once the person accepts", async (t) => {
		const { call, until } = await startApp(t, crew().reply);
		const { data: task } = await call("POST", "/api/tasks", { prompt: "Make out.txt" });
		const gate = await until("the acceptance gate", async () => (await call("GET", "/api/overview")).data.openGates[0]);
		assert.equal(gate.name, "accept");
		assert.equal((await call("GET", `/api/tasks/${task.id}`)).data.task.status, "waiting");
		assert.equal((await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept" })).status, 200);
		assert.equal((await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept" })).status, 409);
		const detail = await until("the end", async () => {
			const { data } = await call("GET", `/api/tasks/${task.id}`);
			return data.task.finishedAt && data;
		});
		assert.equal(detail.task.status, "done", detail.task.result);
		assert.deepEqual(detail.stageRuns.map((run: { stage: string }) => run.stage), ["plan", "build", "code", "code", "review", "build", "code", "code", "review", "handoff"]);
		assert.ok(detail.checks.length >= 4);
		assert.equal(detail.hasPatch, true);
		const patch = await call("GET", `/api/tasks/${task.id}/patch`);
		assert.match(patch.data, /\+\+\+ b\/notes\.txt/);
		assert.match(patch.data, /\+\+\+ b\/out\.txt\n@@.*\n\+clean/);
	});

	test("improves itself: repeated rework becomes a proven shadow check, which a person promotes, demotes or rejects", async (t) => {
		const { reply, drafts } = crew();
		// The first draft cannot tell its own examples apart; the second can.
		drafts.push(draft("exit 0\n"), draft(GOOD_SCRIPT));
		const { call, until, factoryRoot, model } = await startApp(t, reply);
		const accept = async () => {
			await call("POST", "/api/tasks", { prompt: "Make out.txt" });
			const gate = await until("a gate", async () => (await call("GET", "/api/overview")).data.openGates[0]);
			await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept" });
			await until("the end", async () => (await call("GET", "/api/overview")).data.tasks.every((task: { finishedAt?: number }) => task.finishedAt));
		};
		for (let i = 0; i < 3; i++) await accept();

		// Nobody asked for it: the loop starts by itself after the third task.
		const proposal = await until("a check in shadow", async () => (await call("GET", "/api/improve")).data.proposals.find((item: { status: string }) => item.status !== "drafting"));
		assert.equal(proposal.status, "shadow", proposal.error);
		assert.equal(proposal.findingId, "rework:code");
		assert.deepEqual([proposal.proof.goodPassed, proposal.proof.badFailed], [true, true]);
		assert.ok(model.requests.some((request) => request.last.startsWith("The check did not tell")));
		const validator = async () => (await call("GET", "/api/factory")).data.factory.validators["no-debug-print"];
		assert.equal((await validator()).mode, "shadow");
		assert.equal((await validator()).origin, "generated");

		// In shadow it records and stops nothing.
		await accept();
		const stats = (await call("GET", "/api/improve")).data.validators.find((item: { slug: string }) => item.slug === "no-debug-print");
		assert.ok(stats.fails >= 1);

		assert.equal((await call("POST", `/api/proposals/${proposal.id}/promote`)).data.status, "blocking");
		assert.equal((await validator()).mode, "blocking");
		assert.equal((await call("POST", "/api/validators/no-debug-print/mode", { mode: "shadow" })).data.mode, "shadow");
		assert.equal((await call("POST", `/api/proposals/${proposal.id}/reject`)).data.status, "rejected");
		assert.equal(await validator(), undefined);
		assert.ok(!existsSync(join(factoryRoot, "x-tinkerworks/validators/no-debug-print/check.sh")));
	});

	test("a check that never proves itself is kept out of the factory", async (t) => {
		const { reply, drafts } = crew();
		drafts.push("not json", draft("exit 0\n"), draft("exit 1\n"));
		const { app, call, until } = await startApp(t, reply);
		app.store.put("finding", { id: "rework:build", kind: "rework", subject: "build", title: "t", detail: "d", severity: 1, evidence: {}, taskIds: [], status: "open", firstSeen: 1, lastSeen: 1 });
		assert.equal((await call("POST", "/api/findings/rework:build/propose")).status, 202);
		const proposal = await until("the verdict", async () => (await call("GET", "/api/improve")).data.proposals.find((item: { status: string }) => item.status !== "drafting"));
		assert.equal(proposal.status, "unproven");
		assert.equal((await call("GET", "/api/factory")).data.factory.validators["no-debug-print"], undefined);
		assert.equal((await call("POST", `/api/proposals/${proposal.id}/promote`)).status, 409);
	});
});
