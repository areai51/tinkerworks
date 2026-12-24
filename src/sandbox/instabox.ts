/** InstaBox (https://instabox.sh) machines as sandboxes, over its REST API with plain `fetch`. */
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FileError, type FileErrorCode, getOrThrow } from "@earendil-works/pi-durable/env";
import type { Runner } from "../contracts.ts";
import { quote, type RemoteExecRequest, RemoteShellEnv, type RemoteTransport } from "./remote-env.ts";
import type { SandboxProvider } from "./types.ts";

export interface InstaboxOptions {
	apiKey?: string;
	baseUrl?: string;
	fetch?: typeof fetch;
	/** How polls and retries wait; tests pass one that returns at once. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
}

const DEFAULT_URL = "https://api.instabox.sh";
const HOME = "/data/home";
/** Under /data, which survives stop and start. */
const WORKSPACE = `${HOME}/workspace`;
const KEY_LABEL = "tinkerworks.key";
const MAX_EXEC_SECONDS = 600;
const REQUEST_MS = 40_000;
const TRANSFER_MS = 600_000;
const OPERATION_MS = 600_000;
const ATTEMPTS = 4;
const MAX_RETRY_WAIT_MS = 60_000;

interface Machine {
	id: string;
	state: string;
	operationId: string | null;
}

interface Operation {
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

interface Request {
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

const FILE_CODES: Record<string, FileErrorCode> = {
	not_found: "not_found",
	missing_parent: "not_found",
	permission_denied: "permission_denied",
	not_a_file: "is_directory",
};

export function instaboxSandboxes(options: InstaboxOptions = {}): SandboxProvider {
	const apiKey = (options.apiKey ?? process.env.INSTABOX_API_KEY ?? "").trim();
	const baseUrl = (options.baseUrl ?? (process.env.INSTABOX_API_URL || DEFAULT_URL)).replace(/\/+$/, "");
	const doFetch = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }));
	const missing = "Set INSTABOX_API_KEY";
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
		if (!apiKey) throw new Error(missing);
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

	const machinePath = (id: string) => `/v1/machines/${encodeURIComponent(id)}`;
	const getMachine = (id: string, signal?: AbortSignal) =>
		call<Machine>("GET", machinePath(id), signal ? { signal } : {});

	async function settle(operationId: string, signal?: AbortSignal): Promise<Operation> {
		const deadline = Date.now() + OPERATION_MS;
		while (true) {
			const operation = await call<Operation>("GET", `/v1/operations/${encodeURIComponent(operationId)}`, {
				query: { wait: "25s" },
				...(signal ? { signal } : {}),
			});
			if (operation.state === "succeeded" || operation.state === "failed") return operation;
			if (Date.now() > deadline) throw new Error(`InstaBox operation ${operationId} did not finish in time`);
			await sleep(1000, signal);
		}
	}

	function failureOf(operation: Operation): Error {
		const reason = operation.error ? `${operation.error.code}: ${operation.error.message}` : "no reason given";
		return new Error(redact(`InstaBox operation ${operation.id} failed: ${reason}`));
	}

	function succeeded(operation: Operation): void {
		if (operation.state === "failed") throw failureOf(operation);
	}

	/** Resume a paused machine or start a stopped one, waiting out any operation already under way. */
	async function wake(id: string, signal?: AbortSignal): Promise<void> {
		for (let round = 0; round < 5; round++) {
			const machine = await getMachine(id, signal);
			if (machine.state === "running") return;
			if (["deleting", "deleted", "error"].includes(machine.state)) {
				throw new Error(`InstaBox machine ${id} is ${machine.state}`);
			}
			if (machine.operationId) {
				await settle(machine.operationId, signal);
				continue;
			}
			const action = machine.state === "suspended" ? "resume" : machine.state === "stopped" ? "start" : undefined;
			if (!action) {
				await sleep(1000, signal);
				continue;
			}
			try {
				const operation = await call<Operation>("POST", `${machinePath(id)}/${action}`, {
					headers: { "Idempotency-Key": randomUUID() },
					...(signal ? { signal } : {}),
				});
				succeeded(await settle(operation.id, signal));
			} catch (error) {
				// Someone else started a change first; the next round looks again.
				if (!(error instanceof InstaboxError && error.code === "operation_conflict")) throw error;
				await sleep(1000, signal);
			}
		}
		throw new Error(`InstaBox machine ${id} did not become ready`);
	}

	/** `send`, and once more after waking the machine if it was not running (nothing ran then). */
	async function awake<T>(id: string, signal: AbortSignal | undefined, send: () => Promise<T>): Promise<T> {
		try {
			return await send();
		} catch (error) {
			if (!(error instanceof InstaboxError && error.code === "machine_not_running")) throw error;
			await wake(id, signal);
			return send();
		}
	}

	async function exec(id: string, req: RemoteExecRequest): Promise<{ exitCode: number; timedOut: boolean }> {
		const timeoutSeconds = Math.max(1, Math.min(Math.ceil(req.timeoutSeconds), MAX_EXEC_SECONDS));
		// Closing the stream kills the command, so this also ends a stream that has gone silent.
		const deadline = AbortSignal.timeout((timeoutSeconds + 30) * 1000);
		// The key stays with the server, whatever a caller hands on.
		const envs = Object.fromEntries(Object.entries(req.env ?? {}).filter(([, value]) => !value.includes(apiKey)));
		let response: Response;
		try {
			response = await awake(id, req.signal, () =>
				request("POST", `${machinePath(id)}/exec`, {
					body: { cmd: req.command, cwd: req.cwd, envs, timeoutSeconds },
					headers: { Accept: "text/event-stream" },
					signal: AbortSignal.any([req.signal, deadline]),
					timeoutMs: (timeoutSeconds + 30) * 1000,
					// Only refusals made before the command starts. A 503 or a lost connection may follow a start.
					retry: (error) => error.retryable && (error.status === 429 || error.status === 409),
				}),
			);
			for await (const { event, data } of serverSentEvents(response)) {
				if (event === "stdout" || event === "stderr") req.onOutput?.((data as { data: string }).data, event);
				else if (event === "exit") return data as { exitCode: number; timedOut: boolean };
				else if (event === "error") {
					const { error } = data as { error: { code: string; message: string } };
					throw new Error(redact(`InstaBox exec: ${error.code}: ${error.message}`));
				}
			}
		} catch (error) {
			if (deadline.aborted && !req.signal.aborted) return { exitCode: 124, timedOut: true };
			throw error;
		}
		throw new Error("InstaBox exec: the connection ended before the command's result; it may have run");
	}

	async function transfer<T>(id: string, path: string, send: () => Promise<T>): Promise<T> {
		try {
			return await awake(id, undefined, send);
		} catch (error) {
			if (!(error instanceof InstaboxError)) throw error;
			throw new FileError(FILE_CODES[error.code] ?? "unknown", error.message, path);
		}
	}

	function transport(id: string): RemoteTransport {
		return {
			id: `instabox:${id}`,
			exec: (req) => exec(id, req),
			readFile: (path) =>
				transfer(id, path, async () => {
					const response = await request("GET", `${machinePath(id)}/files/content`, {
						query: { path },
						timeoutMs: TRANSFER_MS,
					});
					return new Uint8Array(await response.arrayBuffer());
				}),
			writeFile: (path, bytes) =>
				transfer(id, path, async () => {
					const response = await request("PUT", `${machinePath(id)}/files`, {
						query: { path, parents: "true" },
						bytes,
						timeoutMs: TRANSFER_MS,
					});
					await response.body?.cancel();
				}),
		};
	}

	const environment = (id: string, cwd: string, variables: Record<string, string>) =>
		new RemoteShellEnv(transport(id), { cwd, variables, home: HOME, maxTimeoutSeconds: MAX_EXEC_SECONDS });

	/** DELETE is idempotent here: a machine that is already gone is a success. */
	async function destroyMachine(id: string): Promise<void> {
		const key = randomUUID();
		for (let round = 0; ; round++) {
			try {
				const operation = await call<Operation>("DELETE", machinePath(id), {
					headers: { "Idempotency-Key": key, "X-Confirm-Delete": id },
				});
				succeeded(await settle(operation.id));
				return;
			} catch (error) {
				if (!(error instanceof InstaboxError)) throw error;
				if (error.status === 404) return;
				if (error.code !== "operation_conflict" || round >= 4) throw error;
				if (error.operationId) await settle(error.operationId);
				else await sleep(error.retryAfterMs ?? 2000);
			}
		}
	}

	/** The machine of this key: the one that exists, or a new one. */
	async function machineFor(hash: string, body: Record<string, unknown>): Promise<string> {
		const list = await call<{ machines: Machine[] }>("GET", "/v1/machines", {
			query: { metadata: `${KEY_LABEL}:${hash}` },
		});
		const found = list.machines.find((machine) => !["deleting", "deleted", "error"].includes(machine.state));
		if (found) {
			if (found.operationId) await settle(found.operationId);
			await wake(found.id);
			return found.id;
		}
		for (const broken of list.machines.filter((machine) => machine.state === "error")) {
			await destroyMachine(broken.id);
		}

		// The key is deterministic, so a repeated request cannot make a second machine. A key whose create failed, or
		// whose machine has since been deleted, only replays that: the next one is then used.
		let failure: unknown;
		for (let generation = 1; generation <= 3; generation++) {
			try {
				const operation = await call<Operation>("POST", "/v1/machines", {
					body,
					headers: { "Idempotency-Key": `tinkerworks-create-${hash}-${generation}` },
				});
				const done = await settle(operation.id);
				if (done.state === "failed") {
					await destroyMachine(done.machineId);
					failure = failureOf(done);
					continue;
				}
				await wake(done.machineId);
				return done.machineId;
			} catch (error) {
				const spent =
					error instanceof InstaboxError && (error.status === 404 || error.code === "idempotency_conflict");
				if (!spent) throw error;
				failure = error;
			}
		}
		throw failure;
	}

	function templateOf(runner: Runner): string | undefined {
		if (runner.image === undefined) return undefined;
		const template = /^instabox:(.+)$/.exec(runner.image)?.[1];
		if (template) return template;
		throw new Error(
			`Runner "${runner.name}": InstaBox cannot boot the image "${runner.image}". Use "instabox:<templateId>", such as "instabox:agent-browser", or leave image out.`,
		);
	}

	return {
		unavailable: () => (apiKey ? undefined : missing),

		async create(key, runner) {
			if (!apiKey) throw new Error(missing);
			const templateId = templateOf(runner);
			const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
			const id = await machineFor(hash, {
				name: `tw-${hash}`,
				metadata: { [KEY_LABEL]: hash },
				...(templateId === undefined ? {} : { templateId }),
				...(runner.vcpus === undefined ? {} : { vcpus: runner.vcpus }),
				...(runner.memoryGb === undefined ? {} : { memMiB: Math.round(runner.memoryGb * 1024) }),
			});
			const made = await environment(id, "/", {}).exec(`mkdir -p ${quote(WORKSPACE)}`, undefined, BACKGROUND_CONTEXT);
			const { exitCode } = getOrThrow(made);
			if (exitCode !== 0) throw new Error(`InstaBox machine ${id}: could not create ${WORKSPACE} (exit ${exitCode})`);
			return { provider: "instabox", id, cwd: WORKSPACE };
		},

		env(ref, variables) {
			if (!apiKey) throw new Error(missing);
			return environment(ref.id, ref.cwd, variables);
		},

		async destroy(ref) {
			await destroyMachine(ref.id);
		},
	};
}

/** The events of a `text/event-stream` response with their JSON data; comments such as `: ping` are skipped. */
async function* serverSentEvents(response: Response): AsyncGenerator<{ event: string; data: unknown }> {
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
