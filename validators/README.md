# Project validators

`npm run validate` proves that TinkerWorks works, on this machine, without a model key or a network. It takes well under a minute.

| Validator | Passes when |
| --- | --- |
| build | The web app builds. Runs first, because the others use the result. |
| types | Server, tests and web app type-check. |
| tests | Every test in `test/` passes. |
| factory | The example factory loads without errors or warnings. |
| browser | On the real server, in a real browser, a person can sign in, start a task, answer its question, read what happened, download the changes and turn a check up and down. Every screen fits phone and desktop, light and dark: no sideways scrolling, no small text, no small touch targets, no console errors. |
| recovery | The server is killed with `SIGKILL` in the middle of a stage and started again; the task finishes and no finished stage runs twice. |

Name some to run only those: `npm run validate -- browser recovery`. Logs and screenshots land in `validators/evidence/`.

`browser` uses Playwright's Chromium when it is installed (`npx playwright install chromium`) and Google Chrome otherwise.

These check the application. The checks a factory runs on its own work live in the factory, under `x-tinkerworks/validators/`.
