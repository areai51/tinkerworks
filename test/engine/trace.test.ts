import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { traceItems } from "../../src/engine/transcript.ts";

const usage = (input: number, output: number, cacheRead: number, total: number) => ({
	input,
	output,
	cacheRead,
	cacheWrite: 0,
	totalTokens: input + output + cacheRead,
	cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total },
});

const redact = (text: string) => text.replaceAll("SECRET", "[secret]");

test("trace: model usage, redacted tool detail, errors and only recorded durations", () => {
	const entries = [
		{ id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi", timestamp: 1_000 }] },
		{
			id: 2,
			conversationId: 1,
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					api: "openai-completions",
					provider: "fake",
					model: "fake/model",
					content: [
						{ type: "text", text: "I will check SECRET" },
						{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo SECRET" } },
						{ type: "toolCall", id: "call-2", name: "read", arguments: { path: "a.txt" } },
					],
					usage: usage(10, 5, 3, 0.031) as never,
					stopReason: "toolUse",
					timestamp: 1_000,
					durationMs: 250,
				},
			],
		},
		{
			id: 3,
			conversationId: 1,
			kind: "pi.toolResult",
			model: [
				{
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "SECRET output" }],
					isError: true,
					timestamp: 1_300,
					durationMs: 40,
				},
			],
		},
		{
			id: 4,
			conversationId: 1,
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					api: "openai-completions",
					provider: "fake",
					model: "fake/model",
					content: [{ type: "text", text: "Done" }],
					usage: usage(20, 4, 0, 0.05) as never,
					stopReason: "stop",
					timestamp: 1_400,
				},
			],
		},
	];
	const trace = traceItems(entries as unknown as EntryRecord[], redact);
	assert.deepEqual(trace.map((item) => [item.kind, item.name]), [["model", "fake/model"], ["tool", "bash"], ["tool", "read"], ["model", "fake/model"]]);

	const first = trace[0]!;
	assert.equal(first.inputTokens, 10);
	assert.equal(first.outputTokens, 5);
	assert.equal(first.cachedTokens, 3);
	assert.equal(first.costUsd, 0.031);
	assert.equal(first.durationMs, 250);
	assert.equal(first.detail, "I will check [secret]");

	const failed = trace[1]!;
	assert.equal(failed.detail, '{"command":"echo [secret]"}');
	assert.equal(failed.isError, true);
	assert.equal(failed.durationMs, 40);
	assert.equal(failed.startedAt, 1_260);

	const unrecorded = trace[2]!;
	assert.equal(unrecorded.durationMs, undefined);
	assert.equal(unrecorded.isError, undefined);

	const last = trace[3]!;
	assert.equal(last.durationMs, undefined);
	assert.equal(last.detail, "Done");
});
