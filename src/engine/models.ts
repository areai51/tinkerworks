import { createProvider, envApiKeyAuth, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { CustomProvider } from "../contracts.ts";

const apis = {
	"openai-completions": openAICompletionsApi,
	"openai-responses": openAIResponsesApi,
	"anthropic-messages": anthropicMessagesApi,
};

/** Every provider Pi ships plus the factory's own. A custom provider with a built-in id replaces it. */
export function buildModels(custom: CustomProvider[]): MutableModels {
	const models = builtinModels();
	for (const provider of custom) {
		models.setProvider(
			createProvider({
				id: provider.id,
				name: provider.name ?? provider.id,
				baseUrl: provider.baseUrl,
				auth: {
					apiKey: provider.apiKeyEnv
						? envApiKeyAuth(provider.name ?? provider.id, [provider.apiKeyEnv])
						: // The wire clients insist on a key; servers without authentication ignore it.
							{ name: provider.name ?? provider.id, resolve: async () => ({ auth: { apiKey: "none" } }) },
				},
				models: provider.models.map(
					(model): Model<CustomProvider["api"]> => ({
						id: model.id,
						name: model.name ?? model.id,
						api: provider.api,
						provider: provider.id,
						baseUrl: provider.baseUrl,
						reasoning: model.reasoning ?? false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: model.contextWindow,
						maxTokens: model.maxTokens,
					}),
				),
				api: apis[provider.api](),
			}),
		);
	}
	return models;
}

export function modelRef(model: string): { provider: string; modelId: string } {
	const slash = model.indexOf("/");
	if (slash < 1) throw new Error(`Model "${model}" is not "provider/modelId"`);
	return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}
