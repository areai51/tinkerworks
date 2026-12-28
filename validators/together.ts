/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from "node:assert/strict";
import { type BrowserContextOptions, chromium, type Page } from "playwright";
import type { Comment, FactoryFile, FactoryView, Gate, Overview, PeopleView, Task } from "../src/contracts.ts";
import { crew } from "../test/support/crew.ts";
import { connect, startServer, until } from "./server.ts";

const DESK: BrowserContextOptions = { viewport: { width: 1440, height: 900 } };
const { reply } = crew();
const server = await startServer(reply);
const browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));
const problems: string[] = [];

async function open(name: string, options: BrowserContextOptions = DESK): Promise<Page> {
	const page = await (await browser.newContext(options)).newPage();
	page.setDefaultTimeout(8_000);
	page.on("pageerror", (error) => problems.push(`${name}: ${error}`));
	page.on("dialog", (dialog) => dialog.accept());
	// Not being signed in yet is an answer, not a fault.
	page.on("console", (message) => message.type() === "error" && !message.text().includes("401") && problems.push(`${name}: ${message.text()}`));
	page.on("response", (response) => {
		const status = response.status();
		if (status >= 400 && status !== 401) problems.push(`${name}: ${status} ${response.request().method()} ${new URL(response.url()).pathname}`);
	});
	return page;
}

async function join(page: Page, url: string, name: string, secret: string) {
	await page.goto(`${url}/#/join/${secret}`);
	await page.getByLabel("Your name").fill(name);
	await page.getByRole("button", { name: /join/i }).click();
	await page.waitForURL((address) => !address.hash.includes("join"));
	await page.locator("main h1").first().waitFor();
	assert.ok(!page.url().includes(secret), `${name}: the invite secret is still in the address bar`);
	assert.equal(new URL(page.url()).hash.includes(secret), false, `${name}: the invite secret is still in the hash`);
}

/** React Flow pans when the inspector would hide the selected stage; wait for the transform to stop moving. */
async function settleViewport(page: Page, what: string) {
	await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
	let last = "";
	let same = 0;
	await until(
		`${what}: the canvas viewport to settle`,
		async () => {
			const now = (await page.locator(".react-flow__viewport").getAttribute("style")) ?? "";
			if (now === last) same += 1;
			else {
				same = 1;
				last = now;
			}
			return same >= 3;
		},
		3_000,
	);
}

async function fetchWith(cookie: string, method: string, path: string, url: string, body?: unknown) {
	const response = await fetch(url + path, {
		method,
		headers: { cookie },
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	return { status: response.status, text };
}

const commentsIn = (yaml: string) =>
	yaml
		.split("\n")
		.filter((line) => /^\s*#/.test(line))
		.map((line) => line.trim());

try {
	const at = await server.start();
	const call = await connect(at);
	const owner = await open("owner");
	await owner.goto(at.url);
	await owner.getByLabel(/token/i).fill(at.token);
	await owner.getByRole("button", { name: /sign in/i }).click();
	await owner.getByRole("heading", { name: "Work", level: 1 }).waitFor();

	// The temporary factory has its YAML rewritten without comments, so add comments a blueprint save must keep.
	const yaml = (await call("GET", "/api/factory/file?path=factory.yaml")) as FactoryFile;
	const plan = /^(\s*)plan:\n/m.exec(yaml.content);
	const commented =
		"# Together validator: keep this file comment.\n" +
		(plan ? yaml.content.replace(plan[0], `${plan[0]}${plan[1]}  # Together validator: keep this stage comment.\n`) : yaml.content);
	assert.notEqual(commented, yaml.content);
	const beforeYaml = (await call("PUT", "/api/factory/file", { path: "factory.yaml", content: commented, baseHash: yaml.hash })) as FactoryFile;
	const beforeComments = commentsIn(beforeYaml.content);
	assert.ok(beforeComments.length >= 2, "the test comments were not saved");

	const task = (await call("POST", "/api/tasks", { prompt: "Make out.txt with something in it" })) as Task;
	const gate = await until(
		"the handoff gate",
		async () => {
			const overview = (await call("GET", "/api/overview")) as Overview;
			return overview.openGates.find((item) => item.taskId === task.id && item.hasPatch);
		},
		25_000,
	);
	const other = (await call("POST", "/api/tasks", { prompt: "Another task for someone else" })) as Task;

	const invites = await Promise.all([
		call("POST", "/api/invites", { role: "reviewer" }),
		call("POST", "/api/invites", { role: "collaborator" }),
		call("POST", "/api/invites", { role: "reviewer", taskId: task.id }),
	]);
	const [rae, cole, gus] = await Promise.all([
		open("Rae").then(async (page) => {
			await join(page, at.url, "Rae", invites[0].secret);
			return page;
		}),
		open("Cole").then(async (page) => {
			await join(page, at.url, "Cole", invites[1].secret);
			return page;
		}),
		open("Gus").then(async (page) => {
			await join(page, at.url, "Gus", invites[2].secret);
			return page;
		}),
	]);
	assert.ok(gus.url().includes(`#/tasks/${task.id}`), `guest landed on ${gus.url()}`);

	// The guest sees only their own task, not the factory or anything else of it.
	const guest = (await gus.context().cookies(at.url)).find((cookie) => cookie.name === "tinkerworks");
	assert.ok(guest, "the guest has no session cookie");
	const guestCookie = `${guest.name}=${guest.value}`;
	const ownTask = await fetchWith(guestCookie, "GET", `/api/tasks/${task.id}`, at.url);
	assert.equal(ownTask.status, 200);
	const guestOverview = await fetchWith(guestCookie, "GET", "/api/overview", at.url);
	assert.equal(guestOverview.status, 200);
	assert.ok(!guestOverview.text.includes(other.id), "the guest's overview leaked another task");
	for (const path of ["/api/factory", "/api/canvas", "/api/people", "/api/settings", `/api/tasks/${other.id}`, `/api/tasks/${other.id}/discussion`]) {
		const reply = await fetchWith(guestCookie, "GET", path, at.url);
		assert.ok([401, 403, 404].includes(reply.status), `guest read ${path}: ${reply.status}`);
	}

	// Live cursors: Rae's pointer shows for Cole at the same canvas spot, and not to Rae herself.
	await Promise.all(
		[rae, cole].map(async (page) => {
			await page.goto(`${at.url}/#/factory`);
			await page.locator(".react-flow__node").first().waitFor();
		}),
	);
	for (const page of [rae, cole]) await page.locator('.here[aria-label*="Rae"][aria-label*="Cole"]').waitFor();
	const free = async (page: Page) => {
		const box = await page.locator(".react-flow__pane").boundingBox();
		assert.ok(box, "the canvas pane has no box");
		return { x: box.x + box.width * 0.35, y: box.y + 90 };
	};
	const spot = await free(rae);
	await rae.mouse.move(spot.x, spot.y);
	await rae.mouse.move(spot.x + 30, spot.y + 20, { steps: 5 });
	await cole.locator(".peer-cursor", { hasText: "Rae" }).waitFor();
	await until(
		"Rae's cursor at the same spot for Cole",
		async () => {
			const cursor = await cole.locator(".peer-cursor", { hasText: "Rae" }).boundingBox();
			return cursor !== null && Math.hypot(cursor.x - (spot.x + 30), cursor.y - (spot.y + 20)) <= 40;
		},
		5_000,
	);
	assert.equal(await rae.locator(".peer-cursor", { hasText: "Rae" }).count(), 0, "Rae sees her own cursor");

	// A stroke and a note arrive on the other canvas.
	await rae.getByRole("button", { name: "Pen", exact: true }).click();
	await rae.mouse.move(spot.x, spot.y);
	await rae.mouse.down();
	await rae.mouse.move(spot.x + 120, spot.y + 40, { steps: 15 });
	await rae.mouse.move(spot.x + 200, spot.y, { steps: 10 });
	await rae.mouse.up();
	await until("Rae's stroke on the server", async () => (await call("GET", "/api/canvas")).sketches.some((sketch: any) => sketch.kind === "stroke" && sketch.by.name === "Rae"), 5_000);
	await cole.locator("polyline").first().waitFor({ state: "attached" });
	const noteText = "Add a security check before handoff";
	await rae.getByRole("button", { name: "Note", exact: true }).click();
	await rae.getByRole("button", { name: "Add note" }).click();
	await rae.locator(".sketch-note:not(.pending)").first().waitFor();
	await rae.getByLabel(/note text by Rae/i).first().fill(noteText);
	await rae.keyboard.press("Escape");
	await rae.locator("h1").first().click();
	await until("Rae's note on the server", async () => (await call("GET", "/api/canvas")).sketches.some((sketch: any) => sketch.kind === "note" && sketch.text?.includes(noteText)), 5_000);
	await cole.locator(".sketch-note").first().waitFor();
	await until(
		"Rae's note on Cole's canvas",
		async () => {
			const area = cole.locator(".sketch-note-text").first();
			return (await area.count()) > 0 && (await area.inputValue()) === noteText;
		},
		5_000,
	);
	assert.equal(Object.keys(((await call("GET", "/api/factory")) as FactoryView).factory!.blueprint.stages).length, 5, "sketches changed the blueprint");

	// Sketches would cover a handle; Cole hides them before editing the blueprint.
	await cole.getByRole("button", { name: "Hide sketches", exact: true }).click();
	await cole.locator(".sketch-layer").waitFor({ state: "detached" });

	// The collaborator drags in a stage, connects it with a condition, and saves.
	await cole.getByRole("button", { name: "Edit", exact: true }).click();
	await cole.locator(".canvas-palette").waitFor();
	await settleViewport(cole, "Cole");
	const ids = async () => cole.locator(".react-flow__node").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.id));
	const beforeIds = await ids();
	const pane = await cole.locator(".react-flow__pane").boundingBox();
	const reviewBox = await cole.locator('.react-flow__node[data-id="review"]').boundingBox();
	assert.ok(pane && reviewBox, "the canvas did not lay out");
	// Drop the new stage right of Review, so a wire from Review to it does not cross the new box.
	const dropAt = {
		x: Math.min(reviewBox.x + reviewBox.width + 30, pane.x + pane.width - 190) - pane.x,
		y: Math.min(reviewBox.y + reviewBox.height + 50, pane.y + pane.height - 120) - pane.y,
	};
	await cole.locator(".canvas-palette button").first().dragTo(cole.locator(".react-flow__pane"), { targetPosition: dropAt });
	const newId = await until(
		"the new stage on the canvas",
		async () => {
			const now = await ids();
			return now.find((id) => !beforeIds.includes(id));
		},
		5_000,
	);
	await cole.locator(".canvas-inspector").waitFor();
	const dropPane = await cole.locator(".react-flow__pane").boundingBox();
	assert.ok(dropPane, "the canvas pane went away");
	await cole.locator(".react-flow__pane").click({ position: { x: Math.min(300, dropPane.width - 20), y: dropPane.height - 40 } });
	await cole.locator(".canvas-inspector").waitFor({ state: "detached" });
	await settleViewport(cole, "Cole");
	// Pan the graph left, so every handle stays clear of the inspector that opens over the right side.
	const panStart = { x: dropPane.x + dropPane.width / 2 - 80, y: dropPane.y + dropPane.height - 70 };
	await cole.mouse.move(panStart.x, panStart.y);
	await cole.mouse.down();
	await cole.mouse.move(panStart.x - 400, panStart.y, { steps: 10 });
	await cole.mouse.up();
	await settleViewport(cole, "Cole");
	const wire = async (from: string, to: string) => {
		await cole.locator(`.react-flow__node[data-id="${from}"] .react-flow__handle.source`).click();
		await cole.locator(`.react-flow__node[data-id="${to}"] .react-flow__handle.target`).click();
		// Click-to-connect can leave the pointer in connection mode; cancel it before the next action.
		await cole.keyboard.press("Escape");
	};
	await wire("review", newId);
	await cole.locator('.react-flow__node[data-id="review"]').click();
	await cole.locator(".route-edit", { hasText: "new-stage" }).getByLabel("Condition", { exact: true }).fill("The change touches sign-in.");
	await cole.getByRole("button", { name: "Close inspector" }).click();
	await cole.locator(".canvas-inspector").waitFor({ state: "detached" });
	await wire(newId, "end/");
	await cole.locator(`.react-flow__node[data-id="${newId}"]`).click();
	await cole.locator(".route-edit", { hasText: "End" }).waitFor();
	await cole.getByLabel("Prompt", { exact: true }).fill("Check the change for security problems.");
	await cole.getByRole("button", { name: "Save", exact: true }).click();
	await cole.getByRole("button", { name: /save changes/i }).click();
	const saved = await until(
		"the blueprint save",
		async () => {
			const view = (await call("GET", "/api/factory")) as FactoryView;
			const stages = view.factory?.blueprint.stages;
			if (!stages || Object.keys(stages).length !== 6 || !stages[newId]) return undefined;
			if (!stages.review!.to.some((edge) => edge.stage === newId && edge.when === "The change touches sign-in.")) return undefined;
			if (!stages[newId]!.to.some((edge) => edge.stage === "end")) return undefined;
			return stages;
		},
		10_000,
	);
	assert.equal(saved[newId]!.prompt, "Check the change for security problems.");
	const afterYaml = (await call("GET", "/api/factory/file?path=factory.yaml")) as FactoryFile;
	const afterComments = commentsIn(afterYaml.content);
	for (const comment of beforeComments) assert.ok(afterComments.includes(comment), `factory.yaml lost its comment: ${comment}`);

	// A note becomes a task.
	await cole.getByRole("button", { name: "Live", exact: true }).click();
	await cole.locator(".sketch-actions").getByRole("button", { name: /send to an agent/i }).click();
	const note = cole.locator(".sketch-note").first();
	await note.waitFor();
	const noteBox = await note.boundingBox();
	assert.ok(noteBox, "the note has no box");
	await cole.mouse.click(noteBox.x + noteBox.width / 2, noteBox.y + noteBox.height / 2);
	await cole.locator(".sketch-send button.primary").click();
	const noteTask = await until(
		"the note to become a task",
		async () => {
			const overview = (await call("GET", "/api/overview")) as Overview;
			return overview.tasks.find((item) => item.prompt.includes(noteText));
		},
		8_000,
	);
	assert.notEqual(noteTask.id, task.id);

	// The reviewer comments on a diff line, then answers the gate with it.
	const feedbackText = "Please say what this file is for.";
	await rae.goto(`${at.url}/#/tasks/${task.id}`);
	await rae.locator("main h1").first().waitFor();
	await rae.locator("summary", { hasText: "Review changes" }).first().click();
	await rae.getByRole("button", { name: /^comment on new line/i }).first().click();
	await rae.getByRole("textbox", { name: /line \d/i }).first().fill(feedbackText);
	await rae.getByRole("button", { name: /add comment/i }).first().click();
	const comment = await until(
		"the diff comment",
		async () => {
			const discussion = await call("GET", `/api/tasks/${task.id}/discussion`);
			return (discussion.comments as Comment[]).find((item) => item.by.name === "Rae" && item.body === feedbackText);
		},
		5_000,
	);
	assert.equal(comment.anchor.kind, "diff");
	assert.equal(comment.anchor.patch, gate.id);
	await rae.locator(".review-send").waitFor();
	await rae.getByRole("button", { name: /^accept/i }).first().click();
	const answered = await until(
		"the gate answer",
		async () => {
			const detail = await call("GET", `/api/tasks/${task.id}`);
			const found = (detail.gates as Gate[]).find((item) => item.id === gate.id);
			return found?.status === "answered" ? found : undefined;
		},
		10_000,
	);
	assert.equal(answered.answeredBy?.name, "Rae");
	assert.ok(answered.feedback?.includes(feedbackText), `feedback was ${JSON.stringify(answered.feedback)}`);

	// Let the workers stop before the temp folder is removed.
	for (const id of [other.id, noteTask.id]) await call("POST", `/api/tasks/${id}/cancel`).catch(() => undefined);
	await until(
		"all tasks to end",
		async () => {
			const overview = (await call("GET", "/api/overview")) as Overview;
			return overview.tasks.every((item) => ["done", "failed", "cancelled"].includes(item.status));
		},
		10_000,
	);

	// Removing the guest from the people screen ends their session.
	await owner.goto(`${at.url}/#/settings/people`);
	await owner.getByRole("heading", { name: "People", level: 2 }).waitFor();
	await owner.locator(".people li", { hasText: "Gus" }).first().getByRole("button", { name: "Remove" }).click();
	await until(
		"Gus to leave the people list",
		async () => {
			const people = (await call("GET", "/api/people")) as PeopleView;
			return !people.people.some((person) => person.name === "Gus");
		},
		5_000,
	);
	assert.equal((await fetchWith(guestCookie, "GET", "/api/overview", at.url)).status, 401);
	await until(
		"the guest's page to return to sign in",
		async () => gus.getByRole("heading", { name: "Sign in" }).isVisible().catch(() => false),
		10_000,
	);

	assert.deepEqual([...new Set(problems)], []);
	console.log("Owner, reviewer, collaborator and guest worked together on one canvas.");
} finally {
	await browser.close();
	await server.cleanup();
}
process.exit(0);
