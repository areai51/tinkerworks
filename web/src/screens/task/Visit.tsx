import type { CheckResult, Comment, Gate, Score, StageRun } from "../../../../src/contracts.ts";
import { duration, money, when } from "../../format.ts";
import { href } from "../../router.ts";
import { Code, Disclosure, Facts, LongText, Status } from "../../ui.tsx";
import { Output } from "../review/Comments.tsx";
import { Scores } from "./Scores.tsx";

export function Visit({
	run,
	name,
	next,
	now,
	checks,
	scores,
	gates,
	comments,
}: {
	run: StageRun;
	name: string;
	next: string | undefined;
	now: number;
	checks: CheckResult[];
	scores: Score[];
	gates: Gate[];
	comments: Comment[];
}) {
	const elapsed = (run.finishedAt ?? now) - run.startedAt;
	return (
		<li className={run.branch ? "card part" : "card"}>
			<p className="eyebrow">
				Visit {run.visit} · {when(run.startedAt)}
			</p>
			{run.part && <p className="part-name">Part: {run.part}</p>}
			<div className="visit-head">
				<h3>{name}</h3>
				<Status value={run.status} />
			</div>
			<Facts
				facts={[
					["Worker", run.worker],
					["Duration", duration(elapsed)],
					["Waiting on you", duration(run.waitMs)],
					["Attempts", run.attempts],
					["Cost", money(run.costUsd)],
				]}
			/>
			{run.output && <Output run={run} name={name} comments={comments} />}
			{checks.length > 0 && (
				<>
					<h4>Checks</h4>
					{checks.map((check) => (
						<Disclosure
							key={check.id}
							summary={
								<>
									<Status value={check.outcome} />
									<span className="grow">{check.validator}</span>
									<span className="row-meta">
										attempt {check.attempt} · {check.mode} · {duration(check.durationMs)}
									</span>
								</>
							}
						>
							<Code label={`Output of ${check.validator}`} text={check.output || "No output."} />
						</Disclosure>
					))}
				</>
			)}
			{scores.length > 0 && (
				<>
					<h4>Scores</h4>
					<Scores scores={scores} />
				</>
			)}
			{gates.map((gate) => (
				<div key={gate.id} className="answered">
					<p className="meta">
						<strong>Gate: {gate.name}</strong>
						{gate.status === "cancelled"
							? "Cancelled without an answer"
							: `Answered ${gate.answeredAt ? when(gate.answeredAt) : ""}${gate.answeredBy ? ` by ${gate.answeredBy.name}` : ""}`}
					</p>
					{gate.answer && <LongText text={gate.answer} label="Answer" />}
					{gate.feedback && <LongText text={gate.feedback} label="Comments sent along" />}
				</div>
			))}
			{(next || run.nextReason) && (
				<p className="next">
					<strong>→ {next ? (run.branch && run.nextStage === "end" ? "Part finished" : `Went to ${next}`) : "Next"}</strong>
					{run.nextReason && `: ${run.nextReason}`}
				</p>
			)}
			{run.conversationId && (
				<a className="button" href={href.visit(run.taskId, run.id)}>
					Open transcript →<span className="sr-only"> for visit {run.visit}{run.part && `, part ${run.part}`}</span>
				</a>
			)}
		</li>
	);
}
