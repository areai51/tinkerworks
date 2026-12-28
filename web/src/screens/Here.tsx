import { useEffect, useState } from "react";
import type { Presence } from "../../../src/contracts.ts";
import { onPresence } from "../live.ts";
import { getMe } from "../me.ts";
import { usePresence } from "../presence.ts";
import { colorFor } from "./canvas/sketch.ts";
import "./canvas/canvas.css";

function initials(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (!parts.length) return "?";
	const first = Array.from(parts[0]!)[0] ?? "";
	const last = parts.length > 1 ? Array.from(parts[parts.length - 1]!)[0] ?? "" : Array.from(parts[0]!).slice(1, 2).join("");
	return (first + last).toUpperCase();
}

/** Everyone with a page open on this view, one entry per person. */
function useHere(view: string): Presence[] {
	usePresence(view);
	const [all, setAll] = useState<Presence[]>([]);
	useEffect(() => {
		const stop = onPresence(setAll);
		return () => {
			stop();
		};
	}, []);
	const people = new Map<string, Presence>();
	for (const entry of all) {
		if (entry.view !== view || people.has(entry.by.id)) continue;
		people.set(entry.by.id, entry);
	}
	return [...people.values()].sort((a, b) => a.by.name.localeCompare(b.by.name) || a.by.id.localeCompare(b.by.id));
}

/** A small row of initials with each person's name for screen readers and tooltips. */
export function Here({ view }: { view: string }) {
	const people = useHere(view);
	if (!people.length) return null;
	const me = getMe();
	return (
		<div className="here" role="group" aria-label={`Who is here: ${people.map((person) => person.by.name).join(", ")}`}>
			<ul className="here-list">
				{people.map((person) => {
					const self = person.by.id === me?.id;
					const name = `${person.by.name}${self ? " (you)" : ""}`;
					return (
						<li key={person.by.id} className={`here-person here-${colorFor(person.by.id)}`} title={name} aria-label={name}>
							<span className="here-initials" aria-hidden="true">
								{initials(person.by.name)}
							</span>
							<span className="sr-only">{person.by.name}</span>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
