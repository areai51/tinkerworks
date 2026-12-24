import { watch } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { ChangeEvent, Factory, LoadResult, SandboxProviderName, SettingsView } from "../contracts.ts";
import { openEngine } from "../engine/engine.ts";
import { buildModels, modelRef } from "../engine/models.ts";
import { type FileChange, readFactoryFile, writeFactoryFiles } from "../factory/files.ts";
import { loadFactory } from "../factory/load.ts";
import { createImprover } from "../improve/improve.ts";
import { sandboxProviders } from "../sandbox/index.ts";
import { Store } from "../store.ts";
import { createAutomations } from "./automations.ts";

export type App = Awaited<ReturnType<typeof openApp>>;

/** One factory, running: its files, engine, automations and improvement loop. No HTTP. */
export async function openApp(options: { factoryRoot: string; dataDir: string; log?: (line: string) => void }) {
	const factoryRoot = resolve(options.factoryRoot);
	const dataDir = resolve(options.dataDir);
	const log = options.log ?? (() => undefined);
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	// It may have existed already. Transcripts and the access token are nobody else's business.
	await chmod(dataDir, 0o700);

	let loaded: LoadResult = await loadFactory(factoryRoot);
	/** Last version without errors: a broken edit never takes the running factory down. */
	let good: Factory | undefined = loaded.factory;
	let models: Models = buildModels(good?.settings.providers ?? []);

	/** A worker that holds a secret can print it. Short values are left alone: replacing them would garble ordinary text. */
	const redact = (text: string) => {
		const values = [...new Set([...secretsOf(good), ...taskSecrets])].flatMap((name) => {
			const value = process.env[name];
			// Text such as tool arguments quotes JSON, where quotes, backslashes and line breaks are escaped.
			return value && value.length >= 8 ? [value, JSON.stringify(value).slice(1, -1)] : [];
		});
		// Longest first: a secret that contains another must go as a whole.
		for (const value of values.sort((a, b) => b.length - a.length)) text = text.replaceAll(value, "[secret]");
		return text;
	};
	const secretsOf = (factory: Factory | undefined) => Object.values(factory?.workers ?? {}).flatMap((worker) => worker.secrets);
	/** Named by any version a task started on: it may still run, and its transcripts can be read after it ended. */
	const taskSecrets = new Set<string>();

	const listeners = new Set<(event: ChangeEvent) => void>();
	const emit = (event: ChangeEvent) => {
		for (const listener of listeners) listener(event);
	};

	const store = new Store(join(dataDir, "factory.sqlite"), redact);
	// Kept in memory, as redact runs on every write. Read before the engine resumes anything.
	for (const factory of store.list("factory")) for (const name of secretsOf(factory)) taskSecrets.add(name);
	store.onChange((kind, record) => {
		if (kind === "factory") for (const name of secretsOf(record as Factory)) taskSecrets.add(name);
	});
	const sandboxes = sandboxProviders(dataDir);
	const engine = await openEngine({
		dataDir,
		store,
		sandboxes,
		factory: () => loaded.factory,
		lastGood: () => good,
		log,
		models: () => models,
		secret: (name) => process.env[name],
		redact,
		onReport: (report) => log(`[harness] ${report.kind}: ${String(report.error)}`),
	});
	const automations = createAutomations(engine, (error) => log(`[automation] ${String(error)}`));
	automations.load(good);

	const adopt = (result: LoadResult) => {
		const before = loaded.factory?.revision;
		loaded = result;
		if (result.factory && result.factory.revision !== before) {
			good = result.factory;
			models = buildModels(good.settings.providers);
			automations.load(good);
			void engine.pump();
		}
		emit({ topic: "factory" });
	};
	const reload = async () => adopt(await loadFactory(factoryRoot));
	const edit = async (changes: FileChange[]) => adopt((await writeFactoryFiles(factoryRoot, changes)).result);

	const improver = createImprover({
		store,
		engine,
		factory: () => loaded.factory,
		files: () => loaded.files,
		edit,
		read: async (path) => (await readFactoryFile(factoryRoot, path)).content,
	});
	improver.analyze();

	const ended = new Set(store.list("task").filter((task) => task.finishedAt !== undefined).map((task) => task.id));
	const unsubscribe = store.onChange((kind, record) => {
		if (kind === "finding" || kind === "proposal") emit({ topic: "improve" });
		else if (kind === "task") emit({ topic: "task", id: (record as { id: string }).id });
		else if (kind === "flag") emit({ topic: "task" });
		else if ("taskId" in record) emit({ topic: "task", id: (record as { taskId: string }).taskId });
		if (kind === "task" && "finishedAt" in record && record.finishedAt !== undefined && !ended.has(record.id)) {
			ended.add(record.id);
			review();
		} else if (kind === "score") review();
	});
	/** Once things calm down, so the grades that follow a task are in. */
	let reviewing: NodeJS.Timeout | undefined;
	const review = () => {
		clearTimeout(reviewing);
		if (!stopped) reviewing = setTimeout(() => improver.afterTask(), 2_000).unref();
	};

	// People edit these files in their own editor too.
	let timer: NodeJS.Timeout | undefined;
	const watcher = watch(factoryRoot, { recursive: true }, () => {
		clearTimeout(timer);
		timer = setTimeout(() => void reload().catch((error: unknown) => log(`[factory] ${String(error)}`)), 200);
	});
	let stopped = false;

	return {
		factoryRoot,
		dataDir,
		store,
		engine,
		improver,
		automations,
		edit,
		reload,
		/** What is on disk now, with its problems. */
		loaded: () => loaded,
		/** Last version without errors. */
		good: () => good,

		onChange(listener: (event: ChangeEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		async settings(): Promise<SettingsView> {
			const usedBy = new Map<string, string[]>();
			const use = (key: string, by: string) => usedBy.set(key, [...(usedBy.get(key) ?? []), by]);
			const workers = Object.values(good?.workers ?? {});
			for (const worker of workers) use(modelRef(worker.model).provider, worker.name);
			for (const scorer of Object.values(good?.scorers ?? {})) use(modelRef(scorer.model).provider, scorer.name);
			if (good) use(modelRef(good.settings.improveModel).provider, "improvement loop");
			const custom = new Set(good?.settings.providers.map((provider) => provider.id));
			const providers = await Promise.all(
				models.getProviders().map(async (provider) => ({
					id: provider.id,
					name: provider.name,
					custom: custom.has(provider.id),
					configured: (await models.getAuth(provider.id).catch(() => undefined)) !== undefined,
					usedBy: usedBy.get(provider.id) ?? [],
				})),
			);
			const runners = Object.values(good?.runners ?? {});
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
		},

		/** Stages of the version a task runs on, which may be older than the files. */
		stagesOf(taskId: string) {
			const task = store.get("task", taskId);
			const factory = task && store.get("factory", task.factoryRevision);
			return factory ? Object.values(factory.blueprint.stages).filter((stage) => stage.prompt !== undefined || stage.parallel).map(({ name, displayName }) => ({ name, ...(displayName && { displayName }) })) : [];
		},

		async close() {
			stopped = true;
			watcher.close();
			clearTimeout(timer);
			clearTimeout(reviewing);
			automations.stop();
			unsubscribe();
			await engine.close();
			await improver.idle();
			store.close();
		},
	};
}
