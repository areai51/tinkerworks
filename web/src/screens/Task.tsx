import { useEffect, useState } from "react";
import type { Task, TaskDetail } from "../../../src/contracts.ts";
import { useAction } from "../action.ts";
import { api } from "../api.ts";
import { count, duration, money, when } from "../format.ts";
import { GateCard, useGates } from "../GateCard.tsx";
import { Here } from "./Here.tsx";
import { refreshAll, useResource } from "../live.ts";
import { can, getMe } from "../me.ts";
import { href, navigate, useScrollRestore } from "../router.ts";
import { ActionButton, Empty, ErrorNote, Loaded, LongText, Status } from "../ui.tsx";
import { Conversation, useDiscussion } from "./review/Comments.tsx";
import { DiffView } from "./review/DiffView.tsx";
import { MessageAgent } from "./task/MessageAgent.tsx";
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
			{!getMe()?.taskId && <p className="crumb">
				<a href="#/">Back to Work</a>
			</p>}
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
	const discussion = useDiscussion(task.id);
	const comments = discussion.data?.comments ?? [];
	const latestGatePatch = [...detail.gates].filter((g) => g.hasPatch).sort((a, b) => b.openedAt - a.openedAt)[0];
	const final = task.status === "done" || task.status === "failed";
	const patchId = final && detail.hasPatch ? task.id : latestGatePatch?.id ?? (detail.hasPatch ? task.id : undefined);

	return (
		<>
			<div className="page-head">
				<h1>{task.title}</h1>
				<div className="actions">
					{can("collaborator") && active(task.status) && (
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
					{can("collaborator") && !active(task.status) && (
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
				<span>
					{task.source === "user"
						? `Added by ${task.createdBy?.name ?? "the owner"}`
						: task.source}
				</span>
			</p>
			<Here view={`task:${task.id}`} />

			{stages.length > 0 && <Rail stages={stages} runs={runs} />}

			{cards.length > 0 && (
				<section aria-labelledby="open-gate-heading">
					<h2 id="open-gate-heading">Waiting on you</h2>
					{cards.map(({ gate, closed }) => (
						<GateCard key={gate.id} gate={gate} closed={closed} onDismiss={() => gates.dismiss(gate.id)} />
					))}
				</section>
			)}

			{task.result && (
				<section className={`card ${task.status === "failed" ? "edge-bad" : ""}`}>
					<h2>{task.status === "failed" ? "Why it failed" : "Result"}</h2>
					<LongText text={task.result} label={task.status === "failed" ? "Reason" : "Result"} />
				</section>
			)}
			<section aria-labelledby="changes-heading">
				<h2 id="changes-heading">Changes</h2>
				{patchId ? (
					<div className="card review-changes">
						<DiffView taskId={task.id} patch={patchId} comments={comments} />
					</div>
				) : (
					<Empty>No changes recorded yet.</Empty>
				)}
			</section>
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

			<h2>Results per stage</h2>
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
							comments={comments.filter((c) => c.anchor.kind === "output" && c.anchor.stageRunId === run.id)}
						/>
					))}
				</ol>
			)}

			<section aria-labelledby="conversation-heading">
				<h2 id="conversation-heading">Conversation</h2>
				<MessageAgent taskId={task.id} runs={runs} names={names} />
				{discussion.error && !discussion.data && <ErrorNote error={discussion.error} retry={discussion.reload} />}
				{discussion.data ? (
					<Conversation discussion={discussion.data} taskId={task.id} names={names} />
				) : (
					!discussion.error && <p className="hint" role="status">Loading conversation…</p>
				)}
				{discussion.error && discussion.data && (
					<ErrorNote error={`Showing older data. ${discussion.error.message}`} retry={discussion.reload} />
				)}
			</section>
		</>
	);
}
