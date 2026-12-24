export function duration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0 s";
	if (ms < 1000) return ms === 0 ? "0 s" : "under 1 s";
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	const m = Math.floor(s / 60);
	if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`;
	const h = Math.floor(m / 60);
	if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
	return `${Math.round(h / 24)} days`;
}

export function ago(at: number): string {
	const ms = Date.now() - at;
	if (ms < 60_000) return "just now";
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ago`;
	if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h ago`;
	return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export const when = (at: number) =>
	new Date(at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export const money = (usd: number) => (usd > 0 && usd < 0.01 ? "under $0.01" : `$${usd.toFixed(2)}`);

export const count = (n: number) => n.toLocaleString("en-US");

export const percent = (share: number) => `${Math.round(share * 100)}%`;

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
