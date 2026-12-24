/** The readers of the remote environment, over bytes and names already fetched, and how their failures become results. */
import type { Context } from "@earendil-works/chord/context";
import {
	type BinaryReader,
	type DirReader,
	err,
	FileError,
	type FileInfo,
	LineScanner,
	ok,
	type Result,
	StreamDecoder,
	type TextLineReader,
} from "@earendil-works/pi-durable/env";

export function aborted(context: Context, path?: string): void {
	if (context.abortSignal?.aborted) throw new FileError("aborted", "aborted", path);
}

export async function attempt<T>(path: string | undefined, run: () => Promise<T>): Promise<Result<T, FileError>> {
	try {
		return ok(await run());
	} catch (error) {
		if (error instanceof FileError) return err(error);
		const cause = error instanceof Error ? error : new Error(String(error));
		return err(new FileError("unknown", cause.message, path, cause));
	}
}

export function textLineReader(bytes: Uint8Array, absolute: string): TextLineReader {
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
}

export function binaryReader(bytes: Uint8Array, info: FileInfo, absolute: string): BinaryReader {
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
}

/** `paths` are the entries listed when the directory was opened; `stat` describes one page of them. */
export function dirReader(
	paths: string[],
	stat: (page: string[], context: Context) => Promise<FileInfo[]>,
	absolute: string,
): DirReader {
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
				const entries = await stat(page, context);
				return { entries, done: next >= paths.length };
			});
		},
		close: async () => {
			closed = true;
		},
	};
}
