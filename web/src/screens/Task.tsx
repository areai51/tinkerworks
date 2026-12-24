import { useEffect, useState } from "react";
import type { Task, TaskDetail } from "../../../src/contracts.ts";
import { useAction } from "../action.ts";
import { api } from "../api.ts";
import { count, duration, money, when } from "../format.ts";
import { GateCard, useGates } from "../GateCard.tsx";
import { refreshAll, useResource } from "../live.ts";
import { href, navigate, useScrollRestore } from "../router.ts";
import { ActionButton, Empty, ErrorNote, Loaded, LongText, Status } from "../ui.tsx";
import { Rail } from "./task/Rail.tsx";
import { Scores } from "./task/Scores.tsx";
import { Visit } from "./task/Visit.tsx";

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
	useScrollRestore(resource.data !== undefined);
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
						<ActionButton
							action={action}
							name="cancel"
							busy="Cancelling…"
							className="button danger"
							onClick={() => {
								if (!window.confirm("Cancel this task? Work in progress stops.")) return;
								void action.post("cancel", `${path}/cancel`);
							}}
						>
							Cancel task
						</ActionButton>
					)}
					{!active(task.status) && (
						<ActionButton
							action={action}
							name="retry"
							busy="Starting…"
							className="button"
							onClick={() =>
								void action.run("retry", async () => {
									const next = await api<Task>(`${path}/retry`, "POST");
									refreshAll();
									navigate(href.task(next.id));
								})
							}
						>
							Retry as a new task →
						</ActionButton>
					)}
				</div>
			</div>
			<ErrorNote error={action.error} />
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

			{stages.length > 0 && <Rail stages={stages} runs={runs} />}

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
