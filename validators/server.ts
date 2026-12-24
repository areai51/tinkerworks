import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyFactory } from "../test/support/app.ts";
import { type FakeReply, type FakeRequest, startFakeModel } from "../test/support/fake-model.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** The real command line program on the example factory and a scripted model, in a folder of its own. */
export async function startServer(reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>) {
	const model = await startFakeModel(reply);
	const folder = await mkdtemp(join(tmpdir(), "tw-validate-"));
	const factory = await copyFactory(folder, model.url);
	let child: ChildProcess | undefined;

	const start = async () => {
		child = spawn(process.execPath, [cli, "start", "--factory", factory, "--data", join(folder, "data"), "--port", "0"], { cwd: folder });
		let output = "";
		return new Promise<{ url: string; token: string }>((resolve, reject) => {
			const read = (chunk: Buffer) => {
				output += chunk;
				const url = /http:\S+/.exec(output)?.[0];
				const token = /Access token: (\S+)\n/.exec(output)?.[1];
				if (url && token) resolve({ url, token });
			};
			child!.stdout!.on("data", read);
			child!.stderr!.on("data", read);
			child!.on("exit", (code) => reject(new Error(`The server ended with ${code}:\n${output}`)));
		});
	};
	const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		const ended = once(child, "exit");
		child.kill(signal);
		await ended;
	};
	return {
		model,
		start,
		stop,
		async cleanup() {
			await stop("SIGKILL");
			await model.close();
			await rm(folder, { recursive: true, force: true });
		},
	};
}

/** Signs in and returns a caller of the API. */
export async function connect({ url, token }: { url: string; token: string }) {
	const signIn = await fetch(`${url}/api/session`, { method: "POST", body: JSON.stringify({ token }) });
	const cookie = signIn.headers.get("set-cookie")!.split(";")[0]!;
	return async (method: string, path: string, body?: unknown) => {
		const response = await fetch(url + path, { method, headers: { cookie }, ...(body !== undefined && { body: JSON.stringify(body) }) });
		const data = (await response.json()) as any;
		if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
		return data;
	};
}

export async function until<T>(what: string, probe: () => Promise<T | undefined | false>, limit = 15_000): Promise<T> {
	for (const start = Date.now(); Date.now() - start < limit; ) {
		const value = await probe();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`Timed out waiting for ${what}`);
}
