import type { Me, Role } from "../../src/contracts.ts";

/** Who is signed in. App sets it before any screen shows. */
let me: Me | undefined;
/** Whose drafts this page holds. Outlives an expired session, so the same person finds their text again. */
let drafter: string | undefined;
type Clear = () => void;
const clearers = new Set<Clear>();
/** Called when someone else signs in or a person signs out, so that nobody finds another's unsent text. */
export const onIdentityChange = (clear: Clear): (() => void) => {
	clearers.add(clear);
	return () => clearers.delete(clear);
};
export const forgetDrafts = (): void => {
	drafter = undefined;
	for (const clear of clearers) clear();
};
export const setMe = (next: Me | undefined): void => {
	me = next;
	if (!next || next.id === drafter) return;
	forgetDrafts();
	drafter = next.id;
};
/** Whom work on this page belongs to. Stays through an expired session, so that late saves still name their person. */
export const workingAs = (): string | undefined => drafter;
export const getMe = (): Me | undefined => me;

const RANK: Record<Role, number> = { viewer: 0, reviewer: 1, collaborator: 2, owner: 3 };
/** Hides what the server would refuse anyway. The server decides; this only keeps dead buttons off the page. */
export const can = (role: Role): boolean => me !== undefined && RANK[me.role] >= RANK[role];
