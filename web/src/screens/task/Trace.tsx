import type { TraceItem } from "../../../../src/contracts.ts";
import { count, duration, money, percent } from "../../format.ts";
import { useResource } from "../../live.ts";
import { useScrollRestore } from "../../router.ts";
import { Empty, Facts, Loaded, Status } from "../../ui.tsx";
import "../review/review.css";

const finite = (value: number | undefined) =>
	typeof value === "number" && Number.isFinite(value) ? value : undefined;

const clock = (at: number) =>
	new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function Trace({ taskId, runId }: { taskId: string; runId: string }) {
	const resource = useResource<TraceItem[]>(
		`/api/stage-runs/${encodeURIComponent(runId)}/trace`,
		["task"],
		taskId,
	);
	useScrollRestore(resource.data !== undefined);
	return (
		<Loaded resource={resource}>
			{(items) => {
				if (!items.length) return <Empty>No model or tool steps are recorded for this visit.</Empty>;
				const input = items.reduce((sum, item) => sum + (finite(item.inputTokens) ?? 0), 0);
				const output = items.reduce((sum, item) => sum + (finite(item.outputTokens) ?? 0), 0);
				const cached = items.reduce((sum, item) => sum + (finite(item.cachedTokens) ?? 0), 0);
				const cost = items.reduce((sum, item) => sum + (finite(item.costUsd) ?? 0), 0);
				const durations = items.map((item) => finite(item.durationMs)).filter((ms): ms is number => ms !== undefined);
				const starts = items.map((item) => finite(item.startedAt)).filter((at): at is number => at !== undefined);
				const startAt = starts.length ? Math.min(...starts) : 0;
				const endAt = Math.max(
					startAt,
					...items.map((item) => {
						const at = finite(item.startedAt) ?? startAt;
						return at + (finite(item.durationMs) ?? 0);
					}),
				);
				const span = Math.max(endAt - startAt, 1);
				const totalMs = durations.reduce((sum, ms) => sum + ms, 0);
				const timeText = durations.length
					? duration(totalMs)
					: endAt - startAt > 0
						? duration(endAt - startAt)
						: "Not recorded";
				const share = input > 0 ? percent(cached / input) : "Not recorded";
				return (
					<>
						<Facts
							label="Trace totals"
							facts={[
								["Time", timeText],
								["Tokens", count(input + output)],
								["Share cached", share],
								["Cost", money(cost)],
							]}
						/>
						<h2>Timeline</h2>
						<div className="trace-wrap" role="region" aria-label="Trace steps" tabIndex={0}>
							<div className="trace-cols trace-head" aria-hidden="true">
								<span>Step</span>
								<span>Started</span>
								<span>Time</span>
								<span>Tokens</span>
								<span>Cost</span>
								<span>Status</span>
							</div>
							<ol className="trace-list">
								{items.map((item) => {
									const ms = finite(item.durationMs);
									const at = finite(item.startedAt);
									const itemCost = finite(item.costUsd);
									const itemInput = finite(item.inputTokens);
									const itemOutput = finite(item.outputTokens);
									const itemCached = finite(item.cachedTokens);
									const failed = item.isError === true;
									const relative = at === undefined ? 0 : at - startAt;
									const left = Math.max(0, Math.min(99.5, (relative / span) * 100));
									const width = ms !== undefined && ms > 0
										? Math.max(0.8, Math.min(100 - left, (ms / span) * 100))
										: 1.5;
									const tokens = itemInput === undefined && itemOutput === undefined
										? "—"
										: `${count((itemInput ?? 0) + (itemOutput ?? 0))}${itemCached ? ` · ${count(itemCached)} cached` : ""}`;
									return (
										<li key={item.id} className={`trace-item${failed ? " edge-bad" : ""}`}>
											<div className="trace-cols">
												<span className="trace-what">
													<span className="trace-kind">{item.kind === "model" ? "Model" : "Tool"}</span>{" "}
													<strong>{item.name}</strong>
												</span>
												<span>{at === undefined ? "Not recorded" : clock(at)}</span>
												<span>{ms === undefined ? "Not recorded" : duration(ms)}</span>
												<span>{tokens}</span>
												<span>{itemCost === undefined ? "—" : money(itemCost)}</span>
												<span>
													{failed ? (
														<Status value="fail" label={item.kind === "tool" ? "Tool failed" : "Model failed"} />
													) : (
														"OK"
													)}
												</span>
											</div>
											{item.detail && <p className="trace-detail">{item.detail}</p>}
											<div className="trace-track" aria-hidden="true">
												<span
													className={`trace-bar ${item.kind}${failed ? " error" : ""}`}
													style={{ left: `${left}%`, width: `${width}%` }}
												/>
											</div>
										</li>
									);
								})}
							</ol>
						</div>
					</>
				);
			}}
		</Loaded>
	);
}
