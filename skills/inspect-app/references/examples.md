# Worked examples

Four existing open-source apps, instrumented with this workflow without
changing their behavior. Each shows the plan table, where the hooks went, and
what the inspector drew. They were built before `@statelyai/sdk/connect` and
`statelyai inspect`: each hand-written inspection module would now be a
`connect()` call, and each local relay a single `statelyai inspect`.

## TodoMVC (vanilla JavaScript, browser only)

`tastejs/todomvc`, `examples/javascript-es6`. One new module and 24 changed
lines in `controller.js`, the app's single choke point between view and
model.

| Actor | Id | States | Events | Hooked at |
| --- | --- | --- | --- | --- |
| app | `app` | `all`, `active`, `completed` (the route filter) | `NAVIGATE`, `ADD_TODO`, `TOGGLE_ALL`, `CLEAR_COMPLETED` | `Controller` constructor, `setView`, bulk actions |
| todo | `todo-<id>` | `{ status: active or completed, mode: viewing or editing }` | `EDIT`, `SAVE`, `CANCEL`, `TOGGLE`, `REMOVE` | model callbacks in `Controller` |

Lessons: the todo's two independent booleans became two parallel regions
instead of four combined states. Bulk actions are events on `app` with `app`
as the `source` of each todo's change. Inspection turns on when the app's
config sets a relay URL.

## Planka (Sails server, React and redux-saga client, Postgres)

`plankanban/planka` 2.3, a Trello-like board where users' changes reach each
other in real time. One new Sails hook (`api/hooks/stately/index.js`, about
160 lines) and one client module imported once.

| Actor | Id | States | Events | Hooked at |
| --- | --- | --- | --- | --- |
| server | `server` | `running` | route actions (`cards/update`) from users | wrapped `sails.sockets.broadcast` |
| user | `user:<username>` | `online` | realtime pushes from the server | same broadcast wrapper |
| board | `board:<name>` | `open` | | first card seen |
| card | `card:<name>` | the name of the list it sits in | the route action that moved it | `cardUpdate` broadcasts, diffed by list |
| browser | `web-<user>:browser:<user>` | `connected`, `disconnected` | pushes received (`socket.onAny`) | client module |

Lessons: a card's state is the list it sits in, read from the board's own
list names, so the chart is the board's real workflow. Route actions come
from `config/routes.js`, not URLs. Each tab is its own producer and sends its
full session id in a `stately-source` header, so one trace shows
`browser:alice → server → browser:bob`. Existing cards are registered at
startup so their first move is charted.

## Uptime Kuma (Node and socket.io server, Vue client, SQLite)

`louislam/uptime-kuma` 3.0 beta, a self-hosted uptime monitor. One new server
file (`server/stately.ts`, about 150 lines) and 7 lines in `server/server.js`
and `server/model/monitor.js`.

| Actor | Id | States | Events | Hooked at |
| --- | --- | --- | --- | --- |
| server | `server` | `running` | dashboard actions from users (`add`, `pauseMonitor`, `deleteMonitor`) | `socket.onAny` in the connection handler |
| user | `user:<username>` | `online` | | first action |
| monitor | `monitor:<name> #<id>` | `pending`, `up`, `down`, `maintenance`, `paused` | `heartbeat`, `stop`, `start` | `Monitor.start`, `stop`, and just before `emitHeartbeat` |

The inferred chart for a monitor that went up, failed (one retry, then down),
recovered, and was paused and resumed:

- `pending` to `up` or `down` on `heartbeat` (the inspector shows the branch
  as guarded `heartbeat` transitions, because one event led to two states)
- `up` to `pending` on `heartbeat` (a failed check with retries left)
- `down` to `up` on `heartbeat`
- `up` to `paused` on `stop`, and `paused` to `up` on the next `heartbeat`

Lessons:

- Kuma's statuses are numbers (`DOWN = 0`, `UP = 1`, `PENDING = 2`,
  `MAINTENANCE = 3`); map them to names. `paused` is not a heartbeat status
  but is a real state of the monitor (the `active` column), so it is reported
  from `stop()`.
- The first run's event list was dominated by dashboard reads and telemetry
  (`getMonitorBeats`, `dashboardRendered`, `checkDomain`). An allowlist of
  verbs fixed it; a blocklist of reads did not.
- Deleting a monitor calls `stop()` first. Ending the actor on the
  `deleteMonitor` request keeps it from being charted as paused.
- The repository's ESLint JSDoc rules reject inline object types in
  documented parameters; named type aliases satisfy them.
- The repository's `AGENTS.md` forbids AI-written pull requests. The
  instrumentation stayed a local change for inspection. Never open a pull
  request upstream unless the person asks, and read the project's
  contribution rules first.

## Actual Budget (React and Redux Toolkit, backend in a web worker)

`actualbudget/actual` 26.12, a local-first budgeting app. All data lives in
SQLite inside a worker in the browser; there is no server to hook. One new
module (`packages/desktop-client/src/stately.ts`, about 240 lines), 3 lines in
`redux/store.ts`, and an import alias in `package.json`.

| Actor | Id | States | Events | Hooked at |
| --- | --- | --- | --- | --- |
| app | `app` | `{ budget: closed, loading, open; page: route segment; modal: none or the top modal's name }` | Redux action types, `navigate` | Redux middleware, `history.pushState` wrapper |
| backend | `backend` | `connecting`, `ready`, `failed` | requests that change data (`account-create`, `transactions-batch-update`, `close-budget`) from `app` | wrapped `window.Actual.getServerSocket` |
| transaction | `transaction:<id prefix>` | `uncleared`, `cleared`, `reconciled` | `cleared=true`, `cleared=false`, `reconciled=true` | arguments of `transactions-batch-update` |

What the inspector drew after opening the demo budget, visiting four pages,
adding an account and two transactions, clearing, un-clearing, and
reconciling one, deleting the other, and switching files: `app` as three
parallel regions (budget `closed`, `loading`, `open`, and back to `closed`;
the six pages visited; the three modals opened), `backend` receiving the
writes, and the reconciled transaction's chart
`uncleared ⇄ cleared → reconciled`.

Lessons:

- The backend was a worker, not a server. Wrapping the app's own port
  factory caught every request and push without touching `loot-core`.
- Three independent things (open budget, route, modal) became one actor with
  three parallel regions instead of three actors.
- The first chart showed every transaction change as one event,
  `transactions-batch-update`, drawn as guarded branches. Naming the event by
  the field that changed (`cleared=false`) made the chart read as the app's
  workflow.
- It is a finance app: states and field names only. No amounts, payees,
  notes, or account names, and ids are shortened.
- Transactions created before inspection started have an unknown earlier
  state. They are registered in the state first seen, with no arrow, rather
  than guessing what came before.
- The browser loads the SDK with a dynamic `import()`, so the app's first
  Redux actions arrive before the inspector exists. Queue calls until it is
  created, or the initial `budget: closed` is lost.
- Vite only exposes variables with the app's `envPrefix` (`REACT_APP_` here,
  not `VITE_`). Read the config before naming the variable.
