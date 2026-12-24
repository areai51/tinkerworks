import type { StageRun } from "../../contracts.ts";
import { message } from "../../errors.ts";
import type { SandboxRef } from "../../sandbox/types.ts";
import { rulesOf } from "../host.ts";
import { scorersFor, startScoring } from "../score.ts";
import { must } from "../workspace.ts";
import { merge, mergeAgain } from "./parallel.ts";
import { cancelOpen, close, own, refresh } from "./records.ts";
import type { At, State } from "./state.ts";
import { account, go, savePatch, type Turn } from "./turn.ts";

const cancelGates = ({ host: { store }, input }: Turn) => {
	const visits = new Set(own(store, input).map((run) => run.id));
	cancelOpen(store, store.list("gate", input.taskId).filter((gate) => visits.has(gate.stageRunId)));
};

/** A branch only ends its own records. Its files stay where they are: the task that divided merges them. */
function endBranch(turn: Turn, error: string | undefined) {
	const { host: { store }, runtime, context, task } = turn;
	cancelGates(turn);
	refresh(store, task.id);
	return runtime.commit(
		() => ({ status: "terminal", outcome: error ? { status: "failed", error: { message: error } } : { status: "completed", result: null } }),
		context,
	);
}

/** Takes the work out of the sandbox. A checkpoint follows either way, so this phase runs again. */
async function collect(turn: Turn, state: At<"finish">, sandbox: SandboxRef) {
	const { host, task } = turn;
	try {
		// Before the first stage there is no work to keep.
		if (state.visit > 0) await savePatch(host, state, task.id);
	} catch (failure) {
		// The sandbox stays, because it holds the only copy of the work.
		const { sandbox: _kept, ...rest } = state;
		const lost = `The work could not be collected. It is still in the ${sandbox.provider} sandbox ${sandbox.id}: ${message(failure)}`;
		return go(turn, { ...rest, error: state.error ? `${state.error}\n${lost}` : lost });
	}
	// Stored before the sandbox goes, so a crash in between does not look for work in a sandbox that is gone.
	return go(turn, { ...state, collected: true });
}

/** Releases the sandbox, closes the records of the task and starts the grading of the whole of it. */
async function endTask(turn: Turn, state: At<"finish">, last: StageRun | undefined) {
	const { host, tasks: { ScoreTask }, runtime, context, task, factory } = turn;
	const { store } = host;
	const { error, sandbox } = state;
	// The copies of the last parallel stage. After a failure they may hold the only trace of a part.
	if (sandbox && !error) {
		await must(await host.sandboxEnv(sandbox, []), ["rm", "-rf", `${sandbox.cwd}.branches`], 300).catch((failure: unknown) => runtime.report(failure));
	}
	if (sandbox) await host.releaseSandbox(sandbox).catch((failure: unknown) => runtime.report(failure));
	cancelOpen(store, store.list("gate", task.id));
	store.patch("task", task.id, { status: error ? "failed" : "done", result: error ?? last?.output ?? "", finishedAt: Date.now() });
	const scorers = error ? [] : scorersFor(rulesOf(host, factory), task.id);
	await runtime.commit(async (tx) => {
		await startScoring(tx, ScoreTask, scorers, { taskId: task.id, line: task.id });
		return { status: "terminal", outcome: { status: "completed", result: null } };
	}, context);
}

export async function finish(turn: Turn, state: At<"finish">) {
	const { host: { store }, input } = turn;
	const { error, sandbox } = state;
	const last = own(store, input).at(-1);
	// A branch without its machine could not merge: see `join`.
	if (error && last && last.status !== "done" && !(input.branch && !sandbox)) store.patch("stageRun", last.id, { status: "failed", finishedAt: Date.now() });
	if (input.branch) return endBranch(turn, error);
	if (sandbox && !state.collected) return collect(turn, state, sandbox);
	await endTask(turn, state, last);
}

async function abortBranch(turn: Turn, state: State) {
	const { host, runtime, context, input } = turn;
	const { store } = host;
	const report = (error: unknown) => runtime.report(error);
	// Its own branches are done by now, as abort runs bottom-up; their work goes into its copy before that is merged.
	// Without its machine it could not merge its own parts before: see `strand`.
	let unmerged = !state.sandbox;
	if (state.phase === "join") {
		await mergeAgain(host, runtime, state).catch((error: unknown) => {
			unmerged = true;
			report(error);
		});
	}
	cancelGates(turn);
	for (const visit of own(store, input)) {
		if (visit.finishedAt === undefined && !(unmerged && visit.status === "branching")) store.put("stageRun", { ...visit, status: "cancelled", finishedAt: Date.now() });
	}
	await account(turn, state.visit).catch(report);
	return runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
}

/**
 * Collects the work of a cancelled task and releases its sandbox. Where the work cannot be brought together or out, the
 * machine stays and the task says where it is. `stranded`: a branch could not merge its own parts.
 */
async function clearUp(turn: Turn, state: State, sandbox: SandboxRef, stranded: boolean) {
	const { host, runtime, task } = turn;
	const { store } = host;
	let lost: string | undefined;
	const keep = (why: string) => (error: unknown) => {
		runtime.report(error);
		lost = `${why}: ${message(error)}`;
	};
	if (state.phase === "join") await merge(host, state).catch(keep(`Could not merge the branches, whose copies are in ${state.fork.root}`));
	if (stranded) lost ??= "A part could not merge its own parts";
	if (lost === undefined && state.visit > 0 && !(state.phase === "finish" && state.collected)) {
		await savePatch(host, state, task.id).catch(keep("The work could not be collected"));
	}
	if (lost === undefined) return host.releaseSandbox(sandbox).catch((error: unknown) => runtime.report(error));
	// The machine holds the only copy of the work.
	store.patch("run", task.id, { sandbox: undefined });
	store.patch("task", task.id, { result: `${lost}\nIt is still in the ${sandbox.provider} sandbox ${sandbox.id}` });
}

export async function abort(turn: Turn, state: State) {
	const { host, runtime, context, input, task, factory } = turn;
	const { store } = host;
	if (input.branch) return abortBranch(turn, state);
	// Looked at before `close`, which ends the visits that say a branch could not merge. The run record without its
	// machine says so again if this phase is repeated.
	const stranded =
		state.sandbox !== undefined &&
		(!store.get("run", task.id)?.sandbox || store.list("stageRun", task.id).some((visit) => visit.branch !== undefined && visit.status === "branching"));
	if (stranded) store.patch("run", task.id, { sandbox: undefined });
	close(store, task.id, "cancelled");
	await account(turn, state.visit).catch((error: unknown) => runtime.report(error));
	if (state.sandbox) await clearUp(turn, state, state.sandbox, stranded);
	else if (state.phase === "prepare") {
		// One may have been created without being recorded; the same key finds it.
		const runner = factory.runners[factory.workers[factory.blueprint.worker]?.runner ?? ""];
		if (runner) await host.createSandbox(task.id, runner).then(host.releaseSandbox).catch((error: unknown) => runtime.report(error));
	}
	await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
}
