import { useEffect, useRef } from "react";
import { ViewportPortal } from "@xyflow/react";
import type { Point, Sketch } from "../../../../src/contracts.ts";
import { SKETCH_COLOR_CSS, SKETCH_COLORS, sketchBounds } from "./sketch.ts";
import type { SketchController, SketchNote, SketchTool } from "./useSketches.ts";

const TOOLS: { key: SketchTool; label: string }[] = [
	{ key: "select", label: "Select" },
	{ key: "pen", label: "Pen" },
	{ key: "note", label: "Note" },
	{ key: "eraser", label: "Eraser" },
];

const COLOR_LABELS: Record<(typeof SKETCH_COLORS)[number], string> = {
	ink: "Ink",
	gold: "Gold",
	green: "Green",
	red: "Red",
	blue: "Blue",
};

const TOOL_ICONS: Record<"select" | "pen" | "note" | "eraser" | "add-note" | "hide" | "show", string> = {
	select: "M5 3l13 7-5.5 1.8L10.5 18z",
	pen: "M4 20l4-1 10-10-3-3L5 16zM14 6l3 3",
	note: "M6 4h9l4 4v12H6zM15 4v4h4",
	eraser: "M4 16l9-9 5 5-9 9H7zM9 11l5 5",
	"add-note": "M12 5v14M5 12h14",
	hide: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM4 4l16 16",
	show: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 .01 0",
};

function ToolIcon({ name }: { name: keyof typeof TOOL_ICONS }) {
	return (
		<svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
			<path d={TOOL_ICONS[name]} />
		</svg>
	);
}

function strokePath(points: Point[]): string {
	if (points.length === 0) return "";
	const first = points[0]!;
	if (points.length === 1) return `M ${first.x} ${first.y} l 0.01 0`;
	if (points.length === 2) {
		const last = points[1]!;
		if (first.x === last.x && first.y === last.y) return `M ${first.x} ${first.y} l 0.01 0`;
		return `M ${first.x} ${first.y} L ${last.x} ${last.y}`;
	}
	let d = `M ${first.x} ${first.y}`;
	for (let i = 1; i < points.length - 1; i++) {
		const point = points[i]!;
		const next = points[i + 1]!;
		const midX = (point.x + next.x) / 2;
		const midY = (point.y + next.y) / 2;
		d += ` Q ${point.x} ${point.y} ${midX} ${midY}`;
	}
	const last = points[points.length - 1]!;
	d += ` L ${last.x} ${last.y}`;
	return d;
}

export function SketchBar({ sketch }: { sketch: SketchController }) {
	const hint =
		sketch.tool === "pen"
			? "Drag on the canvas to draw. Press Escape to go back to Select."
			: sketch.tool === "note"
				? "Click the canvas to place a note, or use Add note. Press Escape to go back to Select."
				: "Click or drag over a sketch to erase it. Press Escape to go back to Select.";
	return (
		<section className="canvas-sketch" aria-label="Sketches">
			{sketch.canSketch ? (
				<div className="sketch-tools" role="group" aria-label="Sketch tools">
					{TOOLS.map((item) => (
						<button
							key={item.key}
							type="button"
							className="button sketch-tool sketch-icon-button"
							aria-label={item.label}
							title={item.label}
							aria-pressed={sketch.tool === item.key}
							onClick={() => sketch.chooseTool(item.key)}
						>
							<ToolIcon name={item.key} />
						</button>
					))}
					{sketch.tool === "note" && (
						<button
							type="button"
							className="button sketch-tool sketch-icon-button"
							aria-label="Add note"
							title="Add note"
							onClick={sketch.addNoteAtCenter}
						>
							<ToolIcon name="add-note" />
						</button>
					)}
				</div>
			) : null}
			{sketch.canSketch && sketch.visible && (sketch.tool === "pen" || sketch.tool === "note") && (
				<div className="sketch-colors" role="group" aria-label="Sketch colour">
					{SKETCH_COLORS.map((color) => (
						<button
							key={color}
							type="button"
							className="button sketch-color"
							aria-pressed={sketch.color === color}
							aria-label={COLOR_LABELS[color]}
							title={COLOR_LABELS[color]}
							onClick={() => sketch.chooseColor(color)}
						>
							<span className="sketch-swatch" style={{ background: SKETCH_COLOR_CSS[color] }} aria-hidden="true" />
							{sketch.color === color && (
								<span className="sketch-check" aria-hidden="true">
									✓
								</span>
							)}
						</button>
					))}
				</div>
			)}
			{sketch.canSketch && <span className="sketch-divider" aria-hidden="true" />}
			<div className="sketch-actions">
				{sketch.canSend && !sketch.choosing && (
					<button type="button" className="button" onClick={sketch.startChoosing}>
						Send to an agent →
					</button>
				)}
				<button
					type="button"
					className="button sketch-icon-button"
					aria-label={sketch.visible ? "Hide sketches" : "Show sketches"}
					title={sketch.visible ? "Hide sketches" : "Show sketches"}
					aria-pressed={!sketch.visible}
					onClick={sketch.toggleVisible}
				>
					<ToolIcon name={sketch.visible ? "hide" : "show"} />
				</button>
			</div>
			{sketch.canSketch && sketch.tool !== "select" && (
				<p className="hint sketch-hint">
					{hint} Sketches never change the workflow.
				</p>
			)}
			{sketch.error && (
				<div className="notice bad" role="alert">
					<p>{sketch.error}</p>
					{sketch.retryable && (
						<button type="button" className="link-button" onClick={sketch.retrySaves}>
							Try again
						</button>
					)}
				</div>
			)}
		</section>
	);
}

/** Docked at the bottom, away from the toolbar, so that the sketches to choose from stay in view. */
export function SketchSend({ sketch }: { sketch: SketchController }) {
	if (!sketch.choosing) return null;
	const count = sketch.selection.length;
	return (
		<section className="sketch-send" aria-label="Send to an agent">
			<p aria-live="polite">
				{count ? `${count} ${count === 1 ? "sketch" : "sketches"} chosen` : "Click notes and drawings, or drag a box around them."}
			</p>
			<label className="canvas-field">
				<span>Instruction (optional)</span>
				<textarea rows={1} value={sketch.instruction} onChange={(event) => sketch.setInstruction(event.target.value)} />
			</label>
			<div className="actions">
				<button type="button" className="button primary" disabled={sketch.sending || count === 0} onClick={() => void sketch.sendToAgent()}>
					{sketch.sending ? "Sending…" : "Send to an agent →"}
				</button>
				<button type="button" className="button" onClick={sketch.cancelChoosing} disabled={sketch.sending}>
					Cancel
				</button>
			</div>
			{sketch.sendError && (
				<p className="notice bad" role="alert">
					{sketch.sendError}
				</p>
			)}
		</section>
	);
}

function NoteView({ note, sketch }: { note: SketchNote; sketch: SketchController }) {
	const pending = sketch.isPending(note.id);
	const selected = sketch.isSelected(note.id);
	const interactive = !sketch.choosing && (sketch.tool === "select" || sketch.tool === "note");
	const focusRequested = sketch.focusNote === note.id;
	const textRef = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		if (!focusRequested) return;
		const el = textRef.current;
		if (!el) return;
		el.focus();
		el.setSelectionRange(el.value.length, el.value.length);
	}, [focusRequested, pending]);
	return (
		<div
			className={`sketch-note${selected ? " selected" : ""}${pending ? " pending" : ""} nodrag nopan nowheel`}
			data-color={note.color}
			style={{
				left: note.x,
				top: note.y,
				width: note.width,
				height: note.height,
				pointerEvents: interactive ? "auto" : "none",
			}}
			aria-busy={pending || undefined}
			onPointerDown={(event) => {
				event.stopPropagation();
				sketch.activateNote(note.id);
			}}
			onFocus={() => sketch.activateNote(note.id)}
		>
			<div className="sketch-note-head">
				<button
					type="button"
					className="sketch-handle"
					disabled={pending}
					aria-label="Move note with the arrow keys"
					title="Move note with the arrow keys"
					onPointerDown={(event) => sketch.startNoteDrag(event, note)}
					onKeyDown={(event) => sketch.noteKey(event, note, "move")}
				>
					⠿
				</button>
				<span className="sketch-note-by">{pending ? "Saving…" : note.by.name}</span>
				<button
					type="button"
					className="sketch-handle"
					disabled={pending}
					aria-label="Delete note"
					title="Delete note"
					onPointerDown={(event) => event.stopPropagation()}
					onClick={() => void sketch.removeSketch(note.id)}
				>
					×
				</button>
			</div>
			<textarea
				ref={textRef}
				className="sketch-note-text"
				value={note.text}
				maxLength={4000}
				placeholder="Write a note…"
				aria-label={`Note text by ${note.by.name}`}
				onFocus={() => sketch.activateNote(note.id)}
				onChange={(event) => sketch.editNoteText(note.id, event.target.value)}
				onBlur={() => sketch.flushNote(note.id)}
				onPointerDown={(event) => {
					event.stopPropagation();
					sketch.activateNote(note.id);
				}}
			/>
			<button
				type="button"
				className="sketch-resize"
				disabled={pending}
				aria-label="Resize note with the arrow keys"
				title="Resize note with the arrow keys"
				onPointerDown={(event) => sketch.startNoteResize(event, note)}
				onKeyDown={(event) => sketch.noteKey(event, note, "resize")}
			>
				◢
			</button>
			{selected && (
				<span className="sketch-selected-badge" aria-label="Selected">
					✓
				</span>
			)}
		</div>
	);
}

export function SketchLayer({ sketch }: { sketch: SketchController }) {
	if (!sketch.visible) return null;
	const selectedBoxes = sketch.sketches.filter((item) => sketch.isSelected(item.id)).map((item) => ({ id: item.id, box: sketchBounds(item) }));
	return (
		<ViewportPortal>
			<div className="sketch-layer" data-blocking={sketch.blocking || undefined}>
				<svg className="sketch-strokes" width="1" height="1" aria-hidden="true">
					{sketch.sketches.map((item) =>
						item.kind === "stroke" ? (
							<path
								key={item.id}
								className={`sketch-stroke${sketch.isSelected(item.id) ? " selected" : ""}`}
								d={strokePath(item.points)}
								style={{ stroke: SKETCH_COLOR_CSS[item.color] }}
							/>
						) : null,
					)}
					{sketch.draftStroke && sketch.draftStroke.length > 0 && (
						<path
							className="sketch-stroke draft"
							d={strokePath(sketch.draftStroke)}
							style={{ stroke: SKETCH_COLOR_CSS[sketch.color] }}
						/>
					)}
					{selectedBoxes.map(({ id, box }) => (
						<rect
							key={id}
							className="sketch-outline"
							x={box.x - 5}
							y={box.y - 5}
							width={box.width + 10}
							height={box.height + 10}
						/>
					))}
				</svg>
				{sketch.sketches.map((item) =>
					item.kind === "note" ? <NoteView key={item.id} note={item} sketch={sketch} /> : null,
				)}
				{sketch.selectionBox && (
					<div
						className="sketch-box"
						style={{
							left: sketch.selectionBox.x,
							top: sketch.selectionBox.y,
							width: sketch.selectionBox.width,
							height: sketch.selectionBox.height,
						}}
					/>
				)}
			</div>
		</ViewportPortal>
	);
}
