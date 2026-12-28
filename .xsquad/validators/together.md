# together

## What it proves
An owner, a reviewer, a collaborator and a one-task guest work together in real browsers on one server: invite links sign people in without leaving the secret in the address bar, the guest sees only their task, live cursors and sketches reach the other screen, the collaborator drags, connects and saves a stage while `factory.yaml` keeps its comments, a note becomes a task, the reviewer comments on a diff line and answers the gate with it, and removing a person ends their session.

## Launch
`npm run validate -- together`. It starts the real command line program itself, on the example factory in a temp folder, a free port and a scripted model. Ready when the server prints its address and token (`validators/server.ts`).

## Doctor
The script waits for that line and fails with the server's output if it never comes. `dist/web` must be fresh: run `build` first.

## Drive
`validators/together.ts`. Playwright with ARIA roles and labels, plus the API for checks that must not depend on the page. Polls with `until` rather than fixed waits, and finishes within 40 seconds.

## Pass criteria
Exit 0: every assertion holds, no page errors, no console errors and no unexpected 4xx responses. The invite secret is gone from the address bar, the guest cannot read factory, canvas, people, settings or another task, both people see the same cursor spot, stroke and note arrive, the saved blueprint has the new stage and condition and still has its comments, the note task exists, the gate record names Rae with the comment as feedback, and the removed guest's next request is 401.

## Evidence
`validators/evidence/together.log` (written by `validators/run.ts`).

## Cleanup
The script closes its own browser, stops its own server and removes its temp folder. Nothing else may be stopped.

## Gotchas
The temp factory's `factory.yaml` is rewritten without comments by `test/support/app.ts`, so the script adds its own YAML comments through the API first; otherwise a save losing comments would go unnoticed. A product failure goes in the report; the validator and its rules are not weakened to pass.
