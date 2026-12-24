import type { TranscriptItem } from "../../../src/contracts.ts";
import { plural } from "../format.ts";
import { useResource } from "../live.ts";
import { href, useScrollRestore } from "../router.ts";
import { Empty, Loaded, LongText, Status } from "../ui.tsx";

export function Transcript({ taskId, runId }: { taskId: string; runId: string }) {
	const resource = useResource<TranscriptItem[]>(
		`/api/stage-runs/${encodeURIComponent(runId)}/transcript`,
		["task"],
		taskId,
	);
	useScrollRestore(resource.data !== undefined);
	return (
		<>
			<p className="crumb">
				<a href={href.task(taskId)}>Back to the task</a>
			</p>
			<h1>Transcript</h1>
			<p className="meta">Visit {runId}</p>
			<Loaded resource={resource}>
				{(items) => {
					if (!items.length) return <Empty>Nothing has been said in this visit yet.</Empty>;
					return (
						<>
							<p className="meta">{plural(items.length, "entry", "entries")}</p>
							<ol className="timeline">
								{items.map((item) => (
									<li key={item.id} className={`card say ${item.role}${item.isError ? " edge-bad" : ""}`}>
										<p className="eyebrow">
											{item.role === "tool" ? `Tool · ${item.tool ?? "unknown"}` : item.role === "user" ? "Instruction" : "Worker"}
										</p>
										{item.isError && <Status value="fail" label="Tool failed" />}
										{item.args && <div className="code args">{item.args}</div>}
										{item.text ? (
											<LongText text={item.text} mono={item.role === "tool"} label={item.role === "tool" ? "Tool output" : "Message"} />
										) : (
											<p className="hint">No text.</p>
										)}
									</li>
								))}
							</ol>
						</>
					);
				}}
			</Loaded>
		</>
	);
}
