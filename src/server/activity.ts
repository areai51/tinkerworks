import type { Author } from "../contracts.ts";
import { newId, type Store } from "../store.ts";

/** Notes what a person did, for the owner's People page. `action` completes "<name> …", such as "answered a gate". */
export function recordActivity(store: Store, by: Author, action: string, about: { subject?: string; taskId?: string } = {}): void {
	store.create("activity", { id: newId(), at: Date.now(), by: { id: by.id, name: by.name }, action, ...about });
}
