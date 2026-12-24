import type { Edge, Factory as FactoryModel, StageSpec } from "../../../../src/contracts.ts";
import { Disclosure, Empty, Facts, LongText, Tag } from "../../ui.tsx";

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

export function Blueprint({ factory }: { factory: FactoryModel }) {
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
