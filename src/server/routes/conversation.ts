import type { Hono } from "hono";
import { UserError } from "../../errors.ts";
import type { Env } from "../access.ts";
import { recordActivity } from "../activity.ts";
import type { App } from "../app.ts";
import { body, text } from "../input.ts";

export function conversationRoutes(http: Hono<Env>, { engine, store }: App): void {
	http.get("/api/gates/:id/patch", async (c) => {
		const id = c.req.param("id");
		const gate = store.get("gate", id);
		if (!gate) throw new UserError(404, "There is no such question");
		return c.body(gate.hasPatch ? await engine.readPatch(id) : "", 200, {
			"content-type": "text/x-patch; charset=utf-8",
			"content-disposition": `attachment; filename="${id}.patch"`,
		});
	});

	http.post("/api/tasks/:id/message", async (c) => {
		const input = await body(c);
		const stageRunId = input.stageRunId === undefined ? undefined : text(input.stageRunId, "stageRunId").trim();
		if (stageRunId !== undefined && !stageRunId) throw new UserError(400, "Choose a stage visit to message");
		const by = c.get("me");
		const message = await engine.message(c.req.param("id"), text(input.text, "text"), by, stageRunId);
		recordActivity(store, by, "messaged a worker", { taskId: message.taskId, subject: store.get("task", message.taskId)?.title });
		return c.json(message, 201);
	});

	http.get("/api/stage-runs/:id/trace", async (c) => c.json(await engine.trace(c.req.param("id"))));
}
