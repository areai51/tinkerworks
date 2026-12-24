import type { Context } from "@earendil-works/chord/context";
import { defineTask, type PhaseHandler } from "@earendil-works/pi-durable";
import type { Host } from "../host.ts";
import type { ScoreTask } from "../score.ts";
import { abort, finish } from "./finish.ts";
import { answered, gate, gateJudged } from "./gate.ts";
import { fork, join, split, spread } from "./parallel.ts";
import { prepare, route, routed } from "./route.ts";
import type { At, Input, Runtime, State } from "./state.ts";
import type { RunTask, Turn } from "./turn.ts";
import { check, work, worked } from "./work.ts";

export function defineRunTask(host: Host, ScoreTask: ScoreTask): RunTask {
	const turnOf = (input: Input, runtime: Runtime, context: Context): Turn => ({ host, tasks: { RunTask, ScoreTask }, runtime, context, input, ...host.load(input.taskId) });

	const phase =
		<P extends State["phase"]>(handle: (turn: Turn, state: At<P>) => Promise<void>): PhaseHandler<Input, At<P>, State, null, object> =>
		(run, runtime, context) =>
			handle(turnOf(run.input, runtime, context), run.state.checkpoint);

	const RunTask: RunTask = defineTask<Input, State, null>({
		name: "tw.run",
		version: 1,
		initial: () => ({ phase: "prepare", visit: 0, seq: 0 }),
		phases: {
			prepare: phase(prepare),
			route: phase(route),
			routed: phase(routed),
			fork: phase(fork),
			split: phase(split),
			spread: phase(spread),
			join: phase(join),
			work: phase(work),
			worked: phase(worked),
			check: phase(check),
			gate: phase(gate),
			gateJudged: phase(gateJudged),
			answered: phase(answered),
			finish: phase(finish),
		},
		abort: (run, runtime, context) => abort(turnOf(run.input, runtime, context), run.state.checkpoint),
	});
	return RunTask;
}
