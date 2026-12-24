# Recommendations

What other factories do, and what TinkerWorks should take from them. Researched in December 2026, mostly from the projects' own pages. Vendors describe their own products, so read their claims that way. The recommendations are our judgement.

## Similar projects

| Project | Worth borrowing | Reported trouble |
| --- | --- | --- |
| [Warp Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) and its [self-improvement loop](https://docs.warp.dev/factories/measure-and-improve/self-improvement/) | The factory as files. Failed scores are batched into a proposed change that a person reviews | None found |
| [StrongDM factory](https://factory.strongdm.ai/) and [Attractor](https://github.com/strongdm/attractor/blob/main/attractor-spec.md) | Holdout scenarios kept away from the agents; goals that must pass before the end; a checkpoint after every step | [Criticism](https://law.stanford.edu/?p=557739): AI judging AI is circular, and agents optimise for the test |
| [Factory.ai Missions](https://factory.com/news/missions-architecture) | Testable assertions written before the work; validators report and never fix | Names self-confirmation as a failure mode |
| [Stripe Minions](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2) | Fixed steps in code, agents in between; at most two CI rounds, then a person | More rounds bring little |
| [GitHub Agentic Workflows](https://blog.github.com/ai-and-ml/generative-ai/under-the-hood-security-architecture-of-github-agentic-workflows/) | The agent holds no credentials; its writes are staged and checked afterwards | [A crafted public issue](https://thenextweb.com/news/gitlost-github-ai-agent-leaks-private-repos) made one leak private code |
| [OpenAI Symphony](https://github.com/openai/symphony/blob/main/SPEC.md) and [harness engineering](https://openai.com/index/harness-engineering/) | A broken config keeps the last good one; lint errors that say how to fix them | Agents copy bad patterns; weekly manual cleanup did not scale |
| [Ramp Inspect](https://builders.ramp.com/post/why-we-built-our-background-agent) | Prebuilt repository snapshots, so sandboxes start fast | Snapshots can be 30 minutes old |
| [Cursor's experiments](https://cursor.com/blog/self-driving-codebases) | Planners and workers | A single integrator became the bottleneck |
| [Gas Town](https://maggieappleton.com/gastown) | Work state lives outside agent sessions | Cost and complexity |
| [OpenHands](https://docs.openhands.dev/sdk/guides/agent-stuck-detector) | Detects agents that go round in circles | None found |

Ideas from manufacturing: find the one constraint and fix that first ([theory of constraints](https://www.tocinstitute.org/five-focusing-steps.html)); let anyone stop the line ([andon](https://mag.toyota.co.uk/andon-toyota-production-system/)); prevent a mistake rather than detect it; and be careful with alarms, because each extra rule adds false ones ([NIST](https://www.itl.nist.gov/div898/handbook/pmc/section3/pmc32.htm)).

## Already in the design

1. **Order is code, work is agents.** Stages, retries, checks and limits are a state machine. Models only do the work and choose between routes you wrote.
2. **Checks come from the factory, not from the workspace,** and are written fresh for each run. Asking agents not to cheat [barely works](https://metr.org/blog/2025-06-05-recent-reward-hacking).
3. **A new check earns its place:** proof on good and bad examples, then shadow, then a person. Google retires analyzers above [10% false positives](https://abseil.io/resources/swe-book/html/ch20.html); the app shows that number.
4. **The loop cannot weaken anything.** A self-improving agent has been seen [disabling its own detector](https://www.theregister.com/2025/06/02/self_improving_ai_cheat/).
5. **An honest way out.** Workers may answer `BLOCKED:`. In one study such an exit cut cheating by one model [from 54% to 9%](https://arxiv.org/html/2510.20270), and helped another much less.
6. **Limits:** work in progress, fix attempts, stage visits, undecided proposals, and a stop-the-line button.
7. **Diagnosis before checks.** The biggest delay may be you or a slow stage. A check does not help there, and the app says so.

## Next, in this order

| # | Recommendation | Why | Size |
| --- | --- | --- | --- |
| 1 | **Run blocking checks in a second, clean sandbox** that gets only the patch | Today a check shares a machine with the agent, which could tamper with `grep` or `git` there. This is the largest remaining hole | M |
| 2 | **Staged writes.** Agents propose a push, pull request or comment; the server checks it, then does it with its own credentials | No agent needs a token, so none can leak one | M |
| 3 | **Budgets per task**: money and time, with a question at the limit | Visits and attempts are capped, spending is not | S |
| 4 | **Acceptance assertions before the build**, approved with the plan and checked at the end | Reviews then judge against something fixed | M |
| 5 | **Test each check with planted mistakes** its author never saw, such as skipped tests or a hard-coded result | Two examples prove little. Even 30 clean runs without a false alarm only show a rate below about 10% | M |
| 6 | **Calibrate scorers against your own verdicts**, reporting [both kinds of error](https://hamel.dev/blog/posts/llm-judge/), and warn when a scorer uses the [same model](https://arxiv.org/html/2410.21819) as the worker | The loop trusts these grades | M |
| 7 | **Replay past tasks on a changed factory** (the spec's benchmarks) and compare quality, time and cost | Shows whether a change helped before you rely on it. Collect rejected tasks now | L |
| 8 | **Notifications** when a gate opens | Your answers will often be the constraint | S |
| 9 | **Prepared sandbox snapshots** per repository | Cloning and installing repeats for every task | M |
| 10 | **boat.dev, then Cloudflare.** boat.dev maps directly to the interface. Cloudflare's current SDK has no hosted API, so it needs a small Worker of yours in between | Phase 2 of the PRD | M |
| 11 | **Stuck detection** inside a stage: the same call with the same result, again and again | Saves the cost of a run that goes nowhere | S |
| 12 | **Trends** of first-pass yield and cycle time, with an alarm only for large shifts | One person's factory has little data, so small shifts mean nothing | M |

**Not recommended for now:** swarms, agent hierarchies, merge-queue agents and imitations of outside services. Their owners report that coordination eats the gain.

**A dependency to watch:** Pi Durable calls itself experimental and changes without notice. Its version is pinned. Run `npm run validate` before moving to a new one.
