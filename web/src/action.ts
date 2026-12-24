import { useState } from "react";
import { api } from "./api.ts";
import { refreshAll } from "./live.ts";

/** Run a write, tracking that it is in flight and why it failed. */
export function useAction() {
	const [busy, setBusy] = useState<string>();
	const [error, setError] = useState<unknown>();
	const run = async (name: string, work: () => Promise<unknown>) => {
		setBusy(name);
		setError(undefined);
		try {
			await work();
		} catch (failure) {
			setError(failure);
		} finally {
			setBusy(undefined);
		}
	};
	/** The plain write: POST, then refetch what is on screen. */
	const post = (name: string, path: string, body?: unknown) =>
		run(name, async () => {
			await api(path, "POST", body);
			refreshAll();
		});
	return { busy, error, run, post };
}
