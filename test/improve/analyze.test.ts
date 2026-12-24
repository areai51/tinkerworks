import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckResult, Factory, Gate, StageRun, Task } from "../../src/contracts.ts";
import { type History, observe, reconcile, validatorStats } from "../../src/improve/analyze.ts";

const MIN = 60_000;
const factory = {
	blueprint: {
		worker: "foreman",
		start: [{ stage: "build" }],
		stages: Object.fromEntries(["build", "review", "ship"].map((name) => [name, { name, worker: name, prompt: "x", gates: [], to: [] }])),
	},
	workers: { build: { role: "implement" }, review: { role: "review" }, ship: { role: "foreman" } },
	validators: { lint: { slug: "lint", mode: "blocking" } },
} as unknown as Factory;

const task = (id: string): Task => ({ id, title: id, prompt: "", source: "user", status: "done", factoryRevision: "r", createdAt: 0, finishedAt: 100 * MIN, costUsd: 0, tokens: 0 });
const run = (taskId: string, visit: number, stage: string, minutes: number, more: Partial<StageRun> = {}): StageRun => ({
	id: `${taskId}.${visit}`, taskId, visit, stage, worker: stage, status: "done", attempts: 1, startedAt: visit * 100, finishedAt: visit * 100 + minutes * MIN + (more.waitMs ?? 0), waitMs: 0, costUsd: 0, tokens: 0, ...more,
});
const history = (more: Partial<History>): History => ({ tasks: ["a", "b", "c", "d"].map(task), runs: [], checks: [], scores: [], gates: [], ...more });
const each = <T>(make: (id: string) => T[]) => ["a", "b", "c", "d"].flatMap(make);
const kinds = (h: History) => observe(factory, h).map((finding) => finding.id);

test("a healthy factory has no findings, and neither has one with too little work", () => {
	const healthy = each((id) => [run(id, 1, "build", 2, { nextStage: "review" }), run(id, 2, "review", 2, { nextStage: "ship" }), run(id, 3, "ship", 2, { nextStage: "end" })]);
	assert.deepEqual(kinds(history({ runs: healthy })), []);
	assert.deepEqual(kinds(history({ runs: [run("a", 1, "build", 500, { attempts: 5 })] })), []);
});

test("names the slowest stage, and the one that waits for the person", () => {
	const runs = each((id) => [run(id, 1, "build", 30), run(id, 2, "ship", 1, { waitMs: 60 * MIN })]);
	assert.deepEqual(kinds(history({ runs })).sort(), ["human-bottleneck:ship", "slow-stage:build"]);
});

test("finds rework, and reviews that let through what is sent back later", () => {
	const runs = each((id) => [
		run(id, 1, "build", 1, { nextStage: "review" }),
		run(id, 2, "review", 1, { nextStage: "ship" }),
		run(id, 3, "ship", 1, { nextStage: "build" }),
		run(id, 4, "build", 1, { nextStage: "review" }),
		run(id, 5, "review", 1, { nextStage: "ship" }),
		run(id, 6, "ship", 1, { nextStage: "end" }),
	]);
	const found = kinds(history({ runs }));
	assert.ok(found.includes("rework:build"));
	assert.ok(found.includes("review-miss:review"));
});

test("a review that sends work back itself did its job", () => {
	const runs = each((id) => [run(id, 1, "build", 1, { nextStage: "review" }), run(id, 2, "review", 1, { nextStage: "build" }), run(id, 3, "build", 1, { nextStage: "review" }), run(id, 4, "review", 1, { nextStage: "end" })]);
	assert.ok(!kinds(history({ runs })).some((id) => id.startsWith("review-miss")));
});

test("counts a failure as a false alarm only when a person accepted the work", () => {
	const check = (id: string, attempt: number, outcome: CheckResult["outcome"]): CheckResult => ({ id: `${id}${attempt}`, taskId: id, stageRunId: `${id}.1`, stage: "build", validator: "lint", mode: "blocking", attempt, outcome, output: "", durationMs: 1, at: 1 });
	const gate = (id: string, answer: string): Gate => ({ id, taskId: id, stageRunId: `${id}.1`, stage: "build", name: "checks", prompt: "", outputs: "", choices: [], context: "", status: "answered", answer, openedAt: 2, answeredAt: 3 });
	const checks = [check("a", 1, "fail"), check("b", 1, "fail"), check("c", 1, "fail"), check("d", 1, "fail"), check("d", 2, "pass")];
	const h = history({ checks, gates: [gate("a", "accept"), gate("b", "Accept"), gate("c", "stop")] });
	assert.deepEqual(validatorStats(factory, h), [{ slug: "lint", mode: "blocking", runs: 4, fails: 3, falseAlarms: 2 }]);
	assert.ok(kinds(h).includes("noisy-check:lint"));
});

test("an answer that asks for changes is no false alarm, and guidance is no rework", () => {
	const check = (id: string): CheckResult => ({ id, taskId: id, stageRunId: `${id}.1`, stage: "build", validator: "lint", mode: "shadow", attempt: 1, outcome: "fail", output: "", durationMs: 1, at: 1 });
	const gate = (id: string, answer: string): Gate => ({ id, taskId: id, stageRunId: `${id}.2`, stage: "ship", name: "accept", prompt: "", outputs: "", choices: [], context: "", status: "answered", answer, openedAt: 2, answeredAt: 3 });
	const runs = each((id) => [run(id, 1, "build", 0.5, { attempts: 2 })]);
	const h = history({ runs, checks: ["a", "b", "c"].map(check), gates: [gate("a", "No, this is broken"), gate("b", "redo it"), gate("c", "Accept")] });
	assert.equal(validatorStats(factory, h)[0]!.falseAlarms, 1);
	assert.deepEqual(kinds(h).filter((id) => id !== "noisy-check:lint"), []);
});

test("findings resolve, reopen, and stay dismissed", () => {
	const seen = observe(factory, history({ runs: each((id) => [run(id, 1, "build", 30), run(id, 2, "ship", 1)]) }));
	const [first] = reconcile([], seen, 1);
	assert.equal(first!.status, "open");
	const [gone] = reconcile([first!], [], 2);
	assert.equal(gone!.status, "resolved");
	assert.equal(reconcile([gone!], seen, 3)[0]!.status, "open");
	assert.equal(reconcile([{ ...first!, status: "dismissed" }], seen, 3)[0]!.status, "dismissed");
});

test("parts done side by side are neither rework nor a sign that a review missed something", () => {
	const part = (id: string, visit: number, index: number, stage: string, next: string) => run(id, visit, stage, 1, { id: `${id}.1-${index}.${visit}`, branch: `1-${index}`, nextStage: next });
	const runs = each((id) => [part(id, 2, 1, "build", "review"), part(id, 3, 1, "review", "end"), part(id, 2, 2, "build", "build"), part(id, 2, 3, "build", "end"), part(id, 4, 2, "build", "end")]);
	assert.ok(!kinds(history({ runs })).some((kind) => kind.startsWith("review-miss")));
	const once = each((id) => [1, 2, 3, 4].map((index) => part(id, 2, index, "build", "end")));
	assert.ok(!kinds(history({ runs: once })).includes("rework:build"));
});
