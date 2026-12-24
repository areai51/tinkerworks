import type { FactoryIssue } from "../../../../src/contracts.ts";
import { href } from "../../router.ts";
import { Status } from "../../ui.tsx";

export function IssueList({ issues }: { issues: FactoryIssue[] }) {
	return (
		<ul className="plain">
			{issues.map((issue, i) => (
				<li key={i} className="card">
					<p className="meta">
						<Status value={issue.severity === "error" ? "error" : "warning"} label={issue.severity === "error" ? "Error" : "Warning"} />
						{issue.path && <a className="tap" href={href.file(issue.path)}>{issue.path}</a>}
					</p>
					<p>{issue.message}</p>
				</li>
			))}
		</ul>
	);
}
