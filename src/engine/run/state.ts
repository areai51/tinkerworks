import { defineDoc, defineSignal, type TaskId, type TaskRuntime } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { SandboxRef } from "../../sandbox/types.ts";
import type { Junction } from "../blueprint.ts";
import type { Conflict, Fork } from "../branches.ts";

export type Seat = { taskId?: string; worker?: string; sandbox?: SandboxRef };

/** Who sits in a conversation and which sandbox its tools reach. */
export const SeatDoc = defineDoc<Seat>({
	kind: "tw.seat",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	checkpointWhen: () => false,
	initial: () => ({}),
});

export const GateAnswer = defineSignal({
	name: "tw.gate-answer",
	version: 1,
	schema: obj({ text: str(), feedback: opt(str()), answeredBy: opt(obj({ id: str(), name: str() })), commentIds: opt(arr(str())) }),
});

/** Between what the branches reported and what the worker of the parallel stage did about the merged result. */
export const AFTER_MERGE = "\n\n### After merging\n";

/** One piece of a parallel stage. `start` names its first stage when the blueprint fixes the branches. */
export type Part = { title: string; prompt?: string; start?: string };

/** What a branch is told when it starts. It is a task of its own, owned by the one that divided. */
export type Branch = { path: string; scope: string; part: Part; others: string[]; sandbox: SandboxRef; bases: Record<string, string>; visit: number };
export type Input = { taskId: string; branch?: Branch };

/** Fields every phase carries. `seq` numbers submissions, so each has its own request id and signal key. */
export type Base = {
	sandbox?: SandboxRef;
	/** Commit each repository folder started from. */
	bases?: Record<string, string>;
	/** What the branches of the current parallel stage left for its worker to resolve. */
	conflicts?: Conflict[];
	visit: number;
	seq: number;
};
export type State = Base &
	(
		| { phase: "prepare" }
		| { phase: "route"; junction: Junction }
		| { phase: "routed"; junction: Junction; tries: number }
		| { phase: "fork"; stage: string }
		| { phase: "split"; stage: string; tries: number }
		| { phase: "spread"; stage: string; parts: Part[] }
		| { phase: "join"; stage: string; parts: Part[]; fork: Fork; tasks: TaskId<null>[] }
		| { phase: "work"; stage: string; attempt: number; message?: string }
		| { phase: "worked"; stage: string; attempt: number }
		| { phase: "check"; stage: string; attempt: number }
		| { phase: "gate"; stage: string; attempt: number; index: number }
		| { phase: "gateJudged"; stage: string; attempt: number; index: number; tries: number }
		| { phase: "answered"; stage: string; attempt: number; index: number; gateId: string }
		| { phase: "finish"; error?: string }
	);
/** The state in phase `P`. */
export type At<P extends State["phase"]> = Extract<State, { phase: P }>;

export type Runtime = TaskRuntime<Input, State, null, object>;

/** Id of the line of work this is: the task, or one branch of it. */
export const lineOf = ({ taskId, branch }: Input) => (branch ? `${taskId}.${branch.path}` : taskId);
export const branchPath = (parent: Branch | undefined, visit: number, index: number) => `${parent ? `${parent.path}.` : ""}${visit}-${index + 1}`;
export const visitId = (input: Input, visit: number) => `${lineOf(input)}.${visit}`;
export const within = (path: string | undefined, outer: string | undefined) => outer === undefined || path === outer || path?.startsWith(`${outer}.`) === true;

export const base = (state: State): Base => ({ visit: state.visit, seq: state.seq, ...(state.sandbox && { sandbox: state.sandbox }), ...(state.bases && { bases: state.bases }), ...(state.conflicts && { conflicts: state.conflicts }) });
