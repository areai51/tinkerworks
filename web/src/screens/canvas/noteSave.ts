import type { Sketch } from "../../../../src/contracts.ts";

export type NotePatch = Partial<Pick<Extract<Sketch, { kind: "note" }>, "x" | "y" | "width" | "height" | "text" | "color">>;
/**
 * key: names this creation, so that trying again cannot make a second note.
 * sent: the layout of the first request. Only what the person changed after it is still theirs to write.
 */
export type NewNote = Omit<Extract<Sketch, { kind: "note" }>, "id" | "by" | "at" | "editedBy"> & { key?: string; sent?: NoteDraftPatch };
export type NoteDraftPatch = Partial<Pick<NewNote, "x" | "y" | "width" | "height" | "color">>;

/** What a draft still has to write once its note exists: edits made after the first request, whose reply may have been lost. */
export function unsentChanges(created: Sketch, draft: NewNote): NotePatch {
	const patch: NotePatch = {};
	if (created.kind !== "note") return patch;
	const { sent = {} } = draft;
	for (const key of ["x", "y", "width", "height"] as const) if (draft[key] !== sent[key] && draft[key] !== created[key]) patch[key] = draft[key];
	if (draft.color !== sent.color && draft.color !== created.color) patch.color = draft.color;
	if (draft.text && draft.text !== created.text) patch.text = draft.text;
	return patch;
}

/** Whether a note's text moved on since `base`, so that writing `text` over it would lose something. */
export const movedOn = (current: string, base: string | undefined, text: string | undefined): boolean =>
	text !== undefined && base !== undefined && current !== base && current !== text;

export function mergePatch(pending: NotePatch | undefined, next: NotePatch): NotePatch {
	return { ...pending, ...next };
}

/** Ties asynchronous work to the person who started it. */
export interface Identity {
	generation(): number;
	isCurrent(generation: number): boolean;
	change(): void;
}

export function createIdentity(): Identity {
	let generation = 0;
	return {
		generation: () => generation,
		isCurrent: (started) => started === generation,
		change: () => {
			generation++;
		},
	};
}

export interface NoteQueueHooks {
	onSaved?: (id: string) => void;
	onDone?: (id: string) => void;
	onFailed?: (id: string, failure: unknown) => void;
	/** Checked right before each request; false stops the queue from sending anything more. */
	isCurrent?: () => boolean;
}

/** One save at a time per note; newer edits wait and the last value of each field wins. */
export function createNoteQueue(send: (id: string, patch: NotePatch) => Promise<void>, hooks: NoteQueueHooks = {}) {
	const pending = new Map<string, NotePatch>();
	const running = new Set<string>();
	const failed = new Set<string>();
	const waiters = new Map<string, ((ok: boolean) => void)[]>();
	const versions = new Map<string, number>();
	let stopped = false;
	let epoch = 0;

	function version(id: string) {
		return versions.get(id) ?? 0;
	}

	function isCurrent() {
		if (stopped) return false;
		if (hooks.isCurrent && !hooks.isCurrent()) return false;
		return true;
	}

	function resolveWaiters(id: string, ok: boolean) {
		const list = waiters.get(id);
		if (!list) return;
		waiters.delete(id);
		for (const resolve of list) resolve(ok);
	}

	function stop() {
		stopped = true;
		epoch++;
		pending.clear();
		failed.clear();
		running.clear();
		for (const id of [...waiters.keys()]) resolveWaiters(id, false);
	}

	function pump(id: string) {
		if (stopped || running.has(id)) return;
		const patch = pending.get(id);
		if (!patch) return;
		if (!isCurrent()) {
			stop();
			return;
		}
		pending.delete(id);
		running.add(id);
		failed.delete(id);
		const mine = epoch;
		const idMine = version(id);
		void (async () => {
			try {
				await send(id, patch);
				if (mine !== epoch || idMine !== version(id)) return;
				if (!isCurrent()) {
					stop();
					return;
				}
				running.delete(id);
				hooks.onSaved?.(id);
				if (pending.has(id)) {
					pump(id);
					return;
				}
				hooks.onDone?.(id);
				resolveWaiters(id, true);
			} catch (failure) {
				if (mine !== epoch || idMine !== version(id)) return;
				if (!isCurrent()) {
					stop();
					return;
				}
				running.delete(id);
				pending.set(id, mergePatch(patch, pending.get(id) ?? {}));
				failed.add(id);
				hooks.onFailed?.(id, failure);
				resolveWaiters(id, false);
			}
		})();
	}

	return {
		enqueue(id: string, patch: NotePatch) {
			if (stopped) return;
			pending.set(id, mergePatch(pending.get(id), patch));
			pump(id);
		},
		/** Like enqueue, for older values: whatever already waits is newer and wins. */
		enqueueUnder(id: string, patch: NotePatch) {
			if (stopped) return;
			pending.set(id, mergePatch(patch, pending.get(id) ?? {}));
			pump(id);
		},
		retry(id: string): boolean {
			if (stopped) return false;
			if (!pending.has(id) && !failed.has(id)) return false;
			failed.delete(id);
			pump(id);
			return true;
		},
		forget(id: string) {
			versions.set(id, version(id) + 1);
			pending.delete(id);
			failed.delete(id);
			running.delete(id);
			resolveWaiters(id, false);
		},
		cancel() {
			stop();
		},
		isBusy(id: string): boolean {
			return running.has(id) || pending.has(id);
		},
		hasFailed(id: string): boolean {
			return failed.has(id);
		},
		/** What a failed save still has to write. */
		unsaved(id: string): NotePatch | undefined {
			return failed.has(id) ? pending.get(id) : undefined;
		},
		isSettled(id: string): boolean {
			return !running.has(id) && !pending.has(id) && !failed.has(id);
		},
		hasWork(): boolean {
			if (stopped) return false;
			if (running.size > 0 || waiters.size > 0) return true;
			for (const id of pending.keys()) if (!failed.has(id)) return true;
			return false;
		},
		wait(id: string): Promise<boolean> {
			if (stopped || failed.has(id)) return Promise.resolve(false);
			if (!running.has(id) && !pending.has(id)) return Promise.resolve(true);
			return new Promise<boolean>((resolve) => {
				const list = waiters.get(id) ?? [];
				list.push(resolve);
				waiters.set(id, list);
			});
		},
	};
}

export type NoteQueue = ReturnType<typeof createNoteQueue>;

export interface NoteDraftHooks {
	/** Creation succeeded; `text` is the latest text typed locally while it was being created. */
	onCreated?: (tempId: string, created: Sketch, text: string, draft: NewNote) => void;
	/** Creation failed; the draft stays so it can be retried. */
	onFailed?: (tempId: string, failure: unknown) => void;
	/** Checked right before each create request; false stops the drafts from sending anything more. */
	isCurrent?: () => boolean;
}

export interface NoteDraftQueue {
	create(tempId: string, note: NewNote): void;
	setText(tempId: string, text: string): void;
	update(tempId: string, patch: NoteDraftPatch): void;
	retry(tempId: string): boolean;
	forget(tempId: string): void;
	has(tempId: string): boolean;
	/** The note as it is now, with its text. */
	get(tempId: string): NewNote | undefined;
	hasFailed(tempId: string): boolean;
	isBusy(): boolean;
	cancel(): void;
}

/** Creates notes one by one, keeping the local draft and its text until creation succeeds. */
export function createNoteDrafts(
	send: (note: NewNote) => Promise<Sketch>,
	hooks: NoteDraftHooks = {},
): NoteDraftQueue {
	type Draft = { note: NewNote; text: string; running: boolean; failed: boolean };
	const drafts = new Map<string, Draft>();
	let stopped = false;
	let epoch = 0;

	function isCurrent() {
		if (stopped) return false;
		if (hooks.isCurrent && !hooks.isCurrent()) return false;
		return true;
	}

	function stop() {
		stopped = true;
		epoch++;
		drafts.clear();
	}

	function pump(tempId: string) {
		const draft = drafts.get(tempId);
		if (!draft || draft.running || stopped) return;
		if (!isCurrent()) {
			stop();
			return;
		}
		draft.running = true;
		draft.failed = false;
		const mine = epoch;
		const { sent, ...fields } = draft.note;
		const { x, y, width, height, color } = fields;
		draft.note = { ...fields, sent: sent ?? { x, y, width, height, color } };
		const payload = { ...fields, text: "" };
		void (async () => {
			try {
				const created = await send(payload);
				if (mine !== epoch || stopped) return;
				if (!isCurrent()) {
					stop();
					return;
				}
				const latest = drafts.get(tempId);
				if (!latest) return;
				drafts.delete(tempId);
				hooks.onCreated?.(tempId, created, latest.text, { ...latest.note, text: latest.text });
			} catch (failure) {
				if (mine !== epoch || stopped) return;
				if (!isCurrent()) {
					stop();
					return;
				}
				const latest = drafts.get(tempId);
				if (!latest) return;
				latest.running = false;
				latest.failed = true;
				hooks.onFailed?.(tempId, failure);
			}
		})();
	}

	return {
		create(tempId: string, note: NewNote) {
			if (stopped) return;
			drafts.set(tempId, { note, text: note.text, running: false, failed: false });
			pump(tempId);
		},
		setText(tempId: string, text: string) {
			const draft = drafts.get(tempId);
			if (draft) draft.text = text;
		},
		update(tempId: string, patch: NoteDraftPatch) {
			const draft = drafts.get(tempId);
			if (draft) draft.note = { ...draft.note, ...patch };
		},
		retry(tempId: string): boolean {
			const draft = drafts.get(tempId);
			if (!draft || stopped || draft.running || !draft.failed) return false;
			pump(tempId);
			return true;
		},
		forget(tempId: string) {
			drafts.delete(tempId);
		},
		get(tempId: string): NewNote | undefined {
			const draft = drafts.get(tempId);
			return draft && { ...draft.note, text: draft.text };
		},
		has(tempId: string): boolean {
			return drafts.has(tempId);
		},
		hasFailed(tempId: string): boolean {
			return drafts.get(tempId)?.failed ?? false;
		},
		isBusy(): boolean {
			if (stopped) return false;
			for (const draft of drafts.values()) if (draft.running) return true;
			return false;
		},
		cancel() {
			stop();
		},
	};
}

export type NoteRemoval =
	| { status: "deleted" }
	| { status: "failed"; failure: unknown }
	| { status: "stopped" };

export interface NoteRemovalWork {
	send: (id: string) => Promise<void>;
	queue: NoteQueue;
	/** Text still waiting in a debounce timer when deletion started. */
	pendingText?: string;
	isCurrent?: () => boolean;
}

/** Deletes a note, dropping its pending saves only once the server confirms; a failed delete keeps them for retry. */
export async function removeNote(id: string, work: NoteRemovalWork): Promise<NoteRemoval> {
	if (work.isCurrent && !work.isCurrent()) return { status: "stopped" };
	try {
		await work.send(id);
		work.queue.forget(id);
		return { status: "deleted" };
	} catch (failure) {
		if (work.isCurrent && !work.isCurrent()) return { status: "stopped" };
		if (work.pendingText !== undefined) work.queue.enqueue(id, { text: work.pendingText });
		return { status: "failed", failure };
	}
}
