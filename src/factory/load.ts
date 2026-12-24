import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import { Cron } from "croner";
import { parseDocument } from "yaml";
import type {
	Automation,
	CustomProvider,
	Edge,
	Factory,
	FactoryIssue,
	FactorySettings,
	LoadResult,
	Parallel,
	Repository,
	Runner,
	SandboxProviderName,
	Scorer,
	StageSpec,
	Validator,
	Worker,
} from "../contracts.ts";
import { factoryExtensionSchema, runnerExtensionSchema, stageExtensionSchema, validatorSchema } from "./extension-schemas.ts";

// ---------------------------------------------------------------- schemas

const ajv = new Ajv2020({ allErrors: true, strict: false });
const schemaDir = new URL("../../spec/schemas/", import.meta.url);
for (const file of readdirSync(schemaDir).filter((f) => f.endsWith(".json"))) {
	ajv.addSchema({ ...JSON.parse(readFileSync(new URL(file, schemaDir), "utf8")), $id: file });
}
const specSchema = (name: string): ValidateFunction => ajv.getSchema(`${name}.schema.json`)!;
const schemas = {
	factory: specSchema("factory"),
	worker: specSchema("worker"),
	automation: specSchema("automation"),
	runner: specSchema("runner"),
	scorer: specSchema("scorer"),
	factoryExtension: ajv.compile(factoryExtensionSchema),
	runnerExtension: ajv.compile(runnerExtensionSchema),
	stageExtension: ajv.compile(stageExtensionSchema),
	validator: ajv.compile(validatorSchema),
};

function describe(errors: ErrorObject[]): string[] {
	// "if"/"oneOf"/... only restate the more specific errors beside them.
	const combinators = ["if", "oneOf", "anyOf", "not"];
	const specific = errors.filter((e) => !combinators.includes(e.keyword));
	const chosen = specific.length ? specific : errors.filter((e) => e.keyword !== "if");
	const messages = chosen.map((e) => {
		const p = e.params as Record<string, unknown>;
		let message = e.message ?? "is invalid";
		if (e.keyword === "additionalProperties") message = `unknown field "${p.additionalProperty}"`;
		else if (e.keyword === "enum") message = `must be one of ${(p.allowedValues as unknown[]).join(", ")}`;
		else if (e.keyword === "const") message = `must be ${JSON.stringify(p.allowedValue)}`;
		else if (e.keyword === "false schema" || e.keyword === "not") message = "is not allowed in this combination";
		else if (e.keyword === "oneOf" || e.keyword === "anyOf") message = "does not match any allowed form";
		return `${e.instancePath || "/"}: ${message}`;
	});
	return [...new Set(messages)];
}

// ---------------------------------------------------------------- tree

export interface Tree {
	/** Relative path (with "/") -> bytes. Dotfiles are left out. */
	files: Map<string, Buffer>;
	symlinks: string[];
	problems: FactoryIssue[];
}

/** Every non-dot file under root. Symlinks are listed, never followed. */
export async function readTree(root: string): Promise<Tree> {
	const tree: Tree = { files: new Map(), symlinks: [], problems: [] };
	const fail = (path: string, error: unknown) =>
		tree.problems.push({ severity: "error", path, message: `cannot read: ${(error as Error).message}` });
	async function visit(dir: string, prefix: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			fail(prefix || ".", error);
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = join(dir, entry.name);
			try {
				const stat = await lstat(full);
				if (stat.isSymbolicLink()) tree.symlinks.push(path);
				else if (stat.isDirectory()) await visit(full, path);
				else if (stat.isFile()) tree.files.set(path, await readFile(full));
				else fail(path, new Error("not a regular file"));
			} catch (error) {
				fail(path, error);
			}
		}
	}
	try {
		await visit(await realpath(root), "");
	} catch (error) {
		fail(".", error);
	}
	return tree;
}

// ---------------------------------------------------------------- raw values

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const raw = (v: unknown): Raw => (isRaw(v) ? v : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
/** True when the value asks for something: not absent, null, [] or {}. */
const asksFor = (v: unknown): boolean =>
	v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && !(isRaw(v) && Object.keys(v).length === 0);
const normalizeText = (s: string): string => s.replace(/^﻿/, "").replace(/\r\n?/g, "\n");

/** The execution settings one level (defaults, worker) declares. `reasoningLevel: null` clears an inherited one. */
interface Exec {
	model?: string;
	reasoningLevel?: string | null;
	runner?: string;
	secrets?: string[];
}

interface Markdown {
	data: Raw;
	body: string;
}

/** Entries of the tree that the spec defines and TinkerWorks does not run. */
const UNSUPPORTED_ENTRIES: Record<string, string> = {
	imports: "shared factory components (imports) are",
	settings: "shared settings blocks are",
	"warp-factory-component-exports.yaml": "shared component exports are",
	webhooks: 'custom webhook sources are (use a trigger with provider "webhook" instead)',
	benchmarks: "benchmarks are",
	routers: "model routers are",
	hooks: "hooks are",
};
/** Pieces a parallel stage is cut into at most, unless it says otherwise. */
const DEFAULT_PARTS = 4;
const KNOWN_ENTRIES = ["factory.yaml", "stages", "workers", "skills", "automations", "runners", "scorers", "x-tinkerworks"];
/** Gates the engine opens itself. */
const RESERVED_GATES = ["checks", "blocked"];

// ---------------------------------------------------------------- load

export async function loadFactory(root: string): Promise<LoadResult> {
	const absolute = resolve(root);
	const tree = await readTree(absolute);
	const files = [...tree.files.keys()].sort();
	const issues: FactoryIssue[] = [...tree.problems];
	const error = (path: string, message: string) => issues.push({ severity: "error", path, message });
	const warn = (path: string, message: string) => issues.push({ severity: "warning", path, message });
	const used = new Set<string>();
	for (const link of tree.symlinks) error(link, "symlinks are not allowed in a factory");

	const hash = createHash("sha256");
	for (const path of files) {
		const content = tree.files.get(path)!;
		hash.update(`${path}\0${content.length}\0`).update(content);
	}

	const readText = (path: string): string => {
		used.add(path);
		return normalizeText(tree.files.get(path)!.toString("utf8"));
	};

	function parseYaml(path: string, source: string): Raw | undefined {
		try {
			const document = parseDocument(source, { uniqueKeys: true });
			if (document.errors.length) {
				for (const e of document.errors) error(path, `invalid YAML: ${e.message.split("\n")[0]}`);
				return undefined;
			}
			const value: unknown = document.toJS() ?? {};
			if (isRaw(value)) return value;
			error(path, "must be a YAML mapping");
		} catch (e) {
			error(path, `invalid YAML: ${(e as Error).message}`);
		}
		return undefined;
	}

	function readMarkdown(path: string): Markdown | undefined {
		const lines = readText(path).split("\n");
		const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
		if (lines[0]?.trimEnd() !== "---" || end < 0) {
			error(path, "must start with a frontmatter block fenced by --- lines");
			return undefined;
		}
		const data = parseYaml(path, lines.slice(1, end).join("\n"));
		return data && { data, body: lines.slice(end + 1).join("\n").trim() };
	}

	function check(path: string, validate: ValidateFunction, value: unknown, at = ""): boolean {
		if (validate(value)) return true;
		for (const message of describe(validate.errors ?? [])) error(path, at + message);
		return false;
	}

	function unsupported(path: string, value: Raw, keys: string[], where = ""): void {
		for (const key of keys) {
			// An empty networkPolicy is not nothing: it denies all egress.
			const present = key === "networkPolicy" ? value[key] !== undefined && value[key] !== null : asksFor(value[key]);
			if (present) error(path, `${where}"${key}" is not supported by TinkerWorks`);
		}
	}

	function checkModel(path: string, model: string, field: string): void {
		if (model.startsWith("router:")) error(path, `${field}: model routers are not supported by TinkerWorks`);
		else if (!/^[A-Za-z0-9._-]+\/\S+$/.test(model)) error(path, `${field}: model "${model}" must look like "provider/modelId"`);
		else {
			const slash = model.indexOf("/");
			const provider = providers.find((p) => p.id === model.slice(0, slash));
			if (provider && !provider.models.some((m) => m.id === model.slice(slash + 1)))
				error(path, `${field}: provider "${provider.id}" does not list model "${model.slice(slash + 1)}"`);
		}
	}

	/** Names of `<top>/<name>/...` directories; files are what each contains, relative to it. */
	function directories(top: string): Map<string, string[]> {
		const found = new Map<string, string[]>();
		for (const path of files) {
			if (!path.startsWith(`${top}/`)) continue;
			const [name, ...rest] = path.slice(top.length + 1).split("/");
			if (!name || rest.length === 0) continue;
			if (!found.has(name)) found.set(name, []);
			found.get(name)!.push(rest.join("/"));
		}
		for (const name of found.keys()) {
			if (name.startsWith("@")) error(`${top}/${name}`, "shared component overrides are not supported by TinkerWorks");
			else if (name === "__proto__") error(`${top}/${name}`, "reserved name");
		}
		for (const name of [...found.keys()]) if (name.startsWith("@") || name === "__proto__") found.delete(name);
		return found;
	}

	// ---- factory.yaml

	const F = "factory.yaml";
	let factoryYaml: Raw = {};
	let providers: CustomProvider[] = [];
	if (tree.files.has(F)) {
		factoryYaml = parseYaml(F, readText(F)) ?? {};
		if (!issues.some((i) => i.path === F)) check(F, schemas.factory, factoryYaml);
	} else error(F, "factory.yaml is missing");
	const factoryParsed = Object.keys(factoryYaml).length > 0;

	unsupported(F, factoryYaml, ["extends", "mcpServers", "hooks", "networkPolicy", "cloudProviders", "integrations"]);
	if (asksFor(factoryYaml.secrets))
		error(F, 'top-level "secrets" is not supported by TinkerWorks: list them in workerDefaults.secrets or a worker\'s secrets');

	const extension = raw(factoryYaml["x-tinkerworks"]);
	if (factoryYaml["x-tinkerworks"] !== undefined)
		check(F, schemas.factoryExtension, factoryYaml["x-tinkerworks"], "x-tinkerworks");
	providers = list(extension.providers)
		.filter(isRaw)
		.map((p) => ({ ...p, models: list(p.models).filter(isRaw) }) as unknown as CustomProvider);
	const providerIds = providers.map((p) => p.id);
	for (const id of new Set(providerIds.filter((id, i) => providerIds.indexOf(id) !== i)))
		error(F, `x-tinkerworks: provider id "${id}" is used twice`);
	for (const p of providers) {
		const protocol = URL.canParse(String(p.baseUrl)) ? new URL(p.baseUrl).protocol : "";
		if (protocol !== "http:" && protocol !== "https:") error(F, `x-tinkerworks: provider "${p.id}" baseUrl must be an http(s) URL`);
	}

	const codeForges = strings(factoryYaml.codeForges);
	const repositories: Repository[] = list(factoryYaml.repositories)
		.filter(isRaw)
		.map((r) => {
			const codeForge = str(r.codeForge) ?? (codeForges.length === 1 ? codeForges[0] : undefined);
			if (codeForges.length > 1 && !str(r.codeForge)) error(F, `repository "${r.owner}/${r.name}" must declare codeForge`);
			return { owner: String(r.owner), name: String(r.name), ...(codeForge && { codeForge }), deferred: r.deferred === true };
		});

	// ---- runners

	const runners: Record<string, Runner> = {};
	const runnerNames = new Set<string>();
	for (const path of files) {
		const name = /^runners\/([^/]+)\.yaml$/.exec(path)?.[1];
		if (!name) continue;
		if (name.startsWith("@") || name === "__proto__") {
			used.add(path);
			error(path, "shared component overrides and reserved names are not supported by TinkerWorks");
			continue;
		}
		runnerNames.add(name);
		const data = parseYaml(path, readText(path));
		if (!data) continue;
		check(path, schemas.runner, data);
		unsupported(path, data, ["extends"]);
		const platform = raw(data.platform);
		const os = str(platform.os) ?? "linux";
		if (os !== "linux") error(path, `platform.os "${os}" is not supported by TinkerWorks: runners must be linux`);
		unsupported(path, platform, ["arch"], "platform.");
		unsupported(path, raw(platform.linux), ["registryCredentialSecretName"], "platform.linux.");
		if (raw(data.capabilities).computerUse === true) error(path, "capabilities.computerUse is not supported by TinkerWorks");
		if (data["x-tinkerworks"] === undefined) {
			error(path, 'needs "x-tinkerworks: { provider: local | instabox }"');
			continue;
		}
		check(path, schemas.runnerExtension, data["x-tinkerworks"], "x-tinkerworks");
		const provider = str(raw(data["x-tinkerworks"]).provider);
		if (provider === "boat" || provider === "cloudflare")
			error(path, `sandbox provider "${provider}" is not supported yet (planned for phase 2)`);
		const shape = raw(data.instanceShape);
		const image = str(raw(platform.linux).dockerImage);
		const description = str(data.description);
		runners[name] = {
			name,
			...(description && { description }),
			provider: provider as SandboxProviderName,
			...(image && { image }),
			...(num(shape.vcpus) !== undefined && { vcpus: num(shape.vcpus) }),
			...(num(shape.memoryGb) !== undefined && { memoryGb: num(shape.memoryGb) }),
			setupCommands: strings(data.setupCommands).filter((c) => c.trim()),
		};
	}

	// ---- skills

	function skillsUnder(prefix: string): Record<string, string> {
		const skills: Record<string, string> = {};
		for (const path of files) {
			if (!path.startsWith(prefix)) continue;
			const name = /^([^/]+)\/SKILL\.md$/.exec(path.slice(prefix.length))?.[1];
			if (name) skills[name] = readText(path);
		}
		return skills;
	}
	const sharedSkills = skillsUnder("skills/");

	// ---- execution settings

	function execution(path: string, data: Raw, where = ""): Exec {
		unsupported(path, data, ["mcpServers", "hooks", "networkPolicy"], where);
		const harness = raw(data.harness);
		const type = str(harness.type);
		if (type !== undefined && type !== "pi-durable")
			error(path, `${where}harness.type "${type}" is not supported by TinkerWorks: only "pi-durable"`);
		if (asksFor(harness.auth)) error(path, `${where}"harness.auth" is not supported by TinkerWorks`);
		const exec: Exec = {};
		const model = str(data.model) ?? str(harness.model);
		if (model !== undefined) {
			exec.model = model;
			checkModel(path, model, `${where}model`);
		}
		if (harness.reasoningLevel === null || typeof harness.reasoningLevel === "string") exec.reasoningLevel = harness.reasoningLevel;
		const runner = str(data.runner);
		if (runner !== undefined) {
			exec.runner = runner;
			if (!runnerNames.has(runner)) error(path, `${where}runner "${runner}" does not exist (runners/${runner}.yaml)`);
		}
		if (Array.isArray(data.secrets)) exec.secrets = strings(data.secrets);
		return exec;
	}

	const workerDefaults = execution(F, raw(factoryYaml.workerDefaults ?? factoryYaml.agentDefaults), "workerDefaults.");

	// ---- workers

	const workers: Record<string, Worker> = {};
	const workerDirs = directories("workers");
	const foremen: string[] = [];
	for (const [name, contents] of workerDirs) {
		const path = `workers/${name}/worker.md`;
		if (!contents.includes("worker.md")) {
			error(path, `workers/${name}/ has no worker.md`);
			workerDirs.delete(name);
			continue;
		}
		const markdown = readMarkdown(path);
		if (!markdown) continue;
		const { data, body } = markdown;
		check(path, schemas.worker, data);
		unsupported(path, data, ["extends", "params", "requiredRepos", "x-tinkerworks"]);
		if (data.spawnableBy !== undefined) error(path, "spawnableBy must not be declared: the blueprint decides who runs whom");
		if (!body) warn(path, "the worker has no prompt");
		if (data.workerRole === "foreman") foremen.push(name);
		const own = execution(path, data);
		const model = own.model ?? workerDefaults.model;
		if (model === undefined && factoryParsed) error(path, "no model: set it here or in factory.yaml workerDefaults");
		const reasoningLevel = own.reasoningLevel !== undefined ? own.reasoningLevel : workerDefaults.reasoningLevel;
		const runner = own.runner ?? workerDefaults.runner;
		const description = str(data.description);
		workers[name] = {
			name,
			...(description && { description }),
			role: str(data.workerRole) ?? "custom",
			model: model ?? "",
			...(reasoningLevel && { reasoningLevel }),
			...(runner !== undefined && { runner }),
			secrets: own.secrets ?? workerDefaults.secrets ?? [],
			prompt: body,
			skills: { ...sharedSkills, ...skillsUnder(`workers/${name}/skills/`) },
		};
	}
	const foreman = foremen[0];
	if (!foreman) error(F, "no worker is the foreman: exactly one needs workerRole: foreman");
	for (const extra of foremen.slice(1))
		error(`workers/${extra}/worker.md`, `only one worker may be the foreman ("${foreman}" already is)`);

	// ---- blueprint

	const stages: Record<string, StageSpec> = {};
	const contains = new Map<string, Set<string>>();

	function edges(value: unknown): Edge[] {
		if (typeof value === "string") return [{ stage: value }];
		return list(value)
			.filter(isRaw)
			.filter((e) => typeof e.stage === "string")
			.map((e) => ({ stage: e.stage as string, ...(typeof e.when === "string" && { when: e.when }) }));
	}

	function promptText(stage: string, value: unknown): string | undefined {
		if (typeof value === "string") return value;
		const file = str(raw(value).file);
		if (file === undefined) return undefined;
		const path = posix.normalize(file);
		if (posix.isAbsolute(file) || path === ".." || path.startsWith("../"))
			error(F, `stage "${stage}": prompt file "${file}" is outside the factory`);
		else if (!tree.files.has(path)) error(F, `stage "${stage}": prompt file "${file}" does not exist in the factory`);
		else {
			const content = readText(path).trim();
			if (!content) error(path, `prompt file of stage "${stage}" is empty`);
			return content;
		}
		return undefined;
	}

	function parallelOf(stage: string, value: unknown, entry: Edge[] | undefined): Parallel | undefined {
		const at = `stage "${stage}": x-tinkerworks`;
		if (!check(F, schemas.stageExtension, value, at)) return undefined;
		const { parallel, maxParts } = raw(value);
		if (!entry) {
			error(F, `${at}: only a stage with stages of its own can be parallel`);
			return undefined;
		}
		if (parallel === "split") return { mode: "split", maxParts: typeof maxParts === "number" ? maxParts : DEFAULT_PARTS };
		if (maxParts !== undefined) error(F, `${at}: maxParts goes with "parallel: split"`);
		if (entry.length < 2) error(F, `${at}: "parallel: branches" needs at least two start stages`);
		if (new Set(entry.map((edge) => edge.stage)).size < entry.length) error(F, `${at}: a start stage is listed twice`);
		// The specification wants a condition on every edge of a list. All branches run, so a real one would be ignored.
		for (const edge of entry)
			if (edge.when !== "always") error(F, `${at}: all branches run, so the start edge to "${edge.stage}" must say "when: always"`);
		return { mode: "branches" };
	}

	/** One scope: collects its stages, then checks its edges. */
	function scope(scopeName: string | undefined, scopeWorker: string, start: Edge[], members: unknown): void {
		const label = scopeName === undefined ? "blueprint" : `scope "${scopeName}"`;
		const siblings = new Map<string, Edge[]>();
		for (const [name, value] of Object.entries(raw(members))) {
			const data = raw(value);
			const to = edges(data.to);
			siblings.set(name, to);
			unsupported(F, data, ["extends", "params", "staffing", "workers", "gateOverrides"], `stage "${name}": `);
			if (Object.hasOwn(stages, name)) {
				error(F, `stage name "${name}" is used twice: names must be unique across all scopes`);
				continue;
			}
			if (["start", "end", "foreman", "__proto__"].includes(name) || name.includes("/")) {
				error(F, `"${name}" is a reserved or invalid stage name`);
				continue;
			}
			const worker = str(data.worker) ?? "";
			if (worker && !workerDirs.has(worker)) error(F, `stage "${name}": worker "${worker}" does not exist`);
			if (scopeName !== undefined && worker === foreman && worker)
				error(F, `stage "${name}": the foreman must not be staffed in a nested scope`);
			const nested = data.stages !== undefined || data.start !== undefined;
			const gates = Object.entries(raw(data.gates)).map(([gate, spec]) => {
				if (RESERVED_GATES.includes(gate)) error(F, `stage "${name}": gate name "${gate}" is reserved by the engine`);
				const when = str(raw(spec).when);
				return { name: gate, ...(when && { when }), prompt: str(raw(spec).prompt) ?? "", outputs: str(raw(spec).outputs) ?? "" };
			});
			const displayName = str(data.displayName);
			const description = str(data.description);
			const inputs = str(data.inputs);
			const outputs = str(data.outputs);
			const prompt = nested ? undefined : promptText(name, data.prompt);
			const entry = nested ? edges(raw(data.start).to) : undefined;
			const parallel = data["x-tinkerworks"] === undefined ? undefined : parallelOf(name, data["x-tinkerworks"], entry);
			stages[name] = {
				name,
				...(displayName && { displayName }),
				...(description && { description }),
				worker,
				...(scopeName !== undefined && { parent: scopeName }),
				...(inputs !== undefined && { inputs }),
				...(outputs !== undefined && { outputs }),
				...(prompt !== undefined && { prompt }),
				gates,
				to,
				...(entry && { start: entry }),
				...(parallel && { parallel }),
			};
			if (entry) {
				if (!contains.has(scopeWorker)) contains.set(scopeWorker, new Set());
				contains.get(scopeWorker)!.add(worker);
				scope(name, worker, entry, data.stages);
			}
		}
		for (const { stage } of start) {
			if (stage === "end") error(F, `${label}: start must not target "end"`);
			else if (!siblings.has(stage)) error(F, `${label}: start targets "${stage}", which is not a stage of this scope`);
		}
		for (const [name, to] of siblings)
			for (const { stage } of to)
				if (stage !== "end" && !siblings.has(stage))
					error(F, `stage "${name}": edge to "${stage}", which is neither a sibling stage nor "end"`);
		const reached = new Set(start.map((e) => e.stage));
		// A Set visits members added while it is being iterated.
		for (const name of reached) for (const e of siblings.get(name) ?? []) reached.add(e.stage);
		if (!reached.has("end")) error(F, `${label}: "end" cannot be reached from start`);
	}

	const blueprint = raw(factoryYaml.blueprint);
	const start = edges(raw(blueprint.start).to);
	const blueprintWorker = str(blueprint.worker) ?? "";
	if (factoryParsed) {
		unsupported(F, blueprint, ["extends", "params", "staffing", "workers", "gateOverrides", "x-tinkerworks"], "blueprint: ");
		if (factoryYaml.blueprint === undefined) error(F, "a blueprint is required by TinkerWorks");
		else if (blueprint.extends === undefined) {
			if (foreman && blueprintWorker !== foreman)
				error(F, `blueprint.worker must be the foreman "${foreman}", not "${blueprintWorker}"`);
			scope(undefined, blueprintWorker, start, blueprint.stages);
		}
	}

	for (const { name, gates, to } of Object.values(stages))
		if (gates.length > 0 && to.length === 1 && to[0]!.when === undefined)
			warn(F, `stage "${name}" has a gate but only one way on: any answer except "stop" lets the work through. Add a conditional edge for changes`);

	// A task has one workspace, in one sandbox.
	const home = foreman === undefined ? undefined : workers[foreman];
	if (home && home.runner === undefined) error(`workers/${home.name}/worker.md`, "no runner: set it here or in factory.yaml workerDefaults");
	for (const { worker, name } of Object.values(stages)) {
		const other = workers[worker]?.runner;
		if (home?.runner !== undefined && other !== undefined && other !== home.runner)
			error(F, `stage "${name}": ${worker} uses runner "${other}" and the foreman "${home.runner}". TinkerWorks runs a whole task in one sandbox, so they must be the same`);
	}

	const visited = new Set<string>();
	const stack: string[] = [];
	(function findCycles(names: Iterable<string>) {
		for (const name of names) {
			if (stack.includes(name)) {
				error(F, `worker containment cycle: ${[...stack.slice(stack.indexOf(name)), name].join(" -> ")}`);
				continue;
			}
			if (visited.has(name)) continue;
			visited.add(name);
			stack.push(name);
			findCycles(contains.get(name) ?? []);
			stack.pop();
		}
	})(contains.keys());

	const stageExists = (name: string) => Object.hasOwn(stages, name);
	const insideParallel = (name: string): boolean => {
		const parent = stages[name]?.parent;
		return parent !== undefined && (stages[parent]!.parallel !== undefined || insideParallel(parent));
	};

	// ---- scorers

	const scorers: Record<string, Scorer> = {};
	const scorerDefaults = raw(factoryYaml.scorerDefaults);
	unsupported(F, scorerDefaults, ["runner", "secrets", "mcpServers"], "scorerDefaults.");
	const defaultScorerModel = str(scorerDefaults.model);
	if (defaultScorerModel !== undefined) checkModel(F, defaultScorerModel, "scorerDefaults.model");
	const scorerNames = new Set<string>();
	for (const [slug, contents] of directories("scorers")) {
		const path = `scorers/${slug}/scorer.md`;
		if (!contents.includes("scorer.md")) {
			error(path, `scorers/${slug}/ has no scorer.md`);
			continue;
		}
		const markdown = readMarkdown(path);
		if (!markdown) continue;
		const { data, body } = markdown;
		check(path, schemas.scorer, data);
		unsupported(path, data, ["extends", "runner", "secrets", "mcpServers", "x-tinkerworks"]);
		if (!body) error(path, "the rubric (Markdown body) is empty");
		const name = str(data.name) ?? slug;
		if (scorerNames.has(name)) error(path, `scorer name "${name}" is used twice`);
		scorerNames.add(name);
		const own = str(data.model);
		if (own !== undefined) checkModel(path, own, "model");
		const model = own ?? defaultScorerModel;
		if (model === undefined) error(path, "no model: set it here or in factory.yaml scorerDefaults");
		const targetWorkers = Array.isArray(data.workers) ? strings(data.workers) : undefined;
		const targetStages = Array.isArray(data.stages) ? strings(data.stages) : undefined;
		for (const w of targetWorkers ?? []) if (!workerDirs.has(w)) error(path, `worker "${w}" does not exist`);
		for (const s of targetStages ?? []) if (!stageExists(s)) error(path, `stage "${s}" does not exist in the blueprint`);
		const labels = list(data.labels)
			.filter(isRaw)
			.map((l) => {
				const description = str(l.description);
				return { value: String(l.value), score: num(l.score) ?? 0, ...(description && { description }) };
			});
		const passingScore = num(data.passingScore) ?? 0;
		if (new Set(labels.map((l) => l.value)).size !== labels.length) error(path, "label values must be unique");
		if (labels.length && !labels.some((l) => l.score >= passingScore)) error(path, "no label reaches passingScore");
		if (labels.length && !labels.some((l) => l.score < passingScore)) error(path, "no label is below passingScore");
		const description = str(data.description);
		scorers[slug] = {
			slug,
			name,
			...(description && { description }),
			...(targetWorkers && { workers: targetWorkers }),
			...(targetStages && { stages: targetStages }),
			wholeTask: data.scopeMode === "task",
			labels,
			passingScore,
			samplingRate: num(data.samplingRate) ?? 100,
			model: model ?? "",
			rubric: body,
		};
	}

	// ---- automations

	const automations: Record<string, Automation> = {};
	function cronProblem(cron: string): string | undefined {
		try {
			if (new Cron(cron, { timezone: "UTC", paused: true }).nextRun()) return undefined;
			return "it never fires";
		} catch (e) {
			return (e as Error).message;
		}
	}
	for (const [name, contents] of directories("automations")) {
		const path = `automations/${name}/automation.md`;
		if (!contents.includes("automation.md")) {
			error(path, `automations/${name}/ has no automation.md`);
			continue;
		}
		const markdown = readMarkdown(path);
		if (!markdown) continue;
		const { data, body } = markdown;
		check(path, schemas.automation, data);
		unsupported(path, data, ["extends", "model", "harness", "runner", "secrets", "mcpServers", "requiredRepos", "x-tinkerworks"]);
		const target = str(data.worker);
		if (target !== undefined && target !== foreman)
			error(path, `"worker: ${target}" is not supported by TinkerWorks: automations start at the foreman or at a "stage"`);
		const stage = str(data.stage);
		if (stage !== undefined && !stageExists(stage)) error(path, `stage "${stage}" does not exist in the blueprint`);
		else if (stage !== undefined && insideParallel(stage)) error(path, `stage "${stage}" is inside a parallel stage: start at the parallel stage itself`);
		if (!body) error(path, "the run prompt (Markdown body) is empty");
		let unnamed = 0;
		const triggers = list(data.triggers)
			.filter(isRaw)
			.map((t) => {
				const provider = String(t.provider);
				const event = String(t.event);
				const schedule = raw(t.schedule);
				const cron = str(schedule.cron);
				const filter = isRaw(t.filter) ? t.filter : undefined;
				if (provider === "schedule" && event === "cron_fired") {
					if (!str(schedule.name)) unnamed++;
					const problem = cron === undefined ? undefined : cronProblem(cron);
					if (problem) error(path, `invalid schedule "${cron}": ${problem}`);
					if (asksFor(filter)) error(path, "a schedule trigger cannot have a filter");
				} else if (!(provider === "webhook" && event === "received")) {
					error(path, `trigger ${provider}/${event} is not supported by TinkerWorks: use schedule/cron_fired or webhook/received`);
				}
				return { provider, event, ...(cron !== undefined && { cron }), ...(filter && { filter }) };
			});
		if (unnamed > 1) error(path, "at most one schedule may omit schedule.name");
		const displayName = str(data.displayName);
		automations[name] = {
			name,
			...(displayName && { displayName }),
			enabled: data.enabled !== false,
			...(stage !== undefined && { stage }),
			triggers,
			prompt: body,
		};
	}

	// ---- validators

	const validators: Record<string, Validator> = {};
	for (const [slug, contents] of directories("x-tinkerworks/validators")) {
		const base = `x-tinkerworks/validators/${slug}`;
		const yamlPath = `${base}/validator.yaml`;
		if (!contents.includes("validator.yaml")) {
			error(yamlPath, `${base}/ has no validator.yaml`);
			continue;
		}
		const fixtures: Validator["fixtures"] = { good: {}, bad: {} };
		for (const file of contents) {
			const match = /^fixtures\/(good|bad)\/(.+)$/.exec(file);
			if (match) {
				used.add(`${base}/${file}`);
				// Verbatim: a check may be about line endings or a byte-order mark.
				fixtures[match[1] as "good" | "bad"][match[2]!] = tree.files.get(`${base}/${file}`)!.toString("utf8");
			}
		}
		const script = contents.includes("check.sh") ? readText(`${base}/check.sh`) : "";
		if (!script.trim()) error(`${base}/check.sh`, "check.sh is missing or empty");
		const data = parseYaml(yamlPath, readText(yamlPath));
		if (!data) continue;
		check(yamlPath, schemas.validator, data);
		const targets = strings(data.stages);
		for (const s of targets) {
			if (!stageExists(s)) error(yamlPath, `stage "${s}" does not exist in the blueprint`);
			else if (stages[s]!.start && !stages[s]!.parallel) error(yamlPath, `stage "${s}" is a nested scope: validators run after leaf stages and parallel stages`);
		}
		const mode = (str(data.mode) ?? "shadow") as Validator["mode"];
		const missing = (["good", "bad"] as const).filter((kind) => Object.keys(fixtures[kind]).length === 0);
		if (missing.length && mode !== "off") {
			const message = `no fixtures/${missing.join(" or fixtures/")}: nothing proves the check works`;
			if (mode === "blocking") error(yamlPath, `a blocking validator needs good and bad fixtures; ${message}`);
			else warn(yamlPath, message);
		}
		validators[slug] = {
			slug,
			description: str(data.description) ?? "",
			stages: targets,
			mode,
			origin: (str(data.origin) ?? "human") as Validator["origin"],
			timeoutSeconds: num(data.timeoutSeconds) ?? 120,
			script,
			fixtures,
		};
	}

	// ---- settings

	const improveModel = str(extension.improveModel);
	if (improveModel !== undefined) checkModel(F, improveModel, "x-tinkerworks.improveModel");
	const settings: FactorySettings = {
		providers,
		maxActiveTasks: num(extension.maxActiveTasks) ?? 2,
		maxFixAttempts: num(extension.maxFixAttempts) ?? 3,
		maxStageVisits: num(extension.maxStageVisits) ?? 30,
		improveModel: improveModel ?? (foreman && workers[foreman]?.model) ?? "",
	};

	// ---- everything nothing above read

	const reported = new Set<string>();
	for (const path of files) {
		const top = path.split("/")[0]!;
		if (Object.hasOwn(UNSUPPORTED_ENTRIES, top)) {
			if (!reported.has(top)) error(top, `${UNSUPPORTED_ENTRIES[top]} not supported by TinkerWorks`);
			reported.add(top);
		} else if (!KNOWN_ENTRIES.includes(top)) {
			if (!reported.has(top)) warn(top, "not part of a factory; ignored");
			reported.add(top);
		} else if (!used.has(path) && !issues.some((i) => i.path === path)) {
			warn(path, "this file is not used by the factory");
		}
	}

	if (issues.some((i) => i.severity === "error")) return { issues, files };
	const description = str(factoryYaml.description);
	const factory: Factory = {
		root: absolute,
		revision: hash.digest("hex"),
		name: str(factoryYaml.name)!,
		...(description && { description }),
		repositories,
		blueprint: { worker: blueprintWorker, start, stages },
		workers,
		runners,
		scorers,
		automations,
		validators,
		settings,
	};
	return { factory, issues, files };
}
