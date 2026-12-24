/** Reading and shortening text. */

export function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const half = Math.floor(limit / 2);
	return `${text.slice(0, half)}\n[... ${text.length - 2 * half} characters left out ...]\n${text.slice(-half)}`;
}

/** The first JSON object in a reply; models like to wrap it in prose or a code fence. */
export function parseJson(text: string): Record<string, unknown> | undefined {
	let start = text.indexOf("{");
	// The bound keeps a reply full of braces from holding up the server.
	for (let tries = 0; start !== -1 && tries < 100; tries++) {
		const end = closingBrace(text, start);
		if (end !== -1) {
			try {
				return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
			} catch {
				// Braces in prose or code: look further on.
			}
		}
		start = text.indexOf("{", start + 1);
	}
	return undefined;
}

function closingBrace(text: string, start: number): number {
	let depth = 0;
	let quoted = false;
	for (let i = start; i < text.length; i++) {
		const char = text[i];
		if (quoted) {
			if (char === "\\") i++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return i;
	}
	return -1;
}
