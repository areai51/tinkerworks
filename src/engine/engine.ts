import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	configure,
	type ConversationId,
	ConversationIdle,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, str } from "@earendil-works/pi-schema";
import type { Author, Gate, Runner, Task, TaskMessage, TraceItem, TranscriptItem } from "../contracts.ts";
import { message, UserError } from "../errors.ts";
import type { SandboxRef } from "../sandbox/types.ts";
import { newId, type RunRecord } from "../store.ts";
import { clip } from "../text.ts";
import { createHost, type EngineOptions } from "./host.ts";
import { retire, strandUnmerged } from "./machine.ts";
import { modelRef } from "./models.ts";
import { replyOf } from "./replies.ts";
import { close, markCommentsSent } from "./run/records.ts";
import { GateAnswer, SeatDoc } from "./run/state.ts";
import { defineRunTask } from "./run/task.ts";
import { defineScoreTask } from "./score.ts";
import { traceItems, transcriptItems } from "./transcript.ts";

const context = BACKGROUND_CONTEXT;

export type Engine = Awaited<ReturnType<typeof openEngine>>;

export async function openEngine(options: EngineOptions) {
	const { store, dataDir } = options;
	let harness: Harness;
	const host = createHost(options, () => harness);
	const { factoryOf, paused } = host;
	const ScoreTask = defineScoreTask(host);
	const RunTask = defineRunTask(host, ScoreTask);

	const skill = defineTool({
		name: "skill",
		description: "Load the full text of one of your skills by name.",
		parameters: obj({ name: str() }),
		replay: "safe",
		async execute({ name }, api, ctx) {
			const seat = await api.snapshot(SeatDoc, api.conversationId, ctx);
			const task = seat?.taskId === undefined ? undefined : store.get("task", seat.taskId);
			const text = task && factoryOf(task).workers[seat!.worker!]?.skills[name];
			return text === undefined
				? { output: [{ type: "text", text: `There is no skill "${name}"` }], isError: true }
				: { output: [{ type: "text", text }] };
		},
	});

	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(defineExtension({ name: "tinkerworks", tools: [skill], tasks: [RunTask, ScoreTask] }));

	harness = await Harness.open(
		await openNodeSqliteStorage(join(dataDir, "harness.sqlite")),
		{
			models: options.models,
			registry,
			identity: { attribution: null, client: "tinkerworks" },
			env: async ({ conversationId, read }, ctx) => {
				const seat = await read.snapshot(SeatDoc, conversationId, ctx);
				if (!seat?.sandbox || !seat.taskId) return undefined;
				const task = store.get("task", seat.taskId);
				const worker = task && factoryOf(task).workers[seat.worker!];
				return host.sandboxEnv(seat.sandbox as SandboxRef, worker?.secrets ?? []);
			},
			...(options.onReport && { onReport: options.onReport }),
		},
		context,
	);

	/** For a durable task that ended without clearing up. Returns what its records say about why it ended. */
	const salvage = async (record: RunRecord, reason: string): Promise<string> => {
		strandUnmerged(store, record.taskId, store.list("stageRun", record.taskId), "Its parallel branches were still at work");
		const report = (error: unknown) => options.log?.(`Could not clear up the machine of task ${record.taskId}: ${message(error)}`);
		return (await retire(host, record.taskId, { reason, report, stopped: () => closed })) ?? reason;
	};

	/** By task id. */
	const following = new Map<string, Promise<void>>();
	/** Settles the records if the durable task ends without doing so itself: a fault, or a crash loop. */
	const follow = (record: RunRecord) => {
		const followed = harness.waitForTask(record.harnessTaskId as TaskId, context).then(
			async ({ state }) => {
				const { outcome } = state;
				const unfinished = () => !closed && store.get("task", record.taskId)?.finishedAt === undefined;
				if (unfinished() && outcome.status !== "completed") {
					const detail = "error" in outcome && outcome.error ? `: ${outcome.error.message}` : "";
					const reason = await salvage(record, `The run ended unexpectedly (${outcome.status})${detail}`);
					// The records are closed last, so a start after a crash in between follows the task again.
					if (unfinished()) close(store, record.taskId, outcome.status === "aborted" ? "cancelled" : "failed", reason);
				}
				if (!closed) pump();
			},
			// The harness closed; the next start follows the task again.
			() => undefined,
		).catch((error: unknown) => options.log?.(`Could not settle task ${record.taskId}: ${message(error)}`));
		following.set(record.taskId, followed);
		return followed;
	};

	/** Creates the durable task and starts it. The harness ids are recorded before anything can be asked about them. */
	const launch = async (task: Task) => {
		const record = await harness.commit(async (tx) => {
			const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
			const foreman = factoryOf(task).workers[factoryOf(task).blueprint.worker]!;
			await configure(tx, conversation.id, { model: modelRef(foreman.model) });
			// Background: closing or waiting for the base conversation does not hang on the whole blueprint.
			const id = await tx.createTask(RunTask, { taskId: task.id }, { ownership: { kind: "conversation" }, conversationId: conversation.id, background: true });
			return { id: task.id, taskId: task.id, conversationId: conversation.id as number, harnessTaskId: id as number };
		}, context);
		// The first phase may have written the machine already.
		store.put("run", { ...store.get("run", task.id), ...record });
		follow(record);
	};

	/** Starts queued tasks while there is room. One at a time, so two callers never start the same task. */
	let pumping: Promise<void> = Promise.resolve();
	let closed = false;
	const pump = () => {
		pumping = pumping.then(async () => {
			while (!closed && !paused()) {
				const tasks = store.list("task");
				const limit = options.factory()?.settings.maxActiveTasks ?? 0;
				const next = tasks.find((task) => task.status === "queued");
				if (!next || tasks.filter((task) => task.status === "running").length >= limit) return;
				store.patch("task", next.id, { status: "running", startedAt: Date.now() });
				try {
					await launch(next);
				} catch (error) {
					if (closed) return;
					close(store, next.id, "failed", `Could not start: ${message(error)}`);
				}
			}
		});
		return pumping;
	};
	// A task that starts waiting for a person frees its place.
	const unsubscribe = store.onChange(({ kind, record }) => {
		if (kind === "task" && ["waiting", "done", "failed", "cancelled"].includes(record.status)) void pump();
	});

	const PENDING_MESSAGE = "message-pending:";
	const pendingMessage = (id: string) => `${PENDING_MESSAGE}${id}`;
	const idleMessage = () => new UserError(409, "No agent is working there right now. Wait for a worker to start");
	const messageContent = (record: TaskMessage) => `Message from a person (${record.by.name}):\n${record.text}`;

	/** Hands one stored message to the visit it names, under its stable request id, and checks that visit is still the one working. */
	const deliverMessage = async (record: TaskMessage) => {
		const idle = idleMessage();
		const run = store.get("stageRun", record.stageRunId);
		if (!run || run.taskId !== record.taskId || run.status !== "working" || run.conversationId === undefined) throw idle;
		const conversationId = Number(run.conversationId) as ConversationId;
		const conversation = await harness.conversation(conversationId, context);
		if (!conversation) throw idle;
		const submission = await conversation
			.submit({ type: "input", content: messageContent(record), whenBusy: "steer", whenIdle: "reject", requestId: record.id }, context)
			.catch((error: unknown) => {
				if (error instanceof ConversationIdle) throw idle;
				throw error;
			});
		// Another visit of the same worker shares the seat conversation; if this visit stopped, take the input back while it is still queued.
		const now = store.get("stageRun", record.stageRunId);
		if (!now || now.taskId !== record.taskId || now.status !== "working" || Number(now.conversationId) !== conversationId) {
			if ((await submission.abort(context)) === "aborted") throw idle;
		}
	};

	/** Finishes messages left pending by a stop: send again under the same id, or drop them when their visit is gone. */
	const settleMessages = async () => {
		for (const flag of store.list("flag")) {
			if (!flag.id.startsWith(PENDING_MESSAGE)) continue;
			const record = store.get("message", flag.id.slice(PENDING_MESSAGE.length));
			if (!record) {
				store.remove("flag", flag.id);
				continue;
			}
			const run = store.get("stageRun", record.stageRunId);
			const conversationId = run?.conversationId === undefined ? undefined : (Number(run.conversationId) as ConversationId);
			const already = conversationId === undefined ? undefined : await harness.commit((tx) => tx.submissionByRequest(conversationId, record.id), context);
			if (already) {
				const working = run?.taskId === record.taskId && run.status === "working";
				// Still queued: keep waiting while its visit works; otherwise take it back.
				if (already.status === "queued" && working) continue;
				// An entry means the agent was given it, even when its run ended before an answer.
				const given =
					already.status === "queued"
						? (await harness.abortSubmission(already.id, context, conversationId)) !== "aborted"
						: already.entry !== undefined;
				if (!given) store.remove("message", record.id);
				store.remove("flag", flag.id);
				continue;
			}
			if (!run || run.taskId !== record.taskId || run.status !== "working") {
				store.remove("message", record.id);
				store.remove("flag", flag.id);
				continue;
			}
			try {
				await deliverMessage(record);
				store.remove("flag", flag.id);
			} catch (error) {
				if (error instanceof UserError) {
					store.remove("message", record.id);
					store.remove("flag", flag.id);
				} else options.log?.(`Could not settle message ${record.id}: ${message(error)}`);
			}
		}
	};

	/** After a restart: pair live durable tasks with their records, then carry on. */
	const recover = async () => {
		const live = await harness.commit(async (tx) => {
			const found: RunRecord[] = [];
			let cursor: Parameters<typeof tx.scanTasks>[2];
			do {
				const page = await tx.scanTasks({ kind: "tw.run" }, 200, cursor);
				for (const task of page.items) {
					const { taskId, branch } = task.input as { taskId: string; branch?: unknown };
					// A branch belongs to the durable task that divided, which waits for it.
					if (branch !== undefined) continue;
					found.push({ id: taskId, taskId, conversationId: task.conversationId as number, harnessTaskId: task.id as number });
				}
				cursor = page.next;
			} while (cursor !== undefined);
			return found;
		}, context);
		for (const record of live) if (!store.get("run", record.id)) store.put("run", record);
		for (const task of store.list("task")) {
			if (task.finishedAt !== undefined || task.status === "queued") continue;
			const record = store.get("run", task.id);
			// Marked running, but the process died before the durable task existed.
			if (record) follow(record);
			else store.patch("task", task.id, { status: "queued" });
		}
		for (const { ref, done } of store.list("release")) {
			if (!done) void host.release(ref).catch((error: unknown) => options.log?.(`Could not remove sandbox ${ref.id}: ${message(error)}`));
		}
		harness.resume();
		await settleMessages();
		await pump();
	};
	await recover();

	const entriesFor = async (stageRunId: string) => {
		const run = store.get("stageRun", stageRunId);
		if (!run) throw new UserError(404, "There is no such stage visit");
		if (run.conversationId === undefined) return [];
		const conversation = await harness.conversation(Number(run.conversationId) as ConversationId, context);
		if (!conversation) return [];
		const page = await conversation.entries({ order: "descending" }, 400, undefined, context);
		return [...page.items].reverse();
	};

	const taskOrThrow = (id: string): Task => {
		const task = store.get("task", id);
		if (!task) throw new UserError(404, "There is no such task");
		return task;
	};

	/** Queues a task on the factory as it is now. */
	const create = (input: { title?: string; prompt: string; source?: string; createdBy?: Author; entryStage?: string }): Task => {
		const factory = options.factory();
		if (!factory) throw new UserError(409, "The factory files have errors. Fix them before starting work.");
		const prompt = input.prompt.trim();
		if (!prompt) throw new UserError(400, "Say what has to be done");
		const title = input.title?.trim() || clip(prompt.split("\n")[0]!, 80).slice(0, 80);
		if (!store.get("factory", factory.revision)) store.put("factory", factory, factory.revision);
		const task = store.put("task", {
			id: newId(),
			title,
			prompt,
			source: input.source ?? "user",
			...(input.createdBy && { createdBy: { id: input.createdBy.id, name: input.createdBy.name } }),
			...(input.entryStage !== undefined && { entryStage: input.entryStage }),
			status: "queued",
			factoryRevision: factory.revision,
			createdAt: Date.now(),
			costUsd: 0,
			tokens: 0,
		});
		void pump();
		return task;
	};

	return {
		create,

		async cancel(id: string): Promise<Task> {
			const task = taskOrThrow(id);
			if (task.finishedAt !== undefined) throw new UserError(409, "The task has already ended");
			// A task that is starting has no record yet.
			await pumping;
			const record = store.get("run", id);
			if (record) {
				await harness.abortTask(record.harnessTaskId as TaskId, context);
				await harness.waitForTask(record.harnessTaskId as TaskId, context);
				// A run that faulted closes no records itself; its follower does, once it has seen to the machine.
				await following.get(id);
			} else close(store, id, "cancelled");
			void pump();
			return taskOrThrow(id);
		},

		retry(id: string): Task {
			const task = taskOrThrow(id);
			if (task.finishedAt === undefined) throw new UserError(409, "The task is still going");
			if (task.entryStage !== undefined && !options.factory()?.blueprint.stages[task.entryStage]) {
				throw new UserError(409, `The stage "${task.entryStage}" this task started at no longer exists`);
			}
			return create({ title: task.title, prompt: task.prompt, ...(task.entryStage !== undefined && { entryStage: task.entryStage }) });
		},

		async answer(gateId: string, text: string, extra: { by?: Author; feedback?: string; commentIds?: string[] } = {}): Promise<Gate> {
			const gate = store.get("gate", gateId);
			if (!gate) throw new UserError(404, "There is no such question");
			if (gate.status !== "open") throw new UserError(409, "This was already answered");
			if (!text.trim()) throw new UserError(400, "The answer is empty");
			if (extra.commentIds !== undefined && !Array.isArray(extra.commentIds)) throw new UserError(400, "Send a list of comment ids");
			const commentIds = Array.from(new Set(extra.commentIds ?? []));
			if (commentIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 256)) throw new UserError(400, "Send a list of comment ids");
			const branch = store.get("stageRun", gate.stageRunId)?.branch;
			const record = store.get("run", branch === undefined ? gate.taskId : `${gate.taskId}.${branch}`);
			if (!record) throw new UserError(409, "The task is not running");
			const details = {
				...(extra.by && { answeredBy: { id: extra.by.id, name: extra.by.name } }),
				...(extra.feedback !== undefined && { feedback: extra.feedback }),
			};
			const result = await harness.signal(record.harnessTaskId as TaskId, GateAnswer, gateId, { text: text.trim(), ...details, ...(commentIds.length > 0 && { commentIds }) }, context);
			if (result !== "delivered") throw new UserError(409, result === "duplicate" ? "This was already answered" : "The task no longer waits for this");
			// Marking here keeps the comments from being offered again before the task wakes; recovery marks them from the signal too.
			markCommentsSent(store, gate.taskId, gateId, commentIds);
			// The durable task records the same; doing it here too keeps the question from showing until it wakes.
			return store.put("gate", { ...gate, ...details, status: "answered", answer: text.trim(), answeredAt: Date.now() });
		},

		paused,
		setPaused(on: boolean): boolean {
			store.put("flag", { id: "paused", on });
			if (!on) void pump();
			return on;
		},

		pump,
		readPatch: host.readPatch,

		async message(taskId: string, text: string, by: Author, stageRunId?: string): Promise<TaskMessage> {
			taskOrThrow(taskId);
			if (!text.trim() || text.length > 8000) throw new UserError(400, "Write a message of 1 to 8000 characters");
			const working = store.list("stageRun", taskId).filter((run) =>
				run.status === "working" && run.conversationId !== undefined && (stageRunId === undefined || run.id === stageRunId),
			);
			if (working.length > 1) throw new UserError(409, "Several agents are working. Choose one to message");
			const idle = idleMessage();
			const run = working[0];
			if (!run) throw idle;
			const record: TaskMessage = { id: newId(), taskId, stageRunId: run.id, by: { id: by.id, name: by.name }, text, at: Date.now() };
			// Store before submitting: the discussion record and its stable request id survive a stop; a failed send removes both.
			// The pending mark comes first, so a stop between the writes leaves a flag to clear, never an unexamined message.
			store.put("flag", { id: pendingMessage(record.id), on: true });
			store.put("message", record);
			try {
				await deliverMessage(record);
			} catch (error) {
				store.remove("message", record.id);
				store.remove("flag", pendingMessage(record.id));
				throw error;
			}
			store.remove("flag", pendingMessage(record.id));
			return record;
		},

		async transcript(stageRunId: string): Promise<TranscriptItem[]> {
			return transcriptItems(await entriesFor(stageRunId), options.redact);
		},

		async trace(stageRunId: string): Promise<TraceItem[]> {
			return traceItems(await entriesFor(stageRunId), options.redact);
		},

		/** A sandbox apart from any task, gone when `use` is done. */
		async withSandbox<T>(key: string, runner: Runner, use: (env: ExecutionEnv) => Promise<T>): Promise<T> {
			const ref = await host.createSandbox(key, runner);
			store.put("release", { id: `${ref.provider}:${ref.id}`, ref, done: false });
			try {
				return await use(await host.sandboxEnv(ref, []));
			} finally {
				await host.release(ref);
			}
		},

		/** Opens a conversation with a model outside any task, without tools. Each call says one thing and returns the reply. */
		async converse(model: string, instructions: string): Promise<(content: string) => Promise<string>> {
			const conversation = await harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: { model: modelRef(model), tools: [], instructions, maxTurns: 1 } },
				context,
			);
			return async (content) => {
				const settled = await (await conversation.submit({ type: "input", content }, context)).wait(context);
				const reply = await replyOf(harness, settled, context);
				if ("reason" in reply) throw new Error(`The model gave no answer (${reply.reason})`);
				return reply.text;
			};
		},

		async close(): Promise<void> {
			closed = true;
			unsubscribe();
			await pumping;
			await harness.close(context);
		},
	};
}
