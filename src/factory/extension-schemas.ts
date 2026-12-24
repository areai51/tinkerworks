/** JSON Schemas (2020-12) for everything TinkerWorks adds on top of the Open Factory Spec. */

const text = { type: "string", pattern: "\\S" };
const positive = { type: "integer", minimum: 1 };

/** `factory.yaml` `x-tinkerworks`. */
export const factoryExtensionSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		providers: {
			type: "array",
			items: {
				type: "object",
				required: ["id", "baseUrl", "api", "models"],
				additionalProperties: false,
				properties: {
					id: { type: "string", pattern: "^[A-Za-z0-9._-]+$" },
					name: text,
					baseUrl: text,
					api: { enum: ["openai-completions", "openai-responses", "anthropic-messages"] },
					apiKeyEnv: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
					models: {
						type: "array",
						minItems: 1,
						items: {
							type: "object",
							required: ["id", "contextWindow", "maxTokens"],
							additionalProperties: false,
							properties: { id: text, name: text, contextWindow: positive, maxTokens: positive, reasoning: { type: "boolean" } },
						},
					},
				},
			},
		},
		maxActiveTasks: positive,
		maxFixAttempts: positive,
		maxStageVisits: positive,
		improveModel: text,
	},
};

/** `x-tinkerworks` of a nested scope in the blueprint. */
export const stageExtensionSchema = {
	type: "object",
	required: ["parallel"],
	additionalProperties: false,
	properties: { parallel: { enum: ["branches", "split"] }, maxParts: { type: "integer", minimum: 2, maximum: 16 } },
};

/** `runners/<name>.yaml` `x-tinkerworks`. */
export const runnerExtensionSchema = {
	type: "object",
	required: ["provider"],
	additionalProperties: false,
	properties: { provider: { enum: ["local", "instabox", "boat", "cloudflare"] } },
};

/** `x-tinkerworks/validators/<slug>/validator.yaml`. */
export const validatorSchema = {
	type: "object",
	required: ["description", "stages"],
	additionalProperties: false,
	properties: {
		description: text,
		stages: { type: "array", minItems: 1, uniqueItems: true, items: text },
		mode: { enum: ["off", "shadow", "blocking"] },
		origin: { enum: ["human", "generated"] },
		timeoutSeconds: { type: "integer", minimum: 1, maximum: 1800 },
	},
};
