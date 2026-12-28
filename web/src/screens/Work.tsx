import { useState } from "react";
import type { Overview, Task } from "../../../src/contracts.ts";
import { useAction } from "../action.ts";
import { api } from "../api.ts";
import { ago, money, plural } from "../format.ts";
import { GateCard, useGates } from "../GateCard.tsx";
import { type Resource, refreshAll } from "../live.ts";
import { can, onIdentityChange } from "../me.ts";
import { href, navigate, useScrollRestore } from "../router.ts";
import { Empty, ErrorNote, Icon, Loaded, Sheet, Status } from "../ui.tsx";

const draft = { title: "", prompt: "" };
onIdentityChange(() => {
	draft.title = "";
	draft.prompt = "";
});

export function Work({ overview }: { overview: Resource<Overview> }) {
	useScrollRestore(overview.data !== undefined);
	return (
		<Loaded resource={overview}>
			{(data) => <Board data={data} />}
		</Loaded>
	);
}

function Board({ data }: { data: Overview }) {
	const [adding, setAdding] = useState(false);
	const line = useAction();
	const gates = useGates(data.openGates);
	const errors = data.issues.filter((i) => i.severity === "error").length;
	const titles = new Map(data.tasks.map((t) => [t.id, t.title]));

	const running = data.tasks.filter((t) => t.status === "running" || (t.status === "waiting" && !gates.taskIds.has(t.id)));
	const queued = data.tasks.filter((t) => t.status === "queued").reverse();
	const recent = data.tasks.filter((t) => t.status === "done" || t.status === "failed" || t.status === "cancelled");

	return (
		<>
			<div className="page-head">
				<h1>Work</h1>
				{can("collaborator") && (
					<div className="actions">
						<button
							type="button"
							className="button"
							disabled={line.busy !== undefined}
							onClick={() =>
								void line.post("line", "/api/line", { paused: !data.paused })
							}
						>
							<Icon name={data.paused ? "play" : "stop"} />
							{data.paused ? "Resume the line" : "Stop the line"}
						</button>
						<button type="button" className="button primary" onClick={() => setAdding(true)}>
							<Icon name="plus" />
							New task
						</button>
					</div>
				)}
			</div>
			<ErrorNote error={line.error} />

			{!data.healthy && (
				<div className="notice bad" role="alert">
					<p>
						<strong>The factory files have errors.</strong> Running tasks continue on the last good version. New tasks are
						refused until this is fixed.
					</p>
					<a className="button" href="#/factory/issues">
						See {errors ? plural(errors, "problem") : "the problems"} →
					</a>
				</div>
			)}
			{data.paused && (
				<div className="notice warn stripes">
					<p>
						<strong>The line is stopped.</strong> Running stages finish their current step. Nothing new starts.
					</p>
				</div>
			)}

			<div className="work-grid">
				<section aria-labelledby="needs" className="needs">
					<h2 id="needs">
						Needs you <span className="count">{data.openGates.length}</span>
					</h2>
					{gates.cards.length === 0 && <Empty>Nothing is waiting on you.</Empty>}
					{gates.cards.map(({ gate, closed }) => (
						<GateCard
							key={gate.id}
							gate={gate}
							closed={closed}
							taskTitle={titles.get(gate.taskId) ?? `Task ${gate.taskId}`}
							onDismiss={() => gates.dismiss(gate.id)}
						/>
					))}
					{data.openFindings > 0 && (
						<p>
							<a className="button" href="#/improve">
								Review {plural(data.openFindings, "finding")} →
							</a>
						</p>
					)}
				</section>
				<div className="queues">
					<Tasks id="running" title="Running" total={running.length} tasks={running} empty="No task is running." />
					<Tasks
						id="queued"
						title="Queued"
						total={data.counts.queued}
						tasks={queued}
						empty={data.paused ? "Nothing queued." : "The queue is empty."}
					/>
					<Tasks
						id="recent"
						title="Recent"
						total={data.counts.done + data.counts.failed + data.counts.cancelled}
						tasks={recent}
						empty={can("collaborator") ? "No finished tasks yet. Add one with New task." : "No finished tasks yet."}
					/>
				</div>
			</div>
			{adding && <NewTask healthy={data.healthy} onClose={() => setAdding(false)} />}
		</>
	);
}

function Tasks({ id, title, total, tasks, empty }: { id: string; title: string; total: number; tasks: Task[]; empty: string }) {
	return (
		<section aria-labelledby={id}>
			<h2 id={id}>
				{title} <span className="count">{total}</span>
			</h2>
			{tasks.length === 0 ? (
				<Empty>{total > 0 ? "These are older than the latest 50 tasks." : empty}</Empty>
			) : (
				<ul className="list">
					{tasks.map((task) => (
						<li key={task.id}>
							<a className="row" href={href.task(task.id)}>
								<span className="row-title">{task.title}</span>
								<span className="row-meta">
									<Status value={task.status} />
									{task.stage && <span>{task.stage}</span>}
									<span>{ago(task.finishedAt ?? task.startedAt ?? task.createdAt)}</span>
									{task.costUsd > 0 && <span>{money(task.costUsd)}</span>}
									{task.source !== "user" && <span>{task.source}</span>}
								</span>
							</a>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

function NewTask({ healthy, onClose }: { healthy: boolean; onClose: () => void }) {
	const [title, setTitle] = useState(draft.title);
	const [prompt, setPrompt] = useState(draft.prompt);
	const { busy, error, run } = useAction();
	return (
		<Sheet title="New task" onClose={onClose}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (!prompt.trim()) return;
					void run("create", async () => {
						const task = await api<Task>("/api/tasks", "POST", { title: title.trim() || undefined, prompt });
						draft.title = draft.prompt = "";
						onClose();
						refreshAll();
						navigate(href.task(task.id));
					});
				}}
			>
				{!healthy && <p className="notice bad">The factory files have errors, so new tasks are refused.</p>}
				<label htmlFor="prompt">What should the factory do?</label>
				<textarea
					id="prompt"
					data-autofocus
					rows={6}
					required
					value={prompt}
					onChange={(event) => setPrompt((draft.prompt = event.target.value))}
				/>
				<label htmlFor="title">Title (optional)</label>
				<input id="title" value={title} onChange={(event) => setTitle((draft.title = event.target.value))} />
				<ErrorNote error={error} />
				<button type="submit" className="button primary wide" disabled={busy !== undefined || !prompt.trim()}>
					{busy ? "Adding…" : "Add to the queue →"}
				</button>
			</form>
		</Sheet>
	);
}
