import assert from "node:assert/strict";
import test from "node:test";
import type { Point, Sketch } from "../../src/contracts.ts";
import {
	SKETCH_COLORS,
	boundsOf,
	checkChosenTexts,
	colorFor,
	editRememberedText,
	hitSketch,
	intersects,
	mergeSketches,
	rectBetween,
	rememberTexts,
	simplifyStroke,
	sketchAt,
	sketchBounds,
	sketchesIn,
	strokeBounds,
	textsFor,
} from "../../web/src/screens/canvas/sketch.ts";
import {
	createIdentity,
	createNoteDrafts,
	createNoteQueue,
	removeNote,
	type NewNote,
	movedOn,
	unsentChanges,
} from "../../web/src/screens/canvas/noteSave.ts";

const note = (x: number, y: number, width: number, height: number, text = "note"): Sketch => ({
	id: "n",
	by: { id: "alice", name: "Alice" },
	at: 1,
	kind: "note",
	x,
	y,
	width,
	height,
	text,
	color: "gold",
});

const stroke = (points: Point[]): Sketch => ({
	id: "s",
	by: { id: "bob", name: "Bob" },
	at: 2,
	kind: "stroke",
	points,
	color: "ink",
});

test("simplifyStroke removes redundant points and keeps endpoints", () => {
	const line: Point[] = Array.from({ length: 100 }, (_, i) => ({ x: i, y: 0 }));
	const simplified = simplifyStroke(line, 1.5);
	assert.deepEqual(simplified, [
		{ x: 0, y: 0 },
		{ x: 99, y: 0 },
	]);
	assert.deepEqual(simplifyStroke([]), []);
	assert.deepEqual(simplifyStroke([{ x: 4, y: 5 }]), [
		{ x: 4, y: 5 },
		{ x: 4, y: 5 },
	]);
});

test("simplifyStroke removes consecutive duplicates and keeps corners", () => {
	const input: Point[] = [
		{ x: 0, y: 0 },
		{ x: 0, y: 0 },
		{ x: 10, y: 0 },
		{ x: 10, y: 0 },
		{ x: 10, y: 10 },
	];
	assert.deepEqual(simplifyStroke(input, 0.5), [
		{ x: 0, y: 0 },
		{ x: 10, y: 0 },
		{ x: 10, y: 10 },
	]);
});

test("simplifyStroke respects maxPoints and preserves first and last", () => {
	const circle: Point[] = Array.from({ length: 5000 }, (_, i) => {
		const angle = (i / 5000) * Math.PI * 2;
		return { x: Math.cos(angle) * 100, y: Math.sin(angle) * 100 };
	});
	const simplified = simplifyStroke(circle, 0, 2000);
	assert.equal(simplified.length, 2000);
	assert.deepEqual(simplified[0], circle[0]);
	assert.deepEqual(simplified[simplified.length - 1], circle[circle.length - 1]);
	const tiny = simplifyStroke(circle, 0, 10);
	assert.equal(tiny.length, 10);
	assert.deepEqual(tiny[0], circle[0]);
});

test("bounds cover notes, strokes and selections", () => {
	assert.deepEqual(strokeBounds([{ x: 2, y: 5 }, { x: -3, y: 9 }]), { x: -3, y: 5, width: 5, height: 4 });
	assert.deepEqual(sketchBounds(note(10, 20, 80, 40)), { x: 10, y: 20, width: 80, height: 40 });
	assert.deepEqual(boundsOf([note(10, 20, 80, 40), stroke([{ x: -5, y: 90 }, { x: 50, y: 0 }])]), {
		x: -5,
		y: 0,
		width: 95,
		height: 90,
	});
	assert.equal(boundsOf([]), undefined);
	assert.deepEqual(rectBetween({ x: 10, y: 20 }, { x: 0, y: 0 }), { x: 0, y: 0, width: 10, height: 20 });
});

test("hit testing and box selection find notes and strokes", () => {
	const drawings: Sketch[] = [
		stroke([{ x: 0, y: 0 }, { x: 100, y: 0 }]),
		note(20, 20, 40, 40),
	];
	assert.equal(hitSketch(drawings[0]!, { x: 50, y: 3 }), true);
	assert.equal(hitSketch(drawings[0]!, { x: 50, y: 30 }), false);
	assert.equal(hitSketch(drawings[1]!, { x: 30, y: 30 }), true);
	assert.equal(hitSketch(drawings[1]!, { x: 100, y: 100 }), false);
	assert.equal(sketchAt(drawings, { x: 25, y: 25 })?.kind, "note");
	assert.equal(sketchAt(drawings, { x: 200, y: 200 }), undefined);
	assert.deepEqual(sketchesIn(drawings, { x: 90, y: -5, width: 20, height: 15 }).map((item) => item.kind), ["stroke"]);
	assert.equal(intersects({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 10, width: 1, height: 1 }), true);
});

test("colorFor gives each person a steady colour from the palette", () => {
	for (const id of ["owner", "alice", "bob", "p-123", "someone-else"]) {
		const first = colorFor(id);
		assert.ok(SKETCH_COLORS.includes(first));
		assert.equal(colorFor(id), first);
	}
	const seen = new Set(["alice", "bob", "carol", "dave", "erin", "frank"].map(colorFor));
	assert.ok(seen.size > 1);
});

test("note saves run one after another and the last text wins", async () => {
	const sends: { id: string; patch: Record<string, unknown> }[] = [];
	const releases: (() => void)[] = [];
	const queue = createNoteQueue(async (id, patch) => {
		sends.push({ id, patch });
		await new Promise<void>((resolve) => releases.push(resolve));
	});
	queue.enqueue("n1", { text: "first" });
	queue.enqueue("n1", { text: "second" });
	queue.enqueue("n1", { text: "third" });
	let settled: boolean | undefined;
	const waited = queue.wait("n1").then((ok) => {
		settled = ok;
		return ok;
	});
	assert.equal(sends.length, 1);
	assert.deepEqual(sends[0], { id: "n1", patch: { text: "first" } });
	releases.shift()!();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(sends.length, 2);
	assert.deepEqual(sends[1], { id: "n1", patch: { text: "third" } });
	assert.equal(settled, undefined);
	releases.shift()!();
	assert.equal(await waited, true);
	assert.equal(queue.isSettled("n1"), true);
});

test("a failed note save keeps the local text and offers a retry", async () => {
	const sends: unknown[] = [];
	const queue = createNoteQueue(async (_id, patch) => {
		sends.push(patch);
		if (sends.length === 1) throw new Error("offline");
	});
	queue.enqueue("n1", { text: "keep this" });
	queue.enqueue("n1", { text: "newer text" });
	assert.equal(await queue.wait("n1"), false);
	assert.equal(queue.hasFailed("n1"), true);
	assert.equal(queue.isSettled("n1"), false);
	assert.equal(queue.isBusy("n1"), true);
	assert.equal(queue.retry("n1"), true);
	assert.equal(await queue.wait("n1"), true);
	assert.deepEqual(sends, [{ text: "keep this" }, { text: "newer text" }]);
	assert.equal(queue.hasFailed("n1"), false);
	assert.equal(queue.isSettled("n1"), true);
});

test("send snapshots shown note text and server reloads update clean notes only", () => {
	const shown: Sketch[] = [
		{ ...note(0, 0, 200, 140, "old text"), id: "n1" },
		{ ...note(0, 160, 200, 140, "server text"), id: "n2" },
		stroke([{ x: 0, y: 0 }, { x: 10, y: 0 }]),
	];
	assert.deepEqual(textsFor(shown, ["n1", "s", "missing"]), { n1: "old text" });
	const server: Sketch[] = [
		{ ...note(0, 0, 200, 140, "changed by someone"), id: "n1" },
		{ ...note(0, 160, 200, 140, "new server text"), id: "n2" },
		{ ...note(0, 300, 200, 140, "deleted locally"), id: "n3" },
	];
	const local: Sketch[] = [
		{ ...note(0, 0, 200, 140, "my unsaved edit"), id: "n1" },
		{ ...note(0, 160, 200, 140, "stale local text"), id: "n2" },
		{ ...note(0, 300, 200, 140, "being deleted"), id: "n3" },
		{ ...note(0, 440, 200, 140, "new local note"), id: "temp-1" },
	];
	const merged = mergeSketches(local, server, new Set(["n1", "temp-1"]), new Set(["n3"]));
	const notes = Object.fromEntries(
		merged
			.filter((item): item is Extract<Sketch, { kind: "note" }> => item.kind === "note")
			.map((item) => [item.id, item.text]),
	);
	assert.deepEqual(notes, { n1: "my unsaved edit", n2: "new server text", "temp-1": "new local note" });
});

test("a chosen note remembers its text and another person's change needs a second send", () => {
	const shown: Sketch[] = [
		{ ...note(0, 0, 200, 140, "as chosen"), id: "n1" },
		{ ...note(0, 160, 200, 140, "server text"), id: "n2" },
		stroke([{ x: 0, y: 0 }, { x: 10, y: 0 }]),
	];
	const remembered = rememberTexts(shown, ["n1", "s"]);
	assert.deepEqual(remembered, { n1: "as chosen" });
	const changed = shown.map((item) => (item.id === "n1" ? { ...item, text: "their edit" } : item));
	assert.deepEqual(rememberTexts(changed, ["n1"], remembered), { n1: "as chosen" });
	const own = editRememberedText(remembered, "n1", "my edit");
	assert.deepEqual(own, { n1: "my edit" });
	assert.equal(editRememberedText(remembered, "missing", "x"), remembered);
	const ownCheck = checkChosenTexts(
		shown.map((item) => (item.id === "n1" ? { ...item, text: "my edit" } : item)),
		["n1"],
		own,
	);
	assert.deepEqual(ownCheck.changed, []);
	assert.deepEqual(ownCheck.texts, { n1: "my edit" });
	const first = checkChosenTexts(changed, ["n1"], remembered);
	assert.deepEqual(first.changed, ["n1"]);
	assert.deepEqual(first.snapshot, { n1: "their edit" });
	const unseen = checkChosenTexts(changed, ["n1"], {});
	assert.deepEqual(unseen.changed, ["n1"], "a note without a remembered text is never sent unseen");
	const second = checkChosenTexts(changed, ["n1"], first.snapshot);
	assert.deepEqual(second.changed, []);
	assert.deepEqual(second.texts, { n1: "their edit" });
});

test("a new note keeps its typed text through a failed creation and retries it", async () => {
	const payload: NewNote = { kind: "note", x: 1, y: 2, width: 220, height: 140, text: "", color: "gold" };
	const sent: NewNote[] = [];
	let fail = true;
	const created: { tempId: string; id: string; text: string }[] = [];
	const failed: string[] = [];
	const drafts = createNoteDrafts(
		async (item) => {
			sent.push(item);
			if (fail) throw new Error("offline");
			return { id: "n1", by: { id: "alice", name: "Alice" }, at: 1, ...item };
		},
		{
			onCreated: (tempId, sketch, text) => created.push({ tempId, id: sketch.id, text }),
			onFailed: (tempId) => failed.push(tempId),
		},
	);
	drafts.create("temp-1", payload);
	drafts.setText("temp-1", "typed while offline");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(failed, ["temp-1"]);
	assert.equal(drafts.has("temp-1"), true);
	assert.equal(drafts.hasFailed("temp-1"), true);
	drafts.setText("temp-1", "more typed");
	fail = false;
	assert.equal(drafts.retry("temp-1"), true);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(drafts.has("temp-1"), false);
	assert.deepEqual(created, [{ tempId: "temp-1", id: "n1", text: "more typed" }]);
	assert.equal(sent[1]!.text, "");
});

test("text typed into a new note is saved in the background and kept when its first save fails", async () => {
	const patches: unknown[] = [];
	let failPatch = true;
	const queue = createNoteQueue(async (_id, patch) => {
		patches.push(patch);
		if (failPatch) throw new Error("offline");
	});
	const drafts = createNoteDrafts(
		async (item) => ({ id: "n1", by: { id: "alice", name: "Alice" }, at: 1, ...item }),
		{
			onCreated: (_tempId, created, text) => {
				if (created.kind === "note" && text !== created.text) queue.enqueue(created.id, { text });
			},
		},
	);
	drafts.create("temp-2", { kind: "note", x: 0, y: 0, width: 220, height: 140, text: "", color: "gold" });
	drafts.setText("temp-2", "typed before it exists");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(patches, [{ text: "typed before it exists" }]);
	assert.equal(await queue.wait("n1"), false);
	assert.equal(queue.hasFailed("n1"), true);
	failPatch = false;
	assert.equal(queue.retry("n1"), true);
	assert.equal(await queue.wait("n1"), true);
	assert.deepEqual(patches.at(-1), { text: "typed before it exists" });
});

test("queued saves stop on identity change and send nothing more", async () => {
	const identity = createIdentity();
	const token = identity.generation();
	const sends: unknown[] = [];
	const releases: (() => void)[] = [];
	const queue = createNoteQueue(
		async (_id, patch) => {
			sends.push(patch);
			await new Promise<void>((resolve) => releases.push(resolve));
		},
		{ isCurrent: () => identity.isCurrent(token) },
	);
	queue.enqueue("n1", { text: "first" });
	queue.enqueue("n1", { text: "second" });
	assert.equal(sends.length, 1);
	const waited = queue.wait("n1");
	identity.change();
	releases.shift()!();
	assert.equal(await waited, false);
	assert.equal(sends.length, 1);
	const fresh = createNoteQueue(async () => {
		sends.push("never");
	}, { isCurrent: () => identity.isCurrent(token) });
	fresh.enqueue("n2", { text: "never" });
	assert.equal(sends.length, 1);
});

test("note creation stops on identity change and sends no initial save after", async () => {
	const identity = createIdentity();
	const token = identity.generation();
	const sent: NewNote[] = [];
	let resolveCreate!: (sketch: Sketch) => void;
	let created = 0;
	const drafts = createNoteDrafts(
		async (item) => {
			sent.push(item);
			return new Promise<Sketch>((resolve) => {
				resolveCreate = resolve;
			});
		},
		{
			isCurrent: () => identity.isCurrent(token),
			onCreated: () => created++,
		},
	);
	drafts.create("temp-1", { kind: "note", x: 0, y: 0, width: 220, height: 140, text: "", color: "gold" });
	drafts.setText("temp-1", "typed");
	assert.equal(sent.length, 1);
	identity.change();
	resolveCreate({
		id: "n1",
		by: { id: "alice", name: "Alice" },
		at: 1,
		kind: "note",
		x: 0,
		y: 0,
		width: 220,
		height: 140,
		text: "",
		color: "gold",
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(created, 0);
	assert.equal(drafts.has("temp-1"), false);
	assert.equal(drafts.retry("temp-1"), false);
	assert.equal(sent.length, 1);
});

test("a failed note deletion keeps its unsaved text and retry; a confirmed one drops it", async () => {
	const patches: unknown[] = [];
	let failPatch = true;
	const queue = createNoteQueue(async (_id, patch) => {
		patches.push(patch);
		if (failPatch) throw new Error("offline");
	});
	queue.enqueue("n1", { text: "unsaved text" });
	assert.equal(await queue.wait("n1"), false);
	let resolveDelete!: () => void;
	const deleting = removeNote("n1", {
		send: () =>
			new Promise<void>((resolve) => {
				resolveDelete = resolve;
			}),
		queue,
	});
	assert.equal(queue.hasFailed("n1"), true);
	assert.equal(queue.isSettled("n1"), false);
	resolveDelete();
	assert.deepEqual(await deleting, { status: "deleted" });
	assert.equal(queue.hasFailed("n1"), false);
	assert.equal(queue.isSettled("n1"), true);

	let failDelete = true;
	const queue2 = createNoteQueue(async (_id, patch) => {
		patches.push(patch);
		if (failDelete) throw new Error("offline");
	});
	queue2.enqueue("n2", { text: "first draft" });
	assert.equal(await queue2.wait("n2"), false);
	const removal = await removeNote("n2", {
		send: async () => {
			throw new Error("delete offline");
		},
		queue: queue2,
		pendingText: "newer text",
	});
	assert.equal(removal.status, "failed");
	assert.equal(await queue2.wait("n2"), false);
	assert.equal(queue2.hasFailed("n2"), true);
	assert.equal(queue2.isSettled("n2"), false);
	failDelete = false;
	assert.equal(queue2.retry("n2"), true);
	assert.equal(await queue2.wait("n2"), true);
	assert.deepEqual(patches.at(-1), { text: "newer text" });

	const identity = createIdentity();
	const token = identity.generation();
	identity.change();
	let called = false;
	const stopped = await removeNote("n3", {
		send: async () => {
			called = true;
		},
		queue: queue2,
		isCurrent: () => identity.isCurrent(token),
	});
	assert.deepEqual(stopped, { status: "stopped" });
	assert.equal(called, false);
});

test("recovered text never replaces a note that moved on", () => {
	assert.equal(movedOn("as it was", "as it was", "mine"), false);
	assert.equal(movedOn("mine", "as it was", "mine"), false, "the save arrived after all");
	assert.equal(movedOn("newer", "as it was", "mine"), true);
	assert.equal(movedOn("newer", "as it was", undefined), false, "a move or a colour replaces no text");
});

test("a creation tried again writes only what its author changed since", async () => {
	const by = { id: "rae", name: "Rae" };
	const fields: NewNote = { kind: "note", x: 0, y: 0, width: 220, height: 140, text: "", color: "ink", key: "k" };
	const sent: NewNote[] = [];
	const patches: unknown[] = [];
	let replies = 0;
	const drafts = createNoteDrafts(
		async (note) => {
			sent.push(note);
			if (++replies === 1) throw new Error("the reply was lost");
			// Meanwhile someone else moved it and gave it a colour.
			return { ...fields, x: 900, color: "gold", id: "n1", by, at: 1 };
		},
		{ onCreated: (_, created, _text, draft) => patches.push(unsentChanges(created, draft)) },
	);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	drafts.create("temp", fields);
	await settle();
	drafts.update("temp", { width: 300 });
	drafts.setText("temp", "Hi");
	drafts.retry("temp");
	await settle();
	assert.deepEqual(patches, [{ width: 300, text: "Hi" }]);
	assert.ok(sent.every((note) => note.key === "k" && !("sent" in note)));
});

test("older values queued late never replace newer ones that wait", async () => {
	const sent: unknown[] = [];
	const queue = createNoteQueue(async (id, patch) => {
		sent.push(patch);
		if (sent.length > 1) return;
		queue.enqueue(id, { width: 360 });
		queue.enqueueUnder(id, { width: 300, x: 5 });
	});
	queue.enqueue("n1", { width: 300, x: 5, text: "Hi" });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(sent, [{ width: 300, x: 5, text: "Hi" }, { width: 360, x: 5 }]);
});
