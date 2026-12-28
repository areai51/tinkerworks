import { reviewComments } from "../prompts.ts";
import type { StageRun } from "../../contracts.ts";
import { scopeWorker, stageOf } from "../blueprint.ts";
import { rulesOf } from "../host.ts";
import { gateChoices, gatePrompt } from "../prompts.ts";
import { parseJson } from "../../text.ts";
import { scorersFor, startScoring } from "../score.ts";
import { markCommentsSent, refresh } from "./records.ts";
import { type At, base, GateAnswer, lineOf, type State, visitId } from "./state.ts";
import { ask, fail, go, openGate, reply, savePatch, type Turn } from "./turn.ts";

const openNamedGate = (turn: Turn, state: At<"gate" | "gateJudged">, stageRun: StageRun, gate: { name: string; prompt: string; outputs: string }) =>
	openGate(
		turn,
		state,
		{ name: gate.name, prompt: gate.prompt, outputs: gate.outputs, choices: gateChoices(gate.outputs), context: stageRun.output ?? "" },
		state.index,
	);

export async function gate(turn: Turn, state: At<"gate">) {
	const { host, tasks: { ScoreTask }, runtime, context, input, task, factory } = turn;
	const { store } = host;
	const stage = stageOf(factory.blueprint, state.stage);
	const id = visitId(input, state.visit);
	const gate = stage.gates[state.index];
	const stageRun = store.get("stageRun", id)!;
	if (!gate) {
		store.patch("stageRun", id, { status: "done", finishedAt: stageRun.finishedAt ?? Date.now() });
		const scorers = scorersFor(rulesOf(host, factory), id, stage);
		// Grades can do without the patch; the work must not fail over it.
		if (scorers.length > 0) await savePatch(host, state, lineOf(input)).catch((error: unknown) => runtime.report(error));
		const checkpoint: State = { ...base(state), phase: "route", junction: { at: "after", stage: stage.name } };
		// Scoring runs beside the work: it informs the improvement loop and never holds up a task.
		await runtime.commit(async (tx) => {
			await startScoring(tx, ScoreTask, scorers, { taskId: task.id, line: lineOf(input), stageRunId: id });
			return { status: "running", checkpoint };
		}, context);
		return;
	}
	if (gate.when === undefined) return openNamedGate(turn, state, stageRun, gate);
	await ask(
		turn,
		state,
		scopeWorker(factory.blueprint, stage),
		gatePrompt(gate, stageRun),
		{ ...base(state), phase: "gateJudged", stage: state.stage, attempt: state.attempt, index: state.index, tries: 1 },
	);
}

export async function gateJudged(turn: Turn, state: At<"gateJudged">) {
	const { host: { store }, input, factory } = turn;
	const stage = stageOf(factory.blueprint, state.stage);
	const id = visitId(input, state.visit);
	const answer = await reply(turn, state);
	const needed = "error" in answer ? undefined : parseJson(answer.text)?.needed;
	if (needed === false) {
		return go(turn, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: state.index + 1 });
	}
	// A judge that cannot say no clearly means a person looks.
	await openNamedGate(turn, state, store.get("stageRun", id)!, stage.gates[state.index]!);
}

export async function answered(turn: Turn, state: At<"answered">) {
	const { host: { store }, runtime, context, input, task } = turn;
	const id = visitId(input, state.visit);
	const signal = await runtime.readSignal(GateAnswer, state.gateId, context);
	const { text, commentIds, ...details } = signal?.kind === "value" ? signal.value : { text: "" };
	// Marking from the durable signal repairs a crash between delivering the answer and recording the markers.
	markCommentsSent(store, task.id, state.gateId, commentIds);
	const gate = store.get("gate", state.gateId)!;
	const now = gate.answeredAt ?? Date.now();
	store.put("gate", { ...gate, ...details, status: "answered", answer: text, answeredAt: now });
	const waitMs = store.list("gate", task.id).reduce((sum, other) => (other.stageRunId === id && other.answeredAt ? sum + other.answeredAt - other.openedAt : sum), 0);
	store.patch("stageRun", id, { waitMs, status: "working" });
	refresh(store, task.id);
	if (text.trim().toLowerCase() === "stop") return fail(turn, state, `Stopped by you at "${state.stage}" (${gate.name})`);
	if (state.index >= 0) return go(turn, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: state.index + 1 });
	const choice = text.trim().toLowerCase();
	if (gate.name === "checks" && choice === "accept") {
		return go(turn, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: 0 });
	}
	const failures = gate.name === "checks" ? `The checks said:\n\n${gate.context}\n\n` : "";
	const guidance = choice === "retry" ? "Try again with a different approach." : `The person in charge says: ${text}`;
	const note = `${failures}${guidance}${reviewComments(details.feedback)}\n\nContinue, then reply with your complete result.`;
	await go(turn, { ...base(state), phase: "work", stage: state.stage, attempt: state.attempt + 1, message: note });
}
