/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { type BrowserContextOptions, chromium, type Page } from "playwright";
import { crew, draft, GOOD_SCRIPT } from "../test/support/crew.ts";
import { connect, startServer, until } from "./server.ts";

const evidence = fileURLToPath(new URL("evidence/", import.meta.url));
await mkdir(evidence, { recursive: true });

const { reply, drafts } = crew();
drafts.push(draft(GOOD_SCRIPT));
const server = await startServer(reply);
const browser = await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }));

const PHONE: BrowserContextOptions = { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true };
const DESK: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const problems: string[] = [];

async function open(url: string, options: BrowserContextOptions, name: string): Promise<Page> {
	const page = await (await browser.newContext(options)).newPage();
	page.setDefaultTimeout(8_000);
	page.on("pageerror", (error) => problems.push(`${name}: ${error}`));
	// Not being signed in yet is an answer, not a fault.
	page.on("console", (message) => message.type() === "error" && !message.text().includes("401") && problems.push(`${name}: ${message.text()}`));
	await page.goto(url);
	return page;
}

async function signIn(page: Page, token: string) {
	await page.getByLabel(/token/i).fill(token);
	await page.getByRole("button", { name: /sign in/i }).click();
	await page.getByRole("heading", { name: "Work", level: 1 }).waitFor();
}

/** Rules every screen has to keep, measured in the browser. */
async function audit(page: Page, name: string) {
	await page.waitForTimeout(150);
	const found = await page.evaluate(() => {
		const list: string[] = [];
		const wide = document.documentElement.scrollWidth - document.documentElement.clientWidth;
		if (wide > 0) list.push(`scrolls sideways by ${wide}px`);
		const seen = (element: Element) => {
			const box = element.getBoundingClientRect();
			return box.width > 1 && box.height > 1 && getComputedStyle(element).visibility !== "hidden";
		};
		for (const element of document.querySelectorAll("main *, nav *, header *, dialog *")) {
			const text = [...element.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent!.trim()).join("");
			if (!seen(element)) continue;
			const style = getComputedStyle(element);
			if (text && Number.parseFloat(style.fontSize) < 14 && style.textTransform !== "uppercase") list.push(`${style.fontSize} text: "${text.slice(0, 40)}"`);
			if (text.includes("↗")) list.push(`a diagonal arrow: "${text.slice(0, 40)}"`);
		}
		for (const element of document.querySelectorAll("button, select, input, textarea, nav a, a.button, summary")) {
			const box = element.getBoundingClientRect();
			// Line numbers in a diff are as high as their line of code, unless fingers press them.
			const enough = element.matches(".review-number") && matchMedia("(pointer: fine)").matches ? 24 : 43.5;
			if (seen(element) && !element.closest(".skip") && box.height < enough) list.push(`${Math.round(box.height)}px high: ${element.tagName} "${element.textContent!.trim().slice(0, 40)}"`);
			if (/^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) && seen(element) && Number.parseFloat(getComputedStyle(element).fontSize) < 16) list.push(`${element.tagName} text under 16px makes phones zoom`);
		}
		return [...new Set(list)];
	});
	problems.push(...found.map((problem) => `${name}: ${problem}`));
	await page.screenshot({ path: `${evidence}${name}.png`, fullPage: true });
}

try {
	const address = await server.start();
	const phone = await open(address.url, PHONE, "phone");
	await phone.getByLabel(/token/i).fill("wrong");
	await phone.getByRole("button", { name: /sign in/i }).click();
	await phone.getByText("That token was not accepted").waitFor();
	await audit(phone, "phone-sign-in");
	await signIn(phone, address.token);

	// The daily path, on a phone, by hand.
	await phone.getByRole("button", { name: /new task/i }).first().click();
	const sheet = phone.getByRole("dialog");
	await audit(phone, "phone-new-task");
	await sheet.getByLabel("What should the factory do?").fill("Make out.txt with something in it");
	await sheet.getByRole("button", { name: /add to the queue/i }).click();
	const card = phone.locator("article.gate");
	if (!(await card.isVisible())) {
		// It appears by itself: nothing reloads the page.
		await card.waitFor({ timeout: 15_000 });
	}
	await audit(phone, "phone-gate");
	await card.getByRole("button", { name: /^accept/i }).click();

	const call = await connect(address);
	const finished = await until("the task to finish", async () => (await call("GET", "/api/overview")).tasks.find((task: { status: string }) => task.status === "done"));
	await phone.goto(`${address.url}/#/tasks/${finished.id}`);
	await phone.getByRole("link", { name: /download changes/i }).waitFor();
	await audit(phone, "phone-task");
	const download = phone.waitForEvent("download");
	await phone.getByRole("link", { name: /download changes/i }).click();
	assert.match((await download).suggestedFilename(), /\.patch$/);
	await phone.locator('a[href*="/visits/"]').first().click();
	await phone.getByText("# Stage: Plan").first().waitFor();
	await audit(phone, "phone-transcript");

	// Two more tasks make the factory notice its own rework and write a check.
	for (let i = 0; i < 2; i++) {
		await call("POST", "/api/tasks", { prompt: "Make out.txt" });
		const gate = await until("a question", async () => (await call("GET", "/api/overview")).openGates[0]);
		await call("POST", `/api/gates/${gate.id}/answer`, { answer: "accept" });
		await until("the end", async () => (await call("GET", "/api/overview")).tasks.every((task: { finishedAt?: number }) => task.finishedAt));
	}
	await until("a proposed check", async () => (await call("GET", "/api/improve")).proposals.some((proposal: { status: string }) => proposal.status === "shadow"));
	await phone.goto(`${address.url}/#/improve`);
	await phone.getByRole("button", { name: /promote/i }).first().waitFor();
	await audit(phone, "phone-improve");
	await phone.getByRole("button", { name: /promote/i }).first().click();
	const confirm = phone.getByRole("dialog").getByRole("button", { name: /promote/i });
	if (await confirm.isVisible().catch(() => false)) await confirm.click();
	const mode = async () => (await call("GET", "/api/factory")).factory.validators["no-debug-print"]?.mode;
	await until("the promotion", async () => (await mode()) === "blocking");

	// People settings has something to show: a person, an open invite and the activity that got them there.
	const invited = await call("POST", "/api/invites", { role: "reviewer" });
	const joined = await fetch(`${address.url}/api/join`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ secret: invited.secret, name: "Rae" }),
	});
	assert.equal(joined.status, 200);
	assert.equal((await joined.json()).me.name, "Rae");
	assert.equal((await call("POST", "/api/invites", { role: "viewer", taskId: finished.id })).invite.role, "viewer");

	// Every screen in both sizes and both colour schemes.
	const views = { work: "", task: `tasks/${finished.id}`, factory: "factory", validators: "factory/validators", files: "factory/files", improve: "improve", settings: "settings", people: "settings/people" };
	await Promise.all(
		([["phone-dark", { ...PHONE, colorScheme: "dark" }], ["desk", DESK], ["desk-dark", { ...DESK, colorScheme: "dark" }], ["narrow", { ...PHONE, viewport: { width: 320, height: 640 } }]] as [string, BrowserContextOptions][]).map(async ([name, options]) => {
			const page = await open(address.url, options, name);
			await signIn(page, address.token);
			for (const [view, path] of Object.entries(views)) {
				await page.goto(`${address.url}/#/${path}`);
				await page.locator("main h1").first().waitFor();
				await audit(page, `${name}-${view}`);
			}
			await page.goto(`${address.url}/#/factory`);
			await page.locator("main h1").first().waitFor();
			await page.getByRole("button", { name: "Edit", exact: true }).click();
			await page.locator(".canvas-palette").waitFor();
			await page.locator('.react-flow__node[data-id="plan"]').click();
			await page.locator(".canvas-inspector").waitFor();
			await audit(page, `${name}-canvas-edit`);
		}),
	);
	assert.deepEqual([...new Set(problems)], []);
	console.log("All screens and the whole path work.");
} finally {
	await browser.close();
	await server.cleanup();
}
process.exit(0);
