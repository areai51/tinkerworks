import { useEffect, useId, useState } from "react";
import type { StageRun } from "../../../../src/contracts.ts";
import { useAction } from "../../action.ts";
import { api } from "../../api.ts";
import { refreshAll } from "../../live.ts";
import { can, onIdentityChange } from "../../me.ts";
import { ErrorNote } from "../../ui.tsx";

/** By task id. A draft keeps the visit it was written for, so it never goes to another one unasked. */
const drafts = new Map<string, { text: string; stageRunId: string }>();
onIdentityChange(() => drafts.clear());
const workingRuns = (runs: StageRun[]) => runs.filter((run) => run.status === "working" && run.conversationId !== undefined);
const runLabel = (run: StageRun, names: Map<string, string>) =>
	`${names.get(run.stage) ?? run.stage} · visit ${run.visit}${run.part ? ` · ${run.part}` : ""}`;

export function MessageAgent({
	taskId,
	runs,
	names,
}: {
	taskId: string;
	runs: StageRun[];
	names: Map<string, string>;
}) {
	const id = useId();
	const [text, setTextState] = useState(() => drafts.get(taskId)?.text ?? "");
	const [picked, setPicked] = useState(() => drafts.get(taskId)?.stageRunId ?? workingRuns(runs)[0]?.id ?? "");
	const [sent, setSent] = useState(false);
	const action = useAction();
	const working = workingRuns(runs);
	const selectedId = picked || working[0]?.id || "";
	const ended = picked !== "" && !working.some((run) => run.id === picked);
	const known = runs.find((run) => run.id === picked);
	useEffect(() => {
		if (working.length === 0) return;
		if (!picked || (!working.some((run) => run.id === picked) && !text.trim())) setPicked(working[0]!.id);
	}, [working, picked, text]);
	if (!can("collaborator")) return null;
	if (working.length === 0 && !(ended && text.trim())) return null;

	const setText = (next: string) => {
		setTextState(next);
		if (next) drafts.set(taskId, { text: next, stageRunId: selectedId });
		else drafts.delete(taskId);
		setSent(false);
	};

	const pick = (stageRunId: string) => {
		setPicked(stageRunId);
		if (text) drafts.set(taskId, { text, stageRunId });
	};

	const send = () => {
		if (!text.trim() || action.busy || ended || !selectedId) return;
		void action.run("message", async () => {
			try {
				await api(`/api/tasks/${encodeURIComponent(taskId)}/message`, "POST", {
					text,
					stageRunId: selectedId,
				});
			} catch (failure) {
				refreshAll();
				throw failure;
			}
			drafts.delete(taskId);
			setTextState("");
			setSent(true);
			refreshAll();
		});
	};

	return (
		<form
			className="card message-agent"
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
		>
			<h3>Message the agent</h3>
			<p className="hint">It reads your message at its next step.</p>
			{ended && (
				<p className="notice warn" role="status">
					<strong>That stage visit has ended.</strong> Your message was not sent.{" "}
					{working.length > 0 ? "Choose a working visit to send it to." : "Wait for a worker to start."}
				</p>
			)}
			{(working.length > 1 || (ended && working.length > 0)) && (
				<>
					<label htmlFor={`${id}-run`}>Send to</label>
					<select id={`${id}-run`} value={selectedId} onChange={(event) => pick(event.target.value)}>
						{ended && (
							<option value={picked} disabled>
								{known ? runLabel(known, names) : picked} (ended)
							</option>
						)}
						{working.map((run) => (
							<option key={run.id} value={run.id}>{runLabel(run, names)}</option>
						))}
					</select>
				</>
			)}
			<label htmlFor={`${id}-text`}>Your message</label>
			<textarea
				id={`${id}-text`}
				rows={3}
				value={text}
				readOnly={!!action.busy}
				onChange={(event) => setText(event.target.value)}
			/>
			<button type="submit" className="button" disabled={!text.trim() || !!action.busy || ended || !selectedId}>
				{action.busy === "message" ? "Sending…" : "Send message →"}
			</button>
			{sent && <p className="notice ok" role="status">Message sent.</p>}
			<ErrorNote error={action.error} />
		</form>
	);
}
