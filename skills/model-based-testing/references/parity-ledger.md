# Parity ledger

`e2e-parity.json`, checked against the test inventory by
`scripts/parity-check.mjs`.

```json
{
  "version": 2,
  "tests": [
    {
      "id": "e2e/login.spec.ts > shows an error for a wrong password, then recovers",
      "projects": ["chromium", "firefox", "webkit"],
      "status": "mapped",
      "events": [
        { "type": "FILL_EMAIL", "value": "ada@example.com" },
        { "type": "FILL_PASSWORD", "value": "nope" },
        { "type": "SUBMIT" },
        { "type": "FILL_PASSWORD", "value": "hunter2" },
        { "type": "SUBMIT" }
      ],
      "assertions": [
        { "legacy": "expect(page.getByRole('alert')).toHaveText('Wrong password')", "afterStep": 3, "oracle": "projectModel.error" },
        { "legacy": "expect(page).toHaveURL('/welcome')", "afterStep": 5, "oracle": "projectModel.screen" }
      ]
    },
    {
      "id": "e2e/login.spec.ts > login form matches visual snapshot",
      "projects": ["chromium", "firefox", "webkit"],
      "status": "residual",
      "reason": "Screenshot comparison.",
      "keptIn": "e2e/login.spec.ts"
    },
    {
      "id": "e2e/login.spec.ts > logs in (old flow)",
      "projects": ["chromium", "firefox", "webkit"],
      "status": "dropped",
      "reason": "Duplicates 'logs in with valid credentials'.",
      "approvedBy": "Ada Lovelace"
    }
  ]
}
```

| Field | Required for | Value |
| --- | --- | --- |
| `id` | all | `<file> > <describe titles> > <test title>`, as the inventory prints it (Playwright paths are relative to `testDir`) |
| `projects` | all | Original runner project names. Use `null` for an unnamed project. |
| `status` | all | `mapped`, `residual`, or `dropped` (`--init` writes `todo`, which fails) |
| `events` | `mapped` | Model events in legacy order, with the payloads or case kinds the test used. `[]` checks only the initial state |
| `assertions[].legacy` | `mapped` | The legacy assertion, quoted |
| `assertions[].afterStep` | `mapped` | Events sent before the assertion; `0` is the initial state |
| `assertions[].oracle` | `mapped` | `projectModel.<key>`, `states.<state>` (also server-side checks), `invariant:<name>`, `check:<name>`, or `setup:<name>` (a precondition `reset` or an event creates) |
| `reason` | `residual`, `dropped` | Why the model does not cover it |
| `keptIn` | `residual` | Where the legacy test still runs |
| `approvedBy` | `dropped` | The person who approved dropping it |

For generated data (faker, random ids), record the value the test used and
make the model accept any generated value.

## Vitest

```ts
import { test } from 'vitest';
import type { EventFrom } from 'xstate';
import { testPaths } from '@xstate/test/paths';
import { loginMachine } from './login.machine';
import { sut } from './login.sut';
import ledger from './e2e-parity.json';

type Event = EventFrom<typeof loginMachine>;

for (const entry of ledger.tests.filter((t) => t.status === 'mapped')) {
  test(`parity: ${entry.id}`, async () => {
    await testPaths(loginMachine, {
      fromEvents: entry.events as Event[],
      strictReplay: true,
      sut
    });
  });
}
```

## Playwright

```ts
import { test } from '@playwright/test';
import type { EventFrom } from 'xstate';
import { testPaths } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';
import { loginMachine } from './login.machine';
import { loginPage } from './login.page';
import ledger from './e2e-parity.json' with { type: 'json' };

type Event = EventFrom<typeof loginMachine>;

for (const entry of ledger.tests.filter((t) => t.status === 'mapped')) {
  test(`parity: ${entry.id}`, async ({ page }, testInfo) => {
    await testPaths(loginMachine, {
      fromEvents: entry.events as Event[],
      strictReplay: true,
      sut: createPlaywrightSut(page, { ...loginPage, testInfo })
    });
    await testInfo.attach('mbt-parity', {
      body: JSON.stringify({
        id: entry.id, kind: 'replay', outcome: 'passed', events: entry.events
      }),
      contentType: 'application/json'
    });
  });
}
```

`loginPage` holds `reset`, `events`, `read`, `projectModel`, and `mocks`.
Share it with the generated test so both observe the page the same way.


## Execution evidence

Keep the original runner listings and pass them as `--inventory`. Collect
fresh execution evidence in the same browser or runner projects. Pass
Playwright's JSON run report to `--evidence`, with an `mbt-parity` attachment
on each passing replay and control. The checker reads the project from the
test result. For other runners, have the test harness emit the same records
as a JSON array, with a `project` field on every record.

For each assertion, record the zero-based assertion index only after the
control proves the named oracle detected a change at the specified event
position. A divergence involving a different field or an earlier step
fails the control test. For an event-only projection replay, use the failure
trace to count delivered user events. An initial observation has position
zero. The fixture's `failedAt` counts stable observations from one.

```json
{
  "id": "e2e/login.spec.ts > shows an error for a wrong password, then recovers",
  "kind": "control",
  "outcome": "diverged",
  "assertion": 0,
  "afterStep": 3,
  "oracle": "projectModel.error"
}
```

If any case is residual, list the remaining tests with the runner and pass
that listing as `--current-inventory`. Run the check before removing mapped
cases and again against the post-removal listing for residual cases.
Reinitialize version 1 ledgers from the preserved original reports and copy
each existing mapping into its version 2 entry.
