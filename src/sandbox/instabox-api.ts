/** The InstaBox REST API over plain `fetch`: authenticated requests with retries, errors and event streams. */
import { setTimeout as delay } from "node:timers/promises";

export interface InstaboxOptions {
	apiKey?: string;
	baseUrl?: string;
	fetch?: typeof fetch;
	/** How polls and retries wait; tests pass one that returns at once. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

const DEFAULT_URL = "https://api.instabox.sh";
const REQUEST_MS = 40_000;
const ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 60_000;
export const MISSING_KEY = "Set INSTABOX_API_KEY";

export interface Machine {
	id: string;
	state: string;
	operationId: string | null;
}

export interface Operation {
	id: string;
	machineId: string;
	state: "queued" | "running" | "succeeded" | "failed";
	error: { code: string; message: string } | null;
}

export class InstaboxError extends Error {
	status: number;
	code: string;
	retryable: boolean;
	retryAfterMs: number | undefined;
	operationId: string | undefined;

	constructor(
		message: string,
		details: { status: number; code: string; retryable: boolean; retryAfterMs?: number; operationId?: string },
	) {
		super(message);
		this.name = "InstaboxError";
		this.status = details.status;
		this.code = details.code;
		this.retryable = details.retryable;
		this.retryAfterMs = details.retryAfterMs;
		this.operationId = details.operationId;
	}
}

export interface Request {
	query?: Record<string, string>;
	body?: unknown;
	bytes?: Uint8Array;
	headers?: Record<string, string>;
	signal?: AbortSignal;
	timeoutMs?: number;
	/** Which failures may be sent again; by default those the API calls retryable, and network failures. */
	retry?: (error: InstaboxError) => boolean;
}

const retryable = (error: InstaboxError) => error.retryable;

/** `apiKey` is resolved by the caller, which needs it too; empty means none. */
export function instaboxApi(options: InstaboxOptions & { apiKey: string }) {
	const { apiKey } = options;
	const baseUrl = (options.baseUrl ?? (process.env.INSTABOX_API_URL || DEFAULT_URL)).replace(/\/+$/, "");
	const doFetch = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }));
	const redact = (text: string) => (apiKey ? text.replaceAll(apiKey, "[api key]") : text);

	async function errorOf(response: Response, what: string): Promise<InstaboxError> {
		const body = (await response.json().catch(() => undefined)) as { error?: Record<string, unknown> } | undefined;
		const error = body?.error ?? {};
		const code = typeof error.code === "string" ? error.code : `http_${response.status}`;
		const seconds = Number(response.headers.get("retry-after") ?? error.retryAfterSeconds ?? Number.NaN);
		return new InstaboxError(redact(`InstaBox ${what}: ${code}: ${error.message ?? response.statusText}`), {
			status: response.status,
			code,
			retryable:
				typeof error.retryable === "boolean" ? error.retryable : [429, 502, 503, 504].includes(response.status),
			...(Number.isFinite(seconds) ? { retryAfterMs: Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) } : {}),
			...(typeof error.operationId === "string" ? { operationId: error.operationId } : {}),
		});
	}

	/** One request, sent again while `retry` allows. Returns a successful response. */
	async function request(method: string, path: string, req: Request = {}): Promise<Response> {
		if (!apiKey) throw new Error(MISSING_KEY);
		const what = `${method} ${path}`;
		const query = req.query ? `?${new URLSearchParams(req.query)}` : "";
		const json = req.body === undefined ? undefined : JSON.stringify(req.body);
		const body = req.bytes ? new Uint8Array(req.bytes) : json;
		const retry = req.retry ?? retryable;
		for (let tried = 1; ; tried++) {
			const timeout = AbortSignal.timeout(req.timeoutMs ?? REQUEST_MS);
			let failure: InstaboxError;
			try {
				const response = await doFetch(`${baseUrl}${path}${query}`, {
					method,
					headers: {
						Authorization: `Bearer ${apiKey}`,
						...(json === undefined ? {} : { "Content-Type": "application/json" }),
						...(req.bytes ? { "Content-Type": "application/octet-stream" } : {}),
						...req.headers,
					},
					...(body === undefined ? {} : { body }),
					signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
				});
				if (response.ok) return response;
				failure = await errorOf(response, what);
			} catch (error) {
				if (req.signal?.aborted) throw error;
				const reason = error instanceof Error ? error.message : String(error);
				// Not kept as `cause`: fetch's errors can quote request headers.
				failure = new InstaboxError(redact(`InstaBox ${what}: ${reason}`), {
					status: 0,
					code: timeout.aborted ? "request_timeout" : "network",
					retryable: true,
				});
			}
			if (tried >= ATTEMPTS || !retry(failure)) throw failure;
			await sleep(failure.retryAfterMs ?? 500 * 2 ** tried, req.signal);
		}
	}

	async function call<T>(method: string, path: string, req?: Request): Promise<T> {
		const response = await request(method, path, req);
		return (await response.json()) as T;
	}

	return { request, call, redact, sleep };
}

/** The events of a `text/event-stream` response with their JSON data; comments such as `: ping` are skipped. */
export async function* serverSentEvents(response: Response): AsyncGenerator<{ event: string; data: unknown }> {
	if (!response.body) return;
	const decoder = new TextDecoder();
	let buffer = "";
	let event = "message";
	let data: string[] = [];
	for await (const chunk of response.body) {
		buffer += decoder.decode(chunk, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() as string;
		for (const raw of lines) {
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
			else if (line === "") {
				if (data.length > 0) yield { event, data: JSON.parse(data.join("\n")) };
				event = "message";
				data = [];
			}
		}
	}
}
