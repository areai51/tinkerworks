import { graphlib, layout } from "@dagrejs/dagre";
import {
	BaseEdge,
	EdgeLabelRenderer,
	Handle,
	MarkerType,
	Position,
	getBezierPath,
	type Edge,
	type EdgeProps,
	type Node,
	type NodeProps,
} from "@xyflow/react";
import type { BlueprintDraft, FactoryIssue, Gate, Point, StageDraft } from "../../../../src/contracts.ts";
import { Icon } from "../../ui.tsx";
import { endId, routes, startId, type Route } from "./draft.ts";
import { humanProblems, type Problem } from "./problems.ts";
import { TaskChip, type Chip } from "./Live.tsx";

export type Positions = Record<string, Point>;

type BoxData = {
	stage?: StageDraft;
	label: string;
	chips: Chip[];
	needs: boolean;
	issues: Problem[];
	scopeLabel?: string;
	unfinished?: boolean;
};
export type Box = Node<BoxData, "box">;
type WireData = Route & {
	order?: number;
	condition: string;
	label: string;
	showLabel: boolean;
	laneTop?: number;
	labelPos?: Point;
	anchor?: Point;
};
export type Wire = Edge<WireData, "wire">;
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };

const STAGE_WIDTH = 196;
const TERMINAL_WIDTH = 76;
const TERMINAL_HEIGHT = 44;
// Positions are laid out with these fixed sizes, so live updates never move a stage.
const STAGE_LAYOUT_HEIGHT = 112;
const SCOPE_HEADER = 64;
const PAD = 24;
const RANK_SEP = 44;
const NODE_SEP = 48;
const LANE_GAP = 54;

function stageActualHeight(stage: StageDraft, chips: Chip[], needs: boolean, issues: Problem[]): number {
	const rows = chips.length ? 6 + Math.ceil(chips.length / 2) * 42 : 0;
	return 72 + (stage.gates.length ? 22 : 0) + (needs ? 24 : 0) + (issues.length ? 36 : 0) + rows;
}

function Station({ data: { stage, label, chips, needs, issues, scopeLabel, unfinished }, isConnectable }: NodeProps<Box>) {
	const scope = stage?.start !== undefined;
	return (
		<div className={`station ${scope ? "scope" : stage ? "leaf" : "terminal"} ${needs ? "needs-person" : ""}`}>
			{(stage || label === "End") && (
				<Handle type="target" position={Position.Left} isConnectable={isConnectable} />
			)}
			<div className="station-title">
				<strong title={label}>{label}</strong>
				{scope && <span className="station-kind">{scopeLabel}</span>}
			</div>
			{stage && (
				<>
					<div className="station-meta" title={stage.worker}>
						<span>{stage.worker}</span>
						{!scope && !stage.prompt?.trim() && !unfinished && <span className="station-missing">No prompt</span>}
						{unfinished && <span className="station-unfinished">Not finished</span>}
					</div>
					{stage.gates.length > 0 && (
						<div className="station-gates" title={stage.gates.map((gate) => gate.name).join(", ")}>
							<Icon name="blocking" />
							<span>
								{stage.gates.length === 1 ? "Gate" : "Gates"} · {stage.gates.map((gate) => gate.name).join(", ")}
							</span>
						</div>
					)}
					{needs && (
						<b className="needs-text">
							<Icon name="waiting" />
							Needs you
						</b>
					)}
					{issues.length > 0 && (
						<b className="box-issue" title={issues.map((issue) => issue.message).join("\n")}>
							! {issues[0]!.message}
							{issues.length > 1 ? ` (+${issues.length - 1} more)` : ""}
						</b>
					)}
					{chips.length > 0 && (
						<section className="chip-row nowheel nodrag" aria-label="Tasks at this stage">
							{chips.map((chip) => (
								<TaskChip key={chip.run?.id ?? chip.task.id} {...chip} />
							))}
						</section>
					)}
				</>
			)}
			{(stage || label === "Start") && (
				<Handle type="source" position={Position.Right} isConnectable={isConnectable} />
			)}
		</div>
	);
}

function RouteLine(props: EdgeProps<Wire>) {
	const { sourceX: x, sourceY: y, targetX: tx, targetY: ty, markerEnd, data } = props;
	if (!data) return null;
	let [path, labelX, labelY] = getBezierPath(props);
	if (tx <= x) {
		const top = data.laneTop ?? Math.min(y, ty) - 88;
		path = `M${x},${y} h18 q18,0 18,-18 V${top + 18} q0,-18 -18,-18 H${tx - 18} q-18,0 -18,18 V${ty - 18} q0,18 18,18 H${tx}`;
		labelX = (x + tx) / 2;
		labelY = top;
	}
	if (data.labelPos) {
		labelX = data.labelPos.x;
		labelY = data.labelPos.y;
	}
	return (
		<>
			<BaseEdge id={props.id} path={path} markerEnd={markerEnd} interactionWidth={24} />
			{data.anchor && data.labelPos && Math.hypot(data.labelPos.x - data.anchor.x, data.labelPos.y - data.anchor.y) > 4 && (
				<path
					d={`M${data.anchor.x},${data.anchor.y} L${data.labelPos.x},${data.labelPos.y}`}
					fill="none"
					stroke="var(--control)"
					strokeWidth={1.5}
					pointerEvents="none"
				/>
			)}
			{data.showLabel && data.condition && (
				<EdgeLabelRenderer>
					<div
						className={`wire-label${props.selected ? " selected" : ""}`}
						title={data.condition}
						aria-label={`Condition: ${data.condition}`}
						tabIndex={0}
						style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
					>
						{data.order !== undefined && (
							<span className="wire-order" aria-label={`Route ${data.order} of its list`}>
								{data.order}
							</span>
						)}
						<span>{data.condition}</span>
					</div>
				</EdgeLabelRenderer>
			)}
		</>
	);
}

export const nodeTypes = { box: Station };
export const edgeTypes = { wire: RouteLine };

function savedPosition(positions: Positions, id: string, stage: boolean, parent: string | undefined): Point | undefined {
	const key = stage ? id : id === "start/" ? "start" : id === "end/" ? "end" : id;
	const saved = positions[key];
	return saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? saved : undefined;
}

type Rect = { x: number; y: number; w: number; h: number };

function overlaps(a: Rect, b: Rect, gap = 0): boolean {
	return a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
}

function labelBox(pos: Point, w: number, h: number): Rect {
	return { x: pos.x - w / 2, y: pos.y - h / 2, w, h };
}

function labelSize(condition: string, order: number | undefined): { w: number; h: number } {
	const chars = condition.length + (order !== undefined ? 4 : 0);
	const w = Math.min(200, Math.max(64, Math.min(chars, 23) * 7.2 + 28 + (order !== undefined ? 26 : 0)));
	const h = chars > 23 ? 48 : 28;
	return { w, h };
}

export function graph(
	draft: BlueprintDraft,
	positions: Positions,
	issues: FactoryIssue[],
	chips: Map<string, Chip[]>,
	open: Gate[],
	taking: Set<string>,
) {
	const edges: Wire[] = [];
	const human = humanProblems(issues, draft);
	const layoutHeightById = new Map<string, number>();

	function innerTaskIds(scope: string): Set<string> {
		const inner = new Set<string>();
		for (const stage of draft.stages) {
			let parent = stage.parent;
			const seen = new Set<string>();
			while (parent && !seen.has(parent)) {
				seen.add(parent);
				if (parent === scope) {
					inner.add(stage.name);
					break;
				}
				parent = draft.stages.find((item) => item.name === parent)?.parent;
			}
		}
		const tasks = new Set<string>();
		for (const name of inner) {
			for (const chip of chips.get(name) ?? []) tasks.add(chip.task.id);
		}
		return tasks;
	}

	function scope(parent?: string, headerSpace = 0): { nodes: Box[]; width: number; height: number; contentHeight: number } {
		const local: Box[] = [];
		const children: Box[] = [];
		const layoutHeights = new Map<string, number>();
		const g = new graphlib.Graph().setGraph({ rankdir: "LR", ranksep: RANK_SEP, nodesep: NODE_SEP }).setDefaultEdgeLabel(() => ({}));
		function box(id: string, stage?: StageDraft) {
			const label = stage ? stage.displayName || stage.name : id === startId(parent) ? "Start" : "End";
			const needs = open.some((gate) => gate.stage === id);
			const stageProblems = human.filter((issue) => issue.stage === id);
			const newStage = !!stage && stage.was === undefined;
			const unfilled = stage
				? stage.start !== undefined
					? stage.start.length === 0 || stage.to.length === 0
					: !stage.prompt?.trim() || stage.to.length === 0
				: false;
			const unfinished = newStage && (stageProblems.length > 0 ? stageProblems.every((issue) => issue.unfinished) : unfilled);
			const problems = unfinished ? [] : stageProblems;
			const isScope = stage?.start !== undefined;
			let tasks = chips.get(id) ?? [];
			if (isScope && stage) {
				const repeated = innerTaskIds(stage.name);
				if (repeated.size) tasks = tasks.filter((chip) => !repeated.has(chip.task.id));
			}
			const parallel = stage?.parallel;
			const scopeLabel = isScope
				? parallel?.mode === "split"
					? `Splits into up to ${parallel.maxParts}`
					: parallel?.mode === "branches"
						? "Branches"
						: "Scope"
				: undefined;
			let width = stage ? STAGE_WIDTH : TERMINAL_WIDTH;
			let layoutHeight = stage ? STAGE_LAYOUT_HEIGHT : TERMINAL_HEIGHT;
			let contentHeight = stage ? Math.max(STAGE_LAYOUT_HEIGHT, stageActualHeight(stage, tasks, needs, problems)) : TERMINAL_HEIGHT;
			if (isScope) {
				const nested = scope(id, SCOPE_HEADER);
				children.push(...nested.nodes);
				width = nested.width;
				layoutHeight = nested.height;
				contentHeight = Math.max(layoutHeight, nested.contentHeight);
			}
			local.push({
				id,
				parentId: parent,
				data: { stage, label, chips: tasks, needs, issues: problems, scopeLabel, unfinished },
				type: "box",
				width,
				height: contentHeight,
				draggable: stage ? true : false,
				deletable: !!stage,
				connectable: true,
				ariaLabel: label,
				position: { x: 0, y: 0 },
			});
			layoutHeights.set(id, layoutHeight);
			layoutHeightById.set(id, layoutHeight);
			g.setNode(id, { width, height: layoutHeight });
			return id;
		}
		box(startId(parent));
		for (const stage of draft.stages) if (stage.parent === parent) box(stage.name, stage);
		box(endId(parent));
		for (const node of local) {
			const list = routes(draft, node.id);
			list.forEach(({ stage, when }, index) => {
				const target = stage === "end" ? endId(parent) : stage;
				if (!g.hasNode(target)) return;
				const many = list.length > 1;
				const condition = when || "Always";
				const showLabel = many || !!when;
				const order = many ? index + 1 : undefined;
				const label = showLabel ? (order !== undefined ? order + " · " : "") + condition : "";
				edges.push({
					id: "route/" + node.id + "/" + index,
					source: node.id,
					target,
					type: "wire",
					ariaLabel: label || "Route",
					deletable: true,
					data: { source: node.id, index, order, condition, label, showLabel },
					markerEnd: { type: MarkerType.ArrowClosed, color: "var(--control)" },
					animated: taking.has((node.data.stage?.name ?? "start") + "/" + (stage === "end" ? "end" : target)),
				});
				g.setEdge(node.id, target);
			});
		}
		layout(g);
		let width = 0;
		let height = 0;
		let content = 0;
		for (const node of local) {
			const placed = g.node(node.id);
			const saved = savedPosition(positions, node.id, !!node.data.stage, parent);
			const layoutHeight = layoutHeights.get(node.id) ?? node.height!;
			node.position = saved ?? {
				x: Math.round(placed.x - node.width! / 2) + PAD,
				y: Math.round(placed.y - layoutHeight / 2) + headerSpace + PAD,
			};
			width = Math.max(width, node.position.x + node.width! + PAD);
			height = Math.max(height, node.position.y + layoutHeight + PAD);
			content = Math.max(content, node.position.y + node.height! + PAD);
		}
		return { nodes: [...local, ...children], width, height, contentHeight: content };
	}
	const root = scope();
	const nodes = root.nodes;
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const absolute = (node: Box): Point => {
		let x = node.position.x;
		let y = node.position.y;
		let parent = node.parentId;
		const seen = new Set<string>();
		while (parent && !seen.has(parent)) {
			seen.add(parent);
			const scopeNode = byId.get(parent);
			if (!scopeNode) break;
			x += scopeNode.position.x;
			y += scopeNode.position.y;
			parent = scopeNode.parentId;
		}
		return { x, y };
	};
	const rects = new Map<string, Rect>();
	const nodeRects: Rect[] = [];
	const stableRects: Rect[] = [];
	const obstacles: Rect[] = [];
	for (const node of nodes) {
		const at = absolute(node);
		const rect = { x: at.x, y: at.y, w: node.width!, h: node.height! };
		rects.set(node.id, rect);
		nodeRects.push(rect);
		obstacles.push(rect);
		stableRects.push({ x: at.x, y: at.y, w: node.width!, h: layoutHeightById.get(node.id) ?? node.height! });
	}
	const minNodeY = Math.min(...nodeRects.map((rect) => rect.y));
	const placedLabels: Rect[] = [];
	const labelBoxes: Rect[] = [];
	let laneCount = 0;
	const isLoop = (edge: Wire): boolean => {
		const source = rects.get(edge.source);
		const target = rects.get(edge.target);
		return !!source && !!target && target.x <= source.x;
	};
	for (const edge of edges) {
		if (!isLoop(edge)) continue;
		const source = rects.get(edge.source)!;
		const target = rects.get(edge.target)!;
		const laneTop = minNodeY - 32 - laneCount * LANE_GAP;
		laneCount += 1;
		edge.data!.laneTop = laneTop;
		if (edge.data!.showLabel) {
			const pos = { x: (source.x + source.w + target.x) / 2, y: laneTop };
			edge.data!.labelPos = pos;
			edge.data!.anchor = pos;
			const size = labelSize(edge.data!.condition, edge.data!.order);
			const box = labelBox(pos, size.w, size.h);
			placedLabels.push(box);
			labelBoxes.push(box);
		}
	}
	for (const edge of edges) {
		if (isLoop(edge) || !edge.data?.showLabel) continue;
		const source = rects.get(edge.source);
		const target = rects.get(edge.target);
		if (!source || !target) continue;
		const midX = (source.x + source.w + target.x) / 2;
		const midY = (source.y + source.h / 2 + target.y + target.h / 2) / 2;
		const size = labelSize(edge.data.condition, edge.data.order);
		const dxs = [0, -48, 48, -96, 96, -144, 144, -192, 192, -240, 240, -288, 288];
		const dys = [0, -32, 32, -64, 64, -96, 96, -128, 128, -160, 160, -192, 192, -224, 224, -256, 256, -288, 288];
		const candidates: { x: number; y: number }[] = [];
		for (const dy of dys) for (const dx of dxs) candidates.push({ x: midX + dx, y: midY + dy });
		candidates.sort((a, b) => {
			const da = Math.hypot(a.x - midX, (a.y - midY) * 1.15);
			const db = Math.hypot(b.x - midX, (b.y - midY) * 1.15);
			return da - db || a.y - b.y || a.x - b.x;
		});
		let chosen: Point | undefined;
		for (const candidate of candidates) {
			const box = labelBox(candidate, size.w, size.h);
			if (obstacles.some((rect) => overlaps(box, rect, 12))) continue;
			if (placedLabels.some((rect) => overlaps(box, rect, 8))) continue;
			chosen = candidate;
			break;
		}
		if (!chosen) {
			const laneTop = minNodeY - 32 - laneCount * LANE_GAP;
			laneCount += 1;
			chosen = { x: midX, y: laneTop };
		}
		edge.data.labelPos = chosen;
		edge.data.anchor = { x: midX, y: midY };
		const box = labelBox(chosen, size.w, size.h);
		placedLabels.push(box);
		labelBoxes.push(box);
	}
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const rect of [...nodeRects, ...labelBoxes]) {
		minX = Math.min(minX, rect.x);
		minY = Math.min(minY, rect.y);
		maxX = Math.max(maxX, rect.x + rect.w);
		maxY = Math.max(maxY, rect.y + rect.h);
	}
	const bounds: Bounds = { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
	let sMinX = Infinity;
	let sMinY = Infinity;
	let sMaxX = -Infinity;
	let sMaxY = -Infinity;
	for (const rect of stableRects) {
		sMinX = Math.min(sMinX, rect.x);
		sMinY = Math.min(sMinY, rect.y);
		sMaxX = Math.max(sMaxX, rect.x + rect.w);
		sMaxY = Math.max(sMaxY, rect.y + rect.h);
	}
	const stableBounds: Bounds = { minX: sMinX, minY: sMinY, maxX: sMaxX, maxY: sMaxY, width: sMaxX - sMinX, height: sMaxY - sMinY };
	return { nodes, edges, bounds, stableBounds };
}
