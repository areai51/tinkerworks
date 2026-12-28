import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UserError } from "./errors.ts";
import type { SandboxRef } from "./sandbox/types.ts";
import type { Activity, CheckResult, Comment, Factory, Finding, Gate, Invite, Person, Point, Proposal, Score, Sketch, StageRun, Task, TaskMessage } from "./contracts.ts";

/** What the UI and the improvement loop read. The harness's own SQLite file stays the source of truth for running work. */
interface Kinds {
	task: Task;
	stageRun: StageRun;
	check: CheckResult;
	score: Score;
	gate: Gate;
	finding: Finding;
	proposal: Proposal;
	/** Factory as it was when a task started, by revision, so edits never change a task under way. */
	factory: Factory;
	/** Engine bookkeeping of a task: harness ids and its sandbox. A branch that asks a person has one too, as "<taskId>.<branch>". */
	run: RunRecord;
	/** What the conversations of one line of work have cost: the main line by task id, a branch as "<taskId>.<branch>". */
	spend: { id: string; taskId: string; costUsd: number; tokens: number };
	flag: { id: string; on: boolean };
	/** Sandboxes to destroy: written before the attempt, so one that fails or is cut off is tried again at the next start. */
	release: { id: string; ref: SandboxRef; done: boolean };
	person: Person;
	invite: Invite;
	/** What a person's cookie or an invite link proves, by the hash of its secret. Owner credentials are bound to a hash of the server token. */
	credential: { id: string; personId?: string; inviteId?: string; tokenHash?: string; createdAt: number };
	activity: Activity;
	comment: Comment;
	message: TaskMessage;
	/** Canvas position, by stage name. */
	position: Point & { id: string };
	sketch: Sketch;
}

/** `sandbox` and `bases` say how to take the work out of the machine once the task is over, whatever way it ended. */
export interface RunRecord {
	id: string;
	taskId: string;
	conversationId: number;
	harnessTaskId: number;
	sandbox?: SandboxRef;
	bases?: Record<string, string>;
	/** Why the machine holds the only copy of some work. Set on the record of the task, and never cleared. */
	stranded?: string;
}

type Row = { data: string };

/**
 * One table of JSON records. Every write is an upsert on an id derived from the work (task, visit, attempt), so a phase
 * that runs again after a crash rewrites its records instead of adding new ones.
 */
/** One record as it was written. The kind says what the record is. */
export type Change = { [K in keyof Kinds]: { kind: K; record: Kinds[K] } }[keyof Kinds];

export const newId = () => randomBytes(8).toString("hex");

export class Store {
	#db: DatabaseSync;
	#listeners = new Set<(change: Change) => void>();

	#redact: (text: string) => string;

	/** `redact` sees every string value of a record before it is written: in the JSON text a secret would be escaped. */
	constructor(path: string, redact: (text: string) => string = (text) => text) {
		this.#redact = redact;
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.#db = new DatabaseSync(path);
		this.#db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS records (
				kind TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT, seq INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL,
				UNIQUE (kind, id)
			);
			CREATE INDEX IF NOT EXISTS records_task ON records (kind, task_id);
		`);
	}

	put<K extends keyof Kinds>(kind: K, record: Kinds[K] & { id?: string }, id = record.id): Kinds[K] {
		if (id === undefined) throw new Error(`${kind} record without an id`);
		const taskId = "taskId" in record ? String(record.taskId) : null;
		const existing = this.#db.prepare("SELECT task_id FROM records WHERE kind = ? AND id = ?").get(kind, id) as { task_id: string | null } | undefined;
		if (existing && existing.task_id !== taskId) throw new UserError(409, "A record with this id belongs to another task. Try again.");
		this.#db
			.prepare(
				"INSERT INTO records (kind, id, task_id, data) VALUES (?, ?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, task_id = excluded.task_id",
			)
			.run(kind, id, taskId, JSON.stringify(record, (_key, value) => (typeof value === "string" ? this.#redact(value) : value)));
		for (const listener of this.#listeners) listener({ kind, record } as Change);
		return record;
	}

	/** Adds a new record; an id that is already taken is refused, never silently replaced. */
	create<K extends keyof Kinds>(kind: K, record: Kinds[K] & { id: string }): Kinds[K] {
		if (this.get(kind, record.id)) throw new UserError(409, "That record already exists. Try again.");
		return this.put(kind, record);
	}

	get<K extends keyof Kinds>(kind: K, id: string): Kinds[K] | undefined {
		const row = this.#db.prepare("SELECT data FROM records WHERE kind = ? AND id = ?").get(kind, id) as Row | undefined;
		return row && (JSON.parse(row.data) as Kinds[K]);
	}

	/** Changes fields of an existing record; undefined when there is none. */
	patch<K extends keyof Kinds>(kind: K, id: string, change: Partial<Kinds[K]>): Kinds[K] | undefined {
		const current = this.get(kind, id);
		return current && this.put(kind, { ...current, ...change }, id);
	}

	remove(kind: keyof Kinds, id: string): void {
		const record = this.get(kind, id);
		if (!record) return;
		this.#db.prepare("DELETE FROM records WHERE kind = ? AND id = ?").run(kind, id);
		for (const listener of this.#listeners) listener({ kind, record } as Change);
	}

	/** In creation order. */
	list<K extends keyof Kinds>(kind: K, taskId?: string): Kinds[K][] {
		const rows = (
			taskId === undefined
				? this.#db.prepare("SELECT data FROM records WHERE kind = ? ORDER BY seq").all(kind)
				: this.#db.prepare("SELECT data FROM records WHERE kind = ? AND task_id = ? ORDER BY seq").all(kind, taskId)
		) as Row[];
		return rows.map((row) => JSON.parse(row.data) as Kinds[K]);
	}

	onChange(listener: (change: Change) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	close(): void {
		this.#db.close();
	}
}
