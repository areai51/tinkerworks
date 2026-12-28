import type { Gate, StageRun, StageSpec } from "../../contracts.ts";
import type { Store } from "../../store.ts";
import { type Input, visitId, within } from "./state.ts";

/** Visits a line of work knows about: its own and those that led to it. Branches beside it are none of its business. */
export const visible = (store: Store, input: Input) => store.list("stageRun", input.taskId).filter((run) => within(input.branch?.path, run.branch));
export const own = (store: Store, input: Input) => store.list("stageRun", input.taskId).filter((run) => run.branch === input.branch?.path);
export const answersFor = (store: Store, input: Input) => {
	const runs = store.list("stageRun", input.taskId);
	const related = new Set(runs.filter((run) => within(input.branch?.path, run.branch) || within(run.branch, input.branch?.path)).map((run) => run.id));
	return store.list("gate", input.taskId).filter((gate) => related.has(gate.stageRunId));
};

/** A task waits for the person only when none of its branches has work to do. */
export const refresh = (store: Store, taskId: string) => {
	const task = store.get("task", taskId);
	if (!task || task.finishedAt !== undefined) return;
	const busy = store.list("stageRun", taskId).some((run) => run.status === "working" || run.status === "checking");
	const status = !busy && store.list("gate", taskId).some((gate) => gate.status === "open") ? "waiting" : "running";
	if (task.status !== status) store.patch("task", taskId, { status });
};

/** The record of a stage visit, written when it starts and again on every further attempt. */
export const enter = (store: Store, input: Input, visit: number, stage: StageSpec, change: Partial<StageRun>) => {
	const id = visitId(input, visit);
	const { branch } = input;
	store.put("stageRun", {
		...(store.get("stageRun", id) ?? {
			id,
			taskId: input.taskId,
			visit,
			...(branch && { branch: branch.path, part: branch.part.title }),
			stage: stage.name,
			worker: stage.worker,
			startedAt: Date.now(),
			attempts: 1,
			waitMs: 0,
			costUsd: 0,
			tokens: 0,
		}),
		status: "working",
		...change,
	});
	// While branches are at work the task as a whole is at the stage that divided.
	if (!branch) store.patch("task", input.taskId, { stage: stage.name });
	refresh(store, input.taskId);
};

/** Marks the comments an answer carried as sent with its gate; doing it again changes nothing. */
export const markCommentsSent = (store: Store, taskId: string, gateId: string, commentIds: string[] | undefined) => {
	for (const id of new Set(commentIds ?? [])) {
		const comment = store.get("comment", id);
		if (comment && comment.taskId === taskId && comment.sentWith === undefined) store.patch("comment", id, { sentWith: gateId });
	}
};

export const cancelOpen = (store: Store, gates: Gate[]) => {
	for (const gate of gates) if (gate.status === "open") store.put("gate", { ...gate, status: "cancelled" });
};

/** Ends the records of a task that will not run again. */
export const close = (store: Store, taskId: string, status: "cancelled" | "failed", reason?: string) => {
	const now = Date.now();
	cancelOpen(store, store.list("gate", taskId));
	for (const run of store.list("stageRun", taskId)) {
		if (run.finishedAt === undefined) store.put("stageRun", { ...run, status, finishedAt: now });
	}
	store.patch("task", taskId, { status, finishedAt: now, ...(reason && { result: reason }) });
};
