/* eslint-disable */
import type { Activity, CheckResult, Factory, Finding, Gate, ImproveView, Invite, Person, Proposal, Score, SettingsView, StageRun, StageSpec, Task, TaskStatus, TranscriptItem } from "../../src/contracts.ts";

const now = Date.now();
const min = 60_000;
export const LONG = "x".repeat(60) + "/very/deeply/nested/path/without/any/spaces/" + "abcdef0123456789".repeat(8);

export function seed() {
	const task = (id: string, status: TaskStatus, title: string, extra: Partial<Task> = {}): Task => ({
		id, title, status, prompt: `Please ${title.toLowerCase()}.\n\n<script>alert("not html")</script>\nSee ${LONG}`,
		source: "user", factoryRevision: "9f2c1a7b8d3e4f5a", createdAt: now - 90 * min, costUsd: 0.42, tokens: 182_340, ...extra,
	});
	const tasks = [
		task("t-101", "waiting", "Add rate limiting to the public API", { stage: "review", startedAt: now - 55 * min }),
		task("t-102", "running", "Fix the flaky checkout test that fails only on Mondays when the fixture clock crosses midnight", { stage: "implement", startedAt: now - 12 * min, source: "automation:nightly-triage" }),
		task("t-103", "queued", "Upgrade to Node 26", { costUsd: 0, tokens: 0, createdAt: now - 3 * min }),
		task("t-104", "done", "Document the webhook payloads", { stage: "review", startedAt: now - 300 * min, finishedAt: now - 260 * min, result: "Added docs/webhooks.md with one example per event." }),
		task("t-105", "failed", LONG, { stage: "implement", startedAt: now - 700 * min, finishedAt: now - 650 * min, result: "Stopped after 30 stage visits: the work kept going round between implement and review." }),
		task("t-106", "cancelled", "Spike: try another queue", { startedAt: now - 900 * min, finishedAt: now - 890 * min, costUsd: 0.004 }),
		task("t-107", "waiting", "Migrate billing tables", { stage: "implement", startedAt: now - 130 * min }),
	];
	const context = `## Diff summary\n${Array.from({ length: 40 }, (_, i) => `+ line ${i + 1}: const limit = config.rate ?? 100;`).join("\n")}\n${LONG}`;
	const gates: Gate[] = [
		{ id: "g-1", taskId: "t-101", stageRunId: "t-101.3", stage: "review", name: "merge-approval", prompt: "Is this change safe to merge?", outputs: "approve, or what to change", choices: ["approve", "reject"], context, status: "open", openedAt: now - 20 * min },
		{ id: "g-2", taskId: "t-107", stageRunId: "t-107.1", stage: "implement", name: "blocked", prompt: "I cannot reach the staging database. How should I proceed?", outputs: "guidance, or \"stop\"", choices: [], context: "psql: error: connection to server at \"db.internal\" failed: " + LONG, status: "open", openedAt: now - 70 * min },
		{ id: "g-0", taskId: "t-101", stageRunId: "t-101.1", stage: "plan", name: "plan-approval", prompt: "Approve the plan?", outputs: "approve or changes", choices: ["approve"], context: "1. Add middleware.", status: "answered", answer: "approve", openedAt: now - 52 * min, answeredAt: now - 45 * min },
	];
	const run = (id: string, taskId: string, visit: number, stage: string, status: StageRun["status"], extra: Partial<StageRun> = {}): StageRun => ({
		id, taskId, visit, stage, worker: stage === "review" ? "reviewer" : "builder", status, attempts: 1, startedAt: now - (60 - visit * 10) * min, waitMs: 0, costUsd: 0.14, tokens: 40_000, ...extra,
	});
	const stageRuns = [
		run("t-101.1", "t-101", 1, "plan", "done", { finishedAt: now - 44 * min, waitMs: 7 * min, output: "1. Add a token-bucket middleware.\n2. Cover with tests.", nextStage: "implement", nextReason: "The plan was approved." }),
		run("t-101.2", "t-101", 2, "implement", "done", { attempts: 3, finishedAt: now - 22 * min, output: "Implemented.\n" + context, nextStage: "review", nextReason: "All blocking checks pass." }),
		run("t-101.3", "t-101", 3, "review", "waiting", { waitMs: 20 * min, startedAt: now - 22 * min }),
		run("t-102.1", "t-102", 1, "plan", "done", { finishedAt: now - 9 * min }),
		run("t-102.2", "t-102", 2, "implement", "checking", { startedAt: now - 9 * min }),
		run("t-105.1", "t-105", 1, "implement", "failed", { startedAt: now - 700 * min, finishedAt: now - 650 * min, attempts: 4, nextStage: "end", nextReason: "Too many visits." }),
		run("t-106.1", "t-106", 1, "plan", "cancelled", { startedAt: now - 900 * min, finishedAt: now - 890 * min }),
		run("t-104.1", "t-104", 1, "implement", "done", { startedAt: now - 300 * min, finishedAt: now - 260 * min, nextStage: "end" }),
		run("t-107.1", "t-107", 1, "implement", "waiting", { startedAt: now - 130 * min, waitMs: 70 * min }),
	];
	const check = (id: string, stageRunId: string, validator: string, outcome: CheckResult["outcome"], attempt: number, output: string): CheckResult => ({
		id, taskId: stageRunId.split(".")[0], stageRunId, stage: "implement", validator, mode: validator === "no-console" ? "shadow" : "blocking", attempt, outcome, output, durationMs: 2300, at: now,
	});
	const checks = [
		check("c1", "t-101.2", "tests-pass", "fail", 1, "FAIL test/limit.test.ts\n  expected 429, got 200\n" + LONG),
		check("c2", "t-101.2", "tests-pass", "error", 2, "Timed out after 300 s."),
		check("c3", "t-101.2", "tests-pass", "pass", 3, "41 tests passed."),
		check("c4", "t-101.2", "no-console", "fail", 3, "src/limit.ts:12 console.log(\"<b>bucket</b>\")"),
	];
	const scores: Score[] = [
		{ id: "s1", taskId: "t-101", stageRunId: "t-101.2", stage: "implement", scorer: "code-quality", label: "good", score: 0.8, passed: true, rationale: "Small, focused change with tests for the limit boundary.", at: now },
		{ id: "s2", taskId: "t-101", scorer: "task-outcome", label: "poor", score: 0.2, passed: false, rationale: "The request asked for per-key limits; only a global limit exists.", at: now },
	];
	const transcript: TranscriptItem[] = [
		{ id: "m1", role: "user", text: "Implement the plan." },
		{ id: "m2", role: "assistant", text: "I will read the router first." },
		{ id: "m3", role: "tool", tool: "bash", args: "cat src/router.ts " + LONG, text: Array.from({ length: 30 }, (_, i) => `${i + 1}: export const x${i} = ${i};`).join("\n") },
		{ id: "m4", role: "tool", tool: "bash", args: "npm test", text: "1 failing", isError: true },
		{ id: "m5", role: "assistant", text: "<img src=x onerror=alert(1)> Fixed the off-by-one." },
	];

	const stage = (name: string, displayName: string, worker: string, extra: Partial<StageSpec> = {}): StageSpec => ({ name, displayName, worker, gates: [], to: [], prompt: `# ${displayName}\nDo the ${name} work carefully.`, ...extra });
	const factory: Factory = {
		root: "/Users/you/factories/payments", revision: "9f2c1a7b8d3e4f5a", name: "Payments factory", description: "Builds and maintains the payments service.",
		repositories: [{ owner: "acme", name: "payments-service-with-a-rather-long-repository-name", deferred: false }],
		blueprint: {
			worker: "foreman", start: [{ stage: "plan" }],
			stages: {
				plan: stage("plan", "Plan", "builder", { inputs: "The request", outputs: "A short plan", gates: [{ name: "plan-approval", when: "the change touches money", prompt: "Approve the plan?", outputs: "approve or changes" }], to: [{ stage: "build" }] }),
				build: stage("build", "Build and check", "foreman", { prompt: undefined, start: [{ stage: "implement" }], to: [{ stage: "review" }] }),
				implement: stage("implement", "Implement", "builder", { parent: "build", to: [{ stage: "test", when: "code changed" }, { stage: "end", when: "nothing needed changing" }] }),
				test: stage("test", "Test", "builder", { parent: "build", to: [{ stage: "end" }] }),
				review: stage("review", "Review", "reviewer", { gates: [{ name: "merge-approval", prompt: "Is this safe to merge?", outputs: "approve, or what to change" }], to: [{ stage: "end", when: "approved" }, { stage: "build", when: "changes are requested" }] }),
			},
		},
		workers: {
			foreman: { name: "foreman", role: "foreman", model: "anthropic/claude-sonnet", secrets: [], prompt: "You direct the line.", skills: {} },
			builder: { name: "builder", description: "Writes the code.", role: "implementer", model: "local/qwen-coder-with-an-extremely-long-model-identifier-q4_k_m", reasoningLevel: "medium", runner: "cloud", secrets: ["GITHUB_TOKEN"], prompt: context, skills: { testing: "..." } },
			reviewer: { name: "reviewer", role: "reviewer", model: "openai/gpt-5", runner: "local", secrets: [], prompt: "Review strictly.", skills: {} },
		},
		runners: {
			local: { name: "local", provider: "local", setupCommands: [] },
			cloud: { name: "cloud", description: "Instabox for builds.", provider: "instabox", image: "node:26", vcpus: 4, memoryGb: 8, setupCommands: ["npm ci", "echo " + LONG] },
		},
		scorers: { "code-quality": { slug: "code-quality", name: "Code quality", stages: ["implement"], wholeTask: false, labels: [{ value: "good", score: 0.8 }, { value: "poor", score: 0.2 }], passingScore: 0.6, samplingRate: 100, model: "openai/gpt-5", rubric: "Judge the diff for size, clarity and tests." } },
		automations: { "nightly-triage": { name: "nightly-triage", displayName: "Nightly triage", enabled: true, triggers: [{ provider: "schedule", event: "cron", cron: "0 2 * * *" }], prompt: "Look for flaky tests." } },
		validators: {
			"tests-pass": { slug: "tests-pass", description: "The test suite passes.", stages: ["implement"], mode: "blocking", origin: "human", timeoutSeconds: 300, script: "#!/bin/sh\nnpm test\n", fixtures: { good: { "ok.txt": "" }, bad: { "bad.txt": "" } } },
			"no-console": { slug: "no-console", description: "No console.log left in source files.", stages: ["implement"], mode: "shadow", origin: "generated", timeoutSeconds: 30, script: "#!/bin/sh\n! grep -rn 'console.log' src/ --include='*.ts' # " + LONG, fixtures: { good: { "src/a.ts": "" }, bad: { "src/b.ts": "" } } },
		},
		settings: { providers: [], maxActiveTasks: 2, maxFixAttempts: 3, maxStageVisits: 30, improveModel: "anthropic/claude-sonnet" },
	};
	const files: Record<string, string> = {
		"factory.yaml": "name: Payments factory\ndescription: Builds and maintains the payments service.\n",
		"blueprints/default.yaml": "stages:\n  - plan\n  - build\n",
		"workers/builder/AGENTS.md": "---\nname: builder\n---\nWrite the code.\n# " + LONG + "\n",
		"x-tinkerworks/validators/no-console/check.sh": factory.validators["no-console"].script,
		"x-tinkerworks/validators/no-console/validator.yaml": "mode: shadow\n",
		"runners/cloud.yaml": "name: cloud\n",
	};
	const findings: Finding[] = [
		{ id: "f1", kind: "rework", subject: "implement", title: "Implement is often sent back for failing tests", detail: "Three of the last eight runs needed more than one attempt.", severity: 0.82, evidence: { "Sent back": "38%", "Runs": "8", "Extra cost": "$1.12" }, taskIds: ["t-101", "t-105"], status: "open", firstSeen: now - 900 * min, lastSeen: now - 10 * min },
		{ id: "f2", kind: "human-bottleneck", subject: "review", title: "Review waits on you longer than it works", detail: "Median wait is 34 minutes against 4 minutes of work.", severity: 0.5, evidence: { "Median wait": "34 min", "Median work": "4 min" }, taskIds: [], status: "open", firstSeen: now, lastSeen: now },
		{ id: "f3", kind: "slow-stage", subject: "plan", title: "Planning is slow", detail: "It was slow once.", severity: 0.1, evidence: {}, taskIds: [], status: "dismissed", firstSeen: now, lastSeen: now },
	];
	const proposal = (id: string, slug: string, status: Proposal["status"], extra: Partial<Proposal> = {}): Proposal => ({
		id, findingId: "old-" + id, slug, status, title: `Check: ${slug.replaceAll("-", " ")}`, rationale: "Catches the mistake before a person has to.", files: { "check.sh": "#!/bin/sh\ngrep -q 'test' package.json\n# " + LONG, "fixtures/good/package.json": "{\"scripts\":{\"test\":\"node --test\"}}" }, createdAt: now - 50 * min, ...extra,
	});
	const proposals = [
		proposal("p1", "no-console", "shadow", { proof: { goodPassed: true, badFailed: true, log: "good: exit 0\nbad: exit 1\n" + LONG } }),
		proposal("p2", "has-test-script", "unproven", { proof: { goodPassed: true, badFailed: false, log: "bad: exit 0 (expected non-zero)" }, createdAt: now - 80 * min }),
		proposal("p3", "lockfile-in-sync", "drafting", { files: {}, createdAt: now - min }),
		proposal("p4", "tests-pass", "blocking", { createdAt: now - 900 * min }),
		proposal("p5", "no-todo", "rejected", { createdAt: now - 1000 * min, error: "The model returned no script." }),
	];
	const improve: ImproveView = {
		findings, proposals, finishedTasks: 3,
		stages: [
			{ stage: "plan", runs: 9, medianWorkMs: 2 * min, p90WorkMs: 5 * min, medianWaitMs: 7 * min, reworkRate: 0, costUsd: 0.61 },
			{ stage: "implement", runs: 8, medianWorkMs: 14 * min, p90WorkMs: 41 * min, medianWaitMs: 0, reworkRate: 0.38, passRate: 0.75, costUsd: 4.2 },
			{ stage: "review", runs: 6, medianWorkMs: 4 * min, p90WorkMs: 6 * min, medianWaitMs: 34 * min, reworkRate: 0.17, passRate: 0.5, costUsd: 0.9 },
		],
		validators: [
			{ slug: "no-console", mode: "shadow", runs: 14, fails: 3, falseAlarms: 1 },
			{ slug: "tests-pass", mode: "blocking", runs: 30, fails: 6, falseAlarms: 0 },
		],
	};
	const people: Person[] = [
		{ id: "p-sam", name: "Sam", role: "viewer", createdAt: now - 400 * min, lastSeenAt: now - 30 * min },
		{ id: "p-rae", name: "Rae", role: "reviewer", taskId: "t-101", createdAt: now - 200 * min, lastSeenAt: now - 70 * min },
	];
	const invites: Invite[] = [
		{ id: "i-open", role: "viewer", createdAt: now - 120 * min, expiresAt: now + 5 * 24 * 60 * min },
	];
	const activity: Activity[] = [
		{ id: "a-1", at: now - 20 * min, by: { id: "owner", name: "Owner" }, action: "answered a gate", subject: "Add rate limiting to the public API", taskId: "t-101" },
		{ id: "a-2", at: now - 70 * min, by: { id: "p-rae", name: "Rae" }, action: "joined" },
		{ id: "a-3", at: now - 130 * min, by: { id: "owner", name: "Owner" }, action: "created an invitation", subject: "viewer" },
	];
	const settings: SettingsView = {
		factoryRoot: "/Users/you/factories/payments/" + LONG,
		modelProviders: [
			{ id: "anthropic", name: "Anthropic", custom: false, configured: true, usedBy: ["foreman"] },
			{ id: "local", name: "Local llama.cpp", custom: true, configured: false, usedBy: ["builder"] },
		],
		sandboxes: [
			{ provider: "local", available: true, note: "Runs on this machine without isolation.", usedBy: ["local"] },
			{ provider: "instabox", available: false, note: "INSTABOX_API_KEY is not set.", usedBy: ["cloud"] },
		],
		secrets: [{ name: "GITHUB_TOKEN", present: true }, { name: "A_VERY_LONG_SECRET_NAME_THAT_KEEPS_GOING_AND_GOING_FOR_STAGING", present: false }],
	};
	return { tasks, gates, stageRuns, checks, scores, transcript, factory, files, improve, settings, people, invites, activity, paused: false, healthy: true };
}
