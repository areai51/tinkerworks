import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, type TestContext, test } from "node:test";
import { parse, stringify } from "yaml";
import type { Comment, Gate, StageRun } from "../../src/contracts.ts";
import { openApp } from "../../src/server/app.ts";
import { createHttp, listen } from "../../src/server/http.ts";
import { startApp, TOKEN } from "../support/app.ts";

const quiet = () => "ok";
type Call = Awaited<ReturnType<typeof startApp>>["call"];

async function joinAs(url: string, secret: string, name?: string) {
	const response = await fetch(`${url}/api/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(name === undefined ? { secret } : { secret, name }),
	});
	const set = response.headers.get("set-cookie");
	// biome-ignore lint: tests look into many shapes
	const data = (await response.json()) as any;
	return { status: response.status, data, cookie: set?.split(";")[0] };
}

async function addPerson(call: Call, url: string, invite: Record<string, unknown>, name = "Guest") {
	const made = await call("POST", "/api/invites", invite);
	assert.equal(made.status, 201, JSON.stringify(made.data));
	const joined = await joinAs(url, made.data.secret, name);
	assert.equal(joined.status, 200, JSON.stringify(joined.data));
	assert.ok(joined.cookie);
	return { id: joined.data.me.id as string, cookie: joined.cookie, me: joined.data.me };
}

async function openStream(t: TestContext, url: string, cookie: string) {
	const abort = new AbortController();
	t.after(() => abort.abort());
	const response = await fetch(`${url}/api/events`, { headers: { cookie }, signal: abort.signal });
	assert.equal(response.status, 200);
	const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
	let text = "";
	const within = <T>(promise: Promise<T>, what: string) =>
		Promise.race([
			promise,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), 3_000).unref()),
		]);
	const read = async () => {
		const { done, value } = await reader.read();
		if (done) throw new Error("the stream ended early");
		text += value;
		return text;
	};
	while (!text.includes("event: presence")) await within(read(), "presence");
	return {
		text,
		waitFor: async (needle: string) => {
			while (!text.includes(needle)) await within(read(), needle);
			return text;
		},
		ends: async () => {
			const ended = (async () => {
				try {
					for (;;) {
						const { done } = await reader.read();
						if (done) return true;
					}
				} catch {
					return true;
				}
			})();
			return Promise.race([ended, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000).unref())]);
		},
	};
}

const run = (id: string, taskId: string): StageRun => ({
	id, taskId, visit: 1, stage: "plan", worker: "planner", status: "done", attempts: 1, startedAt: 1, waitMs: 0, costUsd: 0, tokens: 0,
});
const gate = (id: string, taskId: string): Gate => ({
	id, taskId, stageRunId: `run-${taskId}`, stage: "plan", name: "approve-plan", prompt: "p?", outputs: "o", choices: [], context: "", status: "open", openedAt: 1,
});
const comment = (id: string, taskId: string): Comment => ({
	id, taskId, by: { id: "owner", name: "Owner" }, body: "hello", anchor: { kind: "task" }, createdAt: 1,
});

describe("people and access", { concurrency: true }, () => {
	test("invites work once, expire, and sign an existing person in on another device", async (t) => {
		const { call, app, url } = await startApp(t, quiet);
		const made = await call("POST", "/api/invites", { role: "viewer" });
		assert.equal(made.status, 201);
		assert.match(made.data.secret, /^[A-Za-z0-9_-]{43}$/);
		const joined = await joinAs(url, made.data.secret, "Ada");
		assert.equal(joined.status, 200);
		assert.equal(joined.data.me.name, "Ada");
		assert.equal(joined.data.me.role, "viewer");
		assert.equal((await joinAs(url, made.data.secret, "Bob")).status, 401, "an invite worked twice");
		const expired = await call("POST", "/api/invites", { role: "reviewer" });
		app.store.patch("invite", expired.data.invite.id, { expiresAt: Date.now() - 1 });
		assert.equal((await joinAs(url, expired.data.secret, "Cara")).status, 401);
		const device = await call("POST", "/api/invites", { personId: joined.data.me.id });
		assert.equal(device.status, 201);
		assert.equal(device.data.invite.personId, joined.data.me.id);
		const second = await joinAs(url, device.data.secret);
		assert.equal(second.status, 200);
		assert.equal(second.data.me.id, joined.data.me.id);
		assert.notEqual(second.cookie, joined.cookie);
		assert.equal((await call("GET", "/api/overview", undefined, { cookie: joined.cookie! })).status, 200);
	});

	test("invite and name input is checked", async (t) => {
		const { call, url } = await startApp(t, quiet);
		const task = (await call("POST", "/api/tasks", { prompt: "x" })).data;
		assert.equal((await call("POST", "/api/invites", { role: "collaborator", taskId: task.id })).status, 400);
		assert.equal((await call("POST", "/api/invites", { role: "viewer", taskId: "none" })).status, 404);
		assert.equal((await call("POST", "/api/invites", { role: "viewer", personId: "none" })).status, 404);
		assert.equal((await call("POST", "/api/invites", { role: "owner" })).status, 400);
		const bad = ["", "   ", "x".repeat(61), "bad\nname", "Owner", " owner "];
		for (const name of bad) {
			const made = await call("POST", "/api/invites", { role: "viewer" });
			assert.equal((await joinAs(url, made.data.secret, name)).status, 400, JSON.stringify(name));
		}
		const made = await call("POST", "/api/invites", { role: "viewer", taskId: task.id });
		const scoped = await joinAs(url, made.data.secret, "Scoped");
		assert.equal(scoped.status, 200);
		assert.equal(scoped.data.me.taskId, task.id);
		assert.equal((await call("PATCH", `/api/people/${scoped.data.me.id}`, { role: "collaborator" })).status, 400);
		assert.equal((await call("PATCH", "/api/people/none", { role: "viewer" })).status, 404);
		assert.equal((await call("DELETE", "/api/people/none")).status, 404);
	});

	test("each role gets its own access", async (t) => {
		const { call, url } = await startApp(t, quiet);
		const task = (await call("POST", "/api/tasks", { prompt: "x" })).data;
		const viewer = await addPerson(call, url, { role: "viewer" }, "Vee");
		const reviewer = await addPerson(call, url, { role: "reviewer" }, "Rex");
		const collab = await addPerson(call, url, { role: "collaborator" }, "Col");
		const as = (cookie: string) => (method: string, path: string, body?: unknown) => call(method, path, body, { cookie });
		const V = as(viewer.cookie), R = as(reviewer.cookie), C = as(collab.cookie);
		assert.equal((await V("GET", "/api/overview")).status, 200);
		assert.equal((await V("GET", `/api/tasks/${task.id}`)).status, 200);
		assert.equal((await V("POST", `/api/tasks/${task.id}/comments`, { body: "x", anchor: { kind: "task" } })).status, 403);
		assert.equal((await V("POST", "/api/tasks", { prompt: "y" })).status, 403);
		const file = (await call("GET", "/api/factory/file?path=stages/build.md")).data;
		assert.equal((await V("PUT", "/api/factory/file", { path: "stages/build.md", content: "x", baseHash: file.hash })).status, 403);
		assert.equal((await V("GET", "/api/people")).status, 403);
		assert.equal((await R("GET", "/api/overview")).status, 200);
		assert.equal((await R("POST", `/api/tasks/${task.id}/comments`, { body: "look", anchor: { kind: "task" } })).status, 201);
		assert.equal((await R("POST", "/api/tasks", { prompt: "y" })).status, 403);
		assert.equal((await R("GET", "/api/people")).status, 403);
		assert.equal((await C("GET", "/api/people")).status, 403);
		const made = await C("POST", "/api/tasks", { prompt: "by a collaborator" });
		assert.equal(made.status, 201);
		assert.deepEqual(made.data.createdBy, { id: collab.id, name: "Col" });
		assert.equal((await call("GET", "/api/people")).status, 200);
		// HEAD counts as GET.
		assert.equal((await fetch(`${url}/api/people`, { method: "HEAD", headers: { cookie: viewer.cookie } })).status, 403);
		assert.equal((await fetch(`${url}/api/overview`, { method: "HEAD", headers: { cookie: viewer.cookie } })).status, 200);
	});

	test("collaborators cannot change providers, runners or worker secrets", async (t) => {
		const { call, factoryRoot, url } = await startApp(t, quiet);
		const collab = await addPerson(call, url, { role: "collaborator" }, "Col");
		const C = (method: string, path: string, body?: unknown) => call(method, path, body, { cookie: collab.cookie });
		const stage = (await call("GET", "/api/factory/file?path=stages/build.md")).data;
		assert.equal((await C("PUT", "/api/factory/file", { path: "stages/build.md", content: "Changed", baseHash: stage.hash })).status, 200);
		const people = (await call("GET", "/api/people")).data;
		assert.ok(people.activity.some((item: { by: { id: string }; action: string }) => item.by.id === collab.id && item.action === "edited the factory"));
		const manifest = (await call("GET", "/api/factory/file?path=factory.yaml")).data;
		const parsed = parse(manifest.content);
		parsed["x-tinkerworks"].providers[0].baseUrl = "http://127.0.0.1:1";
		const provider = await C("PUT", "/api/factory/file", { path: "factory.yaml", content: stringify(parsed), baseHash: manifest.hash });
		assert.equal(provider.status, 403);
		assert.equal(typeof provider.data.error, "string");
		const runnerFile = (await call("GET", "/api/factory/file?path=runners/local.yaml")).data;
		const runner = await C("PUT", "/api/factory/file", { path: "runners/local.yaml", content: runnerFile.content.replace("provider: local", "provider: instabox"), baseHash: runnerFile.hash });
		assert.equal(runner.status, 403);
		assert.equal(await readFile(join(factoryRoot, "runners/local.yaml"), "utf8"), runnerFile.content);
		const planner = (await call("GET", "/api/factory/file?path=workers/planner/worker.md")).data;
		const addLine = (line: string) => planner.content.replace("---\n", `---\n${line}\n`);
		const withSecrets = await C("PUT", "/api/factory/file", { path: "workers/planner/worker.md", content: addLine("secrets: [TW_TEST_SECRET]"), baseHash: planner.hash });
		assert.equal(withSecrets.status, 403, JSON.stringify(withSecrets.data));
		const moved = parse(manifest.content);
		moved.workerDefaults.runner = "instabox";
		const withRunner = await C("PUT", "/api/factory/file", { path: "factory.yaml", content: stringify(moved), baseHash: manifest.hash });
		assert.equal(withRunner.status, 403, JSON.stringify(withRunner.data));
		const repos = parse(manifest.content);
		repos.repositories = [{ owner: "acme", name: "private" }];
		const withRepos = await C("PUT", "/api/factory/file", { path: "factory.yaml", content: stringify(repos), baseHash: manifest.hash });
		assert.equal(withRepos.status, 403, JSON.stringify(withRepos.data));
		assert.equal(await readFile(join(factoryRoot, "factory.yaml"), "utf8"), manifest.content);
	});

	test("a collaborator cannot edit at all when there is no good factory to compare with", async (t) => {
		const { call, url } = await startApp(t, quiet, async (root) => {
			await writeFile(join(root, "factory.yaml"), "name: only\n");
		});
		const collab = await addPerson(call, url, { role: "collaborator" }, "Col");
		const stage = await call("GET", "/api/factory/file?path=stages/build.md", undefined, { cookie: collab.cookie });
		assert.equal(stage.status, 200);
		const edit = await call("PUT", "/api/factory/file", { path: "stages/build.md", content: "x", baseHash: stage.data.hash }, { cookie: collab.cookie });
		assert.equal(edit.status, 403);
		assert.equal(typeof edit.data.error, "string");
	});

	test("secrets are never in the people view or the database file", async (t) => {
		const { call, factoryRoot, url } = await startApp(t, quiet);
		const made = await call("POST", "/api/invites", { role: "viewer" });
		const inviteSecret = made.data.secret as string;
		const joined = await joinAs(url, inviteSecret, "Ada");
		const cookieSecret = joined.cookie!.split("=")[1]!;
		const people = JSON.stringify((await call("GET", "/api/people")).data);
		assert.ok(!people.includes(inviteSecret));
		assert.ok(!people.includes(cookieSecret));
		const db = join(dirname(factoryRoot), "data", "factory.sqlite");
		for (const file of [db, `${db}-wal`, `${db}-shm`]) {
			if (!existsSync(file)) continue;
			const bytes = await readFile(file);
			assert.ok(!bytes.includes(inviteSecret), `${file} holds the invite secret`);
			assert.ok(!bytes.includes(cookieSecret), `${file} holds a cookie secret`);
		}
	});

	test("removing a person ends sessions and streams and revokes device invites", async (t) => {
		const { call, app, url } = await startApp(t, quiet);
		const ada = await addPerson(call, url, { role: "viewer" }, "Ada");
		const stream = await openStream(t, url, ada.cookie);
		const device = await call("POST", "/api/invites", { personId: ada.id });
		assert.equal((await call("DELETE", `/api/people/${ada.id}`)).status, 200);
		assert.equal(await stream.ends(), true);
		assert.equal((await call("GET", "/api/overview", undefined, { cookie: ada.cookie })).status, 401);
		assert.equal((await joinAs(url, device.data.secret)).status, 401);
		const people = (await call("GET", "/api/people")).data;
		assert.equal(people.people.some((item: { id: string }) => item.id === ada.id), false);
		assert.equal(people.invites.some((item: { id: string }) => item.id === device.data.invite.id), false);
		assert.deepEqual(app.store.list("credential").filter((key) => key.personId === ada.id), []);
	});

	test("a stream opening while the credential is revoked ends empty and leaves no listener", async (t) => {
		const { app, call, url } = await startApp(t, quiet);
		const ada = await addPerson(call, url, { role: "viewer" }, "Ada");
		const secret = ada.cookie.split("=")[1]!;
		const original = app.store.onChange;
		let active = 0;
		app.store.onChange = (listener) => {
			app.store.remove("credential", createHash("sha256").update(secret).digest("hex"));
			active++;
			const stop = original.call(app.store, listener);
			return () => {
				active--;
				stop();
			};
		};
		t.after(() => {
			app.store.onChange = original;
		});
		const abort = new AbortController();
		t.after(() => abort.abort());
		const response = await fetch(`${url}/api/events`, { headers: { cookie: ada.cookie }, signal: abort.signal });
		assert.equal(response.status, 200);
		const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
		const first = await reader.read();
		assert.equal(first.done, true, `the revoked stream sent ${JSON.stringify(first.value)}`);
		assert.equal(active, 0, "the revoked stream left a listener registered");
	});

	test("a stream opening while the person's role changes ends empty and leaves no listener", async (t) => {
		const { app, call, url } = await startApp(t, quiet);
		const rex = await addPerson(call, url, { role: "viewer" }, "Rex");
		const original = app.store.onChange;
		let active = 0;
		app.store.onChange = (listener) => {
			app.store.patch("person", rex.id, { role: "reviewer" });
			active++;
			const stop = original.call(app.store, listener);
			return () => {
				active--;
				stop();
			};
		};
		t.after(() => {
			app.store.onChange = original;
		});
		const abort = new AbortController();
		t.after(() => abort.abort());
		const response = await fetch(`${url}/api/events`, { headers: { cookie: rex.cookie }, signal: abort.signal });
		assert.equal(response.status, 200);
		const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
		const first = await reader.read();
		assert.equal(first.done, true, `the changed-role stream sent ${JSON.stringify(first.value)}`);
		assert.equal(active, 0, "the changed-role stream left a listener registered");
	});

	test("a changed role ends the stream, revokes device invites and applies on the next request", async (t) => {
		const { call, url } = await startApp(t, quiet);
		const task = (await call("POST", "/api/tasks", { prompt: "x" })).data;
		const rex = await addPerson(call, url, { role: "viewer" }, "Rex");
		const device = await call("POST", "/api/invites", { personId: rex.id });
		assert.equal(device.status, 201);
		const stream = await openStream(t, url, rex.cookie);
		assert.equal((await call("POST", "/api/tasks", { prompt: "y" }, { cookie: rex.cookie })).status, 403);
		assert.equal((await call("PATCH", `/api/people/${rex.id}`, { role: "reviewer" })).data.role, "reviewer");
		assert.equal(await stream.ends(), true);
		assert.equal((await joinAs(url, device.data.secret)).status, 401, "an old device link took the new role");
		const people = (await call("GET", "/api/people")).data;
		assert.equal(people.invites.some((item: { id: string }) => item.id === device.data.invite.id), false);
		const session = await call("GET", "/api/session", undefined, { cookie: rex.cookie });
		assert.equal(session.data.me.role, "reviewer");
		assert.equal((await call("POST", `/api/tasks/${task.id}/comments`, { body: "now allowed", anchor: { kind: "task" } }, { cookie: rex.cookie })).status, 201);
	});

	test("signing out ends the stream and deletes the person's credential", async (t) => {
		const { call, app, url } = await startApp(t, quiet);
		const ada = await addPerson(call, url, { role: "viewer" }, "Ada");
		const stream = await openStream(t, url, ada.cookie);
		assert.equal((await call("DELETE", "/api/session", undefined, { cookie: ada.cookie })).status, 200);
		assert.equal(await stream.ends(), true);
		assert.equal((await call("GET", "/api/session", undefined, { cookie: ada.cookie })).data.authenticated, false);
		assert.equal(app.store.list("credential").some((key) => key.personId === ada.id), false);
	});

	test("a task-scoped person sees only their task, and no other task in any route", async (t) => {
		const { call, app, url } = await startApp(t, quiet);
		const mine = (await call("POST", "/api/tasks", { prompt: "mine" })).data;
		const other = (await call("POST", "/api/tasks", { prompt: "other" })).data;
		app.store.put("stageRun", run("run-mine", mine.id));
		app.store.put("stageRun", run("run-other", other.id));
		app.store.put("gate", gate("gate-mine", mine.id));
		app.store.put("gate", gate("gate-other", other.id));
		app.store.put("comment", comment("comment-other", other.id));
		const scoped = await addPerson(call, url, { role: "reviewer", taskId: mine.id }, "Scope");
		const S = (method: string, path: string, body?: unknown) => call(method, path, body, { cookie: scoped.cookie });
		const overview = (await S("GET", "/api/overview")).data;
		assert.deepEqual(overview.tasks.map((task: { id: string }) => task.id), [mine.id]);
		assert.deepEqual(overview.openGates.map((item: { id: string }) => item.id), ["gate-mine"]);
		assert.equal(overview.openFindings, 0);
		assert.deepEqual(overview.issues, []);
		assert.equal(Object.values(overview.counts).reduce((a: number, b) => a + (b as number), 0), 1);
		assert.equal((await S("GET", `/api/tasks/${mine.id}`)).status, 200);
		assert.equal((await S("GET", `/api/tasks/${mine.id}/patch`)).status, 200);
		assert.equal((await S("GET", `/api/tasks/${mine.id}/discussion`)).status, 200);
		assert.equal((await S("GET", "/api/gates/gate-mine/patch")).status, 200);
		assert.equal((await S("GET", "/api/stage-runs/run-mine/transcript")).status, 200);
		assert.equal((await S("GET", "/api/stage-runs/run-mine/trace")).status, 200);
		const ownComment = await S("POST", `/api/tasks/${mine.id}/comments`, { body: "note", anchor: { kind: "task" } });
		assert.equal(ownComment.status, 201);
		for (const [method, path, body] of [
			["GET", `/api/tasks/${other.id}`, undefined],
			["GET", `/api/tasks/${other.id}/patch`, undefined],
			["GET", `/api/tasks/${other.id}/discussion`, undefined],
			["GET", "/api/gates/gate-other/patch", undefined],
			["GET", "/api/stage-runs/run-other/transcript", undefined],
			["GET", "/api/stage-runs/run-other/trace", undefined],
			["POST", `/api/tasks/${other.id}/comments`, { body: "x", anchor: { kind: "task" } }],
			["PATCH", "/api/comments/comment-other", { body: "x" }],
			["DELETE", "/api/comments/comment-other", undefined],
			["POST", "/api/gates/gate-other/answer", { answer: "x" }],
			["POST", `/api/tasks/${other.id}/cancel`, undefined],
			["POST", `/api/tasks/${other.id}/retry`, undefined],
			["POST", `/api/tasks/${other.id}/message`, { text: "x" }],
		] as [string, string, unknown][]) {
			const response = await S(method, path, body);
			assert.equal(response.status, 404, `${method} ${path} for another task`);
			assert.equal(typeof response.data.error, "string");
		}
		for (const [method, path] of [
			["GET", "/api/factory"], ["GET", "/api/factory/file?path=factory.yaml"], ["GET", "/api/improve"], ["GET", "/api/canvas"], ["GET", "/api/people"],
			["POST", "/api/line"], ["PUT", "/api/factory/file"], ["POST", "/api/tasks"],
		] as [string, string][]) {
			assert.equal((await S(method, path, method === "GET" ? undefined : {})).status, 403, `${method} ${path}`);
		}
		const stream = await openStream(t, url, scoped.cookie);
		await call("POST", `/api/tasks/${other.id}/comments`, { body: "elsewhere", anchor: { kind: "task" } });
		await call("POST", `/api/tasks/${mine.id}/comments`, { body: "here", anchor: { kind: "task" } });
		const seen = await stream.waitFor(mine.id);
		assert.match(seen, /event: change/);
		assert.ok(!seen.includes(other.id), "another task's event reached a scoped person");
		assert.equal(await stream.ends(), false);
	});

	test("owner sign-ins are random revocable credentials that survive a restart and end with the token", async (t) => {
		const { call, app, url, factoryRoot } = await startApp(t, quiet);
		const login = async () => {
			const response = await fetch(`${url}/api/session`, { method: "POST", body: JSON.stringify({ token: TOKEN }) });
			assert.equal(response.status, 200);
			return response.headers.get("set-cookie")!.split(";")[0]!;
		};
		const first = await login();
		const second = await login();
		assert.notEqual(first, second);
		const secret = first.split("=")[1]!;
		const keys = app.store.list("credential");
		assert.ok(keys.some((key) => key.id === createHash("sha256").update(secret).digest("hex") && key.tokenHash !== undefined));
		assert.ok(!JSON.stringify(keys).includes(secret));
		const old = `tinkerworks=${createHmac("sha256", TOKEN).update("session").digest("hex")}`;
		assert.equal((await call("GET", "/api/session", undefined, { cookie: old })).data.authenticated, false);

		const stream = await openStream(t, url, first);
		const out = await fetch(`${url}/api/session`, { method: "DELETE", headers: { cookie: first } });
		assert.equal(out.status, 200);
		assert.equal(await stream.ends(), true);
		assert.equal((await call("GET", "/api/overview", undefined, { cookie: first })).status, 401);
		assert.equal((await call("GET", "/api/overview", undefined, { cookie: second })).status, 200);

		const restarted = await openApp({ factoryRoot, dataDir: join(dirname(factoryRoot), "data"), log: quiet });
		const same = await listen(createHttp(restarted, { token: TOKEN, log: quiet, loopback: true }), 0, "127.0.0.1");
		t.after(async () => {
			await same.close();
			await restarted.close();
		});
		const kept = await fetch(`http://127.0.0.1:${same.port}/api/session`, { headers: { cookie: second } }).then((response) => response.json());
		assert.equal(kept.authenticated, true);
		assert.equal(kept.me.id, "owner");

		const changed = createHttp(restarted, { token: "another-token", log: quiet, loopback: true });
		const server = await listen(changed, 0, "127.0.0.1");
		t.after(async () => {
			await server.close();
		});
		const dropped = await fetch(`http://127.0.0.1:${server.port}/api/session`, { headers: { cookie: second } }).then((response) => response.json());
		assert.equal(dropped.authenticated, false);
		assert.equal(restarted.store.list("credential").some((key) => key.tokenHash !== undefined), false);
	});

	test("join attempts are limited before the secret is looked up", async (t) => {
		const { call, url } = await startApp(t, quiet);
		const made = await call("POST", "/api/invites", { role: "viewer" });
		for (let i = 0; i < 10; i++) assert.equal((await joinAs(url, `wrong-${i}`, "Ada")).status, 401);
		const blocked = await joinAs(url, made.data.secret, "Ada");
		assert.equal(blocked.status, 429);
		assert.equal(typeof blocked.data.error, "string");
		const invites = (await call("GET", "/api/people")).data.invites;
		assert.ok(invites.some((item: { id: string }) => item.id === made.data.invite.id), "a blocked attempt consumed the invitation");
	});

	test("work begun as one person is refused once someone else is signed in", async (t) => {
		const { call, url } = await startApp(t, quiet);
		const cole = await addPerson(call, url, { role: "collaborator" }, "Cole");
		const post = (person?: string) =>
			fetch(`${url}/api/canvas/sketches`, {
				method: "POST",
				headers: { cookie: cole.cookie, "content-type": "application/json", ...(person && { "x-person": person }) },
				body: JSON.stringify({ kind: "note", x: 0, y: 0, width: 200, height: 140, text: "Hi", color: "ink" }),
			});
		assert.equal((await post("owner")).status, 401);
		assert.equal((await call("GET", "/api/canvas")).data.sketches.length, 0);
		assert.equal((await post(cole.id)).status, 201);
		assert.equal((await post()).status, 201);
	});

	test("lastSeenAt is updated at most once a minute", async (t) => {
		const { app, call, url } = await startApp(t, quiet);
		const ada = await addPerson(call, url, { role: "viewer" }, "Ada");
		app.store.patch("person", ada.id, { lastSeenAt: 1 });
		await call("GET", "/api/overview", undefined, { cookie: ada.cookie });
		const touched = app.store.get("person", ada.id)!.lastSeenAt!;
		assert.ok(touched > 1);
		await call("GET", "/api/overview", undefined, { cookie: ada.cookie });
		assert.equal(app.store.get("person", ada.id)!.lastSeenAt, touched);
	});
});
