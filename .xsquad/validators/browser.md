# browser

## What it proves
Sign in, start a task, answer its question, read what happened, download the changes, and turn a check up and down, by hand in a real browser. Every screen fits phone and desktop, light and dark.

## Launch
`npm run validate -- browser`. It starts the real command line program itself, on the example factory in a temp folder, a free port and a scripted model. Ready when the server prints its address and token (`validators/server.ts`).

## Doctor
The script waits for that line and fails with the server's output if it never comes. `dist/web` must be fresh: run `build` first.

## Drive
`validators/browser.ts`. Playwright with ARIA roles and labels.

## Pass criteria
Exit 0: the whole path works, the patch downloads, and the audit finds no sideways scrolling, small text, small touch targets or console errors.

## Evidence
`validators/evidence/*.png`. During a squad run, copy it to `.xsquad/runs/<run-id>/evidence/browser/`.

## Cleanup
The script stops its own server and removes its temp folder. Nothing else may be stopped.

## Gotchas
Look at `phone-task.png` after a change to the task page: the audit does not judge layout.
