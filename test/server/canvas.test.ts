import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Me, Person, Presence, Sketch } from "../../src/contracts.ts";
import { UserError } from "../../src/errors.ts";
import { createPresence } from "../../src/server/presence.ts";
import type { Store } from "../../src/store.ts";
import { startApp } from "../support/app.ts";

function guest(app: { store: Store }, input: Omit<Person, "createdAt">) {
	const person: Person = { ...input, createdAt: Date.now() };
	app.store.put("person", person);
	const secret = `guest-${person.id}-secret`;
	app.store.put("credential", {
		id: createHash("sha256").update(secret).digest("hex"),
		personId: person.id,
		createdAt: Date.now(),
	});
	const me: Me = {
		id: person.id, name: person.name, role: person.role,
		...(person.taskId !== undefined && { taskId: person.taskId }),
	};
	return { me, cookie: `tinkerworks=${secret}` };
}

function seedSketch(i: number): Sketch {
	return { id: `seed-${i}`, by: { id: "owner", name: "Owner" }, at: 1, color: "ink", kind: "note", x: 0, y: 0, width: 10, height: 10, text: "" };
}

const errorStatus = (status: number) => (error: unknown) => error instanceof UserError && error.status === status;

test("canvas positions merge, forget and validate atomically", async (t) => {
	const { call } = await startApp(t, () => "ok");
	assert.deepEqual((await call("GET", "/api/canvas")).data, { positions: {}, sketches: [] });
	let response = await call("PUT", "/api/canvas/positions", {
		positions: { plan: { x: 10.5, y: -4 }, start: { x: 0, y: 0 }, gone: { x: 1, y: 1 } },
	});
	assert.equal(response.status, 200);
	assert.deepEqual(response.data.positions.plan, { x: 10.5, y: -4 });
	response = await call("PUT", "/api/canvas/positions", {
		positions: { gone: null, plan: { x: 100000, y: -100000 } },
	});
	assert.equal(response.status, 200);
	assert.equal(response.data.positions.gone, undefined);
	assert.deepEqual(response.data.positions.plan, { x: 100000, y: -100000 });
	const before = response.data.positions;
	const bad: [unknown, number][] = [
		[{}, 400],
		[{ positions: null }, 400],
		[{ positions: [] }, 400],
		[{ positions: { plan: { x: 100001, y: 0 } } }, 400],
		[{ positions: { plan: { x: 0, y: -100001 } } }, 400],
		[{ positions: { plan: { x: "1", y: 0 } } }, 400],
		[{ positions: { plan: 5 } }, 400],
		[{ positions: { "": { x: 0, y: 0 } } }, 400],
		[{ positions: { plan: { x: 9, y: 9 }, broken: { x: 1 } } }, 400],
	];
	for (const [payload, status] of bad) {
		const result = await call("PUT", "/api/canvas/positions", payload);
		assert.equal(result.status, status, JSON.stringify(payload));
		assert.equal(typeof result.data.error, "string");
	}
	assert.deepEqual((await call("GET", "/api/canvas")).data.positions, before);
});

test("canvas sketches: shapes, permissions, patches and the cap", async (t) => {
	const { app, call } = await startApp(t, () => "ok");
	const alice = guest(app, { id: "alice", name: "Alice", role: "reviewer" });
	const bob = guest(app, { id: "bob", name: "Bob", role: "reviewer" });
	const carol = guest(app, { id: "carol", name: "Carol", role: "collaborator" });
	const viewer = guest(app, { id: "vic", name: "Vic", role: "viewer" });

	const bad: [unknown, number][] = [
		[{ kind: "note", x: 0, y: 0, width: 10, height: 10, text: "x".repeat(4001), color: "ink" }, 400],
		[{ kind: "note", x: 0, y: 0, width: 0, height: 10, text: "x", color: "ink" }, 400],
		[{ kind: "note", x: 0, y: 0, width: 10, height: -1, text: "x", color: "ink" }, 400],
		[{ kind: "note", x: 100001, y: 0, width: 10, height: 10, text: "x", color: "ink" }, 400],
		[{ kind: "note", x: 0, y: 0, width: 10, height: 10, text: "x", color: "purple" }, 400],
		[{ kind: "note", x: 0, y: 0, width: 10, height: 10, text: 5, color: "ink" }, 400],
		[{ kind: "note", x: 0, y: 0, width: 10, text: "x", color: "ink" }, 400],
		[{ kind: "stroke", points: [{ x: 0, y: 0 }], color: "ink" }, 400],
		[{ kind: "stroke", points: Array.from({ length: 2001 }, () => ({ x: 0, y: 0 })), color: "ink" }, 400],
		[{ kind: "stroke", points: [{ x: 0, y: 0 }, { x: 1, y: "1" }], color: "ink" }, 400],
		[{ kind: "stroke", points: [{ x: 0, y: 0 }, { x: 1, y: 1 }], color: "pink" }, 400],
		[{ kind: "doodle" }, 400],
	];
	for (const [payload, status] of bad) {
		const result = await call("POST", "/api/canvas/sketches", payload);
		assert.equal(result.status, status, JSON.stringify(payload));
		assert.equal(typeof result.data.error, "string");
	}

	const note = await call("POST", "/api/canvas/sketches", {
		kind: "note", x: 1, y: 2, width: 120, height: 80, text: "n".repeat(4000), color: "gold",
		id: "forced", by: { id: "evil", name: "Evil" }, at: 123,
	}, { cookie: alice.cookie });
	assert.equal(note.status, 201);
	assert.notEqual(note.data.id, "forced");
	assert.deepEqual(note.data.by, { id: "alice", name: "Alice" });
	assert.equal(note.data.at > 123, true);
	const stroke = (await call("POST", "/api/canvas/sketches", {
		kind: "stroke", points: [{ x: 0, y: 0 }, { x: 1.5, y: -2.25 }], color: "blue",
	})).data as Sketch;
	assert.equal(stroke.kind, "stroke");

	// Reviewers and up can drag or edit notes, but strokes stay as drawn.
	const patched = await call("PATCH", `/api/canvas/sketches/${note.data.id}`, { x: 5, width: 90, text: "changed", color: "green" }, { cookie: bob.cookie });
	assert.equal(patched.status, 200);
	assert.deepEqual([patched.data.x, patched.data.width, patched.data.text, patched.data.color], [5, 90, "changed", "green"]);
	assert.equal((await call("PATCH", `/api/canvas/sketches/${stroke.id}`, { x: 1 }, { cookie: alice.cookie })).status, 400);
	assert.equal((await call("PATCH", "/api/canvas/sketches/missing", { x: 1 }, { cookie: alice.cookie })).status, 404);
	assert.equal((await call("PATCH", `/api/canvas/sketches/${note.data.id}`, { x: 1, width: 0 }, { cookie: alice.cookie })).status, 400);
	assert.equal((await call("PATCH", `/api/canvas/sketches/${note.data.id}`, { kind: "stroke" }, { cookie: alice.cookie })).status, 400);
	assert.equal((await call("PATCH", `/api/canvas/sketches/${note.data.id}`, { x: 1 }, { cookie: viewer.cookie })).status, 403);

	// Delete: the author, or a collaborator and up.
	assert.equal((await call("DELETE", `/api/canvas/sketches/${note.data.id}`, undefined, { cookie: bob.cookie })).status, 403);
	assert.equal((await call("DELETE", `/api/canvas/sketches/${note.data.id}`, undefined, { cookie: viewer.cookie })).status, 403);
	assert.equal((await call("DELETE", `/api/canvas/sketches/${note.data.id}`, undefined, { cookie: carol.cookie })).status, 200);
	const second = (await call("POST", "/api/canvas/sketches", { kind: "note", x: 0, y: 0, width: 20, height: 20, text: "mine", color: "ink" }, { cookie: alice.cookie })).data as Sketch;
	assert.equal((await call("DELETE", `/api/canvas/sketches/${second.id}`, undefined, { cookie: alice.cookie })).status, 200);
	assert.equal((await call("DELETE", "/api/canvas/sketches/missing")).status, 404);
	assert.equal((await call("POST", "/api/canvas/sketches", { kind: "note", x: 0, y: 0, width: 1, height: 1, text: "x", color: "ink" }, { cookie: viewer.cookie })).status, 403);
	assert.equal((await call("PUT", "/api/canvas/positions", { positions: { plan: { x: 1, y: 1 } } }, { cookie: alice.cookie })).status, 403);
	assert.equal((await call("PUT", "/api/canvas/positions", { positions: { plan: { x: 1, y: 1 } } }, { cookie: carol.cookie })).status, 200);
	assert.equal((await call("GET", "/api/canvas", undefined, { cookie: viewer.cookie })).status, 200);

	const existing = app.store.list("sketch").length;
	for (let i = existing; i < 2000; i++) app.store.put("sketch", seedSketch(i));
	const full = await call("POST", "/api/canvas/sketches", { kind: "note", x: 0, y: 0, width: 10, height: 10, text: "x", color: "ink" });
	assert.ok(full.status >= 400 && full.status < 500);
	assert.equal(typeof full.data.error, "string");
	assert.equal((await call("DELETE", "/api/canvas/sketches/seed-1999")).status, 200);
	assert.equal((await call("POST", "/api/canvas/sketches", { kind: "note", x: 0, y: 0, width: 10, height: 10, text: "x", color: "ink" })).status, 201);
});

test("a repeated creation gives the same note, and a late save never replaces someone else's text", async (t) => {
	const { app, call } = await startApp(t, () => "ok");
	const rae = guest(app, { id: "rae", name: "Rae", role: "reviewer" });
	const ada = guest(app, { id: "ada", name: "Ada", role: "reviewer" });
	const as = (who: typeof rae) => ({ cookie: who.cookie });
	const fields = { kind: "note", x: 0, y: 0, width: 200, height: 140, text: "", color: "ink", key: "one" };
	const first = await call("POST", "/api/canvas/sketches", fields, as(rae));
	const again = await call("POST", "/api/canvas/sketches", fields, as(rae));
	assert.equal(first.status, 201);
	assert.equal(again.data.id, first.data.id);
	assert.equal("key" in first.data, false);
	assert.notEqual((await call("POST", "/api/canvas/sketches", fields, as(ada))).data.id, first.data.id, "keys belong to a person");
	assert.equal((await call("POST", "/api/canvas/sketches", { ...fields, key: 5 }, as(rae))).status, 400);

	const patch = (who: typeof rae, data: unknown) => call("PATCH", `/api/canvas/sketches/${first.data.id}`, data, as(who));
	assert.equal((await patch(rae, { text: "Rae's", was: "" })).status, 200);
	assert.equal((await patch(rae, { text: "Rae's again", was: "" })).status, 200, "their own newer text is no conflict");
	assert.equal((await patch(ada, { text: "Ada's" })).status, 200);
	assert.equal((await patch(rae, { text: "Too late", was: "Rae's again" })).status, 409);
	assert.equal((await call("GET", "/api/canvas")).data.sketches.find((item: Sketch) => item.id === first.data.id).text, "Ada's");
});

test("canvas sends notes in reading order, strokes as cropped SVG, and omits huge drawings", async (t) => {
	const { app, call } = await startApp(t, () => "ok");
	const note = async (x: number, y: number, text: string) =>
		(await call("POST", "/api/canvas/sketches", { kind: "note", x, y, width: 80, height: 40, text, color: "gold" })).data as Sketch;
	const topLeft = await note(20, 10, "Top left");
	const topRight = await note(100, 10, "Top right");
	const bottom = await note(0, 50, "Bottom");
	const empty = await note(0, 0, "");
	const stroke = (await call("POST", "/api/canvas/sketches", {
		kind: "stroke", points: [{ x: 1.2, y: 2.6 }, { x: 10.4, y: 20.5 }], color: "blue",
	})).data as Sketch;

	const made = await call("POST", "/api/canvas/sketches/task", {
		ids: [topRight.id, empty.id, bottom.id, stroke.id, topLeft.id],
		texts: { [topRight.id]: "Top right", [empty.id]: "", [bottom.id]: "Bottom", [topLeft.id]: "Top left" },
		prompt: "Fix this layout",
		createdBy: { id: "evil", name: "Evil" },
	});
	assert.equal(made.status, 201);
	const prompt = made.data.prompt as string;
	assert.ok(prompt.startsWith("Fix this layout\n\n"));
	assert.ok(prompt.indexOf("Top left") < prompt.indexOf("Top right"));
	assert.ok(prompt.indexOf("Top right") < prompt.indexOf("Bottom"));
	assert.ok(prompt.indexOf("Bottom") < prompt.indexOf("<svg"));
	assert.match(prompt, /Note from Owner:\n> Top left/);
	assert.match(prompt, /viewBox="0 2 11 20"/);
	assert.match(prompt, /points="1,3 10,21"/);
	assert.deepEqual(made.data.createdBy, { id: "owner", name: "Owner" });
	assert.ok(app.store.list("activity").some((item) => item.taskId === made.data.id && item.action.includes("canvas")));

	const only = await call("POST", "/api/canvas/sketches/task", { ids: [], texts: {}, prompt: "Just do it" });
	assert.equal(only.status, 201);
	assert.equal(only.data.prompt, "Just do it");

	const refusals: [unknown, number][] = [
		[{ ids: [empty.id], texts: { [empty.id]: "" } }, 400],
		[{ ids: [], texts: {}, prompt: "   " }, 400],
		[{ ids: [stroke.id], texts: {} }, 400],
		[{ ids: ["nope"], texts: {}, prompt: "x" }, 404],
		[{ ids: "not-a-list", texts: {}, prompt: "x" }, 400],
		[{ ids: [], texts: {}, prompt: 5 }, 400],
		[{ ids: [topLeft.id], texts: { [topLeft.id]: "stale" }, prompt: "x" }, 409],
	];
	for (const [payload, status] of refusals) {
		const result = await call("POST", "/api/canvas/sketches/task", payload);
		assert.equal(result.status, status, JSON.stringify(payload));
		assert.equal(typeof result.data.error, "string");
	}

	const huge = await call("POST", "/api/canvas/sketches", {
		kind: "stroke", points: Array.from({ length: 2000 }, (_, i) => ({ x: i * 10, y: i % 2 ? 100 : 0 })), color: "red",
	});
	assert.equal(huge.status, 201);
	const big = await call("POST", "/api/canvas/sketches/task", { ids: [huge.data.id], texts: {}, prompt: "Draw" });
	assert.equal(big.status, 201);
	assert.ok(!big.data.prompt.includes("<svg"));
	assert.match(big.data.prompt, /12 KB/);
	assert.match(big.data.prompt, /omitted/i);
});

test("canvas task refuses changed or gone notes and quotes note text with its author", async (t) => {
	const { app, call } = await startApp(t, () => "ok");
	const alice = guest(app, { id: "alice", name: "Alice", role: "reviewer" });
	const bob = guest(app, { id: "bob", name: "Bob", role: "collaborator" });
	const note = (await call("POST", "/api/canvas/sketches", {
		kind: "note", x: 0, y: 0, width: 80, height: 40, text: "First line\nSecond line", color: "ink",
	}, { cookie: alice.cookie })).data as Sketch;
	assert.equal(note.kind, "note");
	const sent = async (texts: Record<string, string>, prompt?: string) =>
		call("POST", "/api/canvas/sketches/task", { ids: [note.id], texts, ...(prompt !== undefined && { prompt }) }, { cookie: bob.cookie });
	const stale = await sent({ [note.id]: "Old text" }, "Do it");
	assert.equal(stale.status, 409);
	assert.equal(typeof stale.data.error, "string");
	const patched = await call("PATCH", `/api/canvas/sketches/${note.id}`, { text: "Changed by a reviewer" }, { cookie: alice.cookie });
	assert.equal(patched.status, 200);
	assert.equal((await sent({ [note.id]: "First line\nSecond line" }, "Do it")).status, 409);
	const made = await sent({ [note.id]: "Changed by a reviewer" }, "Do it");
	assert.equal(made.status, 201);
	assert.match(made.data.prompt, /^Do it\n\nThese canvas notes/);
	assert.match(made.data.prompt, /Note from Alice:\n> Changed by a reviewer/);
	assert.equal((await call("DELETE", `/api/canvas/sketches/${note.id}`, undefined, { cookie: alice.cookie })).status, 200);
	const gone = await sent({ [note.id]: "Changed by a reviewer" }, "Do it");
	assert.equal(gone.status, 409);
	assert.equal(typeof gone.data.error, "string");
	assert.equal((await call("POST", "/api/canvas/sketches/task", { ids: [note.id], prompt: "Do it" })).status, 400);
});

test("edited notes record their editor, ignore client editedBy, and name the editor in task prompts", async (t) => {
	const { app, call } = await startApp(t, () => "ok");
	const alice = guest(app, { id: "alice", name: "Alice", role: "reviewer" });
	const bob = guest(app, { id: "bob", name: "Bob", role: "reviewer" });
	const made = await call("POST", "/api/canvas/sketches", {
		kind: "note", x: 0, y: 0, width: 80, height: 40, text: "Original", color: "ink",
		editedBy: { id: "evil", name: "Evil" },
	}, { cookie: alice.cookie });
	assert.equal(made.status, 201);
	const note = made.data as Sketch;
	assert.equal(note.kind, "note");
	if (note.kind !== "note") return;
	assert.equal(note.editedBy, undefined);

	const moved = await call("PATCH", `/api/canvas/sketches/${note.id}`, { x: 5, editedBy: { id: "evil", name: "Evil" } }, { cookie: bob.cookie });
	assert.equal(moved.status, 200);
	assert.equal(moved.data.editedBy, undefined);
	assert.equal((await call("PATCH", `/api/canvas/sketches/${note.id}`, { editedBy: { id: "evil", name: "Evil" } }, { cookie: bob.cookie })).status, 400);

	const edited = await call("PATCH", `/api/canvas/sketches/${note.id}`, { text: "Reviewed text", editedBy: { id: "evil", name: "Evil" } }, { cookie: bob.cookie });
	assert.equal(edited.status, 200);
	assert.deepEqual(edited.data.by, { id: "alice", name: "Alice" });
	assert.deepEqual(edited.data.editedBy, { id: "bob", name: "Bob" });
	const again = await call("PATCH", `/api/canvas/sketches/${note.id}`, { x: 9 }, { cookie: bob.cookie });
	assert.deepEqual(again.data.editedBy, { id: "bob", name: "Bob" });
	const same = await call("PATCH", `/api/canvas/sketches/${note.id}`, { text: "Reviewed text" }, { cookie: alice.cookie });
	assert.deepEqual(same.data.editedBy, { id: "bob", name: "Bob" });

	assert.equal((await call("DELETE", `/api/canvas/sketches/${note.id}`, undefined, { cookie: bob.cookie })).status, 403);
	const task = await call("POST", "/api/canvas/sketches/task", { ids: [note.id], texts: { [note.id]: "Reviewed text" }, prompt: "Do it" });
	assert.equal(task.status, 201);
	assert.match(task.data.prompt, /Note from Bob \(started by Alice\):\n> Reviewed text/);

	const own = await call("PATCH", `/api/canvas/sketches/${note.id}`, { text: "Alice again" }, { cookie: alice.cookie });
	assert.equal(own.status, 200);
	assert.equal(own.data.editedBy, undefined);
	const ownTask = await call("POST", "/api/canvas/sketches/task", { ids: [note.id], texts: { [note.id]: "Alice again" }, prompt: "Do it" });
	assert.equal(ownTask.status, 201);
	assert.match(ownTask.data.prompt, /Note from Alice:\n> Alice again/);
});

test("presence routes validate input and keep task-scoped pages private", async (t) => {
	const { app, call } = await startApp(t, () => "ok");
	const owner: Me = { id: "owner", name: "Owner", role: "owner" };
	const scoped = guest(app, { id: "sam", name: "Sam", role: "viewer", taskId: "t1" });
	assert.equal((await call("POST", "/api/presence", { client: "tab-1", view: "canvas", cursor: { x: 1.5, y: -2 } })).status, 200);
	assert.deepEqual(app.presence.list(owner), [{
		client: "tab-1", view: "canvas", by: { id: "owner", name: "Owner" }, cursor: { x: 1.5, y: -2 },
	}]);
	const bad = [
		{ client: "", view: "canvas" },
		{ client: "x".repeat(65), view: "canvas" },
		{ client: 5, view: "canvas" },
		{ client: "tab-2", view: "elsewhere" },
		{ client: "tab-2", view: "canvas", cursor: { x: 100001, y: 0 } },
		{ client: "tab-2", view: "canvas", cursor: { x: 0 } },
	];
	for (const payload of bad) {
		const result = await call("POST", "/api/presence", payload);
		assert.equal(result.status, 400, JSON.stringify(payload));
		assert.equal(typeof result.data.error, "string");
	}
	assert.equal((await call("POST", "/api/presence", { client: "s1", view: "canvas" }, { cookie: scoped.cookie })).status, 403);
	assert.equal((await call("POST", "/api/presence", { client: "s1", view: "task:t2" }, { cookie: scoped.cookie })).status, 403);
	assert.equal((await call("POST", "/api/presence", { client: "s1", view: "task:t1" }, { cookie: scoped.cookie })).status, 200);
	assert.deepEqual(app.presence.list(scoped.me).map((entry) => entry.view), ["task:t1"]);
	assert.equal(app.presence.list(owner).length, 2);
	assert.equal((await call("DELETE", "/api/presence/tab-1")).status, 200);
	assert.equal((await call("DELETE", "/api/presence/s1", undefined, { cookie: scoped.cookie })).status, 200);
	assert.equal((await call("DELETE", `/api/presence/${"x".repeat(65)}`)).status, 400);
	assert.deepEqual(app.presence.list(owner), []);
});

test("presence module scopes, caps, coalesces and fades entries", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const presence = createPresence();
	t.after(() => presence.close());
	const alice: Me = { id: "alice", name: "Alice", role: "viewer" };
	const bob: Me = { id: "bob", name: "Bob", role: "reviewer" };
	const scoped: Me = { id: "sam", name: "Sam", role: "viewer", taskId: "t1" };

	assert.throws(() => presence.update(scoped, { client: "s1", view: "canvas" }), errorStatus(403));
	assert.throws(() => presence.update(scoped, { client: "s2", view: "task:t2" }), errorStatus(403));
	assert.throws(() => presence.update(alice, { client: "", view: "canvas" }), errorStatus(400));
	assert.throws(() => presence.update(alice, { client: "x".repeat(65), view: "canvas" }), errorStatus(400));
	assert.throws(() => presence.update(alice, { client: "a", view: "nope" }), errorStatus(400));
	presence.update(scoped, { client: "s1", view: "task:t1", cursor: { x: 1, y: 2 } });
	for (let i = 0; i < 20; i++) presence.update(alice, { client: `a${i}`, view: "canvas" });
	assert.throws(() => presence.update(alice, { client: "a20", view: "canvas" }), errorStatus(400));
	presence.update(alice, { client: "a0", view: "canvas" });
	assert.equal(presence.list(alice).filter((entry) => entry.by.id === "alice").length, 20);
	presence.update(bob, { client: "b", view: "task:t1" });
	assert.deepEqual(presence.list(scoped).map((entry) => `${entry.by.id}:${entry.client}`), ["sam:s1", "bob:b"]);
	assert.equal(presence.list(bob).filter((entry) => entry.by.id === "bob").length, 1);
	presence.update(bob, { client: "s1", view: "task:t1" });
	assert.equal(presence.list(alice).filter((entry) => entry.client === "s1").length, 2);
	presence.leave(scoped, "s1");
	assert.deepEqual(presence.list(scoped).map((entry) => `${entry.by.id}:${entry.client}`), ["bob:b", "bob:s1"]);
	assert.equal(presence.list(bob).filter((entry) => entry.client === "b").length, 1);

	const live = createPresence();
	t.after(() => live.close());
	let calls = 0;
	let last: Presence[] = [];
	live.onChange(() => {
		calls++;
		last = live.list(alice);
	});
	live.update(alice, { client: "c1", view: "canvas", cursor: { x: 1, y: 1 } });
	assert.equal(calls, 1);
	live.update(alice, { client: "c1", view: "canvas", cursor: { x: 2, y: 2 } });
	live.update(alice, { client: "c2", view: "canvas" });
	assert.equal(calls, 1);
	t.mock.timers.tick(49);
	assert.equal(calls, 1);
	t.mock.timers.tick(1);
	assert.equal(calls, 2);
	assert.equal(last.find((entry) => entry.client === "c1")?.cursor?.x, 2);
	t.mock.timers.tick(9_000);
	assert.equal(calls, 2);
	t.mock.timers.tick(1_000);
	assert.equal(calls, 3);
	assert.equal(live.list(alice).length, 0);
});
