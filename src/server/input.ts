/** Reading request bodies. What is wrong with one is a 400 that says so. */
import type { Context } from "hono";
import { UserError } from "../errors.ts";

export async function body(c: Context): Promise<Record<string, unknown>> {
	const value: unknown = await c.req.json().catch(() => undefined);
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new UserError(400, "Send a JSON object");
	return value as Record<string, unknown>;
}

export function text(value: unknown, name: string): string {
	if (typeof value !== "string") throw new UserError(400, `"${name}" must be text`);
	return value;
}

/** Untrusted text as quoted lines, so no line of it can pass for a heading or another author's words. */
export function quoteLines(value: string): string {
	return value.replace(/\r\n?|\u2028|\u2029/g, "\n").replace(/^/gm, "> ");
}
