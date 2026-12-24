/** Reading values of unknown shape out of parsed YAML. */
export type Raw = Record<string, unknown>;
export const isRaw = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
export const raw = (v: unknown): Raw => (isRaw(v) ? v : {});
export const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");
export const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
/** True when the value asks for something: not absent, null, [] or {}. */
export const asksFor = (v: unknown): boolean =>
	v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && !(isRaw(v) && Object.keys(v).length === 0);

/** The object without its undefined fields, so that an absent optional field has no key at all. */
export function defined<T extends object>(object: T): T {
	const copy = { ...object };
	for (const key in copy) if (copy[key] === undefined) delete copy[key];
	return copy;
}
