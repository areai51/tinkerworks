import { type KeyboardEvent, useCallback, useEffect, useState } from "react";
import type { FactoryFile, FactoryIssue } from "../../../src/contracts.ts";
import { useAction } from "../action.ts";
import { ApiError, api, errorText } from "../api.ts";
import { refreshAll, useResource } from "../live.ts";
import { can, onIdentityChange } from "../me.ts";
import { href, navigate, useLeaveGuard, useScrollRestore } from "../router.ts";
import { ErrorNote, LongText } from "../ui.tsx";
import { IssueList } from "./factory/IssueList.tsx";

const filePath = (path: string) => `/api/factory/file?path=${encodeURIComponent(path)}`;

export function FileEditor({ path }: { path?: string }) {
	useScrollRestore(true);
	return (
		<>
			<p className="crumb">
				<a href="#/factory/files">Back to files</a>
			</p>
			{path === undefined ? (
				can("collaborator") ? (
					<NewFile />
				) : (
					<p className="notice warn">Only collaborators can add files. You have read-only access to the factory files.</p>
				)
			) : (
				<Existing path={path} />
			)}
		</>
	);
}

/** 422 carries issues; show them under the editor rather than as one line. */
function Failure({ error }: { error: unknown }) {
	if (error === undefined) return null;
	const issues: FactoryIssue[] = error instanceof ApiError ? error.issues : [];
	return (
		<div role="alert">
			<p className="notice bad">
				<strong>Not saved.</strong> {errorText(error)}
			</p>
			{issues.length > 0 && <IssueList issues={issues} />}
		</div>
	);
}

function Editor({
	value,
	onChange,
	onSave,
	label,
	readOnly,
}: {
	value: string;
	onChange: (value: string) => void;
	onSave: () => void;
	label: string;
	readOnly?: boolean;
}) {
	return (
		<textarea
			className="editor"
			aria-label={label}
			value={value}
			readOnly={readOnly}
			spellCheck={false}
			autoCapitalize="off"
			autoComplete="off"
			autoCorrect="off"
			onChange={(event) => !readOnly && onChange(event.target.value)}
			onKeyDown={(event: KeyboardEvent) => {
				if ((event.metaKey || event.ctrlKey) && event.key === "s") {
					event.preventDefault();
					if (!readOnly) onSave();
				}
			}}
		/>
	);
}

function Existing({ path }: { path: string }) {
	const resource = useResource<FactoryFile>(filePath(path), ["factory"]);
	const server = resource.data;
	/** The version the text is based on, and the text itself. */
	const [base, setBase] = useState<FactoryFile>();
	const [text, setText] = useState("");
	const [conflict, setConflict] = useState(false);
	const [saved, setSaved] = useState(false);
	const [failure, setFailure] = useState<unknown>();
	const [busy, setBusy] = useState<"save" | "delete">();
	const editable = can("collaborator");

	const dirty = base !== undefined && text !== base.content;
	const changed = base !== undefined && server !== undefined && server.hash !== base.hash;
	const gone = base !== undefined && resource.error instanceof ApiError && resource.error.status === 404;
	useLeaveGuard(dirty ? "Leave without saving your changes to this file?" : undefined);

	const adopt = useCallback((file: FactoryFile) => {
		setBase(file);
		setText(file.content);
		setConflict(false);
		setFailure(undefined);
	}, []);

	// Take the server's version on first load, and later only when there is nothing of ours to lose.
	useEffect(() => {
		if (server && (base === undefined || (changed && !dirty && busy === undefined))) adopt(server);
	}, [server, base, changed, dirty, busy, adopt]);

	/** A 409 means the file moved on: say so and fetch it again. */
	const fail = (error: unknown) => {
		if (error instanceof ApiError && error.status === 409) {
			setConflict(true);
			resource.reload();
		} else setFailure(error);
	};

	const save = async () => {
		if (!base || !editable || !dirty || busy) return;
		setBusy("save");
		setFailure(undefined);
		setSaved(false);
		try {
			const file = await api<FactoryFile>("/api/factory/file", "PUT", { path, content: text, baseHash: base.hash });
			resource.set(file);
			setBase(file);
			setConflict(false);
			setSaved(true);
			refreshAll();
		} catch (error) {
			fail(error);
		}
		setBusy(undefined);
	};

	const remove = async () => {
		if (!base || !editable || busy || !window.confirm(`Delete ${path}?`)) return;
		setBusy("delete");
		setFailure(undefined);
		try {
			await api(`${filePath(path)}&baseHash=${encodeURIComponent(base.hash)}`, "DELETE");
			setText(base.content);
			refreshAll();
			// Let the leave guard drop before moving away.
			window.setTimeout(() => navigate("#/factory/files"));
		} catch (error) {
			fail(error);
			setBusy(undefined);
		}
	};

	if (!base)
		return (
			<>
				<h1 className="path">{path}</h1>
				{resource.error ? <ErrorNote error={resource.error} retry={resource.reload} /> : <p role="status">Loading…</p>}
			</>
		);

	return (
		<>
			<h1 className="path">{path}</h1>
			{gone && (
				<p className="notice bad" role="alert">
					This file no longer exists on the server. Copy anything you want to keep.
				</p>
			)}
			{(conflict || (changed && dirty)) && !gone && (
				<div className="notice warn" role="alert">
					<p>
						<strong>This file changed since you opened it.</strong> Your text is still in the editor and has not been saved.
					</p>
					{changed && server ? (
						<>
							<p>The version on the server now:</p>
							<LongText key={server.hash} text={server.content} mono label="Server version" />
							{editable && (
								<div className="actions">
									<button type="button" className="button" onClick={() => adopt(server)}>
										Reload and discard my text
									</button>
									<button
										type="button"
										className="button"
										onClick={() => {
											setBase(server);
											setConflict(false);
										}}
									>
										Keep my text, save over it next
									</button>
								</div>
							)}
						</>
					) : (
						<button type="button" className="button" onClick={resource.reload}>
							Load the server version
						</button>
					)}
				</div>
			)}
			<Editor
				label={`Contents of ${path}`}
				value={text}
				readOnly={!editable}
				onChange={(value) => {
					setText(value);
					setSaved(false);
				}}
				onSave={() => void save()}
			/>
			{editable ? (
				<div className="actions editor-actions">
					<button type="button" className="button primary" disabled={!dirty || busy !== undefined} onClick={() => void save()}>
						{busy === "save" ? "Saving…" : "Save file →"}
					</button>
					<button type="button" className="button danger" disabled={busy !== undefined} onClick={() => void remove()}>
						{busy === "delete" ? "Deleting…" : "Delete file"}
					</button>
					<span className="hint" role="status">
						{dirty ? "Unsaved changes" : saved ? "Saved" : ""}
					</span>
				</div>
			) : (
				<p className="hint">Read-only: only collaborators can change factory files.</p>
			)}
			<Failure error={failure} />
		</>
	);
}

/** Kept if the session expires or the form is left by mistake. */
const newDraft = { path: "", content: "" };
onIdentityChange(() => {
	newDraft.path = "";
	newDraft.content = "";
});

function NewFile() {
	const [path, setPath] = useState(newDraft.path);
	const [content, setContent] = useState(newDraft.content);
	const [created, setCreated] = useState<string>();
	const action = useAction();
	const dirty = created === undefined && (path !== "" || content !== "");
	useLeaveGuard(dirty ? "Leave without creating this file?" : undefined);

	useEffect(() => {
		if (created !== undefined) navigate(href.file(created));
	}, [created]);

	const create = () => {
		if (!path.trim() || action.busy) return;
		void action.run("create", async () => {
			try {
				const file = await api<FactoryFile>("/api/factory/file", "PUT", { path: path.trim(), content, baseHash: null });
				newDraft.path = newDraft.content = "";
				refreshAll();
				setCreated(file.path);
			} catch (error) {
				if (error instanceof ApiError && error.status === 409)
					throw new Error("A file already exists at that path. Choose another path, or open it from Files.");
				throw error;
			}
		});
	};

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				create();
			}}
		>
			<h1>New file</h1>
			<label htmlFor="path">Path, relative to the factory root</label>
			<input
				id="path"
				required
				autoCapitalize="off"
				autoCorrect="off"
				spellCheck={false}
				value={path}
				onChange={(event) => setPath((newDraft.path = event.target.value))}
			/>
			<Editor label="Contents of the new file" value={content} onChange={(v) => setContent((newDraft.content = v))} onSave={create} />
			<button type="submit" className="button primary" disabled={!path.trim() || action.busy !== undefined}>
				{action.busy ? "Creating…" : "Create file →"}
			</button>
			<Failure error={action.error} />
		</form>
	);
}
