/** A `RemoteTransport` that runs commands with a local bash, standing in for a machine. */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FileError, type FileErrorCode, StreamDecoder } from "@earendil-works/pi-durable/env";
import { RemoteShellEnv, type RemoteShellEnvOptions, type RemoteTransport } from "../../src/sandbox/remote-env.ts";

const CODES: Record<string, FileErrorCode> = {
	ENOENT: "not_found",
	EACCES: "permission_denied",
	EISDIR: "is_directory",
	ENOTDIR: "not_directory",
};

function fileError(error: unknown, path: string): FileError {
	const { code, message } = error as NodeJS.ErrnoException;
	return new FileError(CODES[code ?? ""] ?? "unknown", message, path);
}

export const shellTransport: RemoteTransport = {
	id: "test-shell",
	exec: ({ command, cwd, env, timeoutSeconds, signal, onOutput }) =>
		new Promise((resolve, reject) => {
			signal.throwIfAborted();
			const child = spawn("bash", ["-c", command], {
				cwd,
				env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
			const kill = () => {
				try {
					process.kill(-(child.pid as number), "SIGKILL");
				} catch {}
			};
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				kill();
			}, timeoutSeconds * 1000);
			signal.addEventListener("abort", kill, { once: true });
			for (const stream of ["stdout", "stderr"] as const) {
				const decoder = new StreamDecoder();
				child[stream].on("data", (chunk: Buffer) => onOutput?.(decoder.decode(chunk), stream));
				child[stream].on("end", () => onOutput?.(decoder.decode(), stream));
			}
			child.on("error", reject);
			child.on("close", (code) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", kill);
				if (signal.aborted) reject(signal.reason);
				else resolve({ exitCode: code ?? 137, timedOut });
			});
		}),
	async readFile(path) {
		try {
			return new Uint8Array(await readFile(path));
		} catch (error) {
			throw fileError(error, path);
		}
	},
	async writeFile(path, bytes) {
		try {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, bytes);
		} catch (error) {
			throw fileError(error, path);
		}
	},
};

/** An environment in a fresh directory, removed afterwards. */
export async function withShellEnv(
	use: (env: RemoteShellEnv) => Promise<void>,
	options: Partial<RemoteShellEnvOptions> = {},
): Promise<void> {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "tw-env-")));
	try {
		await use(new RemoteShellEnv(shellTransport, { cwd, ...options }));
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
