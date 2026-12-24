import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	configure,
	type ConversationId,
	defineDoc,
	defineSignal,
	defineTask,
	type Harness,
	SubmissionSettled,
	type TaskId,
	type TaskRuntime,
	UsageDoc,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { obj, str } from "@earendil-works/pi-schema";
import type { CheckResult, Factory, Gate, Runner, Score, Scorer, StageRun, StageSpec, Task, Validator } from "../contracts.ts";
import type { SandboxRef } from "../sandbox/types.ts";
import type { Store } from "../store.ts";
import { type Conflict, type Fork, forkWorkspace, markedFiles, mergeBranches } from "./branches.ts";
import { follow, type Junction, resolve, scopeWorker, stageOf, type Step } from "./blueprint.ts";
import { modelRef } from "./models.ts";
import {
	blockedReason,
	clip,
	conflictReport,
	fixPrompt,
	gateChoices,
	gatePrompt,
	parseJson,
	routePrompt,
	partsOf,
	scorePrompt,
	splitPrompt,
	stagePrompt,
	workerInstructions,
} from "./prompts.ts";
import { must, prepareWorkspace, runValidator, workspacePatch } from "./workspace.ts";

/** What the durable tasks need from the process that hosts them. Looked up at each phase, never stored. */
export interface Host {
	store: Store;
	harness(): Harness;
	/** The files as they are now, for checks and scorers: a person's change to those applies to work under way too. */
	current(): Factory | undefined;
	/** The files as they were when the task started. */
	factoryOf(task: Task): Factory;
	paused(): boolean;
	createSandbox(task: Task, runner: Runner): Promise<SandboxRef>;
	sandboxEnv(ref: SandboxRef, secrets: string[]): Promise<ExecutionEnv>;
	releaseSandbox(ref: SandboxRef): Promise<void>;
	/** `line` is a line of work: a task id, or "<taskId>.<branch>". */
	savePatch(line: string, patch: string): Promise<void>;
	readPatch(line: string): Promise<string>;
	hasSecret(name: string): boolean;
}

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

export const GateAnswer = defineSignal({ name: "tw.gate-answer", version: 1, schema: obj({ text: str() }) });

const MAX_TURNS = 200;
const ASK_TRIES = 3;
const MERGE_TRIES = 3;
const PAUSE_POLL_MS = 2_000;
/** Between what the branches reported and what the worker of the parallel stage did about the merged result. */
const AFTER_MERGE = "\n\n### After merging\n";

/** One piece of a parallel stage. `start` names its first stage when the blueprint fixes the branches. */
export type Part = { title: string; prompt?: string; start?: string };

/** What a branch is told when it starts. It is a task of its own, owned by the one that divided. */
type Branch = { path: string; scope: string; part: Part; others: string[]; sandbox: SandboxRef; bases: Record<string, string>; visit: number };
type Input = { taskId: string; branch?: Branch };

/** Fields every phase carries. `seq` numbers submissions, so each has its own request id and signal key. */
type Base = {
	sandbox?: SandboxRef;
	/** Commit each repository folder started from. */
	bases?: Record<string, string>;
	/** What the branches of the current parallel stage left for its worker to resolve. */
	conflicts?: Conflict[];
	visit: number;
	seq: number;
};
type State = Base &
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
		| { phase: "finish"; error?: string; collected?: true }
	);

type Runtime = TaskRuntime<Input, State, null, object>;

/** Id of the line of work this is: the task, or one branch of it. */
const lineOf = ({ taskId, branch }: Input) => (branch ? `${taskId}.${branch.path}` : taskId);
const branchPath = (parent: Branch | undefined, visit: number, index: number) => `${parent ? `${parent.path}.` : ""}${visit}-${index + 1}`;
const visitId = (input: Input, visit: number) => `${lineOf(input)}.${visit}`;
const within = (path: string | undefined, outer: string | undefined) => outer === undefined || path === outer || path?.startsWith(`${outer}.`) === true;

/** Which scorers apply is decided by the id, not by chance, so a phase that runs again decides the same. */
export function sampled(id: string, rate: number): boolean {
	let hash = 0;
	for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return hash % 100 < rate;
}

export function createTasks(host: Host) {
	const { store } = host;

	const load = (taskId: string) => {
		const task = store.get("task", taskId);
		if (!task) throw new Error(`Task ${taskId} has no record`);
		const factory = host.factoryOf(task);
		return { task, factory };
	};

	/** Visits a line of work knows about: its own and those that led to it. Branches beside it are none of its business. */
	const visible = (input: Input) => store.list("stageRun", input.taskId).filter((run) => within(input.branch?.path, run.branch));
	const own = (input: Input) => store.list("stageRun", input.taskId).filter((run) => run.branch === input.branch?.path);
	const answersFor = (input: Input) => {
		const runs = store.list("stageRun", input.taskId);
		const related = new Set(runs.filter((run) => within(input.branch?.path, run.branch) || within(run.branch, input.branch?.path)).map((run) => run.id));
		return store.list("gate", input.taskId).filter((gate) => related.has(gate.stageRunId));
	};

	/** A task waits for the person only when none of its branches has work to do. */
	const refresh = (taskId: string) => {
		const task = store.get("task", taskId);
		if (!task || task.finishedAt !== undefined) return;
		const busy = store.list("stageRun", taskId).some((run) => run.status === "working" || run.status === "checking");
		const status = !busy && store.list("gate", taskId).some((gate) => gate.status === "open") ? "waiting" : "running";
		if (task.status !== status) store.patch("task", taskId, { status });
	};

	const go = (runtime: Runtime, checkpoint: State, context: Context) =>
		runtime.commit(() => ({ status: "running", checkpoint }), context);

	/** The conversation of a worker in this task, created on first use: stages of one worker share it. */
	const seat = async (runtime: Runtime, factory: Factory, taskId: string, name: string, sandbox: SandboxRef | undefined, context: Context) => {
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
			doc.taskId = taskId;
			doc.worker = name;
			if (sandbox) doc.sandbox = sandbox;
			return undefined;
		}, context);
		return runtime.memo<ConversationId>(`seat:${name}`, created!, context);
	};

	/** Hands `content` to a worker and sleeps until it has answered; `next` runs then. Holds no process meanwhile. */
	const ask = async (runtime: Runtime, state: State, factory: Factory, taskId: string, worker: string, content: string, next: State, context: Context) => {
		const conversationId = await seat(runtime, factory, taskId, worker, state.sandbox, context);
		const conversation = await runtime.conversation(conversationId, context);
		if (!conversation) throw new Error(`Conversation ${conversationId} is gone`);
		const key = `answer-${state.seq}`;
		await conversation.submit(
			{ type: "input", content, requestId: `${runtime.taskId}:${key}`, notify: { taskId: runtime.taskId, key } },
			context,
		);
		const checkpoint = { ...next, seq: state.seq + 1 } as State;
		await runtime.commit(() => ({ status: "sleeping", signals: [SubmissionSettled.key(key)], checkpoint }), context);
		return conversationId;
	};

	/** The reply to the submission the previous phase made. */
	const reply = async (runtime: Runtime, state: State, conversationId: ConversationId, context: Context): Promise<{ text: string } | { error: string }> => {
		const signal = await runtime.readSignal(SubmissionSettled, `answer-${state.seq - 1}`, context);
		if (signal?.kind !== "value") return { error: "The worker's answer never arrived" };
		const settled = signal.value;
		if (settled.status !== "done" || settled.type !== "input") {
			const detail = "detail" in settled && settled.detail !== undefined ? `: ${JSON.stringify(settled.detail)}` : "";
			return { error: `The worker stopped without an answer (${"reason" in settled ? settled.reason : settled.status}${detail})` };
		}
		return { text: await answerText(host.harness(), conversationId, settled.answer as never, context) };
	};

	/** Spend of all conversations of this line of work; the visit gets what was added since the last look. */
	const account = async (runtime: Runtime, input: Input, factory: Factory, visit: number, context: Context) => {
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
		const others = own(input).filter((run) => run.id !== id);
		store.patch("stageRun", id, {
			costUsd: Math.max(0, costUsd - others.reduce((sum, run) => sum + run.costUsd, 0)),
			tokens: Math.max(0, tokens - others.reduce((sum, run) => sum + run.tokens, 0)),
		});
		store.put("spend", { id: lineOf(input), taskId: input.taskId, costUsd, tokens });
		const spent = store.list("spend", input.taskId);
		store.patch("task", input.taskId, { costUsd: spent.reduce((sum, line) => sum + line.costUsd, 0), tokens: spent.reduce((sum, line) => sum + line.tokens, 0) });
	};

	const record = (runtime: Runtime, taskId: string, found: { sandbox: SandboxRef; bases?: Record<string, string> }) =>
		store.put("run", { id: taskId, taskId, conversationId: runtime.conversationId as number, harnessTaskId: runtime.taskId as number, ...found });

	/** Ends the work without its machine, which stays because it holds the only copy. Nothing is collected. */
	const strand = (runtime: Runtime, input: Input, state: State, why: string, context: Context) => {
		const { sandbox, ...rest } = base(state);
		// So that a fault from here on does not release it after all.
		if (!input.branch) store.patch("run", input.taskId, { sandbox: undefined });
		const where = `It is still in the ${sandbox!.provider} sandbox ${sandbox!.id}`;
		// Said once, though every level that divided passes it on.
		return go(runtime, { ...rest, phase: "finish", error: why.includes(where) ? why : `${why}\n${where}` }, context);
	};

	const openGate = async (
		runtime: Runtime,
		state: Extract<State, { stage: string; attempt: number }>,
		input: Input,
		gate: Pick<Gate, "name" | "prompt" | "outputs" | "choices" | "context">,
		index: number,
		context: Context,
	) => {
		const visit = visitId(input, state.visit);
		const id = `${visit}.gate-${state.seq}`;
		// The answer has to reach this branch, not the task that divided.
		if (input.branch) store.put("run", { id: lineOf(input), taskId: input.taskId, conversationId: runtime.conversationId as number, harnessTaskId: runtime.taskId as number });
		if (!store.get("gate", id)) {
			store.put("gate", { ...gate, id, taskId: input.taskId, stageRunId: visit, stage: state.stage, status: "open", openedAt: Date.now() });
		}
		store.patch("stageRun", visit, { status: "waiting" });
		refresh(input.taskId);
		const checkpoint: State = { ...base(state), seq: state.seq + 1, phase: "answered", stage: state.stage, attempt: state.attempt, index, gateId: id };
		await runtime.commit(() => ({ status: "sleeping", signals: [GateAnswer.key(id)], checkpoint }), context);
	};

	const base = (state: State): Base => ({ visit: state.visit, seq: state.seq, ...(state.sandbox && { sandbox: state.sandbox }), ...(state.bases && { bases: state.bases }), ...(state.conflicts && { conflicts: state.conflicts }) });

	const fail = (runtime: Runtime, state: State, error: string, context: Context) =>
		go(runtime, { ...base(state), phase: "finish", error }, context);

	/** Records where the work goes and moves on to it. */
	const take = async (runtime: Runtime, input: Input, state: State, factory: Factory, step: Exclude<Step, { kind: "choose" }>, reason: string | undefined, context: Context) => {
		const target = step.kind === "end" ? "end" : step.stage.name;
		store.patch("stageRun", visitId(input, state.visit), { nextStage: target, ...(reason && { nextReason: reason }) });
		const { conflicts: _resolved, ...rest } = base(state);
		if (step.kind === "end") return go(runtime, { ...rest, phase: "finish" }, context);
		// After a parallel stage the numbers go on where its longest branch stopped.
		const reached = store.list("stageRun", input.taskId).reduce((max, run) => (within(run.branch, input.branch?.path) ? Math.max(max, run.visit) : max), state.visit);
		if (reached >= factory.settings.maxStageVisits) {
			return fail(runtime, state, `Stopped after ${reached} stage visits: the work is going in circles`, context);
		}
		const next = { ...rest, visit: reached + 1, stage: target };
		return go(runtime, step.kind === "fork" ? { ...next, phase: "fork" } : { ...next, phase: "work", attempt: 1 }, context);
	};

	/** The record of a stage visit, written when it starts and again on every further attempt. */
	const enter = (input: Input, visit: number, stage: StageSpec, change: Partial<StageRun>) => {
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
		refresh(input.taskId);
	};

	/** Merges the branches; also used when the task ends early, so that finished pieces are not lost. */
	const merge = async (state: Extract<State, { phase: "join" }>) => {
		const sandbox = state.sandbox!;
		return mergeBranches(await host.sandboxEnv(sandbox, []), sandbox.cwd, state.fork, async (cwd) => host.sandboxEnv({ ...sandbox, cwd }, []));
	};

	/** A merge starts over each time, so a passing fault of the machine or its connection costs nothing. */
	const mergeAgain = async (runtime: Runtime, state: Extract<State, { phase: "join" }>) => {
		for (let tries = 1; ; tries++) {
			try {
				return await merge(state);
			} catch (error) {
				if (runtime.signal.aborted || tries === MERGE_TRIES) throw error;
			}
		}
	};

	const RunTask = defineTask<Input, State, null>({
		name: "tw.run",
		version: 1,
		initial: () => ({ phase: "prepare", visit: 0, seq: 0 }),
		phases: {
			async prepare(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const { branch } = run.input;
				if (branch) {
					const begun: State = { ...state, sandbox: branch.sandbox, bases: branch.bases, visit: branch.visit };
					const junction: Junction = { at: "start", stage: branch.scope };
					const step = branch.part.start === undefined ? resolve(factory.blueprint, junction) : follow(factory.blueprint, junction, branch.part.start);
					if (step.kind === "choose") return go(runtime, { ...base(begun), phase: "route", junction: step.junction }, context);
					return take(runtime, run.input, begun, factory, step, undefined, context);
				}
				let sandbox: SandboxRef | undefined;
				let bases: Record<string, string>;
				try {
					const foreman = factory.workers[factory.blueprint.worker]!;
					const runner = foreman.runner === undefined ? undefined : factory.runners[foreman.runner];
					if (!runner) throw new Error("The foreman has no runner, so there is nowhere to work");
					sandbox = await host.createSandbox(task, runner);
					record(runtime, task.id, { sandbox });
					const secrets = [...new Set(Object.values(factory.workers).flatMap((worker) => worker.secrets))];
					const token = secrets.includes("GITHUB_TOKEN") && host.hasSecret("GITHUB_TOKEN");
					const env = await host.sandboxEnv(sandbox, []);
					const cloneEnv = token ? await host.sandboxEnv(sandbox, ["GITHUB_TOKEN"]) : env;
					bases = await prepareWorkspace(env, cloneEnv, factory.repositories, runner.setupCommands, token);
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					return fail(runtime, { ...state, ...(sandbox && { sandbox }) }, `Could not prepare the workspace: ${message(error)}`, context);
				}
				record(runtime, task.id, { sandbox, bases });
				const ready: State = { ...state, sandbox, bases };
				if (task.entryStage === undefined) return go(runtime, { ...base(ready), phase: "route", junction: { at: "start" } }, context);
				const step = follow(factory.blueprint, { at: "start" }, task.entryStage);
				if (step.kind === "choose") return go(runtime, { ...base(ready), phase: "route", junction: step.junction }, context);
				await take(runtime, run.input, ready, factory, step, undefined, context);
			},

			async route(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const step = resolve(factory.blueprint, state.junction);
				if (step.kind !== "choose") return take(runtime, run.input, state, factory, step, undefined, context);
				const last = store.get("stageRun", visitId(run.input, state.visit));
				const gates = last ? store.list("gate", task.id).filter((gate) => gate.stageRunId === last.id && gate.status === "answered") : [];
				const prompt = routePrompt(task, last, gates, step.edges);
				await ask(runtime, state, factory, task.id, step.judge, prompt, { ...base(state), phase: "routed", junction: step.junction, tries: 1 }, context);
			},

			async routed(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const step = resolve(factory.blueprint, state.junction);
				if (step.kind !== "choose") return take(runtime, run.input, state, factory, step, undefined, context);
				const conversationId = await seat(runtime, factory, task.id, step.judge, state.sandbox, context);
				const answer = await reply(runtime, state, conversationId, context);
				await account(runtime, run.input, factory, state.visit, context);
				if ("error" in answer) return fail(runtime, state, answer.error, context);
				const choice = parseJson(answer.text);
				if (typeof choice?.to !== "string" || !step.edges.some((edge) => edge.stage === choice.to)) {
					if (state.tries >= ASK_TRIES) return fail(runtime, state, `${step.judge} did not choose one of the next stages`, context);
					const retry = `That was not one of the choices. Reply with only {"to": "...", "why": "..."} where "to" is one of: ${step.edges.map((edge) => edge.stage).join(", ")}.`;
					await ask(runtime, state, factory, task.id, step.judge, retry, { ...state, tries: state.tries + 1 }, context);
					return;
				}
				const next = follow(factory.blueprint, step.junction, choice.to);
				const reason = typeof choice.why === "string" ? choice.why : undefined;
				// The chosen edge may lead into a nested scope that has a choice of its own.
				if (next.kind === "choose") return go(runtime, { ...base(state), phase: "route", junction: next.junction }, context);
				return take(runtime, run.input, state, factory, next, reason, context);
			},

			/** Enters a parallel stage: works out the pieces. */
			async fork(run, runtime, context) {
				const state = run.state.checkpoint;
				if (host.paused()) return runtime.sleepUntil(runtime.now() + PAUSE_POLL_MS, state, context);
				const { task, factory } = load(run.input.taskId);
				const stage = stageOf(factory.blueprint, state.stage);
				if (stage.parallel?.mode !== "split") {
					enter(run.input, state.visit, stage, {});
					const parts = stage.start!.map((edge) => ({ title: factory.blueprint.stages[edge.stage]!.displayName ?? edge.stage, start: edge.stage }));
					return go(runtime, { ...base(state), phase: "spread", stage: stage.name, parts }, context);
				}
				const earlier = visible(run.input).filter((other) => other.id !== visitId(run.input, state.visit));
				const conversationId = await seat(runtime, factory, task.id, stage.worker, state.sandbox, context);
				enter(run.input, state.visit, stage, { conversationId: String(conversationId) });
				const content = splitPrompt(stage, stage.parallel.maxParts, task, earlier, answersFor(run.input), run.input.branch);
				await ask(runtime, state, factory, task.id, stage.worker, content, { ...base(state), phase: "split", stage: stage.name, tries: 1 }, context);
			},

			async split(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const stage = stageOf(factory.blueprint, state.stage);
				const max = stage.parallel?.mode === "split" ? stage.parallel.maxParts : 1;
				const conversationId = await seat(runtime, factory, task.id, stage.worker, state.sandbox, context);
				const answer = await reply(runtime, state, conversationId, context);
				await account(runtime, run.input, factory, state.visit, context);
				if ("error" in answer) return fail(runtime, state, answer.error, context);
				const parts = partsOf(answer.text, max);
				if (parts) return go(runtime, { ...base(state), phase: "spread", stage: stage.name, parts }, context);
				if (state.tries >= ASK_TRIES) return fail(runtime, state, `${stage.worker} did not divide the work into parts: ${clip(answer.text, 500)}`, context);
				const retry = `That could not be read. Reply with only {"parts": [{"title": "...", "prompt": "..."}]}, with 1 to ${max} parts.`;
				await ask(runtime, state, factory, task.id, stage.worker, retry, { ...state, tries: state.tries + 1 }, context);
			},

			/** Gives every branch its copy of the workspace, starts them all, and sleeps until they are done. */
			async spread(run, runtime, context) {
				const { task } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const { sandbox, bases, parts } = state;
				if (!sandbox || !bases) return fail(runtime, state, "There is no workspace to divide", context);
				let fork: Fork;
				try {
					fork = await forkWorkspace(await host.sandboxEnv(sandbox, []), sandbox.cwd, bases, `${sandbox.cwd}.branches/${state.visit}`, parts.length);
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					return fail(runtime, state, `Could not copy the workspace for the branches: ${message(error)}`, context);
				}
				store.patch("stageRun", visitId(run.input, state.visit), { status: "branching" });
				await runtime.commit(async (tx) => {
					const tasks: TaskId<null>[] = [];
					for (const [index, part] of parts.entries()) {
						const branch: Branch = {
							path: branchPath(run.input.branch, state.visit, index),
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
			},

			async join(run, runtime, context) {
				const { task } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const id = visitId(run.input, state.visit);
				const outcomes = await runtime.outcomes(state.tasks, context);
				// The cause is the branch that broke, not one that was stopped because of it.
				const broken = outcomes.findIndex((outcome) => outcome.status !== "completed" && outcome.status !== "aborted");
				const failed = broken !== -1 ? broken : outcomes.findIndex((outcome) => outcome.status !== "completed");
				let conflicts: Conflict[];
				try {
					// Also when a branch failed: the patch then holds what the others got done.
					conflicts = await mergeAgain(runtime, state);
				} catch (error) {
					if (runtime.signal.aborted) throw error;
					return strand(runtime, run.input, state, `Could not merge the branches, whose copies are in ${state.fork.root}: ${message(error)}`, context);
				}
				const paths = state.parts.map((_part, index) => branchPath(run.input.branch, state.visit, index));
				const runs = store.list("stageRun", task.id);
				const reports = state.parts.map(
					(part, index) => `### ${part.title}\n${runs.filter((visit) => visit.branch === paths[index] && visit.output !== undefined).at(-1)?.output ?? "(no result)"}`,
				);
				// A branch that died without ending its records. One still "branching" has copies nobody has merged.
				let stranded = false;
				for (const [index, path] of paths.entries()) {
					const inside = store.list("stageRun", task.id).filter((visit) => within(visit.branch, path));
					stranded ||= inside.some((visit) => visit.status === "branching");
					const status = outcomes[index]!.status === "aborted" ? "cancelled" : "failed";
					for (const visit of inside) {
						if (visit.finishedAt === undefined) store.put("stageRun", { ...visit, status, finishedAt: Date.now() });
						for (const gate of store.list("gate", task.id)) if (gate.status === "open" && gate.stageRunId === visit.id) store.put("gate", { ...gate, status: "cancelled" });
					}
				}
				// A stranded branch stays "branching", which tells the task that divided it.
				if (!stranded || !run.input.branch) store.patch("stageRun", id, { status: "checking", output: reports.join("\n\n") });
				refresh(task.id);
				let failure: string | undefined;
				if (failed !== -1) {
					const outcome = outcomes[failed]!;
					const reason = "error" in outcome && outcome.error ? outcome.error.message : outcome.status === "orphaned" ? outcome.reason : "it was stopped";
					failure = `The part "${state.parts[failed]!.title}" failed: ${reason}`;
				}
				if (stranded) return strand(runtime, run.input, state, failure ?? "A part could not merge its own parts", context);
				if (failure !== undefined) return fail(runtime, state, failure, context);
				await go(runtime, { ...base(state), ...(conflicts.length > 0 && { conflicts }), phase: "check", stage: state.stage, attempt: 1 }, context);
			},

			async work(run, runtime, context) {
				const state = run.state.checkpoint;
				if (host.paused()) return runtime.sleepUntil(runtime.now() + PAUSE_POLL_MS, state, context);
				const { task, factory } = load(run.input.taskId);
				const stage = stageOf(factory.blueprint, state.stage);
				const id = visitId(run.input, state.visit);
				const runs = visible(run.input);
				const earlier = runs.filter((other) => other.id !== id);
				const conversationId = await seat(runtime, factory, task.id, stage.worker, state.sandbox, context);
				enter(run.input, state.visit, stage, { conversationId: String(conversationId), attempts: state.attempt });
				const { branch } = run.input;
				// The worker of a parallel stage may not have been asked anything yet, so it gets the whole picture.
				const content =
					stage.parallel && state.message !== undefined
						? stagePrompt({ ...stage, prompt: state.message }, task, runs, answersFor(run.input), branch)
						: (state.message ?? stagePrompt(stage, task, earlier, answersFor(run.input), branch));
				await ask(runtime, state, factory, task.id, stage.worker, content, { ...base(state), phase: "worked", stage: stage.name, attempt: state.attempt }, context);
			},

			async worked(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const stage = stageOf(factory.blueprint, state.stage);
				const id = visitId(run.input, state.visit);
				const conversationId = await seat(runtime, factory, task.id, stage.worker, state.sandbox, context);
				const answer = await reply(runtime, state, conversationId, context);
				await account(runtime, run.input, factory, state.visit, context);
				if ("error" in answer) return fail(runtime, state, answer.error, context);
				const reports = stage.parallel && store.get("stageRun", id)?.output?.split(AFTER_MERGE)[0];
				store.patch("stageRun", id, { output: reports ? `${reports}${AFTER_MERGE}${answer.text}` : answer.text, status: "checking" });
				const reason = blockedReason(answer.text);
				if (reason !== undefined) {
					return openGate(
						runtime,
						state,
						run.input,
						{
							name: "blocked",
							prompt: `${stage.worker} cannot go on: ${reason}`,
							outputs: "Guidance for the worker, or 'stop' to end the task.",
							choices: ["stop"],
							context: answer.text,
						},
						-1,
						context,
					);
				}
				await go(runtime, { ...base(state), phase: "check", stage: state.stage, attempt: state.attempt }, context);
			},

			async check(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const id = visitId(run.input, state.visit);
				const validators = Object.values((host.current() ?? factory).validators).filter(
					(validator) => validator.mode !== "off" && validator.stages.includes(state.stage),
				);
				const results = [...(await mergeCheck(task, state, id)), ...(await runChecks(validators, { task, state, id }))];
				// Fails closed: a blocking check that could not run stops the work just like one that failed.
				const failures = results.filter((result) => result.mode === "blocking" && result.outcome !== "pass");
				if (failures.length === 0) return go(runtime, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: 0 }, context);
				if (state.attempt < factory.settings.maxFixAttempts && failures.some((failure) => failure.outcome === "fail")) {
					return go(runtime, { ...base(state), phase: "work", stage: state.stage, attempt: state.attempt + 1, message: fixPrompt(failures) }, context);
				}
				const broken = failures.every((failure) => failure.outcome === "error");
				await openGate(
					runtime,
					state,
					run.input,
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
					context,
				);
			},

			async gate(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const stage = stageOf(factory.blueprint, state.stage);
				const id = visitId(run.input, state.visit);
				const gate = stage.gates[state.index];
				const stageRun = store.get("stageRun", id)!;
				if (!gate) {
					store.patch("stageRun", id, { status: "done", finishedAt: stageRun.finishedAt ?? Date.now() });
					const scorers = Object.values((host.current() ?? factory).scorers).filter(
						(scorer) => (scorer.stages?.includes(stage.name) || scorer.workers?.includes(stage.worker)) && sampled(`${id}.${scorer.slug}`, scorer.samplingRate),
					);
					// Grades can do without the patch; the work must not fail over it.
					if (scorers.length > 0) await snapshotPatch(state, lineOf(run.input)).catch((error: unknown) => runtime.report(error));
					const checkpoint: State = { ...base(state), phase: "route", junction: { at: "after", stage: stage.name } };
					// Scoring runs beside the work: it informs the improvement loop and never holds up a task.
					await runtime.commit(async (tx) => {
						for (const scorer of scorers) {
							await tx.createTask(ScoreTask, { taskId: task.id, scorer: scorer.slug, line: lineOf(run.input), stageRunId: id }, { ownership: { kind: "conversation" }, background: true });
						}
						return { status: "running", checkpoint };
					}, context);
					return;
				}
				if (gate.when === undefined) return openNamedGate(runtime, state, run.input, stageRun, gate, context);
				await ask(
					runtime,
					state,
					factory,
					task.id,
					scopeWorker(factory.blueprint, stage),
					gatePrompt(gate, stageRun),
					{ ...base(state), phase: "gateJudged", stage: state.stage, attempt: state.attempt, index: state.index, tries: 1 },
					context,
				);
			},

			async gateJudged(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const stage = stageOf(factory.blueprint, state.stage);
				const id = visitId(run.input, state.visit);
				const judge = scopeWorker(factory.blueprint, stage);
				const conversationId = await seat(runtime, factory, task.id, judge, state.sandbox, context);
				const answer = await reply(runtime, state, conversationId, context);
				await account(runtime, run.input, factory, state.visit, context);
				const needed = "error" in answer ? undefined : parseJson(answer.text)?.needed;
				if (needed === false) {
					return go(runtime, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: state.index + 1 }, context);
				}
				// A judge that cannot say no clearly means a person looks.
				await openNamedGate(runtime, state, run.input, store.get("stageRun", id)!, stage.gates[state.index]!, context);
			},

			async answered(run, runtime, context) {
				const { task } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const id = visitId(run.input, state.visit);
				const signal = await runtime.readSignal(GateAnswer, state.gateId, context);
				const text = signal?.kind === "value" ? signal.value.text : "";
				const gate = store.get("gate", state.gateId)!;
				const now = gate.answeredAt ?? Date.now();
				store.put("gate", { ...gate, status: "answered", answer: text, answeredAt: now });
				const waitMs = store.list("gate", task.id).reduce((sum, other) => (other.stageRunId === id && other.answeredAt ? sum + other.answeredAt - other.openedAt : sum), 0);
				store.patch("stageRun", id, { waitMs, status: "working" });
				refresh(task.id);
				if (text.trim().toLowerCase() === "stop") return fail(runtime, state, `Stopped by you at "${state.stage}" (${gate.name})`, context);
				if (state.index >= 0) return go(runtime, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: state.index + 1 }, context);
				const choice = text.trim().toLowerCase();
				if (gate.name === "checks" && choice === "accept") {
					return go(runtime, { ...base(state), phase: "gate", stage: state.stage, attempt: state.attempt, index: 0 }, context);
				}
				const failures = gate.name === "checks" ? `The checks said:\n\n${gate.context}\n\n` : "";
				const guidance = choice === "retry" ? "Try again with a different approach." : `The person in charge says: ${text}`;
				const note = `${failures}${guidance}\n\nContinue, then reply with your complete result.`;
				await go(runtime, { ...base(state), phase: "work", stage: state.stage, attempt: state.attempt + 1, message: note }, context);
			},

			async finish(run, runtime, context) {
				const { task, factory } = load(run.input.taskId);
				const state = run.state.checkpoint;
				const { error, sandbox } = state;
				const last = own(run.input).at(-1);
				// A branch without its machine could not merge: see `join`.
				if (error && last && last.status !== "done" && !(run.input.branch && !sandbox)) store.patch("stageRun", last.id, { status: "failed", finishedAt: Date.now() });
				if (run.input.branch) {
					// Its files stay where they are: the task that divided merges them.
					cancelGates(run.input);
					refresh(task.id);
					return runtime.commit(
						() => ({ status: "terminal", outcome: error ? { status: "failed", error: { message: error } } : { status: "completed", result: null } }),
						context,
					);
				}
				if (sandbox && !state.collected) {
					try {
						// Before the first stage there is no work to keep.
						if (state.visit > 0) await snapshotPatch(state, task.id);
					} catch (failure) {
						// The sandbox stays, because it holds the only copy of the work.
						const { sandbox: _kept, ...rest } = state;
						const lost = `The work could not be collected. It is still in the ${sandbox.provider} sandbox ${sandbox.id}: ${message(failure)}`;
						return go(runtime, { ...rest, error: error ? `${error}\n${lost}` : lost }, context);
					}
					// Stored before the sandbox goes, so a crash in between does not look for work in a sandbox that is gone.
					return go(runtime, { ...state, collected: true }, context);
				}
				// The copies of the last parallel stage. After a failure they may hold the only trace of a part.
				if (sandbox && !error) {
					await must(await host.sandboxEnv(sandbox, []), ["rm", "-rf", `${sandbox.cwd}.branches`], 300).catch((failure: unknown) => runtime.report(failure));
				}
				if (sandbox) await host.releaseSandbox(sandbox).catch((failure: unknown) => runtime.report(failure));
				for (const gate of store.list("gate", task.id)) if (gate.status === "open") store.put("gate", { ...gate, status: "cancelled" });
				store.patch("task", task.id, { status: error ? "failed" : "done", result: error ?? last?.output ?? "", finishedAt: Date.now() });
				const scorers = error
					? []
					: Object.values((host.current() ?? factory).scorers).filter((scorer) => scorer.wholeTask && sampled(`${task.id}.${scorer.slug}`, scorer.samplingRate));
				await runtime.commit(async (tx) => {
					for (const scorer of scorers) {
						await tx.createTask(ScoreTask, { taskId: task.id, scorer: scorer.slug, line: task.id }, { ownership: { kind: "conversation" }, background: true });
					}
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
			},
		},
		async abort(run, runtime, context) {
			const { taskId } = run.input;
			const state = run.state.checkpoint;
			const { task, factory } = load(taskId);
			const report = (error: unknown) => runtime.report(error);
			if (run.input.branch) {
				// Its own branches are done by now, as abort runs bottom-up; their work goes into its copy before that is merged.
				let unmerged = false;
				if (state.phase === "join") {
					await mergeAgain(runtime, state).catch((error: unknown) => {
						unmerged = true;
						report(error);
					});
				}
				cancelGates(run.input);
				for (const visit of own(run.input)) {
					if (visit.finishedAt === undefined && !(unmerged && visit.status === "branching")) store.put("stageRun", { ...visit, status: "cancelled", finishedAt: Date.now() });
				}
				await account(runtime, run.input, factory, state.visit, context).catch(report);
				return runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
			}
			close(taskId, "cancelled");
			await account(runtime, run.input, factory, state.visit, context).catch(report);
			if (state.sandbox) {
				if (state.phase === "join") await merge(state).catch(report);
				if (state.visit > 0 && !(state.phase === "finish" && state.collected)) await snapshotPatch(state, taskId).catch(report);
				await host.releaseSandbox(state.sandbox).catch(report);
			} else if (state.phase === "prepare") {
				// One may have been created without being recorded; the same key finds it.
				const runner = factory.runners[factory.workers[factory.blueprint.worker]?.runner ?? ""];
				if (runner) await host.createSandbox(task, runner).then(host.releaseSandbox).catch(report);
			}
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});

	const openNamedGate = (
		runtime: Runtime,
		state: Extract<State, { phase: "gate" | "gateJudged" }>,
		input: Input,
		stageRun: StageRun,
		gate: { name: string; prompt: string; outputs: string },
		context: Context,
	) =>
		openGate(
			runtime,
			state,
			input,
			{ name: gate.name, prompt: gate.prompt, outputs: gate.outputs, choices: gateChoices(gate.outputs), context: stageRun.output ?? "" },
			state.index,
			context,
		);

	const cancelGates = (input: Input) => {
		const visits = new Set(own(input).map((run) => run.id));
		for (const gate of store.list("gate", input.taskId)) if (gate.status === "open" && visits.has(gate.stageRunId)) store.put("gate", { ...gate, status: "cancelled" });
	};

	/** Branches that changed the same lines are a failed check like any other: sent back to the stage's worker, then to a person. */
	const mergeCheck = async (task: Task, state: Extract<State, { phase: "check" }>, id: string): Promise<CheckResult[]> => {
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
			store.put("check", {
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

	const snapshotPatch = async (state: State, line: string) => {
		if (!state.sandbox || !state.bases) return;
		const env = await host.sandboxEnv(state.sandbox, []);
		await host.savePatch(line, await workspacePatch(env, state.bases));
	};

	const runChecks = async (
		validators: Validator[],
		{ task, state, id }: { task: Task; state: Extract<State, { phase: "check" }>; id: string },
	): Promise<CheckResult[]> => {
		if (validators.length === 0 || !state.sandbox) return [];
		const env = await host.sandboxEnv(state.sandbox, []);
		const results: CheckResult[] = [];
		for (const validator of validators) {
			results.push(
				store.put("check", {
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

	/** Ends the records of a task that will not run again. */
	const close = (taskId: string, status: "cancelled" | "failed", reason?: string) => {
		const now = Date.now();
		for (const gate of store.list("gate", taskId)) if (gate.status === "open") store.put("gate", { ...gate, status: "cancelled" });
		for (const run of store.list("stageRun", taskId)) {
			if (run.finishedAt === undefined) store.put("stageRun", { ...run, status, finishedAt: now });
		}
		store.patch("task", taskId, { status, finishedAt: now, ...(reason && { result: reason }) });
	};

	type ScoreState =
		| { phase: "ask"; tries: number; conversationId?: ConversationId }
		| { phase: "read"; tries: number; conversationId: ConversationId };

	const ScoreTask = defineTask<{ taskId: string; scorer: string; line: string; stageRunId?: string }, ScoreState, null>({
		name: "tw.score",
		version: 1,
		initial: () => ({ phase: "ask", tries: 0 }),
		phases: {
			async ask(run, runtime, context) {
				const { input } = run;
				const { task, factory } = load(input.taskId);
				const scorer = scorerOf(host, factory, input.scorer);
				if (!scorer) return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
				const { tries } = run.state.checkpoint;
				let conversationId = run.state.checkpoint.conversationId ?? (await runtime.memo<ConversationId>("judge", context));
				if (conversationId === undefined) {
					let created: ConversationId | undefined;
					await runtime.commit(async (tx) => {
						created = (await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } })).id;
						await configure(tx, created, { model: modelRef(scorer.model), tools: [], maxTurns: 1 });
						return undefined;
					}, context);
					conversationId = await runtime.memo("judge", created!, context);
				}
				const runs = store.list("stageRun", task.id);
				const subject = input.stageRunId
					? (runs.find((stage) => stage.id === input.stageRunId)?.output ?? "")
					: runs.filter((stage) => stage.branch === undefined).map((stage) => `## ${stage.stage}\n${stage.output ?? ""}`).join("\n\n");
				const content =
					tries === 0
						? scorePrompt(scorer, factory, task, subject, await host.readPatch(input.line))
						: `That was not valid. Reply with only {"why": "...", "label": "..."} where "label" is one of: ${scorer.labels.map((label) => label.value).join(", ")}.`;
				const conversation = (await runtime.conversation(conversationId, context))!;
				const key = `score-${tries}`;
				await conversation.submit({ type: "input", content, requestId: key, notify: { taskId: runtime.taskId, key } }, context);
				const checkpoint: ScoreState = { phase: "read", tries, conversationId };
				await runtime.commit(() => ({ status: "sleeping", signals: [SubmissionSettled.key(key)], checkpoint }), context);
			},
			async read(run, runtime, context) {
				const { input } = run;
				const { tries, conversationId } = run.state.checkpoint;
				const { task, factory } = load(input.taskId);
				const scorer = scorerOf(host, factory, input.scorer);
				const signal = await runtime.readSignal(SubmissionSettled, `score-${tries}`, context);
				const settled = signal?.kind === "value" ? signal.value : undefined;
				const answered = settled?.status === "done" && settled.type === "input";
				const verdict = answered ? parseJson(await answerText(host.harness(), conversationId, settled.answer as never, context)) : undefined;
				const label = scorer?.labels.find((candidate) => candidate.value === verdict?.label);
				if (scorer && !label && answered && tries + 1 < ASK_TRIES) {
					return runtime.commit(() => ({ status: "running", checkpoint: { phase: "ask", tries: tries + 1, conversationId } }), context);
				}
				if (scorer && label) {
					const stageRun = input.stageRunId ? store.get("stageRun", input.stageRunId) : undefined;
					const score: Score = {
						id: `${input.stageRunId ?? task.id}.${scorer.slug}`,
						taskId: task.id,
						...(stageRun && { stageRunId: stageRun.id, stage: stageRun.stage }),
						scorer: scorer.name,
						label: label.value,
						score: label.score,
						passed: label.score >= scorer.passingScore,
						rationale: typeof verdict?.why === "string" ? verdict.why : "",
						at: Date.now(),
					};
					store.put("score", score);
				}
				await runtime.commit(
					() => ({
						status: "terminal",
						outcome: label || !scorer ? { status: "completed", result: null } : { status: "failed", error: { message: `${scorer.name} gave no usable score` } },
					}),
					context,
				);
			},
		},
		abort: (_run, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});

	return { RunTask, ScoreTask, close };
}

function scorerOf(host: Host, factory: Factory, slug: string): Scorer | undefined {
	return (host.current() ?? factory).scorers[slug];
}

export async function answerText(harness: Harness, conversationId: ConversationId, entryId: never, context: Context): Promise<string> {
	const conversation = await harness.conversation(conversationId, context);
	const entry = await conversation?.commit((tx) => tx.entry(AssistantEntry, entryId), context);
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") return "";
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const newId = () => randomUUID().slice(0, 8);
