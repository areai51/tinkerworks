import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { SandboxProvider } from "./types.ts";

/** What commands need to work at all. The server's own variables hold model API keys, so the rest stays behind. */
const PASSED = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TERM", "TZ"];

/** `NodeExecutionEnv` merges the server's environment into every command, and the bash tool asks it to. This one never does. */
class ScrubbedEnv extends NodeExecutionEnv {
	#variables: Record<string, string>;

	constructor(cwd: string, variables: Record<string, string>) {
		super({ cwd });
		const base = Object.fromEntries(PASSED.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
		this.#variables = { ...base, ...variables };
	}

	override exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		return super.exec(command, { ...options, inheritEnv: false, env: { ...this.#variables, ...options?.env } }, context);
	}
}

/** A folder on this machine. Convenient, and no isolation: commands run as the user who started the server. */
export function localSandboxes(dataDir: string): SandboxProvider {
	const root = resolve(dataDir, "workspaces");
	return {
		unavailable: () => undefined,
		async create(key) {
			const cwd = join(root, basename(key));
			await mkdir(cwd, { recursive: true });
			return { provider: "local", id: key, cwd };
		},
		env: (ref, variables) => new ScrubbedEnv(ref.cwd, variables),
		async destroy(ref) {
			if (dirname(resolve(ref.cwd)) !== root) throw new Error(`Refusing to delete ${ref.cwd}: not a workspace`);
			await rm(ref.cwd, { recursive: true, force: true });
		},
	};
}
