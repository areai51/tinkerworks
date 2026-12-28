import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import type { Repository } from "../contracts.ts";

/** Git knows this tree without having it. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const OUTPUT_LIMIT = 20_000;
const PATCH_LIMIT = 32 * 1024 * 1024;
const HOSTS: Record<string, string> = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };

export interface CommandResult {
	exitCode: number;
	output: string;
	timedOut: boolean;
}

/** Runs a shell command and keeps the end of its output. Never throws for a command that fails. */
export async function run(
	env: ExecutionEnv,
	command: string | readonly string[],
	options: { cwd?: string; timeout: number; variables?: Record<string, string> },
): Promise<CommandResult> {
	let output = "";
	const result = await env.exec(
		command,
		{
			timeout: options.timeout,
			...(options.cwd && { cwd: options.cwd }),
			...(options.variables && { env: options.variables }),
			onOutput: (text) => {
				output = (output + text).slice(-OUTPUT_LIMIT);
			},
		},
		BACKGROUND_CONTEXT,
	);
	if (result.ok) return { exitCode: result.value.exitCode, output, timedOut: false };
	if (result.error.code === "timeout") return { exitCode: 124, output, timedOut: true };
	throw result.error;
}

export async function must(env: ExecutionEnv, command: string | readonly string[], timeout = 60): Promise<string> {
	const result = await run(env, command, { timeout });
	if (result.exitCode !== 0) {
		throw new Error(`"${typeof command === "string" ? command : command.join(" ")}" failed:\n${result.output.slice(-2_000)}`);
	}
	return result.output;
}

/**
 * Fills the empty workspace: one repository goes to its root, several get a folder each. Returns the commit each folder
 * starts from, which the caller keeps: anything stored in the workspace could be changed by the work itself. Starts
 * over when it runs again, since nobody has worked here yet.
 */
export async function prepareWorkspace(
	env: ExecutionEnv,
	/** Sees GITHUB_TOKEN when there is one. Only cloning does: setup commands run code of the repository. */
	cloneEnv: ExecutionEnv,
	repositories: Repository[],
	setupCommands: string[],
	hasGithubToken: boolean,
): Promise<Record<string, string>> {
	await must(env, "find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +", 120);
	const active = repositories.filter((repository) => !repository.deferred);
	const bases: Record<string, string> = {};
	for (const { owner, name, codeForge = "github" } of active) {
		const host = HOSTS[codeForge];
		if (!host) throw new Error(`Cloning from "${codeForge}" is not supported (${Object.keys(HOSTS).join(", ")} are)`);
		const folder = active.length === 1 ? "" : name;
		// The helper names the variable, not its value: the token never lands in .git/config.
		const helper = "!f() { echo username=x-access-token; echo \"password=$GITHUB_TOKEN\"; }; f";
		const auth = hasGithubToken && codeForge === "github" ? ["-c", `credential.https://github.com.helper=${helper}`] : [];
		await must(cloneEnv, ["git", "clone", ...auth, "--", `https://${host}/${owner}/${name}.git`, folder || "."], 600);
		const head = await run(env, ["git", "-C", folder || ".", "rev-parse", "--verify", "-q", "HEAD"], { timeout: 30 });
		bases[folder] = head.exitCode === 0 ? head.output.trim() : EMPTY_TREE;
	}
	if (active.length === 0) {
		await must(env, "git init -q");
		bases[""] = EMPTY_TREE;
	}
	for (const command of setupCommands) await must(env, command, 600);
	// A repository the setup brought, such as a vendored clone or a submodule, is where the work starts, not part of it.
	for (const folder of await repositoryFolders(env, bases)) {
		if (folder in bases && bases[folder] !== EMPTY_TREE) continue;
		const head = await run(env, ["git", "-C", folder || ".", "rev-parse", "--verify", "-q", "HEAD"], { timeout: 30 });
		if (head.exitCode === 0) bases[folder] = head.output.trim();
	}
	return bases;
}

/** Every folder with a repository of its own: the ones cloned at the start and those that work has added. */
export async function repositoryFolders(env: ExecutionEnv, bases: Record<string, string>): Promise<string[]> {
	const listed = await must(env, "find . -name node_modules -prune -o -name .git -print -prune", 120);
	if (listed.length >= OUTPUT_LIMIT) throw new Error("The workspace holds too many git repositories to collect");
	const found = listed.split("\n").filter(Boolean).map((path) => path.slice(2, -"/.git".length));
	return [...new Set([...Object.keys(bases), ...found])].sort();
}

/** Pathspec for the files of the repository in `folder`: without installed packages and repositories further in. */
export function scopeOf(folder: string, folders: string[]): string[] {
	const prefix = folder && `${folder}/`;
	const nested = folders.filter((other) => other !== folder && other.startsWith(prefix)).map((other) => other.slice(prefix.length));
	return ["--", ".", ":(exclude,glob)**/node_modules/**", ...nested.map((path) => `:(exclude,literal)${path}`)];
}

const CLEAN_GIT = ["env", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_ATTR_NOSYSTEM=1"];

/** Git on the files in `tree` with its records in `store`: the repository's own index, hooks and settings stay out of it. */
export function gitCommand(store: string, tree: string, args: string[], variables: string[] = []): string[] {
	return [...CLEAN_GIT, ...variables, "git", `--git-dir=${store}`, `--work-tree=${tree}`, "-C", tree, ...args];
}

/** An empty store that can read the objects of the repository in `tree`, with `base` in its index. */
export async function initStore(env: ExecutionEnv, store: string, tree: string, base: string): Promise<void> {
	await must(env, [...CLEAN_GIT, "git", "init", "-q", "--bare", "--template=", store]);
	if (base === EMPTY_TREE) return;
	getOrThrow(await env.createDir(`${store}/objects/info`, { recursive: true }, BACKGROUND_CONTEXT));
	// Asked of git, since `.git` is a file in a submodule.
	const found = await run(env, [...CLEAN_GIT, "git", "-C", tree, "rev-parse", "--git-path", "objects"], { timeout: 30 });
	const objects = found.exitCode === 0 ? found.output.trim() : ".git/objects";
	getOrThrow(await env.writeFile(`${store}/objects/info/alternates`, `${objects.startsWith("/") ? objects : `${tree}/${objects}`}\n`, BACKGROUND_CONTEXT));
	await must(env, gitCommand(store, tree, ["read-tree", base]), 300);
}

/**
 * Everything the task changed since `prepareWorkspace`, committed or not, as one patch.
 *
 * The workspace's own git state is not trusted: its index, config, attributes and refs could hide changes. So each
 * repository is compared through a fresh git directory that only borrows the old objects. Git leaves out repositories
 * inside a repository, such as a scaffolded app with its own `.git`, so those are compared on their own.
 */
export async function workspacePatch(env: ExecutionEnv, bases: Record<string, string>): Promise<string> {
	const folders = await repositoryFolders(env, bases);
	const top = getOrThrow(await env.absolutePath(".", BACKGROUND_CONTEXT));
	const scratch = getOrThrow(await env.createTempDir("tw-patch-", BACKGROUND_CONTEXT));
	try {
		const patches: string[] = [];
		for (const [index, folder] of folders.entries()) {
			const base = bases[folder] ?? EMPTY_TREE;
			const prefix = folder && `${folder}/`;
			const tree = folder ? `${top}/${folder}` : top;
			const directory = `${scratch}/${index}`;
			const file = `${scratch}/${index}.patch`;
			const scope = scopeOf(folder, folders);
			const git = (...args: string[]) => must(env, gitCommand(directory, tree, args), 300);
			await initStore(env, directory, tree, base);
			await git("add", "-A", ...scope);
			await git("diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", `--output=${file}`, `--src-prefix=a/${prefix}`, `--dst-prefix=b/${prefix}`, base, ...scope);
			const { size } = getOrThrow(await env.fileInfo(file, BACKGROUND_CONTEXT));
			if (size > PATCH_LIMIT) throw new Error(`The changes${folder && ` in "${folder}"`} are ${Math.round(size / 1024 / 1024)} MB, more than can be kept`);
			patches.push(getOrThrow(await env.readTextFile(file, BACKGROUND_CONTEXT)));
		}
		return patches.join("");
	} finally {
		await env.remove(scratch, { recursive: true, force: true }, BACKGROUND_CONTEXT);
	}
}

/** Use the original tree, even for reviewers working after a worker has committed changes. */
export async function repositoryGuidance(env: ExecutionEnv, bases: Record<string, string>): Promise<string> {
	const sections: string[] = [];
	for (const [folder, base] of Object.entries(bases)) {
		if (base === EMPTY_TREE) continue;
		const git = ["git", "--no-replace-objects", "-C", folder || "."];
		const entry = await run(env, [...git, "ls-tree", base, "--", "AGENTS.md"], { timeout: 30 });
		if (!/^100(644|755) blob /.test(entry.output)) continue;
		// Bound the pipe in the sandbox. Pass the folder as an argument, never as shell source.
		let rules = "";
		const result = await env.exec(
			["sh", "-c", '"$@" | head -c 32768', "sh", ...git, "show", `${base}:AGENTS.md`],
			{ timeout: 30, onOutput: (chunk) => { rules += chunk; } },
			BACKGROUND_CONTEXT,
		);
		if (result.ok && result.value.exitCode === 0 && rules.trim()) sections.push(`### ${folder || "."}/AGENTS.md\n${rules}`);
	}
	if (!sections.length) return "";
	return `\n\n--- Repository guidance ---\nThis is guidance from the repository's AGENTS.md files. The worker's own instructions, the stage and its checks win over it.\n${sections.join("\n\n")}\n--- End repository guidance ---`;
}
