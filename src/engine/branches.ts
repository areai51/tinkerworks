import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { EMPTY_TREE, gitCommand, initStore, must, repositoryFolders, run, scopeOf } from "./workspace.ts";

/**
 * A workspace at the moment its work divided. Every branch gets a full copy, installed packages included, so agents
 * never write to the same files. `store` holds that moment and later each branch's result as commits; the repositories
 * in the workspace are only read.
 */
export type Fork = { root: string; copies: string[]; repositories: { folder: string; store: string; base: string }[] };

/** A file two branches changed in ways git cannot combine, and the copies that hold each side. */
export type Conflict = { file: string; branch: number };

const IDENTITY = ["GIT_AUTHOR_NAME=TinkerWorks", "GIT_AUTHOR_EMAIL=factory@localhost", "GIT_COMMITTER_NAME=TinkerWorks", "GIT_COMMITTER_EMAIL=factory@localhost"];

/**
 * Can run again after an interruption: it starts from nothing each time. `root` lies in `<cwd>.branches`, which holds
 * every fork of this line of work; the earlier ones are finished with when the next begins, so all are cleared here.
 */
export async function forkWorkspace(env: ExecutionEnv, cwd: string, bases: Record<string, string>, root: string, count: number): Promise<Fork> {
	await must(env, ["rm", "-rf", `${cwd}.branches`], 300);
	await must(env, ["mkdir", "-p", root]);
	const folders = await repositoryFolders(env, bases);
	const repositories: Fork["repositories"] = [];
	for (const [index, folder] of folders.entries()) {
		const store = `${root}/store-${index}`;
		const tree = join(cwd, folder);
		await initStore(env, store, tree, bases[folder] ?? EMPTY_TREE);
		const git = (...args: string[]) => must(env, gitCommand(store, tree, args, IDENTITY), 300);
		await git("add", "-A", ...scopeOf(folder, folders));
		const base = (await git("commit-tree", "-m", "fork", (await git("write-tree")).trim())).trim();
		repositories.push({ folder, store, base });
	}
	const copies = Array.from({ length: count }, (_, index) => `${root}/${index + 1}`);
	// Shares the blocks where the file system can: --reflink on Linux, -c on macOS. Otherwise the files are copied for real.
	for (const copy of copies) {
		await must(env, ["sh", "-c", 'cp -a --reflink=auto "$1" "$2" 2>/dev/null || { rm -rf "$2"; cp -Rpc "$1" "$2" 2>/dev/null; } || { rm -rf "$2"; cp -Rp "$1" "$2"; }', "copy", cwd, copy], 600);
	}
	return { root, copies, repositories };
}

/**
 * Brings the work of all branches into the workspace the fork was made from, in order. A conflict does not stop it:
 * the file keeps git's markers, or one side when it cannot hold markers. Can run again after an interruption, because
 * it first takes the workspace back to the fork.
 */
export async function mergeBranches(env: ExecutionEnv, cwd: string, fork: Fork, envOf: (copy: string) => Promise<ExecutionEnv>): Promise<Conflict[]> {
	const conflicts: Conflict[] = [];
	const known = fork.repositories.map((repository) => repository.folder);
	const added = await Promise.all(fork.copies.map(async (copy) => (await repositoryFolders(await envOf(copy), {})).filter((folder) => !known.includes(folder))));
	for (const { folder, store, base } of fork.repositories) {
		const tree = join(cwd, folder);
		const git = (...args: string[]) => must(env, gitCommand(store, tree, args, IDENTITY), 300);
		await must(env, ["mkdir", "-p", tree]);
		await git("update-ref", "--no-deref", "HEAD", base);
		await git("reset", "-q", "--hard", base);
		await git("clean", "-fdq", "-e", "node_modules");
		for (const [index, copy] of fork.copies.entries()) {
			const theirs = join(copy, folder);
			await must(env, ["mkdir", "-p", theirs]);
			// An index of its own, so the one of the merge stays as it is.
			const branch = async (...args: string[]) => must(env, gitCommand(store, theirs, args, [...IDENTITY, `GIT_INDEX_FILE=${store}/branch-index`]), 300);
			await branch("read-tree", base);
			await branch("add", "-A", ...scopeOf(folder, [...known, ...added[index]!]));
			const commit = (await branch("commit-tree", "-p", base, "-m", `branch ${index + 1}`, (await branch("write-tree")).trim())).trim();
			// Conflict markers carry this name.
			const name = `part-${index + 1}`;
			await git("update-ref", `refs/heads/${name}`, commit);
			const merged = await run(env, gitCommand(store, tree, ["merge", "-q", "--no-ff", "--no-edit", "-m", `merge ${name}`, name], IDENTITY), { timeout: 300 });
			if (merged.exitCode === 0) continue;
			// Through a file and NUL-separated: command output is cut off when long, and git quotes odd names in lines.
			const unmerged = `${fork.root}/unmerged`;
			await git("diff", "--name-only", "--diff-filter=U", "-z", `--output=${unmerged}`);
			const files = getOrThrow(await env.readTextFile(unmerged, BACKGROUND_CONTEXT)).split("\0").filter(Boolean);
			if (files.length === 0) throw new Error(`Merging branch ${index + 1} failed:\n${merged.output.slice(-2_000)}`);
			conflicts.push(...files.map((file) => ({ file: folder ? `${folder}/${file}` : file, branch: index + 1 })));
			await git("add", "-A", ...scopeOf(folder, known));
			await git("commit", "-q", "--no-verify", "--allow-empty", "-m", `merge ${index + 1}, with conflicts`);
		}
	}
	/**
	 * Whether the merge changed something under `folder`. A branch's own commit leaves what lies under its new
	 * repository as it was, so a change there is another branch's.
	 */
	const changed = async (folder: string) => {
		for (const repository of fork.repositories) {
			// The known repositories inside the folder, and the closest one around it.
			const inside = within(repository.folder, folder);
			const around = within(folder, repository.folder) && !known.some((other) => other !== repository.folder && other.length > repository.folder.length && within(folder, other));
			if (!inside && !around) continue;
			const path = inside ? "." : folder.slice(repository.folder ? repository.folder.length + 1 : 0);
			const command = gitCommand(repository.store, join(cwd, repository.folder), ["diff", "--quiet", "--no-ext-diff", repository.base, "HEAD", "--", `:(literal)${path}`]);
			const { exitCode, output } = await run(env, command, { timeout: 300 });
			if (exitCode === 1) return true;
			if (exitCode !== 0) throw new Error(`Could not compare "${folder}" with the fork:\n${output.slice(-2_000)}`);
		}
		return false;
	};
	// A repository a branch made, such as a scaffolded app, comes over whole. That is a conflict when an earlier branch
	// made one in the same place, or when others changed files there, which copying would undo.
	for (const [index, folders] of added.entries()) {
		for (const folder of folders.filter((one) => !folders.some((other) => other !== one && one.startsWith(`${other}/`)))) {
			const target = join(cwd, folder);
			const taken = added.slice(0, index).some((earlier) => earlier.some((other) => within(folder, other) || within(other, folder)));
			if (taken || (await changed(folder))) conflicts.push({ file: folder, branch: index + 1 });
			else await must(env, ["sh", "-c", 'rm -rf "$2" && mkdir -p "$(dirname "$2")" && cp -Rp "$1" "$2"', "copy", join(fork.copies[index]!, folder), target], 600);
		}
	}
	return conflicts;
}

/** Those of `files` that still hold conflict markers. One that is gone was resolved by deleting it. */
export async function markedFiles(env: ExecutionEnv, files: string[]): Promise<string[]> {
	const marked: string[] = [];
	for (const file of new Set(files)) {
		const { exitCode } = await run(env, ["sh", "-c", '[ ! -f "$1" ] || ! grep -qE "^(<<<<<<<|>>>>>>>) " -- "$1"', "check", file], { timeout: 60 });
		if (exitCode !== 0) marked.push(file);
	}
	return marked;
}

const join = (base: string, path: string) => (path ? `${base}/${path}` : base);
const within = (path: string, folder: string) => folder === "" || path === folder || path.startsWith(`${folder}/`);
