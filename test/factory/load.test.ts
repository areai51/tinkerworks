import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadFactory } from "../../src/factory/load.ts";
import { factoryYaml, makeFactory, markdown, runner, tempDir, writeTree, yaml } from "./helpers.ts";
import type { Files } from "./helpers.ts";

const example = fileURLToPath(new URL("../../factory", import.meta.url));

/** The minimal factory with factory.yaml changed. */
function changed(change: (f: any) => void): Files {
	const f = factoryYaml();
	change(f);
	return { "factory.yaml": yaml(f) };
}
const stage = (extra: object = {}) => ({ worker: "builder", prompt: "p", to: "end", ...extra });
const scorer = (extra: object = {}) =>
	markdown({
		name: "Quality",
		stages: ["build"],
		labels: [{ value: "good", score: 1 }, { value: "bad", score: 0 }],
		passingScore: 0.5,
		...extra,
	});
const trigger = { provider: "schedule", event: "cron_fired", schedule: { cron: "0 9 * * 1" } };
const automation = (extra: object = {}, body = "Run.") => markdown({ triggers: [trigger], ...extra }, body);
const V = "x-tinkerworks/validators/v";
const validator = (extra: object = {}, fixtures = true): Files => ({
	[`${V}/validator.yaml`]: yaml({ description: "d", stages: ["build"], ...extra }),
	[`${V}/check.sh`]: "exit 0\n",
	...(fixtures && { [`${V}/fixtures/good/a`]: "a", [`${V}/fixtures/bad/b/c`]: "b" }),
});
const provider = { id: "mine", baseUrl: "http://localhost:1234/v1", api: "openai-completions", models: [{ id: "a/b", contextWindow: 1000, maxTokens: 100 }] };

const nested = (worker: string, stages: object, extra: string | object = "end") => ({ worker, start: { to: Object.keys(stages)[0] }, stages, to: "end", ...(typeof extra === "string" ? { to: extra } : extra) });

describe("valid factories", () => {
	it("loads the example factory without any issue", async () => {
		const { factory, issues, files } = await loadFactory(example);
		assert.deepEqual(issues, []);
		assert.ok(factory);
		assert.deepEqual(Object.keys(factory.blueprint.stages), ["plan", "build", "code", "review", "handoff"]);
		assert.deepEqual(Object.keys(factory.workers).sort(), ["builder", "foreman", "planner", "reviewer"]);
		assert.equal(factory.runners.instabox?.provider, "instabox");
		assert.equal(factory.workers.builder?.runner, "local");
		assert.equal(factory.settings.improveModel, "anthropic/claude-sonnet-5-6");
		assert.ok(factory.workers.builder?.skills["verify-changes"]);
		assert.equal(factory.automations["weekly-dependency-check"]?.enabled, false);
		assert.equal(factory.validators["no-committed-secrets"]?.mode, "blocking");
		assert.ok(files.includes("factory.yaml"));
		assert.match(factory.revision, /^[0-9a-f]{64}$/);
	});

	it("applies defaults and accepts the minimal factory", async () => {
		const { factory, issues } = await loadFactory(await makeFactory());
		assert.deepEqual(issues, []);
		assert.deepEqual(factory!.settings, { providers: [], maxActiveTasks: 2, maxFixAttempts: 3, maxStageVisits: 30, improveModel: "anthropic/big" });
	});

	it("accepts every optional resource, nested scopes and custom providers", async () => {
		const f = factoryYaml() as any;
		f.blueprint.stages = { loop: nested("builder", { build: stage({ worker: "foreman2" }) }) };
		f.blueprint.start.to = "loop";
		f["x-tinkerworks"] = { providers: [provider], improveModel: "mine/a/b", maxActiveTasks: 5 };
		const { factory, issues } = await loadFactory(await makeFactory({
			"factory.yaml": yaml(f),
			"workers/foreman2/worker.md": markdown({ model: "mine/a/b" }),
			"scorers/q/scorer.md": scorer(),
			"automations/a/automation.md": automation({ stage: "loop" }),
			"automations/hook/automation.md": automation({ triggers: [{ provider: "webhook", event: "received", filter: { a: 1 } }] }),
			...validator(),
			".git/HEAD": "ref",
			"stages/.DS_Store": "x",
		}));
		assert.deepEqual(issues, []);
		assert.equal(factory!.blueprint.stages.build?.parent, "loop");
		assert.deepEqual(factory!.blueprint.stages.loop?.start, [{ stage: "build" }]);
		assert.equal(factory!.settings.maxActiveTasks, 5);
		assert.equal(factory!.scorers.q?.model, "anthropic/small");
		assert.deepEqual(factory!.validators.v?.fixtures, { good: { a: "a" }, bad: { "b/c": "b" } });
		assert.equal(factory!.validators.v?.mode, "shadow");
		assert.equal(factory!.validators.v?.timeoutSeconds, 120);
		assert.ok(!factory!.revision.includes(" "));
	});

	it("reads parallel stages, and lets a check run on what they merge", async () => {
		const f = factoryYaml() as any;
		f.blueprint.stages = {
			sides: nested("builder", { left: stage(), right: stage() }, { "x-tinkerworks": { parallel: "branches" }, start: { to: [{ stage: "left", when: "always" }, { stage: "right", when: "always" }] }, to: "pieces" }),
			pieces: nested("builder", { build: stage() }, { "x-tinkerworks": { parallel: "split" } }),
		};
		f.blueprint.start.to = "sides";
		const files = validator();
		const { factory, issues } = await loadFactory(await makeFactory({
			"factory.yaml": yaml(f),
			...Object.fromEntries(Object.entries(files).map(([path, content]) => [path, path.endsWith("validator.yaml") ? String(content).replace("build", "pieces") : content])),
		}));
		assert.deepEqual(issues, []);
		assert.deepEqual(factory!.blueprint.stages.sides!.parallel, { mode: "branches" });
		assert.deepEqual(factory!.blueprint.stages.pieces!.parallel, { mode: "split", maxParts: 4 });
		assert.deepEqual(factory!.validators.v!.stages, ["pieces"]);
	});

	it("changes the revision when content or a name changes, not for dotfiles", async () => {
		const revision = async (extra: Files) => (await loadFactory(await makeFactory(extra))).factory!.revision;
		const base = await revision({});
		assert.equal(await revision({ ".env": "x" }), base);
		assert.notEqual(await revision({ "stages/unused.md": "x" }), base);
	});

	it("inherits worker settings: omitted, null and [] differ", async () => {
		const root = await makeFactory({
			...changed((f) => {
				f.workerDefaults = { harness: { type: "pi-durable", model: "anthropic/big", reasoningLevel: "high" }, runner: "local", secrets: ["A", "B"] };
			}),
			"workers/foreman/worker.md": markdown({ workerRole: "foreman", model: null, runner: null }),
			"workers/builder/worker.md": markdown({ harness: { reasoningLevel: null }, secrets: [] }),
			"workers/c/worker.md": markdown({ model: "openai/x", secrets: ["C"], runner: "other" }),
			"runners/other.yaml": yaml(runner),
			"skills/s/SKILL.md": "shared",
			"skills/t/SKILL.md": "shared t",
			"workers/c/skills/s/SKILL.md": "mine",
		});
		const { factory, issues } = await loadFactory(root);
		assert.deepEqual(issues, []);
		const { foreman, builder, c } = factory!.workers;
		assert.deepEqual([foreman!.model, foreman!.reasoningLevel, foreman!.runner, foreman!.secrets], ["anthropic/big", "high", "local", ["A", "B"]]);
		assert.deepEqual([builder!.model, builder!.reasoningLevel, builder!.runner, builder!.secrets, builder!.role], ["anthropic/big", undefined, "local", [], "custom"]);
		assert.deepEqual([c!.model, c!.reasoningLevel, c!.runner, c!.secrets], ["openai/x", "high", "other", ["C"]]);
		assert.deepEqual(c!.skills, { s: "mine", t: "shared t" });
		assert.deepEqual(foreman!.skills, { s: "shared", t: "shared t" });
	});
});

/** [what is wrong, files, expected message] */
const failures: [string, Files, RegExp][] = [
	["no factory.yaml", { "factory.yaml": null }, /factory.yaml is missing/],
	["duplicate YAML key", { "factory.yaml": `${yaml(factoryYaml())}name: again\n` }, /invalid YAML/],
	["unknown field", changed((f) => (f.colour = 1)), /unknown field "colour"/],
	["wrong schemaVersion", changed((f) => (f.schemaVersion = "0.1")), /must be "0.2.0"/],
	["no blueprint", changed((f) => delete f.blueprint), /blueprint is required/],
	["no frontmatter", { "workers/builder/worker.md": "hello" }, /frontmatter/],
	["no foreman", { "workers/foreman/worker.md": markdown({}) }, /no worker is the foreman/],
	["two foremen", { "workers/builder/worker.md": markdown({ workerRole: "foreman" }) }, /only one worker may be the foreman/],
	["root worker not the foreman", changed((f) => (f.blueprint.worker = "builder")), /must be the foreman/],
	["stage worker missing", changed((f) => (f.blueprint.stages.build.worker = "ghost")), /worker "ghost" does not exist/],
	["directory without worker.md", { "workers/x/skills/s/SKILL.md": "s" }, /has no worker.md/],
	["runner missing", { "workers/builder/worker.md": markdown({ runner: "ghost" }) }, /runner "ghost" does not exist/],
	["two sandboxes in one task", { "workers/builder/worker.md": markdown({ runner: "other" }), "runners/other.yaml": yaml(runner) }, /one sandbox/],
	["no runner", changed((f) => delete f.workerDefaults.runner), /no runner/],
	["no model", changed((f) => delete f.workerDefaults.model), /no model/],
	["model without provider", changed((f) => (f.workerDefaults.model = "big")), /provider\/modelId/],
	["model router", changed((f) => (f.workerDefaults.model = "router:a/b")), /model routers/],
	["model unknown to a custom provider", changed((f) => ((f["x-tinkerworks"] = { providers: [provider] }), (f.workerDefaults.model = "mine/zzz"))), /does not list model/],
	["parallel without stages", changed((f) => (f.blueprint.stages.build["x-tinkerworks"] = { parallel: "split" })), /only a stage with stages of its own/],
	["unknown parallel mode", changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }, { "x-tinkerworks": { parallel: "all" } }))), /parallel/],
	["one branch", changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }, { "x-tinkerworks": { parallel: "branches" } }))), /at least two start stages/],
	["branch with a condition", changed((f) => (f.blueprint.stages.loop = nested("builder", { x: stage(), y: stage() }, { "x-tinkerworks": { parallel: "branches" }, start: { to: [{ stage: "x", when: "always" }, { stage: "y", when: "It is large" }] } }))), /"y" must say "when: always"/],
	["maxParts for fixed branches", changed((f) => (f.blueprint.stages.loop = nested("builder", { x: stage(), y: stage() }, { "x-tinkerworks": { parallel: "branches", maxParts: 2 }, start: { to: [{ stage: "x", when: "always" }, { stage: "y", when: "always" }] } }))), /maxParts goes with/],
	["automation into a parallel stage", { ...changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }, { "x-tinkerworks": { parallel: "split" } }))), "automations/a/automation.md": automation({ stage: "inner" }) }, /inside a parallel stage/],
	["duplicate stage across scopes", changed((f) => (f.blueprint.stages.loop = nested("builder", { build: stage() }))), /used twice/],
	["reserved stage name", changed((f) => (f.blueprint.stages.foreman = stage())), /reserved/],
	["edge to non-sibling", changed((f) => (f.blueprint.stages.build.to = "nowhere")), /neither a sibling/],
	["edge into another scope", changed((f) => ((f.blueprint.stages.loop = nested("builder", { inner: stage() })), (f.blueprint.stages.build.to = "inner"))), /neither a sibling/],
	["start targets end", changed((f) => (f.blueprint.start.to = "end")), /start must not target "end"/],
	["start targets unknown", changed((f) => (f.blueprint.start.to = "nope")), /not a stage of this scope/],
	["end unreachable", changed((f) => (f.blueprint.stages.build.to = "build")), /"end" cannot be reached/],
	["end unreachable in nested scope", changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage({ to: "inner" }) }))), /scope "loop": "end" cannot/],
	["conditional edge without when", changed((f) => (f.blueprint.stages.build.to = [{ stage: "end" }])), /when/],
	["prompt file missing", changed((f) => (f.blueprint.stages.build.prompt = { file: "stages/no.md" })), /does not exist/],
	["prompt file outside", changed((f) => (f.blueprint.stages.build.prompt = { file: "../secret" })), /outside the factory/],
	["prompt file absolute", changed((f) => (f.blueprint.stages.build.prompt = { file: "/etc/hosts" })), /outside the factory/],
	["containment cycle", changed((f) => (f.blueprint.stages.loop = nested("builder", { again: nested("builder", { inner: stage() }) }))), /containment cycle: builder -> builder/],
	["indirect containment cycle", {
		...changed((f) => {
			f.blueprint.stages.a = nested("builder", { b: nested("other", { x: stage() }) });
			f.blueprint.stages.c = nested("other", { d: nested("builder", { y: stage() }) });
		}),
		"workers/other/worker.md": markdown({}),
	}, /containment cycle/],
	["foreman in nested scope", changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage({ worker: "foreman" }) }))), /foreman must not be staffed/],
	["reserved gate name", changed((f) => (f.blueprint.stages.build.gates = { checks: { prompt: "p", outputs: "o" } })), /reserved by the engine/],
	["gate on a nested scope", changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }, { gates: { ok: { prompt: "p", outputs: "o" } } }))), /stage "loop" is a nested scope: .*Put the gate on the last stage inside/],
	["scorer: nested scope stage", { ...changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }))), "scorers/q/scorer.md": scorer({ stages: ["loop"] }) }, /stage "loop" is a nested scope: .*Name an inner stage/],
	["scorer: two targets", { "scorers/q/scorer.md": scorer({ workers: ["builder"] }) }, /scorer.md|not allowed/],
	["scorer: unknown stage", { "scorers/q/scorer.md": scorer({ stages: ["nope"] }) }, /stage "nope" does not exist/],
	["scorer: unknown worker", { "scorers/q/scorer.md": scorer({ stages: undefined, workers: ["nope"] }) }, /worker "nope" does not exist/],
	["scorer: no passing label", { "scorers/q/scorer.md": scorer({ passingScore: 1, labels: [{ value: "a", score: 0 }, { value: "b", score: 0.5 }] }) }, /no label reaches/],
	["scorer: no failing label", { "scorers/q/scorer.md": scorer({ passingScore: 0 }) }, /no label is below/],
	["scorer: repeated value", { "scorers/q/scorer.md": scorer({ labels: [{ value: "a", score: 0 }, { value: "a", score: 1 }] }) }, /unique/],
	["scorer: repeated name", { "scorers/q/scorer.md": scorer(), "scorers/r/scorer.md": scorer() }, /used twice/],
	["scorer: no rubric", { "scorers/q/scorer.md": scorer().replace("Do the work.", "") }, /rubric/],
	["scorer: no model", { ...changed((f) => delete f.scorerDefaults), "scorers/q/scorer.md": scorer() }, /no model/],
	["automation: unknown stage", { "automations/a/automation.md": automation({ stage: "nope" }) }, /does not exist/],
	["automation: stage with override", { "automations/a/automation.md": automation({ stage: "build", model: "a/b" }) }, /not/],
	["automation: other worker", { "automations/a/automation.md": automation({ worker: "builder" }) }, /not supported/],
	["automation: no triggers", { "automations/a/automation.md": automation({ triggers: undefined }) }, /triggers/],
	["automation: empty prompt", { "automations/a/automation.md": automation({}, "") }, /prompt/],
	["automation: bad cron", { "automations/a/automation.md": automation({ triggers: [{ ...trigger, schedule: { cron: "99 * * * *" } }] }) }, /invalid schedule/],
	["automation: impossible date", { "automations/a/automation.md": automation({ triggers: [{ ...trigger, schedule: { cron: "0 0 30 2 *" } }] }) }, /invalid schedule/],
	["automation: @every", { "automations/a/automation.md": automation({ triggers: [{ ...trigger, schedule: { cron: "@every 5m" } }] }) }, /invalid schedule/],
	["automation: two unnamed schedules", { "automations/a/automation.md": automation({ triggers: [trigger, trigger] }) }, /omit schedule.name/],
	["automation: unsupported trigger", { "automations/a/automation.md": automation({ triggers: [{ provider: "github", event: "issue_labeled" }] }) }, /not supported/],
	["runner: no provider", { "runners/local.yaml": yaml({ platform: runner.platform }) }, /x-tinkerworks/],
	["runner: phase 2 provider", { "runners/local.yaml": yaml({ ...runner, "x-tinkerworks": { provider: "boat" } }) }, /not supported yet/],
	["runner: macos", { "runners/local.yaml": yaml({ platform: { os: "macos" }, "x-tinkerworks": { provider: "local" } }) }, /must be linux/],
	["extends", changed((f) => (f.extends = "a/b")), /"extends" is not supported/],
	["mcpServers", changed((f) => (f.mcpServers = { x: { url: "https://x.test" } })), /"mcpServers" is not supported/],
	["hooks", { "workers/builder/worker.md": markdown({ hooks: [{ format: "cursor", path: "/x" }] }) }, /"hooks" is not supported/],
	["empty networkPolicy", changed((f) => (f.networkPolicy = {})), /"networkPolicy" is not supported/],
	["top-level secrets", changed((f) => (f.secrets = ["A"])), /"secrets" is not supported/],
	["other harness", { "workers/builder/worker.md": markdown({ harness: { type: "claude-code", model: "a/b" } }) }, /harness.type "claude-code"/],
	["spawnableBy", { "workers/builder/worker.md": markdown({ spawnableBy: [] }) }, /spawnableBy/],
	["worker extends", { "workers/builder/worker.md": markdown({ extends: "a/b" }) }, /"extends" is not supported/],
	["imported blueprint stage", changed((f) => (f.blueprint.stages.build = { extends: "a/b", to: "end" })), /"extends" is not supported/],
	["webhooks", { "webhooks/w.yaml": "authMode: token\n" }, /webhook sources/],
	["benchmarks", { "benchmarks/b/suite.yaml": "name: b\n" }, /benchmarks are not supported/],
	["routers", { "routers/r.yaml": "a: 1\n" }, /routers are not supported/],
	["imports", { "imports/x.yaml": "source: a/b\n" }, /imports/],
	["extension: unknown key", changed((f) => (f["x-tinkerworks"] = { maxTasks: 1 })), /unknown field "maxTasks"/],
	["extension: bad baseUrl", changed((f) => (f["x-tinkerworks"] = { providers: [{ ...provider, baseUrl: "file:///etc" }] })), /http\(s\)/],
	["validator: unknown stage", validator({ stages: ["nope"] }), /stage "nope" does not exist/],
	["validator: nested scope stage", { ...changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }))), ...validator({ stages: ["loop"] }) }, /nested scope/],
	["validator: blocking without fixtures", validator({ mode: "blocking" }, false), /blocking validator needs/],
	["validator: timeout too long", validator({ timeoutSeconds: 1801 }), /timeoutSeconds/],
	["validator: no script", { [`${V}/validator.yaml`]: yaml({ description: "d", stages: ["build"] }) }, /check.sh/],
	["validator: no yaml", { [`${V}/check.sh`]: "exit 0" }, /no validator.yaml/],
];

describe("every rule has a failing case", { concurrency: true }, () => {
	for (const [name, files, expected] of failures)
		it(name, async () => {
			const { factory, issues } = await loadFactory(await makeFactory(files));
			assert.equal(factory, undefined);
			const errors = issues.filter((i) => i.severity === "error").map((i) => `${i.path}: ${i.message}`);
			assert.ok(errors.some((e) => expected.test(e)), errors.join("\n"));
		});
});

describe("issues", () => {
	it("collects all of them", async () => {
		const root = await makeFactory({ ...changed((f) => (f.blueprint.stages.build.worker = "ghost")), "runners/local.yaml": "a: [", "scorers/q/scorer.md": "x" });
		const { issues } = await loadFactory(root);
		assert.deepEqual([...new Set(issues.map((i) => i.path))].sort(), ["factory.yaml", "runners/local.yaml", "scorers/q/scorer.md"]);
	});

	it("refuses a gate on a nested scope without also advising about its single way on", async () => {
		const gates = { ok: { prompt: "p", outputs: "o" } };
		const { issues } = await loadFactory(await makeFactory(changed((f) => (f.blueprint.stages.loop = nested("builder", { inner: stage() }, { gates })))));
		assert.deepEqual(issues.map((i) => i.severity), ["error"], issues.map((i) => i.message).join("\n"));
	});

	it("accepts gates and scorers on a nested stage that is parallel", async () => {
		const gates = { ok: { prompt: "p", outputs: "o" } };
		const f = factoryYaml() as any;
		f.blueprint.stages.loop = nested("builder", { inner: stage() }, { gates, "x-tinkerworks": { parallel: "split" }, to: [{ stage: "end", when: "approved" }, { stage: "loop", when: "not approved" }] });
		f.blueprint.start.to = "loop";
		delete f.blueprint.stages.build;
		const { factory, issues } = await loadFactory(await makeFactory({ "factory.yaml": yaml(f), "scorers/q/scorer.md": scorer({ stages: ["loop"] }) }));
		assert.deepEqual(issues, []);
		assert.ok(factory);
	});

	it("warns about unknown and unused files and shadow validators without fixtures", async () => {
		const root = await makeFactory({ "notes.txt": "x", "workers/builder/notes.md": "x", ...validator({}, false) });
		const { factory, issues } = await loadFactory(root);
		assert.ok(factory);
		assert.deepEqual(issues.map((i) => [i.severity, i.path]).sort(), [["warning", "notes.txt"], ["warning", `${V}/validator.yaml`], ["warning", "workers/builder/notes.md"]].sort());
	});

	it("never follows symlinks", async () => {
		const outside = await tempDir();
		await writeTree(outside, { "p.md": "secret" });
		const root = await makeFactory({ ...changed((f) => (f.blueprint.stages.build.prompt = { file: "stages/p.md" })), "stages/keep.md": "k" });
		await symlink(join(outside, "p.md"), join(root, "stages/p.md"));
		const { factory, issues, files } = await loadFactory(root);
		assert.equal(factory, undefined);
		assert.ok(issues.some((i) => i.path === "stages/p.md" && /symlinks/.test(i.message)));
		assert.ok(!files.includes("stages/p.md"));
	});

	it("reports a missing root instead of throwing", async () => {
		const { factory, issues } = await loadFactory(join(await tempDir(), "nope"));
		assert.equal(factory, undefined);
		assert.ok(issues.length);
	});
});
