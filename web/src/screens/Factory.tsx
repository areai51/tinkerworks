import type { Edge, Factory as FactoryModel, FactoryIssue, FactoryView, StageSpec, Validator, ValidatorMode } from "../../../src/contracts.ts";
import { api } from "../api.ts";
import { plural } from "../format.ts";
import { refreshAll, useResource } from "../live.ts";
import { href, navigate, useRoute, useScrollRestore } from "../router.ts";
import { useState } from "react";
import { Disclosure, Empty, ErrorNote, Icon, Loaded, LongText, Status, Tag, useAction } from "../ui.tsx";
import { FileEditor } from "./FileEditor.tsx";

const kinds = [
	["blueprint", "Blueprint"],
	["workers", "Workers"],
	["runners", "Runners"],
	["scorers", "Scorers"],
	["automations", "Automations"],
	["validators", "Validators"],
	["issues", "Issues"],
	["files", "Files"],
] as const;

export function Factory() {
	const route = useRoute();
	const kind = route.parts[1] ?? "blueprint";
	const resource = useResource<FactoryView>("/api/factory", ["factory"]);
	const editing = kind === "file" || kind === "new";
	useScrollRestore(route.hash, resource.data !== undefined && !editing);

	if (kind === "file") {
		const path = route.query.get("path") ?? "";
		return <FileEditor key={path} path={path} />;
	}
	if (kind === "new") return <FileEditor key="new" />;

	return (
		<>
			<div className="page-head">
				<h1>Factory</h1>
			</div>
			<nav className="subnav" aria-label="Factory parts">
				{kinds.map(([key, label]) => (
					<a key={key} href={`#/factory/${key}`} aria-current={kind === key ? "page" : undefined}>
						{label}
						{key === "issues" && resource.data && resource.data.issues.length > 0 && (
							<span className="count">{resource.data.issues.length}</span>
						)}
					</a>
				))}
			</nav>
			<Loaded resource={resource}>{(view) => <Part kind={kind} view={view} />}</Loaded>
		</>
	);
}

function Part({ kind, view }: { kind: string; view: FactoryView }) {
	if (kind === "issues") return <Issues issues={view.issues} />;
	if (kind === "files") return <Files files={view.files} />;
	const factory = view.factory;
	if (!factory)
		return (
			<div className="notice bad">
				<p>
					<strong>The factory cannot be read until its errors are fixed.</strong>
				</p>
				<a className="button" href="#/factory/issues">
					See the problems →
				</a>
			</div>
		);
	switch (kind) {
		case "workers":
			return <Workers factory={factory} files={view.files} />;
		case "runners":
			return <Runners factory={factory} files={view.files} />;
		case "scorers":
			return <Scorers factory={factory} files={view.files} />;
		case "automations":
			return <Automations factory={factory} files={view.files} />;
		case "validators":
			return <Validators factory={factory} files={view.files} />;
		default:
			return <Blueprint factory={factory} />;
	}
}

/** The files that define a component: those with a path segment named after it. */
function Sources({ files, name }: { files: string[]; name: string }) {
	const mine = files.filter((f) => f.split("/").some((part) => part === name || part.replace(/\.[^.]+$/, "") === name));
	if (!mine.length) return null;
	return (
		<Disclosure summary={<span>{plural(mine.length, "file")}</span>}>
			<FileList files={mine} />
		</Disclosure>
	);
}

function FileList({ files }: { files: string[] }) {
	return (
		<ul className="list">
			{files.map((file) => (
				<li key={file}>
					<a className="row file" href={href.file(file)}>
						{file}
					</a>
				</li>
			))}
		</ul>
	);
}

function Facts({ facts }: { facts: [string, string | number | undefined][] }) {
	return (
		<dl className="facts">
			{facts.map(
				([term, value]) =>
					value !== undefined &&
					value !== "" && (
						<div key={term}>
							<dt>{term}</dt>
							<dd>{value}</dd>
						</div>
					),
			)}
		</dl>
	);
}

// ---- blueprint

function Edges({ edges, stages, label }: { edges: Edge[]; stages: Record<string, StageSpec>; label: string }) {
	if (!edges.length) return null;
	return (
		<ul className="edges" aria-label={label}>
			{edges.map((edge, i) => (
				<li key={i}>
					<span aria-hidden="true">→ </span>
					{edge.stage === "end" ? (
						<strong>End</strong>
					) : (
						<a
							href={`#stage-${edge.stage}`}
							onClick={(event) => {
								event.preventDefault();
								const target = document.getElementById(`stage-${edge.stage}`);
								target?.scrollIntoView({ block: "start" });
								target?.focus({ preventScroll: true });
							}}
						>
							{stages[edge.stage]?.displayName ?? edge.stage}
						</a>
					)}
					{edge.when && <span> when: {edge.when}</span>}
				</li>
			))}
		</ul>
	);
}

function Blueprint({ factory }: { factory: FactoryModel }) {
	const { stages, start, worker } = factory.blueprint;
	const scope = (parent: string | undefined) => (
		<ol className="flow">
			{Object.values(stages)
				.filter((s) => s.parent === parent)
				.map((stage) => (
					<li key={stage.name} id={`stage-${stage.name}`} tabIndex={-1} className="card stage">
						<h3>{stage.displayName ?? stage.name}</h3>
						<p className="meta">
							<span>Worker: {stage.worker}</span>
							{!stage.prompt && !stage.parallel && <span>Group of stages</span>}
							{stage.parallel && (
								<span>{stage.parallel.mode === "split" ? `Splits the work into up to ${stage.parallel.maxParts} parts, done at the same time` : "Its branches run at the same time"}</span>
							)}
						</p>
						{stage.description && <p>{stage.description}</p>}
						{stage.gates.map((gate) => (
							<div key={gate.name} className="gate-spec">
								<Tag tone="warn" icon="waiting" text={`Gate: ${gate.name}`} />
								<p>{gate.prompt}</p>
								<p className="hint">
									{gate.when ? `Opens when: ${gate.when.replace(/\.+$/, "")}. ` : "Always opens. "}
									{gate.outputs && `Expects ${gate.outputs}`}
								</p>
							</div>
						))}
						{(stage.inputs || stage.outputs) && <Facts facts={[["Takes", stage.inputs], ["Produces", stage.outputs]]} />}
						{stage.prompt && (
							<Disclosure summary={<span>Stage prompt</span>}>
								<LongText text={stage.prompt} label="Stage prompt" />
							</Disclosure>
						)}
						{stage.start && (
							<>
								<p className="eyebrow">Starts at</p>
								<Edges edges={stage.start} stages={stages} label="Starts at" />
								{scope(stage.name)}
							</>
						)}
						<p className="eyebrow">Then</p>
						<Edges edges={stage.to} stages={stages} label="Then" />
						{stage.to.length === 0 && <p className="hint">No onward edge.</p>}
					</li>
				))}
		</ol>
	);
	return (
		<>
			{factory.description && <p>{factory.description}</p>}
			<p className="meta">
				<span>Foreman: {worker}</span>
				{factory.repositories.map((r) => (
					<span key={`${r.owner}/${r.name}`}>
						{r.owner}/{r.name}
					</span>
				))}
			</p>
			<p className="eyebrow">Starts at</p>
			<Edges edges={start} stages={stages} label="Starts at" />
			{Object.keys(stages).length ? scope(undefined) : <Empty>The blueprint has no stages.</Empty>}
			<a className="button" href="#/factory/files">
				Edit the files →
			</a>
		</>
	);
}

// ---- other components

type Props = { factory: FactoryModel; files: string[] };

function Workers({ factory, files }: Props) {
	const list = Object.values(factory.workers);
	if (!list.length) return <Empty>No workers. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((w) => (
				<article key={w.name} className="card">
					<h2>{w.name}</h2>
					{w.description && <p>{w.description}</p>}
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
					<Sources files={files} name={w.name} />
				</article>
			))}
		</div>
	);
}

function Runners({ factory, files }: Props) {
	const list = Object.values(factory.runners);
	if (!list.length) return <Empty>No runners. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((r) => (
				<article key={r.name} className="card">
					<h2>{r.name}</h2>
					{r.description && <p>{r.description}</p>}
					<Facts
						facts={[
							["Sandbox", r.provider],
							["Image", r.image],
							["vCPUs", r.vcpus],
							["Memory", r.memoryGb === undefined ? undefined : `${r.memoryGb} GB`],
						]}
					/>
					{r.setupCommands.length > 0 && <LongText text={r.setupCommands.join("\n")} mono label="Setup commands" />}
					<Sources files={files} name={r.name} />
				</article>
			))}
		</div>
	);
}

function Scorers({ factory, files }: Props) {
	const list = Object.values(factory.scorers);
	if (!list.length) return <Empty>No scorers. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((s) => (
				<article key={s.slug} className="card">
					<h2>{s.name}</h2>
					{s.description && <p>{s.description}</p>}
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
					<Sources files={files} name={s.slug} />
				</article>
			))}
		</div>
	);
}

function Automations({ factory, files }: Props) {
	const list = Object.values(factory.automations);
	if (!list.length) return <Empty>No automations. Add one in Files.</Empty>;
	return (
		<div className="cards">
			{list.map((a) => (
				<article key={a.name} className="card">
					<h2>{a.displayName ?? a.name}</h2>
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
					<Sources files={files} name={a.name} />
				</article>
			))}
		</div>
	);
}

const modes: ValidatorMode[] = ["off", "shadow", "blocking"];
const modeHelp: Record<ValidatorMode, string> = {
	off: "Does not run.",
	shadow: "Runs and records the result. Never stops work.",
	blocking: "A failure sends the work back.",
};

function Validators({ factory, files }: Props) {
	const list = Object.values(factory.validators);
	if (!list.length)
		return <Empty>No validators yet. Improve can draft one from a finding.</Empty>;
	return (
		<div className="cards">
			{list.map((v) => (
				<ValidatorCard key={v.slug} validator={v} files={files} />
			))}
		</div>
	);
}

function ValidatorCard({ validator: v, files }: { validator: Validator; files: string[] }) {
	const action = useAction();
	const fixtures = [...Object.keys(v.fixtures.good).map((f) => `good/${f}`), ...Object.keys(v.fixtures.bad).map((f) => `bad/${f}`)];
	return (
		<article className="card">
			<h2>{v.slug}</h2>
			<p>{v.description}</p>
			<div className="segmented" role="group" aria-label={`Mode of ${v.slug}`}>
				{modes.map((mode) => (
					<button
						key={mode}
						type="button"
						aria-pressed={v.mode === mode}
						disabled={action.busy !== undefined}
						onClick={() => {
							if (v.mode === mode) return;
							void action.run(mode, async () => {
								await api(`/api/validators/${encodeURIComponent(v.slug)}/mode`, "POST", { mode });
								refreshAll();
							});
						}}
					>
						<Icon name={mode} />
						{mode.charAt(0).toUpperCase() + mode.slice(1)}
					</button>
				))}
			</div>
			<p className="hint" aria-live="polite">
				{action.busy ? "Changing…" : modeHelp[v.mode]}
			</p>
			{action.error !== undefined && <ErrorNote error={action.error} />}
			<Facts
				facts={[
					["Runs after", v.stages.join(", ")],
					["Written by", v.origin === "generated" ? "the factory" : "a person"],
					["Time limit", `${v.timeoutSeconds} s`],
					["Fixtures", fixtures.join(", ") || "none"],
				]}
			/>
			<Disclosure summary={<span>check.sh</span>}>
				<div className="code" tabIndex={0} role="group" aria-label={`check.sh of ${v.slug}`}>
					{v.script}
				</div>
			</Disclosure>
			<Sources files={files} name={v.slug} />
		</article>
	);
}

export function IssueList({ issues }: { issues: FactoryIssue[] }) {
	return (
		<ul className="plain">
			{issues.map((issue, i) => (
				<li key={i} className="card">
					<p className="meta">
						<Status value={issue.severity === "error" ? "error" : "warning"} label={issue.severity === "error" ? "Error" : "Warning"} />
						{issue.path && <a className="tap" href={href.file(issue.path)}>{issue.path}</a>}
					</p>
					<p>{issue.message}</p>
				</li>
			))}
		</ul>
	);
}

function Issues({ issues }: { issues: FactoryIssue[] }) {
	return issues.length ? <IssueList issues={issues} /> : <Empty>No problems in the factory files.</Empty>;
}

function Files({ files }: { files: string[] }) {
	const [filter, setFilter] = useState("");
	const shown = files.filter((f) => f.toLowerCase().includes(filter.toLowerCase()));
	return (
		<>
			<div className="filter">
				<label htmlFor="filter">Filter files</label>
				<input id="filter" type="search" value={filter} onChange={(event) => setFilter(event.target.value)} />
				<button type="button" className="button primary" onClick={() => navigate("#/factory/new")}>
					<Icon name="plus" />
					New file
				</button>
			</div>
			{shown.length ? <FileList files={shown} /> : <Empty>{files.length ? "No file matches." : "No files."}</Empty>}
		</>
	);
}
