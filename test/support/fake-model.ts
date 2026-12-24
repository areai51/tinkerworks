import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeRequest {
	model: string;
	/** Text of the system messages. */
	system: string;
	/** Text of the newest user message. */
	last: string;
	/** Results of tool calls made since the newest user message. */
	toolResults: string[];
	tools: string[];
}
export type FakeReply = string | { tool: string; args: Record<string, unknown> } | { status: number; error: string };

type Message = { role: string; content?: string | { type: string; text?: string }[] };
const textOf = (message: Message) =>
	typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("");

/** An OpenAI-compatible chat completions endpoint whose answers a function decides. Speaks HTTP and SSE like a real one. */
export async function startFakeModel(reply: (request: FakeRequest) => FakeReply | Promise<FakeReply>) {
	const requests: FakeRequest[] = [];
	const server = createServer(async (incoming, response) => {
		const body = JSON.parse(await read(incoming)) as { model: string; messages: Message[]; tools?: { function: { name: string } }[] };
		const lastUser = body.messages.findLastIndex((message) => message.role === "user");
		const request: FakeRequest = {
			model: body.model,
			system: body.messages.filter((message) => message.role === "system" || message.role === "developer").map(textOf).join("\n"),
			last: textOf(body.messages[lastUser]!),
			toolResults: body.messages.slice(lastUser).filter((message) => message.role === "tool").map(textOf),
			tools: (body.tools ?? []).map((tool) => tool.function.name),
		};
		requests.push(request);
		const answer = await reply(request);
		if (typeof answer === "object" && "status" in answer) {
			response.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: answer.error } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta: object, finish: string | null = null) =>
			response.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
		if (typeof answer === "string") {
			send({ role: "assistant", content: answer });
			send({}, "stop");
		} else {
			const call = { index: 0, id: `call_${requests.length}`, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.args) } };
			send({ role: "assistant", tool_calls: [call] });
			send({}, "tool_calls");
		}
		response.write(`data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	};
}

async function read(request: IncomingMessage): Promise<string> {
	let text = "";
	for await (const chunk of request) text += chunk;
	return text;
}
