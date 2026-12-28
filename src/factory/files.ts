/** Safe reading and editing of factory files: what the web API is allowed to touch, and only if the result loads. */
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, stat, symlink, writeFile, readlink, copyFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { Factory, FactoryFile, FactoryIssue, LoadResult } from "../contracts.ts";
import { loadFactory } from "./load.ts";
import { openSource } from "./source.ts";

const MAX_BYTES = 1024 * 1024;

export interface FileChange {
	path: string;
	/** null deletes the file. */
	content: string | null;
	/** When given, the current sha256 must equal it; null means the file must not exist. */
	baseHash?: string | null;
	/** When given, the factory revision must still equal it when the write runs. */
	baseRevision?: string;
}

export class ConflictError extends Error {
	override name = "ConflictError";
}

export class BadPathError extends Error {
	override name = "BadPathError";
}

export class InvalidFactoryError extends Error {
	override name = "InvalidFactoryError";
	issues: FactoryIssue[];
	constructor(issues: FactoryIssue[]) {
		const first = issues.find((i) => i.severity === "error");
		super(first ? `${first.path}: ${first.message}` : "the factory would be invalid");
		this.issues = issues;
	}
}

const sha256 = (content: Buffer): string => createHash("sha256").update(content).digest("hex");
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** Throws unless `path` is a normalised relative path to a non-dot file that crosses no symlink. */
async function checkPath(root: string, path: string): Promise<void> {
	const bad = (why: string) => new BadPathError(`bad path ${JSON.stringify(path)}: ${why}`);
	if (typeof path !== "string" || !path) throw bad("empty");
	if (path.includes("\0") || path.includes("\\")) throw bad("illegal character");
	if (posix.isAbsolute(path)) throw bad("must be relative");
	if (posix.normalize(path) !== path || path.endsWith("/")) throw bad("not normalised");
	const segments = path.split("/");
	if (segments.some((s) => s.startsWith("."))) throw bad("dotfiles and .. are not allowed");
	let current = root;
	for (const [i, segment] of segments.entries()) {
		current = join(current, segment);
		let info;
		try {
			info = await lstat(current);
		} catch (error) {
			if (codeOf(error) === "ENOENT") return;
			throw bad((error as Error).message);
		}
		if (info.isSymbolicLink()) throw bad("goes through a symlink");
		const last = i === segments.length - 1;
		if (last ? !info.isFile() : !info.isDirectory()) throw bad(last ? "not a file" : "a parent is not a directory");
	}
}

async function readIfExists(file: string): Promise<Buffer | null> {
	try {
		return await readFile(file);
	} catch (error) {
		if (codeOf(error) === "ENOENT") return null;
		throw error;
	}
}

export async function readFactoryFile(root: string, path: string): Promise<FactoryFile> {
	const real = await realpath(root);
	await checkPath(real, path);
	const content = await readIfExists(join(real, path));
	if (content === null) throw new BadPathError(`no such file: ${path}`);
	return { path, content: content.toString("utf8"), hash: sha256(content) };
}

async function checkRevisions(root: string, changes: FileChange[]): Promise<void> {
	const expected = new Set(changes.flatMap(({ baseRevision }) => (baseRevision === undefined ? [] : [baseRevision])));
	if (!expected.size) return;
	if (expected.size > 1) throw new BadPathError("changes expect different factory revisions");
	const { revision } = await openSource(root);
	if (!expected.has(revision)) throw new ConflictError("The factory changed since you started editing. Reload it and try again.");
}

async function checkHashes(root: string, changes: FileChange[]): Promise<void> {
	for (const { path, content, baseHash } of changes) {
		const current = await readIfExists(join(root, path));
		if (baseHash !== undefined && (current === null ? null : sha256(current)) !== baseHash)
			throw new ConflictError(`${path} changed since it was read`);
		if (content === null && current === null) throw new ConflictError(`${path} does not exist`);
	}
}

/** Copy of the tree without dot entries. Directories are created fresh, so the copy is always writable. */
async function copyTree(from: string, to: string): Promise<void> {
	for (const entry of await readdir(from, { withFileTypes: true })) {
		if (entry.name.startsWith(".")) continue;
		const source = join(from, entry.name);
		const target = join(to, entry.name);
		if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
		else if (entry.isDirectory()) {
			await mkdir(target);
			await copyTree(source, target);
		} else if (entry.isFile()) await copyFile(source, target);
	}
}

/** Replaces (or with null removes) one file; a reader sees the old content or the new, never part of one. */
async function put(file: string, content: Buffer | string | null, mode: number | undefined): Promise<void> {
	if (content === null) {
		await rm(file, { force: true });
		return;
	}
	await mkdir(dirname(file), { recursive: true });
	const temporary = join(dirname(file), `.tw-tmp-${randomBytes(6).toString("hex")}`);
	try {
		await writeFile(temporary, content, { flag: "wx" });
		if (mode !== undefined) await chmod(temporary, mode);
		await rename(temporary, file);
	} finally {
		await rm(temporary, { force: true });
	}
}

/** Removes directories left empty between `from` and the root. */
async function prune(root: string, from: string): Promise<void> {
	for (let dir = from; dir !== root && dir.startsWith(root); dir = dirname(dir)) {
		try {
			await rmdir(dir);
		} catch {
			return;
		}
	}
}

async function apply(root: string, changes: FileChange[]): Promise<void> {
	const done: { file: string; before: Buffer | null; mode: number | undefined }[] = [];
	try {
		for (const { path, content } of changes) {
			const file = join(root, path);
			const before = await readIfExists(file);
			const mode = before === null ? undefined : (await stat(file)).mode & 0o7777;
			done.push({ file, before, mode });
			await put(file, content, mode);
		}
	} catch (error) {
		const failed: string[] = [];
		for (const { file, before, mode } of done.reverse()) {
			try {
				const now = await readIfExists(file).catch(() => undefined);
				// Leave alone what never changed (e.g. the write that failed).
				if (now === before || (now && before && now.equals(before))) continue;
				await put(file, before, mode);
			} catch {
				failed.push(file);
			}
		}
		for (const { file } of done) await prune(root, dirname(file));
		if (failed.length) throw new Error(`write failed and could not restore ${failed.join(", ")}`, { cause: error });
		throw error;
	}
	for (const { file, before } of done) if (before !== null) await prune(root, dirname(file));
}

const queues = new Map<string, Promise<unknown>>();

export async function writeFactoryFiles(root: string, changes: FileChange[], guard?: (factory: Factory) => void): Promise<{ result: LoadResult }> {
	const real = await realpath(root);
	const run = async (): Promise<{ result: LoadResult }> => {
		const seen = new Set<string>();
		for (const change of changes) {
			await checkPath(real, change.path);
			// Lower case: macOS file systems treat names differing only in case as one file.
			const key = change.path.toLowerCase();
			if (seen.has(key)) throw new BadPathError(`${change.path} is changed twice`);
			seen.add(key);
			if (change.content !== null && typeof change.content !== "string")
				throw new BadPathError(`${change.path}: content must be a string or null`);
			if (change.content !== null && Buffer.byteLength(change.content) > MAX_BYTES)
				throw new BadPathError(`${change.path}: content is larger than 1 MB`);
		}
		await checkRevisions(real, changes);
		await checkHashes(real, changes);

		const scratch = await mkdtemp(join(tmpdir(), "tw-edit-"));
		try {
			await copyTree(real, scratch);
			try {
				for (const { path, content } of changes) {
					const file = join(scratch, path);
					await rm(file, { force: true });
					if (content === null) continue;
					await mkdir(dirname(file), { recursive: true });
					await writeFile(file, content);
				}
			} catch (error) {
				throw new BadPathError(`the changes do not fit the tree: ${(error as Error).message}`);
			}
			const { factory, issues } = await loadFactory(scratch);
			if (!factory) throw new InvalidFactoryError(issues);
			guard?.(factory);
		} finally {
			await rm(scratch, { recursive: true, force: true });
		}

		await checkRevisions(real, changes);
		await checkHashes(real, changes);
		await apply(real, changes);
		return { result: await loadFactory(root) };
	};
	const next = (queues.get(real) ?? Promise.resolve()).then(run, run);
	queues.set(real, next.catch(() => {}));
	return next;
}
