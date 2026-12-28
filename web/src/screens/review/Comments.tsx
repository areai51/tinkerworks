import { useRef, useState } from "react";
import type { Comment, CommentAnchor, Discussion, StageRun } from "../../../../src/contracts.ts";
import { useAction } from "../../action.ts";
import { api } from "../../api.ts";
import { when } from "../../format.ts";
import { refreshAll, useResource } from "../../live.ts";
import { can, getMe, onIdentityChange } from "../../me.ts";
import { ErrorNote, LongText } from "../../ui.tsx";
import "./review.css";

export function useDiscussion(id: string) {
	// Messages arrive as task changes, comments as comment changes; both belong to the same discussion.
	return useResource<Discussion>(`/api/tasks/${encodeURIComponent(id)}/discussion`, ["comment", "task"], id);
}

/** Typed comment drafts outlive a refetch, so a change from elsewhere never loses what you wrote. */
const drafts = new Map<string, string>();
const draftKey = (taskId: string, anchor: CommentAnchor) => `${taskId}\0${JSON.stringify(anchor)}`;
onIdentityChange(() => drafts.clear());

export function locationLabel(anchor: CommentAnchor, stageName?: string) {
	if (anchor.kind === "task") return "Task";
	if (anchor.kind === "output") return stageName ? `${stageName} result` : "Stage result";
	const lines = anchor.endLine && anchor.endLine !== anchor.line ? `lines ${anchor.line}–${anchor.endLine}` : `line ${anchor.line}`;
	return `Changes, ${anchor.path} ${lines}`;
}

export function Composer({ taskId, anchor, cancel, stageName }: {
	taskId: string;
	anchor: CommentAnchor;
	cancel?: () => void;
	stageName?: string;
}) {
	const key = draftKey(taskId, anchor);
	const [body, setBodyState] = useState(() => drafts.get(key) ?? "");
	const action = useAction();
	const setBody = (next: string) => {
		setBodyState(next);
		if (next) drafts.set(key, next);
		else drafts.delete(key);
	};
	if (!can("reviewer")) return null;
	const place = locationLabel(anchor, stageName);
	const close = () => {
		drafts.delete(key);
		setBodyState("");
		cancel?.();
	};
	return (
		<form className="review-compose" onSubmit={event => {
			event.preventDefault();
			if (!body.trim() || action.busy) return;
			void action.run("add", async () => {
				await api(`/api/tasks/${encodeURIComponent(taskId)}/comments`, "POST", { body, anchor });
				close();
				refreshAll();
			});
		}}>
			{anchor.kind !== "task" && anchor.quote && <blockquote className="review-quote">{anchor.quote}</blockquote>}
			<label>Comment on {anchor.kind === "output" ? `the ${place}` : place}
				<textarea rows={2} value={body} readOnly={!!action.busy} onChange={e => setBody(e.target.value)} />
			</label>
			<div className="actions">
				<button className="button" disabled={!body.trim() || !!action.busy}>{action.busy === "add" ? "Adding…" : "Add comment →"}</button>
				{cancel && <button type="button" className="link-button" disabled={!!action.busy} onClick={close}>Cancel</button>}
			</div>
			<ErrorNote error={action.error} />
		</form>
	);
}

export function CommentCard({ comment, stageName }: { comment: Comment; stageName?: string }) {
	const { by, anchor, body, createdAt, resolvedAt, resolvedBy, sentWith } = comment;
	const [edit, setEdit] = useState<string>();
	const action = useAction();
	const own = by.id === getMe()?.id;
	const change = (update?: { body: string } | { resolved: boolean }) => {
		void action.run("change", async () => {
			await api(`/api/comments/${encodeURIComponent(comment.id)}`, update ? "PATCH" : "DELETE", update);
			setEdit(undefined);
			refreshAll();
		});
	};
	return (
		<article className={`review-comment${resolvedAt != null ? " resolved" : ""}`}>
			<p className="meta">
				<strong>{by.name}</strong> {when(createdAt)} · {locationLabel(anchor, stageName)}
				{resolvedAt != null && (
					<span>Resolved{resolvedBy && ` by ${resolvedBy.name}`} · {when(resolvedAt)}</span>
				)}
				{sentWith && <span className="review-sent">Sent to the agent</span>}
			</p>
			{anchor.kind !== "task" && anchor.quote && <blockquote className="review-quote">{anchor.quote}</blockquote>}
			{edit !== undefined && own && can("reviewer") ? (
				<form onSubmit={e => { e.preventDefault(); if (edit.trim() && !action.busy) change({ body: edit }); }}>
					<label>Edit comment<textarea value={edit} readOnly={!!action.busy} onChange={e => setEdit(e.target.value)} /></label>
					<div className="actions">
						<button className="button" disabled={!edit.trim() || !!action.busy}>Save →</button>
						<button type="button" className="link-button" disabled={!!action.busy} onClick={() => setEdit(undefined)}>Cancel</button>
					</div>
				</form>
			) : (
				<>
					<LongText text={body} label="Comment" />
					{can("reviewer") && (
						<div className="actions">
							<button type="button" className="link-button" disabled={!!action.busy} onClick={() => change({ resolved: resolvedAt == null })}>
								{resolvedAt == null ? "Resolve" : "Reopen"}
							</button>
							{own && <button type="button" className="link-button" disabled={!!action.busy} onClick={() => setEdit(body)}>Edit</button>}
							{own && <button type="button" className="link-button" disabled={!!action.busy} onClick={() => {
								if (window.confirm("Delete this comment?")) change();
							}}>Delete</button>}
						</div>
					)}
				</>
			)}
			<ErrorNote error={action.error} />
		</article>
	);
}

export function Output({ run, name, comments }: { run: StageRun; name: string; comments: Comment[] }) {
	const ref = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [quote, setQuote] = useState<string>();
	const writable = can("reviewer");
	const close = () => {
		setOpen(false);
		setQuote(undefined);
	};
	return (
		<div className="review-output">
			<div ref={ref} onMouseUp={capture} onKeyUp={capture} onTouchEnd={capture}>
				<LongText text={run.output ?? ""} label="Output" />
			</div>
			{comments.map(c => <CommentCard key={c.id} comment={c} stageName={name} />)}
			{writable && (open ? (
				<>
					<p className="hint">Select text in the output to quote it.</p>
					{quote && <button type="button" className="link-button" onClick={() => setQuote(undefined)}>Remove quote</button>}
					<Composer taskId={run.taskId} anchor={{ kind: "output", stageRunId: run.id, quote }} stageName={name} cancel={close} />
				</>
			) : (
				<button type="button" className="link-button" onClick={() => setOpen(true)}>Comment</button>
			))}
		</div>
	);

	function capture() {
		if (!writable) return;
		const selection = window.getSelection();
		const prose = ref.current?.querySelector(".prose");
		if (!selection || selection.isCollapsed || !prose?.contains(selection.anchorNode) || !prose.contains(selection.focusNode)) return;
		const picked = selection.toString().trim();
		if (!picked) return;
		setQuote(picked);
		setOpen(true);
	}
}

export function Conversation({ discussion, taskId, names }: { discussion: Discussion; taskId: string; names?: Map<string, string> }) {
	const entries = [
		...discussion.comments.filter(c => c.anchor.kind === "task").map(comment => ({ at: comment.createdAt, comment })),
		...discussion.messages.map(message => ({ at: message.at, message })),
	].sort((a, b) => a.at - b.at);
	return (
		<>
			{!entries.length && <p className="hint">No task comments or messages yet.</p>}
			{entries.map(entry => "comment" in entry ? <CommentCard key={entry.comment.id} comment={entry.comment} /> : (
				<article key={entry.message.id} className="review-comment">
					<p className="meta"><strong>{entry.message.by.name}</strong> {when(entry.at)} · To agent on {names?.get(entry.message.stageRunId) ?? "a stage"}</p>
					<LongText text={entry.message.text} label="Message" />
				</article>
			))}
			<Composer taskId={taskId} anchor={{ kind: "task" }} />
		</>
	);
}
