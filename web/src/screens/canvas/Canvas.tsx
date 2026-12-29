import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type DragEvent as ReactDragEvent,
	type MouseEvent as ReactMouseEvent,
} from "react";
import {
	Background,
	Controls,
	MiniMap,
	ReactFlow,
	ReactFlowProvider,
	useEdgesState,
	useNodesState,
	useReactFlow,
	useViewport,
	type Connection,
	type FinalConnectionState,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./canvas.css";
import type {
	BlueprintCheck,
	BlueprintDraft,
	CanvasView,
	Factory,
	FactoryIssue,
	FactoryView,
	Gate,
	Overview,
	Point,
} from "../../../../src/contracts.ts";
import { ApiError, api, errorText } from "../../api.ts";
import { can } from "../../me.ts";
import { refreshAll, useResource } from "../../live.ts";
import { setPresenceCursor } from "../../presence.ts";
import { useLeaveGuard } from "../../router.ts";
import { Blueprint } from "../factory/Blueprint.tsx";
import { Here } from "../Here.tsx";
import { Empty, ErrorNote } from "../../ui.tsx";
import { DRAG_KIND, Inspector, Palette, ProblemsButton, SavePreview } from "./Editor.tsx";
import {
	add,
	begin,
	connect,
	connectionProblem,
	disconnect,
	history,
	keepValidView,
	move,
	nextBaseFactory,
	push,
	redo,
	remove,
	routes,
	stageOf,
	subtree,
	undo,
	type History,
	type Kind,
	type Route,
} from "./draft.ts";
import { graph, edgeTypes, nodeTypes, type Box, type Positions, type Wire } from "./graph.tsx";
import { humanProblems } from "./problems.ts";
import { pinMatches, pinSave } from "./save.ts";
import { CanvasLayers } from "./layers.tsx";
import { activity, LivePanel, WatchTask, type Chip, type Details } from "./Live.tsx";
import { SketchBar, SketchLayer, SketchSend } from "./Sketches.tsx";
import { useSketches } from "./useSketches.ts";

const EMPTY_CHIPS = new Map<string, Chip[]>();
const EMPTY_ISSUES: FactoryIssue[] = [];
const EMPTY_GATES: Gate[] = [];
const EMPTY_TAKING = new Set<string>();
// Stable stand-ins while data loads: a fresh {} or [] per render would lay the canvas out again without end.
const NO_TASKS: Overview["tasks"] = [];
const NO_POSITIONS: Positions = {};
const SAVE_DEBOUNCE = 450;
const CHECK_DEBOUNCE = 500;
// At this zoom a 16px stage name still reads as at least 13px on screen.
const MIN_OPEN_ZOOM = 0.82;
/** Width of the inspector and a little air, in screen pixels. */
const INSPECTOR_SPACE = 400;

export function Canvas({ view }: { view: FactoryView }) {
	const lastValid = useRef<FactoryView | undefined>(undefined);
	lastValid.current = keepValidView(lastValid.current, view);
	const shown = lastValid.current;
	if (!shown?.factory) return <Empty>The blueprint cannot be shown until the factory errors are fixed.</Empty>;
	return (
		<ReactFlowProvider>
			<CanvasScreen view={view} factory={shown.factory} />
		</ReactFlowProvider>
	);
}

function defaultWorker(factory: Factory): string {
	const foreman = factory.blueprint.worker;
	const names = Object.keys(factory.workers);
	return names.find((name) => name !== foreman) ?? names[0] ?? foreman;
}

function nodeSize(node: Box): { width: number; height: number } {
	return {
		width: node.width ?? node.measured?.width ?? 254,
		height: node.height ?? node.measured?.height ?? 96,
	};
}

function absoluteOf(byId: Map<string, Box>, node: Box): Point {
	let x = node.position.x;
	let y = node.position.y;
	let parent = node.parentId;
	const seen = new Set<string>();
	while (parent && !seen.has(parent)) {
		seen.add(parent);
		const scope = byId.get(parent);
		if (!scope) break;
		x += scope.position.x;
		y += scope.position.y;
		parent = scope.parentId;
	}
	return { x, y };
}

function scopeAt(byId: Map<string, Box>, point: Point, excluded: Set<string>) {
	let best: { node: Box; at: Point; area: number } | undefined;
	for (const node of byId.values()) {
		const name = node.data.stage?.name;
		if (!name || node.data.stage?.start === undefined || excluded.has(name)) continue;
		const at = absoluteOf(byId, node);
		const { width, height } = nodeSize(node);
		if (point.x < at.x || point.x > at.x + width || point.y < at.y || point.y > at.y + height) continue;
		const area = width * height;
		if (!best || area < best.area) best = { node, at, area };
	}
	return best;
}

function CanvasScreen({ view, factory }: { view: FactoryView; factory: Factory }) {
	const canEdit = can("collaborator");
	const flow = useReactFlow();
	const container = useRef<HTMLDivElement>(null);
	const nodesRef = useRef<Box[]>([]);
	const viewport = useViewport();
	const [list, setList] = useState(false);
	const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
	const [mode, setMode] = useState<"live" | "edit">("live");
	const [baseFactory, setBaseFactory] = useState(factory);
	const [hist, setHist] = useState<History<BlueprintDraft>>();
	const [selectedStage, setSelectedStage] = useState<string>();
	const [selectNameFor, setSelectNameFor] = useState<string>();
	const [selectedEdge, setSelectedEdge] = useState<Route>();
	const [panelStage, setPanelStage] = useState<string>();
	const [connectionError, setConnectionError] = useState<string>();
	const [check, setCheck] = useState<BlueprintCheck>();
	const [checking, setChecking] = useState(false);
	const [checkError, setCheckError] = useState<string>();
	const [saveCheck, setSaveCheck] = useState<BlueprintCheck>();
	const [saveDraft, setSaveDraft] = useState<BlueprintDraft>();
	const [saveOpen, setSaveOpen] = useState(false);
	const [saveError, setSaveError] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [positionError, setPositionError] = useState<string>();
	const [localPositions, setLocalPositions] = useState<Positions>({});

	const canvasRes = useResource<CanvasView>("/api/canvas", ["canvas"]);
	const sketches = useSketches({
		canvas: canvasRes,
		flow,
		container,
		canSketch: can("reviewer"),
		canSend: can("collaborator"),
		obstacles: () => {
			const byId = new Map(nodesRef.current.map((node) => [node.id, node]));
			const rects = nodesRef.current.map((node) => {
				const at = absoluteOf(byId, node);
				const size = nodeSize(node);
				return {
					rect: { x: at.x, y: at.y, width: size.width, height: size.height },
					scope: node.data.stage?.start !== undefined,
				};
			});
			return { all: rects.map((item) => item.rect), stages: rects.filter((item) => !item.scope).map((item) => item.rect) };
		},
	});
	const overviewRes = useResource<Overview>("/api/overview", ["task", "factory", "improve"]);
	const [details, setDetails] = useState<Details>(() => new Map());

	const draft = hist?.present;
	const draftRef = useRef<BlueprintDraft | undefined>(undefined);
	draftRef.current = draft;
	const draftOpenRef = useRef(false);
	draftOpenRef.current = hist !== undefined;
	const saveOpenRef = useRef(false);
	saveOpenRef.current = saveOpen;
	const savedDraft = useMemo(() => begin(baseFactory), [baseFactory]);
	const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(savedDraft);
	const problems = useMemo(
		() => humanProblems(check?.issues ?? EMPTY_ISSUES, draft ?? savedDraft),
		[check?.issues, draft, savedDraft],
	);
	useLeaveGuard(dirty ? "Discard your unsaved blueprint changes?" : undefined);

	useEffect(() => {
		setBaseFactory((current) => nextBaseFactory(current, factory, draftOpenRef.current));
	}, [factory]);

	useEffect(() => {
		if (mode !== "edit" || !draft) return;
		if (selectedStage && !stageOf(draft, selectedStage)) setSelectedStage(undefined);
		if (selectedEdge && !routes(draft, selectedEdge.source)[selectedEdge.index]) setSelectedEdge(undefined);
	}, [mode, draft, selectedStage, selectedEdge]);

	useEffect(() => {
		if (mode !== "edit" || !canEdit) return;
		const onKey = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey) || saveOpenRef.current) return;
			const target = event.target as HTMLElement | null;
			if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
			const key = event.key.toLowerCase();
			if (key === "z") {
				event.preventDefault();
				setHist((current) => (current ? (event.shiftKey ? redo(current) : undo(current)) : current));
			} else if (key === "y") {
				event.preventDefault();
				setHist((current) => (current ? redo(current) : current));
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [mode, canEdit]);

	// ---- live activity
	const tasks = overviewRes.data?.tasks ?? NO_TASKS;
	const openGates = overviewRes.data?.openGates ?? EMPTY_GATES;
	const unfinished = useMemo(
		() => tasks.filter((task) => !["done", "failed", "cancelled"].includes(task.status)),
		[tasks],
	);
	const live = useMemo(() => activity(tasks, details), [tasks, details]);
	const anythingRunning = tasks.some((task) => task.status === "running" || task.status === "waiting");

	// ---- blueprint check (debounced, stale replies ignored)
	const checkSeq = useRef(0);
	const runCheck = useCallback(async (value: BlueprintDraft) => {
		const seq = ++checkSeq.current;
		setChecking(true);
		try {
			const result = await api<BlueprintCheck>("/api/factory/blueprint/check", "POST", value);
			if (seq === checkSeq.current) {
				setCheck(result);
				setCheckError(undefined);
				setChecking(false);
			}
			return result;
		} catch (failure) {
			if (seq === checkSeq.current) {
				setChecking(false);
				setCheckError(errorText(failure));
			}
			throw failure;
		}
	}, []);

	useEffect(() => {
		if (mode !== "edit" || !draft || !canEdit) return;
		checkSeq.current += 1;
		setChecking(true);
		setCheck(undefined);
		setCheckError(undefined);
		const timer = window.setTimeout(() => {
			void runCheck(draft).catch(() => {});
		}, CHECK_DEBOUNCE);
		return () => window.clearTimeout(timer);
	}, [mode, draft, canEdit, runCheck]);

	// ---- saving positions
	const pendingPositions = useRef<Record<string, Point>>({});
	const heldPositions = useRef<Record<string, Point>>({});
	const positionTimer = useRef<number | undefined>(undefined);
	const canvasSet = canvasRes.set;

	const flushPositions = useCallback(async () => {
		window.clearTimeout(positionTimer.current);
		positionTimer.current = undefined;
		const batch = pendingPositions.current;
		pendingPositions.current = {};
		if (Object.keys(batch).length === 0) return;
		try {
			const next = await api<CanvasView>("/api/canvas/positions", "PUT", { positions: batch });
			canvasSet(next);
			setPositionError(undefined);
			setLocalPositions((current) => {
				const copy = { ...current };
				for (const [key, point] of Object.entries(batch)) {
					const local = copy[key];
					if (local && local.x === point.x && local.y === point.y) delete copy[key];
				}
				return copy;
			});
		} catch (failure) {
			setPositionError(errorText(failure));
			// Put the unsaved positions back so a later drag or save does not lose them.
			pendingPositions.current = { ...batch, ...pendingPositions.current };
		}
	}, [canvasSet]);

	const schedulePositions = () => {
		window.clearTimeout(positionTimer.current);
		positionTimer.current = window.setTimeout(() => {
			void flushPositions();
		}, SAVE_DEBOUNCE);
	};

	useEffect(
		() => () => {
			window.clearTimeout(positionTimer.current);
			const batch = pendingPositions.current;
			pendingPositions.current = {};
			if (Object.keys(batch).length > 0) void api("/api/canvas/positions", "PUT", { positions: batch }).catch(() => {});
		},
		[],
	);

	function savedStageName(name: string): boolean {
		if (!Object.hasOwn(baseFactory.blueprint.stages, name)) return false;
		if (mode !== "edit") return true;
		const stage = draft ? stageOf(draft, name) : undefined;
		return stage?.was === stage?.name;
	}

	function queuePosition(name: string, point: Point, savable: boolean) {
		if (!canEdit) return;
		if (savable) {
			pendingPositions.current[name] = point;
			schedulePositions();
		} else {
			heldPositions.current[name] = point;
		}
	}

	// ---- graph data
	const editing = mode === "edit" && canEdit && !!draft;
	const graphDraft = mode === "edit" && draft ? draft : savedDraft;
	const nodeIssues = mode === "edit" ? check?.issues ?? EMPTY_ISSUES : view.issues;
	const serverPositions = canvasRes.data?.positions ?? NO_POSITIONS;
	const positions = useMemo(() => ({ ...serverPositions, ...localPositions }), [serverPositions, localPositions]);
	const layout = useMemo(() => {
		const result = graph(
			graphDraft,
			positions,
			nodeIssues,
			mode === "live" ? live.chips : EMPTY_CHIPS,
			mode === "live" ? openGates : EMPTY_GATES,
			mode === "live" ? live.taking : EMPTY_TAKING,
		);
		const blocked = sketches.blocking;
		return {
			nodes: result.nodes.map((node) => ({
				...node,
				draggable: canEdit && !blocked && !!node.data.stage,
				connectable: editing && !blocked,
				deletable: editing && !blocked && !!node.data.stage,
			})),
			edges: result.edges.map((edge) => ({ ...edge, deletable: editing && !blocked })),
			bounds: result.bounds,
			stableBounds: result.stableBounds,
		};
	}, [graphDraft, positions, nodeIssues, mode, live, openGates, canEdit, editing, sketches.blocking]);

	const [nodes, setNodes, onNodesChange] = useNodesState<Box>(layout.nodes);
	nodesRef.current = nodes;
	const [edges, setEdges, onEdgesChange] = useEdgesState<Wire>(layout.edges);
	useEffect(() => {
		// Keep each box's measured size: without it React Flow forgets where the handles are and drops the lines.
		setNodes((current) => {
			const measured = new Map(current.map((node) => [node.id, node.measured]));
			return layout.nodes.map((node) => ({ ...node, measured: measured.get(node.id) }));
		});
		setEdges(layout.edges);
	}, [layout, setNodes, setEdges]);

	useEffect(() => {
		if (list) return;
		const el = container.current;
		if (!el) return;
		const measure = () => {
			const rect = el.getBoundingClientRect();
			setCanvasSize((current) =>
				current.width === Math.round(rect.width) && current.height === Math.round(rect.height)
					? current
					: { width: Math.round(rect.width), height: Math.round(rect.height) },
			);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [list]);

	const fitted = useRef(false);
	useEffect(() => {
		if (fitted.current || list || !canvasRes.data || nodes.length === 0) return;
		const el = container.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		if (!rect.width || !rect.height) return;
		const timer = window.setTimeout(() => {
			// Only now: a new layout during the wait cancels this timer, and the next one must still frame it.
			fitted.current = true;
			const bounds = layout.bounds;
			const pad = 24;
			const fitZoom = Math.min(
				(rect.width - pad * 2) / Math.max(1, bounds.width),
				(rect.height - pad * 2) / Math.max(1, bounds.height),
				1,
			);
			if (fitZoom >= MIN_OPEN_ZOOM) {
				const zoom = fitZoom;
				flow.setViewport({
					x: (rect.width - bounds.width * zoom) / 2 - bounds.minX * zoom,
					y: (rect.height - bounds.height * zoom) / 2 - bounds.minY * zoom,
					zoom,
				});
			} else {
				const zoom = MIN_OPEN_ZOOM;
				const centeredY = (rect.height - bounds.height * zoom) / 2 - bounds.minY * zoom;
				flow.setViewport({
					x: pad - bounds.minX * zoom,
					y: Math.min(centeredY, pad - bounds.minY * zoom),
					zoom,
				});
			}
		}, 50);
		return () => window.clearTimeout(timer);
	}, [canvasRes.data, nodes.length, list, layout.bounds, flow]);

	// ---- draft edits
	const commit = (next: BlueprintDraft) => {
		if (saveOpenRef.current) return;
		checkSeq.current += 1;
		setCheckError(undefined);
		setHist((current) => {
			if (!current || current.present === next) return current;
			return push(current, next);
		});
	};

	const enterEdit = () => {
		if (!canEdit) return;
		setHist((current) => current ?? history(begin(baseFactory)));
		setMode("edit");
		setPanelStage(undefined);
		setConnectionError(undefined);
	};

	const discardEdits = () => {
		if (!window.confirm("Discard your unsaved blueprint changes?")) return;
		heldPositions.current = {};
		const fresh = begin(factory);
		setBaseFactory(factory);
		setHist(history(fresh));
		setSelectedStage(undefined);
		setSelectNameFor(undefined);
		setSelectedEdge(undefined);
		setConnectionError(undefined);
		setSaveError(undefined);
		setSaveCheck(undefined);
		setSaveDraft(undefined);
		setSaveOpen(false);
		setLocalPositions((current) =>
			Object.fromEntries(
				Object.entries(current).filter(([key]) => Object.hasOwn(factory.blueprint.stages, key) || key === "start" || key === "end" || key.startsWith("start/") || key.startsWith("end/")),
			),
		);
	};

	const beginSave = async () => {
		if (!draft || !canEdit || saveOpen) return;
		const snapshot = draft;
		setSaveError(undefined);
		try {
			const result = await runCheck(snapshot);
			const pin = pinSave(snapshot, result);
			if (!pinMatches(pin, draftRef.current)) return;
			setSaveDraft(pin.draft);
			setSaveCheck(pin.check);
			setSaveOpen(true);
		} catch (failure) {
			if (failure instanceof ApiError && failure.status === 409) {
				setSaveError("The factory changed since you started editing, so this draft cannot be saved. Your draft is still here. Use Discard to reload the latest factory.");
			} else setSaveError(errorText(failure));
		}
	};

	const confirmSave = async () => {
		const snapshot = saveDraft;
		if (!snapshot || saving) return;
		setSaving(true);
		setSaveError(undefined);
		try {
			const saved = await api<FactoryView>("/api/factory/blueprint", "PUT", snapshot);
			const nextFactory = saved.factory ?? baseFactory;
			setBaseFactory(nextFactory);
			setHist(history(begin(nextFactory)));
			setSelectedStage(undefined);
			setSelectedEdge(undefined);
			setConnectionError(undefined);
			setSaveOpen(false);
			setSaveCheck(undefined);
			setSaveDraft(undefined);
			const held = heldPositions.current;
			heldPositions.current = {};
			for (const [name, point] of Object.entries(held)) {
				if (Object.hasOwn(nextFactory.blueprint.stages, name)) pendingPositions.current[name] = point;
			}
			if (Object.keys(pendingPositions.current).length > 0) schedulePositions();
			refreshAll();
		} catch (failure) {
			if (failure instanceof ApiError) {
				if (failure.status === 409) {
					setSaveError("The factory changed since you started editing, so this draft was not saved. Your draft is still here. Use Cancel and then Discard to reload the latest factory.");
				} else if (failure.status === 422 && failure.issues.length > 0) {
					setSaveCheck((current) => (current ? { ...current, issues: failure.issues } : current));
					setSaveError(failure.message);
				} else setSaveError(errorText(failure));
			} else setSaveError(errorText(failure));
		} finally {
			setSaving(false);
		}
	};

	// ---- add from palette
	function flowPointAtCenter(): Point {
		const rect = container.current?.getBoundingClientRect();
		if (!rect) return { x: 160, y: 120 };
		return flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
	}

	function addAt(kind: Kind, point?: Point) {
		if (!draft || !canEdit) return;
		const byId = new Map(nodes.map((node) => [node.id, node]));
		let parent: string | undefined;
		let local = point ?? flowPointAtCenter();
		if (point) {
			const hit = scopeAt(byId, point, new Set());
			if (hit) {
				parent = hit.node.data.stage!.name;
				local = { x: point.x - hit.at.x, y: point.y - hit.at.y };
			}
		} else if (selectedStage) {
			const selected = stageOf(draft, selectedStage);
			if (selected?.start !== undefined) {
				parent = selected.name;
				const node = byId.get(selected.name);
				if (node) {
					const at = absoluteOf(byId, node);
					local = { x: local.x - at.x, y: local.y - at.y };
				}
			}
		}
		const next = add(draft, kind, defaultWorker(factory), parent);
		const created = next.stages.at(-1);
		if (!created || next === draft) return;
		commit(next);
		const rounded = { x: Math.round(local.x / 16) * 16, y: Math.round(local.y / 16) * 16 };
		setLocalPositions((current) => ({ ...current, [created.name]: rounded }));
		heldPositions.current[created.name] = rounded;
		setSelectedStage(created.name);
		setSelectNameFor(created.name);
		setSelectedEdge(undefined);
	}

	function onDrop(event: ReactDragEvent<HTMLDivElement>) {
		if (!canEdit || mode !== "edit") return;
		const kind = event.dataTransfer.getData(DRAG_KIND) || event.dataTransfer.getData("text/plain");
		if (kind !== "stage" && kind !== "split" && kind !== "branches") return;
		event.preventDefault();
		addAt(kind, flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
	}

	// ---- canvas interaction
	const isValidConnection = (connection: Wire | Connection) => {
		if (!draft || mode !== "edit") return false;
		return connectionProblem(draft, connection.source, connection.target) === undefined;
	};

	const onConnect = (connection: Connection) => {
		if (!draft || mode !== "edit") return;
		const problem = connectionProblem(draft, connection.source, connection.target);
		if (problem) {
			setConnectionError(problem);
			return;
		}
		setConnectionError(undefined);
		const next = connect(draft, connection.source, connection.target);
		commit(next);
		// One of several routes needs a condition: open the new one so that it can be typed right away.
		const outgoing = routes(next, connection.source);
		const index = outgoing.length - 1;
		const asks = next !== draft && index > 0 && outgoing[index]!.when === undefined;
		if (asks) setSelectedStage(undefined);
		setSelectedEdge(asks ? { source: connection.source, index } : undefined);
	};

	const onConnectEnd = (_event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
		if (!draft || mode !== "edit" || !state.fromNode) return;
		if (state.toNode) {
			const problem = connectionProblem(draft, state.fromNode.id, state.toNode.id);
			setConnectionError(problem);
		} else if (state.isValid === false) {
			setConnectionError("Connect a Start or stage to a sibling stage in the same scope, or to that scope's End.");
		}
	};

	const onReconnect = (oldEdge: Wire, connection: Connection) => {
		if (!draft || mode !== "edit" || !oldEdge.data) return;
		const problem = connectionProblem(draft, connection.source, connection.target);
		if (problem) {
			setConnectionError(problem);
			return;
		}
		setConnectionError(undefined);
		commit(connect(draft, connection.source, connection.target, { source: oldEdge.data.source, index: oldEdge.data.index }));
	};

	const onReconnectEnd = (_event: MouseEvent | TouchEvent, _edge: Wire, _handleType: unknown, state: FinalConnectionState) => {
		if (!draft || mode !== "edit" || !state.fromNode) return;
		if (state.toNode) {
			const problem = connectionProblem(draft, state.fromNode.id, state.toNode.id);
			if (problem) setConnectionError(problem);
		} else if (state.isValid === false) {
			setConnectionError("Reconnect to a sibling stage in the same scope, or to that scope's End.");
		}
	};

	const onEdgesDelete = (deleted: Wire[]) => {
		if (!draft || mode !== "edit") return;
		const bySource = new Map<string, Set<number>>();
		for (const edge of deleted) {
			if (!edge.data) continue;
			const indexes = bySource.get(edge.data.source) ?? new Set<number>();
			indexes.add(edge.data.index);
			bySource.set(edge.data.source, indexes);
		}
		let next = draft;
		for (const [source, indexes] of bySource) {
			for (const index of [...indexes].sort((a, b) => b - a)) next = disconnect(next, { source, index });
		}
		if (next !== draft) {
			commit(next);
			setSelectedEdge(undefined);
		}
	};

	const onNodesDelete = (deleted: Box[]) => {
		if (!draft || mode !== "edit") return;
		let next = draft;
		for (const node of deleted) {
			const name = node.data.stage?.name;
			if (name && stageOf(next, name)) next = remove(next, name);
		}
		if (next !== draft) {
			commit(next);
			setSelectedStage(undefined);
			setSelectedEdge(undefined);
		}
	};

	const onNodeDragStop = (_event: MouseEvent | TouchEvent, node: Box) => {
		if (!canEdit || !node.data.stage) return;
		const stage = node.data.stage;
		const byId = new Map(nodes.map((item) => [item.id, item]));
		byId.set(node.id, node);
		const oldParent = stage.parent;
		const abs = absoluteOf(byId, node);
		const size = nodeSize(node);
		let parent = oldParent;
		let position = { x: Math.round(node.position.x), y: Math.round(node.position.y) };
		if (mode === "edit" && draft) {
			const center = { x: abs.x + size.width / 2, y: abs.y + size.height / 2 };
			const hit = scopeAt(byId, center, subtree(draft, stage.name));
			parent = hit?.node.data.stage?.name;
			const next = move(draft, stage.name, parent);
			if (next !== draft) {
				commit(next);
				const parentAt = parent ? absoluteOf(byId, byId.get(parent)!) : { x: 0, y: 0 };
				position = { x: Math.round(abs.x - parentAt.x), y: Math.round(abs.y - parentAt.y) };
				setSelectedEdge(undefined);
			}
			const savable = savedStageName(stage.name);
			if (!savable) heldPositions.current[stage.name] = position;
			queuePosition(stage.name, position, savable);
		} else {
			queuePosition(stage.name, position, savedStageName(stage.name));
		}
		setLocalPositions((current) => ({ ...current, [stage.name]: position }));
	};

	const onNodeClick = (_event: ReactMouseEvent, node: Box) => {
		if (mode === "live") {
			if (node.data.stage) setPanelStage(node.id);
			return;
		}
		if (node.data.stage) {
			setSelectedStage(node.id);
			setSelectedEdge(undefined);
		} else {
			setSelectedStage(undefined);
			setSelectedEdge(undefined);
		}
	};

	const onEdgeClick = (_event: ReactMouseEvent, edge: Wire) => {
		if (mode !== "edit" || !edge.data) return;
		setSelectedEdge({ source: edge.data.source, index: edge.data.index });
		setSelectedStage(undefined);
	};

	const onPaneClick = () => {
		if (mode === "live") setPanelStage(undefined);
		else {
			setSelectedStage(undefined);
			setSelectedEdge(undefined);
		}
	};

	function selectProblemStage(stage: string) {
		if (!draft || !stageOf(draft, stage)) return;
		setSelectedStage(stage);
		setSelectedEdge(undefined);
		const byId = new Map(nodes.map((node) => [node.id, node]));
		const node = byId.get(stage);
		if (!node) return;
		const at = absoluteOf(byId, node);
		const size = nodeSize(node);
		void flow.setCenter(at.x + size.width / 2, at.y + size.height / 2, { zoom: viewport.zoom, duration: 220 });
	}

	// The inspector lies over the right edge: move the canvas when it would hide the stage it is about.
	useEffect(() => {
		const width = container.current?.getBoundingClientRect().width ?? 0;
		if (!editing || !selectedStage || width < 900) return;
		const byId = new Map(nodesRef.current.map((node) => [node.id, node]));
		const node = byId.get(selectedStage);
		if (!node) return;
		const { x, y, zoom } = flow.getViewport();
		const hidden = (absoluteOf(byId, node).x + nodeSize(node).width) * zoom + x - (width - INSPECTOR_SPACE);
		if (hidden > 0) void flow.setViewport({ x: x - hidden, y, zoom }, { duration: 220 });
	}, [editing, selectedStage, nodes.length, flow]);

	const panelName = panelStage ? graphDraft.stages.find((stage) => stage.name === panelStage) : undefined;
	const stageTitle = panelName?.displayName || panelName?.name || panelStage || "";
	const visible = {
		left: -viewport.x / viewport.zoom,
		top: -viewport.y / viewport.zoom,
		right: (canvasSize.width - viewport.x) / viewport.zoom,
		bottom: (canvasSize.height - viewport.y) / viewport.zoom,
	};
	const b = layout.stableBounds;
	const outOfView =
		canvasSize.width > 0 &&
		(b.minX < visible.left - 1 || b.minY < visible.top - 1 || b.maxX > visible.right + 1 || b.maxY > visible.bottom + 1);
	const minimapBox = { left: canvasSize.width - 215, top: canvasSize.height - 165, right: canvasSize.width - 15, bottom: canvasSize.height - 15 };
	const nodeById = new Map(nodes.map((node) => [node.id, node]));
	const coveredStage = outOfView && canvasSize.width > 900 && nodes.some((node) => {
		if (!node.data.stage) return false;
		const at = absoluteOf(nodeById, node);
		const size = nodeSize(node);
		const left = at.x * viewport.zoom + viewport.x;
		const top = at.y * viewport.zoom + viewport.y;
		const right = left + size.width * viewport.zoom;
		const bottom = top + size.height * viewport.zoom;
		const fits = left >= -1 && top >= -1 && right <= canvasSize.width + 1 && bottom <= canvasSize.height + 1;
		const overlaps = left < minimapBox.right && right > minimapBox.left && top < minimapBox.bottom && bottom > minimapBox.top;
		return fits && overlaps;
	});
	const showMinimap = canvasSize.width > 900 && outOfView && !coveredStage;

	return (
		<div className={`canvas-shell factory-blueprint${list ? " is-list" : ""}`}>
			<div className="canvas-bar">
				<div className="canvas-bar-group">
					<div className="segmented canvas-modes" role="group" aria-label="Blueprint display">
						<button type="button" aria-pressed={!list} onClick={() => setList(false)}>
							Canvas
						</button>
						<button type="button" aria-pressed={list} onClick={() => setList(true)}>
							List
						</button>
					</div>
					{!list && (
						<div className="segmented canvas-modes" role="group" aria-label="Canvas mode">
							<button type="button" aria-pressed={mode === "live"} onClick={() => setMode("live")}>
								Live
							</button>
							{canEdit && (
								<button type="button" aria-pressed={mode === "edit"} onClick={enterEdit}>
									Edit
								</button>
							)}
						</div>
					)}
					{!list && editing && (
						<>
							<Palette onAdd={(kind) => addAt(kind)} />
							<ProblemsButton problems={problems} checking={checking} onSelect={selectProblemStage} />
						</>
					)}
				</div>
				<div className="canvas-bar-group canvas-bar-end">
					<Here view="canvas" />
					{!list && editing && (
						<div className="canvas-edit-actions actions">
							<button type="button" className="button" disabled={!hist?.past.length} onClick={() => setHist((current) => (current ? undo(current) : current))}>
								Undo
							</button>
							<button type="button" className="button" disabled={!hist?.future.length} onClick={() => setHist((current) => (current ? redo(current) : current))}>
								Redo
							</button>
							<button type="button" className="button primary" onClick={() => void beginSave()} disabled={saving || !dirty}>
								Save
							</button>
							<button type="button" className="button" onClick={discardEdits} disabled={!dirty || saving}>
								Discard
							</button>
						</div>
					)}
				</div>
			</div>
			{list && <Blueprint factory={factory} />}

			{!list && editing && connectionError && (
				<div className="canvas-rule">
					<p className="notice warn" role="alert">
						{connectionError}
					</p>
				</div>
			)}
			{!list && mode === "edit" && !canEdit && <p className="notice warn">Editing the blueprint needs the collaborator role.</p>}
			{!view.factory && (
				<p className="notice warn" role="alert">
					The factory files have errors right now, so the latest version could not be read. You are seeing the last readable version. Your draft is still here and you can keep editing; saving will explain what conflicts.
				</p>
			)}
			{view.factory && !!hist && factory.revision !== baseFactory.revision && (
				<p className="notice warn" role="alert">
					The factory changed since you started editing. Your draft is still here and you can keep editing; saving will report the conflict.
				</p>
			)}
			{saveError && !saveOpen && (
				<p className="notice bad" role="alert">
					{saveError}
				</p>
			)}
			{positionError && (
				<p className="notice bad" role="alert">
					Positions could not be saved: {positionError}
				</p>
			)}
			{checkError && editing && (
				<p className="notice warn" role="alert">
					Could not check the blueprint: {checkError}
				</p>
			)}
			{!list && mode === "live" && <ErrorNote error={overviewRes.error} />}
			{!list && canvasRes.error && <ErrorNote error={canvasRes.error} />}

			{!list && (
			<div className="canvas-editor">
				<div className={`canvas-workspace${editing ? " editing" : ""}`}>
				<div
					ref={container}
					className={`canvas-stage${sketches.blocking ? " sketch-active" : ""}`}
					onPointerDownCapture={sketches.onPointerDownCapture}
					onPointerMove={(event) => {
						setPresenceCursor(flow.screenToFlowPosition({ x: event.clientX, y: event.clientY }, { snapToGrid: false }));
						sketches.onPointerMove(event);
					}}
					onPointerUp={sketches.onPointerUp}
					onPointerCancel={sketches.onPointerCancel}
					onPointerLeave={() => setPresenceCursor(undefined)}
					onDragOver={(event) => {
						if (editing) {
							event.preventDefault();
							event.dataTransfer.dropEffect = "copy";
						}
					}}
					onDrop={onDrop}
				>
					<ReactFlow
						nodes={nodes}
						edges={edges}
						nodeTypes={nodeTypes}
						edgeTypes={edgeTypes}
						onNodesChange={onNodesChange}
						onEdgesChange={onEdgesChange}
						onNodeClick={onNodeClick}
						onEdgeClick={onEdgeClick}
						onPaneClick={onPaneClick}
						onNodeDragStop={onNodeDragStop}
						onConnect={onConnect}
						onConnectStart={() => setConnectionError(undefined)}
						onConnectEnd={onConnectEnd}
						onReconnect={onReconnect}
						onReconnectEnd={onReconnectEnd}
						onEdgesDelete={onEdgesDelete}
						onNodesDelete={onNodesDelete}
						isValidConnection={isValidConnection}
						nodesDraggable={canEdit && !sketches.blocking}
						nodesConnectable={editing && !sketches.blocking}
						edgesReconnectable={editing && !sketches.blocking}
						elementsSelectable={!sketches.blocking}
						panOnDrag={!sketches.blocking}
						deleteKeyCode={editing && !sketches.blocking ? ["Backspace", "Delete"] : null}
						fitViewOptions={{ padding: 0.08, maxZoom: 1 }}
						minZoom={0.15}
						maxZoom={2}
						snapToGrid
						snapGrid={[16, 16]}
						connectionRadius={28}
						connectionLineStyle={{ stroke: "var(--gilt)", strokeWidth: 2 }}
						proOptions={{ hideAttribution: true }}
						className="canvas-flow"
						aria-label="Factory blueprint canvas"
					>
						<CanvasLayers mode={mode} />
						<SketchLayer sketch={sketches} />
						<Background gap={24} size={1} color="var(--line)" />
						<Controls showInteractive={false} />
						{showMinimap && (
							<MiniMap
								className="canvas-minimap"
								bgColor="var(--surface)"
								maskColor="var(--sunk)"
								nodeColor="var(--line)"
								nodeStrokeColor="var(--control)"
								ariaLabel="Blueprint overview"
							/>
						)}
					</ReactFlow>

					{mode === "live" && overviewRes.data && !anythingRunning && (
						<p className="canvas-empty">Nothing is running right now. Tasks you start on the Work screen will move across this canvas.</p>
					)}
					{mode === "live" && !overviewRes.data && !overviewRes.error && (
						<p className="canvas-empty" role="status">
							Loading live activity…
						</p>
					)}
				</div>

				{!list && <SketchBar sketch={sketches} />}
				{!list && <SketchSend sketch={sketches} />}

				{editing && (selectedStage || selectedEdge) && (
					<aside className="canvas-edit-side" aria-label="Blueprint editor">
						<Inspector
							draft={draft}
							factory={factory}
							stageName={selectedStage}
							edge={selectedEdge}
							onCommit={commit}
							onSelectStage={(name) => { setSelectedStage(name); setSelectedEdge(undefined); }}
							onSelectEdge={setSelectedEdge}
							autoSelectName={!!selectedStage && selectNameFor === selectedStage}
							onNameSelected={() => setSelectNameFor(undefined)}
							onFocusName={setSelectNameFor}
						/>
					</aside>
				)}
				</div>
			</div>
			)}

			{!list && mode === "live" && unfinished.map((task) => <WatchTask key={task.id} id={task.id} set={setDetails} />)}

			{!list && mode === "live" && panelStage && (
				<aside className="canvas-live-panel" aria-label={`Stage ${stageTitle}`}>
					<div className="inspector-head">
						<h2>{stageTitle}</h2>
						<button type="button" className="icon-button" aria-label="Close stage panel" onClick={() => setPanelStage(undefined)}>
							×
						</button>
					</div>
					<LivePanel stage={panelStage} chips={live.chips.get(panelStage) ?? []} details={details} open={[...openGates]} />
				</aside>
			)}

			{saveOpen && saveCheck && saveDraft && (
				<SavePreview
					check={saveCheck}
					draft={saveDraft}
					busy={saving}
					error={saveError}
					onConfirm={() => void confirmSave()}
					onClose={() => {
						if (saving) return;
						setSaveOpen(false);
						setSaveCheck(undefined);
						setSaveDraft(undefined);
						setSaveError(undefined);
					}}
				/>
			)}
		</div>
	);
}

