import { parseDocument } from "yaml";
import type { Factory, Finding, FindingKind, ImproveView, Proposal, Validator, ValidatorMode } from "../contracts.ts";
import type { Engine } from "../engine/engine.ts";
import { clip, parseJson } from "../engine/prompts.ts";
import { proveValidator } from "../engine/validators.ts";
import { message, UserError } from "../errors.ts";
import type { FileChange } from "../factory/files.ts";
import { newId, type Store } from "../store.ts";
import { type History, observe, recent, reconcile, stageStats, validatorStats } from "./analyze.ts";
import { draftFiles, draftRequest, evidenceOf, INSTRUCTIONS, readDraft } from "./draft.ts";

const DRAFT_TRIES = 3;
/** Drafts and shadow checks a person has not judged yet. More would only pile up. */
const MAX_UNDECIDED = 3;
/** Findings a new check can help with. The others need a person to change a gate or an existing check. */
const CHECKABLE: FindingKind[] = ["rework", "low-quality", "review-miss", "slow-stage"];
const FOLDER = "x-tinkerworks/validators";

export interface ImproveOptions {
	store: Store;
	engine: Engine;
	factory: () => Factory | undefined;
	/** Paths of all factory files. */
	files: () => string[];
	/** Applies file changes if the factory still loads with them, then reloads it. */
	edit: (changes: FileChange[]) => Promise<unknown>;
	/** Current content of a factory file. */
	read: (path: string) => Promise<string>;
}

export type Improver = ReturnType<typeof createImprover>;

/**
 * The improvement loop: facts -> findings -> a drafted check -> proof on its own examples -> shadow -> a person promotes it.
 * It can only ever add checks that record. Blocking, loosening and removing are left to a person's request.
 */
export function createImprover({ store, engine, factory, files, edit, read }: ImproveOptions) {
	// Nothing drafts across a restart: the model's half-written answer is gone.
	for (const proposal of store.list("proposal")) {
		if (proposal.status !== "drafting") continue;
		// Unless its files made it into the factory just before.
		const adopted = proposal.proof?.goodPassed && proposal.proof.badFailed && factory()?.validators[proposal.slug];
		store.put("proposal", adopted ? { ...proposal, status: "shadow" } : { ...proposal, status: "unproven", error: "Interrupted by a restart. Draft it again." });
	}

	const history = (): History =>
		recent({ tasks: store.list("task"), runs: store.list("stageRun"), checks: store.list("check"), scores: store.list("score"), gates: store.list("gate") });

	const need = (): Factory => {
		const current = factory();
		if (!current) throw new UserError(409, "The factory files have errors. Fix them first.");
		return current;
	};

	const analyze = () => {
		const current = factory();
		if (!current) return;
		for (const finding of reconcile(store.list("finding"), observe(current, history()), Date.now())) store.put("finding", finding);
	};

	const undecided = () => store.list("proposal").filter((proposal) => proposal.status === "drafting" || proposal.status === "shadow");

	const draft = async (proposal: Proposal, finding: Finding, current: Factory) => {
		const patches = await Promise.all(finding.taskIds.slice(0, 3).map((id) => engine.readPatch(id)));
		const say = await engine.converse(current.settings.improveModel, INSTRUCTIONS);
		let request = draftRequest(current, finding, evidenceOf(store, finding), patches);

		for (let attempt = 1; ; attempt++) {
			const answer = parseJson(await say(request));
			if (typeof answer?.impossible === "string") {
				store.put("proposal", { ...proposal, status: "unproven", error: `No reliable check: ${answer.impossible}` });
				return;
			}
			const reading = readDraft(answer, current);
			if ("draft" in reading) {
				const { slug, title, rationale, script, good, bad } = reading.draft;
				proposal = { ...proposal, slug, title, rationale, files: draftFiles(reading.draft) };
				store.put("proposal", proposal);
				const proof = await prove(proposal.id, current, { script, timeoutSeconds: 60, fixtures: { good, bad } });
				proposal = store.put("proposal", { ...proposal, proof });
				if (proof.goodPassed && proof.badFailed) {
					await edit(Object.entries(proposal.files).map(([path, content]) => ({ path: `${FOLDER}/${slug}/${path}`, content, baseHash: null })));
					store.put("proposal", { ...proposal, status: "shadow" });
					return;
				}
				request = `The check did not tell its own examples apart:\n\n${clip(proof.log, 6_000)}\n\nCorrect it and reply with the whole JSON again.`;
			} else {
				request = `That cannot be used: ${reading.problem}. Reply with the whole JSON again.`;
			}
			if (attempt === DRAFT_TRIES) {
				store.put("proposal", { ...proposal, status: "unproven", error: "problem" in reading ? reading.problem : "The check did not tell its own good and bad examples apart." });
				return;
			}
		}
	};

	/** In a sandbox of its own, never in a task's. */
	const prove = async (id: string, current: Factory, validator: Pick<Validator, "script" | "timeoutSeconds" | "fixtures">) => {
		const runner = current.runners[current.workers[current.blueprint.worker]!.runner!]!;
		return engine.withSandbox(`proof-${id}`, runner, (env) => proveValidator(env, validator));
	};

	const running = new Set<Promise<void>>();

	const propose = (findingId: string): Proposal => {
		const current = need();
		const finding = store.get("finding", findingId);
		if (!finding) throw new UserError(404, "There is no such finding");
		if (!CHECKABLE.includes(finding.kind)) throw new UserError(400, "A new check does not help here. Change the gate or the existing check instead.");
		const open = undecided().find((proposal) => proposal.findingId === findingId);
		if (open) throw new UserError(409, "There already is a check for this. Decide on that one first.");
		const proposal = store.put("proposal", {
			id: newId(), findingId, slug: "", title: finding.title, rationale: "", files: {}, status: "drafting", createdAt: Date.now(),
		});
		const work = draft(proposal, finding, current)
			.catch((error: unknown) => {
				store.put("proposal", { ...(store.get("proposal", proposal.id) ?? proposal), status: "unproven", error: message(error) });
			})
			.finally(() => running.delete(work));
		running.add(work);
		return proposal;
	};

	const setMode = async (slug: string, mode: ValidatorMode): Promise<Validator> => {
		if (!need().validators[slug]) throw new UserError(404, "There is no such check");
		const path = `${FOLDER}/${slug}/validator.yaml`;
		const document = parseDocument(await read(path));
		document.set("mode", mode);
		await edit([{ path, content: String(document) }]);
		const proposal = store.list("proposal").findLast((item) => item.slug === slug && ["shadow", "blocking"].includes(item.status));
		if (proposal && mode !== "off") store.put("proposal", { ...proposal, status: mode, decidedAt: Date.now() });
		return need().validators[slug]!;
	};

	const decide = (id: string, from: Proposal["status"][]): Proposal => {
		const proposal = store.get("proposal", id);
		if (!proposal) throw new UserError(404, "There is no such proposal");
		if (!from.includes(proposal.status)) throw new UserError(409, `This proposal is ${proposal.status}`);
		return proposal;
	};

	return {
		analyze,
		propose,
		setMode,

		/** After each finished task: look again, and draft a check for the worst finding that never had one. */
		afterTask() {
			analyze();
			if (engine.paused() || !factory() || undecided().length >= MAX_UNDECIDED) return;
			const tried = new Set(store.list("proposal").map((proposal) => proposal.findingId));
			const next = store
				.list("finding")
				.filter((finding) => finding.status === "open" && CHECKABLE.includes(finding.kind) && !tried.has(finding.id))
				.sort((a, b) => b.severity - a.severity)[0];
			if (next) propose(next.id);
		},

		view(): ImproveView {
			const current = factory();
			const facts = history();
			return {
				stages: current ? stageStats(current, facts) : [],
				validators: current ? validatorStats(current, facts) : [],
				findings: store.list("finding").sort((a, b) => b.severity - a.severity),
				proposals: store.list("proposal").reverse(),
				finishedTasks: store.list("task").filter((task) => task.status === "done" || task.status === "failed").length,
			};
		},

		dismiss(id: string): Finding {
			const finding = store.get("finding", id);
			if (!finding) throw new UserError(404, "There is no such finding");
			return store.put("finding", { ...finding, status: "dismissed" });
		},

		async promote(id: string): Promise<Proposal> {
			const proposal = decide(id, ["shadow"]);
			await setMode(proposal.slug, "blocking");
			return store.get("proposal", id)!;
		},

		async reject(id: string): Promise<Proposal> {
			const proposal = decide(id, ["shadow", "blocking", "unproven"]);
			if (proposal.status !== "unproven" && need().validators[proposal.slug]) {
				const folder = `${FOLDER}/${proposal.slug}/`;
				await edit(files().filter((path) => path.startsWith(folder)).map((path) => ({ path, content: null })));
			}
			return store.put("proposal", { ...proposal, status: "rejected", decidedAt: Date.now() });
		},

		/** Resolves once no draft is being written. */
		idle: async () => {
			while (running.size > 0) await Promise.all(running);
		},
	};
}
