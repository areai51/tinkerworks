import { useState } from "react";
import type { GuestRole, Invite, Overview, PeopleView, Person } from "../../../../src/contracts.ts";
import { useAction } from "../../action.ts";
import { api } from "../../api.ts";
import { ago } from "../../format.ts";
import { useResource } from "../../live.ts";
import { ErrorNote, Loaded } from "../../ui.tsx";

const descriptions = {
	viewer: "Can read work and results.",
	reviewer: "Can also comment and answer gates.",
	collaborator: "Can also start tasks, stop the line and edit factory files.",
};
const warning = "A collaborator can edit the factory's files, which contain commands. With the local sandbox those run on this machine. They can also direct workers that hold secrets, so they can use whatever those secrets open. Invite only someone you would trust with both.";

function Roles({ scoped }: { scoped: boolean }) {
	return <>
		<option value="viewer">Viewer</option>
		<option value="reviewer">Reviewer</option>
		{!scoped && <option value="collaborator">Collaborator</option>}
	</>;
}

function Share({ link }: { link: string }) {
	const [status, setStatus] = useState("");
	return (
		<div className="notice share">
			<p>This link is shown only now. It works once within 7 days.</p>
			<input aria-label="Invitation link" readOnly value={link} onFocus={(event) => event.target.select()} />
			<button type="button" className="button" onClick={async () => {
				try {
					await navigator.clipboard.writeText(link);
					setStatus("Copied.");
				} catch {
					setStatus("Select the link and copy it manually.");
				}
			}}>Copy</button>
			<span role="status">{status}</span>
		</div>
	);
}

function activitySentence(action: string, subject?: string) {
	const role = /^changed a role to (.+)$/.exec(action);
	if (role) return subject ? `changed ${subject}'s role to ${role[1]}` : `changed a role to ${role[1]}`;
	const mode = /^changed a validator's mode to (.+)$/.exec(action);
	if (mode) return subject ? `changed ${subject}'s mode to ${mode[1]}` : action;
	if (action === "created an invitation") return subject ? `invited a ${subject}` : "invited someone";
	if (action === "removed a person") return subject ? `removed ${subject}` : "removed a person";
	if (action === "edited the factory") return subject ? `edited the factory (${subject})` : "edited the factory";
	if (action === "created a task") return subject ? `created the task "${subject}"` : "created a task";
	if (action === "cancelled a task") return subject ? `cancelled the task "${subject}"` : "cancelled a task";
	if (action === "retried a task") return subject ? `retried the task "${subject}"` : "retried a task";
	if (action === "created a task from the canvas") return subject ? `created the task "${subject}" from the canvas` : "created a task from the canvas";
	if (action === "commented on a task") return subject ? `commented on "${subject}"` : "commented on a task";
	if (action === "answered a gate") return subject ? `answered the gate "${subject}"` : "answered a gate";
	if (action === "messaged a worker") return subject ? `messaged a worker on "${subject}"` : "messaged a worker";
	if (action === "asked for a validator") return subject ? `asked for a validator (${subject})` : "asked for a validator";
	if (action === "promoted a validator") return subject ? `promoted the validator ${subject}` : "promoted a validator";
	if (action === "rejected a validator") return subject ? `rejected the validator ${subject}` : "rejected a validator";
	return subject ? `${action} ${subject}` : action;
}

export function People() {
	const resource = useResource<PeopleView>("/api/people", ["people"]);
	const overview = useResource<Overview>("/api/overview", ["task"]);
	const tasks = overview.data?.tasks ?? [];
	const scope = (id?: string) => id ? tasks.find((task) => task.id === id)?.title ?? id : "Whole factory";
	const [role, setRole] = useState<GuestRole>("viewer");
	const [taskId, setTaskId] = useState("");
	const [created, setCreated] = useState<{ id: string; link: string }>();
	const [confirming, setConfirming] = useState<string>();
	const action = useAction();
	const busy = !!action.busy;
	const invite = (person?: Person) => void action.run("invite", async () => {
		const body = person ? { role: person.role, personId: person.id } : { role, taskId: taskId || undefined };
		const result = await api<{ invite: Invite; secret: string }>("/api/invites", "POST", body);
		setCreated({ id: result.invite.id, link: location.origin + "/#/join/" + result.secret + (person ? "?device=1" : "") });
		resource.reload();
	});
	const change = (path: string, next?: GuestRole) => void action.run(path, async () => {
		await api(path, next ? "PATCH" : "DELETE", next ? { role: next } : undefined);
		resource.reload();
	});
	return (
		<section className="card people">
			<h2>People</h2>
			<ErrorNote error={action.error} />
			<Loaded resource={resource}>{({ people, invites, activity }) => <>
				{!people.length && <p>No guests yet.</p>}
				<ul className="rows">
					{people.map((person) => (
						<li key={person.id}>
							<div className="person">
								<div className="person-who">
									<strong>{person.name}</strong>
									<span className="hint">{scope(person.taskId)}</span>
								</div>
								<div className="person-actions">
									<select aria-label={`Role for ${person.name}`} disabled={busy} value={confirming === person.id ? "collaborator" : person.role} onChange={(event) => {
										const next = event.target.value as GuestRole;
										if (next === "collaborator") {
											if (person.role !== "collaborator") setConfirming(person.id);
											return;
										}
										setConfirming(undefined);
										if (next !== person.role) change("/api/people/" + encodeURIComponent(person.id), next);
									}}>
										<Roles scoped={!!person.taskId} />
									</select>
									<button className="button" disabled={busy} type="button" onClick={() => invite(person)}>Link for another device →</button>
									<button className="button danger" disabled={busy} type="button" onClick={() => {
										if (window.confirm(`Remove ${person.name} and end their sessions?`)) change("/api/people/" + encodeURIComponent(person.id));
									}}>Remove</button>
								</div>
							</div>
							{confirming === person.id && (
								<div className="notice warn">
									<p>{warning}</p>
									<div className="actions">
										<button className="button" disabled={busy} type="button" onClick={() => {
											setConfirming(undefined);
											change("/api/people/" + encodeURIComponent(person.id), "collaborator");
										}}>Make collaborator →</button>
										<button className="button" disabled={busy} type="button" onClick={() => setConfirming(undefined)}>Cancel</button>
									</div>
								</div>
							)}
						</li>
					))}
				</ul>
				<h3>Invite someone</h3>
				<form onSubmit={(event) => { event.preventDefault(); invite(); }}>
					<div className="invite-fields">
						<div>
							<label htmlFor="invite-role">Role</label>
							<select id="invite-role" value={role} onChange={(event) => {
								const next = event.target.value as GuestRole;
								if (next === "collaborator") setTaskId("");
								setRole(next);
							}}><Roles scoped={false} /></select>
							<p className="hint">{descriptions[role]}</p>
						</div>
						<div>
							<label htmlFor="invite-scope">Access</label>
							<select id="invite-scope" disabled={role === "collaborator"} value={taskId} onChange={(event) => setTaskId(event.target.value)}>
								<option value="">Whole factory</option>
								{tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
							</select>
						</div>
					</div>
					<ErrorNote error={overview.error} retry={overview.reload} />
					{role === "collaborator" && <p className="notice warn">{warning}</p>}
					<button className="button primary" type="submit" disabled={busy}>Create link →</button>
				</form>
				<h3>Open invites</h3>
				{!invites.length && <p>No open invites.</p>}
				<ul className="rows">
					{invites.map((item) => (
						<li key={item.id}>
							<p>{item.personId && `Device for ${people.find((p) => p.id === item.personId)?.name ?? item.personId} · `}
								{item.role} · {scope(item.taskId)} · expires {new Date(item.expiresAt).toLocaleString()}</p>
							{created?.id === item.id && <Share link={created.link} />}
							<button type="button" className="button" disabled={busy} onClick={() => change("/api/invites/" + encodeURIComponent(item.id))}>Revoke</button>
						</li>
					))}
				</ul>
				<h3>Recent activity</h3>
				{!activity.length && <p>No activity yet.</p>}
				<ul className="rows activity">{activity.map((entry) => (
					<li key={entry.id}>
						<span className="activity-text"><strong>{entry.by.name}</strong> {activitySentence(entry.action, entry.subject)}</span>
						<time className="hint" dateTime={new Date(entry.at).toISOString()}>{ago(entry.at)}</time>
					</li>
				))}</ul>
			</>}</Loaded>
		</section>
	);
}
