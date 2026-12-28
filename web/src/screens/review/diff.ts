export interface DiffLine {
	sign: "+" | "-" | " " | "\\";
	text: string;
	old?: number;
	new?: number;
}

export interface DiffFile {
	path: string;
	oldPath?: string;
	status: "modified" | "added" | "deleted" | "renamed" | "copied";
	binary: boolean;
	added: number;
	removed: number;
	hunks: { header: string; lines: DiffLine[] }[];
}

// Git quotes paths as C strings, with octal escapes for individual UTF-8 bytes.
function pathOf(raw: string, prefix = false) {
	let path = raw.split("\t", 1)[0]!;
	if (path.startsWith('"') && path.endsWith('"')) {
		const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
		path = path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\./g, (part) => {
			if (part.length === 2) return escapes[part[1]!] ?? part[1]!;
			return new TextDecoder().decode(Uint8Array.from(part.split("\\").slice(1), (oct) => parseInt(oct, 8)));
		});
	}
	return prefix ? path.replace(/^[ab]\//, "") : path;
}

function startFile(names: string): DiffFile {
	// Unquoted names may contain spaces. Rename metadata and ---/+++ refine these guesses.
	const pair = /^("(?:[^"\\]|\\.)*"|.*?) ("b\/.*"|b\/.*)$/.exec(names);
	const oldPath = pathOf(pair?.[1] ?? names, true);
	const path = pair ? pathOf(pair[2]!, true) : oldPath;
	return { oldPath, path, status: "modified", binary: false, added: 0, removed: 0, hunks: [] };
}

export function parseDiff(patch: string): DiffFile[] {
	const files: DiffFile[] = [];
	if (typeof patch !== "string") return files;
	let file: DiffFile | undefined;
	let lines: DiffLine[] | undefined;
	let old = 0, next = 0, left = 0;
	const rows = patch.split(/\r?\n/);
	for (const [i, row] of rows.entries()) {
		if (row.startsWith("diff --git ")) {
			file = startFile(row.slice(11));
			files.push(file);
			lines = undefined;
			continue;
		}
		if (lines && row.startsWith("\\ No newline")) {
			lines.push({ sign: "\\", text: row.slice(1) });
			continue;
		}
		const sign = row[0];
		if (file && lines && left > 0 && (sign === "+" || sign === "-" || sign === " ")) {
			const line: DiffLine = { sign, text: row.slice(1) };
			if (sign !== "+") { line.old = old++; left--; }
			if (sign !== "-") { line.new = next++; left--; }
			if (sign === "+") file.added++;
			if (sign === "-") file.removed++;
			lines.push(line);
			continue;
		}
		if (row.startsWith("--- ") && rows[i + 1]?.startsWith("+++ ")) {
			if (!file || file.hunks.length || file.binary) {
				file = startFile("");
				files.push(file);
			}
			lines = undefined;
			const before = pathOf(row.slice(4), true);
			const after = pathOf(rows[i + 1]!.slice(4), true);
			file.oldPath = before === "/dev/null" ? undefined : before;
			file.path = after === "/dev/null" ? before : after;
			if (!file.oldPath) file.status = "added";
			else if (after === "/dev/null") file.status = "deleted";
			continue;
		}
		if (!file) continue;
		const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
		if (header) {
			old = Number(header[1]);
			next = Number(header[3]);
			left = Number(header[2] ?? 1) + Number(header[4] ?? 1);
			lines = undefined;
			if (![old, next, left, old + left, next + left].every(Number.isSafeInteger)) continue;
			lines = [];
			file.hunks.push({ header: row, lines });
		} else if (row.startsWith("new file mode ")) {
			file.status = "added";
			file.oldPath = undefined;
		} else if (row.startsWith("deleted file mode ")) file.status = "deleted";
		else if (/^(rename|copy) from /.test(row)) file.oldPath = pathOf(row.slice(row.indexOf(" from ") + 6));
		else if (/^(rename|copy) to /.test(row)) {
			file.status = row.startsWith("rename") ? "renamed" : "copied";
			file.path = pathOf(row.slice(row.indexOf(" to ") + 4));
		} else if (row === "GIT binary patch" || row.startsWith("Binary files ")) file.binary = true;
	}
	return files;
}
