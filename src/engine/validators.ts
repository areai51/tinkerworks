import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import type { CheckResult, Validator } from "../contracts.ts";
import { run } from "./workspace.ts";

/**
 * Runs a validator on a directory. The script is written fresh from the factory files, outside the workspace, for every
 * run, so work under test cannot have edited it. A check that times out or cannot start is an "error", never a pass.
 */
export async function runValidator(
	env: ExecutionEnv,
	validator: Pick<Validator, "script" | "timeoutSeconds">,
	cwd: string,
): Promise<Pick<CheckResult, "outcome" | "output" | "durationMs">> {
	const started = Date.now();
	try {
		const folder = getOrThrow(await env.createTempDir("tw-check-", BACKGROUND_CONTEXT));
		const script = getOrThrow(await env.joinPath([folder, `${randomUUID()}.sh`], BACKGROUND_CONTEXT));
		try {
			getOrThrow(await env.writeFile(script, validator.script, BACKGROUND_CONTEXT));
			const result = await run(env, ["sh", script], { cwd, timeout: validator.timeoutSeconds });
			// 126 and 127: the script, or something it calls, could not run.
			const broken = result.timedOut || result.exitCode === 126 || result.exitCode === 127;
			return {
				outcome: result.exitCode === 0 ? "pass" : broken ? "error" : "fail",
				output: result.timedOut ? `${result.output}\nTimed out after ${validator.timeoutSeconds} s` : result.output,
				durationMs: Date.now() - started,
			};
		} finally {
			await env.remove(folder, { recursive: true, force: true }, BACKGROUND_CONTEXT);
		}
	} catch (error) {
		return { outcome: "error", output: String(error), durationMs: Date.now() - started };
	}
}

/** Runs a validator against its own good and bad examples, each twice: a check that flips is not a check. */
export async function proveValidator(
	env: ExecutionEnv,
	validator: Pick<Validator, "script" | "timeoutSeconds" | "fixtures">,
): Promise<{ goodPassed: boolean; badFailed: boolean; log: string }> {
	const log: string[] = [];
	const behaves = async (kind: "good" | "bad", expected: CheckResult["outcome"]) => {
		const files = Object.entries(validator.fixtures[kind]);
		if (files.length === 0) {
			log.push(`${kind}: there are no example files`);
			return false;
		}
		const folder = getOrThrow(await env.createTempDir(`tw-${kind}-`, BACKGROUND_CONTEXT));
		try {
			for (const [path, content] of files) {
				const target = getOrThrow(await env.joinPath([folder, path], BACKGROUND_CONTEXT));
				const parent = getOrThrow(await env.joinPath([target, ".."], BACKGROUND_CONTEXT));
				getOrThrow(await env.createDir(parent, { recursive: true }, BACKGROUND_CONTEXT));
				getOrThrow(await env.writeFile(target, content, BACKGROUND_CONTEXT));
			}
			let steady = true;
			for (const attempt of [1, 2]) {
				const result = await runValidator(env, validator, folder);
				log.push(`${kind}, run ${attempt}: ${result.outcome} (expected ${expected})\n${result.output}`.trim());
				steady &&= result.outcome === expected;
			}
			return steady;
		} finally {
			await env.remove(folder, { recursive: true, force: true }, BACKGROUND_CONTEXT);
		}
	};
	const goodPassed = await behaves("good", "pass");
	const badFailed = await behaves("bad", "fail");
	return { goodPassed, badFailed, log: log.join("\n\n") };
}
