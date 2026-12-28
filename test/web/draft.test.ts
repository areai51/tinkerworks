import assert from "node:assert/strict";
import test from "node:test";
import type { Factory, StageSpec } from "../../src/contracts.ts";
import {
	add,
	begin,
	connect,
	connectionProblem,
	disconnect,
	duplicate,
	endId,
	history,
	keepValidView,
	move,
	moveRoute,
	nextBaseFactory,
	push,
	redo,
	remove,
	rename,
	stageOf,
	startId,
	undo,
	valid,
} from "../../web/src/screens/canvas/draft.ts";
import { humanProblems } from "../../web/src/screens/canvas/problems.ts";
import { pinMatches, pinSave } from "../../web/src/screens/canvas/save.ts";

function factory(): Factory {
	const stage = (name: string, extra: Partial<StageSpec> = {}): StageSpec => ({
		name,
		worker: "builder",
		gates: [],
		to: [],
		...extra,
	});
	return {
		root: "/tmp/factory",
		revision: "rev-1",
		name: "Test factory",
		repositories: [],
		blueprint: {
			worker: "foreman",
			start: [{ stage: "plan" }],
			stages: {
				plan: stage("plan", {
					to: [
						{ stage: "build" },
						{ stage: "plan", when: "The person asked for changes." },
					],
				}),
				build: stage("build", { to: [{ stage: "review" }] }),
				review: stage("review", {
					to: [
						{ stage: "build", when: "Changes are needed." },
						{ stage: "end", when: "Approved." },
					],
				}),
				scope: stage("scope", {
					start: [{ stage: "inner" }],
					parallel: { mode: "split", maxParts: 3 },
					to: [{ stage: "end" }],
				}),
				inner: stage("inner", { parent: "scope", to: [{ stage: "end" }] }),
				nest: stage("nest", { parent: "scope", start: [{ stage: "leaf" }], to: [{ stage: "end" }] }),
				leaf: stage("leaf", { parent: "nest", to: [{ stage: "end" }] }),
			},
		},
		workers: {},
		runners: {},
		scorers: {},
		automations: {},
		validators: {},
		settings: { providers: [], maxActiveTasks: 2, maxFixAttempts: 3, maxStageVisits: 30, improveModel: "m" },
	};
}

test("begin copies the blueprint and marks original stage names", () => {
	const source = factory();
	const draft = begin(source);
	assert.equal(draft.revision, "rev-1");
	assert.equal(stageOf(draft, "plan")?.was, "plan");
	assert.deepEqual(Object.keys(draft.stages).length, Object.keys(source.blueprint.stages).length);
	assert.notEqual(draft.stages[0], source.blueprint.stages.plan);
	draft.stages[0]!.to[0]!.stage = "end";
	assert.equal(source.blueprint.stages.plan!.to[0]!.stage, "build");
});

test("rename follows edges, parent references and duplicate prompt state", () => {
	const draft = begin(factory());
	const next = rename(draft, "plan", "shape");
	assert.notEqual(next, draft);
	assert.equal(stageOf(next, "shape")?.was, "plan");
	assert.equal(stageOf(next, "shape")?.to[1]?.stage, "shape");
	assert.equal(next.start[0]?.stage, "shape");
	assert.equal(stageOf(next, "plan"), undefined);
	assert.equal(rename(draft, "plan", "plan"), draft);
	assert.equal(rename(draft, "plan", "Bad Name"), draft);
	assert.equal(rename(draft, "plan", "build"), draft);
	assert.equal(rename(draft, "missing", "other"), draft);
});

test("renaming a scope updates the parent of every stage inside it", () => {
	const draft = begin(factory());
	const next = rename(draft, "scope", "package");
	assert.equal(stageOf(next, "package")?.was, "scope");
	assert.equal(stageOf(next, "inner")?.parent, "package");
	assert.equal(stageOf(next, "nest")?.parent, "package");
	assert.equal(stageOf(next, "leaf")?.parent, "nest");
});

test("removing a stage removes its incoming and outgoing edges and its subtree", () => {
	const draft = begin(factory());
	const withoutPlan = remove(draft, "plan");
	assert.equal(stageOf(withoutPlan, "plan"), undefined);
	assert.equal(withoutPlan.start.some((edge) => edge.stage === "plan"), false);
	assert.equal(stageOf(withoutPlan, "review")?.to.some((edge) => edge.stage === "plan"), false);
	const withoutScope = remove(draft, "scope");
	assert.equal(stageOf(withoutScope, "scope"), undefined);
	assert.equal(stageOf(withoutScope, "inner"), undefined);
	assert.equal(stageOf(withoutScope, "nest"), undefined);
	assert.equal(stageOf(withoutScope, "leaf"), undefined);
	assert.equal(remove(draft, "missing"), draft);
});

test("moving a stage into and out of a scope drops invalid cross-scope edges", () => {
	const draft = begin(factory());
	const moved = move(draft, "plan", "scope");
	assert.notEqual(moved, draft);
	assert.equal(stageOf(moved, "plan")?.parent, "scope");
	assert.equal(moved.start.some((edge) => edge.stage === "plan"), false);
	assert.deepEqual(stageOf(moved, "plan")?.to, [{ stage: "plan", when: "The person asked for changes.", was: 1 }]);
	assert.equal(stageOf(moved, "review")?.to.some((edge) => edge.stage === "plan"), false);

	const back = move(moved, "plan", undefined);
	assert.equal(stageOf(back, "plan")?.parent, undefined);

	// A nested scope moves with its children; a scope cannot be put inside itself or a descendant.
	const innerOut = move(draft, "nest", undefined);
	assert.equal(stageOf(innerOut, "nest")?.parent, undefined);
	assert.equal(stageOf(innerOut, "leaf")?.parent, "nest");
	assert.equal(move(draft, "scope", "leaf"), draft);
	assert.equal(move(draft, "scope", "scope"), draft);
	assert.equal(move(draft, "plan", "build"), draft);
});

test("connections stay within one scope, or go from a stage to that scope's End", () => {
	const draft = begin(factory());
	assert.equal(valid(draft, startId(), "plan"), true);
	assert.equal(valid(draft, startId(), "inner"), false);
	assert.equal(valid(draft, "plan", "build"), true);
	assert.equal(valid(draft, "plan", "inner"), false);
	assert.equal(valid(draft, "build", endId()), true);
	assert.equal(valid(draft, "build", endId("scope")), false);
	assert.equal(valid(draft, startId(), endId()), false);
	assert.equal(valid(draft, startId("scope"), "inner"), true);
	assert.equal(valid(draft, startId("scope"), "plan"), false);
	assert.match(connectionProblem(draft, "plan", "inner") ?? "", /same scope/);

	const connected = connect(draft, "review", "plan", undefined);
	assert.equal(stageOf(connected, "review")?.to.at(-1)?.stage, "plan");
	assert.equal(connect(draft, "plan", "inner"), draft);
	assert.deepEqual(disconnect(connected, { source: "review", index: stageOf(connected, "review")!.to.length - 1 }), draft);
});

test("routes can be reordered, given conditions and disconnected; reconnect replaces an edge", () => {
	const draft = begin(factory());
	const withRoute = connect(draft, "build", "plan");
	assert.equal(stageOf(withRoute, "build")?.to.at(-1)?.stage, "plan");
	const list = stageOf(withRoute, "build")!.to;
	const reordered = moveRoute(withRoute, "build", list.length - 1, -1);
	assert.equal(stageOf(reordered, "build")?.to[0]?.stage, "plan");
	const conditional = { ...withRoute, stages: withRoute.stages.map((stage) => stage.name === "build" ? { ...stage, to: stage.to.map((edge, i) => i === stage.to.length - 1 ? { ...edge, when: "Always" } : edge) } : stage) };
	assert.equal(stageOf(conditional, "build")?.to.at(-1)?.when, "Always");

	const oldIndex = stageOf(draft, "build")!.to.length;
	const moved = connect(draft, "build", "end", { source: "build", index: oldIndex });
	// Reconnecting an edge that does not exist leaves the draft as it is.
	assert.equal(moved, draft);

	const renamed = rename(draft, "review", "check");
	const next = connect(renamed, "check", "plan", { source: "check", index: 0 });
	assert.equal(stageOf(next, "check")?.to[0]?.stage, "plan");
	assert.equal(stageOf(next, "check")?.to.some((edge) => edge.stage === "review"), false);
	assert.equal(stageOf(next, "check")?.to.at(-1)?.stage, "end");
});

test("duplicate copies a stage or scope with fresh names and keeps it a new stage", () => {
	const draft = begin(factory());
	const copied = duplicate(draft, "plan");
	const copy = copied.stages.find((stage) => stage.name === "plan-copy");
	assert.ok(copy);
	assert.equal(copy?.was, undefined);
	assert.equal(copy?.to[0]?.stage, "build");
	const copiedScope = duplicate(draft, "nest");
	const scopeCopy = copiedScope.stages.find((stage) => stage.name === "nest-copy");
	const leafCopy = copiedScope.stages.find((stage) => stage.name === "leaf-copy");
	assert.equal(scopeCopy?.was, undefined);
	assert.equal(leafCopy?.parent, "nest-copy");
	assert.equal(leafCopy?.to[0]?.stage, "end");
	assert.equal(duplicate(draft, "missing"), draft);
});

test("routes and gates remember which one they were, and copies and new ones do not", () => {
	const draft = begin(factory());
	const moved = moveRoute(draft, "review", 0, 1);
	assert.deepEqual(stageOf(moved, "review")!.to.map((route) => route.was), [1, 0]);
	const retargeted = connect(draft, "review", "plan", { source: "review", index: 0 });
	assert.equal(stageOf(retargeted, "review")!.to[0]!.was, 0, "the same route, led elsewhere");
	assert.equal(stageOf(connect(draft, "build", "plan"), "build")!.to.at(-1)!.was, undefined);
	assert.ok(stageOf(duplicate(draft, "review"), "review-copy")!.to.every((route) => route.was === undefined));
});

test("undo and redo walk draft history, and a new edit clears the redo branch", () => {
	let stack = history(begin(factory()));
	stack = push(stack, rename(stack.present, "plan", "shape"));
	stack = push(stack, remove(stack.present, "build"));
	assert.equal(stageOf(stack.present, "build"), undefined);
	stack = undo(stack);
	assert.equal(stageOf(stack.present, "build")?.name, "build");
	assert.equal(stageOf(stack.present, "shape")?.name, "shape");
	stack = undo(stack);
	assert.equal(stageOf(stack.present, "plan")?.name, "plan");
	stack = redo(stack);
	assert.equal(stageOf(stack.present, "shape")?.name, "shape");
	stack = push(stack, move(stack.present, "shape", "scope"));
	assert.equal(stack.future.length, 0);
	assert.equal(stageOf(stack.present, "shape")?.parent, "scope");
	assert.equal(undo(history(1)).present, 1);
	assert.equal(redo(history(1)).present, 1);
});

test("new stages get a name people keep", () => {
	const draft = begin(factory());
	const first = add(draft, "stage", "builder");
	assert.equal(first.stages.at(-1)?.name, "new-stage");
	const second = add(first, "split", "builder");
	assert.equal(second.stages.at(-1)?.name, "new-stage-2");
	const third = add(second, "branches", "builder");
	assert.equal(third.stages.at(-1)?.name, "new-stage-3");
});

test("schema problems become plain sentences for people", () => {
	const draft = add(begin(factory()), "stage", "builder");
	const issues = [
		{ severity: "error" as const, path: "factory.yaml", message: "/blueprint/stages/new-stage: must have required property 'prompt'" },
		{ severity: "error" as const, path: "factory.yaml", message: "/blueprint/stages/new-stage: must have required property 'start'" },
		{ severity: "error" as const, path: "factory.yaml", message: "/blueprint/stages/new-stage: must have required property 'stages'" },
		{ severity: "error" as const, path: "factory.yaml", message: "/blueprint/stages/new-stage/to: must be string" },
		{ severity: "error" as const, path: "factory.yaml", message: "/blueprint/stages/new-stage/to: must NOT have fewer than 1 items" },
	];
	const human = humanProblems(issues, draft);
	assert.deepEqual(
		human.map((item) => item.message),
		["“new-stage” has no prompt yet.", "“new-stage” is not connected to anything yet."],
	);
	assert.ok(human.every((item) => item.stage === "new-stage" && item.unfinished));
	const other = humanProblems(
		[{ severity: "error", path: "factory.yaml", message: 'stage "build": worker "ghost" does not exist' }],
		draft,
	);
	assert.equal(other[0]?.message, 'stage "build": worker "ghost" does not exist');
	assert.equal(other[0]?.stage, "build");
});

test("a route without a condition is named as that, not as a missing connection", () => {
	const draft = begin(factory());
	const source = draft.stages.find((stage) => stage.to.length > 0)!.name;
	const error = (message: string) => ({ severity: "error" as const, path: "factory.yaml", message });
	const human = humanProblems([error(`/blueprint/stages/${source}/to: must be string`), error(`/blueprint/stages/${source}/to/2: must have required property 'when'`)], draft);
	assert.equal(human.length, 1);
	assert.match(human[0]!.message, /has no condition yet/);
});

test("an invalid refresh keeps the last readable factory and an open draft keeps its baseline", () => {
	const base = factory();
	const next = { ...base, revision: "rev-2" };
	const valid = { factory: base, issues: [], files: ["factory.yaml"] };
	const broken = {
		issues: [{ severity: "error" as const, path: "factory.yaml", message: "Invalid factory" }],
		files: ["factory.yaml"],
	};
	assert.equal(keepValidView(valid, broken), valid);
	assert.equal(keepValidView(undefined, broken), undefined);
	assert.equal(keepValidView(valid, { factory: next, issues: [], files: [] })?.factory, next);
	assert.equal(nextBaseFactory(base, next, true), base);
	assert.equal(nextBaseFactory(base, next, false), next);
});

test("a save preview is pinned to the checked draft", () => {
	const checked = begin(factory());
	const pin = pinSave(checked, { issues: [], changes: [{ path: "stages/plan.md", kind: "delete" }] });
	const edited = push(history(checked), rename(checked, "plan", "shape")).present;
	assert.equal(pinMatches(pin, checked), true);
	assert.equal(pinMatches(pin, edited), false);
	assert.equal(pin.draft, checked);
	assert.deepEqual(pin.check.changes, [{ path: "stages/plan.md", kind: "delete" }]);
});
