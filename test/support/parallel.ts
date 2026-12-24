/** What the engine tests of parallel stages share: stages, and reading what the fake model was asked. */
import type { StageSpec } from "../../src/contracts.ts";

export const leaf = (name: string, to: StageSpec["to"], more: Partial<StageSpec> = {}): StageSpec => ({ name, worker: "builder", prompt: `Do ${name}`, gates: [], to, ...more });
export const end = [{ stage: "end" }];
export const parts = (...titles: string[]) => JSON.stringify({ parts: titles.map((title) => ({ title, prompt: `Write ${title}` })) });
export const isSplit = (last: string) => last.includes("Divide the work of this stage");
export const partIn = (last: string) => /Do only this part: (\w+)/.exec(last)?.[1];
