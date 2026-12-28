# Squad learnings

- 2026-12-24: `npm run validate` already covers build, types, tests, the example factory, the browser and crash recovery; the specs in `validators/` wrap it. It uses free ports and temp folders, so it can run next to a live server.
- 2026-12-24: Type stripping runs the TypeScript directly: imports need the `.ts` extension, and no enums, namespaces or parameter properties.
- 2026-12-24: The Mac goes to idle sleep during long runs, and timeouts then expire on waking. Start long commands with `caffeinate -is`, and check `pmset -g log` before calling a stall a bug.
- 2026-12-28: Validators test the built web app: run `npm run build` before driving a page by hand, or the old one is tested. Prove a browser scenario by running it on a build from before the fix as well.
- 2026-12-28: Seen once and not reproduced in 32 repeats: `loss.test.ts` "a clash that was resolved lets the machine go" stood still after both parts were done, on a busy Mac. If it comes back, look at the merge step after the second visit.
