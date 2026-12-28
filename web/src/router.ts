import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";

/** A small hash router. Each history entry carries an index, so back restores scroll and a blocked move can be undone. */

interface State {
	mf: number;
}

let current = location.hash;
let index = 0;
let pendingScroll: number | undefined = undefined;
let undoing = false;
let blocker: string | undefined;
const scrolls = new Map<number, number>();
const listeners = new Set<() => void>();

history.scrollRestoration = "manual";
if ((history.state as State | null)?.mf === undefined) history.replaceState({ mf: 0 }, "");
else index = (history.state as State).mf;

window.addEventListener("hashchange", () => {
	if (undoing) {
		undoing = false;
		return;
	}
	const known = (history.state as State | null)?.mf;
	if (location.hash === current) return;
	if (blocker !== undefined && !window.confirm(blocker)) {
		undoing = true;
		if (known === undefined) history.back();
		else history.go(index - known);
		return;
	}
	blocker = undefined;
	scrolls.set(index, window.scrollY);
	if (known === undefined) {
		index += 1;
		history.replaceState({ mf: index }, "");
		pendingScroll = 0;
	} else {
		index = known;
		pendingScroll = scrolls.get(known) ?? 0;
	}
	current = location.hash;
	for (const listener of listeners) listener();
});

export function useRoute(): { parts: string[]; query: URLSearchParams; hash: string } {
	const hash = useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => current,
	);
	const [path = "", query = ""] = hash.replace(/^#\/?/, "").split("?");
	const parts = path
		.split("/")
		.filter(Boolean)
		.map((p) => {
			try {
				return decodeURIComponent(p);
			} catch {
				return p;
			}
		});
	return { parts, query: new URLSearchParams(query), hash };
}

export function replaceRoute(to: string) {
	history.replaceState(history.state, "", to);
	current = location.hash;
	pendingScroll = 0;
	for (const listener of listeners) listener();
}

export function navigate(to: string) {
	location.hash = to;
}

/** Call once per screen with `ready` true when its content is on the page. */
export function useScrollRestore(ready: boolean) {
	const { hash } = useRoute();
	useLayoutEffect(() => {
		if (!ready || pendingScroll === undefined) return;
		window.scrollTo(0, pendingScroll);
		// Moving focus to the new screen lets screen readers and keyboards start at its top.
		if (!document.querySelector("dialog[open]")) document.getElementById("main")?.focus({ preventScroll: true });
		pendingScroll = undefined;
	}, [hash, ready]);
}

/** While `message` is set, leaving the screen or the page asks first. */
export function useLeaveGuard(message: string | undefined) {
	useEffect(() => {
		if (message === undefined) return;
		blocker = message;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => {
			blocker = undefined;
			window.removeEventListener("beforeunload", warn);
		};
	}, [message]);
}

export const href = {
	task: (id: string) => `#/tasks/${encodeURIComponent(id)}`,
	visit: (taskId: string, runId: string) => `#/tasks/${encodeURIComponent(taskId)}/visits/${encodeURIComponent(runId)}`,
	file: (path: string) => `#/factory/file?path=${encodeURIComponent(path)}`,
};
