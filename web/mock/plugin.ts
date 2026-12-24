/**
 * In-memory API for `vite web --mode mock`. Sign in with the token "mock".
 * POST /__mock { set?: "unhealthy" | "healthy" | "empty" | "reset" | "expire", answer?: gateId, touch?: path } drives odd states.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { seed } from "./data.ts";

export function mockApi(): Plugin {
	let db: any = seed();
	const clients = new Set<ServerResponse>();
	const change = (topic: string, id?: string) => {
		for (const c of clients) c.write(`event: change\ndata: ${JSON.stringify({ topic, id })}\n\n`);
	};
	const hash = (s: string) => {
		let h = 0;
		for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0;
		return String(h >>> 0);
	};
	const issues = () =>
		db.healthy
			? [{ severity: "warning", path: "runners/cloud.yaml", message: "The instabox key is not set, so this runner cannot start." }]
			: [
					{ severity: "error", path: "blueprints/default.yaml", message: "Stage \"review\" has an edge to \"ship\", which does not exist." },
					{ severity: "error", path: "workers/builder/AGENTS.md", message: "Unknown runner \"gpu\"." },
				];
	const overview = () => {
		const counts: Record<string, number> = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, cancelled: 0 };
		for (const t of db.tasks) counts[t.status]!++;
		return {
			name: db.factory.name, description: db.factory.description, healthy: db.healthy, issues: issues(), paused: db.paused, counts,
			openGates: db.gates.filter((g: any) => g.status === "open"),
			tasks: [...db.tasks].sort((a: any, b: any) => b.createdAt - a.createdAt),
			openFindings: db.improve.findings.filter((f: any) => f.status === "open").length,
		};
	};

	async function handle(req: IncomingMessage, res: ServerResponse) {
		const url = new URL(req.url!, "http://mock");
		const path = url.pathname;
		const method = req.method!;
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body: any = raw ? JSON.parse(raw) : {};
		const send = (status: number, data: unknown) => {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(data));
		};
		const missing = () => send(404, { error: "Not found." });
		// Each browser context has its own session cookie.
		const signedIn = /tw_mock=1/.test(req.headers.cookie ?? "");

		if (path === "/__mock") {
			if (body.set === "unhealthy") db.healthy = false;
			if (body.set === "healthy") db.healthy = true;
			if (body.set === "reset") db = seed();
			if (body.set === "empty") {
				db.tasks = []; db.gates = []; db.stageRuns = []; db.improve = { stages: [], validators: [], findings: [], proposals: [], finishedTasks: 0 };
			}
			if (body.answer) Object.assign(db.gates.find((g: any) => g.id === body.answer), { status: "answered", answer: "from elsewhere", answeredAt: Date.now() });
			if (body.touch) db.files[body.touch] += "# changed elsewhere\n";
			if (body.set === "expire") res.setHeader("set-cookie", "tw_mock=; Path=/; Max-Age=0");
			else for (const t of ["task", "factory", "improve"]) change(t);
			return send(200, { ok: true });
		}
		if (path === "/api/session") {
			if (method === "GET") return send(200, { authenticated: signedIn });
			if (body.token !== "mock") return send(401, { error: "Wrong token." });
			res.setHeader("set-cookie", "tw_mock=1; Path=/; HttpOnly");
			return send(200, { authenticated: true });
		}
		if (!signedIn) return send(401, { error: "Sign in first." });
		if (path === "/api/events") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(": hello\n\n");
			clients.add(res);
			req.on("close", () => clients.delete(res));
			return;
		}
		const [, , kind, id, verb] = path.split("/").map(decodeURIComponent);
		if (path === "/api/overview") return send(200, overview());
		if (path === "/api/settings") return send(200, db.settings);
		if (path === "/api/line") {
			db.paused = body.paused;
			change("task");
			return send(200, { paused: db.paused });
		}
		if (kind === "tasks") {
			if (method === "POST" && (!id || verb === "retry")) {
				if (!db.healthy) return send(422, { error: "The factory files have errors; fix them before adding tasks." });
				const old = db.tasks.find((t: any) => t.id === id);
				const task = { id: `t-${200 + db.tasks.length}`, title: body.title ?? old?.title ?? body.prompt.slice(0, 60), prompt: old?.prompt ?? body.prompt, source: "user", status: "queued", factoryRevision: db.factory.revision, createdAt: Date.now(), costUsd: 0, tokens: 0 };
				db.tasks.push(task);
				change("task", task.id);
				return send(201, task);
			}
			const task = db.tasks.find((t: any) => t.id === id);
			if (!task) return send(404, { error: "No such task." });
			if (verb === "patch") {
				res.writeHead(200, { "content-type": "text/x-diff", "content-disposition": `attachment; filename="${id}.patch"` });
				return res.end("diff --git a/x b/x\n");
			}
			if (verb === "cancel") {
				Object.assign(task, { status: "cancelled", finishedAt: Date.now() });
				for (const g of db.gates) if (g.taskId === id && g.status === "open") g.status = "cancelled";
				change("task", id);
				return send(200, task);
			}
			return send(200, {
				task,
				hasPatch: task.id === "t-101" || task.status === "done",
				stageRuns: db.stageRuns.filter((r: any) => r.taskId === id),
				checks: db.checks.filter((c: any) => c.taskId === id),
				scores: db.scores.filter((s: any) => s.taskId === id),
				gates: db.gates.filter((g: any) => g.taskId === id),
				stages: ["plan", "implement", "test", "review"].map((name) => ({ name, displayName: db.factory.blueprint.stages[name].displayName })),
			});
		}
		if (kind === "stage-runs") return send(200, db.transcript);
		if (kind === "gates") {
			const gate = db.gates.find((g: any) => g.id === id);
			if (!gate) return missing();
			if (gate.status !== "open") return send(409, { error: "Already answered." });
			Object.assign(gate, { status: "answered", answer: body.answer, answeredAt: Date.now() });
			const task = db.tasks.find((t: any) => t.id === gate.taskId);
			task.status = "running";
			change("task", task.id);
			return send(200, gate);
		}
		if (path === "/api/factory")
			return send(200, { factory: db.healthy ? db.factory : undefined, issues: issues(), files: Object.keys(db.files).sort() });
		if (path === "/api/factory/file") {
			const name = method === "PUT" ? body.path : url.searchParams.get("path");
			const current: string | undefined = db.files[name];
			const conflict = () => send(409, { error: "The file changed." });
			const invalid = () => send(422, { error: "The factory would become invalid.", issues: [{ severity: "error", path: name, message: "Line 1: \"INVALID\" is not a known key." }] });
			if (method === "PUT") {
				if (body.baseHash === null ? current !== undefined : current === undefined || hash(current) !== body.baseHash) return conflict();
				if (body.content.includes("INVALID")) return invalid();
				db.files[name] = body.content;
				change("factory");
				return send(200, { path: name, content: body.content, hash: hash(body.content) });
			}
			if (current === undefined) return send(404, { error: "No such file." });
			if (method === "DELETE") {
				if (hash(current) !== url.searchParams.get("baseHash")) return conflict();
				if (name === "factory.yaml") return invalid();
				delete db.files[name];
				change("factory");
				return send(200, { ok: true });
			}
			return send(200, { path: name, content: current, hash: hash(current) });
		}
		if (path === "/api/improve") return send(200, db.improve);
		if (path === "/api/improve/analyze") return send(200, db.improve);
		if (kind === "findings") {
			const finding = db.improve.findings.find((f: any) => f.id === id);
			if (!finding) return missing();
			if (verb === "dismiss") {
				finding.status = "dismissed";
				change("improve");
				return send(200, finding);
			}
			if (finding.kind === "human-bottleneck" || finding.kind === "noisy-check") return send(400, { error: "No check can be drafted for this finding." });
			const proposal = { id: `p-${Date.now()}`, findingId: id, slug: `check-${finding.subject}`, title: `Check for ${finding.subject}`, rationale: finding.detail, files: {}, status: "drafting", createdAt: Date.now() };
			db.improve.proposals.push(proposal);
			change("improve");
			return send(202, proposal);
		}
		if (kind === "proposals") {
			const p = db.improve.proposals.find((x: any) => x.id === id);
			if (!p) return missing();
			p.status = verb === "promote" ? "blocking" : "rejected";
			change("improve");
			return send(200, p);
		}
		if (kind === "validators") {
			const v = db.factory.validators[id!];
			if (!v) return missing();
			v.mode = body.mode;
			change("factory");
			return send(200, v);
		}
		return missing();
	}

	return {
		name: "mock-api",
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				if (!/^\/(api\/|__mock)/.test(req.url ?? "")) return next();
				handle(req, res).catch((error) => {
					res.statusCode = 500;
					res.end(JSON.stringify({ error: String(error) }));
				});
			});
		},
	};
}
