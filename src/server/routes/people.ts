import type { Hono } from "hono";
import type { Env } from "../access.ts";
import type { App } from "../app.ts";

import { recordActivity } from "../activity.ts";
import { body } from "../input.ts";
import { changeRole, invitePerson, openInvite, removePerson, revokeInvite } from "../people.ts";

export function peopleRoutes(http: Hono<Env>, { store }: App): void {
	http.get("/api/people", (c) => c.json({
		people: store.list("person").filter((person) => person.removedAt === undefined),
		invites: store.list("invite").filter(openInvite),
		activity: store.list("activity").slice(-100).reverse(),
	}));
	http.post("/api/invites", async (c) => {
		const result = invitePerson(store, await body(c));
		recordActivity(store, c.get("me"), "created an invitation", { subject: result.invite.role, taskId: result.invite.taskId });
		return c.json(result, 201);
	});
	http.delete("/api/invites/:id", (c) => {
		revokeInvite(store, c.req.param("id"));
		recordActivity(store, c.get("me"), "revoked an invitation");
		return c.json({ ok: true });
	});
	http.patch("/api/people/:id", async (c) => {
		const person = changeRole(store, c.req.param("id"), (await body(c)).role);
		recordActivity(store, c.get("me"), `changed a role to ${person.role}`, { subject: person.name });
		return c.json(person);
	});
	http.delete("/api/people/:id", (c) => {
		const person = removePerson(store, c.req.param("id"));
		recordActivity(store, c.get("me"), "removed a person", { subject: person.name });
		return c.json({ ok: true });
	});
}
