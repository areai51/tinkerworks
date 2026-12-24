import type { StageRun } from "../../contracts.ts";
import { clip } from "../../text.ts";
import type { Conflict } from "../branches.ts";
import { rulesOf } from "../host.ts";
import { retire, strand, strandUnmerged } from "../machine.ts";
import { scorersFor, startScoring } from "../score.ts";
import { mergeKeeping } from "./parallel.ts";
import { cancelOpen, close, own, refresh } from "./records.ts";
import type { At, State } from "./state.ts";
import { account, type Turn } from "./turn.ts";

const cancelGates = ({ host: { store }, input }: Turn) => {
	const visits = new Set(own(store, input).map((run) => run.id));
	cancelOpen(store, store.list("gate", input.taskId).filter((gate) => visits.has(gate.stageRunId)));
};

/** Says which files hold only one side, or markers, when a task stops before they were put right. */
const clashes = (conflicts: Conflict[]) => (conflicts.length > 0 ? `The parts clashed in these files: ${filesOf(conflicts)}` : undefined);
const filesOf = (conflicts: Conflict[]) => clip([...new Set(conflicts.map((conflict) => conflict.file))].join(", "), 2_000);

/** For a line of work that stops with its clashes unresolved: a side that was not saved is only on the machine. */
const strandUnsaved = ({ host: { store }, input }: Turn, conflicts: Conflict[] = []) => {
	const unsaved = conflicts.filter((conflict) => conflict.unsaved);
	if (unsaved.length > 0) strand(store, input.taskId, `One side of the clash in ${filesOf(unsaved)} could not be saved`);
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

/** Releases the sandbox, closes the records of the task and starts the grading of the whole of it. */
async function endTask(turn: Turn, reason: string | undefined, last: StageRun | undefined) {
	const { host, tasks: { ScoreTask }, runtime, context, task, factory } = turn;
	const { store } = host;
	const error = (await retire(host, task.id, { reason, report: (failure) => runtime.report(failure), tidy: !reason })) ?? reason;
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
	if (state.error) strandUnsaved(turn, state.conflicts);
	const clashed = state.error ? clashes(state.conflicts ?? []) : undefined;
	const error = clashed ? `${state.error}\n${clashed}` : state.error;
	const last = own(store, input).at(-1);
	if (error && last && last.status !== "done") store.patch("stageRun", last.id, { status: "failed", finishedAt: Date.now() });
	if (input.branch) return endBranch(turn, error);
	await endTask(turn, error, last);
}

async function abortBranch(turn: Turn, state: State) {
	const { host: { store }, runtime, context, input } = turn;
	// Its own branches are done by now, as abort runs bottom-up; their work goes into its copy before that is merged.
	strandUnsaved(turn, state.phase === "join" ? await mergeKeeping(turn, state) : state.conflicts);
	cancelGates(turn);
	for (const visit of own(store, input)) {
		if (visit.finishedAt === undefined) store.put("stageRun", { ...visit, status: "cancelled", finishedAt: Date.now() });
	}
	await account(turn, state.visit).catch((error: unknown) => runtime.report(error));
	return runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
}

export async function abort(turn: Turn, state: State) {
	const { host, runtime, context, input, task, factory } = turn;
	const { store } = host;
	if (input.branch) return abortBranch(turn, state);
	const report = (error: unknown) => runtime.report(error);
	// Before `close`, which ends the visits that show it. Those of the task itself are merged below.
	strandUnmerged(store, task.id, store.list("stageRun", task.id).filter((visit) => visit.branch !== undefined));
	close(store, task.id, "cancelled");
	await account(turn, state.visit).catch(report);
	const conflicts = state.phase === "join" ? await mergeKeeping(turn, state) : (state.conflicts ?? []);
	strandUnsaved(turn, conflicts);
	if (state.phase === "prepare" && !store.get("run", task.id)?.sandbox) {
		// One may have been created without being recorded; the same key finds it.
		const runner = factory.runners[factory.workers[factory.blueprint.worker]?.runner ?? ""];
		if (runner) await host.createSandbox(task.id, runner).then(host.releaseSandbox).catch(report);
	} else {
		const reason = clashes(conflicts);
		const kept = await retire(host, task.id, { reason, report });
		// Also clears what an earlier run of this handler said about a machine it has since let go.
		store.patch("task", task.id, { result: kept ?? reason });
	}
	await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
}
