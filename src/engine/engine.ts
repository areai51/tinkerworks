import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	configure,
	type ConversationId,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	type Report,
	type TaskId,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, str } from "@earendil-works/pi-schema";
import type { Factory, Gate, Runner, SandboxProviderName, Task, TranscriptItem } from "../contracts.ts";
import type { SandboxProvider, SandboxRef } from "../sandbox/types.ts";
import type { RunRecord, Store } from "../store.ts";
import { modelRef } from "./models.ts";
import { answerText, createTasks, GateAnswer, type Host, message, newId, SeatDoc } from "./run.ts";
import { clip } from "./prompts.ts";
import { workspacePatch } from "./workspace.ts";

const context = BACKGROUND_CONTEXT;

export class UserError extends Error {
	status: 400 | 404 | 409;
	constructor(status: 400 | 404 | 409, message: string) {
		super(message);
		this.name = "UserError";
		this.status = status;
	}
}

export interface EngineOptions {
	dataDir: string;
	store: Store;
	sandboxes: Record<SandboxProviderName, SandboxProvider>;
	/** The factory files as they are, or undefined while they have errors: no new work starts then. */
	factory: () => Factory | undefined;
	/** The last version without errors. Its checks keep guarding work under way while the files are broken. */
	lastGood: () => Factory | undefined;
	models: () => Models;
	/** Value of a secret by name. */
	secret: (name: string) => string | undefined;
	/** Replaces secret values in text that is kept or shown. */
	redact: (text: string) => string;
	onReport?: (report: Report) => void;
	log?: (line: string) => void;
}

export type Engine = Awaited<ReturnType<typeof openEngine>>;

export async function openEngine(options: EngineOptions) {
	const { store, sandboxes, dataDir } = options;
	const patches = join(dataDir, "patches");
	await mkdir(patches, { recursive: true });
	let harness: Harness;

	const variables = (names: string[]) =>
		Object.fromEntries(names.flatMap((name) => (options.secret(name) === undefined ? [] : [[name, options.secret(name)!]])));

	const factoryOf = (task: Task): Factory => {
		const factory = store.get("factory", task.factoryRevision);
		if (!factory) throw new Error(`Factory revision ${task.factoryRevision} is not stored`);
		return factory;
	};

	const release = async (ref: SandboxRef) => {
		const record = { id: `${ref.provider}:${ref.id}`, ref, done: false };
		store.put("release", record);
		await sandboxes[ref.provider].destroy(ref);
		store.put("release", { ...record, done: true });
	};

	const host: Host = {
		store,
		harness: () => harness,
		current: options.lastGood,
		factoryOf,
		paused: () => paused(),
		async createSandbox(task, runner) {
			const provider = sandboxes[runner.provider];
			const missing = provider.unavailable();
			if (missing) throw new Error(`The sandbox "${runner.provider}" is not available: ${missing}`);
			return provider.create(task.id, runner);
		},
		sandboxEnv: async (ref, secrets) => sandboxes[ref.provider].env(ref, variables(secrets)),
		// A local workspace is a folder the person may want to look at; a cloud machine costs money until it is gone.
		releaseSandbox: async (ref) => (ref.provider === "local" ? undefined : release(ref)),
		savePatch: (line, patch) => writeFile(join(patches, `${line}.patch`), options.redact(patch)),
		readPatch: (line) => readFile(join(patches, `${line}.patch`), "utf8").catch(() => ""),
		hasSecret: (name) => options.secret(name) !== undefined,
	};
	const { RunTask, ScoreTask, close } = createTasks(host);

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

	const paused = () => store.get("flag", "paused")?.on ?? false;

	/**
	 * The machine of a task whose durable task ended without clearing up: saves its work, then lets it go. Returns what
	 * to add to the reason when it stays instead, because it may hold the only copy of the work.
	 */
	const salvage = async (record: RunRecord): Promise<string> => {
		const { sandbox, bases } = store.get("run", record.id) ?? record;
		// A release on record means the work was collected before.
		if (!sandbox || store.get("release", `${sandbox.provider}:${sandbox.id}`)) return "";
		try {
			if (store.list("stageRun", record.taskId).some((run) => run.status === "branching")) throw new Error("its parallel branches were still at work");
			if (bases) await host.savePatch(record.taskId, await workspacePatch(await host.sandboxEnv(sandbox, []), bases));
		} catch (error) {
			return `\nThe work is still in the ${sandbox.provider} sandbox ${sandbox.id}: ${message(error)}`;
		}
		// A closed engine writes nothing more; the next start does this again.
		if (!closed) await host.releaseSandbox(sandbox).catch((error: unknown) => options.log?.(`Could not remove sandbox ${sandbox.id}: ${message(error)}`));
		return "";
	};

	/** Settles the records if the durable task ends without doing so itself: a fault, or a crash loop. */
	const follow = (record: RunRecord) => {
		harness.waitForTask(record.harnessTaskId as TaskId, context).then(
			async ({ state }) => {
				const { outcome } = state;
				const unfinished = () => !closed && store.get("task", record.taskId)?.finishedAt === undefined;
				if (unfinished() && outcome.status !== "completed") {
					const detail = "error" in outcome && outcome.error ? `: ${outcome.error.message}` : "";
					const kept = await salvage(record);
					// The records are closed last, so a start after a crash in between follows the task again.
					if (unfinished()) close(record.taskId, outcome.status === "aborted" ? "cancelled" : "failed", `The run ended unexpectedly (${outcome.status})${detail}${kept}`);
				}
				if (!closed) pump();
			},
			// The harness closed; the next start follows the task again.
			() => undefined,
		).catch((error: unknown) => options.log?.(`Could not settle task ${record.taskId}: ${message(error)}`));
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
					close(next.id, "failed", `Could not start: ${message(error)}`);
				}
			}
		});
		return pumping;
	};
	// A task that starts waiting for a person frees its place.
	const unsubscribe = store.onChange((kind, record) => {
		if (kind === "task" && ["waiting", "done", "failed", "cancelled"].includes((record as Task).status)) void pump();
	});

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
			if (!done) void release(ref).catch((error: unknown) => options.log?.(`Could not remove sandbox ${ref.id}: ${message(error)}`));
		}
		harness.resume();
		await pump();
	};
	await recover();

	const taskOrThrow = (id: string): Task => {
		const task = store.get("task", id);
		if (!task) throw new UserError(404, "There is no such task");
		return task;
	};

	return {
		harness,
		host,

		/** Queues a task on the factory as it is now. */
		create(input: { title?: string; prompt: string; source?: string; entryStage?: string }): Task {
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
				...(input.entryStage !== undefined && { entryStage: input.entryStage }),
				status: "queued",
				factoryRevision: factory.revision,
				createdAt: Date.now(),
				costUsd: 0,
				tokens: 0,
			});
			void pump();
			return task;
		},

		async cancel(id: string): Promise<Task> {
			const task = taskOrThrow(id);
			if (task.finishedAt !== undefined) throw new UserError(409, "The task has already ended");
			// A task that is starting has no record yet.
			await pumping;
			const record = store.get("run", id);
			if (record) {
				await harness.abortTask(record.harnessTaskId as TaskId, context);
				await harness.waitForTask(record.harnessTaskId as TaskId, context);
			}
			if (taskOrThrow(id).finishedAt === undefined) close(id, "cancelled");
			void pump();
			return taskOrThrow(id);
		},

		retry(id: string): Task {
			const task = taskOrThrow(id);
			if (task.finishedAt === undefined) throw new UserError(409, "The task is still going");
			if (task.entryStage !== undefined && !options.factory()?.blueprint.stages[task.entryStage]) {
				throw new UserError(409, `The stage "${task.entryStage}" this task started at no longer exists`);
			}
			return this.create({ title: task.title, prompt: task.prompt, ...(task.entryStage !== undefined && { entryStage: task.entryStage }) });
		},

		async answer(gateId: string, text: string): Promise<Gate> {
			const gate = store.get("gate", gateId);
			if (!gate) throw new UserError(404, "There is no such question");
			if (gate.status !== "open") throw new UserError(409, "This was already answered");
			if (!text.trim()) throw new UserError(400, "The answer is empty");
			const branch = store.get("stageRun", gate.stageRunId)?.branch;
			const record = store.get("run", branch === undefined ? gate.taskId : `${gate.taskId}.${branch}`);
			if (!record) throw new UserError(409, "The task is not running");
			const result = await harness.signal(record.harnessTaskId as TaskId, GateAnswer, gateId, { text: text.trim() }, context);
			if (result !== "delivered") throw new UserError(409, result === "duplicate" ? "This was already answered" : "The task no longer waits for this");
			// The durable task records the same; doing it here too keeps the question from showing until it wakes.
			return store.put("gate", { ...gate, status: "answered", answer: text.trim(), answeredAt: Date.now() });
		},

		paused,
		setPaused(on: boolean): boolean {
			store.put("flag", { id: "paused", on });
			if (!on) void pump();
			return on;
		},

		pump,
		readPatch: host.readPatch,

		async transcript(stageRunId: string): Promise<TranscriptItem[]> {
			const run = store.get("stageRun", stageRunId);
			if (!run) throw new UserError(404, "There is no such stage visit");
			if (run.conversationId === undefined) return [];
			const conversation = await harness.conversation(Number(run.conversationId) as ConversationId, context);
			if (!conversation) return [];
			const page = await conversation.entries({ order: "descending" }, 400, undefined, context);
			const items = [...page.items].reverse().flatMap((entry) =>
				(entry.model ?? []).flatMap((part, index): TranscriptItem[] => {
					const id = `${entry.id}.${index}`;
					if (part.role === "system") return [];
					const text = typeof part.content === "string" ? part.content : part.content.map((item) => (item.type === "text" ? item.text : "")).join("");
					if (part.role === "toolResult") return [{ id, role: "tool", tool: part.toolName, text: clip(text, 20_000), isError: part.isError }];
					if (part.role === "user") return [{ id, role: "user", text }];
					if (part.role !== "assistant") return [];
					const calls = part.content.flatMap((item, call): TranscriptItem[] =>
						item.type === "toolCall" ? [{ id: `${id}.${call}`, role: "assistant", tool: item.name, args: clip(JSON.stringify(item.arguments), 4_000), text: "" }] : [],
					);
					const failure = part.errorMessage ? [{ id: `${id}.error`, role: "assistant" as const, text: part.errorMessage, isError: true }] : [];
					return [...(text ? [{ id, role: "assistant" as const, text }] : []), ...calls, ...failure];
				}),
			);
			return items.map((item) => ({ ...item, text: options.redact(item.text), ...(item.args !== undefined && { args: options.redact(item.args) }) }));
		},

		/** A sandbox apart from any task, gone when `use` is done. */
		async withSandbox<T>(key: string, runner: Runner, use: (env: ExecutionEnv) => Promise<T>): Promise<T> {
			const provider = sandboxes[runner.provider];
			const missing = provider.unavailable();
			if (missing) throw new Error(`The sandbox "${runner.provider}" is not available: ${missing}`);
			const ref = await provider.create(key, runner);
			store.put("release", { id: `${ref.provider}:${ref.id}`, ref, done: false });
			try {
				return await use(await provider.env(ref, {}));
			} finally {
				await release(ref);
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
				if (settled.status !== "done" || settled.type !== "input") {
					throw new Error(`The model gave no answer (${"reason" in settled ? settled.reason : settled.status})`);
				}
				return answerText(harness, conversation.id, settled.answer as never, context);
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
