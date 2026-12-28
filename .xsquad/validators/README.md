# Validator index

Each runs with `npm run validate -- <name>` from the project root, prints `PASS`/`FAIL`, and writes `validators/evidence/<name>.log`. All use temp folders, free ports and a fake model, so they can run at the same time and next to a live server.

| Validator | Kind | Proves | Status | Covers |
| --- | --- | --- | --- | --- |
| [build](build.md) | core | The web app bundles | proven 2026-12-24 | `web/` |
| [types](types.md) | core | Server, tests and web app type-check (the repo has no linter) | proven 2026-12-24 | everything |
| [tests](tests.md) | core | Every unit and integration test passes | proven 2026-12-24 | `src/`, `test/` |
| [factory](factory.md) | core | The example factory loads without errors or warnings | proven 2026-12-24 | `src/factory/`, `factory/` |
| [browser](browser.md) | feature | A person can run and steer the factory from phone and desktop | proven 2026-12-24 | `web/`, `src/server/`, `src/improve/` |
| [recovery](recovery.md) | feature | A killed server carries on, also in the middle of parallel parts | proven 2026-12-24 | `src/engine/`, `src/store.ts`, `src/sandbox/` |
| [together](together.md) | feature | Owner, reviewer, collaborator and one-task guest work together live on one canvas | proven 2026-12-28 | `web/`, `src/server/`, `src/factory/`, `validators/` |
