/** Whether the machine of a task may go once its work is over. Decided here and nowhere else. */
import type { StageRun } from "../contracts.ts";
import { message } from "../errors.ts";
import type { RunRecord, Store } from "../store.ts";
import type { Host } from "./host.ts";
import { must, workspacePatch } from "./workspace.ts";

/** Notes that the machine holds the only copy of some work. The first reason stays, and nothing takes it back. */
export const strand = (store: Store, taskId: string, why: string) => {
	if (!store.get("run", taskId)?.stranded) store.patch("run", taskId, { stranded: why });
};

/** A visit still "branching" whose branch is gone has copies nobody will merge. Ask before closing it. */
export const strandUnmerged = (store: Store, taskId: string, visits: StageRun[], why = "A part could not merge its own parts") => {
	if (visits.some((visit) => visit.status === "branching")) strand(store, taskId, why);
};

export interface Retirement {
	/** Why the task ends, if there is something to say about it. */
	reason?: string | undefined;
	report: (error: unknown) => void;
	/** Also remove the copies of the last parallel stage, which after a failure may hold the only trace of a part. */
	tidy?: boolean;
	/** A closed engine writes nothing more; the next start does this again. */
	stopped?: () => boolean;
}

/**
 * Takes the work of a task that is over out of its machine and releases it. A machine that holds the only copy stays,
 * and the result says what the task has to report then: `reason`, why, and where the machine is. Can run again after
 * an interruption at any point.
 */
export async function retire(host: Host, taskId: string, { reason, report, tidy, stopped }: Retirement): Promise<string | undefined> {
	const { store } = host;
	const { sandbox, bases, stranded }: Partial<RunRecord> = store.get("run", taskId) ?? {};
	if (!sandbox) return undefined;
	// A release on record: the work was collected before, and the machine may be gone.
	const released = store.get("release", `${sandbox.provider}:${sandbox.id}`);
	if (released?.done) return undefined;
	if (!released) {
		let why = stranded;
		// Before the first stage there is no work to keep.
		if (!why && bases && store.list("stageRun", taskId).length > 0) {
			try {
				await host.savePatch(taskId, await workspacePatch(await host.sandboxEnv(sandbox, []), bases));
			} catch (error) {
				report(error);
				why = `The work could not be collected: ${message(error)}`;
			}
		}
		if (why) return [reason, reason?.includes(why) ? undefined : why, `It is still in the ${sandbox.provider} sandbox ${sandbox.id}`].filter(Boolean).join("\n");
		if (tidy) await must(await host.sandboxEnv(sandbox, []), ["rm", "-rf", `${sandbox.cwd}.branches`], 300).catch(report);
	}
	if (!stopped?.()) await host.releaseSandbox(sandbox).catch(report);
	return undefined;
}
