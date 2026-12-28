import type { Factory as FactoryModel, Validator, ValidatorMode } from "../../../../src/contracts.ts";
import { useAction } from "../../action.ts";
import { capitalize } from "../../format.ts";
import { can } from "../../me.ts";
import { Code, Disclosure, Empty, ErrorNote, Facts, Icon, Status } from "../../ui.tsx";
import { Sources } from "./Files.tsx";

type Props = { factory: FactoryModel; files: string[] };

const modes: ValidatorMode[] = ["off", "shadow", "blocking"];
const modeHelp: Record<ValidatorMode, string> = {
	off: "Does not run.",
	shadow: "Runs and records the result. Never stops work.",
	blocking: "A failure sends the work back.",
};

export function Validators({ factory, files }: Props) {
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
			{can("collaborator") ? (
				<>
					<div className="segmented" role="group" aria-label={`Mode of ${v.slug}`}>
						{modes.map((mode) => (
							<button
								key={mode}
								type="button"
								aria-pressed={v.mode === mode}
								disabled={action.busy !== undefined}
								onClick={() => {
									if (v.mode === mode) return;
									void action.post(mode, `/api/validators/${encodeURIComponent(v.slug)}/mode`, { mode });
								}}
							>
								<Icon name={mode} />
								{capitalize(mode)}
							</button>
						))}
					</div>
					<p className="hint" aria-live="polite">
						{action.busy ? "Changing…" : modeHelp[v.mode]}
					</p>
					<ErrorNote error={action.error} />
				</>
			) : (
				<>
					<p className="meta">
						<Status value={v.mode} label={capitalize(v.mode)} />
					</p>
					<p className="hint">{modeHelp[v.mode]}</p>
				</>
			)}
			<Facts
				facts={[
					["Runs after", v.stages.join(", ")],
					["Written by", v.origin === "generated" ? "the factory" : "a person"],
					["Time limit", `${v.timeoutSeconds} s`],
					["Fixtures", fixtures.join(", ") || "none"],
				]}
			/>
			<Disclosure summary={<span>check.sh</span>}>
				<Code label={`check.sh of ${v.slug}`} text={v.script} />
			</Disclosure>
			<Sources files={files} name={v.slug} />
		</article>
	);
}
