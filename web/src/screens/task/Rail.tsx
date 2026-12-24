import type { StageRun, TaskDetail } from "../../../../src/contracts.ts";
import { Icon, type IconName, statusOf, type Tone } from "../../ui.tsx";

export function Rail({ stages, runs }: { stages: TaskDetail["stages"]; runs: StageRun[] }) {
	return (
		<ol className="rail" aria-label="Progress through stages">
			{stages.map((stage) => {
				const own = runs.filter((r) => r.stage === stage.name);
				// With parts side by side, one that is still going says more than the last in the list.
				const last = own.filter((r) => r.finishedAt === undefined).at(-1) ?? own.at(-1);
				const state = last?.status ?? "none";
				const [icon, tone, word]: [IconName, Tone, string] = state === "none" ? ["off", "quiet", "Not reached"] : statusOf(state);
				return (
					<li key={stage.name} className={tone} aria-current={state === "working" || state === "checking" || state === "branching" || state === "waiting" ? "step" : undefined}>
						<Icon name={icon} />
						<span className="rail-name">{stage.displayName ?? stage.name}</span>
						<span className="rail-state">{word}</span>
					</li>
				);
			})}
		</ol>
	);
}
