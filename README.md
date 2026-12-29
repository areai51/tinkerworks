# TinkerWorks

Run a whole software factory by yourself. You write down who works in it, how work flows and what "good" means. Agents do the work in a sandbox, checks and reviews send it back until it holds up, and you answer the few questions that need a person, from your phone if you like. The factory watches its own reviews, delays and rework, and writes new checks to fix what it finds.

[![Watch the TinkerWorks demo on YouTube](docs/demo-video.jpg)](https://youtu.be/4YDt_ARspFg)

[Watch the demo on YouTube](https://youtu.be/4YDt_ARspFg) (4:42): the live blueprint, the workers, the self-improving loop and inviting people in. The app is real; the model's replies are scripted.

- **Everything is a file.** Workers, stages, gates, runners, scorers and schedules follow the [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) 0.2.0.
- **Nothing gets lost.** Agents run on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable). Kill the server in the middle of a stage and it carries on where it was.
- **Any model.** Every provider Pi supports, plus your own OpenAI- or Anthropic-compatible endpoint.
- **Your choice of sandbox.** A folder on this machine, or a cloud machine per task on [InstaBox](https://instabox.sh).

## Start

You need Node 22.19 or newer, and git.

```sh
npm install
cp .env.example .env     # add a model key
npm start                # http://127.0.0.1:4400, and prints your access token
```

`npm start` runs the example factory in `factory/`: plan → build (up to three builders at once) → review → handoff. To start your own:

```sh
npm run factory -- init my-factory
npm run factory -- start --factory my-factory
```

`npm run factory` lists all commands. To use it from a phone, put something in front that speaks HTTPS, such as Tailscale Serve or a reverse proxy, and pass the address you type in the browser: `npm start -- --url https://factory.example.com`. The token gives full control, so do not expose plain HTTP. To revoke it and all sessions, delete `.tinkerworks/token` and restart.

> **The `local` runner is not a sandbox.** Agents, checks and the drafts of new checks run commands on your machine as you. They can reach your files, `.env`, the access token and these factory files. Use it only for work you would run yourself; use `instabox` for everything else, and for anything started by a webhook.

## The factory files

```text
factory.yaml                       name, repositories, defaults, the blueprint (stages, routes, gates)
workers/<name>/worker.md           who: model, role, secrets; the text is the worker's prompt
stages/<name>.md                   prompts of the stages
skills/<name>/SKILL.md             know-how a worker loads when it fits
runners/<name>.yaml                where: which sandbox, size, setup commands
scorers/<slug>/scorer.md           a rubric and labels; another model grades finished work
automations/<name>/automation.md   tasks started by a schedule or a webhook
x-tinkerworks/validators/<slug>/ checks: validator.yaml, check.sh, fixtures/good, fixtures/bad
```

Edit them in the app or in your editor; changes apply at once. A version with errors is never adopted: the app shows what is wrong and running work carries on. A task keeps the version it started with, except for checks and scorers, which always apply as they are now. Keep the folder in git to have a history.

**Several agents at once.** There are two levels, and they multiply:

- *Many tasks.* `x-tinkerworks.maxActiveTasks` in `factory.yaml` says how many tasks run at the same time. Each has a workspace of its own. A task that waits for you gives up its place.
- *Many agents in one task.* A stage with stages of its own becomes parallel with `x-tinkerworks`:

```yaml
build:
  worker: planner                  # cuts up the work, and sorts out clashes after the merge
  x-tinkerworks:
    parallel: split                # as many parts as the work allows, at most maxParts (default 4)
    maxParts: 3
  start: { to: code }
  stages:
    code: { worker: builder, prompt: { file: stages/build.md }, to: end }
  to: review
```

`parallel: branches` runs fixed stages side by side instead: list at least two under `start.to`, each with `when: always`. A branch may go through several stages, have gates and checks, and hold parallel stages itself.

Every branch works in its own copy of the workspace and cannot see the others. When all are done, their files are merged with git. If two changed the same lines, the stage's worker gets the clash to resolve, and you are asked if it cannot. Checks that name the parallel stage run on the merged result. A question from one branch does not stop the others; a branch that fails ends the task. Files git ignores, such as `node_modules`, are copied into a branch but not back.

`maxActiveTasks: 2` with `maxParts: 3` can mean six agents at once, with the model bill and rate limits to match.

**Gates.** Words in quotes in a gate's `outputs` become buttons: `"'approve' to build it, or what to change"`. Answering `stop` ends the task at any gate. A gate with a `when` is opened by a model's judgement; leave `when` out if you must always be asked. A nested stage that is not parallel cannot have a gate: put it on the last stage inside.

**Secrets.** Files name them, `.env` holds them. A worker gets those listed under its `secrets`, and all workers of a task share one machine, so give out only what the whole task may use. Known values are blanked out in what is stored and shown, but a worker that holds a secret can still send it somewhere. The agents' own transcript database (`.tinkerworks/harness.sqlite`) keeps the raw conversation.

**Checks.** `check.sh` runs with `sh` in the task's workspace after the stages it names. Exit 0 is a pass; anything else fails, and the output goes back to the worker. A check is `shadow` (records only), `blocking` (sends work back, then asks you) or `off`. One that times out or cannot run never counts as a pass. Checks run in the same sandbox as the work: they catch mistakes, not an agent that sets out to fool them.

**Your own model provider**, in `factory.yaml`:

```yaml
x-tinkerworks:
  providers:
    - id: ollama
      baseUrl: http://127.0.0.1:11434/v1
      api: openai-completions          # or openai-responses, anthropic-messages
      # apiKeyEnv: MY_KEY
      models:
        - { id: "qwen3-coder", contextWindow: 128000, maxTokens: 16000 }
```

Then use `ollama/qwen3-coder` as a model.

**Webhooks.** `npm run factory -- hook <automation>` prints the path and the token its sender needs.

## How it improves itself

After each task the factory looks at its last 25 finished tasks: where time goes, where work waits for you, what gets redone, which reviews let problems through, which checks cry wolf. That part is plain arithmetic, no model.

For the worst finding a check can help with, a model drafts one, with an example that must pass and one that must fail. The draft runs against both, twice. If it cannot tell them apart after three tries it is dropped. If it can, it joins the factory **in shadow**: it records and stops nothing. You see how often it fired and how often you accepted the work anyway, and decide whether it may block.

The loop can only add checks that record. Making one block, loosening it or removing it takes a person. At most three undecided proposals exist at a time, and stopping the line stops the loop too. Drafting costs model calls; `improveModel` picks the model.

## What is not here yet

- boat.dev and Cloudflare sandboxes. The provider interface is `src/sandbox/types.ts`.
- From the Open Factory Spec: shared imports, hooks, MCP servers, network policies, benchmarks, model routers. Files that use them are refused with a clear message, not half-run.
- Pushing or merging. A finished task gives you a patch, unless you give a worker a token and tell it to open a pull request.
- More than one runner per task. Parallel branches share the machine of their task.

## Work on it

```sh
npm run validate      # build, types, tests, browser, crash recovery; no key or network needed
npm test
npm run dev:web       # web app with hot reload, next to a running server
```

| Where | What |
| --- | --- |
| `src/contracts.ts` | Shared types and the HTTP API |
| `src/factory/` | Reads, checks and edits factory files; `parts/` has one reader per component |
| `src/engine/` | Starts, stops and recovers tasks; workspaces; parallel branches and their merge; running checks; scoring |
| `src/engine/run/` | The blueprint as a durable state machine: `task.ts` lists the phases, the other files hold them |
| `src/improve/` | Facts → findings → proven checks |
| `src/sandbox/` | Sandbox providers |
| `src/server/`, `web/` | HTTP API and the web app |

[docs/recommendations.md](docs/recommendations.md) compares similar projects and lists what to build next.

## License

MIT. See [LICENSE](LICENSE).
