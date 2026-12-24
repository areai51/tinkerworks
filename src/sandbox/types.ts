import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Runner, SandboxProviderName } from "../contracts.ts";

/** Durable handle of one sandbox: plain JSON, enough to reach it again after a restart. */
export type SandboxRef = { provider: SandboxProviderName; id: string; cwd: string };

export interface SandboxProvider {
	/** Undefined when usable; otherwise what is missing, for the settings page. */
	unavailable(): string | undefined;
	/**
	 * Boots a sandbox with an empty working directory. `key` identifies the task: a second call with the same key returns
	 * the same sandbox, so a crash between creating it and recording it leaks nothing.
	 */
	create(key: string, runner: Runner): Promise<SandboxRef>;
	/** Files and commands of the sandbox. `variables` are visible to commands, and nothing else of the server's environment is. */
	env(ref: SandboxRef, variables: Record<string, string>): ExecutionEnv | Promise<ExecutionEnv>;
	/** Idempotent. */
	destroy(ref: SandboxRef): Promise<void>;
}
