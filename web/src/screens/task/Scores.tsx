import type { Score } from "../../../../src/contracts.ts";
import { LongText, Status } from "../../ui.tsx";

export function Scores({ scores }: { scores: Score[] }) {
	return (
		<ul className="plain">
			{scores.map((score) => (
				<li key={score.id} className="score">
					<p className="meta">
						<Status value={score.passed ? "pass" : "fail"} />
						<strong>{score.scorer}</strong>
						<span>
							{score.label} ({score.score})
						</span>
					</p>
					<LongText text={score.rationale} label="Rationale" />
				</li>
			))}
		</ul>
	);
}
