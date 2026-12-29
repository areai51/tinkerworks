import type { Session } from "../../../src/contracts.ts";
import { useState } from "react";
import { useAction } from "../action.ts";
import { ApiError, api } from "../api.ts";
import { ErrorNote } from "../ui.tsx";

export function SignIn({ onSignedIn, expired }: { onSignedIn: (session: Session) => void; expired: boolean }) {
	const [token, setToken] = useState("");
	const { busy, error, run } = useAction();
	return (
		<main className="signin">
			<div className="auth">
				<form
					className="card auth-card"
					onSubmit={(event) => {
						event.preventDefault();
						void run("signin", async () => {
							try {
								await api("/api/session", "POST", { token: token.trim() });
							} catch (failure) {
								if (failure instanceof ApiError && failure.status === 401)
									throw new Error("That token was not accepted.");
								throw failure;
							}
							// A server may answer 200 with authenticated: false, so ask.
							const session = await api<Session>("/api/session");
							if (!session.authenticated) throw new Error("That token was not accepted.");
							onSignedIn(session);
						});
					}}
				>
					<p className="eyebrow">TinkerWorks</p>
					<h1>Sign in</h1>
					{expired && <p>Your session ended. Sign in to carry on where you were.</p>}
					<label htmlFor="token">Access token</label>
					<input
						id="token"
						type="password"
						autoComplete="current-password"
						autoFocus
						required
						value={token}
						onChange={(event) => setToken(event.target.value)}
					/>
					<button className="button primary" type="submit" disabled={busy !== undefined || !token.trim()}>
						{busy ? "Signing in…" : "Sign in →"}
					</button>
					<ErrorNote error={error} />
				</form>
			</div>
		</main>
	);
}
