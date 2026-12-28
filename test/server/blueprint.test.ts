import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { begin as beginDraft } from "../../web/src/screens/canvas/draft.ts";
import type { BlueprintDraft, Factory } from "../../src/contracts.ts";
import { startApp } from "../support/app.ts";

const quiet = () => "ok";

// The browser's own draft, through JSON like it is sent.
const begin = (factory: Factory): BlueprintDraft => JSON.parse(JSON.stringify(beginDraft(factory)));

// biome-ignore lint: tests reach into draft shapes
const stage = (draft: BlueprintDraft, name: string): any => draft.stages.find((item) => item.name === name);

describe("blueprint routes", { concurrency: true }, () => {
	test("checks without writing, saves, returns the view and records activity", async (t) => {
		const { call, factoryRoot } = await startApp(t, quiet);
		const view = (await call("GET", "/api/factory")).data;
		const planPath = join(factoryRoot, "stages/plan.md");
		const original = await readFile(planPath, "utf8");

		const noop = await call("POST", "/api/factory/blueprint/check", begin(view.factory));
		assert.equal(noop.status, 200);
		assert.deepEqual(noop.data, { issues: [], changes: [] });

		const draft = begin(view.factory);
		stage(draft, "plan").prompt = "New plan from HTTP.";
		const checked = await call("POST", "/api/factory/blueprint/check", draft);
		assert.equal(checked.status, 200);
		assert.deepEqual(checked.data.issues, []);
		assert.deepEqual(checked.data.changes, [{ path: "stages/plan.md", kind: "change" }]);
		assert.equal(await readFile(planPath, "utf8"), original, "check wrote to the factory");

		// A draft that would make the factory invalid comes back with the issues, not a 422 or 500.
		const invalid = begin(view.factory);
		stage(invalid, "plan").worker = "ghost";
		const invalidCheck = await call("POST", "/api/factory/blueprint/check", invalid);
		assert.equal(invalidCheck.status, 200);
		assert.ok(invalidCheck.data.issues.some((issue: { severity: string; stage?: string; message: string }) =>
			issue.severity === "error" && issue.stage === "plan" && issue.message.includes("ghost")));
		assert.equal((await call("POST", "/api/factory/blueprint/check", { revision: view.factory.revision })).status, 400);

		const saved = await call("PUT", "/api/factory/blueprint", draft);
		assert.equal(saved.status, 200);
		assert.equal(saved.data.factory.blueprint.stages.plan.prompt, "New plan from HTTP.");
		assert.ok(Array.isArray(saved.data.files));
		assert.equal(await readFile(planPath, "utf8"), "New plan from HTTP.");

		const stale = begin(view.factory);
		const stalePut = await call("PUT", "/api/factory/blueprint", stale);
		assert.equal(stalePut.status, 409);
		assert.match(stalePut.data.error, /changed since you started/);
		assert.equal((await call("POST", "/api/factory/blueprint/check", stale)).status, 409);

		const people = await call("GET", "/api/people");
		assert.equal(people.status, 200);
		const edits = people.data.activity.filter((item: { action: string }) => item.action === "edited the factory");
		assert.equal(edits.length, 1, "one save is one entry");
		assert.equal(edits[0].subject, "stages/plan.md");
	});

	test("refuses an invalid save with 422 and leaves the files alone", async (t) => {
		const { call, factoryRoot } = await startApp(t, quiet);
		const view = (await call("GET", "/api/factory")).data;
		const manifestPath = join(factoryRoot, "factory.yaml");
		const before = await readFile(manifestPath, "utf8");

		const draft = begin(view.factory);
		stage(draft, "plan").worker = "ghost";
		const put = await call("PUT", "/api/factory/blueprint", draft);
		assert.equal(put.status, 422);
		assert.ok(put.data.issues.some((issue: { severity: string; stage?: string; message: string }) =>
			issue.severity === "error" && issue.stage === "plan" && issue.message.includes("ghost")));
		assert.equal(await readFile(manifestPath, "utf8"), before);

		const bogus = await call("PUT", "/api/factory/blueprint", { revision: view.factory.revision, start: "plan", stages: [] });
		assert.equal(bogus.status, 400);
		assert.equal(typeof bogus.data.error, "string");
	});

	test("answers 409 while the files on disk have errors", async (t) => {
		const { call, factoryRoot, app } = await startApp(t, quiet);
		const view = (await call("GET", "/api/factory")).data;
		const draft = begin(view.factory);
		stage(draft, "plan").prompt = "Should not save.";
		await writeFile(join(factoryRoot, "factory.yaml"), "name: only\n");
		await app.reload();
		assert.equal(app.loaded().factory, undefined);
		assert.equal((await call("PUT", "/api/factory/blueprint", draft)).status, 409);
		assert.equal((await call("POST", "/api/factory/blueprint/check", draft)).status, 409);
	});
});
