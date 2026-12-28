import type { BlueprintCheck, BlueprintDraft } from "../../../../src/contracts.ts";

export interface SavePin {
	draft: BlueprintDraft;
	check: BlueprintCheck;
}

/** Bind a check result to the exact draft that was checked. */
export function pinSave(draft: BlueprintDraft, check: BlueprintCheck): SavePin {
	return { draft, check };
}

/** A check that finished after the draft changed must not open a preview. */
export function pinMatches(pin: { draft: BlueprintDraft } | undefined, current: BlueprintDraft | undefined): pin is { draft: BlueprintDraft } {
	return !!pin && pin.draft === current;
}
