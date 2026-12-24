import { useCallback, useEffect, useRef, useState } from "react";
import type { Overview } from "../../src/contracts.ts";
import { api, setUnauthorizedHandler } from "./api.ts";
import { dustFall } from "./dust.ts";
import { clearCache, connectEvents, refreshAll, useOnline, useResource } from "./live.ts";
import { useRoute } from "./router.ts";
import { Factory } from "./screens/Factory.tsx";
import { Improve } from "./screens/Improve.tsx";
import { Settings } from "./screens/Settings.tsx";
import { SignIn } from "./screens/SignIn.tsx";
import { TaskScreen } from "./screens/Task.tsx";
import { Transcript } from "./screens/Transcript.tsx";
import { Work } from "./screens/Work.tsx";
import { ErrorNote, Icon, type IconName } from "./ui.tsx";

export function App() {
	const [authed, setAuthed] = useState<boolean>();
	const [error, setError] = useState<unknown>();
	// Once signed in, the app stays mounted behind the sign-in screen so an expired session loses nothing typed.
	const everAuthed = useRef(false);
	if (authed) everAuthed.current = true;

	const check = useCallback(() => {
		setError(undefined);
		api<{ authenticated: boolean }>("/api/session").then((s) => setAuthed(s.authenticated), setError);
	}, []);

	useEffect(() => {
		setUnauthorizedHandler(() => setAuthed(false));
		check();
	}, [check]);

	useEffect(() => {
		if (authed) return connectEvents();
	}, [authed]);

	if (authed === undefined)
		return <main className="signin">{error ? <ErrorNote error={error} retry={check} /> : <p role="status">Loading…</p>}</main>;

	return (
		<>
			{!authed && (
				<SignIn
					expired={everAuthed.current}
					onSignedIn={() => {
						if (!everAuthed.current) clearCache();
						setAuthed(true);
						refreshAll();
					}}
				/>
			)}
			{everAuthed.current && <Shell hidden={!authed} />}
		</>
	);
}

const tabs: { to: string; key: string; label: string; icon: IconName }[] = [
	{ to: "#/", key: "work", label: "Work", icon: "work" },
	{ to: "#/factory", key: "factory", label: "Factory", icon: "factory" },
	{ to: "#/improve", key: "improve", label: "Improve", icon: "improve" },
	{ to: "#/settings", key: "settings", label: "Settings", icon: "settings" },
];

function Shell({ hidden }: { hidden: boolean }) {
	const route = useRoute();
	const overview = useResource<Overview>("/api/overview", ["task", "factory", "improve"]);
	const online = useOnline();
	const [section = "work", id, sub, runId] = route.parts;
	const active = section === "tasks" ? "work" : section;
	const gates = overview.data?.openGates.length ?? 0;
	const findings = overview.data?.openFindings ?? 0;

	let screen;
	if (section === "tasks" && id && sub === "visits" && runId) screen = <Transcript key={runId} taskId={id} runId={runId} />;
	else if (section === "tasks" && id) screen = <TaskScreen key={id} id={id} />;
	else if (section === "factory") screen = <Factory />;
	else if (section === "improve") screen = <Improve />;
	else if (section === "settings") screen = <Settings />;
	else screen = <Work overview={overview} />;

	useEffect(() => {
		const name = tabs.find((t) => t.key === active)?.label ?? "Work";
		document.title = `${gates ? `(${gates}) ` : ""}${name} · ${overview.data?.name ?? "TinkerWorks"}`;
	}, [active, gates, overview.data?.name]);

	// A task that was not done at the last look and is now has just come off the line.
	const tasks = overview.data?.tasks;
	const lastSeen = useRef<Map<string, string>>(undefined);
	useEffect(() => {
		if (!tasks) return;
		const before = lastSeen.current;
		lastSeen.current = new Map(tasks.map((t) => [t.id, t.status]));
		if (before && tasks.some((t) => t.status === "done" && before.get(t.id) !== "done")) dustFall();
	}, [tasks]);

	return (
		<div className="shell" hidden={hidden}>
			<a
				className="skip"
				href="#main"
				onClick={(event) => {
					event.preventDefault();
					document.getElementById("main")?.focus();
				}}
			>
				Skip to content
			</a>
			<header className="topbar">
				<a className="brand" href="#/">
					<svg className={tasks?.some((t) => t.status === "running") ? "turning" : undefined} viewBox="0 0 24 24" aria-hidden="true">
						<path d="M12 2.5a9.5 9.5 0 1 0 .01 0M12 5.5a6.5 6.5 0 1 0 .01 0M12 10.5a1.5 1.5 0 1 0 .01 0M12 2.5v8M12 13.5v8M2.5 12h8M13.5 12h8M5.3 5.3l5.6 5.6M13.1 13.1l5.6 5.6M18.7 5.3l-5.6 5.6M10.9 13.1l-5.6 5.6" />
					</svg>
					<span>{overview.data?.name ?? "TinkerWorks"}</span>
				</a>
				{!online ? (
					<span className="line-state warn" role="status">
						<Icon name="waiting" /> Reconnecting
					</span>
				) : overview.data ? (
					<span className={`line-state ${overview.data.paused ? "warn" : ""}`}>
						<Icon name={overview.data.paused ? "stop" : "play"} />
						{overview.data.paused ? "Line stopped" : "Line on"}
					</span>
				) : null}
			</header>
			<nav className="nav" aria-label="Main">
				{tabs.map((tab) => {
					const badge = tab.key === "work" ? gates : tab.key === "improve" ? findings : 0;
					return (
						<a key={tab.key} href={tab.to} aria-current={active === tab.key ? "page" : undefined}>
							<Icon name={tab.icon} />
							<span>{tab.label}</span>
							{badge > 0 && (
								<span className="badge">
									{badge}
									<span className="sr-only">{tab.key === "work" ? " open gates" : " open findings"}</span>
								</span>
							)}
						</a>
					);
				})}
			</nav>
			<main id="main" tabIndex={-1}>
				{screen}
			</main>
			<p className="sr-only" aria-live="polite">
				{gates > 0 ? `${gates} ${gates === 1 ? "gate needs" : "gates need"} your answer` : ""}
			</p>
		</div>
	);
}
