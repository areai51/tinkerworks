import { useState } from "react";
import type { TranscriptItem } from "../../../src/contracts.ts";
import { plural } from "../format.ts";
import { useResource } from "../live.ts";
import { href, useScrollRestore } from "../router.ts";
import { Empty, Loaded, LongText, Status } from "../ui.tsx";
import { Trace } from "./task/Trace.tsx";

export function Transcript({ taskId, runId }: { taskId: string; runId: string }) {
	const [tab, setTab] = useState<"transcript" | "trace">("transcript");
	return (
		<>
			<p className="crumb">
				<a href={href.task(taskId)}>Back to the task</a>
			</p>
			<h1>{tab === "transcript" ? "Transcript" : "Trace"}</h1>
			<p className="meta">Visit {runId}</p>
			<div className="segmented two review-tabs" role="group" aria-label="Visit view">
				<button type="button" aria-pressed={tab === "transcript"} onClick={() => setTab("transcript")}>
					Transcript
				</button>
				<button type="button" aria-pressed={tab === "trace"} onClick={() => setTab("trace")}>
					Trace
				</button>
			</div>
			{tab === "transcript" ? <TranscriptList taskId={taskId} runId={runId} /> : <Trace taskId={taskId} runId={runId} />}
		</>
	);
}

function TranscriptList({ taskId, runId }: { taskId: string; runId: string }) {
	const resource = useResource<TranscriptItem[]>(
		`/api/stage-runs/${encodeURIComponent(runId)}/transcript`,
		["task"],
		taskId,
	);
	useScrollRestore(resource.data !== undefined);
	return (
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
	);
}
