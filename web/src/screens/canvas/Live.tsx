import { useEffect, useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { Gate, StageRun, Task, TaskDetail } from "../../../../src/contracts.ts";
import { GateCard, useGates } from "../../GateCard.tsx";
import { useResource } from "../../live.ts";
import { href } from "../../router.ts";
import { LongText, Status } from "../../ui.tsx";

export type Details = Map<string, TaskDetail>;
export type Chip = { task: Task; run?: StageRun };

export function WatchTask({ id, set }: { id: string; set: Dispatch<SetStateAction<Details>> }) {
	const { data, error } = useResource<TaskDetail>("/api/tasks/" + encodeURIComponent(id), ["task"], id);
	useEffect(() => {
		if (data) set((old) => new Map(old).set(id, data));
		return () =>
			set((old) => {
				const next = new Map(old);
				next.delete(id);
				return next;
			});
	}, [data, id, set]);
	return error ? <p role="alert">{error.message}</p> : null;
}

const ACTIVE = ["working", "waiting", "checking", "branching"];

export function activity(tasks: Task[], details: Details) {
	const chips = new Map<string, Chip[]>();
	const taking = new Set<string>();
	for (const task of tasks) {
		if (["done", "failed", "cancelled"].includes(task.status)) continue;
		const runs = details.get(task.id)?.stageRuns ?? [];
		const current = runs.filter((run) => ACTIVE.includes(run.status));
		function place(stage: string, run?: StageRun) {
			const list = chips.get(stage) ?? [];
			list.push({ task, run });
			chips.set(stage, list);
			const previous = runs.filter((other) => other.branch === run?.branch && other.nextStage === stage && (!run || other.visit < run.visit)).at(-1);
			taking.add((previous?.stage ?? "start") + "/" + stage);
		}
		if (current.length) {
			// Keep branches of one parallel stage side by side in a stable order.
			for (const run of [...current].sort((a, b) => (a.branch ?? "").localeCompare(b.branch ?? "") || a.startedAt - b.startedAt)) {
				place(run.stage, run);
			}
		} else if (task.stage) place(task.stage);
	}
	return { chips, taking };
}

// Remember screen coordinates across the unmount and remount on two different nodes.
const last = new Map<string, DOMRect>();
export function TaskChip({ task, run }: Chip) {
	const ref = useRef<HTMLButtonElement>(null);
	const id = task.id + "/" + (run?.branch ?? "");
	useLayoutEffect(() => {
		const el = ref.current!;
		const from = last.get(id);
		last.delete(id);
		if (from && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
			const to = el.getBoundingClientRect();
			const scale = el.offsetWidth / to.width;
			if (Number.isFinite(scale)) {
				el.animate(
					[{ transform: `translate(${(from.x - to.x) * scale}px, ${(from.y - to.y) * scale}px)` }, { transform: "none" }],
					{ duration: 380, easing: "ease-out" },
				);
			}
		}
		return () => {
			const rect = el.getBoundingClientRect();
			last.set(id, rect);
			requestAnimationFrame(() => {
				if (last.get(id) === rect) last.delete(id);
			});
		};
	}, [id]);
	const label = run?.branch ? `Branch ${run.branch}${run.part ? ` (${run.part})` : ""}: ${task.title}` : task.title;
	return (
		<button ref={ref} type="button" className="nodrag task-chip" title={run?.part ? `${run.part}: ${task.title}` : task.title} aria-label={label}>
			{run?.part && <b>{run.part}</b>}
			<span>{task.title}</span>
		</button>
	);
}

export function LivePanel({ stage, chips, details, open }: { stage: string; chips: Chip[]; details: Details; open: Gate[] }) {
	const gates = useGates(open);
	const latest = [...details.values()]
		.flatMap((detail) => detail.stageRuns)
		.filter((run) => run.stage === stage && run.output)
		.sort((a, b) => b.startedAt - a.startedAt)[0];
	return (
		<>
			{!chips.length && <p className="hint">No tasks are at this stage right now.</p>}
			{chips.map(({ task, run }) => (
				<div key={run?.id ?? task.id} className="panel-task">
					<a className="button" href={href.task(task.id)}>
						{task.title} →
					</a>
					<p className="meta">
						<Status value={run?.status ?? task.status} />
						{run?.branch && <span>Branch {run.branch}{run.part ? ` · ${run.part}` : ""}</span>}
					</p>
				</div>
			))}
			{latest && (
				<section className="panel-output">
					<h3>Latest output</h3>
					<LongText text={latest.output!} label="Latest output" />
				</section>
			)}
			{gates.cards
				.filter((card) => card.gate.stage === stage)
				.map(({ gate, closed }) => (
					<GateCard
						key={gate.id}
						gate={gate}
						closed={closed}
						onDismiss={() => gates.dismiss(gate.id)}
						taskTitle={details.get(gate.taskId)?.task.title}
					/>
				))}
		</>
	);
}
