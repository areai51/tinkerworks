import type { Hono } from "hono";
import { UserError } from "../../errors.ts";
import { blueprintChanges, checkBlueprint, nameIssueStages } from "../../factory/edit-blueprint.ts";
import { InvalidFactoryError } from "../../factory/files.ts";
import type { Env } from "../access.ts";
import type { App } from "../app.ts";
import { body } from "../input.ts";

export function blueprintRoutes(http: Hono<Env>, app: App): void {
	function prepare(draft: unknown) {
		const { factory } = app.loaded();
		if (!factory) throw new UserError(409, "Fix the factory file errors before editing the blueprint");
		return blueprintChanges(app.factoryRoot, factory, draft);
	}

	http.post("/api/factory/blueprint/check", async (c) => {
		const changes = await prepare(await body(c));
		return c.json(await checkBlueprint(app.factoryRoot, changes));
	});
	http.put("/api/factory/blueprint", async (c) => {
		const changes = await prepare(await body(c));
		try {
			await app.edit(changes, c.get("me"));
		} catch (error) {
			if (error instanceof InvalidFactoryError) nameIssueStages(error.issues);
			throw error;
		}
		return c.json(app.loaded());
	});
}
