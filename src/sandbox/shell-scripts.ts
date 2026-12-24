/** The POSIX shell behind the remote file operations: quoting, script fragments and reading what they print. */
import { posix } from "node:path";
import { FileError, type FileErrorCode, type FileInfo, type FileKind } from "@earendil-works/pi-durable/env";

/** Bytes of quoted paths put into one command; InstaBox takes at most 64 KiB. */
const BATCH_BYTES = 30_000;
const KINDS: Record<string, FileKind> = { f: "file", d: "directory", l: "symlink" };

export function quote(word: string): string {
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

function codeOfStderr(stderr: string): FileErrorCode {
	if (/No such file or directory$/m.test(stderr)) return "not_found";
	if (/(Permission denied|Operation not permitted)$/m.test(stderr)) return "permission_denied";
	if (/Not a directory$/m.test(stderr)) return "not_directory";
	if (/[Ii]s a directory$/m.test(stderr)) return "is_directory";
	if (/Invalid argument$/m.test(stderr)) return "invalid";
	return "unknown";
}

/** Exit statuses the scripts below use to name a failure themselves. */
const EXIT_CODES: Record<number, FileErrorCode> = { 90: "not_directory", 91: "is_directory", 92: "invalid" };

/** The error of a script that exited with a status other than 0. */
export function scriptError(exitCode: number, stderr: string, path: string | undefined): FileError {
	const code = EXIT_CODES[exitCode] ?? codeOfStderr(stderr);
	return new FileError(code, stderr.trim() || code.replaceAll("_", " "), path);
}

/** Fails with the message `ls` gives for a path that cannot be reached. */
export const mustExist = (p: string) => `[ -e ${p} ] || [ -L ${p} ] || { ls -d ${p} >/dev/null; exit 1; }`;
export const mustBeDirectory = (p: string) => `${mustExist(p)}\n[ -d ${p} ] || exit 90`;

/** Prints `<kind> <size> <mtime in seconds>` per path, in order; kind `-` means gone. */
export function statScript(paths: string[], follow: boolean): string {
	const link = follow ? "" : `if [ -L "$f" ]; then k=l; el`;
	const flag = follow ? "-L " : "";
	return `for f in ${paths.map(quote).join(" ")}; do
${link}if [ -d "$f" ]; then k=d; elif [ -f "$f" ]; then k=f; elif [ -e "$f" ]; then k=o; else k=-; fi
if s=$(stat ${flag}-c '%s %.9Y' "$f" 2>/dev/null || stat ${flag}-f '%z %Fm' "$f" 2>/dev/null); then echo "$k $s"; else echo -; fi
done`;
}

/** The entries of `statScript`'s output that still exist and are files, directories or links. */
export function parseStats(paths: string[], stdout: string): FileInfo[] {
	const lines = stdout.split("\n");
	return paths.flatMap((path, index) => {
		const [letter = "-", size, mtime] = (lines[index] ?? "-").split(" ");
		const kind = KINDS[letter];
		if (!kind) return [];
		return [{ name: posix.basename(path), path, kind, size: Number(size), mtimeMs: Number(mtime) * 1000 }];
	});
}

export function batches(paths: string[]): string[][] {
	const all: string[][] = [];
	let batch: string[] = [];
	let length = 0;
	for (const path of paths) {
		const size = Buffer.byteLength(quote(path)) + 1;
		if (batch.length > 0 && length + size > BATCH_BYTES) {
			all.push(batch);
			batch = [];
			length = 0;
		}
		batch.push(path);
		length += size;
	}
	if (batch.length > 0) all.push(batch);
	return all;
}
