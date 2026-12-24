/** factory.yaml blueprint: the stages, who staffs them and how they connect. */
import { posix } from "node:path";
import type { Edge, Parallel, StageSpec, Worker } from "../../contracts.ts";
import { defined, isRaw, list, raw, str } from "../raw.ts";
import type { Raw } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";
import type { Manifest } from "./manifest.ts";

const F = "factory.yaml";
/** Pieces a parallel stage is cut into at most, unless it says otherwise. */
const DEFAULT_PARTS = 4;
/** Gates the engine opens itself. */
const RESERVED_GATES = ["checks", "blocked"];

/** What the recursion over scopes reads and fills. */
interface Walk {
	source: Source;
	foreman: string | undefined;
	workerNames: Set<string>;
	stages: Record<string, StageSpec>;
	/** Worker -> the workers it staffs in the scopes of its stages. */
	contains: Map<string, Set<string>>;
}

export function readBlueprint(
	source: Source,
	manifest: Manifest,
	workers: Record<string, Worker>,
	workerNames: Set<string>,
	foreman: string | undefined,
): { worker: string; start: Edge[]; stages: Record<string, StageSpec> } {
	const walk: Walk = { source, foreman, workerNames, stages: {}, contains: new Map() };
	const { stages } = walk;
	const blueprint = raw(manifest.data.blueprint);
	const start = edges(raw(blueprint.start).to);
	const worker = str(blueprint.worker) ?? "";
	if (manifest.parsed) {
		source.unsupported(F, blueprint, ["extends", "params", "staffing", "workers", "gateOverrides", "x-tinkerworks"], "blueprint: ");
		if (manifest.data.blueprint === undefined) source.error(F, "a blueprint is required by TinkerWorks");
		else if (blueprint.extends === undefined) {
			if (foreman && worker !== foreman) source.error(F, `blueprint.worker must be the foreman "${foreman}", not "${worker}"`);
			scope(walk, undefined, worker, start, blueprint.stages);
		}
	}
	checkGates(source, stages);
	checkOneSandbox(source, stages, workers, foreman);
	checkContainment(source, walk.contains);
	return { worker, start, stages };
}

/** One scope: collects its stages, then checks its edges. */
function scope(walk: Walk, scopeName: string | undefined, scopeWorker: string, start: Edge[], members: unknown): void {
	const { source, stages, contains, foreman } = walk;
	const label = scopeName === undefined ? "blueprint" : `scope "${scopeName}"`;
	const siblings = new Map<string, Edge[]>();
	for (const [name, value] of Object.entries(raw(members))) {
		const data = raw(value);
		const to = edges(data.to);
		siblings.set(name, to);
		source.unsupported(F, data, ["extends", "params", "staffing", "workers", "gateOverrides"], `stage "${name}": `);
		if (Object.hasOwn(stages, name)) {
			source.error(F, `stage name "${name}" is used twice: names must be unique across all scopes`);
			continue;
		}
		if (["start", "end", "foreman", "__proto__"].includes(name) || name.includes("/")) {
			source.error(F, `"${name}" is a reserved or invalid stage name`);
			continue;
		}
		const worker = str(data.worker) ?? "";
		if (worker && !walk.workerNames.has(worker)) source.error(F, `stage "${name}": worker "${worker}" does not exist`);
		if (scopeName !== undefined && worker === foreman && worker)
			source.error(F, `stage "${name}": the foreman must not be staffed in a nested scope`);
		const stage = stageSpec(source, name, data, scopeName, to);
		stages[name] = stage;
		if (stage.start) {
			if (!contains.has(scopeWorker)) contains.set(scopeWorker, new Set());
			contains.get(scopeWorker)!.add(worker);
			scope(walk, name, worker, stage.start, data.stages);
		}
	}
	checkEdges(source, label, start, siblings);
}

/** One stage as written. Reports what is wrong with its own fields; its edges are the scope's business. */
function stageSpec(source: Source, name: string, data: Raw, parent: string | undefined, to: Edge[]): StageSpec {
	const nested = data.stages !== undefined || data.start !== undefined;
	const gates = Object.entries(raw(data.gates)).map(([gate, spec]) => {
		if (RESERVED_GATES.includes(gate)) source.error(F, `stage "${name}": gate name "${gate}" is reserved by the engine`);
		const when = str(raw(spec).when);
		return defined({ name: gate, when: when || undefined, prompt: str(raw(spec).prompt) ?? "", outputs: str(raw(spec).outputs) ?? "" });
	});
	const prompt = nested ? undefined : promptText(source, name, data.prompt);
	const entry = nested ? edges(raw(data.start).to) : undefined;
	const parallel = data["x-tinkerworks"] === undefined ? undefined : parallelOf(source, name, data["x-tinkerworks"], entry);
	return defined({
		name,
		displayName: str(data.displayName) || undefined,
		description: str(data.description) || undefined,
		worker: str(data.worker) ?? "",
		parent,
		inputs: str(data.inputs),
		outputs: str(data.outputs),
		prompt,
		gates,
		to,
		start: entry,
		parallel,
	});
}

function edges(value: unknown): Edge[] {
	if (typeof value === "string") return [{ stage: value }];
	return list(value)
		.filter(isRaw)
		.filter((e) => typeof e.stage === "string")
		.map((e) => defined({ stage: e.stage as string, when: str(e.when) }));
}

function promptText(source: Source, stage: string, value: unknown): string | undefined {
	if (typeof value === "string") return value;
	const file = str(raw(value).file);
	if (file === undefined) return undefined;
	const path = posix.normalize(file);
	if (posix.isAbsolute(file) || path === ".." || path.startsWith("../"))
		source.error(F, `stage "${stage}": prompt file "${file}" is outside the factory`);
	else if (!source.has(path)) source.error(F, `stage "${stage}": prompt file "${file}" does not exist in the factory`);
	else {
		const content = source.text(path).trim();
		if (!content) source.error(path, `prompt file of stage "${stage}" is empty`);
		return content;
	}
	return undefined;
}

function parallelOf(source: Source, stage: string, value: unknown, entry: Edge[] | undefined): Parallel | undefined {
	const at = `stage "${stage}": x-tinkerworks`;
	if (!source.check(F, schemas.stageExtension, value, at)) return undefined;
	const { parallel, maxParts } = raw(value);
	if (!entry) {
		source.error(F, `${at}: only a stage with stages of its own can be parallel`);
		return undefined;
	}
	if (parallel === "split") return { mode: "split", maxParts: typeof maxParts === "number" ? maxParts : DEFAULT_PARTS };
	if (maxParts !== undefined) source.error(F, `${at}: maxParts goes with "parallel: split"`);
	if (entry.length < 2) source.error(F, `${at}: "parallel: branches" needs at least two start stages`);
	if (new Set(entry.map((edge) => edge.stage)).size < entry.length) source.error(F, `${at}: a start stage is listed twice`);
	// The specification wants a condition on every edge of a list. All branches run, so a real one would be ignored.
	for (const edge of entry)
		if (edge.when !== "always") source.error(F, `${at}: all branches run, so the start edge to "${edge.stage}" must say "when: always"`);
	return { mode: "branches" };
}

function checkEdges(source: Source, label: string, start: Edge[], siblings: Map<string, Edge[]>): void {
	for (const { stage } of start) {
		if (stage === "end") source.error(F, `${label}: start must not target "end"`);
		else if (!siblings.has(stage)) source.error(F, `${label}: start targets "${stage}", which is not a stage of this scope`);
	}
	for (const [name, to] of siblings)
		for (const { stage } of to)
			if (stage !== "end" && !siblings.has(stage))
				source.error(F, `stage "${name}": edge to "${stage}", which is neither a sibling stage nor "end"`);
	const reached = new Set(start.map((e) => e.stage));
	// A Set visits members added while it is being iterated.
	for (const name of reached) for (const e of siblings.get(name) ?? []) reached.add(e.stage);
	if (!reached.has("end")) source.error(F, `${label}: "end" cannot be reached from start`);
}

function checkGates(source: Source, stages: Record<string, StageSpec>): void {
	for (const { name, gates, to, start, parallel } of Object.values(stages))
		// The engine never opens a gate here, so an approval written down would be skipped in silence.
		if (gates.length > 0 && start && !parallel)
			source.error(F, `stage "${name}" is a nested scope: gates are opened after leaf stages and parallel stages. Put the gate on the last stage inside`);
		else if (gates.length > 0 && to.length === 1 && to[0]!.when === undefined)
			source.warn(F, `stage "${name}" has a gate but only one way on: any answer except "stop" lets the work through. Add a conditional edge for changes`);
}

/** A task has one workspace, in one sandbox. */
function checkOneSandbox(source: Source, stages: Record<string, StageSpec>, workers: Record<string, Worker>, foreman: string | undefined): void {
	const home = foreman === undefined ? undefined : workers[foreman];
	if (home && home.runner === undefined) source.error(`workers/${home.name}/worker.md`, "no runner: set it here or in factory.yaml workerDefaults");
	for (const { worker, name } of Object.values(stages)) {
		const other = workers[worker]?.runner;
		if (home?.runner !== undefined && other !== undefined && other !== home.runner)
			source.error(F, `stage "${name}": ${worker} uses runner "${other}" and the foreman "${home.runner}". TinkerWorks runs a whole task in one sandbox, so they must be the same`);
	}
}

function checkContainment(source: Source, contains: Map<string, Set<string>>): void {
	const visited = new Set<string>();
	const stack: string[] = [];
	(function findCycles(names: Iterable<string>) {
		for (const name of names) {
			if (stack.includes(name)) {
				source.error(F, `worker containment cycle: ${[...stack.slice(stack.indexOf(name)), name].join(" -> ")}`);
				continue;
			}
			if (visited.has(name)) continue;
			visited.add(name);
			stack.push(name);
			findCycles(contains.get(name) ?? []);
			stack.pop();
		}
	})(contains.keys());
}
