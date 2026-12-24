import assert from "node:assert/strict";
import { test } from "node:test";
import { createEnvConformance } from "@earendil-works/pi-durable/testing";
import { withShellEnv } from "./shell-transport.ts";

const cases = createEnvConformance({
	assertions: {
		ok: (value, message) => assert.ok(value, message),
		strictEqual: (actual, expected) => assert.equal(actual, expected),
		deepEqual: (actual, expected) => assert.deepEqual(actual, expected),
		partialDeepEqual: (actual, expected) => assert.partialDeepStrictEqual(actual, expected),
		greaterThan: (actual, expected) => assert.ok(actual > expected),
		rejects: (operation, message) => assert.rejects(operation, (error: Error) => error.message.includes(message)),
	},
	withEnv: (use) => withShellEnv(use),
});

for (const each of cases) {
	// `watch` returns `not_supported`: a remote machine cannot report changes over a request and response API.
	const skip = each.name.startsWith("watch ") && "watch is not supported remotely";
	test(each.name, { skip }, () => each.run());
}
