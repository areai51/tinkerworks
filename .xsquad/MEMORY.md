# Squad learnings

- 2026-12-24: `npm run validate` already covers build, types, tests, the example factory, the browser and crash recovery; the specs in `validators/` wrap it. It uses free ports and temp folders, so it can run next to a live server.
- 2026-12-24: Type stripping runs the TypeScript directly: imports need the `.ts` extension, and no enums, namespaces or parameter properties.
- 2026-12-24: The Mac goes to idle sleep during long runs, and timeouts then expire on waking. Start long commands with `caffeinate -is`, and check `pmset -g log` before calling a stall a bug.
