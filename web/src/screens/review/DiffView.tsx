import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Comment, CommentAnchor } from "../../../../src/contracts.ts";
import { ApiError, errorText } from "../../api.ts";
import { plural } from "../../format.ts";
import { can } from "../../me.ts";
import { ErrorNote } from "../../ui.tsx";
import { CommentCard, Composer } from "./Comments.tsx";
import { parseDiff, type DiffFile, type DiffLine } from "./diff.ts";
import "./review.css";

type Anchor = Extract<CommentAnchor, { kind: "diff" }>;
type Review = { taskId: string; patch: string; comments: Comment[] };
type Selection = { hunk: number; index: number; anchor: Anchor };

const LARGE_FILE_LINES = 400;

async function patchText(url: string, signal: AbortSignal): Promise<string> {
	let response: Response;
	try {
		response = await fetch(url, { signal });
	} catch {
		throw new ApiError(0, "Cannot reach the factory server. Check that it is running.");
	}
	if (!response.ok) {
		const data = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
		throw new ApiError(response.status, data?.error ?? `Could not load changes (${response.status}).`);
	}
	return response.text();
}

const lineCount = (file: DiffFile) => file.hunks.reduce((n, hunk) => n + hunk.lines.length, 0);

export function DiffView({ taskId, patch, comments }: Review) {
	const [text, setText] = useState<string>();
	const [error, setError] = useState<unknown>();
	const [attempt, retry] = useState(0);
	const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
	const refs = useRef(new Map<number, HTMLDetailsElement>());
	const id = useId();
	const download = `/api/${patch === taskId ? "tasks" : "gates"}/${encodeURIComponent(patch)}/patch`;

	useEffect(() => {
		const controller = new AbortController();
		setError(undefined);
		setText(undefined);
		patchText(download, controller.signal).then(
			(body) => {
				if (!controller.signal.aborted) setText(body);
			},
			(failure: unknown) => {
				if (!controller.signal.aborted) setError(failure);
			},
		);
		return () => controller.abort();
	}, [download, attempt]);

	const files = useMemo(() => (text === undefined ? [] : parseDiff(text)), [text]);

	// Small first files open by default; big ones render only when opened, so large patches stay quick.
	useEffect(() => {
		if (text === undefined) return;
		setOpen(new Set(files[0] && lineCount(files[0]) <= LARGE_FILE_LINES ? [0] : []));
	}, [files, text]);

	const threads = comments.filter((c): c is Comment & { anchor: Anchor } => c.anchor.kind === "diff");
	const positioned = new Set<string>();
	for (const file of files) {
		for (const hunk of file.hunks) {
			for (const line of hunk.lines) {
				if (line.old !== undefined) positioned.add(`${file.path}\0old\0${line.old}`);
				if (line.new !== undefined) positioned.add(`${file.path}\0new\0${line.new}`);
			}
		}
	}
	const resolved = text !== undefined;
	const unresolved = (text === undefined && error === undefined ? [] : threads).filter((c) => {
		if (c.anchor.patch !== patch || !resolved) return true;
		return !positioned.has(`${c.anchor.path}\0${c.anchor.side}\0${c.anchor.line}`);
	});
	const active = threads.filter((c) => c.anchor.patch === patch);
	const added = files.reduce((n, file) => n + file.added, 0);
	const removed = files.reduce((n, file) => n + file.removed, 0);

	const setFileOpen = (index: number, next: boolean) => {
		setOpen((current) => {
			const copy = new Set(current);
			if (next) copy.add(index);
			else copy.delete(index);
			return copy;
		});
	};

	return (
		<div className="review-diff">
			<div className="actions">
				<a className="button" href={download} download>
					Download changes →
				</a>
				{files.length > 0 && (
					<span className="review-summary">
						{plural(files.length, "file")} · <span className="review-added">+{added}</span>{" "}
						<span className="review-removed">−{removed}</span>
					</span>
				)}
			</div>
			{error !== undefined ? (
				<ErrorNote error={`Could not load changes. ${errorText(error)}`} retry={() => retry(attempt + 1)} />
			) : text === undefined ? (
				<p className="hint" role="status">Loading changes…</p>
			) : !files.length ? (
				<p className="hint">{text.trim() ? "No readable changes in this patch." : "No changes."}</p>
			) : (
				<>
					<nav aria-label="Changed files" className="review-index">
						<ul>
							{files.map((file, i) => (
								<li key={i}>
									<button
										type="button"
										className="link-button"
										aria-controls={`${id}-file-${i}`}
										aria-expanded={open.has(i)}
										onClick={() => {
											setFileOpen(i, true);
											const target = refs.current.get(i);
											if (!target) return;
											target.scrollIntoView({ block: "start" });
											target.querySelector("summary")?.focus();
										}}
									>
										<span className="review-file-name">{file.path}</span>{" "}
										<span className="review-added">+{file.added}</span>{" "}
										<span className="review-removed">−{file.removed}</span>
									</button>
								</li>
							))}
						</ul>
					</nav>
					{files.map((file, i) => (
						<details
							key={i}
							id={`${id}-file-${i}`}
							className="review-file"
							open={open.has(i)}
							ref={(node) => {
								if (node) refs.current.set(i, node);
								else refs.current.delete(i);
							}}
							onToggle={(event) => setFileOpen(i, event.currentTarget.open)}
						>
							<summary>
								<span className="review-status">{file.status}</span>{" "}
								<code className="review-path">
									{file.oldPath && file.path !== file.oldPath ? `${file.oldPath} → ` : ""}
									{file.path}
								</code>{" "}
								<span className="review-counts">
									<span className="review-added">+{file.added}</span>{" "}
									<span className="review-removed">−{file.removed}</span>
								</span>
							</summary>
							{open.has(i) &&
								(file.binary ? (
									<p className="hint">Binary file · Download to inspect changes.</p>
								) : !file.hunks.length ? (
									<p className="hint">No line changes.</p>
								) : (
									<FileLines
										file={file}
										taskId={taskId}
										patch={patch}
										comments={active.filter((c) => c.anchor.path === file.path)}
									/>
								))}
						</details>
					))}
				</>
			)}
			{unresolved.length > 0 && (
				<section className="review-unresolved" aria-labelledby={`${id}-older`}>
					<h3 id={`${id}-older`}>On an older version</h3>
					<p className="hint">These comments point at places that are not in this version of the changes.</p>
					{unresolved.map((comment) => (
						<CommentCard key={comment.id} comment={comment} />
					))}
				</section>
			)}
		</div>
	);
}

function FileLines({ file, taskId, patch, comments }: Review & { file: DiffFile }) {
	const [selection, select] = useState<Selection>();
	const writable = can("reviewer");
	const locations = new Map<string, Comment[]>();
	for (const c of comments) {
		if (c.anchor.kind !== "diff") continue;
		const key = `${c.anchor.side}:${c.anchor.line}`;
		const list = locations.get(key);
		if (list) list.push(c);
		else locations.set(key, [c]);
	}

	if (!file.hunks.length) return null;

	function choose(hunk: number, index: number, side: Anchor["side"], extend: boolean) {
		const lines = file.hunks[hunk]!.lines;
		const line = lines[index];
		if (!line || line[side] === undefined) return;
		const current = selection;
		const canExtend = extend && current !== undefined && current.hunk === hunk && current.anchor.side === side;
		if (!canExtend) {
			select({
				hunk,
				index,
				anchor: { kind: "diff", patch, path: file.path, side, line: line[side]!, quote: line.text.slice(0, 32_000) },
			});
			return;
		}
		const start = Math.min(current.index, index);
		const end = Math.max(current.index, index);
		const picked = lines.slice(start, end + 1).filter((l) => l[side] !== undefined);
		if (!picked.length) return;
		const quote = picked.map((l) => l.text).join("\n").slice(0, 32_000);
		select({
			hunk,
			index: current.index,
			anchor: {
				kind: "diff",
				patch,
				path: file.path,
				side,
				line: picked[0]![side]!,
				endLine: picked.length > 1 ? picked[picked.length - 1]![side] : undefined,
				quote,
			},
		});
	}

	function number(line: DiffLine, side: Anchor["side"], hunk: number, index: number) {
		const n = line[side];
		if (n === undefined) return <span className="review-number review-number-empty" aria-hidden="true" />;
		if (!writable) return <span className="review-number">{n}</span>;
		const current = selection?.anchor;
		const selected =
			current !== undefined &&
			current.side === side &&
			n >= current.line &&
			n <= (current.endLine ?? current.line);
		return (
			<button
				type="button"
				className={`review-number${selected ? " selected" : ""}`}
				aria-label={`Comment on ${side} line ${n} of ${file.path}`}
				aria-pressed={selected}
				onClick={(event) => choose(hunk, index, side, event.shiftKey)}
				onKeyDown={(event) => {
					if ((event.key === "Enter" || event.key === " ") && event.shiftKey) {
						event.preventDefault();
						choose(hunk, index, side, true);
					}
				}}
			>
				{n}
			</button>
		);
	}

	return (
		<>
			{writable && (
				<p className="hint">
					Click a line number or press Enter to comment. Shift-click or Shift-Enter another on the same side in
					this hunk to select a range.
				</p>
			)}
			<div className="review-scroll" role="region" aria-label={`Changes to ${file.path}`} tabIndex={0}>
				<div className="review-lines">
					{file.hunks.map(({ header, lines }, h) => (
						<Fragment key={h}>
							<div className="review-header">{header}</div>
							{lines.map((line, i) => {
								const thread = [
									...new Map(
										[...(line.old !== undefined ? locations.get(`old:${line.old}`) ?? [] : []),
										...(line.new !== undefined ? locations.get(`new:${line.new}`) ?? [] : [])].map((c) => [c.id, c]),
									).values(),
								];
								const rowClass =
									line.sign === "+"
										? "review-row review-add"
										: line.sign === "-"
											? "review-row review-remove"
											: line.sign === "\\"
												? "review-row review-note"
												: "review-row review-context";
								return (
									<Fragment key={i}>
										<div className={rowClass}>
											{number(line, "old", h, i)}
											{number(line, "new", h, i)}
											<span className="review-code">
												{line.sign}
												{line.text}
											</span>
										</div>
										{thread.length > 0 && (
											<div className="review-thread">
												{thread.map((comment) => (
													<CommentCard key={comment.id} comment={comment} />
												))}
											</div>
										)}
										{selection?.hunk === h && selection.index === i && (
											<div className="review-thread">
												<Composer taskId={taskId} anchor={selection.anchor} cancel={() => select(undefined)} />
											</div>
										)}
									</Fragment>
								);
							})}
						</Fragment>
					))}
				</div>
			</div>
		</>
	);
}
