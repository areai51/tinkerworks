import { watch } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import { UserError } from "../errors.ts";
import { recordActivity } from "./activity.ts";
import type { ChangeEvent, Factory, LoadResult, Me, SettingsView } from "../contracts.ts";
import { openEngine } from "../engine/engine.ts";
import { buildModels } from "../engine/models.ts";
import { type FileChange, readFactoryFile, writeFactoryFiles } from "../factory/files.ts";
import { loadFactory } from "../factory/load.ts";
import { createImprover } from "../improve/improve.ts";
import { sandboxProviders } from "../sandbox/index.ts";
import { Store } from "../store.ts";
import { createAutomations } from "./automations.ts";
import { createPresence } from "./presence.ts";
import { createRedactor } from "./redact.ts";
import { settingsView } from "./views.ts";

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

	const { redact, addVersion } = createRedactor(() => good);

	const listeners = new Set<(event: ChangeEvent) => void>();
	const emit = (event: ChangeEvent) => {
		for (const listener of listeners) listener(event);
	};

	const store = new Store(join(dataDir, "factory.sqlite"), redact);
	// Kept in memory, as redact runs on every write. Read before the engine resumes anything.
	for (const factory of store.list("factory")) addVersion(factory);
	store.onChange(({ kind, record }) => {
		if (kind === "factory") addVersion(record);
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
	const edit = async (changes: FileChange[], by?: Me) => {
		const guard = (next: Factory) => {
			if (!good || !isDeepStrictEqual(good.settings.providers, next.settings.providers) || !isDeepStrictEqual(good.runners, next.runners) || !isDeepStrictEqual(good.repositories, next.repositories))
				throw new UserError(403, "Ask the owner to check the factory, repositories, providers and runners");
			for (const name of new Set([...Object.keys(good.workers), ...Object.keys(next.workers)])) {
				const before = good.workers[name];
				const after = next.workers[name];
				if (before?.runner !== after?.runner || !isDeepStrictEqual(before?.secrets ?? [], after?.secrets ?? []))
					throw new UserError(403, "Only the owner can change worker secrets or runners");
			}
		};
		const restricted = by?.role === "collaborator";
		if (restricted && !good) throw new UserError(403, "Ask the owner to fix the factory first");
		adopt((await writeFactoryFiles(factoryRoot, changes, restricted ? guard : undefined)).result);
		if (by) recordActivity(store, by, "edited the factory", { subject: changes.map(({ path }) => path).join(", ") });
	};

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
	const unsubscribe = store.onChange(({ kind, record }) => {
		if (kind === "finding" || kind === "proposal") emit({ topic: "improve" });
		else if (kind === "task") emit({ topic: "task", id: record.id });
		else if (kind === "flag") emit({ topic: "task" });
		else if (kind === "comment" || kind === "message") emit({ topic: "comment", id: record.taskId });
		else if (kind === "position" || kind === "sketch") emit({ topic: "canvas" });
		else if (kind === "person" || kind === "invite" || kind === "activity") emit({ topic: "people" });
		else if ("taskId" in record && record.taskId !== undefined) emit({ topic: "task", id: record.taskId });
		if (kind === "task" && record.finishedAt !== undefined && !ended.has(record.id)) {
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
	const presence = createPresence();

	return {
		factoryRoot,
		store,
		engine,
		improver,
		automations,
		presence,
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

		settings: (): Promise<SettingsView> => settingsView({ factoryRoot, factory: good, models, sandboxes }),

		async close() {
			stopped = true;
			watcher.close();
			presence.close();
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
