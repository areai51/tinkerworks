/** workers/<name>/worker.md and the skills each one gets. */
import type { Worker } from "../../contracts.ts";
import { asksFor, defined, raw, str, strings } from "../raw.ts";
import type { Raw } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";
import { checkModel } from "./manifest.ts";
import type { Manifest } from "./manifest.ts";

const F = "factory.yaml";

/** The execution settings one level (defaults, worker) declares. `reasoningLevel: null` clears an inherited one. */
interface Exec {
	model?: string;
	reasoningLevel?: string | null;
	runner?: string;
	secrets?: string[];
}

function skillsUnder(source: Source, prefix: string): Record<string, string> {
	const skills: Record<string, string> = {};
	for (const path of source.files) {
		if (!path.startsWith(prefix)) continue;
		const name = /^([^/]+)\/SKILL\.md$/.exec(path.slice(prefix.length))?.[1];
		if (name) skills[name] = source.text(path);
	}
	return skills;
}

/** `names` also has the workers whose file failed to load: others may still refer to them. */
export function readWorkers(source: Source, manifest: Manifest, runnerNames: Set<string>) {
	const { error, warn } = source;
	const sharedSkills = skillsUnder(source, "skills/");

	function execution(path: string, data: Raw, where = ""): Exec {
		source.unsupported(path, data, ["mcpServers", "hooks", "networkPolicy"], where);
		const harness = raw(data.harness);
		const type = str(harness.type);
		if (type !== undefined && type !== "pi-durable")
			error(path, `${where}harness.type "${type}" is not supported by TinkerWorks: only "pi-durable"`);
		if (asksFor(harness.auth)) error(path, `${where}"harness.auth" is not supported by TinkerWorks`);
		const exec: Exec = {};
		const model = str(data.model) ?? str(harness.model);
		if (model !== undefined) {
			exec.model = model;
			checkModel(source, manifest.providers, path, model, `${where}model`);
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

	const workerDefaults = execution(F, raw(manifest.data.workerDefaults ?? manifest.data.agentDefaults), "workerDefaults.");

	const workers: Record<string, Worker> = {};
	const workerDirs = source.directories("workers");
	const foremen: string[] = [];
	for (const [name, contents] of workerDirs) {
		const path = `workers/${name}/worker.md`;
		if (!contents.includes("worker.md")) {
			error(path, `workers/${name}/ has no worker.md`);
			workerDirs.delete(name);
			continue;
		}
		const markdown = source.markdown(path);
		if (!markdown) continue;
		const { data, body } = markdown;
		source.check(path, schemas.worker, data);
		source.unsupported(path, data, ["extends", "params", "requiredRepos", "x-tinkerworks"]);
		if (data.spawnableBy !== undefined) error(path, "spawnableBy must not be declared: the blueprint decides who runs whom");
		if (!body) warn(path, "the worker has no prompt");
		if (data.workerRole === "foreman") foremen.push(name);
		const own = execution(path, data);
		const model = own.model ?? workerDefaults.model;
		if (model === undefined && manifest.parsed) error(path, "no model: set it here or in factory.yaml workerDefaults");
		const reasoningLevel = own.reasoningLevel !== undefined ? own.reasoningLevel : workerDefaults.reasoningLevel;
		workers[name] = defined({
			name,
			description: str(data.description) || undefined,
			role: str(data.workerRole) ?? "custom",
			model: model ?? "",
			reasoningLevel: reasoningLevel || undefined,
			runner: own.runner ?? workerDefaults.runner,
			secrets: own.secrets ?? workerDefaults.secrets ?? [],
			prompt: body,
			skills: { ...sharedSkills, ...skillsUnder(source, `workers/${name}/skills/`) },
		});
	}
	const foreman = foremen[0];
	if (!foreman) error(F, "no worker is the foreman: exactly one needs workerRole: foreman");
	for (const extra of foremen.slice(1))
		error(`workers/${extra}/worker.md`, `only one worker may be the foreman ("${foreman}" already is)`);

	return { workers, names: new Set(workerDirs.keys()), foreman };
}
