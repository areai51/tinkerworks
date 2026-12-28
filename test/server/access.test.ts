import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import type { Comment, Gate, StageRun, Task } from "../../src/contracts.ts";
import type { Store } from "../../src/store.ts";
import { startApp } from "../support/app.ts";

const RANK: Record<string, number> = { viewer: 0, reviewer: 1, collaborator: 2, owner: 3 };

interface Rule {
	role: "viewer" | "reviewer" | "collaborator";
	method: string;
	path: string;
	task?: string;
}

async function accessRules(): Promise<Rule[]> {
	const source = await readFile(new URL("../../src/server/access.ts", import.meta.url), "utf8");
	const calls = [
		...source.matchAll(
			/\brule\("(viewer|reviewer|collaborator)",\s*"(GET|POST|PUT|PATCH|DELETE)",\s*"([^"]+)"(?:,\s*("[^"]*"|itself|ofGate|ofRun|ofComment))?\)/g,
		),
	];
	const declared = (source.match(/\brule\("/g) ?? []).length;
	assert.equal(calls.length, declared, "every rule(...) call in src/server/access.ts should be readable by this test");
	assert.ok(calls.length > 30, `expected the whole access table, read ${calls.length} rules`);
	return calls.map((match) => ({
		role: match[1] as Rule["role"],
		method: match[2]!,
		path: match[3]!,
		...(match[4] && { task: match[4] }),
	}));
}

async function send(url: string, cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
	const abort = new AbortController();
	const response = await fetch(url + path, {
		method,
		headers: { cookie, ...headers },
		...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
		signal: abort.signal,
	});
	if (path === "/api/events") {
		abort.abort();
		await response.body?.cancel().catch(() => {});
		return { status: response.status, text: "", data: undefined as any };
	}
	const text = await response.text();
	let data: unknown;
	try {
		data = text ? JSON.parse(text) : undefined;
	} catch {
		data = undefined;
	}
	return { status: response.status, text, data: data as any };
}

async function joinAs(url: string, secret: string, name?: string) {
	const response = await fetch(`${url}/api/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(name === undefined ? { secret } : { secret, name }),
	});
	const set = response.headers.get("set-cookie");
	const data = (await response.json()) as any;
	return { status: response.status, data, cookie: set?.split(";")[0]! };
}

async function addPerson(call: any, url: string, invite: Record<string, unknown>, name = "Guest") {
	const made = await call("POST", "/api/invites", invite);
	assert.equal(made.status, 201, JSON.stringify(made.data));
	const joined = await joinAs(url, made.data.secret, name);
	assert.equal(joined.status, 200, JSON.stringify(joined.data));
	assert.ok(joined.cookie);
	return { id: joined.data.me.id as string, cookie: joined.cookie, me: joined.data.me };
}

function seedTask(store: Store, id: string, title = id): Task {
	return store.put("task", {
		id, title, prompt: "Do it", source: "user", status: "waiting", factoryRevision: "r",
		createdAt: 1, startedAt: 1, costUsd: 0, tokens: 0,
	});
}

function seedRun(store: Store, id: string, taskId: string): StageRun {
	return store.put("stageRun", {
		id, taskId, visit: 1, stage: "plan", worker: "planner", status: "done", attempts: 1,
		startedAt: 1, finishedAt: 2, waitMs: 0, costUsd: 0, tokens: 0,
	});
}

function seedGate(store: Store, id: string, taskId: string): Gate {
	return store.put("gate", {
		id, taskId, stageRunId: `run-${taskId}`, stage: "handoff", name: "accept", prompt: "p",
		outputs: "o", choices: [], context: "", status: "open", openedAt: 1,
	});
}

function seedComment(store: Store, id: string, taskId: string): Comment {
	return store.put("comment", {
		id, taskId, by: { id: "owner", name: "Owner" }, body: "hello", anchor: { kind: "task" }, createdAt: 1,
	});
}

function matrixPath(method: string, path: string): string {
	if (path === "/api/factory/file") {
		return method === "DELETE" ? "/api/factory/file?path=stages/missing.md&baseHash=missing" : "/api/factory/file?path=factory.yaml";
	}
	if (path.startsWith("/api/tasks/")) return path.replace(":id", method === "GET" ? "task-a" : "missing-task");
	if (path.startsWith("/api/gates/")) return path.replace(":id", method === "GET" ? "gate-a" : "missing-gate");
	if (path.startsWith("/api/stage-runs/")) return path.replace(":id", "run-a");
	if (path.startsWith("/api/comments/")) return path.replace(":id", "missing-comment");
	if (path.startsWith("/api/canvas/sketches/")) return path.replace(":id", "missing-sketch");
	if (path.startsWith("/api/presence/")) return path.replace(":client", "no-such-client");
	if (path.startsWith("/api/validators/")) return path.replace(":slug", "no-debug-print");
	if (path.startsWith("/api/findings/")) return path.replace(":id", "missing-finding");
	if (path.startsWith("/api/proposals/")) return path.replace(":id", "missing-proposal");
	return path;
}

describe("access", { concurrency: true }, () => {
	test("every route in the access table is open to the roles at or above it and refused below", async (t) => {
		const { app, call, cookie: ownerCookie, url } = await startApp(t, () => "ok");
		seedTask(app.store, "task-a");
		seedRun(app.store, "run-a", "task-a");
		seedGate(app.store, "gate-a", "task-a");
		seedComment(app.store, "comment-a", "task-a");
		const viewer = await addPerson(call, url, { role: "viewer" }, "Vee");
		const reviewer = await addPerson(call, url, { role: "reviewer" }, "Rex");
		const collaborator = await addPerson(call, url, { role: "collaborator" }, "Col");
		const actors = [
			{ name: "viewer", cookie: viewer.cookie, rank: RANK.viewer! },
			{ name: "reviewer", cookie: reviewer.cookie, rank: RANK.reviewer! },
			{ name: "collaborator", cookie: collaborator.cookie, rank: RANK.collaborator! },
			{ name: "owner", cookie: ownerCookie, rank: RANK.owner! },
		];
		const rules = await accessRules();
		for (const rule of rules) {
			const path = matrixPath(rule.method, rule.path);
			const body = ["POST", "PUT", "PATCH"].includes(rule.method) ? {} : undefined;
			for (const actor of actors) {
				const allowed = actor.rank >= RANK[rule.role]!;
				const reply = await send(url, actor.cookie, rule.method, path, body);
				const label = `${actor.name} ${rule.method} ${rule.path} (${path})`;
				if (allowed) {
					assert.notEqual(reply.status, 401, label);
					assert.notEqual(reply.status, 403, `${label} should be allowed, got 403: ${reply.text.slice(0, 160)}`);
					assert.ok(reply.status < 500, `${label} failed with ${reply.status}: ${reply.text.slice(0, 200)}`);
				} else {
					assert.equal(reply.status, 403, `${label} should be refused, got ${reply.status}`);
					assert.equal(typeof reply.data?.error, "string", `${label} should say why`);
				}
			}
		}
	});

	test("a one-task guest is refused every id route of another task, also with HEAD, encoded and trailing-slash paths", async (t) => {
		const { app, call, url } = await startApp(t, () => "ok");
		seedTask(app.store, "task-a");
		seedTask(app.store, "task-b");
		seedRun(app.store, "run-a", "task-a");
		seedRun(app.store, "run-b", "task-b");
		seedGate(app.store, "gate-a", "task-a");
		seedGate(app.store, "gate-b", "task-b");
		seedComment(app.store, "comment-a", "task-a");
		seedComment(app.store, "comment-b", "task-b");
		const guest = await addPerson(call, url, { role: "reviewer", taskId: "task-a" }, "Gus");

		for (const [method, path] of [
			["GET", "/api/overview"],
			["GET", "/api/events"],
			["GET", "/api/tasks/task-a"],
			["GET", "/api/tasks/task-a/patch"],
			["GET", "/api/tasks/task-a/discussion"],
			["GET", "/api/gates/gate-a/patch"],
			["GET", "/api/stage-runs/run-a/transcript"],
			["GET", "/api/stage-runs/run-a/trace"],
		] as const) {
			const reply = await send(url, guest.cookie, method, path);
			assert.equal(reply.status, 200, `${method} ${path} for their own task`);
		}
		assert.equal((await send(url, guest.cookie, "POST", "/api/presence", { client: "guest-client", view: "task:task-a" })).status, 200);
		assert.equal((await send(url, guest.cookie, "DELETE", "/api/presence/guest-client")).status, 200);
		assert.equal(
			(await send(url, guest.cookie, "POST", "/api/tasks/task-a/comments", { body: "mine", anchor: { kind: "task" } })).status,
			201,
		);

		const overview = await send(url, guest.cookie, "GET", "/api/overview");
		assert.equal(overview.status, 200);
		assert.deepEqual(overview.data.tasks.map((task: Task) => task.id), ["task-a"]);
		assert.ok(!overview.text.includes("task-b"), "the overview named another task");
		assert.ok(!overview.text.includes("gate-b"), "the overview named another task's gate");
		assert.ok(!overview.text.includes("run-b"), "the overview named another task's visit");

		const other = (path: string) =>
			path
				.replace("/tasks/:id", "/tasks/task-b")
				.replace("/gates/:id", "/gates/gate-b")
				.replace("/stage-runs/:id", "/stage-runs/run-b")
				.replace("/comments/:id", "/comments/comment-b");
		const encoded = (path: string) =>
			path.replace(/\/(task-b|gate-b|run-b|comment-b)/g, (_, id: string) => "/" + "%" + id.charCodeAt(0).toString(16) + id.slice(1));
		const rules = (await accessRules()).filter((rule) => /^\/api\/(tasks|gates|stage-runs|comments)\/:id/.test(rule.path));
		assert.ok(rules.length >= 12, `expected every id route, found ${rules.length}`);
		let checked = 0;
		for (const rule of rules) {
			const base = other(rule.path);
			const variants: { name: string; method: string; path: string }[] = [
				{ name: "plain", method: rule.method, path: base },
				{ name: "encoded", method: rule.method, path: encoded(base) },
				{ name: "trailing slash", method: rule.method, path: base + "/" },
				{ name: "HEAD", method: "HEAD", path: base },
				{ name: "HEAD encoded", method: "HEAD", path: encoded(base) },
				{ name: "HEAD trailing slash", method: "HEAD", path: base + "/" },
			];
			for (const variant of variants) {
				const body = ["POST", "PATCH"].includes(variant.method) ? {} : undefined;
				const reply = await send(url, guest.cookie, variant.method, variant.path, body);
				const label = `${variant.name} ${variant.method} ${variant.path}`;
				if (variant.name === "plain") assert.equal(reply.status, 404, `${label} should look missing, got ${reply.status}`);
				else assert.ok([401, 403, 404].includes(reply.status), `${label} should be refused, got ${reply.status}`);
				checked++;
			}
		}
		assert.ok(checked >= 50, `checked ${checked} variants`);

		for (const [method, path] of [
			["POST", "/api/gates/gate-b/answer"],
			["POST", "/api/tasks/task-b/comments"],
			["PATCH", "/api/comments/comment-b"],
			["DELETE", "/api/comments/comment-b"],
			["POST", "/api/tasks/task-b/cancel"],
			["POST", "/api/tasks/task-b/retry"],
			["POST", "/api/tasks/task-b/message"],
		] as const) {
			const reply = await send(url, guest.cookie, method, path, { answer: "accept", body: "x", anchor: { kind: "task" }, text: "x" });
			assert.ok([401, 403, 404].includes(reply.status), `${method} ${path} for another task got ${reply.status}`);
		}
		assert.ok(
			[400, 403, 404].includes(
				(await send(url, guest.cookie, "POST", "/api/gates/gate-a/answer", { answer: "accept", commentIds: ["comment-b"] })).status,
			),
			"answering with another task's comment must be refused",
		);
		assert.ok(
			[400, 404].includes(
				(
					await send(url, guest.cookie, "POST", "/api/tasks/task-a/comments", {
						body: "x",
						anchor: { kind: "diff", patch: "gate-b", path: "a.ts", side: "new", line: 1 },
					})
				).status,
			),
			"anchoring a comment to another task's diff must be refused",
		);

		for (const path of [
			"/api/factory",
			"/api/factory/file?path=factory.yaml",
			"/api/canvas",
			"/api/people",
			"/api/settings",
			"/api/improve",
			"/api/canvas/sketches/task",
			"/API/factory",
			"/api/%66actory",
			"/api//factory",
		]) {
			for (const method of ["GET", "HEAD"]) {
				const reply = await send(url, guest.cookie, method, path);
				assert.ok([401, 403, 404].includes(reply.status), `guest ${method} ${path} got ${reply.status}`);
			}
		}
		assert.ok([400, 403, 404].includes((await send(url, guest.cookie, "GET", "/api/tasks/%E0%A4%A")).status), "malformed percent path should be refused");
	});

	test("owner-only routes, cross-origin writes, invite reuse, junk bodies and removed people are refused", async (t) => {
		const { app, call, url } = await startApp(t, () => "ok");
		seedTask(app.store, "task-1");
		seedRun(app.store, "run-1", "task-1");
		seedGate(app.store, "gate-1", "task-1");
		seedComment(app.store, "comment-1", "task-1");
		const viewer = await addPerson(call, url, { role: "viewer" }, "Vee");
		const reviewer = await addPerson(call, url, { role: "reviewer" }, "Rex");
		const collaborator = await addPerson(call, url, { role: "collaborator" }, "Col");

		for (const actor of [viewer, reviewer, collaborator]) {
			for (const [method, path, body] of [
				["GET", "/api/settings", undefined],
				["GET", "/api/people", undefined],
				["POST", "/api/invites", { role: "viewer" }],
				["PATCH", "/api/people/missing", { role: "viewer" }],
				["DELETE", "/api/people/missing", undefined],
				["DELETE", "/api/invites/missing", undefined],
			] as const) {
				const reply = await send(url, actor.cookie, method, path, body);
				assert.equal(reply.status, 403, `${actor.me.role} ${method} ${path}`);
			}
		}
		assert.equal((await call("GET", "/api/settings")).status, 200);
		assert.equal((await call("GET", "/api/people")).status, 200);
		assert.equal((await call("POST", "/api/invites", { role: "viewer" })).status, 201);
		assert.equal((await call("PATCH", "/api/people/missing", { role: "viewer" })).status, 404);
		assert.equal((await call("DELETE", "/api/people/missing")).status, 404);
		assert.equal((await call("DELETE", "/api/invites/missing")).status, 404);

		assert.equal((await send(url, viewer.cookie, "POST", "/api/tasks/task-1/comments", { body: "x", anchor: { kind: "task" } })).status, 403);
		assert.equal((await send(url, viewer.cookie, "POST", "/api/gates/gate-1/answer", { answer: "accept" })).status, 403);

		assert.equal(
			(await send(url, collaborator.cookie, "POST", "/api/line", { paused: false }, { origin: "https://evil.example" })).status,
			403,
		);
		const worker = await call("GET", "/api/factory/file?path=workers/builder/worker.md");
		const secretEdit = await send(url, collaborator.cookie, "PUT", "/api/factory/file", {
			path: "workers/builder/worker.md",
			content: worker.data.content.replace(/^---\n/, "---\nsecrets: [HOME]\n"),
			baseHash: worker.data.hash,
		});
		assert.equal(secretEdit.status, 403);
		assert.equal(typeof secretEdit.data.error, "string");

		const invite = await call("POST", "/api/invites", { role: "viewer" });
		assert.equal((await joinAs(url, invite.data.secret, "Once")).status, 200);
		const reused = await joinAs(url, invite.data.secret, "Twice");
		assert.ok([400, 401, 404, 409].includes(reused.status), `a reused invite got ${reused.status}`);

		const junk: [string, string, unknown][] = [
			["POST", "/api/canvas/sketches", { kind: "stroke", color: "ink", points: "x" }],
			["POST", "/api/canvas/sketches", "nope"],
			["PUT", "/api/canvas/positions", { positions: { __proto__x: { x: 1e99, y: 0 } } }],
			["PUT", "/api/factory/blueprint", {}],
			["PUT", "/api/factory/blueprint", { revision: 1, stages: null }],
			["POST", "/api/presence", { client: {}, view: 3 }],
			["PATCH", "/api/comments/comment-1", { resolved: "x" }],
			["POST", "/api/tasks/task-1/message", { text: 5 }],
		];
		for (const [method, path, body] of junk) {
			const reply = await send(url, collaborator.cookie, method, path, body);
			assert.ok([400, 409, 422].includes(reply.status), `junk ${method} ${path} got ${reply.status}: ${reply.text.slice(0, 160)}`);
			assert.equal(typeof reply.data?.error, "string", `junk ${method} ${path} should say what is wrong`);
		}

		const removable = await addPerson(call, url, { role: "viewer" }, "Gone");
		assert.equal((await send(url, removable.cookie, "GET", "/api/overview")).status, 200);
		assert.equal((await call("DELETE", `/api/people/${removable.id}`)).status, 200);
		assert.equal((await send(url, removable.cookie, "GET", "/api/overview")).status, 401);
		assert.deepEqual((await send(url, removable.cookie, "GET", "/api/session")).data, { authenticated: false });
	});
});
