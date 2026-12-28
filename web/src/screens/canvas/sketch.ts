import type { Point, Sketch, SketchColor } from "../../../../src/contracts.ts";

export const SKETCH_COLORS: readonly SketchColor[] = ["ink", "gold", "green", "red", "blue"];

/** Sketch colours mapped to the app's palette variables, so light and dark both stay readable. */
export const SKETCH_COLOR_CSS: Record<SketchColor, string> = {
	ink: "var(--ink)",
	gold: "var(--gilt)",
	green: "var(--ok)",
	red: "var(--bad)",
	blue: "var(--info)",
};

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** A steady palette colour for one person, whichever page or tab they are on. */
export function colorFor(id: string): SketchColor {
	let hash = 2166136261;
	for (let i = 0; i < id.length; i++) {
		hash ^= id.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return SKETCH_COLORS[(hash >>> 0) % SKETCH_COLORS.length]!;
}

function finite(point: Point): boolean {
	return Number.isFinite(point.x) && Number.isFinite(point.y);
}

function segmentDistanceSq(p: Point, a: Point, b: Point): number {
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const lengthSq = dx * dx + dy * dy;
	if (lengthSq === 0) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
	const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq));
	const x = a.x + t * dx;
	const y = a.y + t * dy;
	return (p.x - x) ** 2 + (p.y - y) ** 2;
}

/** Ramer–Douglas–Peucker, iterative so a very long stroke cannot overflow the stack. */
function simplify(points: Point[], tolerance: number): Point[] {
	if (points.length <= 2) return points;
	const keep = new Uint8Array(points.length);
	keep[0] = 1;
	keep[points.length - 1] = 1;
	const stack: [number, number][] = [[0, points.length - 1]];
	const limit = tolerance * tolerance;
	while (stack.length) {
		const [first, last] = stack.pop()!;
		let index = -1;
		let worst = limit;
		for (let i = first + 1; i < last; i++) {
			const distance = segmentDistanceSq(points[i]!, points[first]!, points[last]!);
			if (distance > worst) {
				worst = distance;
				index = i;
			}
		}
		if (index !== -1) {
			keep[index] = 1;
			stack.push([first, index], [index, last]);
		}
	}
	return points.filter((_, i) => keep[i] === 1);
}

/** Reduce a freehand stroke to at most `maxPoints` points, keeping its shape and endpoints. */
export function simplifyStroke(input: Point[], tolerance = 1.5, maxPoints = 2000): Point[] {
	const points: Point[] = [];
	for (const point of input) {
		if (!finite(point)) continue;
		const last = points[points.length - 1];
		if (!last || last.x !== point.x || last.y !== point.y) points.push({ x: point.x, y: point.y });
	}
	if (points.length === 0) return [];
	if (points.length === 1) return [points[0]!, { ...points[0]! }];
	const cap = Math.max(2, Math.floor(maxPoints));
	let reduced = simplify(points, Math.max(0, tolerance));
	if (reduced.length < 2) reduced = [points[0]!, points[points.length - 1]!];
	if (reduced.length > cap) {
		const limited: Point[] = [];
		const lastIndex = reduced.length - 1;
		for (let i = 0; i < cap; i++) {
			limited.push(reduced[Math.round((i * lastIndex) / (cap - 1))]!);
		}
		reduced = limited;
	}
	return reduced.map((point) => ({ x: point.x, y: point.y }));
}

export function rectBetween(a: Point, b: Point): Rect {
	return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

export function strokeBounds(points: Point[]): Rect {
	let left = Infinity;
	let top = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (const point of points) {
		if (!finite(point)) continue;
		left = Math.min(left, point.x);
		right = Math.max(right, point.x);
		top = Math.min(top, point.y);
		bottom = Math.max(bottom, point.y);
	}
	if (left === Infinity) return { x: 0, y: 0, width: 0, height: 0 };
	return { x: left, y: top, width: right - left, height: bottom - top };
}

export function sketchBounds(sketch: Sketch): Rect {
	if (sketch.kind === "note") {
		return {
			x: Math.min(sketch.x, sketch.x + sketch.width),
			y: Math.min(sketch.y, sketch.y + sketch.height),
			width: Math.abs(sketch.width),
			height: Math.abs(sketch.height),
		};
	}
	return strokeBounds(sketch.points);
}

export function boundsOf(sketches: Sketch[]): Rect | undefined {
	let box: Rect | undefined;
	for (const sketch of sketches) {
		const next = sketchBounds(sketch);
		if (!box) {
			box = next;
			continue;
		}
		const right = Math.max(box.x + box.width, next.x + next.width);
		const bottom = Math.max(box.y + box.height, next.y + next.height);
		box.x = Math.min(box.x, next.x);
		box.y = Math.min(box.y, next.y);
		box.width = right - box.x;
		box.height = bottom - box.y;
	}
	return box;
}

export function intersects(a: Rect, b: Rect): boolean {
	return a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;
}

/** Whether a point touches a sketch, with a little slack for fingers and thin strokes. */
export function hitSketch(sketch: Sketch, point: Point, tolerance = 10): boolean {
	if (sketch.kind === "note") {
		const box = sketchBounds(sketch);
		return (
			point.x >= box.x - tolerance &&
			point.x <= box.x + box.width + tolerance &&
			point.y >= box.y - tolerance &&
			point.y <= box.y + box.height + tolerance
		);
	}
	const points = sketch.points;
	if (points.length === 1) {
		const only = points[0]!;
		return (point.x - only.x) ** 2 + (point.y - only.y) ** 2 <= tolerance * tolerance;
	}
	const limit = tolerance * tolerance;
	for (let i = 1; i < points.length; i++) {
		if (segmentDistanceSq(point, points[i - 1]!, points[i]!) <= limit) return true;
	}
	return false;
}

/** The topmost sketch under a point; later sketches are drawn on top. */
export function sketchAt(sketches: Sketch[], point: Point, tolerance = 10): Sketch | undefined {
	for (let i = sketches.length - 1; i >= 0; i--) {
		if (hitSketch(sketches[i]!, point, tolerance)) return sketches[i];
	}
	return undefined;
}

export function sketchesIn(sketches: Sketch[], box: Rect): Sketch[] {
	return sketches.filter((sketch) => intersects(sketchBounds(sketch), box));
}

/** The text of the selected notes as this person sees it, to send with the task. */
export function textsFor(sketches: Sketch[], ids: string[]): Record<string, string> {
	const wanted = new Set(ids);
	const texts: Record<string, string> = {};
	for (const sketch of sketches) {
		if (sketch.kind === "note" && wanted.has(sketch.id)) texts[sketch.id] = sketch.text;
	}
	return texts;
}

/** What each chosen note said when it was chosen, or as this person last edited it. */
export type TextSnapshot = Record<string, string>;

/** Remember the shown text of chosen notes; notes already remembered keep their remembered text. */
export function rememberTexts(sketches: Sketch[], ids: readonly string[], previous: TextSnapshot = {}): TextSnapshot {
	const wanted = new Set(ids);
	const next: TextSnapshot = {};
	for (const sketch of sketches) {
		if (sketch.kind !== "note" || !wanted.has(sketch.id)) continue;
		next[sketch.id] = previous[sketch.id] ?? sketch.text;
	}
	return next;
}

/** This person's own edit to a chosen note becomes the text to send for it. */
export function editRememberedText(snapshot: TextSnapshot, id: string, text: string): TextSnapshot {
	if (!(id in snapshot)) return snapshot;
	return { ...snapshot, [id]: text };
}

export interface ChosenTexts {
	/** Texts to send when nothing changed. */
	texts: Record<string, string>;
	/** Chosen notes whose shown text changed since it was remembered. */
	changed: string[];
	/** The snapshot to keep; changed notes now remember the text the person has been shown. */
	snapshot: TextSnapshot;
}

/** Compare chosen notes with what was remembered, so another person's edit needs a second send to confirm. */
export function checkChosenTexts(sketches: Sketch[], ids: readonly string[], snapshot: TextSnapshot): ChosenTexts {
	const wanted = new Set(ids);
	const texts: Record<string, string> = {};
	const changed: string[] = [];
	const next: TextSnapshot = {};
	for (const sketch of sketches) {
		if (sketch.kind !== "note" || !wanted.has(sketch.id)) continue;
		const before = snapshot[sketch.id];
		texts[sketch.id] = before ?? "";
		if (before !== sketch.text) {
			changed.push(sketch.id);
			next[sketch.id] = sketch.text;
		} else {
			next[sketch.id] = before;
		}
	}
	return { texts, changed, snapshot: next };
}

/** Take fresh server sketches for clean notes while keeping local edits and new notes. */
export function mergeSketches(
	local: Sketch[],
	server: Sketch[],
	keep: ReadonlySet<string>,
	skip: ReadonlySet<string> = new Set(),
): Sketch[] {
	const localById = new Map(local.map((item) => [item.id, item]));
	const serverIds = new Set(server.map((item) => item.id));
	const merged: Sketch[] = [];
	for (const item of server) {
		if (skip.has(item.id)) continue;
		merged.push(keep.has(item.id) ? localById.get(item.id) ?? item : item);
	}
	for (const item of local) {
		if (skip.has(item.id) || serverIds.has(item.id)) continue;
		if (keep.has(item.id)) merged.push(item);
	}
	return merged;
}
