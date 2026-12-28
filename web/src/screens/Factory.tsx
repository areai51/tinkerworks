import type { FactoryIssue, FactoryView } from "../../../src/contracts.ts";
import { useResource } from "../live.ts";
import { useRoute, useScrollRestore } from "../router.ts";
import { Empty, Loaded } from "../ui.tsx";
import { Canvas } from "./canvas/Canvas.tsx";
import { Automations, Runners, Scorers, Workers } from "./factory/Components.tsx";
import { Files } from "./factory/Files.tsx";
import { IssueList } from "./factory/IssueList.tsx";
import { Validators } from "./factory/Validators.tsx";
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
	useScrollRestore(resource.data !== undefined && !editing);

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
	if (kind === "blueprint") return <Canvas view={view} />;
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
			return <Canvas view={view} />;
	}
}

function Issues({ issues }: { issues: FactoryIssue[] }) {
	return issues.length ? <IssueList issues={issues} /> : <Empty>No problems in the factory files.</Empty>;
}
