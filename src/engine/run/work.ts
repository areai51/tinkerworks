import type { CheckResult, Validator } from "../../contracts.ts";
import { stageOf } from "../blueprint.ts";
import { markedFiles } from "../branches.ts";
import { rulesOf } from "../host.ts";
import { blockedReason, conflictReport, fixPrompt, stagePrompt } from "../prompts.ts";
import { runValidator } from "../validators.ts";
import { answersFor, enter, visible } from "./records.ts";
import { AFTER_MERGE, type At, base, visitId } from "./state.ts";
import { ask, fail, go, openGate, PAUSE_POLL_MS, reply, seat, type Turn } from "./turn.ts";

export async function work(turn: Turn, state: At<"work">) {
	const { host, runtime, context, input, task, factory } = turn;
	const { store } = host;
	if (host.paused()) return runtime.sleepUntil(runtime.now() + PAUSE_POLL_MS, state, context);
	const stage = stageOf(factory.blueprint, state.stage);
	const id = visitId(input, state.visit);
	const runs = visible(store, input);
	const earlier = runs.filter((other) => other.id !== id);
	const conversationId = await seat(turn, stage.worker, state.sandbox);
	enter(store, input, state.visit, stage, { conversationId: String(conversationId), attempts: state.attempt });
	const { branch } = input;
	// The worker of a parallel stage may not have been asked anything yet, so it gets the whole picture.
	const content =
		stage.parallel && state.message !== undefined
			? stagePrompt({ ...stage, prompt: state.message }, task, runs, answersFor(store, input), branch)
			: (state.message ?? stagePrompt(stage, task, earlier, answersFor(store, input), branch));
	await ask(turn, state, stage.worker, content, { ...base(state), phase: "worked", stage: stage.name, attempt: state.attempt });
}

export async function worked(turn: Turn, state: At<"worked">) {
	const { host: { store }, input, factory } = turn;
	const stage = stageOf(factory.blueprint, state.stage);
	const id = visitId(input, state.visit);
	const answer = await reply(turn, state);
	if ("error" in answer) return fail(turn, state, answer.error);
	const reports = stage.parallel && store.get("stageRun", id)?.output?.split(AFTER_MERGE)[0];
	store.patch("stageRun", id, { output: reports ? `${reports}${AFTER_MERGE}${answer.text}` : answer.text, status: "checking" });
	const reason = blockedReason(answer.text);
	if (reason !== undefined) {
		return openGate(
			turn,
			state,
			{
				name: "blocked",
				prompt: `${stage.worker} cannot go on: ${reason}`,
				outputs: "Guidance for the worker, or 'stop' to end the task.",
				choices: ["stop"],
				context: answer.text,
			},
			-1,
		);
	}
	await go(turn, { ...base(state), phase: "check", stage: state.stage, attempt: state.attempt });
}

/** Branches that changed the same lines are a failed check like any other: sent back to the stage's worker, then to a person. */
const mergeCheck = async ({ host, task }: Turn, state: At<"check">, id: string): Promise<CheckResult[]> => {
	if (!state.conflicts?.length || !state.sandbox) return [];
	const started = Date.now();
	const files = state.conflicts.map((conflict) => conflict.file);
	let result: Pick<CheckResult, "outcome" | "output">;
	try {
		const env = await host.sandboxEnv(state.sandbox, []);
		// A deleted or binary file holds no markers, so the first look always sends the work back.
		const left = state.attempt === 1 ? files : await markedFiles(env, files);
		const report = () => conflictReport(state.conflicts!.filter((conflict) => left.includes(conflict.file)), `${state.sandbox!.cwd}.branches/${state.visit}`);
		result = left.length > 0 ? { outcome: "fail", output: report() } : { outcome: "pass", output: "" };
	} catch (error) {
		result = { outcome: "error", output: String(error) };
	}
	return [
		host.store.put("check", {
			id: `${id}.${state.attempt}.merge conflicts`,
			taskId: task.id,
			stageRunId: id,
			stage: state.stage,
			validator: "merge conflicts",
			mode: "blocking",
			attempt: state.attempt,
			...result,
			durationMs: Date.now() - started,
			at: Date.now(),
		}),
	];
};

const runChecks = async ({ host, task }: Turn, validators: Validator[], state: At<"check">, id: string): Promise<CheckResult[]> => {
	if (validators.length === 0 || !state.sandbox) return [];
	const env = await host.sandboxEnv(state.sandbox, []);
	const results: CheckResult[] = [];
	for (const validator of validators) {
		results.push(
			host.store.put("check", {
				id: `${id}.${state.attempt}.${validator.slug}`,
				taskId: task.id,
				stageRunId: id,
				stage: state.stage,
				validator: validator.slug,
				mode: validator.mode,
				attempt: state.attempt,
				...(await runValidator(env, validator, state.sandbox.cwd)),
				at: Date.now(),
			}),
		);
	}
	return results;
};

export async function check(turn: Turn, state: At<"check">) {
	const { host, input, factory } = turn;
	const id = visitId(input, state.visit);
	const validators = Object.values(rulesOf(host, factory).validators).filter(
		(validator) => validator.mode !== "off" && validator.stages.includes(state.stage),
	);
	const results = [...(await mergeCheck(turn, state, id)), ...(await runChecks(turn, validators, state, id))];
	// Fails closed: a blocking check that could not run stops the work just like one that failed.
	const failures = results.filter((result) => result.mode === "blocking" && result.outcome !== "pass");
	if (failures.length === 0) return go(turn, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: 0 });
	if (state.attempt < factory.settings.maxFixAttempts && failures.some((failure) => failure.outcome === "fail")) {
		return go(turn, { ...base(state), phase: "work", stage: state.stage, attempt: state.attempt + 1, message: fixPrompt(failures) });
	}
	const broken = failures.every((failure) => failure.outcome === "error");
	await openGate(
		turn,
		state,
		{
			name: "checks",
			prompt: broken
				? `Blocking checks could not run after "${state.stage}". Accept the work without them?`
				: `Blocking checks still fail after ${state.attempt} attempts at "${state.stage}". What now?`,
			outputs: "'retry' for another attempt, 'accept' to go on anyway, 'stop' to end the task, or guidance for the worker.",
			choices: ["retry", "accept", "stop"],
			context: failures.map((failure) => `## ${failure.validator} (${failure.outcome})\n${failure.output}`).join("\n\n"),
		},
		-1,
	);
}
