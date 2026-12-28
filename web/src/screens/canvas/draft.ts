import type { BlueprintDraft, Edge, Factory, FactoryView, GateDraft, GateSpec, Parallel, RouteDraft, StageDraft, StageSpec } from "../../../../src/contracts.ts";

export type Kind = "stage" | "split" | "branches";
export const startId = (parent = "") => "start/" + parent;
export const endId = (parent = "") => "end/" + parent;
export const stageOf = (draft: BlueprintDraft, name: string) => draft.stages.find((s) => s.name === name);

const edge = (value: Edge, was: number): RouteDraft => (value.when === undefined ? { stage: value.stage, was } : { stage: value.stage, when: value.when, was });

function copyStage(stage: StageSpec, was?: string): StageDraft {
	const copy: StageDraft = {
		name: stage.name,
		worker: stage.worker,
		gates: stage.gates.map((gate) => ({ ...gate, was: gate.name })),
		to: stage.to.map(edge),
	};
	if (stage.displayName !== undefined) copy.displayName = stage.displayName;
	if (stage.description !== undefined) copy.description = stage.description;
	if (stage.parent !== undefined) copy.parent = stage.parent;
	if (stage.inputs !== undefined) copy.inputs = stage.inputs;
	if (stage.outputs !== undefined) copy.outputs = stage.outputs;
	if (stage.prompt !== undefined) copy.prompt = stage.prompt;
	if (stage.start !== undefined) copy.start = stage.start.map(edge);
	if (stage.parallel !== undefined) {
		copy.parallel = stage.parallel.mode === "split"
			? { mode: "split", maxParts: stage.parallel.maxParts }
			: { mode: "branches" };
	}
	if (was !== undefined) copy.was = was;
	return copy;
}

export function begin({ revision, blueprint }: Factory): BlueprintDraft {
	return {
		revision,
		start: blueprint.start.map(edge),
		stages: Object.values(blueprint.stages).map((stage) => copyStage(stage, stage.name)),
	};
}

/** Keep the last readable factory on screen while a refresh has errors. */
export function keepValidView(previous: FactoryView | undefined, incoming: FactoryView): FactoryView | undefined {
	return incoming.factory ? incoming : previous;
}

/** Leave the baseline alone while a draft is open, so saving explains the revision conflict. */
export function nextBaseFactory(current: Factory, latest: Factory, draftOpen: boolean): Factory {
	if (current.revision === latest.revision) return current;
	return draftOpen ? current : latest;
}

function assign<T extends object>(base: T, fields: Record<string, unknown>): T {
	const next = { ...base } as Record<string, unknown>;
	for (const [key, value] of Object.entries(fields)) {
		if (value === undefined) delete next[key];
		else next[key] = value;
	}
	return next as T;
}

export function update(
	draft: BlueprintDraft,
	name: string,
	fields: Partial<Omit<StageDraft, "name" | "was" | "parent">>,
): BlueprintDraft {
	return {
		...draft,
		stages: draft.stages.map((stage) => (stage.name === name ? assign(stage, fields as Record<string, unknown>) : stage)),
	};
}

export function nameProblem(draft: BlueprintDraft, name: string, ignore?: string): string | undefined {
	if (!name) return "Choose a stage name.";
	if (name !== name.trim()) return "Do not put spaces at the ends of the stage name.";
	if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return "Use lowercase letters, numbers and internal hyphens in the stage name.";
	if (["start", "end", "foreman", "__proto__", "constructor", "prototype"].includes(name))
		return "That name is reserved. Choose another stage name.";
	if (name !== ignore && stageOf(draft, name)) return "That stage name is already in use.";
}

function unique(names: Set<string>, base: string): string {
	let name = base;
	for (let i = 2; names.has(name); i++) name = base + "-" + i;
	names.add(name);
	return name;
}

export function add(draft: BlueprintDraft, kind: Kind, worker: string, parent?: string): BlueprintDraft {
	if (parent !== undefined && !stageOf(draft, parent)?.start) return draft;
	const name = unique(new Set(draft.stages.map((s) => s.name)), "new-stage");
	const stage: StageDraft = { name, worker, gates: [], to: [] };
	if (kind === "stage") {
		// Prompt stays unset until written; an empty prompt file is not valid.
	} else {
		stage.start = [];
		stage.parallel = kind === "split" ? { mode: "split", maxParts: 4 } : { mode: "branches" };
	}
	if (parent !== undefined) stage.parent = parent;
	return { ...draft, stages: [...draft.stages, stage] };
}

function rewrite(draft: BlueprintDraft, change: (routes: RouteDraft[]) => RouteDraft[]): BlueprintDraft {
	return {
		...draft,
		start: change(draft.start),
		stages: draft.stages.map((stage) => {
			const next = assign(stage, { to: change(stage.to) });
			if (stage.start !== undefined) next.start = change(stage.start);
			return next;
		}),
	};
}

export function rename(draft: BlueprintDraft, old: string, name: string): BlueprintDraft {
	if (!stageOf(draft, old) || name === old || nameProblem(draft, name, old)) return draft;
	const next = rewrite(draft, (routes) => routes.map((route) => (route.stage === old ? { ...route, stage: name } : route)));
	return {
		...next,
		stages: next.stages.map((stage) => {
			const copy = assign(stage, { name: stage.name === old ? name : stage.name, parent: stage.parent === old ? name : stage.parent });
			return copy;
		}),
	};
}

export function subtree(draft: BlueprintDraft, name: string): Set<string> {
	const names = new Set([name]);
	for (const parent of names) {
		for (const stage of draft.stages) if (stage.parent === parent) names.add(stage.name);
	}
	return names;
}

export function duplicate(draft: BlueprintDraft, name: string): BlueprintDraft {
	const source = stageOf(draft, name);
	if (!source) return draft;
	const tree = subtree(draft, name);
	const used = new Set(draft.stages.map((stage) => stage.name));
	const copies = new Map([...tree].map((member) => [member, unique(used, member + "-copy")]));
	const remap = (route: Edge): Edge => {
		const target = copies.get(route.stage) ?? route.stage;
		return route.when === undefined ? { stage: target } : { stage: target, when: route.when };
	};
	const created = [...tree].map((member) => {
		const stage = stageOf(draft, member)!;
		const parent = member === name ? stage.parent : copies.get(stage.parent!)!;
		const copy: StageDraft = {
			name: copies.get(member)!,
			worker: stage.worker,
			gates: stage.gates.map(({ was: _, ...gate }) => gate),
			to: stage.to.map(remap),
		};
		if (stage.displayName !== undefined) copy.displayName = stage.displayName;
		if (stage.description !== undefined) copy.description = stage.description;
		if (parent !== undefined) copy.parent = parent;
		if (stage.inputs !== undefined) copy.inputs = stage.inputs;
		if (stage.outputs !== undefined) copy.outputs = stage.outputs;
		if (stage.prompt !== undefined) copy.prompt = stage.prompt;
		if (stage.start !== undefined) copy.start = stage.start.map(remap);
		if (stage.parallel !== undefined) {
			copy.parallel = stage.parallel.mode === "split"
				? { mode: "split", maxParts: stage.parallel.maxParts }
				: { mode: "branches" };
		}
		return copy;
	});
	return { ...draft, stages: [...draft.stages, ...created] };
}

export function remove(draft: BlueprintDraft, name: string): BlueprintDraft {
	if (!stageOf(draft, name)) return draft;
	const tree = subtree(draft, name);
	return rewrite(
		{ ...draft, stages: draft.stages.filter((stage) => !tree.has(stage.name)) },
		(routes) => routes.filter((route) => !tree.has(route.stage)),
	);
}

export function move(draft: BlueprintDraft, name: string, parent?: string): BlueprintDraft {
	const stage = stageOf(draft, name);
	if (!stage || stage.parent === parent) return draft;
	if (parent !== undefined && (!stageOf(draft, parent)?.start || subtree(draft, name).has(parent))) return draft;
	// Incoming edges cannot cross scopes; only End and self loops still make sense after a move.
	return {
		...draft,
		start: draft.start.filter((route) => route.stage !== name),
		stages: draft.stages.map((item) => {
			if (item.name === name) {
				const to = item.to.filter((route) => route.stage === "end" || route.stage === name);
				return assign(item, { parent, to });
			}
			const next = assign(item, { to: item.to.filter((route) => route.stage !== name) });
			if (item.start !== undefined) next.start = item.start.filter((route) => route.stage !== name);
			return next;
		}),
	};
}

export function routes(draft: BlueprintDraft, source: string): RouteDraft[] {
	if (source === startId()) return draft.start;
	if (source.startsWith("start/")) return stageOf(draft, source.slice(6))?.start ?? [];
	return stageOf(draft, source)?.to ?? [];
}

export function setRoutes(draft: BlueprintDraft, source: string, edges: RouteDraft[]): BlueprintDraft {
	if (source === startId()) return { ...draft, start: edges };
	if (source.startsWith("start/")) return update(draft, source.slice(6), { start: edges });
	if (!stageOf(draft, source)) return draft;
	return update(draft, source, { to: edges });
}

export function scopeOf(draft: BlueprintDraft, source: string): string | undefined {
	if (source.startsWith("start/")) {
		const scope = source.slice(6);
		return scope || undefined;
	}
	return stageOf(draft, source)?.parent;
}

export function connectionProblem(draft: BlueprintDraft, source: string, target: string): string | undefined {
	const fromStart = source.startsWith("start/");
	const parent = scopeOf(draft, source);
	if (fromStart) {
		const scope = source.slice(6) || undefined;
		if (scope !== undefined && !stageOf(draft, scope)?.start) return "That scope no longer exists. Pick another start or stage.";
		if (target.startsWith("start/")) return "Connect from a Start or stage to a stage or to End.";
		if (target.startsWith("end/")) return "A scope's Start connects to a stage inside that scope, not to End.";
		const stage = stageOf(draft, target);
		if (!stage) return "Choose a stage inside this scope to connect to.";
		if (stage.parent !== parent) return "A scope's Start connects only to a stage in the same scope.";
		return undefined;
	}
	const from = stageOf(draft, source);
	if (!from) return "That stage no longer exists. Pick another stage to connect from.";
	if (target.startsWith("start/")) return "Connect to a stage or to End, not to Start.";
	if (target === endId(parent)) return undefined;
	if (target.startsWith("end/")) return "Connect only to the End of this stage's own scope.";
	const to = stageOf(draft, target);
	if (!to) return "Choose an existing stage to connect to.";
	if (to.parent !== parent) return "Connect stages only to siblings in the same scope, or to that scope's End.";
	return undefined;
}

export function valid(draft: BlueprintDraft, source: string, target: string): boolean {
	return connectionProblem(draft, source, target) === undefined;
}

export type Route = { source: string; index: number };

export function disconnect(draft: BlueprintDraft, { source, index }: Route): BlueprintDraft {
	const list = routes(draft, source);
	if (!list[index]) return draft;
	return setRoutes(draft, source, list.filter((_, i) => i !== index));
}

function branchesStart(draft: BlueprintDraft, source: string): boolean {
	return source.startsWith("start/") && stageOf(draft, source.slice(6))?.parallel?.mode === "branches";
}

export function connect(draft: BlueprintDraft, source: string, target: string, old?: Route): BlueprintDraft {
	if (!valid(draft, source, target)) return draft;
	const oldRoute = old ? routes(draft, old.source)[old.index] : undefined;
	if (old && !oldRoute) return draft;
	if (old && oldRoute && old.source === source && oldRoute.stage === (target.startsWith("end/") ? "end" : target)) return draft;
	const when = branchesStart(draft, source) ? "always" : oldRoute?.when;
	const next = old && oldRoute ? disconnect(draft, old) : draft;
	const edges = [...routes(next, source)];
	const route: RouteDraft = target.startsWith("end/") ? { stage: "end" } : { stage: target };
	if (when !== undefined) route.when = when;
	if (old?.source === source && oldRoute?.was !== undefined) route.was = oldRoute.was;
	edges.splice(old && oldRoute && old.source === source ? Math.min(old.index, edges.length) : edges.length, 0, route);
	return setRoutes(next, source, edges);
}

export function setRouteWhen(draft: BlueprintDraft, source: string, index: number, when: string | undefined): BlueprintDraft {
	const list = routes(draft, source);
	const route = list[index];
	if (!route) return draft;
	const nextWhen = when === undefined || when.trim() === "" ? undefined : when;
	if (route.when === nextWhen) return draft;
	const next = list.map((item, i) => (i === index ? assign(item, { when: nextWhen }) : item));
	return setRoutes(draft, source, next);
}

export function moveRoute(draft: BlueprintDraft, source: string, index: number, delta: number): BlueprintDraft {
	const list = routes(draft, source);
	const to = index + delta;
	if (!list[index] || to < 0 || to >= list.length) return draft;
	const next = [...list];
	const [item] = next.splice(index, 1);
	next.splice(to, 0, item!);
	return setRoutes(draft, source, next);
}

export function addGate(draft: BlueprintDraft, name: string): BlueprintDraft {
	const stage = stageOf(draft, name);
	if (!stage) return draft;
	const used = new Set(stage.gates.map((gate) => gate.name));
	const gateName = unique(used, "approval");
	const gate: GateSpec = {
		name: gateName,
		prompt: "Should this step go ahead?",
		outputs: "'approve' to continue, or what to change",
	};
	return update(draft, name, { gates: [...stage.gates, gate] });
}

export function updateGate(draft: BlueprintDraft, name: string, index: number, fields: Partial<GateSpec>): BlueprintDraft {
	const stage = stageOf(draft, name);
	const gate = stage?.gates[index];
	if (!stage || !gate) return draft;
	const next = startingWithGate(stage.gates, index, assign(gate, fields as Record<string, unknown>));
	return update(draft, name, { gates: next });
}

function startingWithGate(gates: GateDraft[], index: number, gate: GateDraft): GateDraft[] {
	return gates.map((item, i) => (i === index ? gate : item));
}

export function removeGate(draft: BlueprintDraft, name: string, index: number): BlueprintDraft {
	const stage = stageOf(draft, name);
	if (!stage || !stage.gates[index]) return draft;
	return update(draft, name, { gates: stage.gates.filter((_, i) => i !== index) });
}

export function setParallel(draft: BlueprintDraft, name: string, parallel: Parallel | undefined): BlueprintDraft {
	const stage = stageOf(draft, name);
	if (!stage?.start) return draft;
	if (parallel === undefined) return update(draft, name, { parallel: undefined });
	if (parallel.mode === "split") {
		const maxParts = Math.max(1, Math.floor(parallel.maxParts));
		if (!Number.isFinite(maxParts)) return draft;
		return update(draft, name, { parallel: { mode: "split", maxParts } });
	}
	return update(draft, name, { parallel: { mode: "branches" } });
}

export function history<T>(present: T) {
	return { past: [] as T[], present, future: [] as T[] };
}
export type History<T> = ReturnType<typeof history<T>>;

export function push<T>(h: History<T>, present: T) {
	return { past: [...h.past, h.present], present, future: [] as T[] };
}
export function undo<T>(h: History<T>): History<T> {
	return h.past.length
		? { past: h.past.slice(0, -1), present: h.past.at(-1)!, future: [h.present, ...h.future] }
		: h;
}
export function redo<T>(h: History<T>): History<T> {
	return h.future.length
		? { past: [...h.past, h.present], present: h.future[0]!, future: h.future.slice(1) }
		: h;
}
