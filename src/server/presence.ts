import type { Me, Point, Presence } from "../contracts.ts";
import { UserError } from "../errors.ts";

export function coordinate(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 100_000) {
		throw new UserError(400, "Use numbers between -100000 and 100000.");
	}
	return value;
}

export function point(value: unknown): Point {
	if (!value || typeof value !== "object" || !("x" in value && "y" in value)) {
		throw new UserError(400, "Give both x and y coordinates.");
	}
	return { x: coordinate(value.x), y: coordinate(value.y) };
}

function checkClient(client: string): void {
	if (typeof client !== "string" || !client.trim() || [...client].length > 64) {
		throw new UserError(400, "Use a client id of 1 to 64 characters.");
	}
}

/** Pages stay in order of last update, so one timer can handle expiry and pending notifications. */
export function createPresence() {
	const pages = new Map<string, { entry: Presence; expires: number }>();
	const listeners = new Set<() => void>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let nextChange = 0;
	let pending = false;

	function refresh() {
		clearTimeout(timer);
		const now = Date.now();
		let wake = Infinity;
		for (const [key, page] of pages) {
			if (page.expires > now) {
				wake = page.expires;
				break;
			}
			pages.delete(key);
			pending = true;
		}
		const notify = pending && now >= nextChange;
		if (notify) {
			pending = false;
			nextChange = now + 50;
		}
		if (pending) wake = Math.min(wake, nextChange);
		if (wake !== Infinity) timer = setTimeout(refresh, Math.max(0, wake - now)).unref();
		if (notify) for (const listener of listeners) listener();
	}

	return {
		update(me: Me, { client, view, cursor }: { client: string; view: string; cursor?: Point }): void {
			checkClient(client);
			if (me.taskId !== undefined && view !== `task:${me.taskId}`) {
				throw new UserError(403, "You can only share your presence on your task.");
			}
			if (typeof view !== "string" || (view !== "canvas" && !/^task:[\w.-]{1,128}$/.test(view))) {
				throw new UserError(400, "Use canvas or task followed by a colon and the task id.");
			}
			const entry: Presence = { client, view, by: { id: me.id, name: me.name } };
			if (cursor !== undefined) entry.cursor = point(cursor);
			const key = JSON.stringify([me.id, client]);
			const now = Date.now();
			if (!pages.has(key)) {
				let count = 0;
				for (const page of pages.values()) {
					if (page.entry.by.id === me.id && page.expires > now) count++;
				}
				if (count >= 20) throw new UserError(400, "Close a page before opening more than 20 at once.");
			}
			pages.delete(key);
			pages.set(key, { entry, expires: now + 10_000 });
			pending = true;
			refresh();
		},
		leave(me: Me, client: string): void {
			checkClient(client);
			if (pages.delete(JSON.stringify([me.id, client]))) {
				pending = true;
				refresh();
			}
		},
		list(me: Me): Presence[] {
			const now = Date.now();
			return Array.from(pages.values())
				.filter(({ entry, expires }) => expires > now && (me.taskId === undefined || entry.view === `task:${me.taskId}`))
				.map(({ entry }) => entry);
		},
		onChange(listener: () => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close(): void {
			clearTimeout(timer);
			listeners.clear();
			pages.clear();
		},
	};
}
