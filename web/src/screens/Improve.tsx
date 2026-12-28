import type { ImproveView, StageStats } from "../../../src/contracts.ts";
import { useAction } from "../action.ts";
import { api } from "../api.ts";
import { duration, money, percent, plural } from "../format.ts";
import { refreshAll, useResource } from "../live.ts";
import { can } from "../me.ts";
import { useScrollRestore } from "../router.ts";
import { ActionButton, Disclosure, Empty, ErrorNote, Loaded, Status } from "../ui.tsx";
import { FindingCard } from "./improve/FindingCard.tsx";
import { ProposalCard } from "./improve/ProposalCard.tsx";

/** Below this many finished tasks the numbers are anecdotes. */
const ENOUGH_TASKS = 5;

export function Improve() {
	const resource = useResource<ImproveView>("/api/improve", ["improve", "task"]);
	const analyze = useAction();
	useScrollRestore(resource.data !== undefined);
	return (
		<>
			<div className="page-head">
				<h1>Improve</h1>
				{can("collaborator") && (
					<ActionButton
						action={analyze}
						name="analyze"
						busy="Analyzing…"
						className="button primary"
						onClick={() =>
							void analyze.run("analyze", async () => {
								resource.set(await api<ImproveView>("/api/improve/analyze", "POST"));
								refreshAll();
							})
						}
					>
						Analyze now →
					</ActionButton>
				)}
			</div>
			<ErrorNote error={analyze.error} />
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
