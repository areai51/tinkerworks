import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { streamSSE } from "hono/streaming";
import type { FactoryView, Me, ValidatorMode } from "../contracts.ts";
import { UserError } from "../errors.ts";
import { BadPathError, ConflictError, InvalidFactoryError, readFactoryFile } from "../factory/files.ts";
import type { App } from "./app.ts";
import { allowed, type Env } from "./access.ts";
import { recordActivity } from "./activity.ts";
import { credentialId, forgetOldOwnerSessions, InviteError, join, owner, ownerSession, ownerSignIn, sessionMe, signOut } from "./people.ts";
import { blueprintRoutes } from "./routes/blueprint.ts";
import { canvasRoutes } from "./routes/canvas.ts";
import { commentRoutes } from "./routes/comments.ts";
import { conversationRoutes } from "./routes/conversation.ts";
import { peopleRoutes } from "./routes/people.ts";
import { body, text } from "./input.ts";
import { overview, taskDetail } from "./views.ts";

const COOKIE = "tinkerworks";
const WEB = fileURLToPath(new URL("../../dist/web", import.meta.url));

const digest = (text: string) => createHash("sha256").update(text).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const sign = (token: string, purpose: string) => createHmac("sha256", token).update(purpose).digest("hex");

/** Secret an automation's webhook sender presents. One per automation, so one can leak without opening the rest. */
export const hookToken = (token: string, automation: string) => sign(token, `hook:${automation}`);

/** Failed tries per minute: 10 for one address, 100 for everyone together. */
export function createAttempts() {
	const windowMs = 60_000;
	const perAddress = 10;
	const overall = 100;
	const byAddress = new Map<string, number[]>();
	let all: number[] = [];
	const prune = (now: number) => {
		const since = now - windowMs;
		all = all.filter((at) => at > since);
		for (const [address, times] of byAddress) {
			const fresh = times.filter((at) => at > since);
			if (fresh.length) byAddress.set(address, fresh);
			else byAddress.delete(address);
		}
	};
	return {
		blocked(address: string): boolean {
			const now = Date.now();
			prune(now);
			return (byAddress.get(address)?.length ?? 0) >= perAddress || all.length >= overall;
		},
		fail(address: string): void {
			const now = Date.now();
			prune(now);
			const times = byAddress.get(address) ?? [];
			if (all.length >= overall || times.length >= perAddress) return;
			all.push(now);
			byAddress.set(address, [...times, now]);
		},
		passed(address: string): void {
			prune(Date.now());
			byAddress.delete(address);
		},
	};
}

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
	const http = new Hono<Env>();
	const { store, engine, improver } = app;
	forgetOldOwnerSessions(store, token);
	const signInAttempts = createAttempts();
	const joinAttempts = createAttempts();
	const caller = (c: Context) => {
		try {
			return getConnInfo(c).remote.address ?? "unknown";
		} catch {
			return "unknown";
		}
	};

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

	const cookieSettings = { httpOnly: true, sameSite: "Strict" as const, path: "/", maxAge: 60 * 60 * 24 * 90, secure: publicUrl?.startsWith("https:") ?? false };

	/** Browsers name the page a write comes from; SameSite cookies do not cover sites on another port of this host. */
	const foreign = (c: Context) => {
		const origin = c.req.header("origin");
		const from = origin === undefined ? undefined : URL.parse(origin)?.host;
		return origin !== undefined && (from === undefined || (from !== c.req.header("host") && from !== publicHost));
	};

	const meOf = (c: Context): Me | undefined => {
		const secret = getCookie(c, COOKIE) ?? "";
		if (!secret) return undefined;
		return ownerSession(store, secret, token) ?? sessionMe(store, secret);
	};
	http.get("/api/session", (c) => {
		const me = meOf(c);
		return c.json(me ? { authenticated: true, me } : { authenticated: false });
	});
	http.post("/api/session", async (c) => {
		if (foreign(c)) return c.json({ error: "Not allowed from this page" }, 403);
		const who = caller(c);
		if (signInAttempts.blocked(who)) return c.json({ error: "Too many attempts. Wait a minute." }, 429);
		const { token: given } = await body(c);
		// Another request may have used up the attempts while this body was arriving.
		if (signInAttempts.blocked(who)) return c.json({ error: "Too many attempts. Wait a minute." }, 429);
		if (typeof given !== "string" || !same(given.trim(), token)) {
			signInAttempts.fail(who);
			return c.json({ error: "That token is not right" }, 401);
		}
		signInAttempts.passed(who);
		setCookie(c, COOKIE, ownerSignIn(store, token), cookieSettings);
		return c.json({ authenticated: true, me: owner });
	});
	http.delete("/api/session", (c) => {
		if (foreign(c)) return c.json({ error: "Not allowed from this page" }, 403);
		const secret = getCookie(c, COOKIE) ?? "";
		if (secret) signOut(store, secret);
		setCookie(c, COOKIE, "", { ...cookieSettings, maxAge: 0 });
		return c.json({ ok: true });
	});
	http.post("/api/join", async (c) => {
		if (foreign(c)) return c.json({ error: "Not allowed from this page" }, 403);
		const who = caller(c);
		if (joinAttempts.blocked(who)) return c.json({ error: "Too many attempts. Wait a minute." }, 429);
		const input = await body(c);
		// Another request may have used up the attempts while this body was arriving.
		if (joinAttempts.blocked(who)) return c.json({ error: "Too many attempts. Wait a minute." }, 429);
		if (typeof input.secret !== "string" || !input.secret.trim()) throw new UserError(400, "Give the invitation secret");
		try {
			const result = join(store, input);
			joinAttempts.passed(who);
			setCookie(c, COOKIE, result.secret, cookieSettings);
			return c.json({ authenticated: true, me: result.me });
		} catch (error) {
			if (error instanceof InviteError) {
				joinAttempts.fail(who);
				return c.json({ error: error.message }, 401);
			}
			throw error;
		}
	});

	http.use("/api/*", async (c, next) => {
		const me = meOf(c);
		if (!me) return c.json({ error: "Sign in first" }, 401);
		// Another tab may have replaced the session: work begun as one person must not go out as another.
		if ((c.req.header("x-person") ?? me.id) !== me.id) return c.json({ error: "Someone else is signed in here now, so nothing was done" }, 401);
		c.set("me", me);
		// HEAD is a read, like GET, for the access table and for other sites.
		const method = c.req.method === "HEAD" ? "GET" : c.req.method;
		const path = c.req.path;
		const may = (who: Me) => {
			try {
				return allowed(store, who, method, path);
			} catch {
				return false;
			}
		};
		const taskOf = (id: string) => {
			const kind = path.split("/")[2];
			if (kind === "tasks") return id;
			if (kind === "gates") return store.get("gate", id)?.taskId;
			if (kind === "stage-runs") return store.get("stageRun", id)?.taskId;
			if (kind === "comments") return store.get("comment", id)?.taskId;
			return undefined;
		};
		const aboutOtherTask = () => {
			if (me.taskId === undefined) return false;
			const match = /^\/api\/(?:tasks|gates|stage-runs|comments)\/([^/]+)/.exec(path);
			if (!match) return false;
			try {
				return taskOf(decodeURIComponent(match[1]!)) !== me.taskId;
			} catch {
				return false;
			}
		};
		if (method !== "GET" && foreign(c)) return c.json({ error: "Not allowed from this page" }, 403);
		if (!may(me)) {
			// A person invited to one task cannot tell whether another task exists.
			const other = aboutOtherTask();
			return c.json({ error: other ? "There is nothing here" : "Your role does not allow that" }, other ? 404 : 403);
		}
		c.header("cache-control", "no-store");
		return next();
	});

	// ---- work

	http.get("/api/overview", (c) => c.json(overview(app, c.get("me"))));

	http.post("/api/tasks", async (c) => {
		const { title, prompt } = await body(c);
		const me = c.get("me");
		const task = engine.create({ prompt: text(prompt, "prompt"), ...(title !== undefined && { title: text(title, "title") }), createdBy: me });
		recordActivity(store, me, "created a task", { taskId: task.id, subject: task.title });
		return c.json(task, 201);
	});
	http.get("/api/tasks/:id", async (c) => {
		const id = c.req.param("id");
		const task = store.get("task", id);
		if (!task) throw new UserError(404, "There is no such task");
		return c.json(await taskDetail(app, task));
	});
	http.get("/api/tasks/:id/patch", async (c) => {
		const id = c.req.param("id");
		if (!store.get("task", id)) throw new UserError(404, "There is no such task");
		return c.body(await engine.readPatch(id), 200, { "content-type": "text/x-patch; charset=utf-8", "content-disposition": `attachment; filename="${id}.patch"` });
	});
	http.post("/api/tasks/:id/cancel", async (c) => {
		const me = c.get("me");
		const task = await engine.cancel(c.req.param("id"));
		recordActivity(store, me, "cancelled a task", { taskId: task.id, subject: task.title });
		return c.json(task);
	});
	http.post("/api/tasks/:id/retry", (c) => {
		const me = c.get("me");
		const created = engine.retry(c.req.param("id"));
		const task = store.patch("task", created.id, { createdBy: { id: me.id, name: me.name } }) ?? created;
		recordActivity(store, me, "retried a task", { taskId: task.id, subject: task.title });
		return c.json(task, 201);
	});
	http.get("/api/stage-runs/:id/transcript", async (c) => c.json(await engine.transcript(c.req.param("id"))));
	http.post("/api/line", async (c) => {
		const { paused } = await body(c);
		if (typeof paused !== "boolean") throw new UserError(400, '"paused" must be true or false');
		const now = engine.setPaused(paused);
		recordActivity(store, c.get("me"), paused ? "paused the line" : "resumed the line");
		return c.json({ paused: now });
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
		await app.edit([{ path, content: input.content, baseHash: input.baseHash }], c.get("me"));
		return c.json(await readFactoryFile(app.factoryRoot, path));
	});
	http.delete("/api/factory/file", async (c) => {
		await app.edit([{ path: c.req.query("path") ?? "", content: null, baseHash: text(c.req.query("baseHash"), "baseHash") }], c.get("me"));
		return c.json({ ok: true });
	});
	http.post("/api/validators/:slug/mode", async (c) => {
		const { mode } = await body(c);
		if (!["off", "shadow", "blocking"].includes(mode as string)) throw new UserError(400, '"mode" must be off, shadow or blocking');
		const validator = await improver.setMode(c.req.param("slug"), mode as ValidatorMode);
		recordActivity(store, c.get("me"), `changed a validator's mode to ${mode}`, { subject: validator.slug });
		return c.json(validator);
	});

	// ---- improvement

	http.get("/api/improve", (c) => c.json(improver.view()));
	http.post("/api/improve/analyze", (c) => {
		improver.analyze();
		return c.json(improver.view());
	});
	http.post("/api/findings/:id/dismiss", (c) => c.json(improver.dismiss(c.req.param("id"))));
	http.post("/api/findings/:id/propose", (c) => {
		const proposal = improver.propose(c.req.param("id"));
		recordActivity(store, c.get("me"), "asked for a validator", { subject: proposal.slug });
		return c.json(proposal, 202);
	});
	http.post("/api/proposals/:id/promote", async (c) => {
		const proposal = await improver.promote(c.req.param("id"));
		recordActivity(store, c.get("me"), "promoted a validator", { subject: proposal.slug });
		return c.json(proposal);
	});
	http.post("/api/proposals/:id/reject", async (c) => {
		const proposal = await improver.reject(c.req.param("id"));
		recordActivity(store, c.get("me"), "rejected a validator", { subject: proposal.slug });
		return c.json(proposal);
	});

	http.get("/api/settings", async (c) => c.json(await app.settings()));

	http.get("/api/events", (c) =>
		streamSSE(c, async (stream) => {
			const me = c.get("me");
			let ended = false;
			let timer: NodeJS.Timeout | undefined;
			let closed: () => void = () => undefined;
			const done = new Promise<void>((resolve) => {
				closed = resolve;
			});
			const remove: (() => void)[] = [];
			const finish = () => {
				if (ended) return;
				ended = true;
				if (timer !== undefined) clearInterval(timer);
				for (const stop of remove) stop();
				closed();
			};
			const send = (event: string, data: unknown) => {
				if (!ended) void stream.writeSSE({ event, data: JSON.stringify(data) });
			};
			remove.push(app.onChange((event) => {
				if (me.taskId !== undefined && ((event.topic !== "task" && event.topic !== "comment") || event.id !== me.taskId)) return;
				send("change", event);
			}));
			remove.push(app.presence.onChange(() => send("presence", app.presence.list(me))));
			const cookie = getCookie(c, COOKIE) ?? "";
			const ownCredential = cookie ? credentialId(cookie) : undefined;
			remove.push(store.onChange((change) => {
				if (change.kind === "person" && me.id !== "owner" && change.record.id === me.id && (change.record.removedAt !== undefined || change.record.role !== me.role)) finish();
				else if (change.kind === "credential" && ownCredential !== undefined && change.record.id === ownCredential) finish();
			}));
			stream.onAbort(finish);
			// Revocation during opening may have landed before the listeners above existed; check again before writing.
			const now = meOf(c);
			if (!now || now.id !== me.id || now.role !== me.role || now.taskId !== me.taskId) {
				finish();
				return;
			}
			// Keeps proxies from dropping a quiet connection.
			timer = setInterval(() => {
				if (!ended) void stream.write(": keep-alive\n\n");
			}, 20_000);
			await stream.write(": connected\n\n");
			if (ended) return;
			send("presence", app.presence.list(me));
			await done;
		}),
	);

	blueprintRoutes(http, app);
	canvasRoutes(http, app);
	commentRoutes(http, app);
	conversationRoutes(http, app);
	peopleRoutes(http, app);

	http.all("/api/*", (c) => c.json({ error: "There is nothing here" }, 404));
	http.use("/*", serveStatic({ root: WEB }));
	return http;
}

export function listen(http: Hono<Env>, port: number, hostname: string): Promise<{ port: number; close: () => Promise<void> }> {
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
