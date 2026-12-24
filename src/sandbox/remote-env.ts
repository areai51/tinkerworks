/**
 * An `ExecutionEnv` for a machine reached over a network: commands and whole-file transfer come from a small transport,
 * everything else is POSIX shell (GNU on the target, portable enough to be tested against BSD tools).
 */
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import {
	type BinaryReader,
	type DirReader,
	err,
	type ExecutionEnv,
	ExecutionError,
	FileError,
	type FileErrorCode,
	type FileInfo,
	type FileKind,
	type FileWatcher,
	LineScanner,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	StreamDecoder,
	type TextLineReader,
} from "@earendil-works/pi-durable/env";

export interface RemoteExecRequest {
	/** A script for bash. */
	command: string;
	cwd?: string;
	env?: Record<string, string>;
	timeoutSeconds: number;
	signal: AbortSignal;
	onOutput?(text: string, stream: "stdout" | "stderr"): void;
}

export interface RemoteTransport {
	/** The file namespace: one per machine. */
	id: string;
	/** Rejects when aborted or when the command could not be run to its end. */
	exec(request: RemoteExecRequest): Promise<{ exitCode: number; timedOut: boolean }>;
	/** Rejects with a `FileError` where the cause is known. */
	readFile(path: string): Promise<Uint8Array>;
	/** Replaces the file, creating missing parent directories. */
	writeFile(path: string, bytes: Uint8Array): Promise<void>;
}

export interface RemoteShellEnvOptions {
	cwd: string;
	/** Added to every command; `exec` options override them. */
	variables?: Record<string, string>;
	/** What `~` stands for in a path; without it `~` is an ordinary name. */
	home?: string;
	/** The longest the transport lets one command run. */
	maxTimeoutSeconds?: number;
}

/** A whole file is held in memory while it is open, so larger ones are refused. */
const MAX_OPEN_BYTES = 64 * 1024 * 1024;
/** Above this, the complete output is not kept for a spill file. */
const MAX_SPILL_BYTES = 32 * 1024 * 1024;
/** Bytes of quoted paths put into one command; InstaBox takes at most 64 KiB. */
const BATCH_BYTES = 30_000;
const FILE_OP_SECONDS = 60;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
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

/** Fails with the message `ls` gives for a path that cannot be reached. */
const mustExist = (p: string) => `[ -e ${p} ] || [ -L ${p} ] || { ls -d ${p} >/dev/null; exit 1; }`;
const mustBeDirectory = (p: string) => `${mustExist(p)}\n[ -d ${p} ] || exit 90`;

/** Prints `<kind> <size> <mtime in seconds>` per path, in order; kind `-` means gone. */
function statScript(paths: string[], follow: boolean): string {
	const link = follow ? "" : `if [ -L "$f" ]; then k=l; el`;
	const flag = follow ? "-L " : "";
	return `for f in ${paths.map(quote).join(" ")}; do
${link}if [ -d "$f" ]; then k=d; elif [ -f "$f" ]; then k=f; elif [ -e "$f" ]; then k=o; else k=-; fi
if s=$(stat ${flag}-c '%s %.9Y' "$f" 2>/dev/null || stat ${flag}-f '%z %Fm' "$f" 2>/dev/null); then echo "$k $s"; else echo -; fi
done`;
}

/** The entries of `statScript`'s output that still exist and are files, directories or links. */
function parseStats(paths: string[], stdout: string): FileInfo[] {
	const lines = stdout.split("\n");
	return paths.flatMap((path, index) => {
		const [letter = "-", size, mtime] = (lines[index] ?? "-").split(" ");
		const kind = KINDS[letter];
		if (!kind) return [];
		return [{ name: posix.basename(path), path, kind, size: Number(size), mtimeMs: Number(mtime) * 1000 }];
	});
}

function batches(paths: string[]): string[][] {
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

function aborted(context: Context, path?: string): void {
	if (context.abortSignal?.aborted) throw new FileError("aborted", "aborted", path);
}

async function attempt<T>(path: string | undefined, run: () => Promise<T>): Promise<Result<T, FileError>> {
	try {
		return ok(await run());
	} catch (error) {
		if (error instanceof FileError) return err(error);
		const cause = error instanceof Error ? error : new Error(String(error));
		return err(new FileError("unknown", cause.message, path, cause));
	}
}

export class RemoteShellEnv implements ExecutionEnv {
	readonly id: string;
	cwd: string;
	#transport: RemoteTransport;
	#variables: Record<string, string>;
	#home: string | undefined;
	#maxTimeout: number;
	#running = new Set<AbortController>();

	constructor(transport: RemoteTransport, options: RemoteShellEnvOptions) {
		this.#transport = transport;
		this.id = transport.id;
		this.cwd = options.cwd;
		this.#variables = options.variables ?? {};
		this.#home = options.home;
		this.#maxTimeout = options.maxTimeoutSeconds ?? 600;
	}

	// ------------------------------------------------------------------ commands

	async exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		const fail = (code: ExecutionError["code"], message: string, cause?: Error) =>
			err<ShellExecResult, ExecutionError>(new ExecutionError(code, message, cause));
		if (context.abortSignal?.aborted) return fail("aborted", "aborted");
		const timeout = options?.timeout;
		if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
			return fail("timeout", "Invalid timeout: must be a finite number of seconds");
		}
		const argv = typeof command === "string" ? undefined : command;
		if (argv && !argv[0]) return fail("spawn_error", "Empty argv: no program to run");

		const env = { ...this.#variables, ...options?.env };
		const badName = Object.keys(env).find((name) => !ENV_NAME.test(name));
		if (badName !== undefined) return fail("spawn_error", `Invalid environment variable name: ${badName}`);
		const cwd = options?.cwd ? this.#resolve(options.cwd) : this.cwd;
		let script = argv ? `exec -- ${argv.map(quote).join(" ")}` : (command as string);
		if (options?.inheritEnv === false) {
			const assignments = Object.entries(env).map(([name, value]) => quote(`${name}=${value}`));
			script = `exec env -i PATH="$PATH" HOME="$HOME" ${assignments.join(" ")} bash -c ${quote(script)}`;
		}

		const controller = new AbortController();
		const signal = context.abortSignal
			? AbortSignal.any([controller.signal, context.abortSignal])
			: controller.signal;
		this.#running.add(controller);

		const spill = options?.spill;
		let kept: string[] | undefined = spill ? [] : undefined;
		let bytes = 0;
		let newlines = 0;
		let spilling = false;
		let callbackError: Error | undefined;
		const onOutput = (text: string, stream: "stdout" | "stderr") => {
			if (callbackError || text === "") return;
			if (spill && kept) {
				kept.push(text);
				bytes += Buffer.byteLength(text);
				for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) newlines++;
				const lines = newlines + (text.endsWith("\n") ? 0 : 1);
				spilling ||= bytes > spill.afterBytes || lines > spill.afterLines;
				if (bytes > MAX_SPILL_BYTES) kept = undefined;
			}
			try {
				options?.onOutput?.(text, context, { stream });
			} catch (error) {
				callbackError = error instanceof Error ? error : new Error(String(error));
				controller.abort();
			}
		};
		/** The complete output as a file on the machine; undefined when not wanted or it could not be written. */
		const spillFile = async (): Promise<string | undefined> => {
			if (!spilling || !kept) return undefined;
			const file = await this.#tempFile("pi-output-", ".log", undefined);
			if (!file.ok) return undefined;
			try {
				await this.#transport.writeFile(file.value, new TextEncoder().encode(kept.join("")));
				return file.value;
			} catch {
				return undefined;
			}
		};
		const failWithSpill = async (code: ExecutionError["code"], message: string, cause?: Error) => {
			const error = new ExecutionError(code, message, cause);
			const spillPath = await spillFile();
			if (spillPath !== undefined) error.spillPath = spillPath;
			return err<ShellExecResult, ExecutionError>(error);
		};

		const limit = this.#maxTimeout;
		const request = { cwd, env, timeoutSeconds: Math.min(timeout ?? limit, limit), signal };
		try {
			const result = await this.#transport.exec({ ...request, command: script, onOutput });
			if (callbackError) return fail("callback_error", callbackError.message, callbackError);
			if (context.abortSignal?.aborted || controller.signal.aborted) return await failWithSpill("aborted", "aborted");
			if (result.timedOut) {
				if (timeout !== undefined && timeout <= limit) return await failWithSpill("timeout", `timeout:${timeout}`);
				// Callers word a "timeout" with their own number, which is not the one that applied here.
				return await failWithSpill(
					"unknown",
					`Command timed out after ${limit} seconds, the longest a sandbox command may run. Start longer jobs in the background (nohup command > log 2>&1 &) and check on them.`,
				);
			}
			if (argv && result.exitCode === 127) {
				const found = await this.#transport.exec({ ...request, command: `command -v -- ${quote(argv[0] as string)}` });
				if (found.exitCode !== 0) return fail("spawn_error", `Program not found: ${argv[0]}`);
			}
			const spillPath = await spillFile();
			return ok({ exitCode: result.exitCode, ...(spillPath === undefined ? {} : { spillPath }) });
		} catch (error) {
			if (callbackError) return fail("callback_error", callbackError.message, callbackError);
			if (signal.aborted) return await failWithSpill("aborted", "aborted");
			if (error instanceof ExecutionError) return err(error);
			const cause = error instanceof Error ? error : new Error(String(error));
			return await failWithSpill("unknown", cause.message, cause);
		} finally {
			this.#running.delete(controller);
		}
	}

	async cleanup(_context: Context): Promise<void> {
		for (const controller of this.#running) controller.abort();
		this.#running.clear();
	}

	// ------------------------------------------------------------------ paths

	#resolve(path: string): string {
		let normalized = path;
		if (this.#home !== undefined && (path === "~" || path.startsWith("~/"))) normalized = this.#home + path.slice(1);
		else if (path.startsWith("file://")) {
			try {
				normalized = fileURLToPath(path);
			} catch {}
		}
		return posix.resolve(this.cwd, normalized);
	}

	async absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
		return ok(this.#resolve(path));
	}

	async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
		return ok(posix.join(...parts));
	}

	// ------------------------------------------------------------------ files

	/** Runs one file operation's script and returns its standard output; a failure is thrown as a `FileError`. */
	async #run(script: string, context: Context | undefined, path?: string): Promise<string> {
		if (context) aborted(context, path);
		if (path?.includes("\0")) throw new FileError("invalid", "Path contains a NUL byte", path);
		const signal = context?.abortSignal ?? new AbortController().signal;
		let stdout = "";
		let stderr = "";
		let result: { exitCode: number; timedOut: boolean };
		try {
			result = await this.#transport.exec({
				command: script,
				cwd: "/",
				env: { LC_ALL: "C" },
				timeoutSeconds: FILE_OP_SECONDS,
				signal,
				onOutput: (text, stream) => {
					if (stream === "stdout") stdout += text;
					else stderr += text;
				},
			});
		} catch (error) {
			if (signal.aborted) throw new FileError("aborted", "aborted", path);
			throw error;
		}
		if (context) aborted(context, path);
		if (result.timedOut) throw new FileError("unknown", "File operation timed out", path);
		if (result.exitCode !== 0) {
			const code = EXIT_CODES[result.exitCode] ?? codeOfStderr(stderr);
			throw new FileError(code, stderr.trim() || code.replaceAll("_", " "), path);
		}
		return stdout;
	}

	/** Resolve `path`, then run `body` with it and its quoted form. */
	#file<T>(
		path: string,
		context: Context,
		body: (absolute: string, quoted: string) => Promise<T>,
	): Promise<Result<T, FileError>> {
		const absolute = this.#resolve(path);
		return attempt(absolute, async () => {
			aborted(context, absolute);
			if (absolute.includes("\0")) throw new FileError("invalid", "Path contains a NUL byte", absolute);
			return body(absolute, quote(absolute));
		});
	}

	async #stat(paths: string[], follow: boolean, context: Context): Promise<FileInfo[]> {
		const infos: FileInfo[] = [];
		for (const batch of batches(paths)) {
			infos.push(...parseStats(batch, await this.#run(statScript(batch, follow), context)));
		}
		return infos;
	}

	async #read(absolute: string, context: Context): Promise<Uint8Array> {
		const bytes = await this.#transport.readFile(absolute);
		aborted(context, absolute);
		return bytes;
	}

	readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		return this.#file(path, context, (absolute) => this.#read(absolute, context));
	}

	readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.#file(path, context, async (absolute) =>
			new TextDecoder("utf-8", { ignoreBOM: true }).decode(await this.#read(absolute, context)),
		);
	}

	openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
		return this.#file(path, context, async (absolute) => {
			const bytes = await this.#read(absolute, context);
			const decoder = new StreamDecoder();
			let text = decoder.decode(bytes) + decoder.decode();
			let closed = false;
			return {
				async readLine(context: Context) {
					if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", absolute));
					if (closed) return err(new FileError("invalid", "Text line reader is closed", absolute));
					if (text === "") return ok(undefined);
					const at = text.indexOf("\n");
					const line = { text: at === -1 ? text : text.slice(0, at), terminated: at !== -1 };
					text = at === -1 ? "" : text.slice(at + 1);
					return ok(line);
				},
				async close() {
					closed = true;
					text = "";
				},
			};
		});
	}

	async readTextLines(
		path: string,
		options: { maxLines?: number } | undefined,
		context: Context,
	): Promise<Result<string[], FileError>> {
		const max = options?.maxLines ?? Number.POSITIVE_INFINITY;
		if (max <= 0) return ok([]);
		const opened = await this.openTextLineReader(path, context);
		if (!opened.ok) return opened;
		const lines: string[] = [];
		while (lines.length < max) {
			const line = await opened.value.readLine(context);
			if (!line.ok) return line;
			if (line.value === undefined) break;
			lines.push(line.value.text);
		}
		await opened.value.close(context);
		return ok(lines);
	}

	/** The file is fetched whole when opened, so later reads see that version whatever happens to the path. */
	openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		context: Context,
	): Promise<Result<BinaryReader, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			const refuseLink = options?.noFollow ? `[ ! -L ${q} ] || exit 92\n` : "";
			const script = `${mustExist(q)}
${refuseLink}[ ! -d ${q} ] || exit 91
[ -e ${q} ] || { cat ${q}; exit 1; }
[ -f ${q} ] || exit 92
${statScript([absolute], true)}`;
			const [info] = parseStats([absolute], await this.#run(script, context, absolute));
			if (!info) throw new FileError("not_found", "File disappeared", absolute);
			if (info.size > MAX_OPEN_BYTES) {
				throw new FileError("not_supported", `File is larger than ${MAX_OPEN_BYTES} bytes`, absolute);
			}
			const bytes = await this.#read(absolute, context);
			let closed = false;
			const use = async <T>(context: Context, run: () => T): Promise<Result<T, FileError>> => {
				if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", absolute));
				if (closed) return err(new FileError("invalid", "Binary reader is closed", absolute));
				return attempt(absolute, async () => run());
			};
			const invalid = (message: string) => new FileError("invalid", message, absolute);
			return {
				info: (context: Context) => use(context, () => ({ ...info, size: bytes.length })),
				read: (offset: number, length: number, context: Context) =>
					use(context, () => {
						if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
							throw invalid("Offset and length must be non-negative safe integers");
						}
						return bytes.slice(offset, offset + length);
					}),
				scanLines: (range: { startLine: number; endLine?: number }, context: Context) =>
					use(context, () => {
						let scanner: LineScanner;
						try {
							scanner = new LineScanner(range.startLine, range.endLine);
						} catch {
							throw invalid("Invalid line range");
						}
						scanner.push(bytes);
						return scanner.finish();
					}),
				async close() {
					closed = true;
				},
			};
		});
	}

	writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute) => {
			const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
			await this.#transport.writeFile(absolute, bytes);
			aborted(context, absolute);
		});
	}

	/** The transport only replaces files, so the bytes go to a temporary file that a command appends. */
	appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
			const part = `/tmp/pi-append-${randomUUID()}`;
			await this.#transport.writeFile(part, bytes);
			const script = `trap 'rm -f ${part}' EXIT
mkdir -p ${quote(posix.dirname(absolute))} || exit 1
[ ! -d ${q} ] || exit 91
cat ${part} >> ${q}`;
			await this.#run(script, context, absolute);
		});
	}

	truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			if (!Number.isSafeInteger(size) || size < 0) {
				throw new FileError("invalid", "File size must be a non-negative safe integer", absolute);
			}
			// `truncate` would create a missing file.
			await this.#run(`${mustExist(q)}\n[ ! -d ${q} ] || exit 91\ntruncate -s ${size} ${q}`, context, absolute);
		});
	}

	flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			await this.#run(`${mustExist(q)}\n[ ! -d ${q} ] || exit 91\nsync ${q}`, context, absolute);
		});
	}

	flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			await this.#run(`${mustBeDirectory(q)}\nsync ${q}`, context, absolute);
		});
	}

	renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
		const destination = this.#resolve(destinationPath);
		return this.#file(sourcePath, context, async (source, s) => {
			const d = quote(destination);
			// As rename(2): a directory replaces only an empty directory, and nothing is moved *into* the destination.
			// GNU spells "do not follow the destination" -T, BSD -h.
			const script = `${mustExist(s)}
if [ -d ${d} ] && [ ! -L ${d} ]; then
[ -d ${s} ] && [ ! -L ${s} ] || exit 91
[ ${s} -ef ${d} ] && exit 0
rmdir ${d} || exit 1
fi
if mv --version >/dev/null 2>&1; then mv -fT ${s} ${d}; else mv -fh ${s} ${d}; fi`;
			await this.#run(script, context, source);
		});
	}

	fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			const script = `${mustExist(q)}\n${statScript([absolute], false)}`;
			const stdout = await this.#run(script, context, absolute);
			const [info] = parseStats([absolute], stdout);
			if (info) return info;
			if (stdout.startsWith("o ")) throw new FileError("invalid", "Unsupported file type", absolute);
			throw new FileError("not_found", "No such file or directory", absolute);
		});
	}

	async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
		const info = await this.fileInfo(path, context);
		if (info.ok) return ok(true);
		return info.error.code === "not_found" ? ok(false) : err(info.error);
	}

	async #names(absolute: string, context: Context): Promise<string[]> {
		const q = quote(absolute);
		const stdout = await this.#run(
			`${mustBeDirectory(q)}\nfind -H ${q} -mindepth 1 -maxdepth 1 -print0`,
			context,
			absolute,
		);
		return stdout
			.split("\0")
			.filter((entry) => entry !== "")
			.map((entry) => posix.join(absolute, entry.slice(entry.lastIndexOf("/") + 1)));
	}

	listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
		return this.#file(path, context, async (absolute) =>
			this.#stat(await this.#names(absolute, context), false, context),
		);
	}

	openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
		return this.#file(path, context, async (absolute) => {
			const paths = await this.#names(absolute, context);
			let next = 0;
			let closed = false;
			return {
				next: async (maxEntries: number, context: Context) => {
					if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", absolute));
					if (closed) return err(new FileError("invalid", "Directory reader is closed", absolute));
					if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
						return err(new FileError("invalid", "maxEntries must be a positive integer", absolute));
					}
					return attempt(absolute, async () => {
						const page = paths.slice(next, next + maxEntries);
						next += page.length;
						const entries = await this.#stat(page, false, context);
						return { entries, done: next >= paths.length };
					});
				},
				close: async () => {
					closed = true;
				},
			};
		});
	}

	canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			const script = `[ -e ${q} ] || { cat ${q} >/dev/null; exit 1; }\nrealpath ${q}`;
			return (await this.#run(script, context, absolute)).replace(/\n$/, "");
		});
	}

	createDir(
		path: string,
		options: { recursive?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			await this.#run(`mkdir ${(options?.recursive ?? true) ? "-p " : ""}${q}`, context, absolute);
		});
	}

	remove(
		path: string,
		options: { recursive?: boolean; force?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		return this.#file(path, context, async (absolute, q) => {
			const missing = options?.force ? "exit 0" : `ls -d ${q} >/dev/null; exit 1`;
			const script = `[ -e ${q} ] || [ -L ${q} ] || { ${missing}; }
${options?.recursive ? `rm -rf ${q}` : `[ -L ${q} ] || [ ! -d ${q} ] || exit 91\nrm -f ${q}`}`;
			await this.#run(script, context, absolute);
		});
	}

	createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
		return attempt(undefined, async () => {
			const template = quote(`${prefix ?? "tmp-"}XXXXXX`);
			return (await this.#run(`t=\${TMPDIR:-/tmp}\nmktemp -d "\${t%/}/"${template}`, context)).replace(/\n$/, "");
		});
	}

	#tempFile(prefix: string, suffix: string, context: Context | undefined): Promise<Result<string, FileError>> {
		return attempt(undefined, async () => {
			const name = quote(`${prefix}${randomUUID()}${suffix}`);
			const script = `t=\${TMPDIR:-/tmp}
d=$(mktemp -d "\${t%/}/tmp-XXXXXX") || exit 1
: > "$d"/${name} || exit 1
printf %s "$d"/${name}`;
			return this.#run(script, context);
		});
	}

	createTempFile(
		options: { prefix?: string; suffix?: string } | undefined,
		context: Context,
	): Promise<Result<string, FileError>> {
		return this.#tempFile(options?.prefix ?? "", options?.suffix ?? "", context);
	}

	/** Nothing remote can report changes without a process of its own on the machine; callers load without watching. */
	async watch(): Promise<Result<FileWatcher, FileError>> {
		return err(new FileError("not_supported", "Watching files is not supported in a remote sandbox"));
	}
}
