/** Pixie dust: gold motes thrown by a button press, and a fall of them when a task is done. Decoration only. */
interface Mote {
	x: number;
	y: number;
	vx: number;
	vy: number;
	size: number;
	age: number;
	life: number;
	color: string;
	star: boolean;
	phase: number;
}

// Gilt, lamplight and a little mill-stream water; deeper on parchment, where pale gold would vanish.
const onDark = ["#f6cf5f", "#e9ab2e", "#fff0b8", "#d9822b", "#f6cf5f", "#6fd0e0"];
const onLight = ["#d18a0f", "#e8a21c", "#a9660b", "#c4650f", "#e8a21c", "#1a8ba1"];
const dark = window.matchMedia("(prefers-color-scheme: dark)");
const MAX = 400;
const still = window.matchMedia("(prefers-reduced-motion: reduce)");

let canvas: HTMLCanvasElement | undefined;
let motes: Mote[] = [];
let frame = 0;
let last = 0;
let raise = false;

const between = (low: number, high: number) => low + Math.random() * (high - low);

function mote(x: number, y: number, vx: number, vy: number, life: number): Mote {
	const star = Math.random() < 0.35;
	const colors = dark.matches ? onDark : onLight;
	return { x, y, vx, vy, life, star, age: 0, size: star ? between(4, 8) : between(1, 2.8), color: colors[Math.floor(Math.random() * colors.length)]!, phase: between(0, 6) };
}

function throwDust(added: Mote[]) {
	if (still.matches) return;
	if (!canvas) {
		canvas = document.createElement("canvas");
		canvas.className = "dust";
		canvas.setAttribute("aria-hidden", "true");
		// A popover sits in the top layer, so dust also shows over an open sheet.
		canvas.popover = "manual";
		document.body.append(canvas);
	}
	raise = true;
	const ratio = window.devicePixelRatio || 1;
	canvas.width = window.innerWidth * ratio;
	canvas.height = window.innerHeight * ratio;
	motes = [...motes, ...added].slice(-MAX);
	if (!frame) {
		last = performance.now();
		frame = requestAnimationFrame(draw);
	}
}

function draw(now: number) {
	// Raised here and not in the click, so dust lands above a sheet that the click opened.
	if (raise) {
		raise = false;
		if (canvas!.matches(":popover-open")) canvas!.hidePopover();
		canvas!.showPopover();
	}
	const pen = canvas!.getContext("2d")!;
	const ratio = window.devicePixelRatio || 1;
	const step = Math.min((now - last) / 1000, 0.05);
	last = now;
	pen.setTransform(ratio, 0, 0, ratio, 0, 0);
	pen.clearRect(0, 0, canvas!.width, canvas!.height);
	motes = motes.filter((m) => (m.age += step) < m.life);
	for (const m of motes) {
		if (m.age < 0) continue; // still waiting its turn to fall
		m.vx *= 1 - 1.8 * step;
		m.vy = m.vy * (1 - 1.8 * step) + 150 * step;
		m.x += (m.vx + Math.sin(m.age * 4 + m.phase) * 14) * step;
		m.y += m.vy * step;
		const twinkle = 0.7 + 0.3 * Math.sin(m.age * 16 + m.phase);
		pen.globalAlpha = Math.min(1, (1 - m.age / m.life) * 1.6) * twinkle;
		pen.fillStyle = m.color;
		pen.beginPath();
		if (m.star) {
			const inner = m.size * 0.22;
			for (let i = 0; i < 8; i++) {
				const reach = i % 2 ? inner : m.size;
				pen.lineTo(m.x + Math.cos((i * Math.PI) / 4) * reach, m.y + Math.sin((i * Math.PI) / 4) * reach);
			}
		} else pen.arc(m.x, m.y, m.size, 0, Math.PI * 2);
		pen.fill();
	}
	if (motes.length) frame = requestAnimationFrame(draw);
	else {
		frame = 0;
		canvas!.hidePopover();
	}
}

/** Every button throws a pinch of dust; the main action on a screen throws more. */
export function dustButtons() {
	document.addEventListener(
		"click",
		(event) => {
			const button = event.target instanceof Element && event.target.closest("button, a.button");
			if (!button) return;
			const box = button.getBoundingClientRect();
			// A key press has no pointer position, so it starts from the middle of the button.
			const x = event.detail ? event.clientX : box.left + box.width / 2;
			const y = event.detail ? event.clientY : box.top + box.height / 2;
			throwDust(
				Array.from({ length: button.matches(".primary") ? 34 : 14 }, () => {
					const angle = between(0, Math.PI * 2);
					const speed = between(40, 230);
					return mote(x, y, Math.cos(angle) * speed, Math.sin(angle) * speed - 70, between(0.5, 1.1));
				}),
			);
		},
		true,
	);
}

/** A task came off the line: dust falls across the whole screen. */
export function dustFall() {
	throwDust(
		Array.from({ length: 170 }, () => {
			const m = mote(between(0, window.innerWidth), between(-30, window.innerHeight * 0.25), between(-25, 25), between(20, 130), between(1.6, 3));
			m.age = -between(0, 0.9);
			return m;
		}),
	);
}
