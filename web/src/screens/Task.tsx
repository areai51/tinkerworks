import { useEffect, useState } from "react";
import type { CheckResult, Gate, Score, StageRun, Task, TaskDetail, TranscriptItem } from "../../../src/contracts.ts";
import { api } from "../api.ts";
import { count, duration, money, plural, when } from "../format.ts";
import { GateCard, useGates } from "../GateCard.tsx";
import { refreshAll, useResource } from "../live.ts";
import { href, navigate, useRoute, useScrollRestore } from "../router.ts";
import { Disclosure, Empty, ErrorNote, Icon, type IconName, Loaded, LongText, Status, useAction } from "../ui.tsx";

const active = (status: string) => status === "queued" || status === "running" || status === "waiting";

/** Re-render every second while something is still ticking. */
function useNow(ticking: boolean) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!ticking) return;
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [ticking]);
	return now;
}

export function TaskScreen({ id }: { id: string }) {
	const resource = useResource<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`, ["task"], id);
	useScrollRestore(useRoute().hash, resource.data !== undefined);
	return (
		<>
			<p className="crumb">
				<a href="#/">Back to Work</a>
			</p>
			<Loaded resource={resource}>{(detail) => <Detail detail={detail} />}</Loaded>
		</>
	);
}

function Detail({ detail }: { detail: TaskDetail }) {
	const { task, stageRuns, checks, scores, stages } = detail;
	const gates = useGates(detail.gates.filter((g) => g.status === "open"));
	const action = useAction();
	const now = useNow(active(task.status));
	const names = new Map(stages.map((s) => [s.name, s.displayName ?? s.name]));
	const runs = [...stageRuns].sort((a, b) => a.visit - b.visit);
	const taskScores = scores.filter((s) => !s.stageRunId);
	const cards = gates.cards.filter((c) => c.gate.taskId === task.id);
	const path = `/api/tasks/${encodeURIComponent(task.id)}`;

	return (
		<>
			<div className="page-head">
				<h1>{task.title}</h1>
				<div className="actions">
					{detail.hasPatch && (
						<a className="button primary" href={`${path}/patch`} download>
							Download changes →
						</a>
					)}
					{active(task.status) && (
						<button
							type="button"
							className="button danger"
							disabled={action.busy !== undefined}
							onClick={() => {
								if (!window.confirm("Cancel this task? Work in progress stops.")) return;
								void action.run("cancel", async () => {
									await api(`${path}/cancel`, "POST");
									refreshAll();
								});
							}}
						>
							{action.busy === "cancel" ? "Cancelling…" : "Cancel task"}
						</button>
					)}
					{!active(task.status) && (
						<button
							type="button"
							className="button"
							disabled={action.busy !== undefined}
							onClick={() =>
								void action.run("retry", async () => {
									const next = await api<Task>(`${path}/retry`, "POST");
									refreshAll();
									navigate(href.task(next.id));
								})
							}
						>
							{action.busy === "retry" ? "Starting…" : "Retry as a new task →"}
						</button>
					)}
				</div>
			</div>
			{action.error !== undefined && <ErrorNote error={action.error} />}
			<p className="sr-only" aria-live="polite">
				Task status: {task.status}
			</p>
			<p className="meta">
				<Status value={task.status} />
				<span>{money(task.costUsd)}</span>
				<span>{count(task.tokens)} tokens</span>
				<span>
					{task.startedAt
						? `${duration((task.finishedAt ?? now) - task.startedAt)} ${task.finishedAt ? "total" : "so far"}`
						: "Not started"}
				</span>
				<span>Added {when(task.createdAt)}</span>
				<span>{task.source === "user" ? "Added by you" : task.source}</span>
			</p>

			{stages.length > 0 && (
				<ol className="rail" aria-label="Progress through stages">
					{stages.map((stage) => {
						const own = runs.filter((r) => r.stage === stage.name);
						// With parts side by side, one that is still going says more than the last in the list.
						const last = own.filter((r) => r.finishedAt === undefined).at(-1) ?? own.at(-1);
						const state = last?.status ?? "none";
						const [icon, tone, word]: [IconName, string, string] =
							state === "done"
								? ["done", "ok", "Done"]
								: state === "failed"
									? ["failed", "bad", "Failed"]
									: state === "cancelled"
										? ["cancelled", "quiet", "Cancelled"]
										: state === "waiting"
											? ["waiting", "warn", "Waiting for you"]
											: state === "none"
												? ["off", "quiet", "Not reached"]
												: ["running", "info", state === "checking" ? "Checking" : state === "branching" ? "Parts at work" : "Working"];
						return (
							<li key={stage.name} className={tone} aria-current={state === "working" || state === "checking" || state === "branching" || state === "waiting" ? "step" : undefined}>
								<Icon name={icon} />
								<span className="rail-name">{stage.displayName ?? stage.name}</span>
								<span className="rail-state">{word}</span>
							</li>
						);
					})}
				</ol>
			)}

			{cards.map(({ gate, closed }) => (
				<GateCard key={gate.id} gate={gate} closed={closed} onDismiss={() => gates.dismiss(gate.id)} />
			))}

			{task.result && (
				<section className={`card ${task.status === "failed" ? "edge-bad" : ""}`}>
					<h2>{task.status === "failed" ? "Why it failed" : "Result"}</h2>
					<LongText text={task.result} label={task.status === "failed" ? "Reason" : "Result"} />
				</section>
			)}
			<section className="card">
				<h2>Prompt</h2>
				<LongText text={task.prompt} label="Prompt" />
				<p className="meta">
					<span>
						Task {task.id} · factory {task.factoryRevision.slice(0, 10)}
					</span>
				</p>
			</section>
			{taskScores.length > 0 && (
				<section className="card">
					<h2>Scores for the whole task</h2>
					<Scores scores={taskScores} />
				</section>
			)}

			<h2>Timeline</h2>
			{runs.length === 0 ? (
				<Empty>{task.status === "queued" ? "No stage has started yet." : "No stage ran."}</Empty>
			) : (
				<ol className="timeline">
					{runs.map((run) => (
						<Visit
							key={run.id}
							run={run}
							now={now}
							name={names.get(run.stage) ?? run.stage}
							next={run.nextStage === "end" ? "the end" : run.nextStage && (names.get(run.nextStage) ?? run.nextStage)}
							checks={checks.filter((c) => c.stageRunId === run.id)}
							scores={scores.filter((s) => s.stageRunId === run.id)}
							gates={detail.gates.filter((g) => g.stageRunId === run.id && g.status !== "open")}
						/>
					))}
				</ol>
			)}
		</>
	);
}

function Visit({
	run,
	name,
	next,
	now,
	checks,
	scores,
	gates,
}: {
	run: StageRun;
	name: string;
	next: string | undefined;
	now: number;
	checks: CheckResult[];
	scores: Score[];
	gates: Gate[];
}) {
	const elapsed = (run.finishedAt ?? now) - run.startedAt;
	return (
		<li className={run.branch ? "card part" : "card"}>
			<p className="eyebrow">
				Visit {run.visit} · {when(run.startedAt)}
			</p>
			{run.part && <p className="part-name">Part: {run.part}</p>}
			<div className="visit-head">
				<h3>{name}</h3>
				<Status value={run.status} />
			</div>
			<dl className="facts">
				<div>
					<dt>Worker</dt>
					<dd>{run.worker}</dd>
				</div>
				<div>
					<dt>Duration</dt>
					<dd>{duration(elapsed)}</dd>
				</div>
				<div>
					<dt>Waiting on you</dt>
					<dd>{duration(run.waitMs)}</dd>
				</div>
				<div>
					<dt>Attempts</dt>
					<dd>{run.attempts}</dd>
				</div>
				<div>
					<dt>Cost</dt>
					<dd>{money(run.costUsd)}</dd>
				</div>
			</dl>
			{run.output && <LongText text={run.output} label="Output" />}
			{checks.length > 0 && (
				<>
					<h4>Checks</h4>
					{checks.map((check) => (
						<Disclosure
							key={check.id}
							summary={
								<>
									<Status value={check.outcome} />
									<span className="grow">{check.validator}</span>
									<span className="row-meta">
										attempt {check.attempt} · {check.mode} · {duration(check.durationMs)}
									</span>
								</>
							}
						>
							<div className="code" tabIndex={0} role="group" aria-label={`Output of ${check.validator}`}>
								{check.output || "No output."}
							</div>
						</Disclosure>
					))}
				</>
			)}
			{scores.length > 0 && (
				<>
					<h4>Scores</h4>
					<Scores scores={scores} />
				</>
			)}
			{gates.map((gate) => (
				<div key={gate.id} className="answered">
					<p className="meta">
						<strong>Gate: {gate.name}</strong>
						{gate.status === "cancelled" ? "Cancelled without an answer" : `Answered ${gate.answeredAt ? when(gate.answeredAt) : ""}`}
					</p>
					{gate.answer && <LongText text={gate.answer} label="Answer" />}
				</div>
			))}
			{(next || run.nextReason) && (
				<p className="next">
					<strong>→ {next ? (run.branch && run.nextStage === "end" ? "Part finished" : `Went to ${next}`) : "Next"}</strong>
					{run.nextReason && `: ${run.nextReason}`}
				</p>
			)}
			{run.conversationId && (
				<a className="button" href={href.visit(run.taskId, run.id)}>
					Open transcript →<span className="sr-only"> for visit {run.visit}{run.part && `, part ${run.part}`}</span>
				</a>
			)}
		</li>
	);
}

function Scores({ scores }: { scores: Score[] }) {
	return (
		<ul className="plain">
			{scores.map((score) => (
				<li key={score.id} className="score">
					<p className="meta">
						<Status value={score.passed ? "pass" : "fail"} />
						<strong>{score.scorer}</strong>
						<span>
							{score.label} ({score.score})
						</span>
					</p>
					<LongText text={score.rationale} label="Rationale" />
				</li>
			))}
		</ul>
	);
}

export function Transcript({ taskId, runId }: { taskId: string; runId: string }) {
	const resource = useResource<TranscriptItem[]>(
		`/api/stage-runs/${encodeURIComponent(runId)}/transcript`,
		["task"],
		taskId,
	);
	useScrollRestore(useRoute().hash, resource.data !== undefined);
	return (
		<>
			<p className="crumb">
				<a href={href.task(taskId)}>Back to the task</a>
			</p>
			<h1>Transcript</h1>
			<p className="meta">Visit {runId}</p>
			<Loaded resource={resource}>
				{(items) => {
					if (!items.length) return <Empty>Nothing has been said in this visit yet.</Empty>;
					return (
						<>
							<p className="meta">{plural(items.length, "entry", "entries")}</p>
							<ol className="timeline">
								{items.map((item) => (
									<li key={item.id} className={`card say ${item.role}${item.isError ? " edge-bad" : ""}`}>
										<p className="eyebrow">
											{item.role === "tool" ? `Tool · ${item.tool ?? "unknown"}` : item.role === "user" ? "Instruction" : "Worker"}
										</p>
										{item.isError && <Status value="fail" label="Tool failed" />}
										{item.args && <div className="code args">{item.args}</div>}
										{item.text ? (
											<LongText text={item.text} mono={item.role === "tool"} label={item.role === "tool" ? "Tool output" : "Message"} />
										) : (
											<p className="hint">No text.</p>
										)}
									</li>
								))}
							</ol>
						</>
					);
				}}
			</Loaded>
		</>
	);
}
