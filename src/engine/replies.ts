import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type Harness, type SubmissionRecord } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";

/** The text a submission was answered with, or why there is none; each caller words the failure itself. */
export async function replyOf(harness: Harness, settled: SubmissionRecord, context: Context): Promise<{ text: string } | { reason: string; detail?: JsonValue }> {
	if (settled.status !== "done" || settled.type !== "input") {
		return { reason: "reason" in settled && settled.reason !== undefined ? settled.reason : settled.status, ...("detail" in settled && settled.detail !== undefined && { detail: settled.detail }) };
	}
	const conversation = await harness.conversation(settled.conversationId, context);
	const entry = await conversation?.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	const message = entry?.model?.[0];
	if (message?.role !== "assistant") return { text: "" };
	return { text: message.content.map((part) => (part.type === "text" ? part.text : "")).join("") };
}
