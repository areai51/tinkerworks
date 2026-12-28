import { useEffect, useRef, useState } from "react";
import type { BlueprintCheck, BlueprintDraft, Factory, GateSpec, Parallel } from "../../../../src/contracts.ts";
import { Icon, Sheet } from "../../ui.tsx";
import {
	addGate,
	disconnect,
	duplicate,
	move,
	moveRoute,
	nameProblem,
	remove,
	removeGate,
	rename,
	routes,
	setParallel,
	setRouteWhen,
	stageOf,
	startId,
	subtree,
	update,
	updateGate,
	type Kind,
	type Route,
} from "./draft.ts";
import { humanProblems } from "./problems.ts";
import type { Problem } from "./problems.ts";

export const DRAG_KIND = "application/x-tinkerworks-kind";

const palette: { kind: Kind; label: string; hint: string }[] = [
	{ kind: "stage", label: "Stage", hint: "One worker step" },
	{ kind: "split", label: "Parallel split", hint: "A scope that cuts work into up to N parts" },
	{ kind: "branches", label: "Branches", hint: "A scope whose start stages run together" },
];

export function Palette({ onAdd }: { onAdd: (kind: Kind) => void }) {
	return (
		<aside className="canvas-palette" aria-label="Add to blueprint">
			<h2>Add</h2>
			<div className="palette-items">
				{palette.map((item) => (
					<button
						key={item.kind}
						type="button"
						className="palette-item"
						title={item.hint}
						draggable
						onDragStart={(event) => {
							event.dataTransfer.setData(DRAG_KIND, item.kind);
							event.dataTransfer.setData("text/plain", item.kind);
							event.dataTransfer.effectAllowed = "copy";
						}}
						onClick={() => onAdd(item.kind)}
					>
						<strong>{item.label}</strong>
						<span className="sr-only">{item.hint}</span>
					</button>
				))}
			</div>
		</aside>
	);
}

function Field({ label, value, onChange, multiline }: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	multiline?: boolean;
}) {
	return (
		<label className="canvas-field">
			<span>{label}</span>
			{multiline ? (
				<textarea rows={8} value={value} onChange={(event) => onChange(event.target.value)} />
			) : (
				<input value={value} onChange={(event) => onChange(event.target.value)} />
			)}
		</label>
	);
}

function NameField({ draft, stage, onCommit, onSelect, autoSelect, onAutoSelected }: {
	draft: BlueprintDraft;
	stage: string;
	onCommit: (next: BlueprintDraft) => void;
	onSelect: (name: string | undefined) => void;
	autoSelect?: boolean;
	onAutoSelected?: () => void;
}) {
	const input = useRef<HTMLInputElement>(null);
	const [text, setText] = useState(stage);
	const [problem, setProblem] = useState<string>();
	useEffect(() => {
		setText(stage);
		setProblem(undefined);
	}, [stage]);
	useEffect(() => {
		if (!autoSelect) return;
		input.current?.focus();
		input.current?.select();
		onAutoSelected?.();
	}, [autoSelect, onAutoSelected]);
	const apply = () => {
		if (text === stage) return;
		const why = nameProblem(draft, text, stage);
		if (why) {
			setProblem(why);
			return;
		}
		setProblem(undefined);
		onCommit(rename(draft, stage, text));
		onSelect(text);
	};
	return (
		<label className="canvas-field">
			<span>Name</span>
			<input
				ref={input}
				value={text}
				aria-invalid={problem ? true : undefined}
				onChange={(event) => {
					setText(event.target.value);
					setProblem(undefined);
				}}
				onBlur={apply}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						apply();
						event.currentTarget.blur();
					}
				}}
			/>
			{problem && <span className="field-problem" role="alert">{problem}</span>}
		</label>
	);
}

function stageLabel(draft: BlueprintDraft, name: string): string {
	if (name === "end") return "End";
	const stage = stageOf(draft, name);
	return stage?.displayName || stage?.name || name;
}

export function ProblemsButton({ problems, onSelect, checking }: {
	problems: Problem[];
	onSelect: (stage: string) => void;
	checking?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const wrap = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		const onDown = (event: PointerEvent) => {
			if (wrap.current && !wrap.current.contains(event.target as Node)) setOpen(false);
		};
		window.addEventListener("keydown", onKey);
		document.addEventListener("pointerdown", onDown);
		return () => {
			window.removeEventListener("keydown", onKey);
			document.removeEventListener("pointerdown", onDown);
		};
	}, [open]);
	const count = problems.length;
	const label = count === 0 ? (checking ? "Checking…" : "No problems") : `${count} ${count === 1 ? "problem" : "problems"}`;
	return (
		<div className="canvas-problems-wrap" ref={wrap}>
			<button
				type="button"
				className={`button canvas-problems-button${count === 0 && !checking ? " is-clear" : ""}`}
				aria-expanded={open}
				aria-haspopup="dialog"
				onClick={() => setOpen((value) => !value)}
			>
				{count > 0 && <Icon name="waiting" />}
				<span>{label}</span>
			</button>
			{open && (
				<div className="canvas-problems-popover" role="dialog" aria-label="Blueprint problems">
					<h2>Problems</h2>
					{count === 0 ? (
						<p className="canvas-problems-quiet" role="status">
							{checking ? "Checking the blueprint…" : "No problems in the blueprint."}
						</p>
					) : (
						<ul className="problem-list">
							{problems.map((issue, index) => (
								<li key={index} className={`problem ${issue.severity}${issue.unfinished ? " unfinished" : ""}`}>
									{issue.stage ? (
										<button
											type="button"
											className="problem-entry"
											onClick={() => {
												onSelect(issue.stage!);
												setOpen(false);
											}}
										>
											{issue.severity === "warning" && <span className="problem-severity">Warning</span>}
											<span>{issue.message}</span>
										</button>
									) : (
										<p className="problem-entry">
											{issue.severity === "warning" && <span className="problem-severity">Warning</span>}
											<span>{issue.message}</span>
										</p>
									)}
								</li>
							))}
						</ul>
					)}
					{checking && count > 0 && <p className="canvas-problems-quiet" role="status">Checking…</p>}
				</div>
			)}
		</div>
	);
}

export function Inspector({ draft, factory, stageName, edge, onCommit, onSelectStage, onSelectEdge, autoSelectName, onNameSelected, onFocusName }: {
	draft: BlueprintDraft;
	factory: Factory;
	stageName?: string;
	edge?: Route;
	onCommit: (next: BlueprintDraft) => void;
	onSelectStage: (name: string | undefined) => void;
	onSelectEdge: (route: Route | undefined) => void;
	autoSelectName?: boolean;
	onNameSelected?: () => void;
	onFocusName?: (name: string) => void;
}) {
	if (edge) return <EdgeInspector draft={draft} edge={edge} onCommit={onCommit} onClose={() => onSelectEdge(undefined)} />;
	const stage = stageName ? stageOf(draft, stageName) : undefined;
	if (!stage) return null;

	const existing = Object.keys(factory.workers);
	const workers = existing.includes(stage.worker) || !stage.worker ? existing : [stage.worker, ...existing];
	const siblings = draft.stages.filter((item) => item.name !== stage.name && !subtree(draft, stage.name).has(item.name) && item.start);
	const scope = stage.start !== undefined;
	const split = stage.parallel?.mode === "split" ? stage.parallel.maxParts : 4;
	const outgoing = routes(draft, stage.name);

	const commit = (next: BlueprintDraft) => {
		if (next !== draft) onCommit(next);
	};

	return (
		<aside className="canvas-inspector" aria-label="Stage inspector">
			<div className="inspector-head">
				<h2>{stage.displayName || stage.name}</h2>
				<button type="button" className="icon-button" aria-label="Close inspector" onClick={() => onSelectStage(undefined)}>×</button>
			</div>
			<NameField key={stage.name} draft={draft} stage={stage.name} onCommit={onCommit} onSelect={onSelectStage} autoSelect={autoSelectName} onAutoSelected={onNameSelected} />
			<Field label="Display name" value={stage.displayName ?? ""} onChange={(value) => commit(update(draft, stage.name, { displayName: value || undefined }))} />
			<label className="canvas-field">
				<span>Worker</span>
				<select value={stage.worker} onChange={(event) => commit(update(draft, stage.name, { worker: event.target.value }))}>
					{workers.map((worker) => <option key={worker} value={worker}>{worker}</option>)}
				</select>
			</label>
			<Field label="Inputs" value={stage.inputs ?? ""} onChange={(value) => commit(update(draft, stage.name, { inputs: value || undefined }))} />
			<Field label="Outputs" value={stage.outputs ?? ""} onChange={(value) => commit(update(draft, stage.name, { outputs: value || undefined }))} />
			{!scope && (
				<Field label="Prompt" multiline value={stage.prompt ?? ""} onChange={(value) => commit(update(draft, stage.name, { prompt: value || undefined }))} />
			)}
			{scope && (
				<>
					<label className="canvas-field">
						<span>Scope</span>
						<select
							value={stage.parent ?? ""}
							onChange={(event) => commit(move(draft, stage.name, event.target.value || undefined))}
						>
							<option value="">Top level</option>
							{siblings.map((item) => <option key={item.name} value={item.name}>{item.displayName || item.name}</option>)}
						</select>
					</label>
					<label className="canvas-field">
						<span>Parallel mode</span>
						<select
							value={stage.parallel?.mode ?? ""}
							onChange={(event) => {
								const value = event.target.value;
								if (!value) return commit(update(draft, stage.name, { parallel: undefined }));
								const parallel: Parallel = value === "split" ? { mode: "split", maxParts: split } : { mode: "branches" };
								commit(setParallel(draft, stage.name, parallel));
							}}
						>
							<option value="">Not parallel</option>
							<option value="split">Splits into parts</option>
							<option value="branches">Branches</option>
						</select>
					</label>
					{stage.parallel?.mode === "split" && (
						<label className="canvas-field">
							<span>Most parts</span>
							<input
								type="number"
								min={1}
								max={20}
								value={split}
								onChange={(event) => {
									const value = Number(event.target.value);
									if (Number.isFinite(value) && value >= 1) {
										commit(update(draft, stage.name, { parallel: { mode: "split", maxParts: Math.min(20, Math.floor(value)) } }));
									}
								}}
							/>
						</label>
					)}
				</>
			)}
			<section className="inspector-section">
				<div className="section-head">
					<h3>Gates</h3>
					<button type="button" className="link-button" onClick={() => commit(addGate(draft, stage.name))}>Add gate</button>
				</div>
				{stage.gates.length === 0 && <p className="hint">No gates: work goes on without stopping here.</p>}
				{stage.gates.map((gate, index) => (
					<div key={index} className="gate-edit">
						<div className="gate-edit-head">
							<strong>Gate {index + 1}</strong>
							<button type="button" className="link-button" onClick={() => commit(removeGate(draft, stage.name, index))}>Remove</button>
						</div>
						<GateFields draft={draft} stage={stage.name} index={index} gate={gate} onCommit={commit} />
					</div>
				))}
			</section>
			<section className="inspector-section">
				<h3>Routes</h3>
				{outgoing.length === 0 && <p className="hint">No onward routes. Drag from the right handle to add one.</p>}
				{outgoing.map((route, index) => (
					<div key={index} className="route-edit">
						<p className="hint">Then {route.stage === "end" ? "End" : stageLabel(draft, route.stage)}</p>
						<Field label="Condition" value={route.when ?? ""} onChange={(value) => commit(setRouteWhen(draft, stage.name, index, value))} />
						<div className="actions">
							<button type="button" className="icon-button" aria-label="Move route up" disabled={index === 0} onClick={() => commit(moveRoute(draft, stage.name, index, -1))}>↑</button>
							<button type="button" className="icon-button" aria-label="Move route down" disabled={index === outgoing.length - 1} onClick={() => commit(moveRoute(draft, stage.name, index, 1))}>↓</button>
							<button type="button" className="link-button" onClick={() => commit(disconnect(draft, { source: stage.name, index }))}>Remove route</button>
						</div>
					</div>
				))}
			</section>
			{!scope && (
				<label className="canvas-field">
					<span>Scope (move into or out of a group)</span>
					<select value={stage.parent ?? ""} onChange={(event) => commit(move(draft, stage.name, event.target.value || undefined))}>
						<option value="">Top level</option>
						{siblings.map((item) => <option key={item.name} value={item.name}>{item.displayName || item.name}</option>)}
					</select>
				</label>
			)}
			<div className="actions">
				<button
					type="button"
					className="button"
					onClick={() => {
						const before = new Set(draft.stages.map((item) => item.name));
						const next = duplicate(draft, stage.name);
						if (next === draft) return;
						const copy = next.stages.find((item) => !before.has(item.name) && item.parent === stage.parent);
						onCommit(next);
						if (copy) {
							onSelectStage(copy.name);
							onFocusName?.(copy.name);
						}
					}}
				>
					Duplicate
				</button>
				<button
					type="button"
					className="button danger"
					onClick={() => {
						const next = remove(draft, stage.name);
						onCommit(next);
						onSelectStage(undefined);
					}}
				>
					Delete stage
				</button>
			</div>
		</aside>
	);
}

function GateFields({ draft, stage, index, gate, onCommit }: {
	draft: BlueprintDraft;
	stage: string;
	index: number;
	gate: GateSpec;
	onCommit: (next: BlueprintDraft) => void;
}) {
	const set = (fields: Partial<GateSpec>) => {
		const next = updateGate(draft, stage, index, fields);
		if (next !== draft) onCommit(next);
	};
	return (
		<>
			<Field label="Gate name" value={gate.name} onChange={(value) => set({ name: value })} />
			<Field label="Opens when" value={gate.when ?? ""} onChange={(value) => set({ when: value || undefined })} />
			<Field label="Gate prompt" value={gate.prompt} onChange={(value) => set({ prompt: value })} />
			<Field label="Expected outputs" value={gate.outputs} onChange={(value) => set({ outputs: value })} />
		</>
	);
}

function EdgeInspector({ draft, edge, onCommit, onClose }: {
	draft: BlueprintDraft;
	edge: Route;
	onCommit: (next: BlueprintDraft) => void;
	onClose: () => void;
}) {
	const route = routes(draft, edge.source)[edge.index];
	if (!route) return <aside className="canvas-inspector" aria-label="Edge inspector"><p className="hint">That edge is gone.</p></aside>;
	const from = edge.source === startId() || edge.source.startsWith("start/")
		? `Start${edge.source.length > 6 ? " of " + edge.source.slice(6) : ""}`
		: stageLabel(draft, edge.source);
	const to = route.stage === "end" ? "End" : stageLabel(draft, route.stage);
	return (
		<aside className="canvas-inspector" aria-label="Edge inspector">
			<div className="inspector-head">
				<h2>Edge</h2>
				<button type="button" className="icon-button" aria-label="Close inspector" onClick={onClose}>×</button>
			</div>
			<p><strong>{from}</strong> → <strong>{to}</strong></p>
			<Field label="Condition" value={route.when ?? ""} onChange={(value) => onCommit(setRouteWhen(draft, edge.source, edge.index, value))} />
			<div className="actions">
				<button
					type="button"
					className="button danger"
					onClick={() => {
						onCommit(disconnect(draft, edge));
						onClose();
					}}
				>
					Delete edge
				</button>
			</div>
		</aside>
	);
}

export function SavePreview({ check, draft, busy, error, onConfirm, onClose }: {
	check: BlueprintCheck;
	draft: BlueprintDraft;
	busy: boolean;
	error?: string;
	onConfirm: () => void;
	onClose: () => void;
}) {
	const errors = humanProblems(check.issues, draft).filter((problem) => problem.severity === "error");
	return (
		<Sheet title="Save blueprint" onClose={busy ? () => {} : onClose}>
			{error && <div className="notice bad" role="alert"><p>{error}</p></div>}
			<p>These factory files will change:</p>
			{check.changes.length === 0 ? (
				<p className="hint">No files will change.</p>
			) : (
				<ul className="file-changes">
					{check.changes.map((change) => (
						<li key={change.path}>
							<span className={`change-kind ${change.kind}`}>{change.kind === "create" ? "Create" : change.kind === "delete" ? "Delete" : "Change"}</span>
							<code>{change.path}</code>
						</li>
					))}
				</ul>
			)}
			{errors.length > 0 && (
				<div className="notice bad" role="alert">
					<p>Fix {errors.length === 1 ? "this error" : `these ${errors.length} errors`} before saving:</p>
					<ul>
						{errors.map((issue, index) => <li key={index}>{issue.message}</li>)}
					</ul>
				</div>
			)}
			<div className="actions">
				<button type="button" className="button primary" disabled={busy || errors.length > 0} onClick={onConfirm}>
					{busy ? "Saving…" : "Save changes →"}
				</button>
				<button type="button" className="button" disabled={busy} onClick={onClose}>Cancel</button>
			</div>
		</Sheet>
	);
}

