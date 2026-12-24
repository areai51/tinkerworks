---
displayName: Weekly dependency check
enabled: false
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 9 * * 1"
---

Check the project's dependencies for known vulnerabilities and outdated major versions. Apply only patch and minor updates that keep the tests passing. List the major upgrades with what each would break; do not apply them.
