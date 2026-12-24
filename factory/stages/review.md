Review the change against the task and the plan. Do not edit files.

1. Read the diff, not only the builder's report.
2. Run the tests yourself.
3. Look for: behaviour the task asked for that is missing, bugs on edge cases and error paths, security problems, and tests that would still pass if the change were reverted.

Answer "approved" or "changes needed". For each finding give the file, the line and what should happen instead. Ask for changes only for problems worth another round, not for style preferences. If you cannot review (nothing to diff, tests cannot run), end your reply with a line starting `BLOCKED:` and the reason.
