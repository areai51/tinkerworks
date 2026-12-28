import { useEffect } from "react";
import type { Point } from "../../src/contracts.ts";

/** One random id per loaded page, so two tabs of one person are two cursors. */
function makeClient(): string {
	const bytes = new Uint8Array(12);
	if (typeof globalThis.crypto?.getRandomValues === "function") globalThis.crypto.getRandomValues(bytes);
	else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const CLIENT = makeClient();
const BEAT_MS = 5000;
const POINTER_MS = 80;

let view: string | undefined;
let cursor: Point | undefined;
let sentKey = "";
let lastPointerAt = -Infinity;
let pointerTimer: number | undefined;
let heartbeat: number | undefined;
let chain: Promise<void> = Promise.resolve();
let wired = false;

function clearTimers(): void {
	if (pointerTimer !== undefined) {
		window.clearTimeout(pointerTimer);
		pointerTimer = undefined;
	}
	if (heartbeat !== undefined) {
		window.clearInterval(heartbeat);
		heartbeat = undefined;
	}
}

// Keep presence writes in order, and never let a failure surface or break the next write.
function enqueue(work: () => Promise<unknown>): void {
	chain = chain
		.then(work)
		.then(
			() => {},
			() => {},
		);
}

function sameCursor(a: Point | undefined, b: Point | undefined): boolean {
	if (!a || !b) return a === b;
	return a.x === b.x && a.y === b.y;
}

function send(force: boolean): void {
	const current = view;
	if (!current) return;
	const payload: { client: string; view: string; cursor?: Point } = { client: CLIENT, view: current };
	if (current === "canvas" && cursor) payload.cursor = { x: cursor.x, y: cursor.y };
	const key = current + "|" + (payload.cursor ? `${payload.cursor.x},${payload.cursor.y}` : "");
	if (!force && key === sentKey) return;
	sentKey = key;
	enqueue(() =>
		fetch("/api/presence", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		}),
	);
}

function leave(): void {
	const current = view;
	if (!current) return;
	view = undefined;
	cursor = undefined;
	clearTimers();
	enqueue(() => fetch(`/api/presence/${encodeURIComponent(CLIENT)}`, { method: "DELETE", keepalive: true }));
}

function wireUnload(): void {
	if (wired || typeof window === "undefined") return;
	wired = true;
	let gone = false;
	const onHide = () => {
		if (gone || !view) return;
		gone = true;
		view = undefined;
		cursor = undefined;
		clearTimers();
		// Keep the browser alive long enough for the delete to leave.
		void fetch(`/api/presence/${encodeURIComponent(CLIENT)}`, { method: "DELETE", keepalive: true }).catch(() => {});
	};
	window.addEventListener("pagehide", onHide);
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState === "visible" && view) send(true);
	});
}

/** Start sending this page's presence for `currentView`; stops and leaves when unmounted. */
export function usePresence(currentView: string): void {
	useEffect(() => {
		wireUnload();
		clearTimers();
		view = currentView;
		cursor = undefined;
		sentKey = "";
		lastPointerAt = -Infinity;
		send(true);
		heartbeat = window.setInterval(() => {
			if (document.visibilityState === "visible") send(true);
		}, BEAT_MS);
		return () => {
			if (view === currentView) leave();
		};
	}, [currentView]);
}

/** Update this page's cursor in canvas coordinates; pointer moves are sent at most every 80 ms. */
export function setPresenceCursor(next: Point | undefined): void {
	if (!view) return;
	if (view !== "canvas") {
		cursor = undefined;
		return;
	}
	const clean = next && Number.isFinite(next.x) && Number.isFinite(next.y) ? { x: next.x, y: next.y } : undefined;
	if (sameCursor(cursor, clean)) return;
	cursor = clean;
	const now = performance.now();
	const wait = POINTER_MS - (now - lastPointerAt);
	if (wait <= 0) {
		if (pointerTimer !== undefined) {
			window.clearTimeout(pointerTimer);
			pointerTimer = undefined;
		}
		lastPointerAt = now;
		send(false);
		return;
	}
	if (pointerTimer === undefined) {
		pointerTimer = window.setTimeout(() => {
			pointerTimer = undefined;
			lastPointerAt = performance.now();
			send(false);
		}, wait);
	}
}
