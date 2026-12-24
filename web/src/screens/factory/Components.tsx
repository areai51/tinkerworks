import type { ReactNode } from "react";
import type { Factory as FactoryModel } from "../../../../src/contracts.ts";
import { Empty, Facts, LongText, Status } from "../../ui.tsx";
import { Sources } from "./Files.tsx";

type Props = { factory: FactoryModel; files: string[] };

function ComponentCard({
	title,
	description,
	files,
	name,
	children,
}: {
	title: string;
	description?: string;
	files: string[];
	/** What the component's files are named after. */
	name: string;
	children: ReactNode;
}) {
	return (
		<article className="card">
			<h2>{title}</h2>
			{description && <p>{description}</p>}
			{children}
			<Sources files={files} name={name} />
		</article>
	);
}

export function Workers({ factory, files }: Props) {
	const list = Object.values(factory.workers);
	if (!list.length) return <Empty>No workers. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((w) => (
				<ComponentCard key={w.name} title={w.name} description={w.description} files={files} name={w.name}>
					<Facts
						facts={[
							["Role", w.role],
							["Model", w.model],
							["Reasoning", w.reasoningLevel],
							["Runner", w.runner],
							["Secrets", w.secrets.join(", ") || "none"],
							["Skills", Object.keys(w.skills).join(", ") || "none"],
						]}
					/>
					<LongText text={w.prompt} label="Prompt" />
				</ComponentCard>
			))}
		</div>
	);
}

export function Runners({ factory, files }: Props) {
	const list = Object.values(factory.runners);
	if (!list.length) return <Empty>No runners. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((r) => (
				<ComponentCard key={r.name} title={r.name} description={r.description} files={files} name={r.name}>
					<Facts
						facts={[
							["Sandbox", r.provider],
							["Image", r.image],
							["vCPUs", r.vcpus],
							["Memory", r.memoryGb === undefined ? undefined : `${r.memoryGb} GB`],
						]}
					/>
					{r.setupCommands.length > 0 && <LongText text={r.setupCommands.join("\n")} mono label="Setup commands" />}
				</ComponentCard>
			))}
		</div>
	);
}

export function Scorers({ factory, files }: Props) {
	const list = Object.values(factory.scorers);
	if (!list.length) return <Empty>No scorers. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((s) => (
				<ComponentCard key={s.slug} title={s.name} description={s.description} files={files} name={s.slug}>
					<Facts
						facts={[
							["Model", s.model],
							["Judges", s.wholeTask ? "the whole task" : (s.stages?.join(", ") ?? "every stage")],
							["Workers", s.workers?.join(", ")],
							["Passes at", s.passingScore],
							["Samples", `${s.samplingRate}%`],
							["Labels", s.labels.map((l) => `${l.value} (${l.score})`).join(", ")],
						]}
					/>
					<LongText text={s.rubric} label="Rubric" />
				</ComponentCard>
			))}
		</div>
	);
}

export function Automations({ factory, files }: Props) {
	const list = Object.values(factory.automations);
	if (!list.length) return <Empty>No automations. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((a) => (
				<ComponentCard key={a.name} title={a.displayName ?? a.name} files={files} name={a.name}>
					<p className="meta">
						<Status value={a.enabled ? "done" : "off"} label={a.enabled ? "Enabled" : "Disabled"} />
					</p>
					<Facts
						facts={[
							["Starts at", a.stage ?? "the blueprint start"],
							["Triggers", a.triggers.map((t) => `${t.provider} ${t.event}${t.cron ? ` (${t.cron})` : ""}`).join("; ")],
						]}
					/>
					<LongText text={a.prompt} label="Prompt" />
				</ComponentCard>
			))}
		</div>
	);
}
