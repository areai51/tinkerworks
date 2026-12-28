import assert from "node:assert/strict";
import test from "node:test";
import type { Me } from "../../src/contracts.ts";
import { forgetDrafts, onIdentityChange, setMe, workingAs } from "../../web/src/me.ts";

const owner: Me = { id: "owner", name: "Owner", role: "owner" };
const reviewer: Me = { id: "reviewer-1", name: "Rae", role: "reviewer" };

test("drafts outlive an expired session, and nobody finds another person's", () => {
	const drafts = new Map<string, string>();
	const off = onIdentityChange(() => drafts.clear());
	try {
		setMe(owner);
		drafts.set("gate", "private answer");
		setMe({ ...owner });
		setMe(undefined);
		assert.equal(workingAs(), "owner", "a late save after expiry still names its person");
		setMe(owner);
		assert.equal(drafts.get("gate"), "private answer", "the same person carries on where they were");

		setMe(undefined);
		setMe(reviewer);
		assert.equal(drafts.size, 0, "someone else signs in after the session expired");

		drafts.set("gate", "a reviewer's words");
		setMe({ ...reviewer, role: "collaborator" });
		assert.equal(drafts.size, 1, "a new role is still the same person");
		setMe(owner);
		assert.equal(drafts.size, 0, "someone else takes over the session directly");

		drafts.set("gate", "typed before leaving");
		setMe(undefined);
		forgetDrafts();
		assert.equal(drafts.size, 0, "signing out leaves nothing behind");
	} finally {
		off();
		setMe(undefined);
	}
});
