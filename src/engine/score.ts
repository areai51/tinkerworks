import type { Context } from "@earendil-works/chord/context";
import { configure, type ConversationId, defineTask, SubmissionSettled, type Tx } from "@earendil-works/pi-durable";
import type { Factory, Score, Scorer, StageSpec } from "../contracts.ts";
import { type Host, rulesOf } from "./host.ts";
import { modelRef } from "./models.ts";
import { scorePrompt } from "./prompts.ts";
import { parseJson } from "../text.ts";
import { replyOf } from "./replies.ts";

const SCORE_TRIES = 3;

type ScoreInput = { taskId: string; scorer: string; line: string; stageRunId?: string };
type ScoreState =
	| { phase: "ask"; tries: number; conversationId?: ConversationId }
	| { phase: "read"; tries: number; conversationId: ConversationId };

export type ScoreTask = ReturnType<typeof defineScoreTask>;

/** Which scorers apply is decided by the id, not by chance, so a phase that runs again decides the same. */
export function sampled(id: string, rate: number): boolean {
	let hash = 0;
	for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return hash % 100 < rate;
}

/** Those that grade this visit of `stage`, or without a stage those that grade the whole task. */
export function scorersFor(rules: Factory, id: string, stage?: StageSpec): Scorer[] {
	return Object.values(rules.scorers).filter(
		(scorer) => (stage ? scorer.stages?.includes(stage.name) || scorer.workers?.includes(stage.worker) : scorer.wholeTask) && sampled(`${id}.${scorer.slug}`, scorer.samplingRate),
	);
}

export async function startScoring(tx: Tx, ScoreTask: ScoreTask, scorers: Scorer[], of: Omit<ScoreInput, "scorer">): Promise<void> {
	for (const scorer of scorers) {
		await tx.createTask(ScoreTask, { ...of, scorer: scorer.slug }, { ownership: { kind: "conversation" }, background: true });
	}
}

export function defineScoreTask(host: Host) {
	const { store } = host;
	const done = () => ({ status: "terminal" as const, outcome: { status: "completed" as const, result: null } });

	return defineTask<ScoreInput, ScoreState, null>({
		name: "tw.score",
		version: 1,
		initial: () => ({ phase: "ask", tries: 0 }),
		phases: {
			async ask(run, runtime, context: Context) {
				const { input } = run;
				const { task, factory } = host.load(input.taskId);
				const scorer = rulesOf(host, factory).scorers[input.scorer];
				if (!scorer) return runtime.commit(done, context);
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
			async read(run, runtime, context: Context) {
				const { input } = run;
				const { tries, conversationId } = run.state.checkpoint;
				const { task, factory } = host.load(input.taskId);
				const scorer = rulesOf(host, factory).scorers[input.scorer];
				const signal = await runtime.readSignal(SubmissionSettled, `score-${tries}`, context);
				const reply = signal?.kind === "value" ? await replyOf(host.harness(), signal.value, context) : undefined;
				const answered = reply !== undefined && "text" in reply;
				const verdict = answered ? parseJson(reply.text) : undefined;
				const label = scorer?.labels.find((candidate) => candidate.value === verdict?.label);
				if (scorer && !label && answered && tries + 1 < SCORE_TRIES) {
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
					() => (label || !scorer ? done() : { status: "terminal", outcome: { status: "failed", error: { message: `${scorer.name} gave no usable score` } } }),
					context,
				);
			},
		},
		abort: (_run, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}
