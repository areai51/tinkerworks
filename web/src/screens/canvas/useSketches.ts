import {
	useEffect,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	type RefObject,
} from "react";
import type { CanvasView, Point, Sketch, SketchColor, Task } from "../../../../src/contracts.ts";
import { ApiError, api, errorText } from "../../api.ts";
import { refreshAll, type Resource } from "../../live.ts";
import { getMe, onIdentityChange } from "../../me.ts";
import { href, navigate } from "../../router.ts";
import {
	createIdentity,
	createNoteDrafts,
	createNoteQueue,
	removeNote,
	type Identity,
	movedOn,
	type NewNote,
	type NoteDraftQueue,
	type NotePatch,
	type NoteQueue,
	unsentChanges,
} from "./noteSave.ts";
import {
	checkChosenTexts,
	editRememberedText,
	mergeSketches,
	rectBetween,
	rememberTexts,
	simplifyStroke,
	sketchAt,
	sketchBounds,
	sketchesIn,
	type Rect,
	type TextSnapshot,
} from "./sketch.ts";

export type SketchTool = "select" | "pen" | "note" | "eraser";
type Note = Extract<Sketch, { kind: "note" }>;

/** Note work that failed to save before the canvas was left. It is tried again when the canvas opens. */
const unsaved = {
	/** base: the text the change was made to. */
	changes: new Map<string, { patch: NotePatch; base?: string }>(),
	notes: new Set<NewNote>(),
	/** Tells the canvas that is open now, when a save of an earlier one fails late. */
	arrived: undefined as (() => void) | undefined,
};
onIdentityChange(() => {
	unsaved.changes.clear();
	unsaved.notes.clear();
});

export type Flow = {
	screenToFlowPosition: (
		position: { x: number; y: number },
		options?: { snapToGrid?: boolean; snapGrid?: [number, number] },
	) => Point;
	getZoom: () => number;
};

export interface SketchOptions {
	canvas: Resource<CanvasView>;
	flow: Flow;
	container: RefObject<HTMLDivElement | null>;
	canSketch: boolean;
	canSend: boolean;
	obstacles: () => { all: Rect[]; stages: Rect[] };
}

const NOTE_WIDTH = 220;
const NOTE_HEIGHT = 140;
const MIN_NOTE_WIDTH = 140;
const MIN_NOTE_HEIGHT = 96;
const TEXT_SAVE_MS = 500;
const NOTE_GAP = 8;

type Gesture =
	| { kind: "pen"; pointerId: number; color: SketchColor; points: Point[] }
	| { kind: "eraser"; pointerId: number; erased: Set<string> }
	| { kind: "select"; pointerId: number; startScreen: Point; start: Point; end?: Point; moved: boolean };

function clampCoord(value: number): number {
	return Math.max(-100000, Math.min(100000, value));
}

export function useSketches({ canvas, flow, container, canSketch, canSend, obstacles }: SketchOptions) {
	const [sketches, setSketches] = useState<Sketch[]>([]);
	const [tool, setToolState] = useState<SketchTool>("select");
	const [color, setColor] = useState<SketchColor>("ink");
	const [visible, setVisible] = useState(true);
	const [choosing, setChoosing] = useState(false);
	const [selection, setSelection] = useState<string[]>([]);
	const [instruction, setInstruction] = useState("");
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string>();
	const [error, setError] = useState<string>();
	const [retryable, setRetryable] = useState(false);
	const [notice, setNotice] = useState<string>();
	const [draftStroke, setDraftStroke] = useState<Point[]>();
	const [selectionBox, setSelectionBox] = useState<Rect>();
	const [activeNote, setActiveNote] = useState<string>();
	const [focusNote, setFocusNote] = useState<string>();

	const sketchesRef = useRef(sketches);
	sketchesRef.current = sketches;
	const selectionRef = useRef(selection);
	selectionRef.current = selection;
	const rememberedTexts = useRef<TextSnapshot>({});
	const takeOverAfterReload = useRef(false);
	const identityRef = useRef<Identity | null>(null);
	if (!identityRef.current) identityRef.current = createIdentity();
	const identity = identityRef.current;
	const ownerRef = useRef<number | null>(null);
	if (ownerRef.current === null) ownerRef.current = identity.generation();
	const owner = ownerRef.current;
	const identityRelease = useRef<(() => void) | undefined>(undefined);
	const sendingRef = useRef(false);
	const dirty = useRef(new Set<string>());
	const creating = useRef(new Set<string>());
	const deleting = useRef(new Set<string>());
	const dragging = useRef(new Set<string>());
	const failedNotes = useRef(new Set<string>());
	/** Each note's text on the server, as this page last saw it. */
	const bases = useRef(new Map<string, string>());
	/** Notes whose save failed once: by now someone else may have changed them. */
	const late = useRef(new Set<string>());
	const timers = useRef(new Map<string, number>());
	const needsSync = useRef(false);
	const gesture = useRef<Gesture | undefined>(undefined);
	const noteCleanup = useRef<(() => void) | undefined>(undefined);
	const alive = useRef(true);
	const seq = useRef(0);
	const queueRef = useRef<NoteQueue | undefined>(undefined);
	if (!queueRef.current) {
		queueRef.current = createNoteQueue(
			async (id, patch) => {
				const was = late.current.has(id) && patch.text !== undefined ? bases.current.get(id) : undefined;
				try {
					await api(`/api/canvas/sketches/${encodeURIComponent(id)}`, "PATCH", { ...patch, ...(was !== undefined && { was }) });
				} catch (failure) {
					if (was === undefined || !(failure instanceof ApiError) || failure.status !== 409 || !identity.isCurrent(owner)) throw failure;
					if (!keepBoth(id, patch.text!)) throw failure;
					saveLayout(id, patch);
					return;
				}
				// A move or a resize says nothing about the text: that stays guarded until a text is accepted.
				if (patch.text !== undefined) {
					late.current.delete(id);
					bases.current.set(id, patch.text);
				}
			},
			{
				isCurrent: () => identity.isCurrent(owner),
				onSaved: (id) => {
					failedNotes.current.delete(id);
					if (alive.current) {
						setRetryable(failedNotes.current.size > 0);
						if (failedNotes.current.size === 0) setError(undefined);
					}
					maybeReleaseIdentity();
				},
				onDone: (id) => {
					if (alive.current) clearIfDone(id);
					maybeReleaseIdentity();
				},
				onFailed: (id, failure) => {
					if (
						!sketchesRef.current.some((item) => item.id === id) &&
						!deleting.current.has(id) &&
						!dirty.current.has(id)
					)
						return;
					failedNotes.current.add(id);
					late.current.add(id);
					dirty.current.add(id);
					if (!alive.current) keepUnsaved(id);
					if (alive.current) {
						setRetryable(true);
						setError(`The note could not be saved: ${errorText(failure)}`);
					}
					maybeReleaseIdentity();
				},
			},
		);
	}
	const queue = queueRef.current;
	const draftsRef = useRef<NoteDraftQueue | undefined>(undefined);
	if (!draftsRef.current) {
		draftsRef.current = createNoteDrafts((note) => api<Sketch>("/api/canvas/sketches", "POST", note), {
			isCurrent: () => identity.isCurrent(owner),
			onCreated: (tempId, created, _text, draft) => draftCreated(tempId, created, unsentChanges(created, draft)),
			onFailed: (tempId, failure) => draftFailed(tempId, failure),
		});
	}
	const drafts = draftsRef.current;

	function toFlow(position: { x: number; y: number }): Point {
		return flow.screenToFlowPosition(position, { snapToGrid: false });
	}

	function placeNote(preferred: Point): Point {
		const el = container.current;
		const rect = el?.getBoundingClientRect();
		let view: Rect | undefined;
		if (rect && rect.width > 0 && rect.height > 0) {
			const topLeft = toFlow({ x: rect.left, y: rect.top });
			const bottomRight = toFlow({ x: rect.right, y: rect.bottom });
			view = {
				x: Math.min(topLeft.x, bottomRight.x),
				y: Math.min(topLeft.y, bottomRight.y),
				width: Math.abs(bottomRight.x - topLeft.x),
				height: Math.abs(bottomRight.y - topLeft.y),
			};
		}
		const { all, stages } = obstacles();
		const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
		let x = preferred.x;
		let y = preferred.y;
		if (view) {
			const minX = view.x + NOTE_GAP;
			const maxX = view.x + view.width - NOTE_WIDTH - NOTE_GAP;
			const minY = view.y + NOTE_GAP;
			const maxY = view.y + view.height - NOTE_HEIGHT - NOTE_GAP;
			if (maxX >= minX) x = clamp(x, minX, maxX);
			if (maxY >= minY) y = clamp(y, minY, maxY);
		}
		const free = (blocks: Rect[], left: number, top: number) =>
			!blocks.some(
				(box) =>
					left < box.x + box.width + NOTE_GAP &&
					left + NOTE_WIDTH > box.x - NOTE_GAP &&
					top < box.y + box.height + NOTE_GAP &&
					top + NOTE_HEIGHT > box.y - NOTE_GAP,
			);
		if (free(all, x, y) || !view) return { x: Math.round(x), y: Math.round(y) };
		const minX = view.x + NOTE_GAP;
		const maxX = view.x + view.width - NOTE_WIDTH - NOTE_GAP;
		const minY = view.y + NOTE_GAP;
		const maxY = view.y + view.height - NOTE_HEIGHT - NOTE_GAP;
		if (maxX < minX || maxY < minY) return { x: Math.round(x), y: Math.round(y) };
		const findFree = (blocks: Rect[]): Point | undefined => {
			const xs = new Set<number>([minX, maxX]);
			const ys = new Set<number>([minY, maxY]);
			for (const box of blocks) {
				xs.add(clamp(box.x - NOTE_WIDTH - NOTE_GAP, minX, maxX));
				xs.add(clamp(box.x + box.width + NOTE_GAP, minX, maxX));
				ys.add(clamp(box.y - NOTE_HEIGHT - NOTE_GAP, minY, maxY));
				ys.add(clamp(box.y + box.height + NOTE_GAP, minY, maxY));
			}
			let best: Point | undefined;
			let bestDistance = Infinity;
			for (const candidateX of xs) {
				for (const candidateY of ys) {
					if (!free(blocks, candidateX, candidateY)) continue;
					const distance = (candidateX - x) ** 2 + (candidateY - y) ** 2;
					if (distance < bestDistance) {
						bestDistance = distance;
						best = { x: candidateX, y: candidateY };
					}
				}
			}
			return best;
		};
		const best = findFree(all) ?? findFree(stages);
		return best
			? { x: Math.round(best.x), y: Math.round(best.y) }
			: { x: Math.round(x), y: Math.round(y) };
	}

	const serverSketches = canvas.data?.sketches;
	const clean = () =>
		dirty.current.size === 0 &&
		creating.current.size === 0 &&
		deleting.current.size === 0 &&
		dragging.current.size === 0;

	useEffect(() => {
		alive.current = true;
		const release = onIdentityChange(() => {
			identity.change();
			queue.cancel();
			drafts.cancel();
			for (const timer of timers.current.values()) window.clearTimeout(timer);
			timers.current.clear();
			maybeReleaseIdentity();
		});
		identityRelease.current = release;
		unsaved.arrived = canvas.reload;
		return () => {
			alive.current = false;
			unsaved.arrived = undefined;
			const pendingTimers = [...timers.current.entries()];
			timers.current.clear();
			for (const [id, timer] of pendingTimers) {
				window.clearTimeout(timer);
				const latest = sketchesRef.current.find((item) => item.id === id);
				if (latest?.kind === "note" && !drafts.has(id)) dispatchSave(id, { text: latest.text });
			}
			for (const id of failedNotes.current) keepUnsaved(id);
			noteCleanup.current?.();
			maybeReleaseIdentity();
		};
	}, []);

	useEffect(() => {
		rememberedTexts.current = rememberTexts(sketchesRef.current, selection, rememberedTexts.current);
	}, [selection]);

	useEffect(() => {
		if (!serverSketches) return;
		const keep = new Set<string>([...dirty.current, ...creating.current, ...dragging.current, ...failedNotes.current]);
		for (const item of serverSketches) if (item.kind === "note" && !keep.has(item.id)) bases.current.set(item.id, item.text);
		const skip = new Set(deleting.current);
		const merged = mergeSketches(sketchesRef.current, serverSketches, keep, skip);
		if (takeOverAfterReload.current) {
			takeOverAfterReload.current = false;
			rememberedTexts.current = rememberTexts(merged, selectionRef.current);
		}
		const again: Sketch[] = [];
		const apart: { id: string; text: string }[] = [];
		for (const item of canSketch ? merged : []) {
			const change = unsaved.changes.get(item.id);
			if (item.kind !== "note" || !change) continue;
			// Text being typed here counts as newer, even when it is back to what it once was.
			const typing = dirty.current.has(item.id) && change.patch.text !== undefined && change.patch.text !== item.text;
			if (typing || movedOn(item.text, change.base, change.patch.text)) apart.push({ id: item.id, text: change.patch.text! });
			else again.push(item);
		}
		setSketches(merged.map((item) => (again.includes(item) ? ({ ...item, ...unsaved.changes.get(item.id)!.patch } as Note) : item)));
		// A note this view does not know yet keeps its text here until a fresher view arrives.
		for (const { id } of again) {
			const { patch, base } = unsaved.changes.get(id)!;
			unsaved.changes.delete(id);
			late.current.add(id);
			if (base !== undefined) bases.current.set(id, base);
			dispatchSave(id, patch);
		}
		for (const { id, text } of apart) {
			if (!keepBoth(id, text, merged)) continue;
			saveLayout(id, unsaved.changes.get(id)!.patch);
			unsaved.changes.delete(id);
		}
		if (canSketch) {
			for (const note of unsaved.notes) startNote(note);
			unsaved.notes.clear();
		}
		if (!clean()) needsSync.current = true;
	}, [serverSketches]);

	function syncIfClean() {
		if (!clean()) return;
		if (needsSync.current) {
			needsSync.current = false;
			canvas.reload();
		}
	}

	function keepUnsaved(id: string) {
		const note = drafts.get(id);
		const patch = queue.unsaved(id);
		if (note) unsaved.notes.add(note);
		else if (patch) unsaved.changes.set(id, { patch, base: bases.current.get(id) });
		if (note || patch) unsaved.arrived?.();
	}

	/** The note was changed before this text could be saved: that change stays, and this becomes a note of its own. */
	function keepBoth(id: string, text: string, among = sketchesRef.current): boolean {
		const note = among.find((item) => item.id === id);
		if (note?.kind !== "note") return false;
		const { kind, x, y, width, height, color } = note;
		const free = placeNote({ x: x + width + NOTE_GAP, y });
		const own: NewNote = { kind, x: clampCoord(free.x), y: clampCoord(free.y), width, height, color, text };
		// Signed out meanwhile: it waits for the same person to come back.
		if (!startNote(own)) unsaved.notes.add(own);
		needsSync.current = true;
		setNotice("A note was changed before your earlier text was saved. The change is still there, and your earlier text is in a new note.");
		return true;
	}

	function clearIfDone(id: string) {
		if (queue.isBusy(id) || queue.hasFailed(id) || failedNotes.current.has(id)) return;
		if (timers.current.has(id) || dragging.current.has(id)) return;
		dirty.current.delete(id);
		syncIfClean();
	}

	function maybeReleaseIdentity() {
		if (alive.current) return;
		if (sendingRef.current) return;
		if (queue.hasWork() || drafts.isBusy()) return;
		if (timers.current.size > 0) return;
		identityRelease.current?.();
		identityRelease.current = undefined;
	}

	function draftCreated(tempId: string, created: Sketch, patch: NotePatch) {
		creating.current.delete(tempId);
		failedNotes.current.delete(tempId);
		dirty.current.delete(tempId);
		// After a lost reply this note may have been on the canvas for a while already, and be in use here.
		const here = dirty.current.has(created.id) ? sketchesRef.current.find((item) => item.id === created.id) : undefined;
		if (here?.kind === "note") {
			const { text, ...layout } = patch;
			if (Object.keys(layout).length) dispatchSave(created.id, layout);
			if (text !== undefined && text !== here.text) keepBoth(created.id, text);
		} else {
			// Notes start empty.
			bases.current.set(created.id, "");
			late.current.add(created.id);
			if (Object.keys(patch).length) dispatchSave(created.id, patch);
		}
		if (!alive.current) {
			maybeReleaseIdentity();
			return;
		}
		setSketches((old) =>
			old
				// Exactly one of the two stays: the one in use, or the draft.
				.filter((item) => item.id !== (here ? tempId : created.id))
				.map((item) => (item.id === tempId ? ({ ...created, ...patch } as Sketch) : item)),
		);
		setActiveNote((current) => (current === tempId ? created.id : current));
		setFocusNote((current) => (current === tempId ? created.id : current));
		setSelection((current) => [...new Set(current.map((item) => (item === tempId ? created.id : item)))]);
		setRetryable(failedNotes.current.size > 0);
		if (failedNotes.current.size === 0) setError(undefined);
		syncIfClean();
		maybeReleaseIdentity();
	}

	function draftFailed(tempId: string, failure: unknown) {
		creating.current.delete(tempId);
		failedNotes.current.add(tempId);
		dirty.current.add(tempId);
		if (!alive.current) keepUnsaved(tempId);
		if (alive.current) {
			setRetryable(true);
			setError(`The note could not be saved: ${errorText(failure)}`);
		}
		maybeReleaseIdentity();
	}

	function dispatchSave(id: string, patch: NotePatch) {
		dirty.current.add(id);
		queue.enqueue(id, patch);
	}

	/** The part of an older change that is still good when its text went elsewhere. */
	function saveLayout(id: string, { text: _, ...layout }: NotePatch) {
		if (!Object.keys(layout).length) return;
		dirty.current.add(id);
		queue.enqueueUnder(id, layout);
	}

	function retrySaves() {
		setNotice(undefined);
		for (const id of [...failedNotes.current]) {
			if (drafts.has(id)) {
				drafts.retry(id);
				continue;
			}
			if (!sketchesRef.current.some((item) => item.id === id && item.kind === "note")) {
				failedNotes.current.delete(id);
				continue;
			}
			queue.retry(id);
		}
		if (!alive.current) return;
		setRetryable(failedNotes.current.size > 0);
		if (failedNotes.current.size === 0) setError(undefined);
	}

	function scheduleTextSave(id: string) {
		dirty.current.add(id);
		const existing = timers.current.get(id);
		if (existing !== undefined) window.clearTimeout(existing);
		const timer = window.setTimeout(() => {
			timers.current.delete(id);
			const latest = sketchesRef.current.find((item) => item.id === id);
			if (latest?.kind !== "note") {
				clearIfDone(id);
				return;
			}
			dispatchSave(id, { text: latest.text });
		}, TEXT_SAVE_MS);
		timers.current.set(id, timer);
	}

	function startNote(fields: NewNote): string | undefined {
		const me = getMe();
		if (!me) return undefined;
		const tempId = `temp-${++seq.current}`;
		creating.current.add(tempId);
		setSketches((old) => [...old, { ...fields, id: tempId, by: { id: me.id, name: me.name }, at: Date.now() }]);
		drafts.create(tempId, { ...fields, key: fields.key ?? `${Date.now()}-${Math.random()}` });
		return tempId;
	}

	function addNote(preferred: Point): string | undefined {
		if (!canSketch) return undefined;
		setNotice(undefined);
		const point = placeNote(preferred);
		const tempId = startNote({
			kind: "note",
			x: Math.round(clampCoord(point.x)),
			y: Math.round(clampCoord(point.y)),
			width: NOTE_WIDTH,
			height: NOTE_HEIGHT,
			text: "",
			color,
		});
		setFocusNote(tempId);
		setActiveNote(tempId);
		return tempId;
	}

	function addNoteAtCenter() {
		const rect = container.current?.getBoundingClientRect();
		if (!rect) return;
		const point = toFlow({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
		addNote({ x: point.x - NOTE_WIDTH / 2, y: point.y - NOTE_HEIGHT / 2 });
	}

	function addStroke(points: Point[], strokeColor: SketchColor) {
		const simplified = simplifyStroke(points, 1.5, 2000);
		if (!simplified.length) return;
		const me = getMe();
		if (!me) return;
		const tempId = `temp-${++seq.current}`;
		const stroke: Sketch = {
			id: tempId,
			by: { id: me.id, name: me.name },
			at: Date.now(),
			kind: "stroke",
			points: simplified,
			color: strokeColor,
		};
		creating.current.add(tempId);
		setSketches((old) => [...old, stroke]);
		void (async () => {
			try {
				if (!identity.isCurrent(owner)) {
					creating.current.delete(tempId);
					return;
				}
				const created = await api<Sketch>("/api/canvas/sketches", "POST", {
					kind: "stroke",
					points: simplified,
					color: strokeColor,
				});
				if (!alive.current || !identity.isCurrent(owner)) return;
				creating.current.delete(tempId);
				setSketches((old) => old.map((item) => (item.id === tempId ? created : item)));
				if (failedNotes.current.size === 0) setError(undefined);
				syncIfClean();
			} catch (failure) {
				creating.current.delete(tempId);
				if (!alive.current) return;
				setSketches((old) => old.filter((item) => item.id !== tempId));
				setError(`The drawing could not be saved: ${errorText(failure)}`);
			}
		})();
	}

	async function removeSketch(id: string) {
		if (!canSketch || creating.current.has(id)) return;
		const backup = sketchesRef.current.find((item) => item.id === id);
		if (!backup) return;
		if (drafts.has(id)) {
			drafts.forget(id);
			const timer = timers.current.get(id);
			if (timer !== undefined) {
				window.clearTimeout(timer);
				timers.current.delete(id);
			}
			dirty.current.delete(id);
			failedNotes.current.delete(id);
			setSketches((old) => old.filter((item) => item.id !== id));
			setSelection((old) => old.filter((item) => item !== id));
			setActiveNote((current) => (current === id ? undefined : current));
			setFocusNote((current) => (current === id ? undefined : current));
			setRetryable(failedNotes.current.size > 0);
			if (failedNotes.current.size === 0) setError(undefined);
			return;
		}
		const timer = timers.current.get(id);
		const hadTimer = timer !== undefined;
		if (timer !== undefined) {
			window.clearTimeout(timer);
			timers.current.delete(id);
		}
		setSketches((old) => old.filter((item) => item.id !== id));
		setSelection((old) => old.filter((item) => item !== id));
		setActiveNote((current) => (current === id ? undefined : current));
		setFocusNote((current) => (current === id ? undefined : current));
		deleting.current.add(id);
		const result = await removeNote(id, {
			send: (noteId) => api(`/api/canvas/sketches/${encodeURIComponent(noteId)}`, "DELETE"),
			queue,
			pendingText: hadTimer && backup.kind === "note" ? backup.text : undefined,
			isCurrent: () => identity.isCurrent(owner),
		});
		deleting.current.delete(id);
		if (result.status === "deleted") {
			failedNotes.current.delete(id);
			dirty.current.delete(id);
			if (!alive.current) {
				maybeReleaseIdentity();
				return;
			}
			setRetryable(failedNotes.current.size > 0);
			if (failedNotes.current.size === 0) setError(undefined);
			syncIfClean();
			maybeReleaseIdentity();
			return;
		}
		if (result.status === "stopped") {
			maybeReleaseIdentity();
			return;
		}
		if (queue.hasFailed(id)) {
			failedNotes.current.add(id);
			dirty.current.add(id);
		}
		if (!alive.current) {
			maybeReleaseIdentity();
			return;
		}
		setSketches((old) => (old.some((item) => item.id === id) ? old : [...old, backup]));
		setRetryable(failedNotes.current.size > 0);
		setError(`The sketch could not be removed: ${errorText(result.failure)}`);
		syncIfClean();
		maybeReleaseIdentity();
	}

	function editNoteText(id: string, text: string) {
		if (!canSketch) return;
		const clipped = text.slice(0, 4000);
		setSketches((old) => old.map((item) => (item.id === id && item.kind === "note" ? { ...item, text: clipped } : item)));
		rememberedTexts.current = editRememberedText(rememberedTexts.current, id, clipped);
		if (drafts.has(id)) {
			drafts.setText(id, clipped);
			return;
		}
		if (creating.current.has(id)) return;
		scheduleTextSave(id);
	}

	function flushNote(id: string) {
		const timer = timers.current.get(id);
		if (timer === undefined) return;
		window.clearTimeout(timer);
		timers.current.delete(id);
		const latest = sketchesRef.current.find((item) => item.id === id);
		if (latest?.kind === "note") dispatchSave(id, { text: latest.text });
		else clearIfDone(id);
	}

	function chooseTool(next: SketchTool) {
		if (next !== "select" && !canSketch) return;
		if (next !== "select") {
			setVisible(true);
			if (choosing) cancelChoosing();
		}
		setToolState(next);
		setDraftStroke(undefined);
		setSelectionBox(undefined);
		gesture.current = undefined;
	}

	function toggleVisible() {
		const next = !visible;
		setVisible(next);
		if (!next) {
			setToolState("select");
			setChoosing(false);
			setSelection([]);
			setSelectionBox(undefined);
			gesture.current = undefined;
			setDraftStroke(undefined);
		}
	}

	function chooseColor(next: SketchColor) {
		if (!canSketch) return;
		if (!choosing && activeNote) {
			const note = sketchesRef.current.find((item) => item.id === activeNote);
			if (note?.kind === "note" && !creating.current.has(note.id) && note.color !== next) {
				setSketches((old) =>
					old.map((item) => (item.id === note.id && item.kind === "note" ? { ...item, color: next } : item)),
				);
				if (drafts.has(note.id)) drafts.update(note.id, { color: next });
				else dispatchSave(note.id, { color: next });
			}
		}
		setColor(next);
	}

	function startChoosing() {
		if (!canSend) return;
		setVisible(true);
		setToolState("select");
		setChoosing(true);
		setSelection([]);
		setSendError(undefined);
		setDraftStroke(undefined);
		setSelectionBox(undefined);
	}

	function cancelChoosing() {
		setChoosing(false);
		setSelection([]);
		setSelectionBox(undefined);
		setSendError(undefined);
	}

	async function sendToAgent() {
		if (!canSend || sending || sendingRef.current) return;
		const ids = selection.filter((id) => sketchesRef.current.some((item) => item.id === id));
		if (!ids.length) {
			setSendError("Choose at least one note or drawing first.");
			return;
		}
		const token = identity.generation();
		const chosen = rememberedTexts.current;
		sendingRef.current = true;
		setSending(true);
		setSendError(undefined);
		const prompt = instruction.trim();
		try {
			for (const id of ids) {
				const item = sketchesRef.current.find((entry) => entry.id === id);
				if (item?.kind === "note") flushNote(id);
			}
			const saved = await Promise.all(
				ids.map((id) => {
					const item = sketchesRef.current.find((entry) => entry.id === id);
					if (item?.kind !== "note") return Promise.resolve(true);
					if (creating.current.has(id) || drafts.has(id)) return Promise.resolve(false);
					return queue.wait(id);
				}),
			);
			if (!identity.isCurrent(token)) return;
			if (saved.some((ok) => !ok)) {
				setSendError("A chosen note could not be saved, so nothing was sent. Fix the save with Try again, then send.");
				return;
			}
			const check = checkChosenTexts(sketchesRef.current, ids, chosen);
			rememberedTexts.current = check.snapshot;
			if (check.changed.length) {
				setSendError("A note changed since you chose it, so nothing was sent. Each note now shows its latest text; check it and send again.");
				return;
			}
			if (!identity.isCurrent(token)) return;
			try {
				const task = await api<Task>("/api/canvas/sketches/task", "POST", {
					ids,
					texts: check.texts,
					...(prompt ? { prompt } : {}),
				});
				if (!identity.isCurrent(token)) return;
				refreshAll();
				navigate(href.task(task.id));
			} catch (failure) {
				if (!identity.isCurrent(token)) return;
				if (failure instanceof ApiError && failure.status === 409) {
					takeOverAfterReload.current = true;
					canvas.reload();
					setSendError("A note changed since you chose it, so nothing was sent. Each note now shows its latest text; check it and send again.");
				} else setSendError(errorText(failure));
			}
		} finally {
			sendingRef.current = false;
			if (alive.current) setSending(false);
			maybeReleaseIdentity();
		}
	}

	useEffect(() => {
		if (!canSketch && !choosing) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			gesture.current = undefined;
			setDraftStroke(undefined);
			setSelectionBox(undefined);
			if (choosing) cancelChoosing();
			setToolState("select");
			const focused = document.activeElement;
			if (focused instanceof HTMLElement && focused.closest(".sketch-note")) focused.blur();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [canSketch, choosing]);

	function ignoredTarget(target: EventTarget | null): boolean {
		const el = target instanceof Element ? target : null;
		return !!el?.closest(".react-flow__controls, .react-flow__minimap, .react-flow__panel");
	}

	function eraseAt(point: Point, g: { erased: Set<string> }) {
		const available = sketchesRef.current.filter((item) => !g.erased.has(item.id) && !creating.current.has(item.id));
		const hit = sketchAt(available, point, 14);
		if (!hit) return;
		g.erased.add(hit.id);
		void removeSketch(hit.id);
	}

	function onPointerDownCapture(event: ReactPointerEvent<HTMLDivElement>) {
		if (!canSketch || !visible) return;
		if (event.pointerType === "mouse" && event.button !== 0) return;
		if (ignoredTarget(event.target)) return;
		const el = event.target instanceof Element ? event.target : null;
		if (!choosing && tool === "note" && el?.closest(".sketch-note")) return;
		if (!choosing && tool === "select") return;
		event.preventDefault();
		event.stopPropagation();
		try {
			container.current?.setPointerCapture(event.pointerId);
		} catch {
			// Pointer capture is a nicety; window moves still work.
		}
		const point = toFlow({ x: event.clientX, y: event.clientY });
		if (choosing) {
			gesture.current = {
				kind: "select",
				pointerId: event.pointerId,
				startScreen: { x: event.clientX, y: event.clientY },
				start: point,
				moved: false,
			};
			setSelectionBox(undefined);
			return;
		}
		if (tool === "pen") {
			gesture.current = { kind: "pen", pointerId: event.pointerId, color, points: [point] };
			setDraftStroke([point]);
			setActiveNote(undefined);
		} else if (tool === "eraser") {
			const g = { kind: "eraser" as const, pointerId: event.pointerId, erased: new Set<string>() };
			gesture.current = g;
			eraseAt(point, g);
		} else if (tool === "note") {
			addNote(point);
		}
	}

	function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
		const g = gesture.current;
		if (!g || g.pointerId !== event.pointerId) return;
		const point = toFlow({ x: event.clientX, y: event.clientY });
		if (g.kind === "pen") {
			if (g.points.length < 6000) {
				g.points.push(point);
				setDraftStroke([...g.points]);
			}
		} else if (g.kind === "eraser") {
			eraseAt(point, g);
		} else if (g.kind === "select") {
			const moved = Math.hypot(event.clientX - g.startScreen.x, event.clientY - g.startScreen.y) >= 5;
			if (moved) g.moved = true;
			g.end = point;
			setSelectionBox(g.moved ? rectBetween(g.start, point) : undefined);
		}
	}

	function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
		const g = gesture.current;
		if (!g || g.pointerId !== event.pointerId) return;
		gesture.current = undefined;
		if (g.kind === "pen") {
			setDraftStroke(undefined);
			addStroke(g.points, g.color);
			return;
		}
		if (g.kind === "eraser") return;
		setSelectionBox(undefined);
		const saved = sketchesRef.current.filter((item) => !creating.current.has(item.id));
		if (!g.moved) {
			const hit = sketchAt(saved, g.start, 12);
			if (!hit) {
				setSelection([]);
				return;
			}
			setSelection((current) => (current.includes(hit.id) ? current.filter((id) => id !== hit.id) : [...current, hit.id]));
			return;
		}
		if (g.end) {
			const box = rectBetween(g.start, g.end);
			setSelection(sketchesIn(saved, box).map((item) => item.id));
		}
	}

	function onPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
		if (gesture.current?.pointerId !== event.pointerId) return;
		gesture.current = undefined;
		setDraftStroke(undefined);
		setSelectionBox(undefined);
	}

	function startNotePointer(event: ReactPointerEvent<HTMLElement>, note: Note, mode: "move" | "resize") {
		if (!canSketch || choosing || creating.current.has(note.id)) return;
		if (event.pointerType === "mouse" && event.button !== 0) return;
		event.preventDefault();
		event.stopPropagation();
		setActiveNote(note.id);
		dragging.current.add(note.id);
		const startX = event.clientX;
		const startY = event.clientY;
		const zoom = flow.getZoom() || 1;
		const origin = { x: note.x, y: note.y, width: note.width, height: note.height };
		let moved = false;
		let lastPatch: NotePatch | undefined;
		const move = (ev: PointerEvent) => {
			if (ev.pointerId !== event.pointerId) return;
			if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 2) return;
			moved = true;
			const dx = (ev.clientX - startX) / zoom;
			const dy = (ev.clientY - startY) / zoom;
			const patch: NotePatch =
				mode === "move"
					? { x: clampCoord(Math.round(origin.x + dx)), y: clampCoord(Math.round(origin.y + dy)) }
					: {
							width: Math.min(4000, Math.max(MIN_NOTE_WIDTH, Math.round(origin.width + dx))),
							height: Math.min(4000, Math.max(MIN_NOTE_HEIGHT, Math.round(origin.height + dy))),
						};
			lastPatch = patch;
			dirty.current.add(note.id);
			setSketches((old) =>
				old.map((item) => (item.id === note.id && item.kind === "note" ? { ...item, ...patch } : item)),
			);
		};
		const finish = (ev?: PointerEvent) => {
			if (ev && ev.pointerId !== event.pointerId) return;
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", finish);
			window.removeEventListener("pointercancel", finish);
			noteCleanup.current = undefined;
			dragging.current.delete(note.id);
			if (moved && lastPatch) {
				if (drafts.has(note.id)) drafts.update(note.id, lastPatch);
				else dispatchSave(note.id, lastPatch);
			} else clearIfDone(note.id);
		};
		noteCleanup.current = () => finish();
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", finish);
		window.addEventListener("pointercancel", finish);
	}

	function noteKey(event: ReactKeyboardEvent<HTMLElement>, note: Note, mode: "move" | "resize") {
		if (!canSketch || creating.current.has(note.id)) return;
		const current = sketchesRef.current.find((item) => item.id === note.id);
		const source = current?.kind === "note" ? current : note;
		const step = event.shiftKey ? 32 : 8;
		let patch: NotePatch | undefined;
		if (mode === "move") {
			if (event.key === "ArrowLeft") patch = { x: clampCoord(source.x - step) };
			else if (event.key === "ArrowRight") patch = { x: clampCoord(source.x + step) };
			else if (event.key === "ArrowUp") patch = { y: clampCoord(source.y - step) };
			else if (event.key === "ArrowDown") patch = { y: clampCoord(source.y + step) };
		} else if (event.key === "ArrowRight") patch = { width: Math.min(4000, source.width + step) };
		else if (event.key === "ArrowLeft") patch = { width: Math.max(MIN_NOTE_WIDTH, source.width - step) };
		else if (event.key === "ArrowDown") patch = { height: Math.min(4000, source.height + step) };
		else if (event.key === "ArrowUp") patch = { height: Math.max(MIN_NOTE_HEIGHT, source.height - step) };
		if (!patch) return;
		event.preventDefault();
		event.stopPropagation();
		setSketches((old) =>
			old.map((item) => (item.id === note.id && item.kind === "note" ? { ...item, ...patch } : item)),
		);
		if (drafts.has(note.id)) drafts.update(note.id, patch);
		else dispatchSave(note.id, patch);
	}

	return {
		sketches,
		tool,
		color,
		visible,
		choosing,
		selection,
		instruction,
		sending,
		sendError,
		error: error ?? notice,
		retryable,
		draftStroke,
		selectionBox,
		activeNote,
		focusNote,
		canSketch,
		canSend,
		blocking: choosing || tool !== "select",
		isPending: (id: string) => creating.current.has(id),
		isSelected: (id: string) => selection.includes(id),
		chooseTool,
		chooseColor,
		toggleVisible,
		startChoosing,
		cancelChoosing,
		setInstruction,
		sendToAgent,
		retrySaves,
		addNoteAtCenter,
		editNoteText,
		flushNote,
		activateNote: setActiveNote,
		removeSketch,
		startNoteDrag: (event: ReactPointerEvent<HTMLElement>, note: Note) => startNotePointer(event, note, "move"),
		startNoteResize: (event: ReactPointerEvent<HTMLElement>, note: Note) => startNotePointer(event, note, "resize"),
		noteKey,
		onPointerDownCapture,
		onPointerMove,
		onPointerUp,
		onPointerCancel,
	};
}

export type SketchController = ReturnType<typeof useSketches>;
export type SketchNote = Note;
