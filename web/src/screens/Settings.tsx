import { People } from "./people/People.tsx";
import type { SettingsView } from "../../../src/contracts.ts";
import { useResource } from "../live.ts";
import { useScrollRestore } from "../router.ts";
import { Empty, Loaded, Status } from "../ui.tsx";

const used = (by: string[]) => (by.length ? `Used by ${by.join(", ")}` : "Not used");

export function Settings() {
	const resource = useResource<SettingsView>("/api/settings", ["factory"]);
	useScrollRestore(resource.data !== undefined);
	return (
		<>
			<div className="page-head">
				<h1>Settings</h1>
			</div>
			<div className="cards settings-cards">
				<People />
				<Loaded resource={resource}>
					{(data) => (
						<>
						<section className="card">
							<h2>Model providers</h2>
							{data.modelProviders.length === 0 && <Empty>No model providers.</Empty>}
							<ul className="rows">
								{data.modelProviders.map((p) => (
									<li key={p.id}>
										<p>
											<strong>{p.name}</strong> {p.custom && <span className="hint">custom</span>}
										</p>
										<Status value={p.configured ? "done" : "warning"} label={p.configured ? "Ready" : "Not configured"} />
										<p className="hint">{used(p.usedBy)}</p>
									</li>
								))}
							</ul>
						</section>
						<section className="card">
							<h2>Sandboxes</h2>
							{data.sandboxes.length === 0 && <Empty>No sandboxes.</Empty>}
							<ul className="rows">
								{data.sandboxes.map((s) => (
									<li key={s.provider}>
										<p>
											<strong>{s.provider}</strong>
										</p>
										<Status value={s.available ? "done" : "warning"} label={s.available ? "Available" : "Not available"} />
										{s.note && <p>{s.note}</p>}
										<p className="hint">{used(s.usedBy)}</p>
									</li>
								))}
							</ul>
						</section>
						<section className="card">
							<h2>Secrets</h2>
							<p className="hint">Names only. Values are never sent to this page.</p>
							{data.secrets.length === 0 && <Empty>The factory refers to no secrets.</Empty>}
							<ul className="rows">
								{data.secrets.map((s) => (
									<li key={s.name}>
										<p>
											<code>{s.name}</code>
										</p>
										<Status value={s.present ? "done" : "warning"} label={s.present ? "Set" : "Missing"} />
									</li>
								))}
							</ul>
						</section>
						<section className="card">
							<h2>Factory root</h2>
							<p>
								<code>{data.factoryRoot}</code>
							</p>
						</section>
						</>
					)}
				</Loaded>
			</div>
		</>
	);
}
