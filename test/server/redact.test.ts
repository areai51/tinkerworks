import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openApp } from "../../src/server/app.ts";
import { copyFactory, startApp } from "../support/app.ts";
import { type FakeReply, type FakeRequest, startFakeModel } from "../support/fake-model.ts";

/** A key as it might be pasted: a quote, a backslash and a line break, all of which JSON escapes. */
const KEY = 'key-"quoted"-back\\slash\nsecond-line';

/** Sets secrets in the environment for one test. */
function environment(t: TestContext, values: Record<string, string>) {
	Object.assign(process.env, values);
	t.after(() => Object.keys(values).forEach((name) => delete process.env[name]));
}

/** Gives the planner these secrets; none takes them away. */
async function secrets(factoryRoot: string, names: string[]) {
	const path = join(factoryRoot, "workers/planner/worker.md");
	const text = (await readFile(path, "utf8")).replace(/^secrets: .*\n/m, "");
	await writeFile(path, names.length ? text.replace("---\n", `---\nsecrets: [${names.join(", ")}]\n`) : text);
}

/** Every string anywhere in a value: what a person reads once the JSON is decoded. */
const strings = (value: unknown): string[] =>
	typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

/** No piece of the key is left, neither as it is nor as JSON would write it. */
function assertBlank(value: unknown) {
	const found = strings(value).filter((text) => /quoted|second-line/.test(text));
	assert.deepEqual(found, []);
}

/** The planner calls a tool with the secret and then quotes it, plain and as JSON. */
const talk = (secret: string) => ({ last, toolResults }: FakeRequest): FakeReply | Promise<FakeReply> => {
	if (!last.includes("# Stage: Plan")) return new Promise<never>(() => undefined);
	if (toolResults.length === 0) return { tool: "read", args: { path: secret } };
	return `plain ${secret} and as JSON ${JSON.stringify({ key: secret })}`;
};

test("blanks out secrets that JSON escapes, and the longer of two that overlap", async (t) => {
	// The short one is listed first and lies inside the long one.
	environment(t, { TW_TEST_PART: "second-line", TW_TEST_KEY: KEY });
	const { call, until } = await startApp(t, talk(KEY), (root) => secrets(root, ["TW_TEST_PART", "TW_TEST_KEY"]));
	const { data: task } = await call("POST", "/api/tasks", { title: "Keys", prompt: `Use ${KEY} or ${JSON.stringify(KEY)}` });
	const detail = await until("the plan", async () => {
		const { data } = await call("GET", `/api/tasks/${task.id}`);
		return data.stageRuns[0]?.output && data;
	});
	assert.equal(detail.stageRuns[0].output, 'plain [secret] and as JSON {"key":"[secret]"}');
	assert.equal(detail.task.prompt, 'Use [secret] or "[secret]"');
	assertBlank(detail);
	const { data: transcript } = await call("GET", `/api/stage-runs/${detail.stageRuns[0].id}/transcript`);
	assert.ok(transcript.some((item: { args?: string }) => item.args === '{"path":"[secret]"}'), JSON.stringify(transcript));
	assertBlank(transcript);
});

test("keeps blanking a secret that was taken from the worker while its task runs, also after a restart", async (t) => {
	environment(t, { TW_TEST_KEY: KEY });
	let release = () => {};
	const released = new Promise<void>((resolve) => (release = resolve));
	let asked = false;
	const reply = talk(KEY);
	const model = await startFakeModel(async (request) => {
		asked = true;
		await released;
		return reply(request);
	});
	const folder = await mkdtemp(join(tmpdir(), "tw-redact-"));
	const factoryRoot = await copyFactory(folder, model.url);
	await secrets(factoryRoot, ["TW_TEST_KEY"]);
	const open = () => openApp({ factoryRoot, dataDir: join(folder, "data") });
	let app = await open();
	t.after(async () => {
		await app.close();
		await model.close();
		await rm(folder, { recursive: true, force: true });
	});
	const until = async (probe: () => unknown) => {
		for (const end = Date.now() + 4_000; !probe(); await new Promise((resolve) => setTimeout(resolve, 20)))
			assert.ok(Date.now() < end, "Timed out");
	};

	const task = app.engine.create({ prompt: "Plan it" });
	await until(() => asked);
	await secrets(factoryRoot, []);
	await app.reload();
	assert.deepEqual(app.good()!.workers.planner!.secrets, []);
	release();
	const plan = () => app.store.list("stageRun", task.id)[0];
	await until(() => plan()?.output);
	assertBlank(app.store.list("stageRun", task.id));
	assertBlank(await app.engine.transcript(plan()!.id));
	await app.engine.cancel(task.id);

	// The task has ended and no current file names the secret, yet its transcript can still be read.
	await app.close();
	app = await open();
	const transcript = await app.engine.transcript(plan()!.id);
	assert.ok(transcript.length > 0);
	assertBlank(transcript);
});
