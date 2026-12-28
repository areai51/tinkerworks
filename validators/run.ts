import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const evidence = fileURLToPath(new URL("evidence/", import.meta.url));
const LIMIT_MS = 120_000;

const node = process.execPath;
const all: Record<string, string[][]> = {
	build: [["npx", "vite", "build", "web"]],
	types: [["npx", "tsc", "--noEmit"], ["npx", "tsc", "--noEmit", "-p", "web"]],
	tests: [[node, "--test", "test/**/*.test.ts"]],
	factory: [[node, "src/cli.ts", "check"]],
	browser: [[node, "validators/browser.ts"]],
	recovery: [[node, "validators/recovery.ts"]],
	together: [[node, "validators/together.ts"]],
};

function execute([command, ...args]: string[]): Promise<{ ok: boolean; output: string }> {
	return new Promise((resolve) => {
		const child = spawn(command!, args, { cwd: root, timeout: LIMIT_MS });
		let output = `$ ${[command, ...args].join(" ")}\n`;
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		child.on("error", (error) => resolve({ ok: false, output: `${output}${error}\n` }));
		child.on("close", (code, signal) => resolve({ ok: code === 0, output: signal ? `${output}Stopped by ${signal}\n` : output }));
	});
}

async function validate(name: string): Promise<boolean> {
	const started = Date.now();
	const results = await Promise.all(all[name]!.map(execute));
	let ok = results.every((result) => result.ok);
	const output = results.map((result) => result.output).join("\n");
	if (name === "factory" && /^(warning|error):/m.test(output)) ok = false;
	await writeFile(`${evidence}${name}.log`, output);
	console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(9)} ${((Date.now() - started) / 1000).toFixed(1)} s`);
	if (!ok) console.log(output.split("\n").slice(-60).join("\n"));
	return ok;
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !Object.hasOwn(all, name));
if (unknown.length > 0) {
	console.error(`Unknown: ${unknown.join(", ")}. There are: ${Object.keys(all).join(", ")}`);
	process.exit(2);
}
await mkdir(evidence, { recursive: true });
const names = wanted.length > 0 ? wanted : Object.keys(all);
let ok = true;
if (names.includes("build")) ok = await validate("build");
if (ok) ok = (await Promise.all(names.filter((name) => name !== "build").map(validate))).every(Boolean);
process.exitCode = ok ? 0 : 1;
