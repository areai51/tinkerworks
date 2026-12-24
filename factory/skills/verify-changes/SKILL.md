---
name: verify-changes
description: How to find and run a project's own checks before reporting that a change works.
---

1. Look for the commands in the README, CI workflow, `package.json` scripts, `Makefile` or `pyproject.toml`.
2. Run the narrowest test for your change first, then the whole suite, the linter and the type check.
3. If a check fails on code you did not touch, say so and show the failing lines; do not fix or disable it silently.
4. If there is no test for the behaviour you changed, exercise it directly and report the command and output.
