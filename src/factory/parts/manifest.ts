/** factory.yaml: what it says about the factory as a whole. */
import type { CustomProvider, FactorySettings, Repository, Worker } from "../../contracts.ts";
import { asksFor, defined, isRaw, list, num, raw, str, strings } from "../raw.ts";
import type { Raw } from "../raw.ts";
import { schemas } from "../schemas.ts";
import type { Source } from "../source.ts";

const F = "factory.yaml";

export interface Manifest {
	data: Raw;
	/** False when there is nothing to hold other files against: the file is missing, empty or broken. */
	parsed: boolean;
	extension: Raw;
	providers: CustomProvider[];
	repositories: Repository[];
}

export function readManifest(source: Source): Manifest {
	const { error } = source;
	let data: Raw = {};
	if (source.has(F)) {
		data = source.yaml(F) ?? {};
		if (!source.issues.some((i) => i.path === F)) source.check(F, schemas.factory, data);
	} else error(F, "factory.yaml is missing");
	const parsed = Object.keys(data).length > 0;

	source.unsupported(F, data, ["extends", "mcpServers", "hooks", "networkPolicy", "cloudProviders", "integrations"]);
	if (asksFor(data.secrets))
		error(F, 'top-level "secrets" is not supported by TinkerWorks: list them in workerDefaults.secrets or a worker\'s secrets');

	const extension = raw(data["x-tinkerworks"]);
	if (data["x-tinkerworks"] !== undefined) source.check(F, schemas.factoryExtension, data["x-tinkerworks"], "x-tinkerworks");
	return { data, parsed, extension, providers: readProviders(source, extension), repositories: readRepositories(source, data) };
}

function readProviders(source: Source, extension: Raw): CustomProvider[] {
	const providers = list(extension.providers)
		.filter(isRaw)
		.map((p) => ({ ...p, models: list(p.models).filter(isRaw) }) as unknown as CustomProvider);
	const providerIds = providers.map((p) => p.id);
	for (const id of new Set(providerIds.filter((id, i) => providerIds.indexOf(id) !== i)))
		source.error(F, `x-tinkerworks: provider id "${id}" is used twice`);
	for (const p of providers) {
		const protocol = URL.canParse(String(p.baseUrl)) ? new URL(p.baseUrl).protocol : "";
		if (protocol !== "http:" && protocol !== "https:") source.error(F, `x-tinkerworks: provider "${p.id}" baseUrl must be an http(s) URL`);
	}
	return providers;
}

function readRepositories(source: Source, data: Raw): Repository[] {
	const codeForges = strings(data.codeForges);
	return list(data.repositories)
		.filter(isRaw)
		.map((r) => {
			const codeForge = str(r.codeForge) ?? (codeForges.length === 1 ? codeForges[0] : undefined);
			if (codeForges.length > 1 && !str(r.codeForge)) source.error(F, `repository "${r.owner}/${r.name}" must declare codeForge`);
			return defined({ owner: String(r.owner), name: String(r.name), codeForge: codeForge || undefined, deferred: r.deferred === true });
		});
}

export function checkModel(source: Source, providers: CustomProvider[], path: string, model: string, field: string): void {
	if (model.startsWith("router:")) source.error(path, `${field}: model routers are not supported by TinkerWorks`);
	else if (!/^[A-Za-z0-9._-]+\/\S+$/.test(model)) source.error(path, `${field}: model "${model}" must look like "provider/modelId"`);
	else {
		const slash = model.indexOf("/");
		const provider = providers.find((p) => p.id === model.slice(0, slash));
		if (provider && !provider.models.some((m) => m.id === model.slice(slash + 1)))
			source.error(path, `${field}: provider "${provider.id}" does not list model "${model.slice(slash + 1)}"`);
	}
}

export function settingsOf(source: Source, { extension, providers }: Manifest, foreman: Worker | undefined): FactorySettings {
	const improveModel = str(extension.improveModel);
	if (improveModel !== undefined) checkModel(source, providers, F, improveModel, "x-tinkerworks.improveModel");
	return {
		providers,
		maxActiveTasks: num(extension.maxActiveTasks) ?? 2,
		maxFixAttempts: num(extension.maxFixAttempts) ?? 3,
		maxStageVisits: num(extension.maxStageVisits) ?? 30,
		improveModel: improveModel ?? foreman?.model ?? "",
	};
}
