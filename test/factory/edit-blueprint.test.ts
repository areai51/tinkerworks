import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { BlueprintDraft, Factory } from "../../src/contracts.ts";
import { UserError } from "../../src/errors.ts";
import { blueprintChanges, checkBlueprint } from "../../src/factory/edit-blueprint.ts";
import { ConflictError, writeFactoryFiles } from "../../src/factory/files.ts";
import { begin as beginDraft } from "../../web/src/screens/canvas/draft.ts";
import { loadFactory } from "../../src/factory/load.ts";
import { tempDir } from "./helpers.ts";

const read = (root: string, path: string) => readFile(join(root, path), "utf8");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function example(): Promise<string> {
	const root = join(await tempDir(), "factory");
	await cp(new URL("../../factory", import.meta.url), root, { recursive: true });
	return root;
}

async function load(root: string): Promise<Factory> {
	const { factory, issues } = await loadFactory(root);
	assert.ok(factory, JSON.stringify(issues));
	return factory;
}

// The browser's own draft, through JSON like it is sent.
const begin = (factory: Factory): BlueprintDraft => JSON.parse(JSON.stringify(beginDraft(factory)));

// biome-ignore lint: tests reach into draft shapes
const stage = (draft: BlueprintDraft, name: string): any => draft.stages.find((item) => item.name === name);

describe("editing the blueprint", { concurrency: true }, () => {
	it("makes no changes for an unchanged draft", async () => {
		const root = await example();
		const factory = await load(root);
		assert.deepEqual(await blueprintChanges(root, factory, begin(factory)), []);
		assert.deepEqual(await checkBlueprint(root, []), { issues: [], changes: [] });
	});

	it("edits fields and keeps comments, quoting and everything else", async () => {
		const root = await example();
		const factory = await load(root);
		const draft = begin(factory);
		stage(draft, "plan").displayName = "Planning";
		stage(draft, "plan").gates[0].outputs = "'approve' to build it, or edit the plan";
		const changes = await blueprintChanges(root, factory, draft);
		assert.equal(changes.length, 1);
		const yaml = changes[0]!.content!;
		assert.equal(changes[0]!.path, "factory.yaml");
		assert.match(yaml, /displayName: Planning/);
		assert.match(yaml, /description: Plans, builds and reviews changes/);
		assert.match(yaml, /schemaVersion: "0\.2\.0"/);
		assert.match(yaml, /# Quoted words become buttons\./);
		assert.match(yaml, /# The planner cuts the work into parts/);
		assert.match(yaml, /repositories: \[\]/);
		assert.match(yaml, /maxActiveTasks: 2/);
		const { result } = await writeFactoryFiles(root, changes);
		assert.equal(result.factory!.blueprint.stages.plan!.displayName, "Planning");
		assert.equal(result.factory!.blueprint.stages.plan!.gates[0]!.outputs, "'approve' to build it, or edit the plan");
	});

	it("writes prompt edits in place and creates and deletes prompt files", async () => {
		const root = await example();
		const factory = await load(root);
		const originalPlan = await read(root, "stages/plan.md");

		// A unique file is edited in place.
		let draft = begin(factory);
		stage(draft, "plan").prompt = "Plan it differently.";
		let changes = await blueprintChanges(root, factory, draft);
		assert.deepEqual(changes, [{ path: "stages/plan.md", content: "Plan it differently.", baseHash: hash(originalPlan), baseRevision: factory.revision }]);
		const applied = await writeFactoryFiles(root, changes);
		assert.equal(applied.result.factory!.blueprint.stages.plan!.prompt, "Plan it differently.");
		assert.equal(await read(root, "stages/plan.md"), "Plan it differently.");

		// A new leaf gets its own file and never overwrites an unrelated one.
		await writeFile(join(root, "stages/ship.md"), "Someone else's file.");
		const next = await load(root);
		draft = begin(next);
		draft.stages.push({ name: "ship", worker: "foreman", prompt: "Ship it.", gates: [], to: [{ stage: "end" }] });
		stage(draft, "handoff").to.push({ stage: "ship", when: "The work is ready to ship." });
		changes = await blueprintChanges(root, next, draft);
		const created = changes.find((change) => change.path === "stages/ship-2.md");
		assert.ok(created, changes.map((change) => change.path).join(", "));
		assert.equal(created!.content, "Ship it.");
		assert.equal(created!.baseHash, null);
		assert.equal(await read(root, "stages/ship.md"), "Someone else's file.");
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		assert.deepEqual(checked.changes.find((change) => change.path === "stages/ship-2.md"), { path: "stages/ship-2.md", kind: "create" });

		// Removing a stage removes its prompt file.
		draft = begin(next);
		draft.stages = draft.stages.filter((item) => item.name !== "handoff");
		stage(draft, "review").to = [
			{ stage: "build", when: "The verdict is changes needed." },
			{ stage: "end", when: "The verdict is approved." },
		];
		changes = await blueprintChanges(root, next, draft);
		const deleted = changes.find((change) => change.path === "stages/handoff.md");
		assert.ok(deleted);
		assert.equal(deleted!.content, null);
		assert.equal(deleted!.baseHash, hash(await read(root, "stages/handoff.md")));
		const checkRemoved = await checkBlueprint(root, changes);
		assert.ok(!checkRemoved.issues.some((issue) => issue.severity === "error"), JSON.stringify(checkRemoved.issues));
		const removed = await writeFactoryFiles(root, changes);
		assert.equal(removed.result.factory!.blueprint.stages.handoff, undefined);
		await assert.rejects(read(root, "stages/handoff.md"));
	});

	it("writes a new file when two stages share a prompt file, and keeps shared files", async () => {
		const root = await example();
		// Make review share plan's prompt file.
		const manifest = await read(root, "factory.yaml");
		await writeFile(join(root, "factory.yaml"), manifest.replace("file: stages/review.md", "file: stages/plan.md"));
		await rm(join(root, "stages/review.md"));
		const factory = await load(root);
		const planBefore = await read(root, "stages/plan.md");

		let draft = begin(factory);
		stage(draft, "review").prompt = "Review it differently.";
		let changes = await blueprintChanges(root, factory, draft);
		assert.equal(changes.some((change) => change.path === "stages/plan.md"), false);
		const created = changes.find((change) => change.path === "stages/review.md");
		assert.ok(created, changes.map((change) => change.path).join(", "));
		assert.equal(created!.content, "Review it differently.");
		assert.equal(created!.baseHash, null);
		assert.equal(await read(root, "stages/plan.md"), planBefore);
		assert.match(changes.find((change) => change.path === "factory.yaml")!.content!, /file: stages\/review\.md/);

		// Removing one of two stages sharing a file does not delete the file.
		draft = begin(factory);
		draft.stages = draft.stages.filter((item) => item.name !== "review");
		stage(draft, "build").to = [{ stage: "handoff" }];
		changes = await blueprintChanges(root, factory, draft);
		assert.equal(changes.some((change) => change.path === "stages/plan.md"), false);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
	});

	it("leaves prompt files outside stages alone and creates a stage file for the new prompt", async () => {
		const root = await example();
		const skill = "skills/verify-changes/SKILL.md";
		const manifest = await read(root, "factory.yaml");
		const skillBefore = await read(root, skill);
		await writeFile(join(root, "factory.yaml"), manifest.replace("file: stages/review.md", `file: ${skill}`));
		await rm(join(root, "stages/review.md"));
		const factory = await load(root);

		const draft = begin(factory);
		stage(draft, "review").prompt = "Review it like this.";
		const changes = await blueprintChanges(root, factory, draft);
		assert.equal(changes.some((change) => change.path === skill), false);
		const created = changes.find((change) => change.path === "stages/review.md");
		assert.ok(created, changes.map((change) => change.path).join(", "));
		assert.equal(created!.content, "Review it like this.");
		assert.equal(created!.baseHash, null);
		assert.match(changes.find((change) => change.path === "factory.yaml")!.content!, /file: stages\/review\.md/);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));

		// Removing a stage that points at a skill must not delete the skill.
		const remove = begin(factory);
		remove.stages = remove.stages.filter((item) => item.name !== "review");
		stage(remove, "build").to = [{ stage: "handoff" }];
		const removal = await blueprintChanges(root, factory, remove);
		assert.equal(removal.some((change) => change.path === skill), false);
		assert.ok(removal.some((change) => change.path === "factory.yaml"));

		await writeFactoryFiles(root, changes);
		assert.equal(await read(root, skill), skillBefore);
		assert.equal(await read(root, "stages/review.md"), "Review it like this.");
	});

	it("keeps route nodes with comments and x- keys through edits, reordering and renames", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		const plain = `      to:
        - stage: build
          when: The verdict is changes needed.
        - stage: handoff
          when: The verdict is approved.`;
		const decorated = `      to:
        # keep first edge
        - stage: build
          when: The verdict is changes needed.
          x-edge: build-edge
        # keep second edge
        - stage: handoff
          when: The verdict is approved.
          x-edge: handoff-edge`;
		assert.ok(manifest.includes(plain));
		await writeFile(join(root, "factory.yaml"), manifest.replace(plain, decorated));
		const factory = await load(root);
		const draft = begin(factory);
		const [toBuild, toHandoff] = stage(draft, "review").to;
		stage(draft, "review").to = [
			{ ...toHandoff, when: "Handoff condition changed." },
			{ ...toBuild, when: "Build condition changed." },
		];
		stage(draft, "handoff").name = "finish";
		const changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const block = yaml.slice(yaml.indexOf("    review:"), yaml.indexOf("    finish:"));
		assert.ok(block.indexOf("stage: finish") < block.indexOf("stage: build"), block);
		assert.match(block, /# keep second edge\s+- stage: finish\s+when: Handoff condition changed\.\s+x-edge: handoff-edge/);
		assert.match(block, /# keep first edge\s+- stage: build\s+when: Build condition changed\.\s+x-edge: build-edge/);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		const { result } = await writeFactoryFiles(root, changes);
		assert.deepEqual(result.factory!.blueprint.stages.review!.to, [
			{ stage: "finish", when: "Handoff condition changed." },
			{ stage: "build", when: "Build condition changed." },
		]);
	});

	it("keeps gate nodes with comments and x- keys through edits, reordering and renames", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		const plain = `      gates:
        approve-plan:
          when: The plan is risky - it changes a database schema, a public API, authentication, payments, deployment, or deletes data.
          prompt: This plan is risky. Should it be built as written?
          # Quoted words become buttons.
          outputs: "'approve' to build it, or what to change in the plan"`;
		const decorated = `      gates:
        # keep approve gate
        approve-plan:
          when: The plan is risky - it changes a database schema, a public API, authentication, payments, deployment, or deletes data.
          prompt: This plan is risky. Should it be built as written?
          # Quoted words become buttons.
          outputs: "'approve' to build it, or what to change in the plan"
          x-gate: approve
        # keep check gate
        check:
          prompt: Is it checked?
          outputs: "'ok' to continue"
          x-gate: check`;
		assert.ok(manifest.includes(plain));
		await writeFile(join(root, "factory.yaml"), manifest.replace(plain, decorated));
		const factory = await load(root);
		const draft = begin(factory);
		const [approve, check] = stage(draft, "plan").gates;
		stage(draft, "plan").gates = [
			{ ...check, outputs: "changed check outputs" },
			{ ...approve, name: "approve" },
		];
		const changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const block = yaml.slice(yaml.indexOf("      gates:", yaml.indexOf("    plan:")), yaml.indexOf("      to:", yaml.indexOf("    plan:")));
		assert.ok(block.indexOf("# keep check gate") < block.indexOf("# keep approve gate"), block);
		assert.match(block, /# keep check gate\s+check:/);
		assert.match(block, /x-gate: check/);
		assert.match(block, /outputs: "?changed check outputs"?/);
		assert.match(block, /# keep approve gate\s+approve:/);
		assert.match(block, /x-gate: approve/);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		const { result } = await writeFactoryFiles(root, changes);
		assert.deepEqual(result.factory!.blueprint.stages.plan!.gates.map((gate) => gate.name), ["check", "approve"]);
		assert.equal(result.factory!.blueprint.stages.plan!.gates[0]!.outputs, "changed check outputs");
		assert.equal(result.factory!.blueprint.stages.plan!.gates[1]!.outputs, "'approve' to build it, or what to change in the plan");
	});

	it("gives a new gate a fresh node instead of a deleted gate's extension", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		const plain = `      gates:
        accept:
          prompt: Is this work finished?
          outputs: "'accept' to finish, or what still needs to change"`;
		const decorated = `      gates:
        # keep accept gate
        accept:
          prompt: Is this work finished?
          outputs: "'accept' to finish, or what still needs to change"
          x-gate: accept`;
		assert.ok(manifest.includes(plain));
		await writeFile(join(root, "factory.yaml"), manifest.replace(plain, decorated));
		const factory = await load(root);
		const draft = begin(factory);
		stage(draft, "handoff").gates = [{ name: "ship", prompt: "Is this ready to ship?", outputs: "'ship' to finish" }];
		const changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const block = yaml.slice(yaml.indexOf("    handoff:"));
		assert.match(block, /ship:/);
		assert.doesNotMatch(block, /x-gate: accept/);
		assert.doesNotMatch(block, /# keep accept gate/);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
	});

	it("keeps unchanged conditional routes when another condition changes and moves", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		const plain = `      to:
        - stage: build
          when: The plan was approved, or it was not risky enough to need approval.
        - stage: plan
          when: The person asked for changes to the plan.`;
		const decorated = `      to:
        # keep A
        - stage: build
          when: Condition A.
          x-edge: a
        # keep B
        - stage: build
          when: Condition B.
          x-edge: b`;
		assert.ok(manifest.includes(plain));
		await writeFile(join(root, "factory.yaml"), manifest.replace(plain, decorated));
		const factory = await load(root);
		const draft = begin(factory);
		stage(draft, "plan").to = [
			{ ...stage(draft, "plan").to[1], when: "Condition C." },
			stage(draft, "plan").to[0],
		];
		const changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const block = yaml.slice(yaml.indexOf("    plan:"), yaml.indexOf("    build:", yaml.indexOf("    plan:")));
		assert.ok(block.indexOf("Condition C.") < block.indexOf("Condition A."), block);
		assert.match(block, /# keep B\s+- stage: build\s+when: Condition C\.\s+x-edge: b/);
		assert.match(block, /# keep A\s+- stage: build\s+when: Condition A\.\s+x-edge: a/);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
	});

	it("never hands a removed route's or gate's notes to its replacement, and keeps them through a rename with edits", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		await writeFile(
			join(root, "factory.yaml"),
			manifest
				.replace("          when: The verdict is changes needed.", "          when: The verdict is changes needed.\n          x-edge: old-route")
				.replace("          prompt: Is this work finished?", "          x-gate: old-gate\n          prompt: Is this work finished?"),
		);
		const factory = await load(root);
		const yamlOf = async (draft: BlueprintDraft) => (await blueprintChanges(root, factory, draft)).find((change) => change.path === "factory.yaml")!.content!;

		const replaced = begin(factory);
		const [toBuild, toHandoff] = stage(replaced, "review").to;
		stage(replaced, "review").to = [{ stage: toBuild.stage, when: "A new condition." }, toHandoff];
		const { was: _, ...accept } = stage(replaced, "handoff").gates[0];
		stage(replaced, "handoff").gates = [{ ...accept, name: "ship" }];
		const fresh = await yamlOf(replaced);
		assert.match(fresh, /A new condition\./);
		assert.doesNotMatch(fresh, /x-edge: old-route|x-gate: old-gate/);

		const edited = begin(factory);
		stage(edited, "review").to[0].stage = "plan";
		Object.assign(stage(edited, "handoff").gates[0], { name: "ship", prompt: "Ship it?" });
		const kept = await yamlOf(edited);
		assert.match(kept, /- stage: plan\s+when: The verdict is changes needed\.\s+x-edge: old-route/);
		assert.match(kept, /ship:\s+x-gate: old-gate\s+prompt: Ship it\?/);
	});

	it("tells routes and gates apart even when the list looks the same as before", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		await writeFile(
			join(root, "factory.yaml"),
			manifest
				.replace("        - stage: handoff\n          when: The verdict is approved.", "        - stage: build\n          when: The verdict is approved.\n          x-edge: second\n        - stage: handoff\n          when: Otherwise.")
				.replace("          when: The verdict is changes needed.", "          when: The verdict is changes needed.\n          x-edge: first")
				.replace("          prompt: Is this work finished?", "          x-gate: old-gate\n          prompt: Is this work finished?"),
		);
		const factory = await load(root);
		const draft = begin(factory);
		const [first, second, other] = stage(draft, "review").to;
		stage(draft, "review").to = [{ ...second, when: first.when }, { ...first, when: second.when }, other];
		const { was: _, ...accept } = stage(draft, "handoff").gates[0];
		stage(draft, "handoff").gates = [accept];
		const yaml = (await blueprintChanges(root, factory, draft)).find((change) => change.path === "factory.yaml")!.content!;
		assert.match(yaml, /when: The verdict is changes needed\.\s+x-edge: second/);
		assert.match(yaml, /when: The verdict is approved\.\s+x-edge: first/);
		assert.doesNotMatch(yaml, /x-gate: old-gate/, "a gate made anew under an old name is a new gate");
	});

	it("treats routes and gates as new when every one of them was made anew", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		await writeFile(
			join(root, "factory.yaml"),
			manifest
				.replace("          when: The verdict is changes needed.", "          when: The verdict is changes needed.\n          x-edge: old-route")
				.replace("          prompt: Is this work finished?", "          x-gate: old-gate\n          prompt: Is this work finished?"),
		);
		const factory = await load(root);
		const draft = begin(factory);
		const anew = (items: any[]) => items.map(({ was: _, ...item }) => item);
		draft.start = anew(draft.start);
		for (const item of draft.stages as any[]) {
			delete item.was;
			item.to = anew(item.to);
			item.gates = anew(item.gates);
			if (item.start) item.start = anew(item.start);
		}
		const yaml = (await blueprintChanges(root, factory, draft)).find((change) => change.path === "factory.yaml")!.content!;
		assert.doesNotMatch(yaml, /x-edge: old-route|x-gate: old-gate/);
	});

	it("keeps the comments beside an alias it writes out", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		await writeFile(
			join(root, "factory.yaml"),
			manifest
				.replace("      prompt:\n        file: stages/plan.md", "      prompt: &shared\n        file: stages/plan.md")
				.replace("      prompt:\n        file: stages/review.md", "      prompt: *shared # reviewed the way it was planned"),
		);
		const factory = await load(root);
		const draft = begin(factory);
		stage(draft, "build").displayName = "Building";
		const yaml = (await blueprintChanges(root, factory, draft)).find((change) => change.path === "factory.yaml")!.content!;
		assert.match(yaml, /# reviewed the way it was planned/);
	});

	it("owns aliased prompt and gate mappings per stage", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		const planPrompt = `      prompt:\n        file: stages/plan.md`;
		const reviewPrompt = `      prompt:\n        file: stages/review.md`;
		const planGates = manifest.slice(manifest.indexOf("      gates:"), manifest.indexOf("      to:", manifest.indexOf("    plan:")));
		const handoffGates = manifest.slice(manifest.indexOf("      gates:", manifest.indexOf("    handoff:")), manifest.indexOf("      to:", manifest.indexOf("    handoff:")));
		assert.ok(planGates.startsWith("      gates:\n") && handoffGates.startsWith("      gates:\n"));
		const anchored = manifest
			.replace(planPrompt, `      prompt: &shared-prompt\n        file: stages/plan.md`)
			.replace(reviewPrompt, `      prompt: *shared-prompt`)
			.replace(planGates, planGates.replace("      gates:\n", "      gates: &shared-gates\n"))
			.replace(handoffGates, "      gates: *shared-gates\n");
		await writeFile(join(root, "factory.yaml"), anchored);
		await rm(join(root, "stages/review.md"));
		const factory = await load(root);
		const planBefore = await read(root, "stages/plan.md");

		let draft = begin(factory);
		stage(draft, "plan").prompt = "Plan only.";
		const planGate = stage(draft, "plan").gates[0];
		stage(draft, "plan").gates = [{ ...planGate, outputs: "plan only outputs" }];
		let changes = await blueprintChanges(root, factory, draft);
		const created = changes.find((change) => change.path === "stages/plan-2.md");
		assert.ok(created, changes.map((change) => change.path).join(", "));
		assert.equal(created!.content, "Plan only.");
		assert.equal(changes.some((change) => change.path === "stages/plan.md"), false);
		let yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		assert.match(yaml, /file: stages\/plan-2\.md/);
		assert.match(yaml, /file: stages\/plan\.md/);
		let checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		const applied = await writeFactoryFiles(root, changes);
		assert.equal(applied.result.factory!.blueprint.stages.plan!.prompt, "Plan only.");
		assert.equal(applied.result.factory!.blueprint.stages.review!.prompt, planBefore.trim());
		assert.equal(applied.result.factory!.blueprint.stages.handoff!.gates[0]!.outputs, "'approve' to build it, or what to change in the plan");

		const other = await example();
		const otherManifest = await read(other, "factory.yaml");
		await writeFile(
			join(other, "factory.yaml"),
			otherManifest
				.replace(`      prompt:\n        file: stages/plan.md`, `      prompt: &shared-prompt\n        file: stages/plan.md`)
				.replace(`      prompt:\n        file: stages/review.md`, `      prompt: *shared-prompt`),
		);
		await rm(join(other, "stages/review.md"));
		const again = await load(other);
		const otherPlan = await read(other, "stages/plan.md");
		draft = begin(again);
		stage(draft, "review").prompt = "Review only.";
		changes = await blueprintChanges(other, again, draft);
		assert.equal(changes.some((change) => change.path === "stages/plan.md"), false);
		const reviewCreated = changes.find((change) => change.path === "stages/review.md");
		assert.ok(reviewCreated, changes.map((change) => change.path).join(", "));
		assert.equal(reviewCreated!.content, "Review only.");
		yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		assert.doesNotMatch(yaml, /[&*]shared-prompt/);
		assert.match(yaml, /file: stages\/plan\.md/);
		assert.match(yaml, /file: stages\/review\.md/);
		checked = await checkBlueprint(other, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));

		await writeFactoryFiles(other, changes);
		const final = await load(other);
		assert.equal(final.blueprint.stages.plan!.prompt, otherPlan.trim());
		assert.equal(final.blueprint.stages.review!.prompt, "Review only.");
	});

	it("saves when the stage that defines a shared mapping moves behind its user or goes away", async () => {
		const root = await example();
		const manifest = await read(root, "factory.yaml");
		await writeFile(
			join(root, "factory.yaml"),
			manifest
				.replace("      prompt:\n        file: stages/plan.md", "      prompt: &shared\n        file: stages/plan.md")
				.replace("      prompt:\n        file: stages/review.md", "      prompt: *shared"),
		);
		const factory = await load(root);
		const shared = (await read(root, "stages/plan.md")).trim();
		const draft = begin(factory);
		draft.stages = [...draft.stages.filter((item) => item.name !== "plan"), stage(draft, "plan")];
		const changes = await blueprintChanges(root, factory, draft);
		assert.equal(changes.some((change) => change.path === "stages/plan.md"), false);
		const { factory: saved } = (await writeFactoryFiles(root, changes)).result;
		assert.equal(saved!.blueprint.stages.review!.prompt, shared);
		assert.equal(saved!.blueprint.stages.plan!.prompt, shared);
	});

	it("renames a scope across edges, scores, automations, validators and children", async () => {
		const root = await example();
		const automation = "automations/weekly-dependency-check/automation.md";
		const original = await read(root, automation);
		await writeFile(join(root, automation), original.replace(/^---\n/, "---\nstage: build\n"));
		const factory = await load(root);
		const draft = begin(factory);
		const build = stage(draft, "build");
		build.name = "batch"; // Edges and the child's parent still say "build".
		const changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		assert.match(yaml, /^\s{4}batch:/m);
		assert.doesNotMatch(yaml, /^\s{4}build:/m);
		assert.match(yaml, /stage: batch/);
		assert.match(yaml, /# The planner cuts the work into parts/);
		const scorer = changes.find((change) => change.path === "scorers/change-quality/scorer.md")!.content!;
		assert.match(scorer, /stages: \[batch\]/);
		const updatedAutomation = changes.find((change) => change.path === automation)!.content!;
		assert.match(updatedAutomation, /stage: batch/);
		assert.match(updatedAutomation, /displayName: Weekly dependency check/);
		for (const name of ["no-committed-secrets", "no-placeholder-code"]) {
			const file = changes.find((change) => change.path === `x-tinkerworks/validators/${name}/validator.yaml`)!.content!;
			assert.match(file, /stages: \[code,\s*batch\]/);
			assert.match(file, /# After each part/);
		}
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		const { result } = await writeFactoryFiles(root, changes);
		const next = result.factory!;
		assert.equal(next.blueprint.stages.build, undefined);
		assert.equal(next.blueprint.stages.batch?.parallel?.mode, "split");
		assert.equal(next.blueprint.stages.code?.parent, "batch");
		assert.deepEqual(next.blueprint.stages.plan?.to.map((edge) => edge.stage), ["batch", "plan"]);
		assert.deepEqual(next.scorers["change-quality"]!.stages, ["batch"]);
		assert.deepEqual(next.validators["no-committed-secrets"]!.stages, ["code", "batch"]);
		assert.equal(next.automations["weekly-dependency-check"]!.stage, "batch");
	});

	it("renames a child stage in a scope's start edge and in validators", async () => {
		const root = await example();
		const factory = await load(root);
		const draft = begin(factory);
		stage(draft, "code").name = "implement";
		const changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const buildStart = yaml.slice(yaml.indexOf("    build:"), yaml.indexOf("    review:"));
		assert.match(buildStart, /start:\n\s+to: implement/);
		for (const name of ["no-committed-secrets", "no-placeholder-code"]) {
			const file = changes.find((change) => change.path === `x-tinkerworks/validators/${name}/validator.yaml`)!.content!;
			assert.match(file, /stages: \[implement,\s*build\]/);
		}
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		const { result } = await writeFactoryFiles(root, changes);
		assert.deepEqual(result.factory!.blueprint.stages.build?.start?.map((edge) => edge.stage), ["implement"]);
		assert.equal(result.factory!.blueprint.stages.implement?.parent, "build");
	});

	it("writes routes in order and uses a string for one unconditional edge", async () => {
		const root = await example();
		const factory = await load(root);
		let draft = begin(factory);
		const plan = stage(draft, "plan");
		plan.to = [
			{ stage: "plan", when: "The person asked for changes to the plan." },
			{ stage: "build", when: "The plan was approved, or it was not risky enough to need approval." },
		];
		let changes = await blueprintChanges(root, factory, draft);
		const yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const block = yaml.slice(yaml.indexOf("    plan:"), yaml.indexOf("    build:", yaml.indexOf("    plan:")));
		assert.ok(block.indexOf("stage: plan") < block.indexOf("stage: build"), block);
		assert.match(block, /when: The person asked for changes to the plan\./);
		const applied = await writeFactoryFiles(root, changes);
		assert.deepEqual(applied.result.factory!.blueprint.stages.plan!.to.map((edge) => edge.stage), ["plan", "build"]);

		const another = await example();
		const before = await load(another);
		draft = begin(before);
		stage(draft, "plan").to = [{ stage: "build" }];
		changes = await blueprintChanges(another, before, draft);
		const single = changes.find((change) => change.path === "factory.yaml")!.content!;
		const singlePlan = single.slice(single.indexOf("    plan:"), single.indexOf("    build:", single.indexOf("    plan:")));
		assert.match(singlePlan, /^      to: build$/m);
		const saved = await writeFactoryFiles(another, changes);
		assert.deepEqual(saved.result.factory!.blueprint.stages.plan!.to, [{ stage: "build" }]);
	});

	it("edits parallel scopes and adds branches", async () => {
		const root = await example();
		const factory = await load(root);
		let draft = begin(factory);
		stage(draft, "build").parallel = { mode: "split", maxParts: 5 };
		let changes = await blueprintChanges(root, factory, draft);
		let yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		assert.match(yaml, /maxParts: 5/);
		assert.match(yaml, /# The planner cuts the work into parts/);
		let checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));

		draft = begin(factory);
		const build = stage(draft, "build");
		build.parallel = { mode: "branches" };
		build.start = [{ stage: "code", when: "always" }, { stage: "extra", when: "always" }];
		draft.stages.push({ name: "extra", parent: "build", worker: "builder", displayName: "Extra", prompt: "Do the extra part.", gates: [], to: [{ stage: "end" }] });
		changes = await blueprintChanges(root, factory, draft);
		yaml = changes.find((change) => change.path === "factory.yaml")!.content!;
		const buildBlock = yaml.slice(yaml.indexOf("    build:"), yaml.indexOf("    review:"));
		assert.match(buildBlock, /parallel: branches/);
		assert.doesNotMatch(buildBlock, /maxParts/);
		assert.match(buildBlock, /- stage: code\n\s+when: always/);
		assert.match(buildBlock, /- stage: extra\n\s+when: always/);
		const extra = changes.find((change) => change.path === "stages/extra.md");
		assert.ok(extra);
		assert.equal(extra!.baseHash, null);
		checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
	});

	it("moves a stage into a new nested scope and keeps its prompt file", async () => {
		const root = await example();
		const factory = await load(root);
		const reviewBefore = await read(root, "stages/review.md");
		const draft = begin(factory);
		const review = stage(draft, "review");
		review.parent = "quality";
		review.to = [{ stage: "end", when: "The verdict is approved." }];
		stage(draft, "build").to = [{ stage: "quality" }];
		draft.stages.push({ name: "quality", worker: "planner", start: [{ stage: "review" }], to: [{ stage: "handoff" }], gates: [] });
		const changes = await blueprintChanges(root, factory, draft);
		assert.deepEqual(changes.map((change) => change.path), ["factory.yaml"]);
		const yaml = changes[0]!.content!;
		assert.match(yaml, /quality:\n\s+worker: planner\n\s+start:\n\s+to: review/);
		assert.match(yaml, /stages:\n\s*\n\s+review:/);
		const checked = await checkBlueprint(root, changes);
		assert.ok(!checked.issues.some((issue) => issue.severity === "error"), JSON.stringify(checked.issues));
		const { result } = await writeFactoryFiles(root, changes);
		const next = result.factory!;
		assert.equal(next.blueprint.stages.review?.parent, "quality");
		assert.equal(next.blueprint.stages.quality?.start?.[0]?.stage, "review");
		assert.equal(await read(root, "stages/review.md"), reviewBefore);
	});

	it("refuses drafts with a stale revision or edited files", async () => {
		const root = await example();
		const factory = await load(root);
		const stale = begin(factory);
		stale.revision = "0".repeat(64);
		await assert.rejects(
			blueprintChanges(root, factory, stale),
			(error: unknown) => error instanceof ConflictError && /changed since you started/.test((error as Error).message),
		);

		const draft = begin(factory);
		stage(draft, "plan").prompt = "New plan.";
		const changes = await blueprintChanges(root, factory, draft);
		await writeFile(join(root, "stages/plan.md"), "Edited elsewhere.");
		await assert.rejects(writeFactoryFiles(root, changes), ConflictError);

		const broken = await example();
		const before = await load(broken);
		await writeFile(join(broken, "factory.yaml"), "name: only\n");
		await assert.rejects(blueprintChanges(broken, before, begin(before)), ConflictError);
	});

	it("refuses a second save prepared from the same revision", async () => {
		const root = await example();
		const factory = await load(root);
		const firstDraft = begin(factory);
		stage(firstDraft, "plan").prompt = "One.";
		const secondDraft = begin(factory);
		stage(secondDraft, "handoff").prompt = "Two.";
		const first = await blueprintChanges(root, factory, firstDraft);
		const second = await blueprintChanges(root, factory, secondDraft);
		const results = await Promise.allSettled([writeFactoryFiles(root, first), writeFactoryFiles(root, second)]);
		assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
		const rejected = results.filter((result) => result.status === "rejected");
		assert.equal(rejected.length, 1);
		assert.ok(rejected[0]!.reason instanceof ConflictError);
		const changed = [await read(root, "stages/plan.md"), await read(root, "stages/handoff.md")].filter((text) => text === "One." || text === "Two.");
		assert.equal(changed.length, 1);
	});

	it("rejects malformed drafts with a clear 400", async () => {
		const root = await example();
		const factory = await load(root);
		const cases: [string, () => unknown][] = [
			["not an object", () => []],
			["bad new name", () => {
				const draft = begin(factory);
				draft.stages.push({ name: "Bad_Name", worker: "foreman", gates: [], to: [] });
				return draft;
			}],
			["reserved new name", () => {
				const draft = begin(factory);
				draft.stages.push({ name: "start", worker: "foreman", gates: [], to: [] });
				return draft;
			}],
			["duplicate name", () => {
				const draft = begin(factory);
				stage(draft, "handoff").name = "plan";
				return draft;
			}],
			["duplicate was", () => {
				const draft = begin(factory);
				stage(draft, "handoff").was = "plan";
				return draft;
			}],
			["unknown parent", () => {
				const draft = begin(factory);
				stage(draft, "review").parent = "nowhere";
				return draft;
			}],
			["parent cycle", () => {
				const draft = begin(factory);
				stage(draft, "plan").parent = "plan";
				return draft;
			}],
			["too many stages", () => ({
				revision: factory.revision,
				start: factory.blueprint.start,
				stages: Array.from({ length: 201 }, (_, i) => ({ name: `stage-${i}`, worker: "builder", gates: [], to: [{ stage: "end" }] })),
			})],
			["prompt too long", () => {
				const draft = begin(factory);
				stage(draft, "plan").prompt = "x".repeat(65537);
				return draft;
			}],
			["unknown field", () => {
				const draft = begin(factory);
				stage(draft, "plan").extra = true;
				return draft;
			}],
			["prompt on scope", () => {
				const draft = begin(factory);
				stage(draft, "build").prompt = "No.";
				return draft;
			}],
			["parallel on leaf", () => {
				const draft = begin(factory);
				stage(draft, "plan").parallel = { mode: "branches" };
				return draft;
			}],
			["split parts out of range", () => {
				const draft = begin(factory);
				stage(draft, "build").parallel = { mode: "split", maxParts: 1 };
				return draft;
			}],
		];
		for (const [label, make] of cases) {
			await assert.rejects(
				blueprintChanges(root, factory, make()),
				(error: unknown) => error instanceof UserError && error.status === 400 && (error as Error).message.length > 0,
				label,
			);
		}
	});
});
