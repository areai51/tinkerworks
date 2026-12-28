import type { Finding, Proposal } from "../../../../src/contracts.ts";
import { useAction } from "../../action.ts";
import { ago, plural } from "../../format.ts";
import { can } from "../../me.ts";
import { href } from "../../router.ts";
import { ActionButton, Disclosure, ErrorNote, Facts, Tag } from "../../ui.tsx";

export function FindingCard({ finding: f, proposal }: { finding: Finding; proposal: Proposal | undefined }) {
	const action = useAction();
	const level = f.severity >= 0.66 ? "High" : f.severity >= 0.33 ? "Medium" : "Low";
	const act = (name: "propose" | "dismiss") =>
		void action.post(name, `/api/findings/${encodeURIComponent(f.id)}/${name}`);
	return (
		<article className={`card ${level === "High" ? "edge-bad" : level === "Medium" ? "edge-warn" : ""}`}>
			<p className="meta">
				<Tag tone={level === "High" ? "bad" : level === "Medium" ? "warn" : "quiet"} icon={level === "Low" ? "info" : "waiting"} text={`${level} severity`} />
				<span>{f.subject}</span>
				<span>seen {ago(f.lastSeen)}</span>
			</p>
			<h3>{f.title}</h3>
			<p>{f.detail}</p>
			<Facts facts={Object.entries(f.evidence)} />
			{f.taskIds.length > 0 && (
				<Disclosure summary={<span>{plural(f.taskIds.length, "task")} behind this</span>}>
					<ul className="list">
						{f.taskIds.map((id) => (
							<li key={id}>
								<a className="row file" href={href.task(id)}>
									Task {id}
								</a>
							</li>
						))}
					</ul>
				</Disclosure>
			)}
			<div className="actions">
				{f.kind === "human-bottleneck" ? (
					<>
						<p className="hint grow-line">A check cannot fix waiting. Answer the open gates, or change when this stage asks.</p>
						<a className="button" href="#/">
							Open gates →
						</a>
						<a className="button" href="#/factory/blueprint">
							See the gate →
						</a>
					</>
				) : f.kind === "noisy-check" ? (
					<>
						<p className="hint grow-line">The check {f.subject} already exists. Change its mode or edit it.</p>
						<a className="button" href="#/factory/validators">
							Open the check →
						</a>
					</>
				) : proposal ? (
					<p className="hint">A check for this is in Proposed checks: {proposal.slug}.</p>
				) : can("collaborator") ? (
					<ActionButton action={action} name="propose" busy="Asking…" className="button primary" onClick={() => act("propose")}>
						Draft a check →
					</ActionButton>
				) : null}
				{can("collaborator") && (
					<ActionButton action={action} name="dismiss" busy="Dismissing…" className="button" onClick={() => act("dismiss")}>
						Dismiss
					</ActionButton>
				)}
			</div>
			<ErrorNote error={action.error} />
		</article>
	);
}
