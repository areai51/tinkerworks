import { createHash } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Ajv2020 } from "ajv/dist/2020.js";
import { isAlias, isMap, isScalar, isSeq, parseDocument, YAMLMap, YAMLSeq, type Pair, visit, type Document } from "yaml";
import type { BlueprintCheck, BlueprintDraft, Edge, Factory, FactoryIssue, GateDraft, GateSpec, RouteDraft, StageDraft } from "../contracts.ts";
import { UserError } from "../errors.ts";
import { ConflictError, type FileChange, InvalidFactoryError, writeFactoryFiles } from "./files.ts";
import { openSource } from "./source.ts";

const string = { type: "string" };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
	({ type: "object", additionalProperties: false, properties, required });
const edges = { type: "array", items: object({ stage: string, when: string, was: { type: "integer", minimum: 0 } }, ["stage"]) };
const gate = object({ name: string, was: string, when: string, prompt: string, outputs: string }, ["name", "prompt", "outputs"]);
const stageSchema = object({
	name: string, was: string, worker: string, displayName: string, description: string, parent: string,
	inputs: string, outputs: string, prompt: string, gates: { type: "array", items: gate }, to: edges, start: edges,
	parallel: { oneOf: [
		object({ mode: { const: "branches" } }),
		object({ mode: { const: "split" }, maxParts: { type: "integer", minimum: 2, maximum: 16 } }),
	] },
}, ["name", "worker", "gates", "to"]);
const valid = new Ajv2020().compile<BlueprintDraft>(object({
	revision: string, start: edges, stages: { type: "array", maxItems: 200, items: stageSchema },
}));

const STAGE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED = new Set(["start", "end", "foreman", "__proto__"]);
const REFERENCE_FILE = /^(scorers\/[^/]+\/scorer\.md|automations\/[^/]+\/automation\.md|x-tinkerworks\/validators\/[^/]+\/validator\.yaml)$/;
const changed = "The factory changed since you started editing. Reload it and try again.";

function invalid(message: string): never {
	throw new UserError(400, message);
}

function sha256(content: Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

interface Checked {
	draft: BlueprintDraft;
	names: Set<string>;
	renames: Map<string, string>;
	parentOf: Map<string, string | undefined>;
	/** Draft stage name -> the stage it came from. Absent for a new stage. */
	wasOf: Map<string, string | undefined>;
}

function validate(factory: Factory, value: unknown): Checked {
	if (!valid(value)) {
		const error = valid.errors![0]!;
		invalid(`Blueprint${error.instancePath || "/"} ${error.message}`);
	}
	if (value.revision !== factory.revision) throw new ConflictError(changed);
	const stages = new Map<string, StageDraft>();
	const claimed = new Set<string>();
	for (const stage of value.stages) {
		if (stages.has(stage.name)) invalid(`Stage "${stage.name}" appears twice`);
		stages.set(stage.name, stage);
		if (stage.was !== undefined) {
			if (!Object.hasOwn(factory.blueprint.stages, stage.was) || claimed.has(stage.was))
				invalid(`Unknown or repeated original stage "${stage.was}"`);
			claimed.add(stage.was);
		}
	}
	const wasOf = new Map<string, string | undefined>();
	const renames = new Map<string, string>();
	for (const stage of value.stages) {
		const { name, gates, prompt, start, parallel } = stage;
		// An existing stage sent without `was` is still that stage.
		let was = stage.was;
		if (was === undefined && Object.hasOwn(factory.blueprint.stages, name) && !claimed.has(name)) {
			was = name;
			claimed.add(name);
		}
		wasOf.set(name, was);
		if (name !== was) {
			if (!STAGE_NAME.test(name)) invalid("Use lowercase letters, numbers and internal hyphens in stage names");
			if (RESERVED.has(name)) invalid(`"${name}" is a reserved stage name`);
		}
		if (was !== undefined && name !== was) renames.set(was, name);
		if (new Set(gates.map((g) => g.name)).size !== gates.length) invalid(`Stage "${name}" has duplicate gate names`);
		if (start && prompt !== undefined) invalid(`Remove the prompt from scope "${name}"`);
		if (!start && parallel) invalid(`Only a scope can run in parallel: "${name}"`);
		for (const text of [prompt, ...gates.map((g) => g.prompt)])
			if (text !== undefined && Buffer.byteLength(text) > 65536) invalid(`Keep prompts in "${name}" within 64 KB`);
	}
	const names = new Set(stages.keys());
	const resolveParent = (parent: string | undefined): string | undefined => {
		if (parent === undefined) return undefined;
		return names.has(parent) ? parent : renames.get(parent) ?? parent;
	};
	const parentOf = new Map<string, string | undefined>();
	for (const stage of value.stages) {
		const seen = new Set([stage.name]);
		let parent = resolveParent(stage.parent);
		parentOf.set(stage.name, parent);
		while (parent !== undefined) {
			if (seen.has(parent)) invalid(`Stage "${stage.name}" is inside itself`);
			seen.add(parent);
			const scope = stages.get(parent);
			if (!scope) invalid(`Unknown parent "${parent}" for stage "${stage.name}"`);
			if (!scope.start) invalid(`Stage "${stage.name}" is inside "${parent}", which is not a scope`);
			parent = resolveParent(scope.parent);
		}
	}
	return { draft: value, names, renames, parentOf, wasOf };
}

function map(value: unknown): YAMLMap {
	if (!isMap(value)) invalid("Use a YAML mapping for this part of the blueprint");
	return value;
}

function child(node: YAMLMap, key: string): YAMLMap {
	if (!node.has(key)) node.set(key, new YAMLMap());
	return map(node.get(key));
}

function setField(node: YAMLMap, key: string, value?: string | number) {
	if (value === undefined) node.delete(key);
	else node.set(key, value);
}

/** The draft gates without empty conditions, in the same shape the blueprint loader produces. */
function gateList(stage: StageDraft): GateSpec[] {
	return stage.gates.map(({ name, when, prompt, outputs }) => (when ? { name, when, prompt, outputs } : { name, prompt, outputs }));
}

function renameReferences(content: string, markdown: boolean, renames: Map<string, string>): string {
	let prefix = "";
	let yamlText = content;
	let suffix = "";
	if (markdown) {
		const match = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*\r?$[\s\S]*)/m.exec(content);
		if (!match) return content;
		prefix = match[1]!;
		yamlText = match[2]!;
		suffix = match[3]!;
	}
	const doc = parseDocument(yamlText);
	const edits: { start: number; end: number; text: string }[] = [];
	function rename(node: unknown) {
		if (!isScalar(node) || typeof node.value !== "string" || !node.range) return;
		const next = renames.get(node.value);
		if (next === undefined) return;
		const [start, end] = node.range;
		const raw = yamlText.slice(start, end);
		const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : "";
		edits.push({ start, end, text: quote ? quote + next + quote : next });
	}
	const stages = doc.get("stages", true);
	if (isSeq(stages)) for (const item of stages.items) rename(item);
	else rename(stages);
	rename(doc.get("stage", true));
	if (!edits.length) return content;
	let edited = yamlText;
	for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
		edited = edited.slice(0, start) + text + edited.slice(end);
	}
	return prefix + edited + suffix;
}

/** Writes YAML aliases out in full, so that no edit to one place can reach another that shared its node. */
function writeOutAliases(doc: Document): void {
	const dropAnchors = (node: Document | YAMLMap) =>
		visit(node, {
			Node(_, item) {
				if ("anchor" in item && !isAlias(item)) delete item.anchor;
			},
		});
	visit(doc, {
		Alias(_, alias) {
			const copy = alias.resolve(doc)?.clone() as YAMLMap | undefined;
			if (!copy) return;
			dropAnchors(copy);
			// The comments beside the alias say why it is used here.
			copy.commentBefore = alias.commentBefore;
			copy.comment = alias.comment;
			return copy;
		},
	});
	dropAnchors(doc);
}

export async function blueprintChanges(root: string, factory: Factory, draftInput: unknown): Promise<FileChange[]> {
	const checked = validate(factory, draftInput);
	const { draft, names, renames, parentOf, wasOf } = checked;
	const source = await openSource(root);
	if (source.revision !== factory.revision || source.issues.some((i) => i.severity === "error")) throw new ConflictError(changed);
	const changes: FileChange[] = [];
	function change(path: string, content: string | null) {
		const original = source.has(path) ? source.bytes(path) : null;
		if ((original?.toString() ?? null) === content) return;
		changes.push({ path, content, baseHash: original ? sha256(original) : null, baseRevision: factory.revision });
	}

	const doc = parseDocument(source.text("factory.yaml"));
	writeOutAliases(doc);
	const before = doc.toString({ lineWidth: 0 });
	const blueprint = map(doc.get("blueprint"));
	const old = factory.blueprint.stages;
	// Keep the original pairs (including key comments) even when a stage changes scope.
	const pairs = new Map<string, Pair>();
	const files = new Map<string, string>();
	function index(scope: YAMLMap) {
		if (!scope.has("stages")) return;
		const stages = map(scope.get("stages"));
		for (const pair of stages.items) {
			if (!isScalar(pair.key)) invalid("Use text stage names");
			const name = String(pair.key.value);
			pairs.set(name, pair);
			const node = map(pair.value);
			const file = node.getIn(["prompt", "file"]);
			if (typeof file === "string") files.set(name, posix.normalize(file));
			if (node.has("stages")) index(node);
		}
	}
	index(blueprint);
	const uses = new Map<string, number>();
	for (const file of files.values()) uses.set(file, (uses.get(file) ?? 0) + 1);
	const occupied = new Set(source.files.map((path) => path.toLowerCase()));
	const ownPrompt = (path: string) => /^stages\/[^/]+$/.test(path);

	function promptPath(name: string): string {
		let path = `stages/${name}.md`;
		for (let i = 2; occupied.has(path); i++) path = `stages/${name}-${i}.md`;
		occupied.add(path);
		return path;
	}

	function prompt(spec: YAMLMap, stage: StageDraft) {
		const was = wasOf.get(stage.name);
		const previous = was === undefined ? undefined : files.get(was);
		if (stage.prompt === undefined) {
			spec.delete("prompt");
			return;
		}
		if (previous && (uses.get(previous) ?? 0) === 1 && ownPrompt(previous)) {
			change(previous, stage.prompt);
			return;
		}
		if (!previous && typeof spec.get("prompt") === "string") {
			spec.set("prompt", stage.prompt);
			return;
		}
		const path = promptPath(stage.name);
		child(spec, "prompt").set("file", path);
		change(path, stage.prompt);
	}

	function updateGates(node: YAMLMap, gates: GateSpec[], drafted: GateDraft[]) {
		if (!gates.length) {
			node.delete("gates");
			return;
		}
		const current = child(node, "gates");
		if (current.commentBefore && current.items[0]) {
			const first = current.items[0].key;
			if (isScalar(first)) {
				first.commentBefore = first.commentBefore ? current.commentBefore + "\n" + first.commentBefore : current.commentBefore;
				current.commentBefore = undefined;
			}
		}
		const existing = new Map<string, Pair>();
		for (const pair of current.items) if (isScalar(pair.key)) existing.set(String(pair.key.value), pair);
		const taken = new Set<Pair>();
		const take = (name: string | undefined) => {
			const pair = name === undefined ? undefined : existing.get(name);
			if (!pair || taken.has(pair)) return undefined;
			taken.add(pair);
			return pair;
		};
		const matched = drafted.map((gate) => take(gate.was));
		const pairs = gates.map((fields, index) => {
			const pair = matched[index] ?? doc.createPair(fields.name, new YAMLMap());
			if (isScalar(pair.key) && pair.key.value !== fields.name) pair.key.value = fields.name;
			const gate = map(pair.value);
			setField(gate, "when", fields.when);
			setField(gate, "prompt", fields.prompt);
			setField(gate, "outputs", fields.outputs);
			return pair;
		});
		current.items = pairs;
	}

	function routes(node: YAMLMap, edges: RouteDraft[], previous?: Edge[]) {
		const next = edges.map(({ stage, when }) => {
			const target = names.has(stage) ? stage : renames.get(stage) ?? stage;
			return when === undefined ? { stage: target } : { stage: target, when };
		});
		if (isDeepStrictEqual(previous, next) && edges.every(({ was }, index) => was === index)) return;
		if (next.length === 1 && next[0]!.when === undefined) {
			node.set("to", next[0]!.stage);
			return;
		}
		const current = node.get("to", true);
		const comment = isSeq(current) ? current.commentBefore : undefined;
		if (isSeq(current) && comment && current.items[0]) {
			const first = current.items[0];
			if (isMap(first) || isScalar(first)) {
				const before = first.commentBefore;
				first.commentBefore = before ? comment + "\n" + before : comment;
				current.commentBefore = undefined;
			}
		}
		const existing = isSeq(current)
			? current.items.map((item, index) => {
				const stage = isMap(item) ? item.get("stage", true) : undefined;
				const when = isMap(item) ? item.get("when", true) : undefined;
				return {
					node: item,
					stage: isScalar(stage) ? String(stage.value) : previous?.[index]?.stage,
					when: isScalar(when) ? String(when.value) : previous?.[index]?.when,
				};
			})
			: [];
		const used = new Set<number>();
		const take = (index: number) => {
			const node = existing[index]?.node;
			if (used.has(index) || !isMap(node)) return undefined;
			used.add(index);
			return node;
		};
		const kept = edges.map(({ was }) => (was === undefined ? undefined : take(was)));
		const items = next.map((edge, index) => {
			const item = kept[index];
			if (item) {
				if (item.get("stage") !== edge.stage) setField(item, "stage", edge.stage);
				if (edge.when === undefined ? item.has("when") : item.get("when") !== edge.when) setField(item, "when", edge.when);
				return item;
			}
			const fresh = new YAMLMap();
			fresh.set("stage", edge.stage);
			if (edge.when !== undefined) fresh.set("when", edge.when);
			return fresh;
		});
		if (isSeq(current)) current.items = items;
		else node.set("to", Object.assign(new YAMLSeq(), { items }));
	}

	function scope(node: YAMLMap, parent?: string) {
		const stages = child(node, "stages");
		stages.items = draft.stages.filter((stage) => parentOf.get(stage.name) === parent).map((stage) => {
			const { name, start, parallel } = stage;
			const was = wasOf.get(name);
			const prior = was === undefined ? undefined : old[was];
			const pair = was === undefined ? doc.createPair(name, new YAMLMap()) : pairs.get(was)!;
			if (isScalar(pair.key)) pair.key.value = name;
			const spec = map(pair.value);
			for (const key of ["displayName", "description", "worker", "inputs", "outputs"] as const) {
				const value = key === "displayName" || key === "description" ? stage[key] || undefined : stage[key];
				if (value !== prior?.[key]) setField(spec, key, value);
			}
			const gates = gateList(stage);
			const sameGates = isDeepStrictEqual(prior?.gates ?? [], gates) && stage.gates.every(({ name, was }) => was === name);
			if (!sameGates) updateGates(spec, gates, stage.gates);
			if (!isDeepStrictEqual(prior?.parallel, parallel)) {
				const extension = child(spec, "x-tinkerworks");
				setField(extension, "parallel", parallel?.mode);
				setField(extension, "maxParts", parallel?.mode === "split" ? parallel.maxParts : undefined);
				if (!extension.items.length) spec.delete("x-tinkerworks");
			}
			if (stage.prompt !== prior?.prompt) prompt(spec, stage);
			if (start) {
				routes(child(spec, "start"), start, prior?.start);
				scope(spec, name);
			} else if (prior?.start) {
				spec.delete("start");
				spec.delete("stages");
			}
			routes(spec, stage.to, prior?.to);
			return pair;
		});
	}
	routes(child(blueprint, "start"), draft.start, factory.blueprint.start);
	scope(blueprint);
	const after = doc.toString({ lineWidth: 0 });
	if (after !== before) change("factory.yaml", after);

	// Safer to leave a file behind than to delete one that something still mentions.
	const mentioned = (path: string) =>
		after.includes(path) ||
		source.files.some((other) => other !== path && other !== "factory.yaml" && source.bytes(other).includes(path)) ||
		changes.some((item) => item.path !== path && item.content?.includes(path));
	for (const path of new Set(files.values())) if (ownPrompt(path) && !mentioned(path)) change(path, null);

	if (renames.size) {
		for (const path of source.files) {
			if (!REFERENCE_FILE.test(path)) continue;
			const content = source.bytes(path).toString("utf8");
			change(path, renameReferences(content, path.endsWith(".md"), renames));
		}
	}
	changes.sort((a, b) => a.path.localeCompare(b.path));
	return changes;
}

/** The stage an issue message names, if it names one. */
function issueStage(message: string): string | undefined {
	return /(?:stage name|stage|scope) "([^"]+)"/.exec(message)?.[1] ?? /"([^"]+)" is a reserved or invalid stage name/.exec(message)?.[1];
}

/** Adds the stage an issue is about, when its message names one. */
export function nameIssueStages(issues: FactoryIssue[]): void {
	for (const issue of issues) {
		const stage = issueStage(issue.message);
		if (stage) issue.stage = stage;
	}
}

export async function checkBlueprint(root: string, changes: FileChange[]): Promise<BlueprintCheck> {
	const scratch = await mkdtemp(join(tmpdir(), "tw-blueprint-"));
	try {
		await cp(root, scratch, { recursive: true, filter: (path) => path === root || !path.split("/").at(-1)!.startsWith(".") });
		let issues;
		try {
			issues = (await writeFactoryFiles(scratch, changes)).result.issues;
		} catch (error) {
			if (!(error instanceof InvalidFactoryError)) throw error;
			issues = error.issues;
		}
		nameIssueStages(issues);
		return {
			issues,
			changes: changes.map(({ path, content, baseHash }) => ({
				path,
				kind: content === null ? "delete" : baseHash === null ? "create" : "change",
			})),
		};
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}
