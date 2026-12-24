import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { errorText } from "./api.ts";
import type { Resource } from "./live.ts";

const paths = {
	work: "M3 6h18M3 12h18M3 18h12",
	factory: "M2 9.5L7.5 3l5.5 6.5zM4 9.5V21h7V9.5M17 11.5a4.75 4.75 0 1 0 .01 0M17 11.5V21M12.25 16.25h9.5",
	improve: "M4 19h16M6 15l4-5 4 3 5-7M14 6h5v5",
	settings: "M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6",
	plus: "M12 5v14M5 12h14",
	stop: "M7 7h10v10H7z",
	play: "M8 5l11 7-11 7z",
	close: "M6 6l12 12M18 6L6 18",
	// status shapes: each differs in outline, so colour is never the only signal
	queued: "M12 4a8 8 0 1 0 .01 0M12 8v4l3 2",
	running: "M12 4a8 8 0 1 0 8 8M20 6v6h-6",
	waiting: "M12 3l10 18H2zM12 10v5M12 17.5v.5",
	done: "M4 12.5l5 5L20 6.5",
	failed: "M6 6l12 12M18 6L6 18",
	cancelled: "M12 4a8 8 0 1 0 .01 0M6.5 6.5l11 11",
	off: "M12 4a8 8 0 1 0 .01 0M8 12h8",
	shadow: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 .01 0",
	blocking: "M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z",
	info: "M12 4a8 8 0 1 0 .01 0M12 11v5M12 8v.5",
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
	return (
		<svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
			<path d={paths[name]} />
		</svg>
	);
}

export type Tone = "ok" | "bad" | "warn" | "info" | "quiet";

const statuses: Record<string, [IconName, Tone, string]> = {
	queued: ["queued", "quiet", "Queued"],
	running: ["running", "info", "Running"],
	working: ["running", "info", "Working"],
	branching: ["running", "info", "Parts at work"],
	checking: ["running", "info", "Checking"],
	waiting: ["waiting", "warn", "Waiting for you"],
	done: ["done", "ok", "Done"],
	failed: ["failed", "bad", "Failed"],
	cancelled: ["cancelled", "quiet", "Cancelled"],
	pass: ["done", "ok", "Passed"],
	fail: ["failed", "bad", "Failed"],
	error: ["waiting", "bad", "Could not run"],
	warning: ["waiting", "warn", "Warning"],
	off: ["off", "quiet", "Off"],
	shadow: ["shadow", "info", "Shadow"],
	blocking: ["blocking", "warn", "Blocking"],
	drafting: ["running", "info", "Drafting"],
	unproven: ["failed", "bad", "Unproven"],
	rejected: ["cancelled", "quiet", "Rejected"],
};

/** Icon, tone and word for a state; one the table does not know shows as itself. */
export const statusOf = (value: string): [IconName, Tone, string] => statuses[value] ?? ["info", "quiet", value];

export function Status({ value, label }: { value: string; label?: string }) {
	const [icon, tone, text] = statusOf(value);
	return <Tag tone={tone} icon={icon} text={label ?? text} />;
}

export function Tag({ tone, icon, text }: { tone: Tone; icon: IconName; text: string }) {
	return (
		<span className={`tag ${tone}`}>
			<Icon name={icon} />
			{text}
		</span>
	);
}

export function ErrorNote({ error, retry }: { error: unknown; retry?: () => void }) {
	if (error === undefined) return null;
	return (
		<div className="notice bad" role="alert">
			<p>{errorText(error)}</p>
			{retry && (
				<button type="button" className="button" onClick={retry}>
					Try again
				</button>
			)}
		</div>
	);
}

/** Loading and failure states for a fetched view; once there is data it stays, with any refresh error above it. */
export function Loaded<T>({ resource, children }: { resource: Resource<T>; children: (data: T) => ReactNode }) {
	const { data, error, reload } = resource;
	if (data === undefined) {
		if (error) return <ErrorNote error={error} retry={reload} />;
		return (
			<div className="loading" role="status">
				<span className="loading-bar" />
				<span className="loading-bar" />
				<span className="loading-bar" />
				<p>Loading…</p>
			</div>
		);
	}
	return (
		<>
			{error && <ErrorNote error={`Showing older data. ${error.message}`} retry={reload} />}
			{children(data)}
		</>
	);
}

export function Empty({ children }: { children: ReactNode }) {
	return <p className="empty">{children}</p>;
}

/** Term and value pairs; a pair without a value is left out. */
export function Facts({ facts, label }: { facts: [string, string | number | undefined][]; label?: string }) {
	return (
		<dl className="facts" aria-label={label}>
			{facts.map(
				([term, value]) =>
					value !== undefined &&
					value !== "" && (
						<div key={term}>
							<dt>{term}</dt>
							<dd>{value}</dd>
						</div>
					),
			)}
		</dl>
	);
}

export function Code({ label, text }: { label: string; text: string }) {
	return (
		// A scrollable code box has to be reachable by keyboard.
		<div className="code" tabIndex={0} role="group" aria-label={label}>
			{text}
		</div>
	);
}

/** One of an action's writes: all wait while any is in flight, and the running one says so. */
export function ActionButton({
	action,
	name,
	busy,
	children,
	...button
}: Omit<ComponentProps<"button">, "type" | "disabled"> & { action: { busy: string | undefined }; name: string; busy: string }) {
	return (
		<button type="button" disabled={action.busy !== undefined} {...button}>
			{action.busy === name ? busy : children}
		</button>
	);
}

/** Plain text from a model or tool. Long text starts collapsed; all of it is one tap away. */
export function LongText({ text, mono, label }: { text: string; mono?: boolean; label: string }) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const lines = text.split("\n").length;
	const long = lines > 8 || text.length > 420;
	return (
		<div className="longtext">
			<div
				id={id}
				className={`${mono ? "code" : "prose"}${long && !open ? " clamped" : ""}`}
				// A scrollable code box has to be reachable by keyboard.
				tabIndex={mono ? 0 : undefined}
				role={mono ? "group" : undefined}
				aria-label={mono ? label : undefined}
			>
				{text}
			</div>
			{long && (
				<button type="button" className="link-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
					{open ? "Show less" : `Show all of ${label.toLowerCase()} (${lines > 1 ? `${lines} lines` : `${text.length} characters`})`}
				</button>
			)}
		</div>
	);
}

export function Disclosure({ summary, children }: { summary: ReactNode; children: ReactNode }) {
	return (
		<details className="disclosure">
			<summary>{summary}</summary>
			<div className="disclosure-body">{children}</div>
		</details>
	);
}

/** A modal sheet: bottom of the screen on phones, centred on wide ones. The dialog element traps focus for us. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
	const ref = useRef<HTMLDialogElement>(null);
	const id = useId();
	useEffect(() => {
		const dialog = ref.current!;
		const opener = document.activeElement as HTMLElement | null;
		if (!dialog.open) dialog.showModal();
		dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
		return () => {
			dialog.close();
			opener?.focus();
		};
	}, []);
	return (
		<dialog
			ref={ref}
			className="sheet"
			aria-labelledby={id}
			onCancel={(event) => {
				event.preventDefault();
				onClose();
			}}
		>
			<div className="sheet-head">
				<h2 id={id}>{title}</h2>
				<button type="button" className="icon-button" onClick={onClose} aria-label="Close">
					<Icon name="close" />
				</button>
			</div>
			{children}
		</dialog>
	);
}
