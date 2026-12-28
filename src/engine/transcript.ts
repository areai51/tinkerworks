import type { EntryRecord } from "@earendil-works/pi-durable";
import type { TraceItem, TranscriptItem } from "../contracts.ts";
import { clip } from "../text.ts";

/**
 * What a person reads of a conversation, from its entries oldest first. Secrets are blanked out before anything is cut:
 * cutting first would leave part of a secret at the cut.
 */
export function transcriptItems(entries: readonly EntryRecord[], redact: (text: string) => string): TranscriptItem[] {
	return entries.flatMap((entry) =>
		(entry.model ?? []).flatMap((part, index): TranscriptItem[] => {
			const id = `${entry.id}.${index}`;
			if (part.role === "system") return [];
			const text = typeof part.content === "string" ? part.content : part.content.map((item) => (item.type === "text" ? item.text : "")).join("");
			if (part.role === "toolResult") return [{ id, role: "tool", tool: part.toolName, text: clip(redact(text), 20_000), isError: part.isError }];
			if (part.role === "user") return [{ id, role: "user", text: redact(text) }];
			if (part.role !== "assistant") return [];
			const calls = part.content.flatMap((item, call): TranscriptItem[] =>
				item.type === "toolCall" ? [{ id: `${id}.${call}`, role: "assistant", tool: item.name, args: clip(redact(JSON.stringify(item.arguments)), 4_000), text: "" }] : [],
			);
			const failure = part.errorMessage ? [{ id: `${id}.error`, role: "assistant" as const, text: redact(part.errorMessage), isError: true }] : [];
			return [...(text ? [{ id, role: "assistant" as const, text: redact(text) }] : []), ...calls, ...failure];
		}),
	);
}

export function traceItems(entries: readonly EntryRecord[], redact: (text: string) => string): TraceItem[] {
	const items: TraceItem[] = [];
	const calls = new Map<string, TraceItem>();
	for (const entry of entries) {
		for (const [index, part] of (entry.model ?? []).entries()) {
			const id = `${entry.id}.${index}`;
			if (part.role === "assistant") {
				const { usage, durationMs } = part;
				const text = part.content.map((item) => item.type === "text" ? item.text : "").join("");
				items.push({
					id, kind: "model", name: part.model, startedAt: part.timestamp,
					...(durationMs !== undefined && { durationMs }),
					inputTokens: usage.input, outputTokens: usage.output, cachedTokens: usage.cacheRead, costUsd: usage.cost.total,
					...(part.errorMessage || part.stopReason === "error" ? { isError: true } : {}),
					detail: clip(redact(part.errorMessage ?? text), 240),
				});
				for (const [call, item] of part.content.entries()) {
					if (item.type !== "toolCall") continue;
					const tool: TraceItem = {
						id: `${id}.${call}`, kind: "tool", name: item.name, detail: clip(redact(JSON.stringify(item.arguments)), 240),
						startedAt: part.timestamp + (durationMs ?? 0),
					};
					items.push(tool);
					calls.set(item.id, tool);
				}
			} else if (part.role === "toolResult") {
				const tool = calls.get(part.toolCallId);
				if (!tool) continue;
				tool.isError = part.isError;
				if (part.durationMs !== undefined) {
					tool.durationMs = part.durationMs;
					tool.startedAt = part.timestamp - part.durationMs;
				}
			}
		}
	}
	return items;
}
