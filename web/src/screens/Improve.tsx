import { useState } from "react";
import type { Finding, ImproveView, Proposal, StageStats, ValidatorStats } from "../../../src/contracts.ts";
import { api } from "../api.ts";
import { ago, duration, money, percent, plural } from "../format.ts";
import { refreshAll, useResource } from "../live.ts";
import { href, useRoute, useScrollRestore } from "../router.ts";
import { Disclosure, Empty, ErrorNote, Loaded, LongText, Status, Tag, useAction } from "../ui.tsx";

/** The kinds the server will draft a check for; it refuses the others. */
const DRAFTABLE: Finding["kind"][] = ["rework", "low-quality", "review-miss", "slow-stage"];

/** Below this many finished tasks the numbers are anecdotes. */
const ENOUGH_TASKS = 5;

export function Improve() {
	const resource = useResource<ImproveView>("/api/improve", ["improve", "task"]);
	const analyze = useAction();
	useScrollRestore(useRoute().hash, resource.data !== undefined);
	return (
		<>
			<div className="page-head">
				<h1>Improve</h1>
				<button
					type="button"
					className="button primary"
					disabled={analyze.busy !== undefined}
					onClick={() =>
						void analyze.run("analyze", async () => {
							resource.set(await api<ImproveView>("/api/improve/analyze", "POST"));
							refreshAll();
						})
					}
				>
					{analyze.busy ? "Analyzing…" : "Analyze now →"}
				</button>
			</div>
			{analyze.error !== undefined && <ErrorNote error={analyze.error} />}
			<Loaded resource={resource}>{(data) => <Body data={data} />}</Loaded>
		</>
	);
}

function Body({ data }: { data: ImproveView }) {
	const open = data.findings.filter((f) => f.status === "open").sort((a, b) => b.severity - a.severity);
	const closed = data.findings.filter((f) => f.status !== "open");
	const stats = new Map(data.validators.map((v) => [v.slug, v]));
	const proposals = [...data.proposals].sort((a, b) => b.createdAt - a.createdAt);
	return (
		<>
			{data.finishedTasks < ENOUGH_TASKS && (
				<p className="notice warn">
					Only {plural(data.finishedTasks, "task has", "tasks have")} finished. That is too few for these numbers to mean
					much yet.
				</p>
			)}
			<div className="improve-grid">
				<section aria-labelledby="findings">
					<h2 id="findings">
						Findings <span className="count">{open.length}</span>
					</h2>
					{open.length === 0 && <Empty>No open findings. Analyze now looks again.</Empty>}
					{open.map((finding) => (
						<FindingCard
							key={finding.id}
							finding={finding}
							proposal={data.proposals.find((p) => p.findingId === finding.id && p.status !== "rejected")}
						/>
					))}
					{closed.length > 0 && (
						<Disclosure summary={<span>{closed.length} dismissed or resolved</span>}>
							<ul className="plain">
								{closed.map((f) => (
									<li key={f.id}>
										<p className="meta">
											<Status value={f.status === "resolved" ? "done" : "cancelled"} label={f.status === "resolved" ? "Resolved" : "Dismissed"} />
											<span>{f.title}</span>
										</p>
									</li>
								))}
							</ul>
						</Disclosure>
					)}
				</section>
				<section aria-labelledby="proposals">
					<h2 id="proposals">
						Proposed checks <span className="count">{proposals.length}</span>
					</h2>
					{proposals.length === 0 && <Empty>No proposals. Draft a check from a finding.</Empty>}
					{proposals.map((p) => (
						<ProposalCard key={p.id} proposal={p} stats={stats.get(p.slug)} />
					))}
				</section>
			</div>
			<section aria-labelledby="stages">
				<h2 id="stages">Where the time goes</h2>
				{data.stages.length === 0 ? <Empty>No stage has run yet.</Empty> : <Stages stages={data.stages} />}
			</section>
		</>
	);
}

function FindingCard({ finding: f, proposal }: { finding: Finding; proposal: Proposal | undefined }) {
	const action = useAction();
	const level = f.severity >= 0.66 ? "High" : f.severity >= 0.33 ? "Medium" : "Low";
	const act = (name: "propose" | "dismiss") =>
		void action.run(name, async () => {
			await api(`/api/findings/${encodeURIComponent(f.id)}/${name}`, "POST");
			refreshAll();
		});
	return (
		<article className={`card ${level === "High" ? "edge-bad" : level === "Medium" ? "edge-warn" : ""}`}>
			<p className="meta">
				<Tag tone={level === "High" ? "bad" : level === "Medium" ? "warn" : "quiet"} icon={level === "Low" ? "info" : "waiting"} text={`${level} severity`} />
				<span>{f.subject}</span>
				<span>seen {ago(f.lastSeen)}</span>
			</p>
			<h3>{f.title}</h3>
			<p>{f.detail}</p>
			<dl className="facts">
				{Object.entries(f.evidence).map(([term, value]) => (
					<div key={term}>
						<dt>{term}</dt>
						<dd>{value}</dd>
					</div>
				))}
			</dl>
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
				) : !DRAFTABLE.includes(f.kind) ? null : proposal ? (
					<p className="hint">A check for this is in Proposed checks: {proposal.slug}.</p>
				) : (
					<button type="button" className="button primary" disabled={action.busy !== undefined} onClick={() => act("propose")}>
						{action.busy === "propose" ? "Asking…" : "Draft a check →"}
					</button>
				)}
				<button type="button" className="button" disabled={action.busy !== undefined} onClick={() => act("dismiss")}>
					{action.busy === "dismiss" ? "Dismissing…" : "Dismiss"}
				</button>
			</div>
			{action.error !== undefined && <ErrorNote error={action.error} />}
		</article>
	);
}

function ProposalCard({ proposal: p, stats }: { proposal: Proposal; stats: ValidatorStats | undefined }) {
	const action = useAction();
	const [confirming, setConfirming] = useState(false);
	const act = (name: "promote" | "reject") =>
		void action.run(name, async () => {
			await api(`/api/proposals/${encodeURIComponent(p.id)}/${name}`, "POST");
			refreshAll();
		});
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
					<div className="code" tabIndex={0} role="group" aria-label={`check.sh for ${p.slug}`}>
						{script}
					</div>
				</Disclosure>
			)}
			{others.length > 0 && (
				<Disclosure summary={<span>{plural(others.length, "other file")}</span>}>
					{others.map(([path, content]) => (
						<div key={path}>
							<p className="meta">
								<code>{path}</code>
							</p>
							<div className="code" tabIndex={0} role="group" aria-label={path}>
								{content}
							</div>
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
						<div className="code" tabIndex={0} role="group" aria-label={`Proof log for ${p.slug}`}>
							{p.proof.log || "No output."}
						</div>
					</Disclosure>
				</>
			)}
			{(p.status === "shadow" || p.status === "blocking") &&
				(stats && stats.runs > 0 ? (
					<dl className="facts" aria-label={p.status === "shadow" ? "Shadow results" : "Results"}>
						<div>
							<dt>Runs</dt>
							<dd>{stats.runs}</dd>
						</div>
						<div>
							<dt>Failures</dt>
							<dd>{stats.fails}</dd>
						</div>
						<div>
							<dt>False alarms</dt>
							<dd>{stats.falseAlarms}</dd>
						</div>
					</dl>
				) : (
					<p className="hint">It has not run on any task yet.</p>
				))}
			{p.status === "shadow" && (
				<p className="hint">Promoting means a failure sends the work back instead of only being recorded.</p>
			)}
			{p.status !== "rejected" && (
				<div className="actions">
					{p.status === "shadow" && (
						<button type="button" className="button primary" disabled={action.busy !== undefined} onClick={() => act("promote")}>
							{action.busy === "promote" ? "Promoting…" : "Promote to blocking →"}
						</button>
					)}
					<button
						type="button"
						className="button danger"
						disabled={action.busy !== undefined}
						onClick={() => (confirming ? act("reject") : setConfirming(true))}
						onBlur={() => setConfirming(false)}
					>
						{action.busy === "reject" ? "Rejecting…" : confirming ? "Tap again to remove it" : "Reject"}
					</button>
				</div>
			)}
			{action.error !== undefined && <ErrorNote error={action.error} />}
		</article>
	);
}

function Stages({ stages }: { stages: StageStats[] }) {
	const max = Math.max(1, ...stages.flatMap((s) => [s.medianWorkMs, s.medianWaitMs]));
	const bar = (kind: "work" | "wait", label: string, ms: number) => (
		<div className="bar-row">
			<span>{label}</span>
			<span className="bar-track" aria-hidden="true">
				<span className={`bar ${kind}`} style={{ width: `${(ms / max) * 100}%` }} />
			</span>
			<span className="bar-value">{duration(ms)}</span>
		</div>
	);
	return (
		<>
			<p className="hint">Median per run. Work is solid, waiting on you is striped.</p>
			<ul className="plain stats">
				{stages.map((s) => (
					<li key={s.stage} className="card">
						<h3>{s.stage}</h3>
						{s.runs === 0 ? (
							<p className="hint">No runs yet.</p>
						) : (
							<>
								{bar("work", "Work", s.medianWorkMs)}
								{bar("wait", "Wait", s.medianWaitMs)}
								<p className="meta">
									<span>{plural(s.runs, "run")}</span>
									<span>slowest tenth {duration(s.p90WorkMs)}+</span>
									<span>{percent(s.reworkRate)} sent back</span>
									<span>{s.passRate === undefined ? "no scores" : `${percent(s.passRate)} of scores pass`}</span>
									<span>{money(s.costUsd)}</span>
								</p>
							</>
						)}
					</li>
				))}
			</ul>
		</>
	);
}
