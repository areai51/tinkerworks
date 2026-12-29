import { useAction } from "./action.ts";
import { can, forgetDrafts, getMe, setMe } from "./me.ts";
import { Join } from "./screens/Join.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Me, Overview, Session } from "../../src/contracts.ts";
import { api, setUnauthorizedHandler } from "./api.ts";
import { dustFall } from "./dust.ts";
import { clearCache, connectEvents, useOnline, useResource } from "./live.ts";
import { href, replaceRoute, useRoute } from "./router.ts";
import { Factory } from "./screens/Factory.tsx";
import { Improve } from "./screens/Improve.tsx";
import { Settings } from "./screens/Settings.tsx";
import { SignIn } from "./screens/SignIn.tsx";
import { TaskScreen } from "./screens/Task.tsx";
import { Transcript } from "./screens/Transcript.tsx";
import { Work } from "./screens/Work.tsx";
import { ErrorNote, Icon, type IconName } from "./ui.tsx";

export function App() {
	const [session, setSession] = useState<Session>();
	const [error, setError] = useState<unknown>();
	const [expired, setExpired] = useState(false);
	const request = useRef(0);
	const route = useRoute();
	const apply = useCallback((next: Session) => {
		request.current++;
		const before = getMe();
		if (before?.id !== next.me?.id || before?.taskId !== next.me?.taskId || before?.role !== next.me?.role) clearCache();
		if (before && !next.me) setExpired(true);
		setMe(next.me);
		setSession(next);
		setError(undefined);
	}, []);
	const check = useCallback(() => {
		const ticket = ++request.current;
		api<Session>("/api/session").then(
			(next) => { if (ticket === request.current) apply(next); },
			(reason) => { if (ticket === request.current) setError(reason); },
		);
	}, [apply]);
	useEffect(() => {
		setUnauthorizedHandler(check);
		check();
		return () => setUnauthorizedHandler(() => {});
	}, [check]);
	const me = session?.me;
	useEffect(() => {
		if (me) return connectEvents(check);
	}, [me?.id, me?.taskId, me?.role, check]);

	const [section, id] = route.parts;
	const joining = section === "join" && id;
	useEffect(() => {
		if (!joining && me?.taskId && (section !== "tasks" || id !== me.taskId)) replaceRoute(href.task(me.taskId));
	}, [joining, section, id, me?.taskId]);

	if (!session) return <Splash error={error} onRetry={check} />;
	if (joining) return <Join key={id} secret={joining} device={route.query.get("device") === "1"} me={me} onJoined={apply} />;
	if (!me) return <SignIn onSignedIn={apply} expired={expired} />;
	return <Shell key={me.id + ":" + me.role} me={me} onSignedOut={() => {
		apply({ authenticated: false });
		forgetDrafts();
		setExpired(false);
		replaceRoute("#/");
	}} />;
}

function Splash({ error, onRetry }: { error: unknown; onRetry: () => void }) {
	return (
		<main className="splash">
			<div className="splash-card">
				<h1 className="splash-word">TinkerWorks</h1>
				<p className="splash-line">A software factory, well tended.</p>
				{error ? (
					<ErrorNote error={error} retry={onRetry} />
				) : (
					<p className="splash-status" role="status">
						<span className="splash-dots" aria-hidden="true">
							<i />
							<i />
							<i />
						</span>
						Loading…
					</p>
				)}
			</div>
		</main>
	);
}

const tabs: { to: string; key: string; label: string; icon: IconName }[] = [
	{ to: "#/", key: "work", label: "Work", icon: "work" },
	{ to: "#/factory", key: "factory", label: "Factory", icon: "factory" },
	{ to: "#/improve", key: "improve", label: "Improve", icon: "improve" },
	{ to: "#/settings", key: "settings", label: "Settings", icon: "settings" },
];

function Shell({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
	const route = useRoute();
	const overview = useResource<Overview>("/api/overview", ["task", "factory", "improve"]);
	const online = useOnline();
	const logout = useAction();
	const [section = "work", id, sub, runId] = route.parts;
	const active = section === "tasks" ? "work" : section;
	const gates = overview.data?.openGates.length ?? 0;
	const findings = overview.data?.openFindings ?? 0;

	let screen;
	if (me.taskId && (section !== "tasks" || id !== me.taskId)) screen = <TaskScreen key={me.taskId} id={me.taskId} />;
	else if (section === "tasks" && id && sub === "visits" && runId) screen = <Transcript key={runId} taskId={id} runId={runId} />;
	else if (section === "tasks" && id) screen = <TaskScreen key={id} id={id} />;
	else if (section === "factory") screen = <Factory />;
	else if (section === "improve") screen = <Improve />;
	else if (section === "settings" && can("owner")) screen = <Settings />;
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
		<div className={me.taskId ? "shell scoped" : "shell"}>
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
				<a className="brand" href={me.taskId ? href.task(me.taskId) : "#/"}>
					<span className={tasks?.some((t) => t.status === "running") ? "brand-mark turning" : "brand-mark"} aria-hidden="true">
						<img src="/logo-mark.png" alt="" width={180} height={261} />
					</span>
					<span className="brand-name">{overview.data?.name ?? "TinkerWorks"}</span>
				</a>
				{!me.taskId && (
					<nav className="nav" aria-label="Main">
						{tabs.filter((tab) => tab.key !== "settings" || can("owner")).map((tab) => {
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
				)}
				<div className="topbar-end">
					{!online ? (
						<span className="line-state warn" role="status">
							<Icon name="waiting" /> Reconnecting
						</span>
					) : !me.taskId && overview.data ? (
						<span className={`line-state ${overview.data.paused ? "warn" : ""}`}>
							<Icon name={overview.data.paused ? "stop" : "play"} />
							{overview.data.paused ? "Line stopped" : "Line on"}
						</span>
					) : null}
					<div className="account">
						<span className="account-name">{me.name}</span>
						<span className="account-role">{me.role}</span>
						<button className="button account-signout" type="button" disabled={!!logout.busy} onClick={() =>
							void logout.run("logout", async () => {
								await api("/api/session", "DELETE");
								onSignedOut();
							})
						}>Sign out</button>
					</div>
				</div>
			</header>
			<main id="main" tabIndex={-1}>
				<ErrorNote error={logout.error} />
				{screen}
			</main>
			<p className="sr-only" aria-live="polite">
				{gates > 0 ? `${gates} ${gates === 1 ? "gate needs" : "gates need"} your answer` : ""}
			</p>
		</div>
	);
}
