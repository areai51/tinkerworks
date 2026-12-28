import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ChangeEvent, Presence } from "../../src/contracts.ts";
import { ApiError, api, errorText } from "./api.ts";

/** A change from the server, or "all" after a reconnect, a return to the tab, or a write made here. */
type Signal = ChangeEvent | "all";
const listeners = new Set<(signal: Signal) => void>();

export function refreshAll() {
	for (const listener of listeners) listener("all");
}

// ---- connection state

let online = true;
const onlineListeners = new Set<() => void>();
function setOnline(next: boolean) {
	if (online === next) return;
	online = next;
	for (const listener of onlineListeners) listener();
}
export function useOnline() {
	return useSyncExternalStore(
		(listener) => {
			onlineListeners.add(listener);
			return () => onlineListeners.delete(listener);
		},
		() => online,
	);
}

const watchers = new Set<(list: Presence[]) => void>();
let presence: Presence[] = [];

export function onPresence(listener: (list: Presence[]) => void): () => void {
	watchers.add(listener);
	listener(presence);
	return () => watchers.delete(listener);
}

/** One EventSource for the signed-in app. Returns the function that closes it. */
export function connectEvents(checkSession: () => void): () => void {
	let source: EventSource | undefined;
	let timer: number | undefined;
	let delay = 1000;
	let dropped = false;
	let closed = false;

	const open = () => {
		source = new EventSource("/api/events");
		source.onopen = () => {
			setOnline(true);
			delay = 1000;
			if (dropped) {
				checkSession();
				refreshAll();
			}
			dropped = false;
		};
		source.addEventListener("presence", (message) => {
			if (closed) return;
			try {
				const list: unknown = JSON.parse((message as MessageEvent<string>).data);
				if (!Array.isArray(list)) return;
				presence = list;
			} catch {
				return;
			}
			for (const watcher of watchers) watcher(presence);
		});
		source.addEventListener("change", (message) => {
			let event: ChangeEvent;
			try {
				event = JSON.parse((message as MessageEvent<string>).data) as ChangeEvent;
			} catch {
				return refreshAll();
			}
			if (event.topic === "people") checkSession();
			for (const listener of listeners) listener(event);
		});
		source.onerror = () => {
			dropped = true;
			setOnline(false);
			if (source?.readyState !== EventSource.CLOSED) return; // the browser retries by itself
			checkSession();
			window.clearTimeout(timer);
			timer = window.setTimeout(() => !closed && open(), delay);
			delay = Math.min(delay * 2, 30_000);
		};
	};
	const onVisible = () => {
		if (document.visibilityState !== "visible") return;
		checkSession();
		refreshAll();
		if (source?.readyState === EventSource.CLOSED) {
			window.clearTimeout(timer);
			open();
		}
	};
	open();
	document.addEventListener("visibilitychange", onVisible);
	return () => {
		closed = true;
		window.clearTimeout(timer);
		source?.close();
		document.removeEventListener("visibilitychange", onVisible);
		setOnline(true);
	};
}

// ---- fetched resources

interface Entry {
	data?: unknown;
	error?: ApiError | Error;
	/** Sequence of the request that produced what is stored; older replies are dropped. */
	applied: number;
}
let cache = new Map<string, Entry>();
let sequence = 0;

export interface Resource<T> {
	data: T | undefined;
	error: Error | undefined;
	reload: () => void;
	/** Put a value the server just returned in place without waiting for a refetch. */
	set: (data: T) => void;
}

/**
 * GET `path`, keep the last good value while refetching, and refetch on the change topics given.
 * Data stays mounted during refetches, so focus, scroll and typed text survive.
 */
export function useResource<T>(path: string, topics: ChangeEvent["topic"][], id?: string): Resource<T> {
	const entries = cache;
	const [, render] = useState(0);
	const key = topics.join();

	const reload = useCallback(() => {
		const mine = ++sequence;
		const store = (next: Partial<Entry>) => {
			const current = entries.get(path);
			if (current && current.applied > mine) return;
			entries.set(path, { data: current?.data, ...next, applied: mine });
			render((n) => n + 1);
		};
		api<T>(path).then(
			(data) => store({ data, error: undefined }),
			(error: unknown) => store({ error: error instanceof Error ? error : new Error(errorText(error)) }),
		);
	}, [entries, path]);

	useEffect(() => {
		let timer: number | undefined;
		const listener = (signal: Signal) => {
			if (signal !== "all") {
				if (!key.split(",").includes(signal.topic)) return;
				if (id && (signal.topic === "task" || signal.topic === "comment") && signal.id && signal.id !== id) return;
			}
			// Throttle rather than debounce: a steady stream of events must not postpone the refetch for ever.
			timer ??= window.setTimeout(() => {
				timer = undefined;
				reload();
			}, 250);
		};
		listeners.add(listener);
		reload();
		return () => {
			listeners.delete(listener);
			window.clearTimeout(timer);
		};
	}, [reload, key, id]);

	const set = useCallback(
		(data: T) => {
			entries.set(path, { data, applied: ++sequence });
			render((n) => n + 1);
		},
		[entries, path],
	);

	const entry = entries.get(path);
	return { data: entry?.data as T | undefined, error: entry?.error, reload, set };
}

export function clearCache() {
	cache = new Map();
	presence = [];
}
