import type { CheckResult, Factory, Finding, FindingKind, Gate, Score, StageRun, StageStats, Task, ValidatorStats } from "../contracts.ts";
import { leafStages } from "../engine/blueprint.ts";

/** Fewer cases than this say more about chance than about the factory. */
const MIN_CASES = 3;
/** Only recent work counts, so a finding goes away once the factory got better. */
const WINDOW = 25;

/** How a person lets work through. Any other answer asks for changes, or cannot be told. */
const ACCEPTED = /^\W*(accept|approve|yes|ok|good|lgtm|ship)/i;

export interface History {
	tasks: Task[];
	runs: StageRun[];
	checks: CheckResult[];
	scores: Score[];
	gates: Gate[];
}

type Observation = Omit<Finding, "status" | "firstSeen" | "lastSeen">;

/** The latest finished tasks and everything recorded about them. */
export function recent(history: History): History {
	const tasks = history.tasks
		.filter((task) => task.status === "done" || task.status === "failed")
		.sort((a, b) => b.finishedAt! - a.finishedAt!)
		.slice(0, WINDOW);
	const ids = new Set(tasks.map((task) => task.id));
	const of = <T extends { taskId: string }>(records: T[]) => records.filter((record) => ids.has(record.taskId));
	return { tasks, runs: of(history.runs), checks: of(history.checks), scores: of(history.scores), gates: of(history.gates) };
}

/** Visits whose work a blocking check sent back at least once. */
const sentBack = (checks: CheckResult[]) =>
	new Set(checks.filter((check) => check.mode === "blocking" && check.outcome === "fail").map((check) => check.stageRunId));

export function stageStats(factory: Factory, { runs, scores, checks }: History): StageStats[] {
	const returned = sentBack(checks);
	return leafStages(factory.blueprint).map(({ name }) => {
		const own = finished(runs, name);
		const graded = scores.filter((score) => score.stage === name);
		const work = own.map(workMs);
		return {
			stage: name,
			runs: own.length,
			medianWorkMs: quantile(work, 0.5),
			p90WorkMs: quantile(work, 0.9),
			medianWaitMs: quantile(own.map((run) => run.waitMs), 0.5),
			reworkRate: share(own, (run) => returned.has(run.id)),
			...(graded.length > 0 && { passRate: share(graded, (score) => score.passed) }),
			costUsd: own.reduce((sum, run) => sum + run.costUsd, 0),
		};
	});
}

export function validatorStats(factory: Factory, { tasks, checks, gates }: History): ValidatorStats[] {
	const status = new Map(tasks.map((task) => [task.id, task.status]));
	return Object.values(factory.validators).map(({ slug, mode }) => {
		const verdicts = finalVerdicts(checks.filter((check) => check.validator === slug));
		const fails = verdicts.filter((check) => check.outcome === "fail");
		// A person looked at the failing work, or at what became of it, and let it through.
		const falseAlarms = fails.filter((check) =>
			gates.some(
				(gate) =>
					gate.status === "answered" &&
					ACCEPTED.test(gate.answer ?? "") &&
					((gate.stageRunId === check.stageRunId && gate.name === "checks") ||
						(gate.taskId === check.taskId && !["checks", "blocked"].includes(gate.name) && gate.openedAt >= check.at && status.get(check.taskId) === "done")),
			),
		);
		return { slug, mode, runs: verdicts.length, fails: fails.length, falseAlarms: falseAlarms.length };
	});
}

/** What keeps the factory slow or its work poor, from recorded facts only. No model is involved. */
export function observe(factory: Factory, history: History): Observation[] {
	const { runs, checks } = history;
	const returned = sentBack(checks);
	// A parallel stage lasts as long as its branches, whose time counts already.
	const totalWork = runs.reduce((sum, run) => sum + (factory.blueprint.stages[run.stage]?.parallel ? 0 : workMs(run)), 0);
	const perStage = stageStats(factory, history)
		.filter((stage) => stage.runs >= MIN_CASES)
		.flatMap((stage) => [slowStage(factory, runs, totalWork, stage), humanBottleneck(runs, stage), rework(runs, returned, stage)])
		.filter((found) => found !== undefined);
	// Equal severities keep this order.
	return [...perStage, ...lowQuality(history), ...reviewMisses(factory, history), ...noisyChecks(factory, history)].sort((a, b) => b.severity - a.severity);
}

const observation = (kind: FindingKind, subject: string, rest: Omit<Observation, "id" | "kind" | "subject">): Observation => ({
	id: `${kind}:${subject}`, kind, subject, ...rest, taskIds: [...new Set(rest.taskIds)].slice(0, 10),
});

function slowStage(factory: Factory, runs: StageRun[], totalWork: number, stage: StageStats): Observation | undefined {
	const stages = leafStages(factory.blueprint);
	const own = finished(runs, stage.stage);
	const part = totalWork === 0 ? 0 : own.reduce((sum, run) => sum + workMs(run), 0) / totalWork;
	if (stages.length <= 1 || part < 0.5 || stage.medianWorkMs < 60_000) return undefined;
	return observation("slow-stage", stage.stage, {
		title: `"${stage.stage}" takes most of the working time`,
		detail: "Speeding up any other stage changes little until this one is faster.",
		severity: part * 0.6,
		evidence: { "Share of working time": percent(part), "Typical visit": duration(stage.medianWorkMs), "Slowest tenth": duration(stage.p90WorkMs), Visits: String(stage.runs) },
		taskIds: [...own].sort((a, b) => workMs(b) - workMs(a)).map((run) => run.taskId),
	});
}

function humanBottleneck(runs: StageRun[], stage: StageStats): Observation | undefined {
	const waited = finished(runs, stage.stage).filter((run) => run.waitMs > 0);
	if (waited.length < MIN_CASES) return undefined;
	const typical = quantile(waited.map((run) => run.waitMs), 0.5);
	if (typical < 10 * 60_000 || typical <= stage.medianWorkMs) return undefined;
	return observation("human-bottleneck", stage.stage, {
		title: `Work waits for you at "${stage.stage}"`,
		detail: "Narrow the gate's condition, or answer in batches. A check can take over what you always look for.",
		severity: Math.min(0.7, 0.3 + typical / (24 * 3_600_000)),
		evidence: { "Typical wait": duration(typical), "Typical work": duration(stage.medianWorkMs), "Times waited": String(waited.length) },
		taskIds: waited.map((run) => run.taskId),
	});
}

function rework(runs: StageRun[], returned: Set<string>, stage: StageStats): Observation | undefined {
	const own = finished(runs, stage.stage);
	const visited = new Set(own.map((run) => run.taskId)).size;
	// Branches side by side share a visit number: four parts done once are not work done four times.
	const perTask = new Set(own.map((run) => `${run.taskId} ${run.visit}`)).size / visited;
	if (stage.reworkRate < 0.4 && (visited < MIN_CASES || perTask < 1.8)) return undefined;
	const repeated = own.filter((run) => returned.has(run.id) || own.some((other) => other.taskId === run.taskId && other.visit < run.visit && !besides(other, run)));
	return observation("rework", stage.stage, {
		title: `"${stage.stage}" is often done more than once`,
		detail: "The first result keeps falling short in ways that are only noticed later.",
		severity: Math.min(1, Math.max(stage.reworkRate, (perTask - 1) / 2)),
		evidence: { "Sent back by checks": percent(stage.reworkRate), "Visits per task": perTask.toFixed(1), Tasks: String(visited) },
		taskIds: repeated.map((run) => run.taskId),
	});
}

function lowQuality({ scores }: History): Observation[] {
	return Object.entries(Object.groupBy(scores, (score) => `${score.scorer}\n${score.stage ?? ""}`)).flatMap(([key, graded]) => {
		const [scorer, stage] = key.split("\n") as [string, string];
		const failed = graded!.filter((score) => !score.passed);
		if (graded!.length < MIN_CASES || failed.length / graded!.length < 0.3) return [];
		return observation("low-quality", stage ? `${scorer} / ${stage}` : scorer, {
			title: `"${scorer}" often fails${stage ? ` the work of "${stage}"` : ""}`,
			detail: failed.slice(-3).map((score) => score.rationale).filter(Boolean).join(" · "),
			severity: failed.length / graded!.length,
			evidence: { Failed: `${failed.length} of ${graded!.length}` },
			taskIds: failed.map((score) => score.taskId),
		});
	});
}

/** Reviews reviewed: a review that let work pass which something later rejected. */
function reviewMisses(factory: Factory, { tasks, runs, checks, scores }: History): Observation[] {
	const stages = leafStages(factory.blueprint);
	const order = stages.map((stage) => stage.name);
	return stages.flatMap((stage) => {
		if (!["review", "verify"].includes(factory.workers[stage.worker]?.role ?? "")) return [];
		const rank = order.indexOf(stage.name);
		const forward = (run: StageRun) => run.nextStage !== undefined && (run.nextStage === "end" || order.indexOf(run.nextStage) > rank);
		const passed = tasks.flatMap((task) => {
			const last = runs.filter((run) => run.taskId === task.id && run.stage === stage.name && forward(run));
			return last.map((run) => ({ task, run }));
		});
		const missed = passed.filter(
			({ task, run }) =>
				runs.some((later) => later.taskId === task.id && later.visit > run.visit && order.indexOf(later.stage) < rank && order.includes(later.stage) && !besides(later, run)) ||
				checks.some((check) => check.taskId === task.id && check.at > run.startedAt && check.stageRunId !== run.id && check.mode === "blocking" && check.outcome === "fail" && order.indexOf(check.stage) > rank) ||
				scores.some((score) => score.taskId === task.id && score.stageRunId === undefined && !score.passed),
		);
		if (passed.length < MIN_CASES || missed.length / passed.length < 0.2) return [];
		return observation("review-miss", stage.name, {
			title: `"${stage.name}" lets problems through`,
			detail: "It approved work that a person, a check or a grade rejected afterwards.",
			severity: Math.min(1, 0.4 + missed.length / passed.length),
			evidence: { "Approved, then rejected": `${missed.length} of ${passed.length}` },
			taskIds: missed.map(({ task }) => task.id),
		});
	});
}

function noisyChecks(factory: Factory, history: History): Observation[] {
	return validatorStats(factory, history).flatMap((stat) => {
		if (stat.mode === "off" || stat.fails < MIN_CASES || stat.falseAlarms / stat.fails < 0.3) return [];
		return observation("noisy-check", stat.slug, {
			title: `The check "${stat.slug}" fails work you accept`,
			detail: "Correct its script, or turn it down to shadow. A check that cries wolf costs a round of work each time.",
			severity: stat.mode === "blocking" ? 0.9 : 0.4,
			evidence: { "Failed, then accepted": `${stat.falseAlarms} of ${stat.fails}`, Runs: String(stat.runs) },
			taskIds: history.checks.filter((check) => check.validator === stat.slug && check.outcome === "fail").map((check) => check.taskId),
		});
	});
}

/** Brings stored findings up to date: seen again, new, or gone. A dismissed one stays dismissed. */
export function reconcile(stored: Finding[], observed: Observation[], now: number): Finding[] {
	const before = new Map(stored.map((finding) => [finding.id, finding]));
	const seen = new Set(observed.map((observation) => observation.id));
	return [
		...observed.map((observation): Finding => {
			const known = before.get(observation.id);
			return { ...observation, status: known?.status === "dismissed" ? "dismissed" : "open", firstSeen: known?.firstSeen ?? now, lastSeen: now };
		}),
		...stored.filter((finding) => !seen.has(finding.id) && finding.status === "open").map((finding): Finding => ({ ...finding, status: "resolved" })),
	];
}

/** The last word of a check on a stage visit; earlier attempts were sent back and fixed. */
function finalVerdicts(checks: CheckResult[]): CheckResult[] {
	const last = new Map<string, CheckResult>();
	for (const check of checks) {
		const known = last.get(check.stageRunId);
		if (!known || check.attempt >= known.attempt) last.set(check.stageRunId, check);
	}
	return [...last.values()];
}

/** Whether two visits belong to different branches of the same parallel stage, so neither came after the other. */
function besides(a: StageRun, b: StageRun): boolean {
	const [one, two] = [a.branch?.split(".") ?? [], b.branch?.split(".") ?? []];
	const split = one.findIndex((step, index) => step !== two[index]);
	return split !== -1 && two[split] !== undefined && one[split]!.split("-")[0] === two[split]!.split("-")[0];
}

const finished = (runs: StageRun[], stage: string) => runs.filter((run) => run.stage === stage && run.finishedAt !== undefined);
const workMs = (run: StageRun) => (run.finishedAt === undefined ? 0 : Math.max(0, run.finishedAt - run.startedAt - run.waitMs));
const share = <T>(items: T[], test: (item: T) => boolean) => (items.length === 0 ? 0 : items.filter(test).length / items.length);
const percent = (value: number) => `${Math.round(value * 100)}%`;

function quantile(values: number[], q: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)] ?? 0;
}

function duration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	return ms < 60_000 ? `${Math.round(ms / 1000)} s` : minutes < 120 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
}
