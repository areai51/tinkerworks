import type { Hono } from "hono";
import type { Author, Comment, CommentAnchor } from "../../contracts.ts";
import { UserError } from "../../errors.ts";
import { newId, type Store } from "../../store.ts";
import type { Env } from "../access.ts";
import { recordActivity } from "../activity.ts";
import type { App } from "../app.ts";
import { body, quoteLines, text } from "../input.ts";

function bounded(value: unknown, field: string, max: number): string {
	const result = text(value, field);
	if (!result.trim() || result.length > max) throw new UserError(400, `Use 1 to ${max} characters for ${field}.`);
	return result;
}

function lineNumber(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new UserError(400, "Choose a whole line number starting at 1.");
	}
	return value;
}

function anchor(store: Store, taskId: string, value: unknown): CommentAnchor {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new UserError(400, "Choose where to comment.");
	const data = value as Record<string, unknown>;
	if (data.kind === "task") return { kind: "task" };
	const quoteOf = () => {
		const quote = data.quote === undefined ? undefined : text(data.quote, "quote");
		if (quote && quote.length > 32_000) throw new UserError(400, "Quote at most 32000 characters.");
		return quote;
	};
	if (data.kind === "output") {
		const stageRunId = bounded(data.stageRunId, "stage run id", 256);
		const run = store.get("stageRun", stageRunId);
		if (!run || run.taskId !== taskId) throw new UserError(404, "There is no such stage run on this task.");
		return { kind: "output", stageRunId, quote: quoteOf() };
	}
	if (data.kind !== "diff") throw new UserError(400, "Comment on the task, output or diff.");
	const patch = bounded(data.patch, "patch id", 256);
	if (patch !== taskId) {
		const gate = store.get("gate", patch);
		if (!gate || gate.taskId !== taskId) throw new UserError(404, "There is no such patch on this task.");
	}
	const quote = quoteOf();
	const path = bounded(data.path, "path", 4096);
	if (/[\r\n\0]/.test(path)) throw new UserError(400, "Use a file path on one line.");
	const { side } = data;
	if (side !== "old" && side !== "new") throw new UserError(400, "Choose the old or new side of the diff.");
	const line = lineNumber(data.line);
	const endLine = data.endLine === undefined ? undefined : lineNumber(data.endLine);
	if (endLine !== undefined && endLine < line) throw new UserError(400, "End the selection at or after its first line.");
	return { kind: "diff", patch, path, side, line, endLine, quote };
}

function feedback({ by, body, anchor }: Comment): string {
	let place = "task";
	if (anchor.kind === "output") place = `output of ${anchor.stageRunId}`;
	if (anchor.kind === "diff") {
		const end = anchor.endLine && anchor.endLine !== anchor.line ? `-${anchor.endLine}` : "";
		place = `${anchor.path}:${anchor.line}${end} (${anchor.side})`;
	}
	const quote = anchor.kind !== "task" && anchor.quote ? `${quoteLines(anchor.quote)}\n` : "";
	return `${by.name} on ${place}\n${quote}${quoteLines(body)}`;
}

function author({ id, name }: Author): Author {
	return { id, name };
}

export function commentRoutes(http: Hono<Env>, { engine, store }: App): void {
	/** Comments a request has claimed for a gate answer that is still on its way. */
	const claims = new Map<string, symbol>();

	function task(id: string) {
		const task = store.get("task", id);
		if (!task) throw new UserError(404, "There is no such task.");
		return task;
	}

	function comment(id: string) {
		const comment = store.get("comment", id);
		if (!comment) throw new UserError(404, "There is no such comment.");
		return comment;
	}

	http.get("/api/tasks/:id/discussion", (c) => {
		const { id } = task(c.req.param("id"));
		return c.json({ comments: store.list("comment", id), messages: store.list("message", id) });
	});

	http.post("/api/tasks/:id/comments", async (c) => {
		const data = await body(c);
		const { id: taskId, title } = task(c.req.param("id"));
		const by = author(c.get("me"));
		const created = store.create("comment", {
			id: newId(), taskId, by, createdAt: Date.now(),
			body: bounded(data.body, "comment", 8000),
			anchor: anchor(store, taskId, data.anchor),
		});
		recordActivity(store, by, "commented on a task", { taskId, subject: title });
		return c.json(created, 201);
	});

	http.patch("/api/comments/:id", async (c) => {
		const data = await body(c);
		const current = comment(c.req.param("id"));
		const by = author(c.get("me"));
		if (data.body === undefined && data.resolved === undefined) throw new UserError(400, "Edit the comment or change its resolution.");
		if (data.body !== undefined) {
			if (current.by.id !== by.id) throw new UserError(403, "Only the author can edit this comment.");
			current.body = bounded(data.body, "comment", 8000);
		}
		let action = "edited a comment";
		if (data.resolved !== undefined) {
			if (typeof data.resolved !== "boolean") throw new UserError(400, "Set resolved to true or false.");
			current.resolvedAt = data.resolved ? Date.now() : undefined;
			current.resolvedBy = data.resolved ? by : undefined;
			action = data.resolved ? "resolved a comment" : "reopened a comment";
		}
		store.put("comment", current);
		recordActivity(store, by, action, { taskId: current.taskId });
		return c.json(current);
	});

	http.delete("/api/comments/:id", (c) => {
		const current = comment(c.req.param("id"));
		const me = c.get("me");
		if (current.by.id !== me.id && me.role !== "owner") throw new UserError(403, "Only the author or owner can delete this comment.");
		store.remove("comment", current.id);
		recordActivity(store, me, "deleted a comment", { taskId: current.taskId });
		return c.json({ ok: true });
	});

	http.post("/api/gates/:id/answer", async (c) => {
		const { answer, commentIds = [] } = await body(c);
		const gate = store.get("gate", c.req.param("id"));
		if (!gate) throw new UserError(404, "There is no such question.");
		if (!Array.isArray(commentIds)) throw new UserError(400, "Send a list of comment ids.");
		const selected = Array.from(new Set(commentIds), (id) => {
			const item = comment(bounded(id, "comment id", 256));
			if (item.taskId !== gate.taskId) throw new UserError(404, "There is no such comment.");
			if (item.resolvedAt !== undefined) throw new UserError(400, "Choose only unresolved comments on this task.");
			if (item.sentWith !== undefined && item.sentWith !== gate.id && store.get("gate", item.sentWith)?.status === "answered") {
				throw new UserError(409, "That comment was already sent with another answer. Choose another comment.");
			}
			if (claims.has(item.id)) throw new UserError(409, "That comment is being sent with another answer. Try again.");
			return item;
		});
		const claim = Symbol(gate.id);
		for (const item of selected) claims.set(item.id, claim);
		try {
			const by = author(c.get("me"));
			const options = selected.length
				? { by, feedback: selected.map(feedback).join("\n\n"), commentIds: selected.map((item) => item.id) }
				: { by };
			const result = await engine.answer(gate.id, text(answer, "answer"), options);
			recordActivity(store, by, "answered a gate", { taskId: gate.taskId, subject: gate.name });
			return c.json(result);
		} finally {
			for (const item of selected) if (claims.get(item.id) === claim) claims.delete(item.id);
		}
	});
}
