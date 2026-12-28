import { createHash } from "node:crypto";
import type { Hono } from "hono";
import type { CanvasView, Sketch, SketchColor } from "../../contracts.ts";
import { UserError } from "../../errors.ts";
import { newId } from "../../store.ts";
import { atLeast, type Env } from "../access.ts";
import { recordActivity } from "../activity.ts";
import type { App } from "../app.ts";
import { body, quoteLines, text } from "../input.ts";
import { coordinate, point } from "../presence.ts";

function color(value: unknown): SketchColor {
	if (value === "ink" || value === "gold" || value === "green" || value === "red" || value === "blue") return value;
	throw new UserError(400, "Choose ink, gold, green, red or blue.");
}

function note(data: Record<string, unknown>) {
	const content = text(data.text, "text");
	if (content.length > 4000) throw new UserError(400, "Keep the note to 4000 characters.");
	const width = coordinate(data.width);
	const height = coordinate(data.height);
	if (width <= 0 || height <= 0) throw new UserError(400, "Give the note a positive width and height.");
	return { ...point(data), width, height, text: content, color: color(data.color) };
}

function drawing(sketches: Sketch[]): string {
	const omitted = "The drawing was omitted because it exceeds 12 KB.";
	let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
	let lines = "";
	for (const sketch of sketches) {
		if (sketch.kind !== "stroke") continue;
		const points = sketch.points.map((p) => {
			const x = Math.round(p.x);
			const y = Math.round(p.y);
			left = Math.min(left, x);
			right = Math.max(right, x);
			top = Math.min(top, y);
			bottom = Math.max(bottom, y);
			return `${x},${y}`;
		});
		const stroke = sketch.color === "ink" ? "black" : sketch.color;
		lines += `<polyline stroke="${stroke}" points="${points.join(" ")}"/>`;
		if (lines.length > 12 * 1024) return omitted;
	}
	if (!lines) return "";
	// Leave room for the stroke even on a horizontal or vertical line.
	const box = `${left - 1} ${top - 1} ${right - left + 2} ${bottom - top + 2}`;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" fill="none">${lines}</svg>`;
	return Buffer.byteLength(svg) > 12 * 1024 ? omitted : svg;
}

export function canvasRoutes(http: Hono<Env>, { store, engine, presence }: App): void {
	function canvas(): CanvasView {
		const positions = Object.fromEntries(store.list("position").map(({ id, x, y }) => [id, { x, y }]));
		return { positions, sketches: store.list("sketch") };
	}

	function sketch(id: string): Sketch {
		const found = store.get("sketch", id);
		if (!found) throw new UserError(404, "There is no such sketch.");
		return found;
	}

	http.get("/api/canvas", (c) => c.json(canvas()));

	http.put("/api/canvas/positions", async (c) => {
		const { positions } = await body(c);
		if (!positions || typeof positions !== "object" || Array.isArray(positions)) {
			throw new UserError(400, "Send positions by stage name.");
		}
		const changes = Object.entries(positions).map(([id, value]) => {
			if (!id.trim() || id.length > 256 || id.includes("\0")) throw new UserError(400, "Give each position a short stage name.");
			return { id, position: value === null ? null : point(value) };
		});
		for (const { id, position } of changes) {
			if (position) store.put("position", { id, ...position });
			else store.remove("position", id);
		}
		return c.json(canvas());
	});

	http.post("/api/canvas/sketches", async (c) => {
		const data = await body(c);
		const { id, name } = c.get("me");
		const { key } = data;
		if (key !== undefined && (typeof key !== "string" || !key || key.length > 64)) throw new UserError(400, "Give a short key.");
		// A reply can get lost: asking again with the same key must not make a second sketch.
		const sketchId = key === undefined ? newId() : createHash("sha256").update(`${id}\0${key}`).digest("hex").slice(0, 16);
		const made = store.get("sketch", sketchId);
		if (made && key !== undefined) return c.json(made, 201);
		const base = { id: sketchId, by: { id, name }, at: Date.now() };
		let created: Sketch;
		if (data.kind === "note") {
			created = { ...base, kind: "note", ...note(data) };
		} else if (data.kind === "stroke") {
			if (!Array.isArray(data.points) || data.points.length < 2 || data.points.length > 2000) {
				throw new UserError(400, "Draw a stroke with 2 to 2000 points.");
			}
			created = { ...base, kind: "stroke", points: data.points.map(point), color: color(data.color) };
		} else throw new UserError(400, "Choose a note or a stroke.");
		if (store.list("sketch").length >= 2000) throw new UserError(409, "Remove a sketch before adding more than 2000.");
		return c.json(store.create("sketch", created), 201);
	});

	http.patch("/api/canvas/sketches/:id", async (c) => {
		const data = await body(c);
		const current = sketch(c.req.param("id"));
		if (current.kind !== "note") throw new UserError(400, "Only notes can be edited.");
		if (!Object.keys(data).some((key) => ["x", "y", "width", "height", "text", "color"].includes(key))) {
			throw new UserError(400, "Change the note's position, size, text or color.");
		}
		const writer = current.editedBy ?? current.by;
		if (data.was !== undefined && data.was !== current.text && writer.id !== c.get("me").id) {
			throw new UserError(409, "Someone else changed this note.");
		}
		const updated = { ...current, ...note({ ...current, ...data }) };
		if (updated.text !== current.text) {
			const { id, name } = c.get("me");
			if (id === current.by.id) delete updated.editedBy;
			else updated.editedBy = { id, name };
		}
		return c.json(store.put("sketch", updated));
	});

	http.delete("/api/canvas/sketches/:id", (c) => {
		const current = sketch(c.req.param("id"));
		const me = c.get("me");
		if (current.by.id !== me.id && !atLeast(me, "collaborator")) {
			throw new UserError(403, "Only the author, a collaborator or the owner can delete this sketch.");
		}
		store.remove("sketch", current.id);
		return c.json({ ok: true });
	});

	http.post("/api/canvas/sketches/task", async (c) => {
		const { ids, texts, prompt = "" } = await body(c);
		if (!Array.isArray(ids) || ids.length > 2000) throw new UserError(400, "Choose up to 2000 sketches.");
		if (!texts || typeof texts !== "object" || Array.isArray(texts)) {
			throw new UserError(400, "Send the text of each chosen note as you saw it.");
		}
		const seen = texts as Record<string, unknown>;
		const selected = Array.from(new Set(ids), (id) => {
			if (typeof id !== "string" || !id.trim() || id.length > 256) throw new UserError(400, "Give a valid sketch id.");
			const item = store.get("sketch", id);
			if (!item) {
				if (typeof seen[id] === "string") throw new UserError(409, "A note you chose is no longer there. Check the canvas and try again.");
				throw new UserError(404, "There is no such sketch.");
			}
			if (item.kind === "note") {
				const before = seen[id];
				if (typeof before !== "string") throw new UserError(400, "Send the text of each chosen note as you saw it.");
				if (before.length > 4000) throw new UserError(400, "Keep the note to 4000 characters.");
				if (before !== item.text) throw new UserError(409, "A note changed since you chose it. Check its new text and try again.");
			}
			return item;
		});
		const notes = selected.filter((item) => item.kind === "note").sort((a, b) => a.y - b.y || a.x - b.x);
		const instruction = text(prompt, "prompt").trim();
		const noteBlocks = notes
			.filter((item) => item.text.trim())
			.map((item) => {
				const author = item.editedBy ?? item.by;
				const started = item.editedBy ? ` (started by ${item.by.name})` : "";
				return `Note from ${author.name}${started}:\n${quoteLines(item.text.trim())}`;
			});
		if (!instruction && !noteBlocks.length) throw new UserError(400, "Describe the task or choose a note with text.");
		const parts: string[] = [];
		if (instruction) parts.push(instruction);
		if (noteBlocks.length) parts.push(`${instruction ? "These canvas notes go with it" : "Do what these canvas notes ask for"}, each quoted under its author:\n\n${noteBlocks.join("\n\n")}`);
		const svg = drawing(selected);
		if (svg) parts.push(svg);
		const { id, name } = c.get("me");
		const createdBy = { id, name };
		const task = engine.create({ title: (instruction || notes.find((item) => item.text.trim())!.text.trim()).split("\n")[0]!.slice(0, 80), prompt: parts.join("\n\n"), createdBy });
		recordActivity(store, createdBy, "created a task from the canvas", { taskId: task.id, subject: task.title });
		return c.json(task, 201);
	});

	http.post("/api/presence", async (c) => {
		const { client, view, cursor } = await body(c);
		presence.update(c.get("me"), {
			client: text(client, "client"), view: text(view, "view"),
			cursor: cursor === undefined ? undefined : point(cursor),
		});
		return c.json({ ok: true });
	});

	http.delete("/api/presence/:client", (c) => {
		presence.leave(c.get("me"), c.req.param("client"));
		return c.json({ ok: true });
	});
}
