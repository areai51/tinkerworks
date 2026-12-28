import type { FactoryIssue } from "../../src/contracts.ts";
import { workingAs } from "./me.ts";

export class ApiError extends Error {
	status: number;
	issues: FactoryIssue[];
	constructor(status: number, message: string, issues: FactoryIssue[] = []) {
		super(message);
		this.status = status;
		this.issues = issues;
	}
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(handler: () => void) {
	onUnauthorized = handler;
}

/** The one way the UI talks to the server. Status 0 means the server could not be reached. */
export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
	let response: Response;
	// Tabs share one session cookie. The server refuses a request made for someone who is no longer signed in.
	const person = workingAs();
	try {
		response = await fetch(path, {
			method,
			headers: { ...(person && { "x-person": person }), ...(body !== undefined && { "content-type": "application/json" }) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	} catch {
		throw new ApiError(0, "Cannot reach the factory server. Check that it is running.");
	}
	const data = (await response.json().catch(() => undefined)) as
		| { error?: string; issues?: FactoryIssue[] }
		| undefined;
	if (!response.ok) {
		if (response.status === 401 && path !== "/api/session") onUnauthorized();
		throw new ApiError(response.status, data?.error ?? `Request failed (${response.status}).`, data?.issues);
	}
	if (data === undefined) throw new ApiError(response.status, "The server sent a reply that is not JSON.");
	return data as T;
}

export function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
