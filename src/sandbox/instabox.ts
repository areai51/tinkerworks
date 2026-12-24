/** InstaBox (https://instabox.sh) machines as sandboxes, over its REST API with plain `fetch`. */
import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FileError, type FileErrorCode, getOrThrow } from "@earendil-works/pi-durable/env";
import type { Runner } from "../contracts.ts";
import {
	instaboxApi,
	InstaboxError,
	type InstaboxOptions,
	type Machine,
	MISSING_KEY,
	type Operation,
	serverSentEvents,
} from "./instabox-api.ts";
import { type RemoteExecRequest, RemoteShellEnv, type RemoteTransport } from "./remote-env.ts";
import { quote } from "./shell-scripts.ts";
import type { SandboxProvider } from "./types.ts";

const HOME = "/data/home";
/** Under /data, which survives stop and start. */
const WORKSPACE = `${HOME}/workspace`;
const KEY_LABEL = "tinkerworks.key";
const MAX_EXEC_SECONDS = 600;
const TRANSFER_MS = 600_000;
const OPERATION_MS = 600_000;

const FILE_CODES: Record<string, FileErrorCode> = {
	not_found: "not_found",
	missing_parent: "not_found",
	permission_denied: "permission_denied",
	not_a_file: "is_directory",
};

export function instaboxSandboxes(options: InstaboxOptions = {}): SandboxProvider {
	const apiKey = (options.apiKey ?? process.env.INSTABOX_API_KEY ?? "").trim();
	const { request, call, redact, sleep } = instaboxApi({ ...options, apiKey });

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
		unavailable: () => (apiKey ? undefined : MISSING_KEY),

		async create(key, runner) {
			if (!apiKey) throw new Error(MISSING_KEY);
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
			if (!apiKey) throw new Error(MISSING_KEY);
			return environment(ref.id, ref.cwd, variables);
		},

		async destroy(ref) {
			await destroyMachine(ref.id);
		},
	};
}
