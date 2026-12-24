import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { forkWorkspace, markedFiles, mergeBranches } from "../../src/engine/branches.ts";
import { prepareWorkspace, workspacePatch } from "../../src/engine/workspace.ts";
import { localSandboxes } from "../../src/sandbox/local.ts";

/** A repository with one commit, then uncommitted work and an installed package on top. */
async function world(t: TestContext) {
	const folder = await mkdtemp(join(tmpdir(), "tw-branches-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const sandboxes = localSandboxes(folder);
	const ref = await sandboxes.create("task", { name: "here", provider: "local", setupCommands: [] });
	const envOf = async (cwd: string) => sandboxes.env({ ...ref, cwd }, {});
	const env = await envOf(ref.cwd);
	await prepareWorkspace(env, env, [], [], false);
	const sh = (script: string, cwd = ref.cwd) => execFileSync("sh", ["-ec", script], { cwd, encoding: "utf8" });
	sh(`git config user.name t; git config user.email t@localhost
		printf '1\\n2\\n3\\n4\\n5\\n6\\n7\\n8\\n9\\n' > lines.txt; echo old > gone.txt; echo 'node_modules/\n.env' > .gitignore; printf 'a\\000b' > bin.dat
		git add .; git commit -qm base
		echo early > early.txt; mkdir -p node_modules/x; echo x > node_modules/x/i.js; echo local > .env`);
	const bases = { "": sh("git rev-parse HEAD").trim() };
	const fork = (count: number) => forkWorkspace(env, ref.cwd, bases, `${ref.cwd}.branches/1`, count);
	const read = (path: string) => readFile(join(ref.cwd, path), "utf8");
	return { cwd: ref.cwd, env, envOf, sh, bases, fork, read };
}

describe("branches", { concurrency: true }, () => {
	test("every copy has the uncommitted work, installed packages and ignored files", async (t) => {
		const { fork } = await world(t);
		const { copies } = await fork(2);
		for (const copy of copies) for (const path of ["early.txt", "node_modules/x/i.js", ".env", ".git/HEAD"]) assert.ok(existsSync(join(copy, path)), path);
	});

	test("merges edits of one file, commits, deletions, modes and new files, and leaves the repository's own history alone", async (t) => {
		const { cwd, env, envOf, sh, bases, fork, read } = await world(t);
		const made = await fork(2);
		const [one, two] = made.copies as [string, string];
		sh("sed 's/^1$/one/' lines.txt > n; mv n lines.txt; rm gone.txt; git add -A; git commit -qm work; echo new > 'odd é.txt'", one);
		sh("sed 's/^9$/nine/' lines.txt > n; mv n lines.txt; echo '#!/bin/sh' > run.sh; chmod +x run.sh; echo later >> early.txt", two);
		const head = sh("git rev-parse HEAD; git status --porcelain");
		assert.deepEqual(await mergeBranches(env, cwd, made, envOf), []);
		assert.equal(await read("lines.txt"), "one\n2\n3\n4\n5\n6\n7\n8\nnine\n");
		assert.equal(await read("odd é.txt"), "new\n");
		assert.equal(await read("early.txt"), "early\nlater\n");
		assert.ok(!existsSync(join(cwd, "gone.txt")));
		assert.ok((await stat(join(cwd, "run.sh"))).mode & 0o100);
		assert.equal(await read(".env"), "local\n");
		assert.ok(existsSync(join(cwd, "node_modules/x/i.js")));
		assert.equal(sh("git rev-parse HEAD").trim(), head.split("\n")[0]);
		const patch = await workspacePatch(env, bases);
		assert.ok(patch.includes("+one") && patch.includes("+nine") && patch.includes("deleted file"));

		// An interruption can make it run twice.
		assert.deepEqual(await mergeBranches(env, cwd, made, envOf), []);
		assert.equal(await read("early.txt"), "early\nlater\n");
	});

	test("reports every kind of clash and still brings in the rest", async (t) => {
		const { cwd, env, envOf, sh, fork, read } = await world(t);
		const made = await fork(3);
		const [one, two, three] = made.copies as [string, string, string];
		sh("sed 's/^5$/left/' lines.txt > n; mv n lines.txt; rm gone.txt; printf 'l\\000l' > bin.dat", one);
		sh("sed 's/^5$/right/' lines.txt > n; mv n lines.txt; echo changed > gone.txt; printf 'r\\000r' > bin.dat; echo two > two.txt", two);
		sh("echo three > three.txt", three);
		const conflicts = await mergeBranches(env, cwd, made, envOf);
		assert.deepEqual(conflicts.map(({ file, branch }) => [file, branch]).sort(), [["bin.dat", 2], ["gone.txt", 2], ["lines.txt", 2]]);
		assert.match(await read("lines.txt"), /<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> part-2/);
		assert.deepEqual([await read("two.txt"), await read("three.txt")], ["two\n", "three\n"]);
		assert.deepEqual(await markedFiles(env, conflicts.map((conflict) => conflict.file)), ["lines.txt"]);
		sh("rm lines.txt");
		assert.deepEqual(await markedFiles(env, ["lines.txt"]), []);
	});

	test("a repository a branch creates comes over whole; two of the same are a clash", async (t) => {
		const { cwd, env, envOf, sh, fork, read } = await world(t);
		const made = await fork(3);
		const app = (text: string) => `mkdir app; cd app; git init -q; git config user.name t; git config user.email t@localhost; echo ${text} > a.txt; git add .; git commit -qm a`;
		sh(app("first"), made.copies[0]!);
		sh(app("second"), made.copies[1]!);
		sh("mkdir lib; cd lib; git init -q; echo lib > l.txt", made.copies[2]!);
		assert.deepEqual(await mergeBranches(env, cwd, made, envOf), [{ file: "app", branch: 2 }]);
		assert.deepEqual([await read("app/a.txt"), await read("lib/l.txt")], ["first\n", "lib\n"]);
		assert.ok(existsSync(join(cwd, "app/.git/HEAD")));
	});

	const scaffold = "git init -q; git config user.name t; git config user.email t@localhost";

	test("a repository a branch creates does not remove what another branch wrote in its folder", async (t) => {
		const { cwd, env, envOf, sh, fork, read } = await world(t);
		const made = await fork(2);
		sh(`mkdir app; cd app; ${scaffold}; echo pkg > package.json`, made.copies[0]!);
		sh("mkdir -p app/api; echo handler > app/api/route.ts", made.copies[1]!);
		for (const _again of [1, 2]) {
			assert.deepEqual(await mergeBranches(env, cwd, made, envOf), [{ file: "app", branch: 1 }]);
			assert.equal(await read("app/api/route.ts"), "handler\n");
		}
	});

	test("a branch that makes an existing folder a repository does not undo another branch's edit there", async (t) => {
		const { cwd, env, envOf, sh, fork, read } = await world(t);
		sh("mkdir app; echo old > app/a.txt");
		const made = await fork(2);
		sh(`cd app; ${scaffold}`, made.copies[0]!);
		sh("echo new > app/a.txt", made.copies[1]!);
		for (const _again of [1, 2]) {
			assert.deepEqual(await mergeBranches(env, cwd, made, envOf), [{ file: "app", branch: 1 }]);
			assert.equal(await read("app/a.txt"), "new\n");
		}
	});

	test("clashes are all found, whatever the names and however many", async (t) => {
		const { cwd, env, envOf, sh, fork } = await world(t);
		const made = await fork(2);
		const write = (side: string) =>
			`echo ${side} > 'a"b\\c.txt'; mkdir -p some/rather/long/folder/name; i=0; while [ $i -lt 700 ]; do echo ${side} > some/rather/long/folder/name/file-number-$i.txt; i=$((i+1)); done`;
		sh(write("left"), made.copies[0]!);
		sh(write("right"), made.copies[1]!);
		const files = (await mergeBranches(env, cwd, made, envOf)).map((conflict) => conflict.file);
		assert.equal(files.length, 701);
		assert.ok(files.includes('a"b\\c.txt'), "the name with a quote and a backslash");
		assert.equal((await markedFiles(env, files)).length, 701);
	});

	/** Both branches change one line, so the merge commits the workspace as it finds it; `more` runs in the first. */
	const clash = async (t: TestContext, more: string, seed = "true") => {
		const made = await world(t);
		made.sh(seed);
		const fork = await made.fork(2);
		made.sh(`echo left > early.txt; ${more}`, fork.copies[0]!);
		made.sh("echo right > early.txt", fork.copies[1]!);
		return { ...made, made: fork };
	};

	for (const [name, commit] of [["without", "true"], ["with", "git add .; git commit -qm a"]] as const) {
		test(`a second merge takes a new repository ${name} a commit as the first did`, async (t) => {
			const { cwd, env, envOf, made, read } = await clash(t, `mkdir -p app/lib; cd app; ${scaffold}; echo a > a.txt; ${commit}; cd lib; git init -q; echo l > l.txt`);
			for (const _again of [1, 2]) {
				assert.deepEqual(await mergeBranches(env, cwd, made, envOf), [{ file: "early.txt", branch: 2 }]);
				assert.deepEqual([await read("app/a.txt"), await read("app/lib/l.txt")], ["a\n", "l\n"]);
				assert.ok(existsSync(join(cwd, "app/.git/HEAD")) && existsSync(join(cwd, "app/lib/.git/HEAD")));
			}
		});
	}

	test("a second merge completes a repository that was only half copied", async (t) => {
		const { cwd, env, envOf, made, sh, read } = await clash(t, `mkdir app; cd app; ${scaffold}; echo whole > a.txt; echo other > b.txt; git add .; git commit -qm a`);
		sh("mkdir -p app; git init -q app; echo wh > app/a.txt");
		assert.deepEqual(await mergeBranches(env, cwd, made, envOf), [{ file: "early.txt", branch: 2 }]);
		assert.deepEqual([await read("app/a.txt"), await read("app/b.txt")], ["whole\n", "other\n"]);
	});

	for (const [name, other, expected] of [
		["does not clash with its own edits", "true", []],
		["clashes with another branch's edit inside", "echo theirs > site/app/more.txt", [{ file: "site", branch: 1 }]],
	] as const) {
		test(`a branch that makes a repository around a known one ${name}`, async (t) => {
			const { cwd, env, envOf, sh, bases, read } = await world(t);
			sh(`mkdir -p site/app; cd site/app; ${scaffold}; echo old > a.txt; git add .; git commit -qm a`);
			const known = { ...bases, "site/app": sh("git rev-parse HEAD", join(cwd, "site/app")).trim() };
			const made = await forkWorkspace(env, cwd, known, `${cwd}.branches/1`, 2);
			sh(`cd site; ${scaffold}; echo new > app/a.txt; echo page > page.txt`, made.copies[0]!);
			sh(other, made.copies[1]!);
			assert.deepEqual(await mergeBranches(env, cwd, made, envOf), expected);
			assert.equal(await read("site/app/a.txt"), "new\n");
		});
	}

	test("a new repository is never copied through a link that leads out of the workspace", async (t) => {
		const outside = await mkdtemp(join(tmpdir(), "tw-outside-"));
		t.after(() => rm(outside, { recursive: true, force: true }));
		const { cwd, env, envOf, sh, fork } = await world(t);
		sh(`mkdir app; cd app; ${scaffold}; echo precious > mine.txt`, outside);
		sh("mkdir x; echo keep > x/keep.txt");
		const made = await fork(2);
		sh(`rm -r x; ln -s '${outside}' x`, made.copies[0]!);
		sh(`mkdir x/app; cd x/app; ${scaffold}; echo theirs > a.txt`, made.copies[1]!);
		for (const _again of [1, 2]) {
			const conflicts = await mergeBranches(env, cwd, made, envOf);
			assert.ok(conflicts.some(({ file, branch }) => file === "x/app" && branch === 2), JSON.stringify(conflicts));
			assert.ok(existsSync(join(outside, "app/mine.txt")) && existsSync(join(outside, "app/.git/HEAD")));
			assert.ok(!existsSync(join(outside, "app/a.txt")));
		}
	});
});
