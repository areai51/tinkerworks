import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { streamSSE } from "hono/streaming";
import type { FactoryView, Overview, TaskDetail, TaskStatus, ValidatorMode } from "../contracts.ts";
import { UserError } from "../engine/engine.ts";
import { BadPathError, ConflictError, InvalidFactoryError, readFactoryFile } from "../factory/files.ts";
import type { App } from "./app.ts";

const COOKIE = "tinkerworks";
const WEB = fileURLToPath(new URL("../../dist/web", import.meta.url));

const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const sign = (token: string, purpose: string) => createHmac("sha256", token).update(purpose).digest("hex");

/** Secret an automation's webhook sender presents. One per automation, so one can leak without opening the rest. */
export const hookToken = (token: string, automation: string) => sign(token, `hook:${automation}`);

export interface HttpOptions {
	token: string;
	log: (line: string) => void;
	/** Address people use when a proxy sits in front, such as https://factory.example.com. */
	publicUrl?: string;
	/** Bound to this machine only. Requests under any other name are then refused: a web page can point its own name here. */
	loopback: boolean;
}

export function createHttp(app: App, { token, log, publicUrl, loopback }: HttpOptions) {
	const publicHost = publicUrl === undefined ? undefined : new URL(publicUrl).host;
	const http = new Hono();
	const { store, engine, improver } = app;

	http.use(async (c, next) => {
		const host = c.req.header("host") ?? "";
		if (loopback && host !== publicHost && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
			return c.json({ error: "Unknown host name. Start the server with --url and the address you use." }, 421);
		}
		return next();
	});
	http.use(
		secureHeaders({
			contentSecurityPolicy: { defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", "data:"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"], objectSrc: ["'none'"] },
			// The server also runs on plain HTTP on the own machine or network.
			strictTransportSecurity: false,
		}),
	);
	http.use("/api/*", bodyLimit({ maxSize: 2 * 1024 * 1024, onError: (c) => c.json({ error: "The request is too large" }, 413) }));

	http.onError((error, c) => {
		if (error instanceof UserError) return c.json({ error: error.message }, error.status);
		if (error instanceof ConflictError) return c.json({ error: error.message }, 409);
		if (error instanceof InvalidFactoryError) return c.json({ error: error.message, issues: error.issues }, 422);
		if (error instanceof BadPathError) return c.json({ error: error.message }, 400);
		log(`[http] ${c.req.method} ${c.req.path}: ${error.stack ?? String(error)}`);
		return c.json({ error: "Something went wrong on the server. Its log says what." }, 500);
	});

	// ---- open to callers without a session

	http.post("/api/hooks/:name", async (c) => {
		const name = c.req.param("name");
		const given = c.req.header("authorization")?.replace(/^Bearer /, "") ?? "";
		// The same answer for a wrong token and an unknown automation.
		if (!same(given, hookToken(token, name))) return c.json({ error: "Not allowed" }, 401);
		const automation = app.loaded().factory?.automations[name];
		if (!automation) return c.json({ error: "There is no such automation, or the factory has errors" }, 404);
		const task = app.automations.receive(automation, await body(c));
		return task ? c.json(task, 201) : c.json({ ignored: true });
	});

	const session = sign(token, "session");
	const authenticated = (c: Context) => same(getCookie(c, COOKIE) ?? "", session);

	/** Browsers name the page a write comes from; SameSite cookies do not cover sites on another port of this host. */
	const foreign = (c: Context) => {
		const origin = c.req.header("origin");
		const from = origin === undefined ? undefined : URL.parse(origin)?.host;
		return origin !== undefined && (from === undefined || (from !== c.req.header("host") && from !== publicHost));
	};

	let failures: number[] = [];
	http.get("/api/session", (c) => c.json({ authenticated: authenticated(c) }));
	http.post("/api/session", async (c) => {
		if (foreign(c)) return c.json({ error: "Not allowed from this page" }, 403);
		const { token: given } = await body(c);
		// The right token always works, so nobody can lock the owner out by guessing.
		if (typeof given !== "string" || !same(given.trim(), token)) {
			failures = failures.filter((at) => at > Date.now() - 60_000);
			if (failures.length >= 10) return c.json({ error: "Too many attempts. Wait a minute." }, 429);
			failures.push(Date.now());
			return c.json({ error: "That token is not right" }, 401);
		}
		setCookie(c, COOKIE, session, { httpOnly: true, sameSite: "Strict", path: "/", maxAge: 60 * 60 * 24 * 90, secure: publicUrl?.startsWith("https:") ?? false });
		return c.json({ authenticated: true });
	});

	http.use("/api/*", async (c, next) => {
		if (!authenticated(c)) return c.json({ error: "Sign in first" }, 401);
		if (c.req.method !== "GET" && foreign(c)) return c.json({ error: "Not allowed from this page" }, 403);
		c.header("cache-control", "no-store");
		return next();
	});

	// ---- work

	http.get("/api/overview", (c) => {
		const loaded = app.loaded();
		const factory = loaded.factory ?? app.good();
		const tasks = store.list("task");
		const counts: Record<TaskStatus, number> = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, cancelled: 0 };
		for (const task of tasks) counts[task.status]++;
		const view: Overview = {
			name: factory?.name ?? "TinkerWorks",
			...(factory?.description && { description: factory.description }),
			healthy: loaded.factory !== undefined,
			issues: loaded.issues,
			paused: engine.paused(),
			counts,
			openGates: store.list("gate").filter((gate) => gate.status === "open"),
			tasks: tasks.reverse().slice(0, 50),
			openFindings: store.list("finding").filter((finding) => finding.status === "open").length,
		};
		return c.json(view);
	});

	http.post("/api/tasks", async (c) => {
		const { title, prompt } = await body(c);
		return c.json(engine.create({ prompt: text(prompt, "prompt"), ...(title !== undefined && { title: text(title, "title") }) }), 201);
	});
	http.get("/api/tasks/:id", async (c) => {
		const id = c.req.param("id");
		const task = store.get("task", id);
		if (!task) throw new UserError(404, "There is no such task");
		const view: TaskDetail = {
			task,
			stageRuns: store.list("stageRun", id),
			checks: store.list("check", id),
			scores: store.list("score", id),
			gates: store.list("gate", id),
			stages: app.stagesOf(id),
			hasPatch: (await engine.readPatch(id)) !== "",
		};
		return c.json(view);
	});
	http.get("/api/tasks/:id/patch", async (c) => {
		const id = c.req.param("id");
		if (!store.get("task", id)) throw new UserError(404, "There is no such task");
		return c.body(await engine.readPatch(id), 200, { "content-type": "text/x-patch; charset=utf-8", "content-disposition": `attachment; filename="${id}.patch"` });
	});
	http.post("/api/tasks/:id/cancel", async (c) => c.json(await engine.cancel(c.req.param("id"))));
	http.post("/api/tasks/:id/retry", (c) => c.json(engine.retry(c.req.param("id")), 201));
	http.get("/api/stage-runs/:id/transcript", async (c) => c.json(await engine.transcript(c.req.param("id"))));
	http.post("/api/gates/:id/answer", async (c) => c.json(await engine.answer(c.req.param("id"), text((await body(c)).answer, "answer"))));
	http.post("/api/line", async (c) => {
		const { paused } = await body(c);
		if (typeof paused !== "boolean") throw new UserError(400, '"paused" must be true or false');
		return c.json({ paused: engine.setPaused(paused) });
	});

	// ---- factory files

	http.get("/api/factory", (c) => {
		const { factory, issues, files } = app.loaded();
		const view: FactoryView = { issues, files, ...(factory && { factory }) };
		return c.json(view);
	});
	http.get("/api/factory/file", async (c) => {
		const path = c.req.query("path") ?? "";
		if (!app.loaded().files.includes(path)) throw new UserError(404, "There is no such file");
		return c.json(await readFactoryFile(app.factoryRoot, path));
	});
	http.put("/api/factory/file", async (c) => {
		const input = await body(c);
		const path = text(input.path, "path");
		if (typeof input.content !== "string") throw new UserError(400, '"content" must be text');
		if (input.baseHash !== null && typeof input.baseHash !== "string") throw new UserError(400, '"baseHash" must be a hash, or null for a new file');
		await app.edit([{ path, content: input.content, baseHash: input.baseHash }]);
		return c.json(await readFactoryFile(app.factoryRoot, path));
	});
	http.delete("/api/factory/file", async (c) => {
		await app.edit([{ path: c.req.query("path") ?? "", content: null, baseHash: text(c.req.query("baseHash"), "baseHash") }]);
		return c.json({ ok: true });
	});
	http.post("/api/validators/:slug/mode", async (c) => {
		const { mode } = await body(c);
		if (!["off", "shadow", "blocking"].includes(mode as string)) throw new UserError(400, '"mode" must be off, shadow or blocking');
		return c.json(await improver.setMode(c.req.param("slug"), mode as ValidatorMode));
	});

	// ---- improvement

	http.get("/api/improve", (c) => c.json(improver.view()));
	http.post("/api/improve/analyze", (c) => {
		improver.analyze();
		return c.json(improver.view());
	});
	http.post("/api/findings/:id/dismiss", (c) => c.json(improver.dismiss(c.req.param("id"))));
	http.post("/api/findings/:id/propose", (c) => c.json(improver.propose(c.req.param("id")), 202));
	http.post("/api/proposals/:id/promote", async (c) => c.json(await improver.promote(c.req.param("id"))));
	http.post("/api/proposals/:id/reject", async (c) => c.json(await improver.reject(c.req.param("id"))));

	http.get("/api/settings", async (c) => c.json(await app.settings()));

	http.get("/api/events", (c) =>
		streamSSE(c, async (stream) => {
			await stream.write(": connected\n\n");
			await new Promise<void>((closed) => {
				const unsubscribe = app.onChange((event) => void stream.writeSSE({ event: "change", data: JSON.stringify(event) }));
				// Keeps proxies from dropping a quiet connection.
				const timer = setInterval(() => void stream.write(": keep-alive\n\n"), 20_000);
				stream.onAbort(() => {
					clearInterval(timer);
					unsubscribe();
					closed();
				});
			});
		}),
	);

	http.all("/api/*", (c) => c.json({ error: "There is nothing here" }, 404));
	http.use("/*", serveStatic({ root: WEB }));
	return http;
}

export function listen(http: Hono, port: number, hostname: string): Promise<{ port: number; close: () => Promise<void> }> {
	return new Promise((resolve, reject) => {
		const server = serve({ fetch: http.fetch, port, hostname }, (address) =>
			resolve({
				port: address.port,
				close: () =>
					new Promise<void>((done) => {
						server.close(() => done());
						// Open event streams would keep it alive forever.
						if ("closeAllConnections" in server) server.closeAllConnections();
					}),
			}),
		);
		server.on("error", reject);
	});
}

async function body(c: Context): Promise<Record<string, unknown>> {
	const value: unknown = await c.req.json().catch(() => undefined);
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new UserError(400, "Send a JSON object");
	return value as Record<string, unknown>;
}

function text(value: unknown, name: string): string {
	if (typeof value !== "string") throw new UserError(400, `"${name}" must be text`);
	return value;
}
