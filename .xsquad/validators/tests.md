# tests
`npm run validate -- tests` runs `node --test 'test/**/*.test.ts'`. Pass: `fail 0`, and at least 214 tests of which 9 skipped (baseline 2026-12-24). A lower count means tests were lost.
For one area: `node --test 'test/engine/**/*.test.ts'` (also `factory`, `improve`, `sandbox`, `server`).
