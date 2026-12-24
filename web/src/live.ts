import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { ChangeEvent } from "../../src/contracts.ts";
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

/** One EventSource for the signed-in app. Returns the function that closes it. */
export function connectEvents(): () => void {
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
			if (dropped) refreshAll();
			dropped = false;
		};
		source.addEventListener("change", (message) => {
			let event: ChangeEvent;
			try {
				event = JSON.parse((message as MessageEvent<string>).data) as ChangeEvent;
			} catch {
				return refreshAll();
			}
			for (const listener of listeners) listener(event);
		});
		source.onerror = () => {
			dropped = true;
			setOnline(false);
			if (source?.readyState !== EventSource.CLOSED) return; // the browser retries by itself
			// Refused outright: ask whether the session ended (a 401 elsewhere shows sign in), then try again.
			api<{ authenticated: boolean }>("/api/session")
				.then((s) => {
					if (!s.authenticated) void api("/api/overview").catch(() => {});
				})
				.catch(() => {});
			window.clearTimeout(timer);
			timer = window.setTimeout(() => !closed && open(), delay);
			delay = Math.min(delay * 2, 30_000);
		};
	};
	const onVisible = () => {
		if (document.visibilityState !== "visible") return;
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
const cache = new Map<string, Entry>();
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
	const [, render] = useState(0);
	const key = topics.join();

	const reload = useCallback(() => {
		const mine = ++sequence;
		const store = (next: Partial<Entry>) => {
			const current = cache.get(path);
			if (current && current.applied > mine) return;
			cache.set(path, { data: current?.data, ...next, applied: mine });
			render((n) => n + 1);
		};
		api<T>(path).then(
			(data) => store({ data, error: undefined }),
			(error: unknown) => store({ error: error instanceof Error ? error : new Error(errorText(error)) }),
		);
	}, [path]);

	useEffect(() => {
		let timer: number | undefined;
		const listener = (signal: Signal) => {
			if (signal !== "all") {
				if (!key.split(",").includes(signal.topic)) return;
				if (id && signal.topic === "task" && signal.id && signal.id !== id) return;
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
			cache.set(path, { data, applied: ++sequence });
			render((n) => n + 1);
		},
		[path],
	);

	const entry = cache.get(path);
	return { data: entry?.data as T | undefined, error: entry?.error, reload, set };
}

export function clearCache() {
	cache.clear();
}
