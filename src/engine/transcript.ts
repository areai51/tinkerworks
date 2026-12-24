import type { EntryRecord } from "@earendil-works/pi-durable";
import type { TranscriptItem } from "../contracts.ts";
import { clip } from "./prompts.ts";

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
