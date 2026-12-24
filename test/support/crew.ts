import type { FakeReply, FakeRequest } from "./fake-model.ts";

export const draft = (script: string) =>
	JSON.stringify({
		slug: "no-debug-print",
		title: "No debug output",
		description: "Finds DEBUG lines.",
		rationale: "They came back from review.",
		stages: ["code"],
		script,
		good: { "src/a.txt": "fine\n" },
		bad: { "src/a.txt": "DEBUG here\n" },
	});
export const GOOD_SCRIPT = "#!/bin/sh\nif grep -rn DEBUG . --include='*.txt'; then echo 'Remove the DEBUG lines'; exit 1; fi\n";

/** A crew that builds in two parts at once, whose builder leaves DEBUG lines, which the review always sends back once. */
export function crew() {
	const drafts: string[] = [];
	const reply = ({ last, toolResults }: FakeRequest): FakeReply => {
		if (last.includes("# Rubric")) return '{"why":"ok","label":"none"}';
		if (last.startsWith("# Problem") || last.startsWith("The check did not")) return drafts.shift() ?? '{"impossible":"nothing left"}';
		if (last.startsWith("Decide whether")) return '{"needed": false, "why": "Safe"}';
		if (last.startsWith("Decide where")) {
			const finished = /stage "(\w+)" just finished/.exec(last)?.[1];
			if (finished === "plan") return '{"to":"build","why":"planned"}';
			if (finished === "review") return last.includes("changes needed: DEBUG") ? '{"to":"build","why":"DEBUG lines are left"}' : '{"to":"handoff","why":"approved"}';
			return '{"to":"end","why":"accepted"}';
		}
		if (last.includes("# Stage: Build")) return '{"parts":[{"title":"Output","prompt":"Write out.txt"},{"title":"Notes","prompt":"Write notes.txt"}]}';
		if (last.includes("# Stage: Code")) {
			if (toolResults.length > 0) return "Built.";
			if (last.includes("Do only this part: Notes")) return { tool: "write", args: { path: "notes.txt", content: "clean\n" } };
			const text = last.includes("DEBUG lines are left") ? "clean\n" : "DEBUG x\n";
			return { tool: "write", args: { path: "out.txt", content: text } };
		}
		if (last.includes("# Stage: Review")) return last.includes("DEBUG lines are left") ? "approved" : toolResults.length > 0 ? (toolResults.at(-1)!.includes("DEBUG") ? "changes needed: DEBUG" : "approved") : { tool: "read", args: { path: "out.txt" } };
		return "Plan and summary.";
	};
	return { reply, drafts };
}
