/** x-tinkerworks/validators/<slug>/: deterministic checks and the fixtures that prove them. */
import type { StageSpec, Validator } from "../../contracts.ts";
import { num, str, strings } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";

export function readValidators(source: Source, stages: Record<string, StageSpec>): Record<string, Validator> {
	const { error, warn } = source;
	const validators: Record<string, Validator> = {};
	for (const [slug, contents] of source.directories("x-tinkerworks/validators")) {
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
				// Verbatim: a check may be about line endings or a byte-order mark.
				fixtures[match[1] as "good" | "bad"][match[2]!] = source.bytes(`${base}/${file}`).toString("utf8");
			}
		}
		const script = contents.includes("check.sh") ? source.text(`${base}/check.sh`) : "";
		if (!script.trim()) error(`${base}/check.sh`, "check.sh is missing or empty");
		const data = source.yaml(yamlPath);
		if (!data) continue;
		source.check(yamlPath, schemas.validator, data);
		const targets = strings(data.stages);
		for (const s of targets) {
			if (!Object.hasOwn(stages, s)) error(yamlPath, `stage "${s}" does not exist in the blueprint`);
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
	return validators;
}
