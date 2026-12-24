import { mkdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { Harness, Report } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Factory, Runner, SandboxProviderName, Task } from "../contracts.ts";
import type { SandboxProvider, SandboxRef } from "../sandbox/types.ts";
import type { Store } from "../store.ts";

export interface EngineOptions {
	dataDir: string;
	store: Store;
	sandboxes: Record<SandboxProviderName, SandboxProvider>;
	/** The factory files as they are, or undefined while they have errors: no new work starts then. */
	factory: () => Factory | undefined;
	/** The last version without errors. Its checks keep guarding work under way while the files are broken. */
	lastGood: () => Factory | undefined;
	models: () => Models;
	/** Value of a secret by name. */
	secret: (name: string) => string | undefined;
	/** Replaces secret values in text that is kept or shown. */
	redact: (text: string) => string;
	onReport?: (report: Report) => void;
	log?: (line: string) => void;
}

/** What the durable tasks need from the process that hosts them. Looked up at each phase, never stored. */
export type Host = ReturnType<typeof createHost>;

export function createHost(options: EngineOptions, harness: () => Harness) {
	const { store, sandboxes } = options;
	const patches = join(options.dataDir, "patches");
	mkdirSync(patches, { recursive: true });

	const variables = (names: string[]) =>
		Object.fromEntries(names.flatMap((name) => (options.secret(name) === undefined ? [] : [[name, options.secret(name)!]])));

	/** The files as they were when the task started. */
	const factoryOf = (task: Task): Factory => {
		const factory = store.get("factory", task.factoryRevision);
		if (!factory) throw new Error(`Factory revision ${task.factoryRevision} is not stored`);
		return factory;
	};

	const release = async (ref: SandboxRef) => {
		const record = { id: `${ref.provider}:${ref.id}`, ref, done: false };
		store.put("release", record);
		await sandboxes[ref.provider].destroy(ref);
		store.put("release", { ...record, done: true });
	};

	return {
		store,
		harness,
		/** The files as they are now, for checks and scorers: a person's change to those applies to work under way too. */
		current: options.lastGood,
		factoryOf,
		load(taskId: string): { task: Task; factory: Factory } {
			const task = store.get("task", taskId);
			if (!task) throw new Error(`Task ${taskId} has no record`);
			return { task, factory: factoryOf(task) };
		},
		paused: (): boolean => store.get("flag", "paused")?.on ?? false,
		async createSandbox(key: string, runner: Runner): Promise<SandboxRef> {
			const provider = sandboxes[runner.provider];
			const missing = provider.unavailable();
			if (missing) throw new Error(`The sandbox "${runner.provider}" is not available: ${missing}`);
			return provider.create(key, runner);
		},
		sandboxEnv: async (ref: SandboxRef, secrets: string[]): Promise<ExecutionEnv> => sandboxes[ref.provider].env(ref, variables(secrets)),
		release,
		// A local workspace is a folder the person may want to look at; a cloud machine costs money until it is gone.
		releaseSandbox: async (ref: SandboxRef): Promise<void> => (ref.provider === "local" ? undefined : release(ref)),
		/** `line` is a line of work: a task id, or "<taskId>.<branch>". */
		savePatch: (line: string, patch: string) => writeFile(join(patches, `${line}.patch`), options.redact(patch)),
		readPatch: (line: string) => readFile(join(patches, `${line}.patch`), "utf8").catch(() => ""),
		hasSecret: (name: string) => options.secret(name) !== undefined,
	};
}

/** Checks and scorers come from the files as they are now; the task's own factory stands in if there are none. */
export const rulesOf = (host: Host, factory: Factory): Factory => host.current() ?? factory;
