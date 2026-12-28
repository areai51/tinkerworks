import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { GuestRole, Invite, Me, Person } from "../contracts.ts";
import { UserError } from "../errors.ts";
import type { Store } from "../store.ts";
import { recordActivity } from "./activity.ts";

export const owner: Me = { id: "owner", name: "Owner", role: "owner" };

/** A used, expired or unknown invitation link. */
export class InviteError extends Error {
	override name = "InviteError";
}
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

function issue(store: Store, target: { inviteId: string } | { personId: string }) {
	const secret = randomBytes(32).toString("base64url");
	store.create("credential", { id: hash(secret), ...target, createdAt: Date.now() });
	return secret;
}

/** A random, revocable owner sign-in, stored hashed and bound to a hash of the server token. */
export function ownerSignIn(store: Store, token: string) {
	const secret = randomBytes(32).toString("base64url");
	store.create("credential", { id: hash(secret), tokenHash: hash(token), createdAt: Date.now() });
	return secret;
}

export function ownerSession(store: Store, secret: string, token: string): Me | undefined {
	return store.get("credential", hash(secret))?.tokenHash === hash(token) ? owner : undefined;
}

/** Owner sessions from before the token changed stop working. */
export function forgetOldOwnerSessions(store: Store, token: string) {
	const current = hash(token);
	for (const key of store.list("credential")) if (key.tokenHash !== undefined && key.tokenHash !== current) store.remove("credential", key.id);
}

export function sessionMe(store: Store, secret: string, touch = true): Me | undefined {
	const personId = store.get("credential", hash(secret))?.personId;
	const person = personId && store.get("person", personId);
	if (!person || person.removedAt !== undefined) return;
	const { id, name, role, taskId } = person;
	const now = Date.now();
	if (touch && now - (person.lastSeenAt ?? 0) >= 60_000) store.put("person", { ...person, lastSeenAt: now });
	return { id, name, role, ...(taskId && { taskId }) };
}

export function signOut(store: Store, secret: string) {
	const id = hash(secret);
	const key = store.get("credential", id);
	if (key?.personId || key?.tokenHash !== undefined) store.remove("credential", id);
}

function activePerson(store: Store, id: string) {
	const person = store.get("person", id);
	if (!person || person.removedAt !== undefined) throw new UserError(404, "There is no such person");
	return person;
}

function guestRole(role: unknown, taskId?: string): GuestRole {
	if (role !== "viewer" && role !== "reviewer" && role !== "collaborator") throw new UserError(400, "Choose viewer, reviewer or collaborator");
	if (taskId !== undefined && role === "collaborator") throw new UserError(400, "Collaborators need access to the whole factory. Make a new invitation without a task.");
	return role;
}

/** The stored credential id (a hash) for a cookie secret. */
export const credentialId = (secret: string) => hash(secret);

export const openInvite = (invite: Invite) => invite.acceptedAt === undefined && invite.revokedAt === undefined && invite.expiresAt > Date.now();

export function invitePerson(store: Store, input: Record<string, unknown>) {
	if (input.personId !== undefined && typeof input.personId !== "string") throw new UserError(400, "Give a person ID");
	if (input.taskId !== undefined && typeof input.taskId !== "string") throw new UserError(400, "Give a task ID");
	const person = input.personId === undefined ? undefined : activePerson(store, input.personId);
	const taskId = input.taskId ?? person?.taskId;
	const role = guestRole(input.role ?? person?.role, taskId);
	if (taskId !== undefined && !store.get("task", taskId)) throw new UserError(404, "There is no such task");
	if (person && (taskId !== person.taskId || role !== person.role)) throw new UserError(400, "Use the person's current role and task for a new device");
	const createdAt = Date.now();
	const invite: Invite = {
		id: randomUUID(), role, createdAt, expiresAt: createdAt + 7 * 86_400_000,
		...(taskId && { taskId }), ...(person && { personId: person.id }),
	};
	store.create("invite", invite);
	return { invite, secret: issue(store, { inviteId: invite.id }) };
}

export function revokeInvite(store: Store, id: string) {
	const invite = store.get("invite", id);
	if (!invite || !openInvite(invite)) throw new UserError(404, "There is no such open invitation");
	store.put("invite", { ...invite, revokedAt: Date.now() });
	for (const key of store.list("credential")) if (key.inviteId === id) store.remove("credential", key.id);
}

function displayName(value: unknown) {
	const name = typeof value === "string" ? value.trim() : "";
	if (!name || [...name].length > 60 || /\p{Cc}/u.test(String(value))) throw new UserError(400, "Give a name of 1 to 60 characters without control characters");
	if (name.normalize("NFKC").toLowerCase() === "owner") throw new UserError(400, "Choose a name other than Owner");
	return name;
}

// Keep lookup and consumption synchronous so two requests cannot use the same link.
export function join(store: Store, input: Record<string, unknown>) {
	const id = typeof input.secret === "string" ? hash(input.secret) : "";
	const inviteId = store.get("credential", id)?.inviteId;
	const invite = inviteId && store.get("invite", inviteId);
	if (!invite || !openInvite(invite)) throw new InviteError("This invitation no longer works. Ask for a new link.");
	const now = Date.now();
	const person: Person = invite.personId ? activePerson(store, invite.personId) : {
		id: randomUUID(), name: displayName(input.name), role: invite.role, createdAt: now, lastSeenAt: now,
		...(invite.taskId && { taskId: invite.taskId }),
	};
	const acceptedBy = { id: person.id, name: person.name };
	store.put("invite", { ...invite, acceptedAt: now, acceptedBy });
	store.remove("credential", id);
	if (!invite.personId) store.create("person", person);
	const secret = issue(store, { personId: person.id });
	recordActivity(store, acceptedBy, invite.personId ? "signed in on another device" : "joined");
	return { secret, me: sessionMe(store, secret)! };
}

export function changeRole(store: Store, id: string, role: unknown) {
	const person = activePerson(store, id);
	const next = store.put("person", { ...person, role: guestRole(role, person.taskId) });
	for (const invite of store.list("invite")) if (invite.personId === id && openInvite(invite)) revokeInvite(store, invite.id);
	return next;
}

export function removePerson(store: Store, id: string) {
	const person = activePerson(store, id);
	store.put("person", { ...person, removedAt: Date.now() });
	for (const key of store.list("credential")) if (key.personId === id) store.remove("credential", key.id);
	for (const invite of store.list("invite")) if (invite.personId === id && openInvite(invite)) revokeInvite(store, invite.id);
	return person;
}
