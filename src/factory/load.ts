import { resolve } from "node:path";
import type { Factory, LoadResult } from "../contracts.ts";
import { readAutomations } from "./parts/automations.ts";
import { readBlueprint } from "./parts/blueprint.ts";
import { readManifest, settingsOf } from "./parts/manifest.ts";
import { readRunners } from "./parts/runners.ts";
import { readScorers } from "./parts/scorers.ts";
import { readValidators } from "./parts/validators.ts";
import { readWorkers } from "./parts/workers.ts";
import { defined, str } from "./raw.ts";
import { openSource } from "./source.ts";
import type { Source } from "./source.ts";

/** Entries of the tree that the spec defines and TinkerWorks does not run. */
const UNSUPPORTED_ENTRIES: Record<string, string> = {
	imports: "shared factory components (imports) are",
	settings: "shared settings blocks are",
	"warp-factory-component-exports.yaml": "shared component exports are",
	webhooks: 'custom webhook sources are (use a trigger with provider "webhook" instead)',
	benchmarks: "benchmarks are",
	routers: "model routers are",
	hooks: "hooks are",
};
const KNOWN_ENTRIES = ["factory.yaml", "stages", "workers", "skills", "automations", "runners", "scorers", "x-tinkerworks"];

export async function loadFactory(root: string): Promise<LoadResult> {
	const absolute = resolve(root);
	const source = await openSource(absolute);
	const { files, issues } = source;

	// The order of these calls is the order of the issues, and the first error is the one shown.
	const manifest = readManifest(source);
	const { runners, names: runnerNames } = readRunners(source);
	const { workers, names: workerNames, foreman } = readWorkers(source, manifest, runnerNames);
	const blueprint = readBlueprint(source, manifest, workers, workerNames, foreman);
	const scorers = readScorers(source, manifest, workerNames, blueprint.stages);
	const automations = readAutomations(source, blueprint.stages, foreman);
	const validators = readValidators(source, blueprint.stages);
	const settings = settingsOf(source, manifest, foreman === undefined ? undefined : workers[foreman]);
	reportUnused(source);

	if (issues.some((i) => i.severity === "error")) return { issues, files };
	const factory: Factory = defined({
		root: absolute,
		revision: source.revision,
		name: str(manifest.data.name)!,
		description: str(manifest.data.description) || undefined,
		repositories: manifest.repositories,
		blueprint,
		workers,
		runners,
		scorers,
		automations,
		validators,
		settings,
	});
	return { factory, issues, files };
}

/** Everything nothing above read. */
function reportUnused({ files, issues, isUsed, error, warn }: Source): void {
	const reported = new Set<string>();
	for (const path of files) {
		const top = path.split("/")[0]!;
		if (Object.hasOwn(UNSUPPORTED_ENTRIES, top)) {
			if (!reported.has(top)) error(top, `${UNSUPPORTED_ENTRIES[top]} not supported by TinkerWorks`);
			reported.add(top);
		} else if (!KNOWN_ENTRIES.includes(top)) {
			if (!reported.has(top)) warn(top, "not part of a factory; ignored");
			reported.add(top);
		} else if (!isUsed(path) && !issues.some((i) => i.path === path)) {
			warn(path, "this file is not used by the factory");
		}
	}
}
