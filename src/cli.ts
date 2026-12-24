#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadFactory } from "./factory/load.ts";
import { openApp } from "./server/app.ts";
import { createHttp, hookToken, listen } from "./server/http.ts";

const HELP = `TinkerWorks: a software factory one person can run

  npm run factory -- start            Run the factory and its web app
  npm run factory -- init <folder>    Copy the example factory to a new folder
  npm run factory -- check            Check the factory files and exit
  npm run factory -- hook <name>      Print the URL path and token for an automation's webhook

  --factory <folder>   Factory files (default ./factory)
  --data <folder>      Databases, workspaces, patches (default ./.tinkerworks)
  --port <number>      Default 4400
  --host <address>     Default 127.0.0.1. Anything else is reachable by others.
  --url <address>      What you type in the browser when a proxy sits in front: https://factory.example.com
`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		factory: { type: "string", default: "factory" },
		data: { type: "string", default: ".tinkerworks" },
		port: { type: "string", default: "4400" },
		host: { type: "string", default: "127.0.0.1" },
		url: { type: "string" },
		help: { type: "boolean", short: "h", default: false },
	},
});
const [command, argument] = positionals;

async function accessToken(dataDir: string): Promise<string> {
	const path = join(dataDir, "token");
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	try {
		await writeFile(path, randomBytes(24).toString("base64url"), { mode: 0o600, flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	return (await readFile(path, "utf8")).trim();
}

async function start() {
	try {
		process.loadEnvFile();
	} catch {
		// There is no .env; variables may come from the shell.
	}
	if (!existsSync(new URL("../dist/web/index.html", import.meta.url))) throw new Error("The web app is not built yet. Run: npm run build");
	const token = await accessToken(values.data);
	const log = (line: string) => console.error(line);
	const app = await openApp({ factoryRoot: values.factory, dataDir: values.data, log });
	const server = await listen(createHttp(app, { token, log, loopback: ["127.0.0.1", "localhost", "::1"].includes(values.host), ...(values.url && { publicUrl: values.url }) }), Number(values.port), values.host);
	for (const issue of app.loaded().issues) log(`${issue.severity}: ${issue.path}: ${issue.message}`);
	console.log(`TinkerWorks runs at http://${values.host}:${server.port}\nAccess token: ${token}`);
	let stopping = false;
	const stop = () => {
		if (stopping) process.exit(1);
		stopping = true;
		console.log("Stopping. Unfinished work goes on at the next start.");
		void server.close().then(() => app.close()).then(() => process.exit(0));
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
}

async function init(folder: string) {
	const target = resolve(folder);
	if (await stat(target).catch(() => undefined)) throw new Error(`${target} exists already`);
	await cp(fileURLToPath(new URL("../factory", import.meta.url)), target, { recursive: true });
	console.log(`Created ${target}. Edit factory.yaml, then: npm run factory -- start --factory ${folder}`);
}

async function check() {
	const { factory, issues } = await loadFactory(resolve(values.factory));
	for (const issue of issues) console.log(`${issue.severity}: ${issue.path}: ${issue.message}`);
	console.log(factory ? `"${factory.name}" is ready` : "The factory cannot run until the errors are fixed");
	if (!factory) process.exitCode = 1;
}

try {
	if (values.help || command === undefined) console.log(HELP);
	else if (command === "start") await start();
	else if (command === "init" && argument) await init(argument);
	else if (command === "check") await check();
	else if (command === "hook" && argument) {
		console.log(`POST /api/hooks/${argument}\nAuthorization: Bearer ${hookToken(await accessToken(values.data), argument)}`);
	} else {
		console.error(HELP);
		process.exitCode = 1;
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
