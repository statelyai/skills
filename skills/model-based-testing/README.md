# Model-based testing skill

The `model-based-testing` skill teaches coding agents to write model-based tests
with `@statelyai/test` 2.0 beta. The agent models what a user can see and do as an
XState machine, generates test paths from it, and shows the model and its
coverage in Stately. It can also replace existing end-to-end tests with model
tests while tracking each legacy test in a parity ledger, so no assertion is
lost.

## Install

<!-- install command matching skills/model-based-testing/SKILL.md#name -->

```bash
npx skills add statelyai/skills --skill model-based-testing
```

The Codex `stately` plugin also includes this skill. The Claude Code plugin
does not. See [Install](../../README.md#install).

## Use

### Write a model test

```text
Write a model-based test for the login page.
```

The agent writes the model from requirements and existing tests, shows it in
Stately for you to confirm, then writes the system under test and gates on
transition and state node coverage with no unknown entries.

### Replace end-to-end tests

```text
Replace our Playwright tests for checkout with a model-based test without losing coverage.
```

The agent inventories the existing tests with each runner, records every test
in a ledger as `mapped`, `residual`, or `dropped`, and replays each mapped test
against the model. It deletes a legacy test only after the parity check passes
and every project has a passing replay and negative controls for the mapped
assertions. Use runtime-expanded cases when a listing retains parameter
placeholders. Tests the model cannot express, such as screenshots or accessibility
audits, stay as they are.

### Watch coverage

```sh
node <skill-dir>/scripts/coverage-viewer.mjs --machine <model file>
```

The viewer serves the model at `http://127.0.0.1:5173` and colors covered state
nodes and transitions green and uncovered ones red as tests report runs.

### Watch a run live

```text
Run the checkout model test and let me watch it in Stately.
```

The agent turns on the `inspect` option of `@statelyai/test`, so the Stately
inspector follows each step of the model while the test runs. It is off unless
you ask for it.

## Requirements

- `@statelyai/test@beta` and `xstate@beta` (`@statelyai/test` 2.x requires `xstate`
  6). `fast-check` for property tests.
- `@statelyai/sdk` for the coverage viewer and live runs
- A Stately MCP connection to show models in Stately. In Claude Code, run `/mcp`
  and sign in to `stately`. In Codex, run `codex mcp login stately`.

## Contents

<!-- files and directories in skills/model-based-testing/ with a one-line description each -->

| Path                          | Contents                                                   |
| ----------------------------- | ---------------------------------------------------------- |
| `SKILL.md`                    | Setup, model test, replacement, and reporting workflow     |
| `references/parity-ledger.md` | Ledger format and templates for replacing end-to-end tests |
| `scripts/parity-check.mjs`    | Checks the ledger against inventories and execution evidence      |
| `scripts/coverage-viewer.mjs` | Local server that shows live coverage on the model         |
| `scripts/parity-check.test.mjs` | Regression tests for the parity checker |
| `evals/`                      | Evaluation prompts                                         |

## Related skills

- [xstate-v6](../xstate-v6/README.md) for writing the model machine
- [stately](../stately/README.md) for viewing and checking models in Stately
