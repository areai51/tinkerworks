import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { stringify } from "yaml";

export type Files = Record<string, string | null>;

const made: string[] = [];
after(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))));

export async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tw-test-"));
	made.push(dir);
	return dir;
}

export async function writeTree(root: string, files: Files): Promise<void> {
	for (const [path, content] of Object.entries(files)) {
		if (content === null) continue;
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), content);
	}
}

export const markdown = (front: object, body = "Do the work."): string => `---\n${stringify(front)}---\n\n${body}\n`;
export const yaml = (value: object): string => stringify(value);

export const factoryYaml = () => ({
	schemaVersion: "0.2.0",
	name: "t",
	repositories: [] as object[],
	workerDefaults: { model: "anthropic/big", runner: "local" } as Record<string, unknown>,
	scorerDefaults: { model: "anthropic/small" } as Record<string, unknown>,
	blueprint: {
		worker: "foreman",
		start: { to: "build" } as { to: unknown },
		stages: { build: { worker: "builder", prompt: "Build it.", to: "end" } } as Record<string, any>,
	},
});

export const runner = { platform: { linux: { dockerImage: "node:26" } }, "x-tinkerworks": { provider: "local" } };

/** The smallest valid factory; override or (with null) drop files. */
export async function makeFactory(overrides: Files = {}): Promise<string> {
	const root = await tempDir();
	await writeTree(root, {
		"factory.yaml": yaml(factoryYaml()),
		"workers/foreman/worker.md": markdown({ workerRole: "foreman" }),
		"workers/builder/worker.md": markdown({ workerRole: "implement" }),
		"runners/local.yaml": yaml(runner),
		...overrides,
	});
	return root;
}
