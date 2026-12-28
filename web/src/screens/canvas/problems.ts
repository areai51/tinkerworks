import type { BlueprintDraft, FactoryIssue } from "../../../../src/contracts.ts";
import { stageOf } from "./draft.ts";

export type Problem = {
	severity: "error" | "warning";
	message: string;
	stage?: string;
	/** Shape-complete gaps on a newly added stage: "Not finished", not an alarm. */
	unfinished?: boolean;
};

type Parsed = { stage?: string; prefix: string; detail: string };

function parse(issue: FactoryIssue): Parsed {
	const at = issue.message.indexOf(": ");
	const prefix = at === -1 ? issue.message : issue.message.slice(0, at);
	const detail = at === -1 ? "" : issue.message.slice(at + 2);
	let stage = issue.stage;
	if (!stage) stage = /(?:stage name|stage|scope)\s+"([^"]+)"/.exec(prefix)?.[1];
	if (!stage) stage = /^"([^"]+)" is a reserved or invalid stage name/.exec(issue.message)?.[1];
	if (!stage) {
		const matches = [...prefix.matchAll(/\/stages\/([^/:]+)/g)];
		stage = matches.at(-1)?.[1];
	}
	return { ...(stage ? { stage } : {}), prefix, detail };
}

function labelOf(draft: BlueprintDraft, name: string): string {
	if (name === "end") return "End";
	const stage = stageOf(draft, name);
	return stage?.displayName || stage?.name || name;
}

type Kind = "no-condition" | "missing-prompt" | "missing-scope" | "no-route" | "no-children" | "no-end" | "unreachable";

function classify(issue: FactoryIssue, parsed: Parsed): Kind | undefined {
	const { prefix, detail } = parsed;
	if (/\/to\/\d+$/.test(prefix) && /must have required property 'when'/.test(detail)) return "no-condition";
	if (/must have required property 'prompt'/.test(detail)) return "missing-prompt";
	if (/must have required property '(?:start|stages)'/.test(detail)) return "missing-scope";
	if ((prefix.endsWith("/to") || prefix.endsWith("/start/to")) && /^must (?:be string|NOT have fewer than 1 items)/.test(detail))
		return "no-route";
	if (prefix.endsWith("/stages") && /^must NOT have fewer than 1 properties/.test(detail)) return "no-children";
	if (/^scope "[^"]+": "end" cannot be reached from start/.test(issue.message)) return "no-end";
	if (/^blueprint: "end" cannot be reached from start/.test(issue.message)) return "no-end";
	if (/(?:is not connected|not connected to anything)/i.test(issue.message)) return "no-route";
	if (/(?:nothing leads to|not reachable from start)/i.test(issue.message)) return "unreachable";
	return undefined;
}

export function humanProblems(issues: FactoryIssue[], draft: BlueprintDraft): Problem[] {
	type Group = { severity: "error" | "warning"; stage?: string; kinds: Set<Kind> };
	const groups = new Map<string, Group>();
	const order: (string | Problem)[] = [];
	for (const issue of issues) {
		const parsed = parse(issue);
		// Routes are "a name or a list", so a list with a mistake inside also fails as "not a name". Only the mistake counts.
		if (parsed.detail === "must be string" && parsed.prefix.endsWith("/to") && issues.some((other) => other.message.startsWith(`${parsed.prefix}/`))) continue;
		const kind = classify(issue, parsed);
		if (!kind) {
			const problem: Problem = { severity: issue.severity, message: issue.message };
			if (parsed.stage) problem.stage = parsed.stage;
			order.push(problem);
			continue;
		}
		// A new stage fails both halves of "prompt or start+stages": one sentence, not two schemas.
		const groupKind = kind === "missing-prompt" || kind === "missing-scope" ? "shape" : kind;
		const key = `${parsed.stage ?? ""}|${groupKind}`;
		if (!groups.has(key)) {
			const group: Group = { severity: issue.severity, kinds: new Set() };
			if (parsed.stage) group.stage = parsed.stage;
			groups.set(key, group);
			order.push(key);
		}
		const group = groups.get(key)!;
		group.kinds.add(kind);
		if (issue.severity === "error") group.severity = "error";
	}
	const problems: Problem[] = [];
	for (const item of order) {
		if (typeof item !== "string") {
			problems.push(item);
			continue;
		}
		const group = groups.get(item)!;
		const name = group.stage ? labelOf(draft, group.stage) : "";
		const stage = group.stage ? stageOf(draft, group.stage) : undefined;
		if (group.kinds.has("missing-prompt") || group.kinds.has("missing-scope")) {
			const leaf = stage !== undefined && stage.start === undefined;
			const missingPrompt = group.kinds.has("missing-prompt");
			const missingScope = group.kinds.has("missing-scope");
			const message = leaf || (missingPrompt && !missingScope)
				? `“${name}” has no prompt yet.`
				: `“${name}” is not finished yet.`;
			problems.push({
				severity: group.severity,
				message,
				...(group.stage ? { stage: group.stage } : {}),
				unfinished: true,
			});
			continue;
		}
		if (group.kinds.has("no-condition")) {
			problems.push({
				severity: group.severity,
				message: `“${name}” has several routes, and one has no condition yet.`,
				...(group.stage ? { stage: group.stage } : {}),
				unfinished: true,
			});
			continue;
		}
		if (group.kinds.has("no-route")) {
			problems.push({
				severity: group.severity,
				message: `“${name}” is not connected to anything yet.`,
				...(group.stage ? { stage: group.stage } : {}),
				unfinished: true,
			});
			continue;
		}
		if (group.kinds.has("no-children")) {
			problems.push({
				severity: group.severity,
				message: `“${name}” has no stages inside yet.`,
				...(group.stage ? { stage: group.stage } : {}),
				unfinished: true,
			});
			continue;
		}
		if (group.kinds.has("no-end")) {
			problems.push({
				severity: group.severity,
				message: group.stage ? `Nothing leads to the End of “${name}”.` : "Nothing leads to the End.",
				...(group.stage ? { stage: group.stage } : {}),
				unfinished: true,
			});
			continue;
		}
		problems.push({
			severity: group.severity,
			message: `Nothing leads to “${name}”.`,
			...(group.stage ? { stage: group.stage } : {}),
			unfinished: true,
		});
	}
	return problems;
}
