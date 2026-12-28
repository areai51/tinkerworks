/** Something the caller got wrong or cannot have. The message is for a person, the status for HTTP. */
export class UserError extends Error {
	status: 400 | 403 | 404 | 409;
	constructor(status: 400 | 403 | 404 | 409, message: string) {
		super(message);
		this.name = "UserError";
		this.status = status;
	}
}

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
