import assert from "node:assert/strict";
import { chmod, readFile, readdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BadPathError, ConflictError, InvalidFactoryError, readFactoryFile, writeFactoryFiles } from "../../src/factory/files.ts";
import { makeFactory, markdown, tempDir, writeTree } from "./helpers.ts";

const BUILDER = "workers/builder/worker.md";
const read = (root: string, path: string) => readFile(join(root, path), "utf8");
const snapshot = async (root: string) => (await readdir(root, { recursive: true })).sort();

describe("editing", { concurrency: true }, () => {
	it("reads, updates, creates and deletes", async () => {
		const root = await makeFactory();
		const file = await readFactoryFile(root, BUILDER);
		assert.equal(file.content, await read(root, BUILDER));
		const next = markdown({}, "Changed.");
		const { result } = await writeFactoryFiles(root, [{ path: BUILDER, content: next, baseHash: file.hash }]);
		assert.equal(result.factory?.workers.builder?.prompt, "Changed.");
		assert.equal(result.factory?.root, root);
		await writeFactoryFiles(root, [{ path: "skills/a/SKILL.md", content: "s", baseHash: null }]);
		assert.equal(await read(root, "skills/a/SKILL.md"), "s");
		await writeFactoryFiles(root, [{ path: "skills/a/SKILL.md", content: null }]);
		assert.ok(!(await snapshot(root)).some((p) => p.startsWith("skills") || p.includes(".tw-tmp")));
	});

	it("keeps a file's mode", async () => {
		const root = await makeFactory();
		await chmod(join(root, BUILDER), 0o755);
		await writeFactoryFiles(root, [{ path: BUILDER, content: markdown({}, "x") }]);
		assert.equal((await stat(join(root, BUILDER))).mode & 0o777, 0o755);
	});

	it("rejects stale hashes, existing files and missing deletes", async () => {
		const root = await makeFactory();
		for (const change of [
			{ path: BUILDER, content: "x", baseHash: "0".repeat(64) },
			{ path: BUILDER, content: "x", baseHash: null },
			{ path: "stages/new.md", content: "x", baseHash: "0".repeat(64) },
			{ path: "stages/new.md", content: null },
		])
			await assert.rejects(writeFactoryFiles(root, [change]), ConflictError);
	});

	it("leaves the disk untouched when the result would be invalid", async () => {
		const root = await makeFactory();
		const before = [await snapshot(root), await read(root, BUILDER)];
		await assert.rejects(
			writeFactoryFiles(root, [{ path: "stages/x.md", content: "x" }, { path: BUILDER, content: null }]),
			(e: unknown) => e instanceof InvalidFactoryError && e.issues.some((i) => /worker "builder" does not exist/.test(i.message)),
		);
		assert.deepEqual([await snapshot(root), await read(root, BUILDER)], before);
	});

	it("applies changes that are only valid together", async () => {
		const root = await makeFactory();
		const yaml = await read(root, "factory.yaml");
		const { result } = await writeFactoryFiles(root, [
			{ path: "factory.yaml", content: yaml.replace("worker: builder", "worker: coder") },
			{ path: "workers/coder/worker.md", content: markdown({}) },
			{ path: BUILDER, content: null },
		]);
		assert.deepEqual(Object.keys(result.factory!.workers).sort(), ["coder", "foreman"]);
		assert.ok(!(await snapshot(root)).includes("workers/builder"));
	});

	it("rejects bad paths", async () => {
		const root = await makeFactory();
		const paths = ["", "/etc/passwd", "../x", "stages/../../x", "stages/./a", "stages//a", "a/", ".git/config", "stages/.hidden", "a\\b", "a\0b", "workers", "factory.yaml/x"];
		for (const path of paths) {
			await assert.rejects(writeFactoryFiles(root, [{ path, content: "x" }]), BadPathError, path);
			await assert.rejects(readFactoryFile(root, path), BadPathError, path);
		}
		await assert.rejects(readFactoryFile(root, "stages/missing.md"), BadPathError);
		await assert.rejects(writeFactoryFiles(root, [{ path: "stages/a.md", content: "x".repeat(1024 * 1024 + 1) }]), BadPathError);
		await assert.rejects(writeFactoryFiles(root, [{ path: "stages/a.md", content: "x" }, { path: "stages/A.md", content: "y" }]), BadPathError);
		await assert.rejects(writeFactoryFiles(root, [{ path: "stages/a", content: "x" }, { path: "stages/a/b", content: "y" }]), BadPathError);
	});

	it("will not go through a symlink", async () => {
		const outside = await tempDir();
		await writeTree(outside, { "secret.md": "secret" });
		const root = await makeFactory();
		await symlink(outside, join(root, "stages"));
		await symlink(join(outside, "secret.md"), join(root, "leak.md"));
		for (const path of ["stages/secret.md", "stages/new.md", "leak.md"]) {
			await assert.rejects(readFactoryFile(root, path), BadPathError);
			await assert.rejects(writeFactoryFiles(root, [{ path, content: "x" }]), BadPathError);
		}
		assert.deepEqual(await readdir(outside), ["secret.md"]);
		assert.equal(await read(outside, "secret.md"), "secret");
	});

	it("rolls back when applying fails midway", { skip: process.getuid?.() === 0 }, async () => {
		const root = await makeFactory({ "stages/locked/a.md": "a" });
		const before = [await snapshot(root), await read(root, BUILDER)];
		await chmod(join(root, "stages/locked"), 0o555);
		try {
			await assert.rejects(
				writeFactoryFiles(root, [
					{ path: BUILDER, content: markdown({}, "new") },
					{ path: "skills/s/SKILL.md", content: "s" },
					{ path: "stages/locked/a.md", content: "b" },
				]),
				{ code: "EACCES" },
			);
		} finally {
			await chmod(join(root, "stages/locked"), 0o755);
		}
		assert.deepEqual([await snapshot(root), await read(root, BUILDER)], before);
	});

	it("serialises concurrent writes to one root", async () => {
		const root = await makeFactory();
		const { hash } = await readFactoryFile(root, BUILDER);
		const results = await Promise.allSettled(
			["a", "b", "c"].map((body) => writeFactoryFiles(root, [{ path: BUILDER, content: markdown({}, body), baseHash: hash }])),
		);
		// Whoever comes first wins; the others find out instead of overwriting it.
		const [winner, ...others] = results.toSorted((a, b) => a.status.localeCompare(b.status));
		assert.equal(winner!.status, "fulfilled");
		assert.ok(others.every((r) => r.status === "rejected" && r.reason instanceof ConflictError));
	});
});
