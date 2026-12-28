import { useState } from "react";
import type { Proposal, ValidatorStats } from "../../../../src/contracts.ts";
import { useAction } from "../../action.ts";
import { ago, plural } from "../../format.ts";
import { can } from "../../me.ts";
import { ActionButton, Code, Disclosure, ErrorNote, Facts, LongText, Status } from "../../ui.tsx";

export function ProposalCard({ proposal: p, stats }: { proposal: Proposal; stats: ValidatorStats | undefined }) {
	const action = useAction();
	const [confirming, setConfirming] = useState(false);
	const act = (name: "promote" | "reject") =>
		void action.post(name, `/api/proposals/${encodeURIComponent(p.id)}/${name}`);
	const script = p.files["check.sh"];
	const others = Object.entries(p.files).filter(([path]) => path !== "check.sh");
	return (
		<article className="card">
			<p className="meta">
				<Status value={p.status} />
				<span>drafted {ago(p.createdAt)}</span>
			</p>
			<h3>{p.title}</h3>
			<p className="meta">
				<code>{p.slug}</code>
			</p>
			<LongText text={p.rationale} label="Rationale" />
			{p.status === "drafting" && <p role="status">A model is writing this check.</p>}
			{p.status === "unproven" && (
				<p className="notice bad">It did not behave on its own examples, so it cannot be used.</p>
			)}
			{p.error && <p className="notice bad">{p.error}</p>}
			{script && (
				<Disclosure summary={<span>check.sh</span>}>
					<Code label={`check.sh for ${p.slug}`} text={script} />
				</Disclosure>
			)}
			{others.length > 0 && (
				<Disclosure summary={<span>{plural(others.length, "other file")}</span>}>
					{others.map(([path, content]) => (
						<div key={path}>
							<p className="meta">
								<code>{path}</code>
							</p>
							<Code label={path} text={content} />
						</div>
					))}
				</Disclosure>
			)}
			{p.proof && (
				<>
					<p className="meta">
						<Status value={p.proof.goodPassed ? "pass" : "fail"} label={p.proof.goodPassed ? "Good examples passed" : "Good examples failed"} />
						<Status value={p.proof.badFailed ? "pass" : "fail"} label={p.proof.badFailed ? "Bad examples caught" : "Bad examples missed"} />
					</p>
					<Disclosure summary={<span>Proof log</span>}>
						<Code label={`Proof log for ${p.slug}`} text={p.proof.log || "No output."} />
					</Disclosure>
				</>
			)}
			{(p.status === "shadow" || p.status === "blocking") &&
				(stats && stats.runs > 0 ? (
					<Facts
						label={p.status === "shadow" ? "Shadow results" : "Results"}
						facts={[
							["Runs", stats.runs],
							["Failures", stats.fails],
							["False alarms", stats.falseAlarms],
						]}
					/>
				) : (
					<p className="hint">It has not run on any task yet.</p>
				))}
			{p.status === "shadow" && (
				<p className="hint">Promoting means a failure sends the work back instead of only being recorded.</p>
			)}
			{p.status !== "rejected" && can("collaborator") && (
				<div className="actions">
					{p.status === "shadow" && (
						<ActionButton action={action} name="promote" busy="Promoting…" className="button primary" onClick={() => act("promote")}>
							Promote to blocking →
						</ActionButton>
					)}
					<ActionButton
						action={action}
						name="reject"
						busy="Rejecting…"
						className="button danger"
						onClick={() => (confirming ? act("reject") : setConfirming(true))}
						onBlur={() => setConfirming(false)}
					>
						{confirming ? "Tap again to remove it" : "Reject"}
					</ActionButton>
				</div>
			)}
			<ErrorNote error={action.error} />
		</article>
	);
}
