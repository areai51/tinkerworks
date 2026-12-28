/**
 * Shared types: the resolved factory, the records the engine writes, and the HTTP API the web UI reads.
 * No imports and no runtime code, so the browser bundle can use it too.
 */

// ---------------------------------------------------------------- factory (files on disk, resolved)

export interface Edge {
	/** Sibling stage name, or "end" to finish the enclosing scope. */
	stage: string;
	/** Natural-language condition judged by the scope's worker. Absent: unconditional. */
	when?: string;
}

export interface GateSpec {
	name: string;
	when?: string;
	prompt: string;
	outputs: string;
}

export interface StageSpec {
	name: string;
	displayName?: string;
	description?: string;
	/** Worker that performs a leaf stage, or drives a nested scope. */
	worker: string;
	/** Name of the enclosing nested scope stage; undefined at the root. */
	parent?: string;
	inputs?: string;
	outputs?: string;
	/** Prompt text, already read from its file. Undefined for a nested scope. */
	prompt?: string;
	gates: GateSpec[];
	to: Edge[];
	/** Entry edges, only for a nested scope. */
	start?: Edge[];
	/** Makes a nested scope parallel, from the stage's `x-tinkerworks.parallel`. */
	parallel?: Parallel;
}

/**
 * How the work divides inside a parallel scope. "branches": every start stage runs at the same time. "split": the
 * scope's worker cuts the work into at most `maxParts` pieces, and each goes through the scope on its own.
 */
export type Parallel = { mode: "branches" } | { mode: "split"; maxParts: number };

export interface Blueprint {
	/** The foreman. */
	worker: string;
	start: Edge[];
	/** Every stage of every scope by its globally unique name, in file order. */
	stages: Record<string, StageSpec>;
}

export interface Worker {
	name: string;
	description?: string;
	role: string;
	/** "provider/modelId" after inheritance. */
	model: string;
	reasoningLevel?: string;
	/** Runner name after inheritance. */
	runner?: string;
	/** Names of secrets the worker's commands may see. */
	secrets: string[];
	prompt: string;
	/** Skill name -> SKILL.md text; worker skills win over factory skills. */
	skills: Record<string, string>;
}

export type SandboxProviderName = "local" | "instabox" | "boat" | "cloudflare";

export interface Runner {
	name: string;
	description?: string;
	/** From `x-tinkerworks.provider`. */
	provider: SandboxProviderName;
	image?: string;
	vcpus?: number;
	memoryGb?: number;
	setupCommands: string[];
}

export interface Scorer {
	slug: string;
	name: string;
	description?: string;
	workers?: string[];
	stages?: string[];
	/** True for `scopeMode: task`. */
	wholeTask: boolean;
	labels: { value: string; score: number; description?: string }[];
	passingScore: number;
	samplingRate: number;
	model: string;
	rubric: string;
}

export interface Automation {
	name: string;
	displayName?: string;
	enabled: boolean;
	/** Blueprint stage to enter; undefined starts at the blueprint's start. */
	stage?: string;
	triggers: { provider: string; event: string; cron?: string; filter?: Record<string, unknown> }[];
	prompt: string;
}

/** off: never runs. shadow: runs and is recorded, never stops work. blocking: a failure sends the work back. */
export type ValidatorMode = "off" | "shadow" | "blocking";

/**
 * A deterministic check, `x-tinkerworks/validators/<slug>/`: `validator.yaml`, `check.sh`, and the proof that the
 * check works, `fixtures/good/**` (must pass) and `fixtures/bad/**` (must fail).
 */
export interface Validator {
	slug: string;
	description: string;
	/** Leaf stages after which it runs. */
	stages: string[];
	mode: ValidatorMode;
	origin: "human" | "generated";
	timeoutSeconds: number;
	/** Contents of check.sh. Exit 0 passes. Runs with the task's workspace as working directory. */
	script: string;
	/** Relative path -> content. */
	fixtures: { good: Record<string, string>; bad: Record<string, string> };
}

export interface Repository {
	owner: string;
	name: string;
	codeForge?: string;
	deferred: boolean;
}

/** An OpenAI-, Anthropic- or Responses-compatible endpoint from `factory.yaml` `x-tinkerworks.providers`. */
export interface CustomProvider {
	id: string;
	name?: string;
	baseUrl: string;
	api: "openai-completions" | "openai-responses" | "anthropic-messages";
	/** Environment variable holding the key. Absent: the endpoint needs none. */
	apiKeyEnv?: string;
	models: { id: string; name?: string; contextWindow: number; maxTokens: number; reasoning?: boolean }[];
}

/** `factory.yaml` `x-tinkerworks`, with defaults applied. */
export interface FactorySettings {
	providers: CustomProvider[];
	/** Work-in-progress limit: tasks an agent is actively working on at once. Default 2. One you just answered goes on at once, even above it. */
	maxActiveTasks: number;
	/** Times one stage may be sent back by blocking checks before a person is asked. Default 3. */
	maxFixAttempts: number;
	/** Stage visits in one task before it is stopped as a loop. Default 30. */
	maxStageVisits: number;
	/** Model that drafts validators; defaults to the foreman's. */
	improveModel: string;
}

export interface FactoryIssue {
	severity: "error" | "warning";
	/** Path relative to the factory root. */
	path: string;
	message: string;
	/** Stage it is about, when it is about one. Set by the blueprint editor's check. */
	stage?: string;
}

export interface Factory {
	/** Absolute path. */
	root: string;
	/** Hash over every factory file; changes when any does. */
	revision: string;
	name: string;
	description?: string;
	repositories: Repository[];
	blueprint: Blueprint;
	workers: Record<string, Worker>;
	runners: Record<string, Runner>;
	scorers: Record<string, Scorer>;
	automations: Record<string, Automation>;
	validators: Record<string, Validator>;
	settings: FactorySettings;
}

/** `factory` is present exactly when no issue has severity "error". */
export interface LoadResult {
	factory?: Factory;
	issues: FactoryIssue[];
	/** Every file, relative path sorted, for the component browser. */
	files: string[];
}

// ---------------------------------------------------------------- records

export type TaskStatus = "queued" | "running" | "waiting" | "done" | "failed" | "cancelled";

export interface Task {
	id: string;
	title: string;
	prompt: string;
	/** "user" or "automation:<name>". */
	source: string;
	/** Who added it, for "user". Absent on tasks from before people had names. */
	createdBy?: Author;
	status: TaskStatus;
	/** Stage to enter instead of the blueprint's start, for automations that name one. */
	entryStage?: string;
	/** Current or last stage. */
	stage?: string;
	/** Final output when done, reason when failed. */
	result?: string;
	factoryRevision: string;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	costUsd: number;
	tokens: number;
}

export interface StageRun {
	/** "<taskId>.<visit>", or "<taskId>.<branch>.<visit>" inside a parallel stage. */
	id: string;
	taskId: string;
	/** Position in the task. Branches of one parallel stage count on from it side by side, so they share numbers. */
	visit: number;
	/** The branch this ran in: "<visit that divided>-<number>", nested ones joined with ".". Undefined on the main line. */
	branch?: string;
	/** What that branch is about. */
	part?: string;
	stage: string;
	worker: string;
	conversationId?: string;
	/** "branching": a parallel stage whose branches are at work. */
	status: "working" | "branching" | "checking" | "waiting" | "done" | "failed" | "cancelled";
	/** 1, plus one for every time blocking checks sent it back. */
	attempts: number;
	startedAt: number;
	finishedAt?: number;
	/** Time spent waiting on people within the stage. */
	waitMs: number;
	output?: string;
	/** Where the scope's worker sent the work next, and why. */
	nextStage?: string;
	nextReason?: string;
	costUsd: number;
	tokens: number;
}

export interface CheckResult {
	id: string;
	taskId: string;
	stageRunId: string;
	stage: string;
	validator: string;
	mode: ValidatorMode;
	attempt: number;
	/** "error": the check itself could not run (timeout, sandbox failure); never counted as a pass. */
	outcome: "pass" | "fail" | "error";
	output: string;
	durationMs: number;
	at: number;
}

export interface Score {
	id: string;
	taskId: string;
	stageRunId?: string;
	stage?: string;
	scorer: string;
	label: string;
	score: number;
	passed: boolean;
	rationale: string;
	at: number;
}

export interface Gate {
	id: string;
	taskId: string;
	stageRunId: string;
	stage: string;
	/**
	 * Gate name. Two are opened by the engine: "checks" when blocking checks kept failing (choices "retry", "accept",
	 * "stop") and "blocked" when a worker says it cannot do the work (free-text guidance, or "stop").
	 */
	name: string;
	prompt: string;
	/** What answers are expected, in words. */
	outputs: string;
	/** Quick answers for buttons, when the gate has a fixed vocabulary; otherwise empty. */
	choices: string[];
	/** The work to be judged. */
	context: string;
	status: "open" | "answered" | "cancelled";
	answer?: string;
	/** Review comments sent along with the answer, as text for the workers of later stages. Never read as a choice. */
	feedback?: string;
	answeredBy?: Author;
	/** GET /api/gates/:id/patch has the changes as they were when the question opened. */
	hasPatch?: boolean;
	openedAt: number;
	answeredAt?: number;
}

export type FindingKind =
	/** One stage takes most of the working time. */
	| "slow-stage"
	/** Work piles up waiting for a person. */
	| "human-bottleneck"
	/** Blocking checks or edges keep sending a stage back. */
	| "rework"
	/** A scorer keeps failing a stage. */
	| "low-quality"
	/** A review passed work that a person, check or scorer later rejected. */
	| "review-miss"
	/** A check fails work that people then accept. */
	| "noisy-check";

export interface Finding {
	/** Stable per kind and subject, so a repeated analysis updates it. */
	id: string;
	kind: FindingKind;
	/** Stage, scorer or validator name. */
	subject: string;
	title: string;
	detail: string;
	/** 0..1, for ordering. */
	severity: number;
	/** Numbers behind it, for display: label -> formatted value. */
	evidence: Record<string, string>;
	taskIds: string[];
	status: "open" | "dismissed" | "resolved";
	firstSeen: number;
	lastSeen: number;
}

export interface Proposal {
	id: string;
	findingId: string;
	/** Validator slug it would create. */
	slug: string;
	title: string;
	rationale: string;
	/** Paths relative to the validator's folder -> content. */
	files: Record<string, string>;
	/**
	 * drafting: a model is writing it. unproven: its own fixtures did not behave, so it cannot be used.
	 * shadow: installed, recording only. blocking: a person promoted it. rejected: a person removed it.
	 */
	status: "drafting" | "unproven" | "shadow" | "blocking" | "rejected";
	/** Log of running the check on its good and bad fixtures. */
	proof?: { goodPassed: boolean; badFailed: boolean; log: string };
	error?: string;
	createdAt: number;
	decidedAt?: number;
}

// ---------------------------------------------------------------- HTTP API (JSON; errors are { error: string })

/** GET /api/overview */
export interface Overview {
	name: string;
	description?: string;
	/** False when the factory files have errors: running tasks go on with the last good version, new ones are refused. */
	healthy: boolean;
	issues: FactoryIssue[];
	/** The line is stopped: running stages finish their current step, nothing new starts. */
	paused: boolean;
	counts: Record<TaskStatus, number>;
	openGates: Gate[];
	/** Newest first, at most 50. */
	tasks: Task[];
	openFindings: number;
}

/** GET /api/tasks/:id */
export interface TaskDetail {
	task: Task;
	stageRuns: StageRun[];
	checks: CheckResult[];
	scores: Score[];
	gates: Gate[];
	/** Leaf and parallel stages in file order, for the progress rail. */
	stages: { name: string; displayName?: string }[];
	/** GET /api/tasks/:id/patch downloads everything the task changed, for `git apply`. */
	hasPatch: boolean;
}

/** GET /api/stage-runs/:id/transcript */
export interface TranscriptItem {
	id: string;
	role: "user" | "assistant" | "tool";
	/** Message text, or the tool's output. */
	text: string;
	/** Tool name for "tool"; undefined otherwise. */
	tool?: string;
	/** Tool arguments as short text. */
	args?: string;
	isError?: boolean;
}

/** GET /api/factory */
export interface FactoryView {
	factory?: Factory;
	issues: FactoryIssue[];
	files: string[];
}

/** GET /api/factory/file?path= */
export interface FactoryFile {
	path: string;
	content: string;
	/** Send back as baseHash when saving; a mismatch is a 409. */
	hash: string;
}

export interface StageStats {
	stage: string;
	runs: number;
	/** Median working time without waiting on people. */
	medianWorkMs: number;
	p90WorkMs: number;
	medianWaitMs: number;
	/** Share of runs that blocking checks sent back at least once. */
	reworkRate: number;
	/** Share of scores that passed; undefined without scores. */
	passRate?: number;
	costUsd: number;
}

export interface ValidatorStats {
	slug: string;
	mode: ValidatorMode;
	runs: number;
	fails: number;
	/** Failed, yet the work was accepted by a person afterwards. */
	falseAlarms: number;
}

/** GET /api/improve */
export interface ImproveView {
	stages: StageStats[];
	validators: ValidatorStats[];
	findings: Finding[];
	proposals: Proposal[];
	/** Tasks finished so far; findings need a few before they mean anything. */
	finishedTasks: number;
}

/** GET /api/settings */
export interface SettingsView {
	factoryRoot: string;
	modelProviders: { id: string; name: string; custom: boolean; configured: boolean; usedBy: string[] }[];
	sandboxes: {
		provider: SandboxProviderName;
		available: boolean;
		/** Why not available, or a caution. */
		note?: string;
		usedBy: string[];
	}[];
	/** Secret names the factory refers to and whether the server has a value; never the value. */
	secrets: { name: string; present: boolean }[];
}

/**
 * GET /api/events: server-sent events named "change" with this as data. Refetch what you show; it carries no content.
 */
export interface ChangeEvent {
	topic: "task" | "factory" | "improve" | "comment" | "canvas" | "people";
	/** Task id for "task" and "comment". */
	id?: string;
}

// ---------------------------------------------------------------- people

/** Each role can do what the ones before it can. The table in src/server/access.ts says what that is. */
export type Role = "viewer" | "reviewer" | "collaborator" | "owner";
export type GuestRole = Exclude<Role, "owner">;

/** Who did something. Kept with the thing, so it still reads right after the person is gone. The owner's id is "owner". */
export interface Author {
	id: string;
	name: string;
}

export interface Me extends Author {
	role: Role;
	/** Invited to this one task only: nothing else of the factory exists for them. Never set for a collaborator or the owner. */
	taskId?: string;
}

/** GET /api/session */
export interface Session {
	authenticated: boolean;
	me?: Me;
}

export interface Person extends Author {
	role: GuestRole;
	taskId?: string;
	createdAt: number;
	lastSeenAt?: number;
	/** Their sessions stopped working then. The record stays for the history. */
	removedAt?: number;
}

/** A link that works once. The secret is only in the reply that made it; the server keeps a hash. */
export interface Invite {
	id: string;
	role: GuestRole;
	taskId?: string;
	/** Signs this person in on another device instead of adding someone new. */
	personId?: string;
	createdAt: number;
	expiresAt: number;
	acceptedAt?: number;
	acceptedBy?: Author;
	revokedAt?: number;
}

/** What people did, newest first. `action` completes "<name> …", such as "answered a gate". */
export interface Activity {
	id: string;
	at: number;
	by: Author;
	action: string;
	/** What it was done to: a file, a task title, a person's name. */
	subject?: string;
	taskId?: string;
}

/** GET /api/people */
export interface PeopleView {
	/** Without removed ones. */
	people: Person[];
	/** Open ones only. */
	invites: Invite[];
	/** At most 100. */
	activity: Activity[];
}

// ---------------------------------------------------------------- comments and conversation

/** What a comment is about. `patch` is a gate id, or the task id for the task's final changes. */
export type CommentAnchor =
	| { kind: "task" }
	| { kind: "output"; stageRunId: string; quote?: string }
	| { kind: "diff"; patch: string; path: string; side: "old" | "new"; line: number; endLine?: number; quote?: string };

export interface Comment {
	id: string;
	taskId: string;
	by: Author;
	body: string;
	anchor: CommentAnchor;
	createdAt: number;
	resolvedAt?: number;
	resolvedBy?: Author;
	/** The gate whose answer carried it to the agent. */
	sentWith?: string;
}

/** Something a person told a working agent. */
export interface TaskMessage {
	id: string;
	taskId: string;
	stageRunId: string;
	by: Author;
	text: string;
	at: number;
}

/** GET /api/tasks/:id/discussion */
export interface Discussion {
	comments: Comment[];
	messages: TaskMessage[];
}

/** GET /api/stage-runs/:id/trace, in time order. */
export interface TraceItem {
	id: string;
	kind: "model" | "tool";
	/** Model or tool name. */
	name: string;
	/** Tool arguments or the start of the reply, short. */
	detail?: string;
	startedAt: number;
	/** Absent when the records do not say. */
	durationMs?: number;
	inputTokens?: number;
	outputTokens?: number;
	cachedTokens?: number;
	costUsd?: number;
	isError?: boolean;
}

// ---------------------------------------------------------------- blueprint editor

/** `was`: its place among the same stage's routes when the draft began. Absent for a new route. */
export interface RouteDraft extends Edge {
	was?: number;
}

/** `was`: the name it had in the same stage when the draft began. Absent for a new gate. */
export interface GateDraft extends GateSpec {
	was?: string;
}

/** One stage as drawn. Everything of StageSpec, plus what it was when the draft began. */
export interface StageDraft extends StageSpec {
	/** Absent for a new stage. Differs from `name` after a rename. */
	was?: string;
	gates: GateDraft[];
	to: RouteDraft[];
	start?: RouteDraft[];
}

export interface BlueprintDraft {
	/** Factory.revision the draft began from; another one now is a 409. */
	revision: string;
	start: RouteDraft[];
	stages: StageDraft[];
}

/** POST /api/factory/blueprint/check. Writes nothing. */
export interface BlueprintCheck {
	issues: FactoryIssue[];
	/** Files a save would write or remove. */
	changes: { path: string; kind: "create" | "change" | "delete" }[];
}

// ---------------------------------------------------------------- canvas

export interface Point {
	x: number;
	y: number;
}

export type SketchColor = "ink" | "gold" | "green" | "red" | "blue";

export type Sketch = { id: string; by: Author; at: number; color: SketchColor } & (
	| { kind: "stroke"; points: Point[] }
	/** editedBy: who wrote the text as it is now, when that is not its author. */
	| { kind: "note"; x: number; y: number; width: number; height: number; text: string; editedBy?: Author }
);

/** GET /api/canvas. Kept by the server and not in the factory's files: moving a box is not a change to the workflow. */
export interface CanvasView {
	/** By stage name, plus "start" and "end". Inside a scope, relative to it. Anything missing is laid out by the browser. */
	positions: Record<string, Point>;
	sketches: Sketch[];
}

/** One open page of someone. Sent whole as the "presence" event of GET /api/events whenever it changes. */
export interface Presence {
	/** Made up by the page, so two tabs of one person are two cursors. */
	client: string;
	by: Author;
	/** "canvas" or "task:<id>". */
	view: string;
	/** In canvas coordinates. Absent when the pointer is elsewhere. */
	cursor?: Point;
}

/*
 * Writes:
 *   POST   /api/tasks                    { title?: string, prompt: string }   -> Task (201)
 *   POST   /api/tasks/:id/cancel                                              -> Task
 *   POST   /api/tasks/:id/retry                                               -> Task (201), a new task, same prompt
 *   POST   /api/gates/:id/answer         { answer: string }                   -> Gate (409 when already answered)
 *   PUT    /api/factory/file             { path, content, baseHash: string | null }  null creates a file
 *                                        -> FactoryFile; 422 { error, issues } when the factory would become invalid
 *   DELETE /api/factory/file?path=&baseHash=                                  -> { ok: true }, same 409 and 422
 *   POST   /api/improve/analyze                                               -> ImproveView
 *   POST   /api/findings/:id/dismiss                                          -> Finding
 *   POST   /api/findings/:id/propose                                          -> Proposal (202, status "drafting")
 *   POST   /api/proposals/:id/promote                                         -> Proposal, now "blocking"
 *   POST   /api/proposals/:id/reject                                          -> Proposal, validator removed
 *   POST   /api/validators/:slug/mode    { mode: ValidatorMode }              -> Validator; a person's one-tap demotion
 *   POST   /api/line                     { paused: boolean }                  -> { paused: boolean }
 *
 *   PUT    /api/factory/blueprint        BlueprintDraft                       -> FactoryView; 409, or 422 with issues
 *   POST   /api/factory/blueprint/check  BlueprintDraft                       -> BlueprintCheck
 *
 *   POST   /api/invites                  { role, taskId?, personId? }         -> { invite: Invite, secret: string } (201)
 *   DELETE /api/invites/:id                                                   -> { ok: true }
 *   PATCH  /api/people/:id               { role }                             -> Person
 *   DELETE /api/people/:id                                                    -> { ok: true }
 *   POST   /api/join                     { secret, name? }                    -> Session, and sets the cookie. No session
 *                                        needed. The page is #/join/<secret>
 *   DELETE /api/session                                                       -> { ok: true }, signs out
 *
 *   POST   /api/tasks/:id/comments       { body, anchor: CommentAnchor }      -> Comment (201)
 *   PATCH  /api/comments/:id             { body?, resolved?: boolean }        -> Comment; the text only by its author
 *   DELETE /api/comments/:id                                                  -> { ok: true }; its author or the owner
 *   POST   /api/gates/:id/answer         { answer, commentIds?: string[] }    -> Gate; sends those comments along
 *   GET    /api/gates/:id/patch                                               -> text/x-patch
 *   POST   /api/tasks/:id/message        { text, stageRunId? }                -> TaskMessage (201); 409 when no agent is
 *                                        working, or several are and stageRunId does not say which
 *
 *   PUT    /api/canvas/positions         { positions: Record<string, Point | null> }  merges; null forgets -> CanvasView
 *   POST   /api/canvas/sketches          Sketch without id, by and at         -> Sketch (201);
 *                                        key?: sent again with the same key, a person's request gives the same sketch
 *   PATCH  /api/canvas/sketches/:id      a note's x, y, width, height, text, color -> Sketch;
 *                                        was?: the text it replaces, 409 when someone else wrote another since
 *   DELETE /api/canvas/sketches/:id                                           -> { ok: true }; its author or a collaborator
 *   POST   /api/canvas/sketches/task     { ids: string[], texts: Record<string, string>, prompt?: string } -> Task (201);
 *                                        texts: each chosen note as the sender saw it, 409 when one changed since
 *   POST   /api/presence                 { client, view, cursor? }            -> { ok: true }; again within 10 s, or it fades
 *   DELETE /api/presence/:client                                              -> { ok: true }
 *
 * Every request except /api/session and /api/join needs a session: POST /api/session { token } signs the owner in.
 * 401 anywhere means "show the sign-in screen"; 403 means the role does not allow it.
 */
