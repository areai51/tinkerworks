import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ValidateFunction } from "ajv/dist/2020.js";
import { parseDocument } from "yaml";
import type { FactoryIssue } from "../contracts.ts";
import { asksFor, isRaw } from "./raw.ts";
import type { Raw } from "./raw.ts";
import { violations } from "./schemas.ts";

interface Tree {
	/** Relative path (with "/") -> bytes. Dotfiles are left out. */
	files: Map<string, Buffer>;
	symlinks: string[];
	problems: FactoryIssue[];
}

/** Every non-dot file under root. Symlinks are listed, never followed. */
async function readTree(root: string): Promise<Tree> {
	const tree: Tree = { files: new Map(), symlinks: [], problems: [] };
	const fail = (path: string, error: unknown) =>
		tree.problems.push({ severity: "error", path, message: `cannot read: ${(error as Error).message}` });
	async function visit(dir: string, prefix: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch (error) {
			fail(prefix || ".", error);
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = join(dir, entry.name);
			try {
				const stat = await lstat(full);
				if (stat.isSymbolicLink()) tree.symlinks.push(path);
				else if (stat.isDirectory()) await visit(full, path);
				else if (stat.isFile()) tree.files.set(path, await readFile(full));
				else fail(path, new Error("not a regular file"));
			} catch (error) {
				fail(path, error);
			}
		}
	}
	try {
		await visit(await realpath(root), "");
	} catch (error) {
		fail(".", error);
	}
	return tree;
}

const normalizeText = (s: string): string => s.replace(/^﻿/, "").replace(/\r\n?/g, "\n");

interface Markdown {
	data: Raw;
	body: string;
}

export type Source = Awaited<ReturnType<typeof openSource>>;

/** A factory's files, the issues found in them, and which of them anything has read. */
export async function openSource(root: string) {
	const tree = await readTree(root);
	const files = [...tree.files.keys()].sort();
	const issues: FactoryIssue[] = [...tree.problems];
	const error = (path: string, message: string) => issues.push({ severity: "error", path, message });
	const warn = (path: string, message: string) => issues.push({ severity: "warning", path, message });
	const used = new Set<string>();
	for (const link of tree.symlinks) error(link, "symlinks are not allowed in a factory");

	const hash = createHash("sha256");
	for (const path of files) {
		const content = tree.files.get(path)!;
		hash.update(`${path}\0${content.length}\0`).update(content);
	}
	const revision = hash.digest("hex");

	const has = (path: string): boolean => tree.files.has(path);
	/** A file's content as it is. Like every read, it marks the file as used. */
	const bytes = (path: string): Buffer => {
		used.add(path);
		return tree.files.get(path)!;
	};
	const text = (path: string): string => normalizeText(bytes(path).toString("utf8"));
	const isUsed = (path: string): boolean => used.has(path);

	function parse(path: string, source: string): Raw | undefined {
		try {
			const document = parseDocument(source, { uniqueKeys: true });
			if (document.errors.length) {
				for (const e of document.errors) error(path, `invalid YAML: ${e.message.split("\n")[0]}`);
				return undefined;
			}
			const value: unknown = document.toJS() ?? {};
			if (isRaw(value)) return value;
			error(path, "must be a YAML mapping");
		} catch (e) {
			error(path, `invalid YAML: ${(e as Error).message}`);
		}
		return undefined;
	}

	const yaml = (path: string): Raw | undefined => parse(path, text(path));

	function markdown(path: string): Markdown | undefined {
		const lines = text(path).split("\n");
		const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
		if (lines[0]?.trimEnd() !== "---" || end < 0) {
			error(path, "must start with a frontmatter block fenced by --- lines");
			return undefined;
		}
		const data = parse(path, lines.slice(1, end).join("\n"));
		return data && { data, body: lines.slice(end + 1).join("\n").trim() };
	}

	function check(path: string, validate: ValidateFunction, value: unknown, at = ""): boolean {
		const messages = violations(validate, value);
		for (const message of messages ?? []) error(path, at + message);
		return messages === undefined;
	}

	function unsupported(path: string, value: Raw, keys: string[], where = ""): void {
		for (const key of keys) {
			// An empty networkPolicy is not nothing: it denies all egress.
			const present = key === "networkPolicy" ? value[key] !== undefined && value[key] !== null : asksFor(value[key]);
			if (present) error(path, `${where}"${key}" is not supported by TinkerWorks`);
		}
	}

	/** Names of `<top>/<name>/...` directories; files are what each contains, relative to it. */
	function directories(top: string): Map<string, string[]> {
		const found = new Map<string, string[]>();
		for (const path of files) {
			if (!path.startsWith(`${top}/`)) continue;
			const [name, ...rest] = path.slice(top.length + 1).split("/");
			if (!name || rest.length === 0) continue;
			if (!found.has(name)) found.set(name, []);
			found.get(name)!.push(rest.join("/"));
		}
		for (const name of found.keys()) {
			if (name.startsWith("@")) error(`${top}/${name}`, "shared component overrides are not supported by TinkerWorks");
			else if (name === "__proto__") error(`${top}/${name}`, "reserved name");
		}
		for (const name of [...found.keys()]) if (name.startsWith("@") || name === "__proto__") found.delete(name);
		return found;
	}

	return { files, issues, revision, error, warn, has, text, bytes, isUsed, yaml, markdown, check, unsupported, directories };
}
