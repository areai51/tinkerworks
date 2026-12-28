/** What the API answers with, put together from the records and the factory. */
import type { Models } from "@earendil-works/pi-ai";
import type { Factory, Me, Overview, SandboxProviderName, SettingsView, Task, TaskDetail, TaskStatus } from "../contracts.ts";
import { modelRef } from "../engine/models.ts";
import type { sandboxProviders } from "../sandbox/index.ts";
import type { Store } from "../store.ts";
import type { App } from "./app.ts";

export function overview(app: App, me: Me): Overview {
	const { store, engine } = app;
	const loaded = app.loaded();
	const factory = loaded.factory ?? app.good();
	const tasks = me.taskId === undefined ? store.list("task") : [store.get("task", me.taskId)].filter((task) => task !== undefined);
	const counts: Record<TaskStatus, number> = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, cancelled: 0 };
	for (const task of tasks) counts[task.status]++;
	return {
		name: factory?.name ?? "TinkerWorks",
		...(factory?.description && { description: factory.description }),
		healthy: loaded.factory !== undefined,
		issues: me.taskId === undefined && me.role !== "viewer" ? loaded.issues : [],
		paused: engine.paused(),
		counts,
		openGates: store.list("gate", me.taskId).filter((gate) => gate.status === "open"),
		tasks: tasks.reverse().slice(0, 50),
		openFindings: me.taskId !== undefined ? 0 : store.list("finding").filter((finding) => finding.status === "open").length,
	};
}

export async function taskDetail({ store, engine }: App, task: Task): Promise<TaskDetail> {
	const { id } = task;
	return {
		task,
		stageRuns: store.list("stageRun", id),
		checks: store.list("check", id),
		scores: store.list("score", id),
		gates: store.list("gate", id),
		stages: stagesOf(store, task),
		hasPatch: (await engine.readPatch(id)) !== "",
	};
}

/** Stages of the version a task runs on, which may be older than the files. */
function stagesOf(store: Store, task: Task): TaskDetail["stages"] {
	const factory = store.get("factory", task.factoryRevision);
	return factory ? Object.values(factory.blueprint.stages).filter((stage) => stage.prompt !== undefined || stage.parallel).map(({ name, displayName }) => ({ name, ...(displayName && { displayName }) })) : [];
}

export async function settingsView({ factoryRoot, factory, models, sandboxes }: {
	factoryRoot: string;
	/** Last version without errors. */
	factory: Factory | undefined;
	models: Models;
	sandboxes: ReturnType<typeof sandboxProviders>;
}): Promise<SettingsView> {
	const usedBy = new Map<string, string[]>();
	const use = (key: string, by: string) => usedBy.set(key, [...(usedBy.get(key) ?? []), by]);
	const workers = Object.values(factory?.workers ?? {});
	for (const worker of workers) use(modelRef(worker.model).provider, worker.name);
	for (const scorer of Object.values(factory?.scorers ?? {})) use(modelRef(scorer.model).provider, scorer.name);
	if (factory) use(modelRef(factory.settings.improveModel).provider, "improvement loop");
	const custom = new Set(factory?.settings.providers.map((provider) => provider.id));
	const providers = await Promise.all(
		models.getProviders().map(async (provider) => ({
			id: provider.id,
			name: provider.name,
			custom: custom.has(provider.id),
			configured: (await models.getAuth(provider.id).catch(() => undefined)) !== undefined,
			usedBy: usedBy.get(provider.id) ?? [],
		})),
	);
	const runners = Object.values(factory?.runners ?? {});
	const secrets = [...new Set(workers.flatMap((worker) => worker.secrets))].sort();
	return {
		factoryRoot,
		modelProviders: providers
			.filter((provider) => provider.custom || provider.configured || provider.usedBy.length > 0)
			.sort((a, b) => b.usedBy.length - a.usedBy.length || a.name.localeCompare(b.name)),
		sandboxes: (Object.keys(sandboxes) as SandboxProviderName[]).map((provider) => {
			const missing = sandboxes[provider].unavailable();
			const note = missing ?? (provider === "local" ? "No isolation: agents run commands on this machine as you." : undefined);
			return {
				provider,
				available: missing === undefined,
				...(note && { note }),
				usedBy: runners.filter((runner) => runner.provider === provider && workers.some((worker) => worker.runner === runner.name)).map((runner) => runner.name),
			};
		}),
		secrets: secrets.map((name) => ({ name, present: process.env[name] !== undefined })),
	};
}
