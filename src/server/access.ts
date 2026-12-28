/**
 * Who may ask for what. Every API route is in this table; one that is missing is the owner's alone, so forgetting a new
 * route here closes it instead of opening it.
 */
import type { Me, Role } from "../contracts.ts";
import type { Store } from "../store.ts";

/** Set by http.ts before any route behind the session runs. */
export type Env = { Variables: { me: Me } };

const RANK: Record<Role, number> = { viewer: 0, reviewer: 1, collaborator: 2, owner: 3 };
export const atLeast = (me: Me, role: Role): boolean => RANK[me.role] >= RANK[role];

/** The task a request is about, from the id in its path. */
type TaskOf = (store: Store, id: string) => string | undefined;
const itself: TaskOf = (_store, id) => id;
const ofGate: TaskOf = (store, id) => store.get("gate", id)?.taskId;
const ofRun: TaskOf = (store, id) => store.get("stageRun", id)?.taskId;
const ofComment: TaskOf = (store, id) => store.get("comment", id)?.taskId;

interface Rule {
	method: string;
	path: RegExp;
	role: Role;
	/**
	 * For people invited to one task: how to tell that a request is about theirs. "filtered" routes narrow their own
	 * answer to it. Without either, the route does not exist for them.
	 */
	task?: TaskOf | "filtered";
}

const rule = (role: Role, method: string, path: string, task?: Rule["task"]): Rule => ({
	method,
	path: new RegExp(`^${path.replace(/:\w+/g, "([^/]+)")}$`),
	role,
	...(task && { task }),
});

const RULES: Rule[] = [
	rule("viewer", "GET", "/api/overview", "filtered"),
	rule("viewer", "GET", "/api/events", "filtered"),
	rule("viewer", "POST", "/api/presence", "filtered"),
	rule("viewer", "DELETE", "/api/presence/:client", "filtered"),
	rule("viewer", "GET", "/api/tasks/:id", itself),
	rule("viewer", "GET", "/api/tasks/:id/patch", itself),
	rule("viewer", "GET", "/api/tasks/:id/discussion", itself),
	rule("viewer", "GET", "/api/gates/:id/patch", ofGate),
	rule("viewer", "GET", "/api/stage-runs/:id/transcript", ofRun),
	rule("viewer", "GET", "/api/stage-runs/:id/trace", ofRun),
	rule("viewer", "GET", "/api/factory"),
	rule("viewer", "GET", "/api/factory/file"),
	rule("viewer", "GET", "/api/improve"),
	rule("viewer", "GET", "/api/canvas"),

	rule("reviewer", "POST", "/api/tasks/:id/comments", itself),
	rule("reviewer", "PATCH", "/api/comments/:id", ofComment),
	rule("reviewer", "DELETE", "/api/comments/:id", ofComment),
	rule("reviewer", "POST", "/api/gates/:id/answer", ofGate),
	rule("reviewer", "POST", "/api/canvas/sketches"),
	rule("reviewer", "PATCH", "/api/canvas/sketches/:id"),
	rule("reviewer", "DELETE", "/api/canvas/sketches/:id"),

	rule("collaborator", "POST", "/api/tasks"),
	rule("collaborator", "POST", "/api/tasks/:id/cancel"),
	rule("collaborator", "POST", "/api/tasks/:id/retry"),
	rule("collaborator", "POST", "/api/tasks/:id/message"),
	rule("collaborator", "POST", "/api/line"),
	rule("collaborator", "PUT", "/api/factory/file"),
	rule("collaborator", "DELETE", "/api/factory/file"),
	rule("collaborator", "PUT", "/api/factory/blueprint"),
	rule("collaborator", "POST", "/api/factory/blueprint/check"),
	rule("collaborator", "PUT", "/api/canvas/positions"),
	rule("collaborator", "POST", "/api/canvas/sketches/task"),
	rule("collaborator", "POST", "/api/validators/:slug/mode"),
	rule("collaborator", "POST", "/api/improve/analyze"),
	rule("collaborator", "POST", "/api/findings/:id/dismiss"),
	rule("collaborator", "POST", "/api/findings/:id/propose"),
	rule("collaborator", "POST", "/api/proposals/:id/promote"),
	rule("collaborator", "POST", "/api/proposals/:id/reject"),
	// The owner's alone: /api/settings, /api/people and /api/invites.
];

export function allowed(store: Store, me: Me, method: string, path: string): boolean {
	if (me.role === "owner") return true;
	for (const { method: verb, path: pattern, role, task } of RULES) {
		const match = verb === method ? pattern.exec(path) : null;
		if (!match) continue;
		if (!atLeast(me, role)) return false;
		if (me.taskId === undefined || task === "filtered") return true;
		return task !== undefined && task(store, decodeURIComponent(match[1]!)) === me.taskId;
	}
	return false;
}
