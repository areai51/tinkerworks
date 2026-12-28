import type { Context } from "@earendil-works/chord/context";
import { configure, type ConversationId, type Task as DurableTask, SubmissionSettled, UsageDoc } from "@earendil-works/pi-durable";
import type { Factory, Gate, Task } from "../../contracts.ts";
import type { SandboxRef } from "../../sandbox/types.ts";
import type { Step } from "../blueprint.ts";
import type { Host } from "../host.ts";
import { modelRef } from "../models.ts";
import { workerInstructions } from "../prompts.ts";
import { replyOf } from "../replies.ts";
import type { ScoreTask } from "../score.ts";
import { repositoryGuidance, workspacePatch } from "../workspace.ts";
import { own, refresh } from "./records.ts";
import { base, GateAnswer, type Input, lineOf, type Runtime, SeatDoc, type State, visitId, within } from "./state.ts";

const MAX_TURNS = 200;
/** How often a worker is asked again when its answer cannot be read. */
export const ASK_TRIES = 3;
export const PAUSE_POLL_MS = 2_000;

export type RunTask = DurableTask<Input, State, null, object>;

/** What one phase of one line of work has at hand. */
export type Turn = { host: Host; tasks: { RunTask: RunTask; ScoreTask: ScoreTask }; runtime: Runtime; context: Context; input: Input; task: Task; factory: Factory };

export const go = ({ runtime, context }: Turn, checkpoint: State) => runtime.commit(() => ({ status: "running", checkpoint }), context);

export const fail = (turn: Turn, state: State, error: string) => go(turn, { ...base(state), phase: "finish", error });

/** The conversation of a worker in this task, created on first use: stages of one worker share it. */
export const seat = async ({ runtime, context, factory, task }: Turn, name: string, sandbox: SandboxRef | undefined) => {
	const known = await runtime.memo<ConversationId>(`seat:${name}`, context);
	if (known !== undefined) return known;
	const worker = factory.workers[name];
	if (!worker) throw new Error(`The factory has no worker "${name}"`);
	let created: ConversationId | undefined;
	await runtime.commit(async (tx) => {
		const conversation = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
		created = conversation.id;
		await configure(tx, conversation.id, {
			model: modelRef(worker.model),
			...(worker.reasoningLevel && { thinkingLevel: worker.reasoningLevel as "low" }),
			instructions: workerInstructions(worker),
			maxTurns: MAX_TURNS,
		});
		const doc = await tx.doc(SeatDoc, conversation.id);
		doc.taskId = task.id;
		doc.worker = name;
		if (sandbox) doc.sandbox = sandbox;
		return undefined;
	}, context);
	return runtime.memo<ConversationId>(`seat:${name}`, created!, context);
};

/** Hands `content` to a worker and sleeps until it has answered; `next` runs then. Holds no process meanwhile. */
export const ask = async (turn: Turn, state: State, worker: string, content: string, next: State) => {
	const { runtime, context } = turn;
	const conversationId = await seat(turn, worker, state.sandbox);
	const conversation = await runtime.conversation(conversationId, context);
	if (!conversation) throw new Error(`Conversation ${conversationId} is gone`);
	if ((next.phase === "worked" || next.phase === "split") && state.bases && state.sandbox) {
		let guidance = await runtime.memo<string>("repository-guidance", context);
		if (guidance === undefined) {
			const env = await turn.host.sandboxEnv(state.sandbox, []);
			guidance = await runtime.memo<string>("repository-guidance", await repositoryGuidance(env, state.bases), context);
		}
		content += guidance;
	}
	const key = `answer-${state.seq}`;
	await conversation.submit(
		{ type: "input", content, requestId: `${runtime.taskId}:${key}`, notify: { taskId: runtime.taskId, key } },
		context,
	);
	const checkpoint = { ...next, seq: state.seq + 1 } as State;
	await runtime.commit(() => ({ status: "sleeping", signals: [SubmissionSettled.key(key)], checkpoint }), context);
	return conversationId;
};

/** Spend of all conversations of this line of work; the visit gets what was added since the last look. */
export const account = async ({ host, runtime, context, input, factory }: Turn, visit: number) => {
	const { store } = host;
	let costUsd = 0;
	let tokens = 0;
	for (const name of Object.keys(factory.workers)) {
		const id = await runtime.memo<ConversationId>(`seat:${name}`, context);
		if (id === undefined) continue;
		const usage = await host.harness().snapshot(UsageDoc, id, context);
		for (const model of Object.values(usage?.models ?? {})) {
			costUsd += model.cost.total;
			tokens += model.totalTokens;
		}
	}
	const id = visitId(input, visit);
	const others = own(store, input).filter((run) => run.id !== id);
	store.patch("stageRun", id, {
		costUsd: Math.max(0, costUsd - others.reduce((sum, run) => sum + run.costUsd, 0)),
		tokens: Math.max(0, tokens - others.reduce((sum, run) => sum + run.tokens, 0)),
	});
	store.put("spend", { id: lineOf(input), taskId: input.taskId, costUsd, tokens });
	const spent = store.list("spend", input.taskId);
	store.patch("task", input.taskId, { costUsd: spent.reduce((sum, line) => sum + line.costUsd, 0), tokens: spent.reduce((sum, line) => sum + line.tokens, 0) });
};

/** The answer to the submission the previous phase made, with its cost written down. */
export const reply = async (turn: Turn, state: State): Promise<{ text: string } | { error: string }> => {
	const { host, runtime, context } = turn;
	const signal = await runtime.readSignal(SubmissionSettled, `answer-${state.seq - 1}`, context);
	const settled = signal?.kind === "value" ? await replyOf(host.harness(), signal.value, context) : undefined;
	await account(turn, state.visit);
	if (!settled) return { error: "The worker's answer never arrived" };
	if ("text" in settled) return settled;
	const detail = settled.detail === undefined ? "" : `: ${JSON.stringify(settled.detail)}`;
	return { error: `The worker stopped without an answer (${settled.reason}${detail})` };
};

/** Records where the work goes and moves on to it. */
export const take = async (turn: Turn, state: State, step: Exclude<Step, { kind: "choose" }>, reason: string | undefined) => {
	const { host: { store }, input, factory } = turn;
	const target = step.kind === "end" ? "end" : step.stage.name;
	store.patch("stageRun", visitId(input, state.visit), { nextStage: target, ...(reason && { nextReason: reason }) });
	const { conflicts: _resolved, ...rest } = base(state);
	if (step.kind === "end") return go(turn, { ...rest, phase: "finish" });
	// After a parallel stage the numbers go on where its longest branch stopped.
	const reached = store.list("stageRun", input.taskId).reduce((max, run) => (within(run.branch, input.branch?.path) ? Math.max(max, run.visit) : max), state.visit);
	if (reached >= factory.settings.maxStageVisits) {
		return fail(turn, state, `Stopped after ${reached} stage visits: the work is going in circles`);
	}
	const next = { ...rest, visit: reached + 1, stage: target };
	return go(turn, step.kind === "fork" ? { ...next, phase: "fork" } : { ...next, phase: "work", attempt: 1 });
};

export const openGate = async (
	turn: Turn,
	state: Extract<State, { stage: string; attempt: number }>,
	gate: Pick<Gate, "name" | "prompt" | "outputs" | "choices" | "context">,
	index: number,
) => {
	const { host: { store }, runtime, context, input } = turn;
	const visit = visitId(input, state.visit);
	const id = `${visit}.gate-${state.seq}`;
	// The answer has to reach this branch, not the task that divided.
	if (input.branch) store.put("run", { id: lineOf(input), taskId: input.taskId, conversationId: runtime.conversationId as number, harnessTaskId: runtime.taskId as number });
	if (!store.get("gate", id)) {
		const hasPatch = await savePatch(turn.host, state, id).catch((error: unknown) => {
			runtime.report(error);
			return false;
		});
		store.put("gate", { ...gate, ...(hasPatch && { hasPatch }), id, taskId: input.taskId, stageRunId: visit, stage: state.stage, status: "open", openedAt: Date.now() });
	}
	store.patch("stageRun", visit, { status: "waiting" });
	refresh(store, input.taskId);
	const checkpoint: State = { ...base(state), seq: state.seq + 1, phase: "answered", stage: state.stage, attempt: state.attempt, index, gateId: id };
	await runtime.commit(() => ({ status: "sleeping", signals: [GateAnswer.key(id)], checkpoint }), context);
};

export const savePatch = async (host: Host, state: State, line: string) => {
	if (!state.sandbox || !state.bases) return;
	const env = await host.sandboxEnv(state.sandbox, []);
	const patch = await workspacePatch(env, state.bases);
	await host.savePatch(line, patch);
	return patch.length > 0;
};
