import type { SandboxProviderName } from "../contracts.ts";
import { instaboxSandboxes } from "./instabox.ts";
import { localSandboxes } from "./local.ts";
import type { SandboxProvider } from "./types.ts";

/** A provider that is named in the factory format and not built yet. */
function phaseTwo(name: string): SandboxProvider {
	const message = `The ${name} sandbox provider is planned for phase 2; use local or instabox`;
	return {
		unavailable: () => message,
		async create() {
			throw new Error(message);
		},
		env() {
			throw new Error(message);
		},
		async destroy() {},
	};
}

export function sandboxProviders(dataDir: string): Record<SandboxProviderName, SandboxProvider> {
	return {
		local: localSandboxes(dataDir),
		instabox: instaboxSandboxes(),
		boat: phaseTwo("boat"),
		cloudflare: phaseTwo("cloudflare"),
	};
}
