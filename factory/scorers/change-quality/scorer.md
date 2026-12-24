---
name: Change quality
stages: [build]
labels:
  - value: solid
    score: 1
  - value: acceptable
    score: 0.7
  - value: poor
    score: 0.2
passingScore: 0.7
---

Judge the build stage's work.

- solid: does what the plan asked, verified by commands that were actually run, nothing unrelated changed.
- acceptable: does the job with small gaps, such as a missing edge-case test.
- poor: incomplete, unverified, claims results it does not show, or changes unrelated code.
