import type { Blueprint, Edge, StageSpec } from "../contracts.ts";

/** A point where the work has to go somewhere: the entry of the root or of a nested scope, or the end of a stage. */
export type Junction = { at: "start" | "after"; stage?: string };

export type Step =
	| { kind: "stage"; stage: StageSpec }
	/** A parallel scope: the work divides here. */
	| { kind: "fork"; stage: StageSpec }
	| { kind: "choose"; junction: Junction; judge: string; edges: Edge[] }
	/** The blueprint ends, or the parallel scope the work is in. */
	| { kind: "end" };

export function stageOf(blueprint: Blueprint, name: string): StageSpec {
	const stage = blueprint.stages[name];
	if (!stage) throw new Error(`The blueprint has no stage "${name}"`);
	return stage;
}

/** Leaf stages only: the ones a worker performs. */
export function leafStages(blueprint: Blueprint): StageSpec[] {
	return Object.values(blueprint.stages).filter((stage) => stage.prompt !== undefined);
}

/** Worker that decides transitions and gates in the scope that contains `stage`. */
export function scopeWorker(blueprint: Blueprint, stage: StageSpec | undefined): string {
	return stage?.parent === undefined ? blueprint.worker : stageOf(blueprint, stage.parent).worker;
}

/** Follows unconditional edges until a stage must run, a worker must choose, or the blueprint ends. */
export function resolve(blueprint: Blueprint, junction: Junction): Step {
	const stage = junction.stage === undefined ? undefined : stageOf(blueprint, junction.stage);
	const entering = junction.at === "start";
	const edges = entering ? (stage ? (stage.start ?? []) : blueprint.start) : stageOf(blueprint, junction.stage!).to;
	const judge = entering ? (stage?.worker ?? blueprint.worker) : scopeWorker(blueprint, stage);
	const [only] = edges;
	if (edges.length === 1 && only && only.when === undefined) return follow(blueprint, junction, only.stage);
	return { kind: "choose", junction, judge, edges };
}

/** Takes the edge to `target` from `junction`. */
export function follow(blueprint: Blueprint, junction: Junction, target: string): Step {
	if (target === "end") {
		const scope = junction.at === "after" ? stageOf(blueprint, junction.stage!).parent : junction.stage;
		return scope === undefined || stageOf(blueprint, scope).parallel ? { kind: "end" } : resolve(blueprint, { at: "after", stage: scope });
	}
	const stage = stageOf(blueprint, target);
	if (stage.parallel) return { kind: "fork", stage };
	return stage.prompt === undefined ? resolve(blueprint, { at: "start", stage: target }) : { kind: "stage", stage };
}
