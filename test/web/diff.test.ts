import assert from "node:assert/strict";
import test from "node:test";
import { parseDiff } from "../../web/src/screens/review/diff.ts";

test("counts changes across hunks and keeps both coordinates and newline markers", () => {
	const [file] = parseDiff(`diff --git a/a b/a
--- a/a
+++ b/a
@@ -1,2 +1,3 @@ heading
 same
--- deleted
+++ inserted
+extra
@@ -10 +11 @@
-before
\\ No newline at end of file
+after
\\ No newline at end of file`);
	assert.equal(file?.added, 3);
	assert.equal(file?.removed, 2);
	assert.deepEqual(file?.hunks.flatMap(h => h.lines.map(l => [l.old, l.new])), [
		[1,1], [2,undefined], [undefined,2], [undefined,3],
		[10,undefined], [undefined,undefined], [undefined,11], [undefined,undefined],
	]);
	assert.equal(file?.hunks[0]?.lines[1]?.text, "-- deleted");
});

test("new, deleted, renamed and binary files including quoted UTF-8", () => {
	const files = parseDiff(String.raw`diff --git a/my file b/my file
new file mode 100644
--- /dev/null
+++ b/my file
@@ -0,0 +1 @@
+x
diff --git a/gone b/gone
deleted file mode 100644
--- a/gone
+++ /dev/null
@@ -1 +0,0 @@
-x
diff --git a/old "b/\303\251\t\""
rename from old
rename to "\303\251\t\""
diff --git "a/tab\t" "b/tab\t"
Binary files differ
diff --git a/img b/img
GIT binary patch
literal 123`);
	assert.deepEqual(files.map(f => [f.path, f.status, f.binary]), [
		["my file","added",false], ["gone","deleted",false], ['é\t"', "renamed",false],
		["tab\t","modified",true], ["img","modified",true],
	]);
	assert.equal(files[2]?.oldPath, "old");
	assert.equal(files[0]?.added, 1);
	assert.equal(files[1]?.removed, 1);
});

test("plain unified input, CRLF, truncated or malformed patches", () => {
	assert.equal(parseDiff("--- path\r\n+++ path\r\n@@ -1 +1 @@\r\n+ok")[0]?.path, "path");
	for (const input of ["", "\0\ud800", "@@ -1 +1 @@\n+", 'diff --git "a/\\777" b/x\nrename from "',
		"diff --git a/u b/u\n@@ -" + "9".repeat(500) + " +1 @@\n-odd", "--- x\n+++ y\n@@ ???", "diff --git\n",
		"--- a\n+++ b\n@@ -1,2 +1,2 @@\n+short"]) {
		assert.doesNotThrow(() => parseDiff(input));
	}
	for (const odd of [undefined, null, 42, {}, []]) {
		assert.doesNotThrow(() => parseDiff(odd as unknown as string));
	}
});
