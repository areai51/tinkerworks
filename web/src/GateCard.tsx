import { useId, useState } from "react";
import type { Gate, TaskDetail } from "../../src/contracts.ts";
import { ApiError, api, errorText } from "./api.ts";
import { ago, capitalize } from "./format.ts";
import { refreshAll } from "./live.ts";
import { can, onIdentityChange } from "./me.ts";
import { href } from "./router.ts";
import { locationLabel, useDiscussion } from "./screens/review/Comments.tsx";
import { DiffView } from "./screens/review/DiffView.tsx";
import { LongText } from "./ui.tsx";

/** Typed answers outlive the card, so leaving the screen or a refetch never loses them. */
const drafts = new Map<string, string>();
/** Gates we watched as open, kept so text typed into one that closes elsewhere stays on screen. */
const seen = new Map<string, Gate>();
onIdentityChange(() => {
	drafts.clear();
	seen.clear();
});

/** Open gates, plus any that closed while holding unsent text. */
export function useGates(open: Gate[]) {
	const [, render] = useState(0);
	for (const gate of open) seen.set(gate.id, gate);
	const openIds = new Set(open.map((g) => g.id));
	const taskIds = new Set(open.map((g) => g.taskId));
	const closed = [...drafts.keys()]
		.filter((id) => drafts.get(id)?.trim() && !openIds.has(id))
		.flatMap((id) => seen.get(id) ?? []);
	return {
		taskIds,
		// One order for both, so a card that closes stays where it is and is not moved under the reader.
		cards: [...open.map((gate) => ({ gate, closed: false })), ...closed.map((gate) => ({ gate, closed: true }))].sort(
			(a, b) => a.gate.openedAt - b.gate.openedAt,
		),
		dismiss: (id: string) => {
			drafts.delete(id);
			render((n) => n + 1);
		},
	};
}

export function GateCard({
	gate,
	closed,
	taskTitle,
	onDismiss,
}: {
	gate: Gate;
	closed: boolean;
	/** Set where the card is away from its task, to name it and link there. */
	taskTitle?: string;
	onDismiss: () => void;
}) {
	const [text, setText] = useState(() => drafts.get(gate.id) ?? "");
	const [sending, setSending] = useState<string>();
	const [error, setError] = useState<string>();
	const [conflict, setConflict] = useState(false);
	const [sent, setSent] = useState(false);
	const [showPatch, setShowPatch] = useState(false);
	const [sendComments, setSendComments] = useState(true);
	const [picked, setPicked] = useState<ReadonlySet<string>>();
	const discussion = useDiscussion(gate.taskId);
	const candidates = (discussion.data?.comments ?? []).filter(
		(comment) => comment.taskId === gate.taskId && comment.resolvedAt === undefined && comment.sentWith === undefined,
	);
	const selected = picked === undefined ? candidates.map((c) => c.id) : candidates.filter((c) => picked.has(c.id)).map((c) => c.id);
	const selectedIds = new Set(selected);
	const canAnswer = can("reviewer");
	const id = useId();
	const stale = closed || conflict;

	const type = (value: string) => {
		setText(value);
		drafts.set(gate.id, value);
	};

	const toggleComment = (commentId: string, checked: boolean) => {
		setPicked((current) => {
			const next = new Set(current ?? candidates.map((c) => c.id));
			if (checked) next.add(commentId);
			else next.delete(commentId);
			return next;
		});
	};

	const send = async (answer: string) => {
		if (!answer.trim() || sending) return;
		setSending(answer);
		setError(undefined);
		try {
			const commentIds = sendComments ? [...selectedIds] : [];
			await api(`/api/gates/${encodeURIComponent(gate.id)}/answer`, "POST", {
				answer,
				...(commentIds.length > 0 && { commentIds }),
			});
			drafts.delete(gate.id);
			setSent(true);
			refreshAll();
		} catch (failure) {
			if (failure instanceof ApiError && failure.status === 409) {
				// Closed, or only a comment that another answer took: the task knows which.
				const open = await api<TaskDetail>(`/api/tasks/${encodeURIComponent(gate.taskId)}`)
					.then((detail) => detail.gates.some((item) => item.id === gate.id && item.status === "open"))
					.catch(() => true);
				if (open) setError(errorText(failure));
				else setConflict(true);
				refreshAll();
			} else setError(errorText(failure));
			setSending(undefined);
		}
	};

	const title = gate.name === "checks" ? "Checks keep failing" : gate.name === "blocked" ? "The worker is stuck" : gate.name;

	return (
		<article className="card gate" aria-labelledby={`${id}-title`}>
			<p className="eyebrow">
				Gate at {gate.stage} · opened {ago(gate.openedAt)}
			</p>
			<h3 id={`${id}-title`}>{title}</h3>
			{taskTitle !== undefined && (
				<p className="meta">
					<a className="tap" href={href.task(gate.taskId)}>{taskTitle}</a>
				</p>
			)}
			{gate.context && (
				<section aria-label="Work to judge">
					<p className="eyebrow">Work to judge</p>
					<LongText text={gate.context} label="Work to judge" />
				</section>
			)}
			{gate.hasPatch && (
				<details className="gate-review" open={showPatch} onToggle={(event) => setShowPatch(event.currentTarget.open)}>
					<summary className="button">Review changes →</summary>
					{showPatch && (
						<div id={`${id}-patch`} className="gate-patch">
							<DiffView taskId={gate.taskId} patch={gate.id} comments={discussion.data?.comments ?? []} />
						</div>
					)}
				</details>
			)}
			<p className="gate-prompt">{gate.prompt}</p>
			{!canAnswer ? (
				<>
					{gate.outputs && <p className="hint">Expected: {gate.outputs}</p>}
					<p className="hint">{stale ? "This gate is closed." : "Reviewers and up can answer this gate."}</p>
				</>
			) : sent ? (
				<p className="notice ok" role="status">
					Answer sent.
				</p>
			) : stale ? (
				<div className="notice warn" role="alert">
					<p>
						<strong>Already closed.</strong> Someone answered this gate, or its task stopped. Your text was not sent.
					</p>
					{text.trim() && <div className="code">{text}</div>}
					<button type="button" className="button" onClick={onDismiss}>
						Dismiss
					</button>
				</div>
			) : (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						void send(text);
					}}
				>
					{gate.choices.length > 0 && (
						<div className="actions" role="group" aria-label="Quick answers">
							{gate.choices.map((choice, i) => (
								<button
									key={choice}
									type="button"
									className={`button${i === 0 ? " primary" : ""}${choice === "stop" || choice === "reject" ? " danger" : ""}`}
									disabled={sending !== undefined}
									onClick={() => void send(choice)}
								>
									{sending === choice ? "Sending…" : capitalize(choice)}
								</button>
							))}
						</div>
					)}
					{candidates.length > 0 && (
						<div className="review-send">
							<label className="review-send-toggle">
								<input
									type="checkbox"
									checked={sendComments}
									onChange={(event) => setSendComments(event.target.checked)}
								/>
								Send {candidates.length} comments along
							</label>
							{sendComments && (
								<details className="review-pick">
									<summary>Pick comments ({selected.length} of {candidates.length})</summary>
									<ul className="plain review-pick-list">
										{candidates.map((comment) => (
											<li key={comment.id}>
												<label>
													<input
														type="checkbox"
														checked={selectedIds.has(comment.id)}
														onChange={(event) => toggleComment(comment.id, event.target.checked)}
													/>
													<span>
														<strong>{comment.by.name}</strong> · {locationLabel(comment.anchor)}
														<span className="review-pick-body">{comment.body}</span>
													</span>
												</label>
											</li>
										))}
									</ul>
								</details>
							)}
						</div>
					)}
					<label htmlFor={`${id}-text`}>{gate.choices.length ? "Or answer in words" : "Your answer"}</label>
					{gate.outputs && (
						<p className="hint" id={`${id}-hint`}>
							Expected: {gate.outputs}
						</p>
					)}
					<textarea
						id={`${id}-text`}
						aria-describedby={gate.outputs ? `${id}-hint` : undefined}
						rows={3}
						value={text}
						readOnly={sending !== undefined}
						onChange={(event) => type(event.target.value)}
					/>
					<button
						type="submit"
						className={`button${gate.choices.length ? "" : " primary"}`}
						disabled={sending !== undefined || !text.trim()}
					>
						{sending !== undefined && sending === text ? "Sending…" : "Send answer →"}
					</button>
				</form>
			)}
			{error && (
				<p className="notice bad" role="alert">
					Not sent. {error}
				</p>
			)}
		</article>
	);
}
