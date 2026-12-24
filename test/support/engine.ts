/** A factory and an engine on a fake model, in a data folder of their own, for the engine tests. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Factory, StageSpec } from "../../src/contracts.ts";
import { type Engine, openEngine } from "../../src/engine/engine.ts";
import { buildModels } from "../../src/engine/models.ts";
import { localSandboxes } from "../../src/sandbox/local.ts";
import type { SandboxProvider } from "../../src/sandbox/types.ts";
import { type Change, Store } from "../../src/store.ts";
import { type FakeReply, type FakeRequest, startFakeModel } from "./fake-model.ts";

/** `workers` maps each name to its role; the one called `foreman` runs the blueprint. */
export function testFactory(
	url: string,
	shape: { start: string; stages: StageSpec[]; workers: Record<string, string>; maxStageVisits: number },
	more: Partial<Factory> = {},
): Factory {
	const worker = ([name, role]: [string, string]) => [name, { name, role, model: "fake/model", runner: "here", secrets: [], prompt: `You are ${name}.`, skills: {} }];
	return {
		root: "/nowhere",
		revision: "r1",
		name: "Test",
		repositories: [],
		blueprint: { worker: "foreman", start: [{ stage: shape.start }], stages: Object.fromEntries(shape.stages.map((stage) => [stage.name, stage])) },
		workers: Object.fromEntries(Object.entries(shape.workers).map(worker)),
		runners: { here: { name: "here", provider: "local", setupCommands: [] } },
		scorers: {},
		automations: {},
		validators: {},
		settings: {
			providers: [{ id: "fake", baseUrl: url, api: "openai-completions", models: [{ id: "model", contextWindow: 100_000, maxTokens: 4_000 }] }],
			maxActiveTasks: 2,
			maxFixAttempts: 2,
			maxStageVisits: shape.maxStageVisits,
			improveModel: "fake/model",
		},
		...more,
	};
}

export async function startEngine(
	t: TestContext,
	reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>,
	build: (url: string) => Factory,
	options: {
		dirPrefix: string;
		/** How long `until` waits at most. */
		timeoutMs: number;
		/** Give up sooner, once every task has ended. */
		stopWhenIdle?: boolean;
		cloud?: SandboxProvider;
		secrets?: Record<string, string>;
		redact?: (text: string) => string;
	},
) {
	const model = await startFakeModel(reply);
	const dataDir = await mkdtemp(join(tmpdir(), options.dirPrefix));
	const world = { broken: false, factory: build(model.url), engine: undefined as unknown as Engine, store: undefined as unknown as Store };
	const local = localSandboxes(dataDir);
	/** `watch` sees every change from the first on, also those made while the engine opens. */
	const open = async (watch?: (change: Change) => void) => {
		world.store = new Store(join(dataDir, "factory.sqlite"));
		if (watch) world.store.onChange(watch);
		world.engine = await openEngine({
			dataDir,
			store: world.store,
			sandboxes: { local, instabox: options.cloud ?? local, boat: local, cloudflare: local },
			factory: () => (world.broken ? undefined : world.factory),
			lastGood: () => world.factory,
			redact: options.redact ?? ((text) => text),
			models: () => buildModels(world.factory.settings.providers),
			secret: (name) => options.secrets?.[name],
		});
	};
	const close = async () => {
		await world.engine.close();
		world.store.close();
	};
	await open();
	t.after(async () => {
		await close();
		await model.close();
		await rm(dataDir, { recursive: true, force: true });
	});
	/** With `stopWhenIdle`, ended tasks mean nothing more can happen, apart from scoring. */
	const until = async <T>(what: string, probe: () => T | undefined | false): Promise<T> => {
		let idle = 0;
		for (const start = Date.now(); Date.now() - start < options.timeoutMs && idle < 100; ) {
			const value = probe();
			if (value) return value;
			if (options.stopWhenIdle) idle = world.store.list("task").every((task) => task.finishedAt !== undefined) ? idle + 1 : 0;
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		assert.fail(`Timed out waiting for ${what}: ${JSON.stringify({ tasks: world.store.list("task"), runs: world.store.list("stageRun"), gates: world.store.list("gate") }, null, 1)}`);
	};
	const ended = (id: string) => until(`task ${id} to end`, () => { const task = world.store.get("task", id)!; return task.finishedAt !== undefined && task; });
	return { world, model, dataDir, until, ended, open, close };
}

/**
 * A cloud provider made of local folders, so a machine can be released or kept and its commands made to fail.
 * `before` runs ahead of every command; `reach` whenever the machine is connected to; `destroy` as it is removed.
 * Each may throw.
 */
export async function fakeCloud(
	t: TestContext,
	hooks: { before?: (command: string, cwd: string) => void | Promise<void>; reach?: (cwd: string) => void; destroy?: (cwd: string) => void | Promise<void> } = {},
) {
	const folder = await mkdtemp(join(tmpdir(), "tw-cloud-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const local = localSandboxes(folder);
	const released: string[] = [];
	const provider: SandboxProvider = {
		...local,
		create: async (key, runner) => ({ ...(await local.create(key, runner)), provider: "instabox" }),
		// The folder stays, so a test can look at what the machine held.
		destroy: async (ref) => {
			released.push(ref.id);
			await hooks.destroy?.(ref.cwd);
		},
		env: (ref, variables) => {
			hooks.reach?.(ref.cwd);
			const env = local.env(ref, variables) as ExecutionEnv;
			const exec = env.exec.bind(env);
			env.exec = async (command, options, context) => {
				await hooks.before?.(typeof command === "string" ? command : command.join(" "), ref.cwd);
				return exec(command, options, context);
			};
			return env;
		},
	};
	return { provider, released, workspace: (id: string, path = "") => join(folder, "workspaces", id, path) };
}
