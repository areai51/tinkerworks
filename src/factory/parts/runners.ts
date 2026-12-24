/** runners/<name>.yaml: the machines tasks run on. */
import type { Runner, SandboxProviderName } from "../../contracts.ts";
import { defined, num, raw, str, strings } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";

/** `names` also has the runners whose file failed to load, so that naming one is not reported as a second fault. */
export function readRunners(source: Source): { runners: Record<string, Runner>; names: Set<string> } {
	const { error, unsupported } = source;
	const runners: Record<string, Runner> = {};
	const names = new Set<string>();
	for (const path of source.files) {
		const name = /^runners\/([^/]+)\.yaml$/.exec(path)?.[1];
		if (!name) continue;
		if (name.startsWith("@") || name === "__proto__") {
			// Marked as used: it is refused already, so "not used" would say nothing more.
			source.bytes(path);
			error(path, "shared component overrides and reserved names are not supported by TinkerWorks");
			continue;
		}
		names.add(name);
		const data = source.yaml(path);
		if (!data) continue;
		source.check(path, schemas.runner, data);
		unsupported(path, data, ["extends"]);
		const platform = raw(data.platform);
		const os = str(platform.os) ?? "linux";
		if (os !== "linux") error(path, `platform.os "${os}" is not supported by TinkerWorks: runners must be linux`);
		unsupported(path, platform, ["arch"], "platform.");
		unsupported(path, raw(platform.linux), ["registryCredentialSecretName"], "platform.linux.");
		if (raw(data.capabilities).computerUse === true) error(path, "capabilities.computerUse is not supported by TinkerWorks");
		if (data["x-tinkerworks"] === undefined) {
			error(path, 'needs "x-tinkerworks: { provider: local | instabox }"');
			continue;
		}
		source.check(path, schemas.runnerExtension, data["x-tinkerworks"], "x-tinkerworks");
		const provider = str(raw(data["x-tinkerworks"]).provider);
		if (provider === "boat" || provider === "cloudflare")
			error(path, `sandbox provider "${provider}" is not supported yet (planned for phase 2)`);
		const shape = raw(data.instanceShape);
		runners[name] = defined({
			name,
			description: str(data.description) || undefined,
			provider: provider as SandboxProviderName,
			image: str(raw(platform.linux).dockerImage) || undefined,
			vcpus: num(shape.vcpus),
			memoryGb: num(shape.memoryGb),
			setupCommands: strings(data.setupCommands).filter((c) => c.trim()),
		});
	}
	return { runners, names };
}
