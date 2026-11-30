---
name: model-based-testing
description: Write model-based tests with @xstate/test 2.0 beta, replace end-to-end tests with model-based tests without losing coverage, and visualize the model in Stately. Use for model-based testing, @xstate/test, generating tests from a state machine, testing every path, replacing Playwright, Cypress, Vitest, or Jest end-to-end tests with a model, coverage parity, or migrating from @xstate/test 0.x or 1.0 beta.
---

# Model-based testing

Rules:

- Read the docs that ship with the installed packages before writing code.
- Show the model in Stately after every change.
- Report only runs, coverage, and parity results that happened.
- Delete a legacy test only after its parity entry passes the check and its
  negative controls.

## Set up

1. `@xstate/test` 2.x requires `xstate` 6. With no `xstate`, propose
   `@xstate/test@beta xstate@beta fast-check` as dev dependencies and say they
   are betas. With `xstate` 5, ask before upgrading, or put the model tests in
   a separate workspace package with `xstate@beta`.
2. Read `node_modules/@xstate/test/README.md` (API) and
   `node_modules/xstate/docs/model-based-testing.md`. Write the machine in v6
   syntax (`node_modules/xstate/docs/agents.md` or the `xstate-v6` skill). If
   the packages are not installed, read the tarballs:

   ```sh
   dir=$(mktemp -d) && cd "$dir" && npm pack @xstate/test@beta xstate@beta && for f in *.tgz; do mkdir "${f%.tgz}" && tar xzf "$f" -C "${f%.tgz}"; done
   ```

3. Use `testPaths` in CI (`@xstate/test/paths` needs no fast-check). Add
   `propertyTest` with `until` when payloads, ordering, or timing matter, or
   the graph is too large to enumerate. Use `createPlaywrightSut` for web
   pages.

Known issues in `2.0.0-beta.3` (check for a fixed release first):

- `failures` works only with `testPaths` from `@xstate/test` (needs
  fast-check). From `@xstate/test/paths` it throws `failureStore.load is not a
  function`.
- With `@playwright/test` 1.64+, `createPlaywrightSut(page)` fails to
  type-check (`tracing.start()` returns `Promise<Disposable>`). Pass
  `page as Page & PlaywrightPage`. Playwright does not type-check tests, so
  run `tsc --noEmit`.
- A function transition (`E: ({ context }) => ...`) has one coverage id for
  all of its branches, so `transitions: 1` passes when one branch ran. Give
  each branch a distinct target state and gate on `stateNodes: 1`, or check
  the branches in the [coverage viewer](#watch-coverage).

## Write a model test

1. Write the model from requirements and existing tests, not from the code
   under test. Mark parts taken from code and ask the user to confirm them.
2. Model only what a user can see and do, one machine per flow. Declare
   `meta: types<{ requirements?: string | string[] }>()` in `schemas` to use
   `meta.requirements`. Write each `target` literally in the transition, not
   in a helper, so the diagram draws it.
3. Visualize the model and confirm it with the user before writing the SUT.
4. `projectModel(snapshot)` and `read()` return the same shape, containing
   only what the UI shows. If the UI depends on the pointer (hover), move the
   pointer to a neutral spot after every event except hover events.
5. The SUT resets in `create()` (Playwright: `reset`), waits in `settle()`,
   and stubs the network per event case with `mocks` or `outcomes`. Every
   path must start from the same app state. Decide what the reset covers
   (browser storage, server data, inboxes or other side channels the test
   reads) and how: fresh data with unique values per path, or a restored
   snapshot.
6. Model an input by its kind in `cases` (`{ username: 'empty' }`,
   `{ username: 'tooLong' }`) and let the SUT supply concrete values, such as
   the path's own user data.
7. Bound growing context with `stopWhen` or `serializeState`. Do not raise
   `limit` to fix a `limit` error. Count paths before attaching a browser:
   `testPaths` without `sut` returns `results` only.
8. Gate with `assertTestCoverage(coverage, { transitions: 1, stateNodes: 1 })`
   and set `failures: true`.
9. Put Playwright model tests under the existing `testDir` so they use the
   same `webServer` and projects.

## Replace end-to-end tests

Generated paths may skip a legacy test's sequence, and the projection may
miss what it asserted. Track each legacy test in a ledger. Format and
templates: [references/parity-ledger.md](references/parity-ledger.md).

1. Inventory with each runner the project uses, not by reading files. Write
   one file per runner:

   ```sh
   npx playwright test --list --reporter=json > e2e-inventory.playwright.json
   npx vitest list e2e --json=e2e-inventory.vitest.json
   ```

2. `node <skill-dir>/scripts/parity-check.mjs --inventory e2e-inventory.playwright.json --inventory e2e-inventory.vitest.json --init > e2e-parity.json`.
   Pass the same `--inventory` flags in step 6.
3. For each test, read the body, hooks, fixtures, and page objects. Record
   its user actions as `events` (setup goes in `input`, reset, or `mocks`),
   each assertion with `afterStep` and its `oracle`, and a `status`:
   - `mapped`: covered by the model test.
   - `residual`: the model cannot express it; the legacy test stays (`keptIn`).
   - `dropped`: only with the user's approval (`approvedBy`).

   Extend the model or projection until every assertion has an oracle. Never
   weaken an assertion. A test with no `expect` asserts that its actions
   succeed: quote the action as `legacy` and use the oracle that fails when
   the action has no effect.
4. Replay each mapped entry with `testPaths(machine, { fromEvents })`. On
   `Path diverged`, fix the model or adapter, not the ledger.
5. Add generated coverage (`pathGenerator: 'edges'`) with `assertTestCoverage`.
6. `node <skill-dir>/scripts/parity-check.mjs --inventory <each inventory> --ledger e2e-parity.json`
   must exit 0. A residual test missing from the inventory fails the check.
7. Negative controls: for each assertion, change what the application shows
   (edit the app, a mock, or fixture data) so the value first differs at the
   asserted step, and confirm the replay fails there. The replay stops at the
   first divergence, so a change that breaks an earlier step proves nothing.
   Changing `projectModel` alone does not prove `read()` observes the value.
   If no application-side change is possible, mark the test residual. Revert
   every control.
8. If the project can collect code coverage (Istanbul, or V8 through
   `page.coverage`), run both suites with it. Code only the legacy suite
   executes is a gap.
9. Run both suites in CI under the legacy suite's browser projects. After a
   green run, delete mapped tests, keep residual ones, and commit the ledger.

Usually residual: screenshots, accessibility audits, exact request payloads,
analytics, performance, copy not in the projection, multiple tabs or users.

## Visualize the model

- `visualize_machine` with `{ machine: "<model source>", format: "xstate" }`.
  In a terminal, add `presentation: "unicode"` and show the diagram in a code
  block.
- A failure: `open_stately_editor` with the trace's events as
  `session.simulation`.
- Coverage while tests run: see [Watch coverage](#watch-coverage).

Copy links exactly. Without a Stately connection, say how to sign in (Claude
Code: `/mcp`, authenticate `stately`; Codex: `codex mcp login stately`).

## Watch coverage

`scripts/coverage-viewer.mjs` shows the model in a Stately embed and colors
state nodes and transitions green when a run covers them and red when a run
reports them uncovered. Stately draws each branch of a function transition as
its own edge, and coverage ids do not say which branch ran, so the viewer
matches each reported step to the branch whose target it reached.

```sh
node <skill-dir>/scripts/coverage-viewer.mjs --machine <model file>
```

The viewer needs `@statelyai/sdk`: install it with `npm i -D @statelyai/sdk`,
or pass `--sdk <dist dir>`. It listens on `127.0.0.1` only. Open
`http://127.0.0.1:5173`. The hosted editor needs sign-in or
`STATELY_API_KEY`; `--viz <url>` selects another editor.

Report each run from the tests, then run them with
`MBT_VIEWER_URL=http://127.0.0.1:5173`:

```ts
import { test } from '@playwright/test';
import { testCoverageToJSON } from '@xstate/test/paths';

type Result = {
  coverage: Parameters<typeof testCoverageToJSON>[0];
  results: readonly {
    path: { steps: readonly { event: { type: string }; state: { value: unknown } }[] };
  }[];
};

export async function reportCoverage({ coverage, results }: Result) {
  const url = process.env.MBT_VIEWER_URL;
  if (!url) return;
  await fetch(`${url}/coverage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      coverage: testCoverageToJSON(coverage),
      paths: results.map(({ path }) =>
        path.steps.map((step) => ({ event: step.event.type, value: step.state.value }))
      ),
      label: test.info().title
    })
  }).catch(() => {});
}
```

Call `reportCoverage(result)` with the result of each `testPaths`.

## Migrate from 0.x or 1.0 beta

Follow the installed README's migration section. Keep the old tests until the
new ones pass with equal or higher state node coverage.

## Report

Model file and Stately link, test command and result, coverage summary. For a
replacement, add the parity check output, the negative controls that ran, and
the residual tests.
