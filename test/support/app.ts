import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { openApp } from "../../src/server/app.ts";
import { createHttp, listen } from "../../src/server/http.ts";
import { type FakeReply, type FakeRequest, startFakeModel } from "./fake-model.ts";

export const TOKEN = "test-token";

/** The example factory in `folder`, with every model replaced by the scripted one. */
export async function copyFactory(folder: string, modelUrl: string): Promise<string> {
	const factoryRoot = join(folder, "factory");
	await cp(new URL("../../factory", import.meta.url), factoryRoot, { recursive: true });
	const manifest = parse(await readFile(join(factoryRoot, "factory.yaml"), "utf8"));
	delete manifest.workerDefaults.harness;
	manifest.workerDefaults.model = "fake/model";
	manifest.scorerDefaults.model = "fake/model";
	manifest["x-tinkerworks"] = {
		...manifest["x-tinkerworks"],
		improveModel: "fake/model",
		providers: [{ id: "fake", baseUrl: modelUrl, api: "openai-completions", models: [{ id: "model", contextWindow: 100_000, maxTokens: 4_000 }] }],
	};
	await writeFile(join(factoryRoot, "factory.yaml"), stringify(manifest));
	return factoryRoot;
}

/** The example factory on a scripted model, behind real HTTP. */
export async function startApp(t: TestContext, reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>, change?: (factoryRoot: string) => Promise<void>) {
	const model = await startFakeModel(reply);
	const folder = await mkdtemp(join(tmpdir(), "tw-app-"));
	const factoryRoot = await copyFactory(folder, model.url);
	await change?.(factoryRoot);
	const log: string[] = [];
	const app = await openApp({ factoryRoot, dataDir: join(folder, "data"), log: (line) => log.push(line) });
	const server = await listen(createHttp(app, { token: TOKEN, log: (line) => log.push(line), loopback: true }), 0, "127.0.0.1");
	const url = `http://127.0.0.1:${server.port}`;
	t.after(async () => {
		await server.close();
		await app.close();
		await model.close();
		await rm(folder, { recursive: true, force: true });
	});
	const signIn = await fetch(`${url}/api/session`, { method: "POST", body: JSON.stringify({ token: TOKEN }) });
	const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
	const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { cookie }) => {
		const response = await fetch(url + path, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
		const text = await response.text();
		// biome-ignore lint: tests look into many shapes
		const data = (response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text) as any;
		return { status: response.status, data, headers: response.headers };
	};
	const until = async <T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> => {
		let last = "";
		let since = Date.now();
		// Gives up once the records have stood still for a while: nothing is going to happen any more.
		while (Date.now() - since < 4_000) {
			const value = await probe();
			if (value) return value;
			const state = JSON.stringify([app.store.list("task"), app.store.list("stageRun"), app.store.list("proposal")]);
			if (state !== last) [last, since] = [state, Date.now()];
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const runs = app.store.list("stageRun").map((run) => `${run.id} ${run.stage} ${run.status} -> ${run.nextStage} (${run.nextReason}): ${run.output}`);
		assert.fail([`Timed out waiting for ${what}`, ...log, ...app.store.list("task").map((task) => `${task.id} ${task.status} ${task.stage}: ${task.result}`), ...runs, `Last request: ${model.requests.at(-1)?.last}`].join("\n"));
	};
	return { app, model, url, call, until, factoryRoot, log, cookie };
}
