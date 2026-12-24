import assert from "node:assert/strict";
import { test } from "node:test";
import type { Factory } from "../../src/contracts.ts";
import { draftFiles, readDraft } from "../../src/improve/draft.ts";

const factory = {
	blueprint: { worker: "w", start: [{ stage: "build" }], stages: { build: { name: "build", prompt: "x", gates: [], to: [] } } },
	validators: { lint: {} },
} as unknown as Factory;
const answer = {
	slug: "no-todo", title: "No TODO", description: "Finds TODOs", rationale: "They linger.", stages: ["build"],
	script: "#!/bin/sh\n", good: { "a.ts": "ok" }, bad: { "src/a.ts": "TODO" },
};

test("turns a model's answer into the files of a shadow check", () => {
	const reading = readDraft(answer, factory);
	assert.ok("draft" in reading);
	const files = draftFiles(reading.draft);
	assert.deepEqual(Object.keys(files), ["validator.yaml", "check.sh", "fixtures/good/a.ts", "fixtures/bad/src/a.ts"]);
	assert.match(files["validator.yaml"]!, /mode: shadow\norigin: generated\ntimeoutSeconds: 60/);
});

test("says what is wrong with an answer in words the model can act on", () => {
	const cases: [Record<string, unknown> | undefined, string][] = [
		[undefined, "it was not JSON"],
		[{ ...answer, title: " " }, '"title" must be a non-empty string'],
		[{ ...answer, slug: "No Todo" }, '"slug" must be short kebab-case'],
		[{ ...answer, slug: "lint" }, 'a check named "lint" exists'],
		[{ ...answer, stages: ["ship"] }, '"stages" must name one or more of: build'],
		[{ ...answer, good: {} }, '"good" must map at least one path to its content'],
		[{ ...answer, bad: { "a.ts": 1 } }, 'the content of "a.ts" must be a string'],
		[{ ...answer, bad: { "../a.ts": "x" } }, '"../a.ts" must be a relative path without hidden or parent folders'],
	];
	for (const [given, problem] of cases) assert.deepEqual(readDraft(given, factory), { problem });
});
