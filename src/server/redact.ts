import type { Factory } from "../contracts.ts";

const secretsOf = (factory: Factory | undefined) => Object.values(factory?.workers ?? {}).flatMap((worker) => worker.secrets);

/** A worker that holds a secret can print it. Short values are left alone: replacing them would garble ordinary text. */
export function createRedactor(current: () => Factory | undefined) {
	/** Named by any version a task started on: it may still run, and its transcripts can be read after it ended. */
	const taskSecrets = new Set<string>();
	return {
		redact(text: string): string {
			const values = [...new Set([...secretsOf(current()), ...taskSecrets])].flatMap((name) => {
				const value = process.env[name];
				// Text such as tool arguments quotes JSON, where quotes, backslashes and line breaks are escaped.
				return value && value.length >= 8 ? [value, JSON.stringify(value).slice(1, -1)] : [];
			});
			// Longest first: a secret that contains another must go as a whole.
			for (const value of values.sort((a, b) => b.length - a.length)) text = text.replaceAll(value, "[secret]");
			return text;
		},
		addVersion(factory: Factory): void {
			for (const name of secretsOf(factory)) taskSecrets.add(name);
		},
	};
}
