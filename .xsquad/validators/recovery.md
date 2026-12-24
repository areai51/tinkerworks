# recovery

## What it proves
The server is killed with SIGKILL while parallel parts are being built, and again while a question is open. The task finishes and no finished stage runs twice.

## Launch
`npm run validate -- recovery`. It starts the real command line program itself, on the example factory in a temp folder, a free port and a scripted model. Ready when the server prints its address and token (`validators/server.ts`).

## Doctor
The script waits for that line and fails with the server's output if it never comes. 

## Drive
`validators/recovery.ts`. Plain HTTP against the API.

## Pass criteria
Exit 0: the stage visits come in the exact expected order and the plan was asked for once.

## Evidence
`validators/evidence/recovery.log`. During a squad run, copy it to `.xsquad/runs/<run-id>/evidence/recovery/`.

## Cleanup
The script stops its own server and removes its temp folder. Nothing else may be stopped.

## Gotchas
The expected order names every stage of the example factory; changing its blueprint changes it.
