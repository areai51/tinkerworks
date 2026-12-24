/** scorers/<slug>/scorer.md: rubrics that finished work is judged by. */
import type { Scorer, StageSpec } from "../../contracts.ts";
import { defined, isRaw, list, num, raw, str, strings } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";
import { checkModel } from "./manifest.ts";
import type { Manifest } from "./manifest.ts";

const F = "factory.yaml";

export function readScorers(
	source: Source,
	{ data: factoryYaml, providers }: Manifest,
	workerNames: Set<string>,
	stages: Record<string, StageSpec>,
): Record<string, Scorer> {
	const { error } = source;
	const scorers: Record<string, Scorer> = {};
	const scorerDefaults = raw(factoryYaml.scorerDefaults);
	source.unsupported(F, scorerDefaults, ["runner", "secrets", "mcpServers"], "scorerDefaults.");
	const defaultScorerModel = str(scorerDefaults.model);
	if (defaultScorerModel !== undefined) checkModel(source, providers, F, defaultScorerModel, "scorerDefaults.model");
	const scorerNames = new Set<string>();
	for (const [slug, contents] of source.directories("scorers")) {
		const path = `scorers/${slug}/scorer.md`;
		if (!contents.includes("scorer.md")) {
			error(path, `scorers/${slug}/ has no scorer.md`);
			continue;
		}
		const markdown = source.markdown(path);
		if (!markdown) continue;
		const { data, body } = markdown;
		source.check(path, schemas.scorer, data);
		source.unsupported(path, data, ["extends", "runner", "secrets", "mcpServers", "x-tinkerworks"]);
		if (!body) error(path, "the rubric (Markdown body) is empty");
		const name = str(data.name) ?? slug;
		if (scorerNames.has(name)) error(path, `scorer name "${name}" is used twice`);
		scorerNames.add(name);
		const own = str(data.model);
		if (own !== undefined) checkModel(source, providers, path, own, "model");
		const model = own ?? defaultScorerModel;
		if (model === undefined) error(path, "no model: set it here or in factory.yaml scorerDefaults");
		const targetWorkers = Array.isArray(data.workers) ? strings(data.workers) : undefined;
		const targetStages = Array.isArray(data.stages) ? strings(data.stages) : undefined;
		for (const w of targetWorkers ?? []) if (!workerNames.has(w)) error(path, `worker "${w}" does not exist`);
		for (const s of targetStages ?? []) {
			if (!Object.hasOwn(stages, s)) error(path, `stage "${s}" does not exist in the blueprint`);
			else if (stages[s]!.start && !stages[s]!.parallel) error(path, `stage "${s}" is a nested scope: scorers run after leaf stages and parallel stages. Name an inner stage`);
		}
		const labels = list(data.labels)
			.filter(isRaw)
			.map((l) => {
				const description = str(l.description);
				return defined({ value: String(l.value), score: num(l.score) ?? 0, description: description || undefined });
			});
		const passingScore = num(data.passingScore) ?? 0;
		if (new Set(labels.map((l) => l.value)).size !== labels.length) error(path, "label values must be unique");
		if (labels.length && !labels.some((l) => l.score >= passingScore)) error(path, "no label reaches passingScore");
		if (labels.length && !labels.some((l) => l.score < passingScore)) error(path, "no label is below passingScore");
		scorers[slug] = defined({
			slug,
			name,
			description: str(data.description) || undefined,
			workers: targetWorkers,
			stages: targetStages,
			wholeTask: data.scopeMode === "task",
			labels,
			passingScore,
			samplingRate: num(data.samplingRate) ?? 100,
			model: model ?? "",
			rubric: body,
		});
	}
	return scorers;
}
