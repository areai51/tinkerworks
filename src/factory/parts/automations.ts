/** automations/<name>/automation.md: what starts a task on its own. */
import { Cron } from "croner";
import type { Automation, StageSpec } from "../../contracts.ts";
import { asksFor, defined, isRaw, list, raw, str } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";

function cronProblem(cron: string): string | undefined {
	try {
		if (new Cron(cron, { timezone: "UTC", paused: true }).nextRun()) return undefined;
		return "it never fires";
	} catch (e) {
		return (e as Error).message;
	}
}

function insideParallel(stages: Record<string, StageSpec>, name: string): boolean {
	const parent = stages[name]?.parent;
	return parent !== undefined && (stages[parent]!.parallel !== undefined || insideParallel(stages, parent));
}

export function readAutomations(source: Source, stages: Record<string, StageSpec>, foreman: string | undefined): Record<string, Automation> {
	const { error } = source;
	const automations: Record<string, Automation> = {};
	for (const [name, contents] of source.directories("automations")) {
		const path = `automations/${name}/automation.md`;
		if (!contents.includes("automation.md")) {
			error(path, `automations/${name}/ has no automation.md`);
			continue;
		}
		const markdown = source.markdown(path);
		if (!markdown) continue;
		const { data, body } = markdown;
		source.check(path, schemas.automation, data);
		source.unsupported(path, data, ["extends", "model", "harness", "runner", "secrets", "mcpServers", "requiredRepos", "x-tinkerworks"]);
		const target = str(data.worker);
		if (target !== undefined && target !== foreman)
			error(path, `"worker: ${target}" is not supported by TinkerWorks: automations start at the foreman or at a "stage"`);
		const stage = str(data.stage);
		if (stage !== undefined && !Object.hasOwn(stages, stage)) error(path, `stage "${stage}" does not exist in the blueprint`);
		else if (stage !== undefined && insideParallel(stages, stage)) error(path, `stage "${stage}" is inside a parallel stage: start at the parallel stage itself`);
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
				return defined({ provider, event, cron, filter });
			});
		if (unnamed > 1) error(path, "at most one schedule may omit schedule.name");
		automations[name] = defined({
			name,
			displayName: str(data.displayName) || undefined,
			enabled: data.enabled !== false,
			stage,
			triggers,
			prompt: body,
		});
	}
	return automations;
}
