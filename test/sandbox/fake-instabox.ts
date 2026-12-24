/** An in-process InstaBox API: the routes, statuses and error bodies of its OpenAPI spec that the provider uses. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const API_KEY = "ibk_fake0123456789fake0123456789fake0123456789fake01234";

export interface Recorded {
	method: string;
	path: string;
	query: URLSearchParams;
	headers: IncomingMessage["headers"];
	body: Buffer;
}

interface Machine {
	id: string;
	name: string;
	state: string;
	metadata: Record<string, string>;
	operationId: string | null;
}

interface Operation {
	id: string;
	machineId: string;
	state: string;
	error: { code: string; message: string } | null;
	polls: number;
	apply(): void;
}

export interface ExecScript {
	/** Raw server-sent events text, written in pieces of `chunk` bytes. */
	sse?: string;
	chunk?: number;
	/** Close the connection after writing, without ending the response. */
	cut?: boolean;
	/** Never answer beyond the headers. */
	hang?: boolean;
}

export const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
export const exit = (exitCode: number, timedOut = false) =>
	event("exit", { stdout: "", stderr: "", exitCode, timedOut, truncated: false });

export async function fakeInstabox() {
	const state = {
		machines: new Map<string, Machine>(),
		operations: new Map<string, Operation>(),
		files: new Map<string, Buffer>(),
		requests: [] as Recorded[],
		/** Responses sent instead of handling the next matching request, in order. */
		faults: [] as { match: RegExp; status: number; error: object; headers?: Record<string, string> }[],
		/** The error of each of the next create operations. */
		createFailures: [] as string[],
		/** Machines the list leaves out, as if it lagged behind the create. */
		hideFromList: false,
		onExec: (_body: { cmd: string }): ExecScript => ({ sse: exit(0) }),
		closed: 0,
	};
	const replays = new Map<string, { fingerprint: string; status: number; body: unknown }>();
	let serial = 0;

	const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
		res.writeHead(status, { "Content-Type": "application/json", ...headers });
		res.end(JSON.stringify(body));
	};
	const fail = (res: ServerResponse, status: number, code: string, retryable = false, message = code) =>
		send(res, status, { error: { code, message, retryable } });

	function operation(machine: Machine, apply: () => void): Operation {
		const made: Operation = {
			id: `op_${++serial}`,
			machineId: machine.id,
			state: "queued",
			error: null,
			polls: 0,
			apply,
		};
		state.operations.set(made.id, made);
		machine.operationId = made.id;
		return made;
	}
	const view = ({ apply: _apply, polls: _polls, ...rest }: Operation) => rest;

	function handle(req: Recorded, res: ServerResponse): void {
		const { method, path, query } = req;
		if (req.headers.authorization !== `Bearer ${API_KEY}`) return fail(res, 401, "invalid_key");
		const fault = state.faults.findIndex(({ match }) => match.test(`${method} ${path}`));
		if (fault !== -1) {
			const [{ status, error, headers }] = state.faults.splice(fault, 1) as [(typeof state.faults)[number]];
			return send(res, status, { error }, headers);
		}

		/** Mutations need an Idempotency-Key; the same key replays the first answer. */
		const once = (act: () => [number, unknown]) => {
			const key = req.headers["idempotency-key"] as string | undefined;
			if (!key) return fail(res, 400, "bad_request");
			const fingerprint = `${method} ${path} ${req.body}`;
			const earlier = replays.get(key);
			if (earlier && earlier.fingerprint !== fingerprint) return fail(res, 409, "idempotency_conflict");
			if (earlier) return send(res, earlier.status, earlier.body);
			const [status, body] = act();
			replays.set(key, { fingerprint, status, body });
			return send(res, status, body);
		};

		if (method === "GET" && path === "/v1/machines") {
			const [label, value] = (query.get("metadata") as string).split(":") as [string, string];
			const machines = [...state.machines.values()].filter((machine) => machine.metadata[label] === value);
			return send(res, 200, { machines: state.hideFromList ? [] : machines, nextCursor: null });
		}
		if (method === "POST" && path === "/v1/machines") {
			const body = JSON.parse(req.body.toString()) as { name: string; metadata: Record<string, string> };
			return once(() => {
				const machine: Machine = {
					id: `m_${++serial}`,
					name: body.name,
					metadata: body.metadata,
					state: "creating",
					operationId: null,
				};
				state.machines.set(machine.id, machine);
				const failure = state.createFailures.shift();
				const made = operation(machine, () => {
					machine.state = failure ? "error" : "running";
					if (failure) made.error = { code: failure, message: `create failed: ${failure}` };
				});
				return [202, view(made)];
			});
		}
		const op = /^\/v1\/operations\/([^/]+)$/.exec(path);
		if (method === "GET" && op) {
			const found = state.operations.get(op[1] as string);
			if (!found) return fail(res, 404, "not_found");
			// Asynchronous: the first poll still finds it running.
			if (found.state === "queued") found.state = "running";
			else if (found.state === "running") {
				found.apply();
				found.state = found.error ? "failed" : "succeeded";
				const machine = state.machines.get(found.machineId);
				if (machine) machine.operationId = null;
			}
			return send(res, 200, view(found));
		}

		const route = /^\/v1\/machines\/([^/]+)(\/.*)?$/.exec(path);
		const machine = route && state.machines.get(route[1] as string);
		if (!route || !machine) return fail(res, 404, "not_found");
		const sub = route[2] ?? "";
		if (method === "GET" && sub === "") return send(res, 200, machine);
		if (method === "DELETE" && sub === "") {
			if (req.headers["x-confirm-delete"] !== machine.id) return fail(res, 409, "delete_confirmation_required");
			return once(() => [202, view(operation(machine, () => state.machines.delete(machine.id)))]);
		}
		if (method === "POST" && (sub === "/resume" || sub === "/start")) {
			return once(() => [202, view(operation(machine, () => (machine.state = "running")))]);
		}
		if (machine.state !== "running") return fail(res, 409, "machine_not_running");
		if (method === "POST" && sub === "/exec") {
			if (req.headers.accept !== "text/event-stream") return fail(res, 400, "bad_request");
			const script = state.onExec(JSON.parse(req.body.toString()));
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.flushHeaders();
			res.on("close", () => state.closed++);
			if (script.hang) return;
			const bytes = Buffer.from(script.sse ?? "");
			const size = script.chunk ?? (bytes.length || 1);
			const write = (from: number) => {
				if (from >= bytes.length) return script.cut ? res.destroy() : res.end();
				res.write(bytes.subarray(from, from + size), () => setImmediate(write, from + size));
			};
			return void write(0);
		}
		const file = query.get("path") as string;
		if (method === "GET" && sub === "/files/content") {
			const bytes = state.files.get(file);
			if (!bytes) return fail(res, 404, "not_found");
			res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length });
			return void res.end(bytes);
		}
		if (method === "PUT" && sub === "/files") {
			if (query.get("parents") !== "true") return fail(res, 404, "missing_parent");
			state.files.set(file, req.body);
			return send(res, 201, { path: file, size: req.body.length, created: true });
		}
		return fail(res, 404, "not_found");
	}

	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const url = new URL(req.url as string, "http://fake");
			const recorded = {
				method: req.method as string,
				path: url.pathname,
				query: url.searchParams,
				headers: req.headers,
				body: Buffer.concat(chunks),
			};
			state.requests.push(recorded);
			handle(recorded, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		state,
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		/** The recorded requests whose `METHOD /path` matches. */
		calls: (match: RegExp) => state.requests.filter((r) => match.test(`${r.method} ${r.path}`)),
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}
