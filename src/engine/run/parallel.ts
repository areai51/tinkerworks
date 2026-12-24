import type { TaskId } from "@earendil-works/pi-durable";
import { message } from "../../errors.ts";
import { stageOf } from "../blueprint.ts";
import { type Conflict, type Fork, forkWorkspace, mergeBranches } from "../branches.ts";
import type { Host } from "../host.ts";
import { clip, partsOf, splitPrompt } from "../prompts.ts";
import { answersFor, cancelOpen, enter, refresh, visible } from "./records.ts";
import { type At, base, type Branch, branchPath, type Runtime, visitId, within } from "./state.ts";
import { ask, ASK_TRIES, fail, go, PAUSE_POLL_MS, reply, seat, strand, type Turn } from "./turn.ts";

const MERGE_TRIES = 3;

/** Merges the branches; also used when the task ends early, so that finished pieces are not lost. */
export const merge = async (host: Host, state: At<"join">) => {
	const sandbox = state.sandbox!;
	return mergeBranches(await host.sandboxEnv(sandbox, []), sandbox.cwd, state.fork, async (cwd) => host.sandboxEnv({ ...sandbox, cwd }, []));
};

/** A merge starts over each time, so a passing fault of the machine or its connection costs nothing. */
export const mergeAgain = async (host: Host, runtime: Runtime, state: At<"join">) => {
	for (let tries = 1; ; tries++) {
		try {
			return await merge(host, state);
		} catch (error) {
			if (runtime.signal.aborted || tries === MERGE_TRIES) throw error;
		}
	}
};

/** Enters a parallel stage: works out the pieces. */
export async function fork(turn: Turn, state: At<"fork">) {
	const { host, runtime, context, input, task, factory } = turn;
	const { store } = host;
	if (host.paused()) return runtime.sleepUntil(runtime.now() + PAUSE_POLL_MS, state, context);
	const stage = stageOf(factory.blueprint, state.stage);
	if (stage.parallel?.mode !== "split") {
		enter(store, input, state.visit, stage, {});
		const parts = stage.start!.map((edge) => ({ title: factory.blueprint.stages[edge.stage]!.displayName ?? edge.stage, start: edge.stage }));
		return go(turn, { ...base(state), phase: "spread", stage: stage.name, parts });
	}
	const earlier = visible(store, input).filter((other) => other.id !== visitId(input, state.visit));
	const conversationId = await seat(turn, stage.worker, state.sandbox);
	enter(store, input, state.visit, stage, { conversationId: String(conversationId) });
	const content = splitPrompt(stage, stage.parallel.maxParts, task, earlier, answersFor(store, input), input.branch);
	await ask(turn, state, stage.worker, content, { ...base(state), phase: "split", stage: stage.name, tries: 1 });
}

export async function split(turn: Turn, state: At<"split">) {
	const stage = stageOf(turn.factory.blueprint, state.stage);
	const max = stage.parallel?.mode === "split" ? stage.parallel.maxParts : 1;
	const answer = await reply(turn, state);
	if ("error" in answer) return fail(turn, state, answer.error);
	const parts = partsOf(answer.text, max);
	if (parts) return go(turn, { ...base(state), phase: "spread", stage: stage.name, parts });
	if (state.tries >= ASK_TRIES) return fail(turn, state, `${stage.worker} did not divide the work into parts: ${clip(answer.text, 500)}`);
	const retry = `That could not be read. Reply with only {"parts": [{"title": "...", "prompt": "..."}]}, with 1 to ${max} parts.`;
	await ask(turn, state, stage.worker, retry, { ...state, tries: state.tries + 1 });
}

/** Gives every branch its copy of the workspace, starts them all, and sleeps until they are done. */
export async function spread(turn: Turn, state: At<"spread">) {
	const { host, tasks: { RunTask }, runtime, context, input, task } = turn;
	const { sandbox, bases, parts } = state;
	if (!sandbox || !bases) return fail(turn, state, "There is no workspace to divide");
	let fork: Fork;
	try {
		fork = await forkWorkspace(await host.sandboxEnv(sandbox, []), sandbox.cwd, bases, `${sandbox.cwd}.branches/${state.visit}`, parts.length);
	} catch (error) {
		if (runtime.signal.aborted) throw error;
		return fail(turn, state, `Could not copy the workspace for the branches: ${message(error)}`);
	}
	host.store.patch("stageRun", visitId(input, state.visit), { status: "branching" });
	await runtime.commit(async (tx) => {
		const tasks: TaskId<null>[] = [];
		for (const [index, part] of parts.entries()) {
			const branch: Branch = {
				path: branchPath(input.branch, state.visit, index),
				scope: state.stage,
				part,
				others: parts.filter((other) => other !== part).map((other) => other.title),
				sandbox: { ...sandbox, cwd: fork.copies[index]! },
				bases,
				visit: state.visit,
			};
			tasks.push(await tx.createTask(RunTask, { taskId: task.id, branch }, { ownership: { kind: "task", taskId: runtime.taskId } }));
		}
		// One that fails ends the task, as a failed stage does, so the others need not go on.
		return { status: "waiting", on: tasks, policy: "failFast", checkpoint: { ...base(state), phase: "join", stage: state.stage, parts, fork, tasks } };
	}, context);
}

type Outcomes = Awaited<ReturnType<Runtime["outcomes"]>>;

/** What each branch last reported, under its title. */
function reportsOf({ host: { store }, input, task }: Turn, state: At<"join">, paths: string[]): string {
	const runs = store.list("stageRun", task.id);
	const reports = state.parts.map(
		(part, index) => `### ${part.title}\n${runs.filter((visit) => visit.branch === paths[index] && visit.output !== undefined).at(-1)?.output ?? "(no result)"}`,
	);
	return reports.join("\n\n");
}

/**
 * Ends the records of a branch that died without ending them. Says whether one is still "branching": it has copies
 * nobody has merged.
 */
function endBranches({ host: { store }, task }: Turn, paths: string[], outcomes: Outcomes): boolean {
	let stranded = false;
	for (const [index, path] of paths.entries()) {
		const inside = store.list("stageRun", task.id).filter((visit) => within(visit.branch, path));
		stranded ||= inside.some((visit) => visit.status === "branching");
		const status = outcomes[index]!.status === "aborted" ? "cancelled" : "failed";
		for (const visit of inside) {
			if (visit.finishedAt === undefined) store.put("stageRun", { ...visit, status, finishedAt: Date.now() });
			cancelOpen(store, store.list("gate", task.id).filter((gate) => gate.stageRunId === visit.id));
		}
	}
	return stranded;
}

/** Why the stage failed, if one of its branches did. */
function failureOf(state: At<"join">, outcomes: Outcomes): string | undefined {
	// The cause is the branch that broke, not one that was stopped because of it.
	const broken = outcomes.findIndex((outcome) => outcome.status !== "completed" && outcome.status !== "aborted");
	const failed = broken !== -1 ? broken : outcomes.findIndex((outcome) => outcome.status !== "completed");
	if (failed === -1) return undefined;
	const outcome = outcomes[failed]!;
	const reason = "error" in outcome && outcome.error ? outcome.error.message : outcome.status === "orphaned" ? outcome.reason : "it was stopped";
	return `The part "${state.parts[failed]!.title}" failed: ${reason}`;
}

export async function join(turn: Turn, state: At<"join">) {
	const { host, runtime, context, input, task } = turn;
	const { store } = host;
	const outcomes = await runtime.outcomes(state.tasks, context);
	let conflicts: Conflict[];
	try {
		// Also when a branch failed: the patch then holds what the others got done.
		conflicts = await mergeAgain(host, runtime, state);
	} catch (error) {
		if (runtime.signal.aborted) throw error;
		return strand(turn, state, `Could not merge the branches, whose copies are in ${state.fork.root}: ${message(error)}`);
	}
	const paths = state.parts.map((_part, index) => branchPath(input.branch, state.visit, index));
	const reports = reportsOf(turn, state, paths);
	const stranded = endBranches(turn, paths, outcomes);
	// A stranded branch stays "branching", which tells the task that divided it.
	if (!stranded || !input.branch) store.patch("stageRun", visitId(input, state.visit), { status: "checking", output: reports });
	refresh(store, task.id);
	const failure = failureOf(state, outcomes);
	if (stranded) return strand(turn, state, failure ?? "A part could not merge its own parts");
	if (failure !== undefined) return fail(turn, state, failure);
	await go(turn, { ...base(state), ...(conflicts.length > 0 && { conflicts }), phase: "check", stage: state.stage, attempt: 1 });
}
