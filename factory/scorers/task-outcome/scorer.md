---
name: Task outcome
scopeMode: task
labels:
  - value: first-time-right
    score: 1
  - value: needed-rework
    score: 0.6
  - value: failed
    score: 0
passingScore: 0.6
samplingRate: 100
---

Judge the whole task from request to result.

- first-time-right: the request was met with no send-backs from review or from a person.
- needed-rework: the request was met, but only after review or a person sent work back.
- failed: the request was not met, or the task stopped.

In the rationale, name the stage where the most time or rework went.
