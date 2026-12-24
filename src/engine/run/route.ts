import { message } from "../../errors.ts";
import type { SandboxRef } from "../../sandbox/types.ts";
import { follow, type Junction, resolve } from "../blueprint.ts";
import { routePrompt } from "../prompts.ts";
import { parseJson } from "../../text.ts";
import { prepareWorkspace } from "../workspace.ts";
import { type At, base, type State, visitId } from "./state.ts";
import { ask, ASK_TRIES, fail, go, reply, take, type Turn } from "./turn.ts";

const record = ({ host, runtime, task }: Turn, found: { sandbox: SandboxRef; bases?: Record<string, string> }) =>
	host.store.put("run", { id: task.id, taskId: task.id, conversationId: runtime.conversationId as number, harnessTaskId: runtime.taskId as number, ...found });

export async function prepare(turn: Turn, state: At<"prepare">) {
	const { host, runtime, input, task, factory } = turn;
	const { branch } = input;
	if (branch) {
		const begun: State = { ...state, sandbox: branch.sandbox, bases: branch.bases, visit: branch.visit };
		const junction: Junction = { at: "start", stage: branch.scope };
		const step = branch.part.start === undefined ? resolve(factory.blueprint, junction) : follow(factory.blueprint, junction, branch.part.start);
		if (step.kind === "choose") return go(turn, { ...base(begun), phase: "route", junction: step.junction });
		return take(turn, begun, step, undefined);
	}
	let sandbox: SandboxRef | undefined;
	let bases: Record<string, string>;
	try {
		const foreman = factory.workers[factory.blueprint.worker]!;
		const runner = foreman.runner === undefined ? undefined : factory.runners[foreman.runner];
		if (!runner) throw new Error("The foreman has no runner, so there is nowhere to work");
		sandbox = await host.createSandbox(task.id, runner);
		record(turn, { sandbox });
		const secrets = [...new Set(Object.values(factory.workers).flatMap((worker) => worker.secrets))];
		const token = secrets.includes("GITHUB_TOKEN") && host.hasSecret("GITHUB_TOKEN");
		const env = await host.sandboxEnv(sandbox, []);
		const cloneEnv = token ? await host.sandboxEnv(sandbox, ["GITHUB_TOKEN"]) : env;
		bases = await prepareWorkspace(env, cloneEnv, factory.repositories, runner.setupCommands, token);
	} catch (error) {
		if (runtime.signal.aborted) throw error;
		return fail(turn, { ...state, ...(sandbox && { sandbox }) }, `Could not prepare the workspace: ${message(error)}`);
	}
	record(turn, { sandbox, bases });
	const ready: State = { ...state, sandbox, bases };
	if (task.entryStage === undefined) return go(turn, { ...base(ready), phase: "route", junction: { at: "start" } });
	const step = follow(factory.blueprint, { at: "start" }, task.entryStage);
	if (step.kind === "choose") return go(turn, { ...base(ready), phase: "route", junction: step.junction });
	await take(turn, ready, step, undefined);
}

export async function route(turn: Turn, state: At<"route">) {
	const { host: { store }, input, task, factory } = turn;
	const step = resolve(factory.blueprint, state.junction);
	if (step.kind !== "choose") return take(turn, state, step, undefined);
	const last = store.get("stageRun", visitId(input, state.visit));
	const gates = last ? store.list("gate", task.id).filter((gate) => gate.stageRunId === last.id && gate.status === "answered") : [];
	const prompt = routePrompt(task, last, gates, step.edges);
	await ask(turn, state, step.judge, prompt, { ...base(state), phase: "routed", junction: step.junction, tries: 1 });
}

export async function routed(turn: Turn, state: At<"routed">) {
	const { factory } = turn;
	const step = resolve(factory.blueprint, state.junction);
	if (step.kind !== "choose") return take(turn, state, step, undefined);
	const answer = await reply(turn, state);
	if ("error" in answer) return fail(turn, state, answer.error);
	const choice = parseJson(answer.text);
	if (typeof choice?.to !== "string" || !step.edges.some((edge) => edge.stage === choice.to)) {
		if (state.tries >= ASK_TRIES) return fail(turn, state, `${step.judge} did not choose one of the next stages`);
		const retry = `That was not one of the choices. Reply with only {"to": "...", "why": "..."} where "to" is one of: ${step.edges.map((edge) => edge.stage).join(", ")}.`;
		await ask(turn, state, step.judge, retry, { ...state, tries: state.tries + 1 });
		return;
	}
	const next = follow(factory.blueprint, step.junction, choice.to);
	const reason = typeof choice.why === "string" ? choice.why : undefined;
	// The chosen edge may lead into a nested scope that has a choice of its own.
	if (next.kind === "choose") return go(turn, { ...base(state), phase: "route", junction: next.junction });
	return take(turn, state, next, reason);
}
