import { useState } from "react";
import type { Me, Session } from "../../../src/contracts.ts";
import { useAction } from "../action.ts";
import { ApiError, api } from "../api.ts";
import { href, replaceRoute } from "../router.ts";
import { ErrorNote } from "../ui.tsx";

interface JoinProps {
	secret: string;
	device: boolean;
	me: Me | undefined;
	onJoined: (session: Session) => void;
}

export function Join({ secret, device, me, onJoined }: JoinProps) {
	const [needsName, setNeedsName] = useState(!device);
	const [name, setName] = useState("");
	const action = useAction();
	const join = async () => {
		try {
			const session = await api<Session>("/api/join", "POST", { secret, name: needsName ? name.trim() : undefined });
			if (!session.me) throw new Error("Could not sign in with this link.");
			onJoined(session);
			replaceRoute(session.me.taskId ? href.task(session.me.taskId) : "#/");
		} catch (error) {
			if (!needsName && error instanceof ApiError && error.status === 400 && /name/i.test(error.message)) setNeedsName(true);
			throw error;
		}
	};
	return (
		<main className="signin">
			<div className="auth">
				<form className="card auth-card" onSubmit={(event) => {
					event.preventDefault();
					void action.run("join", join);
				}}>
					<p className="eyebrow">TinkerWorks</p>
					<h1>{needsName ? "Join the factory" : "Sign in on this device"}</h1>
					{me && <p>You are signed in as {me.name} ({me.role}). Replace this session?</p>}
					{needsName && <>
						<label htmlFor="name">Your name</label>
						<input id="name" autoComplete="name" required value={name} onChange={(e) => setName(e.target.value)} />
					</>}
					<button type="submit" className="button primary" disabled={!!action.busy || (needsName && !name.trim())}>
						{action.busy ? "Signing in…" : me ? "Replace session →" : needsName ? "Join →" : "Sign in →"}
					</button>
					<button type="button" className="button" disabled={!!action.busy}
						onClick={() => replaceRoute(me?.taskId ? href.task(me.taskId) : "#/")}>Cancel</button>
					<ErrorNote error={action.error} />
				</form>
			</div>
		</main>
	);
}
