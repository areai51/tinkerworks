import { readFileSync, readdirSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv/dist/2020.js";
import { factoryExtensionSchema, runnerExtensionSchema, stageExtensionSchema, validatorSchema } from "./extension-schemas.ts";

/** The spec's schemas and TinkerWorks' own, compiled once. */
const ajv = new Ajv2020({ allErrors: true, strict: false });
const schemaDir = new URL("../../spec/schemas/", import.meta.url);
for (const file of readdirSync(schemaDir).filter((f) => f.endsWith(".json"))) {
	ajv.addSchema({ ...JSON.parse(readFileSync(new URL(file, schemaDir), "utf8")), $id: file });
}
const specSchema = (name: string): ValidateFunction => ajv.getSchema(`${name}.schema.json`)!;
export const schemas = {
	factory: specSchema("factory"),
	worker: specSchema("worker"),
	automation: specSchema("automation"),
	runner: specSchema("runner"),
	scorer: specSchema("scorer"),
	factoryExtension: ajv.compile(factoryExtensionSchema),
	runnerExtension: ajv.compile(runnerExtensionSchema),
	stageExtension: ajv.compile(stageExtensionSchema),
	validator: ajv.compile(validatorSchema),
};

/** What a failed validation says, one message per problem; undefined when the value is valid. */
export function violations(validate: ValidateFunction, value: unknown): string[] | undefined {
	if (validate(value)) return undefined;
	const errors: ErrorObject[] = validate.errors ?? [];
	// "if"/"oneOf"/... only restate the more specific errors beside them.
	const combinators = ["if", "oneOf", "anyOf", "not"];
	const specific = errors.filter((e) => !combinators.includes(e.keyword));
	const chosen = specific.length ? specific : errors.filter((e) => e.keyword !== "if");
	const messages = chosen.map((e) => {
		const p = e.params as Record<string, unknown>;
		let message = e.message ?? "is invalid";
		if (e.keyword === "additionalProperties") message = `unknown field "${p.additionalProperty}"`;
		else if (e.keyword === "enum") message = `must be one of ${(p.allowedValues as unknown[]).join(", ")}`;
		else if (e.keyword === "const") message = `must be ${JSON.stringify(p.allowedValue)}`;
		else if (e.keyword === "false schema" || e.keyword === "not") message = "is not allowed in this combination";
		else if (e.keyword === "oneOf" || e.keyword === "anyOf") message = "does not match any allowed form";
		return `${e.instancePath || "/"}: ${message}`;
	});
	return [...new Set(messages)];
}
