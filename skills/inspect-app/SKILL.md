---
name: inspect-app
description: Connect any running app to Stately live inspection, so the inspector draws its actors, their states and the events between them while it runs. Covers XState apps (two lines), apps that already export OpenTelemetry traces (no code), and apps with no state machines at all (charts inferred from small hooks). Use for "connect my app to Stately", "inspect my app in Stately", "show my app's state machines live", "instrument this repo for Stately", "watch how my server and browsers talk", or seeing a running app's behavior without rewriting it.
---

# Connect any app for live inspection

The goal: a person runs their existing app, opens one Stately link, and sees
each meaningful thing in it (the server, each connected user, each order or
card or job, each XState actor) as an actor with a state chart, with arrows
for the events between them. No rewrite. One command creates a shared
session for every process, `@statelyai/sdk/connect` does the safe reporting,
and your job is the judgment of what to report and the smallest hooks that
report it.

Work in five steps: [connect](#1-connect),
[pick the path](#2-pick-the-path), [choose actors and states](#3-choose-actors-and-states)
(manual path only), [instrument](#4-instrument), and
[run and verify](#5-run-and-verify).
[references/patterns.md](references/patterns.md) has hook code for common
stacks, and [references/examples.md](references/examples.md) has four real
open-source apps instrumented this way.

## Rules

- **Sprinkle on, never rewrite.** Add one small inspection module per process
  (server, browser, worker) and the fewest one-line hooks into the app. Prefer
  one choke point (a dispatch, a broadcast, a store subscription, a route
  middleware) over editing every call site. The diff must be easy to review
  and to revert. Do not convert the app to XState here; that is the `stately`
  skill's "Make a machine explicit" workflow.
- **Off unless asked.** `connect()` does nothing and loads nothing without an
  inspection URL. Never hard-code the URL; it comes from the env file
  `statelyai inspect` writes.
- **Never break the app.** `connect()` already swallows and logs SDK errors
  with a `[stately]` prefix. Never change a request, response, store value, or
  broadcast. Call the original function first and report after.
- **Report names, not data.** States are short labels and events are type
  names. Do not send passwords, tokens, emails, message bodies, or whole
  records. Put at most a short display name in `context`. XState context stays
  off unless the person asks (`includeContext`).
- **Use real evidence.** Every actor, state, and event you report comes from a
  code path you read. Never invent a state the app has no code for.
- **Say what was verified.** Report only charts the session really received
  (`statelyai inspect status`). If you could not run the app, say so and list
  what remains unverified.
- **Keep it local unless asked.** Commit, push, or open a pull request only
  when the person asks. For a project they do not own, read its contribution
  rules (`CONTRIBUTING.md`, `AGENTS.md`) first: some refuse AI-written changes.
- **The inspection URL is a development secret.** It carries the session's
  producer token. It lives in a git-ignored env file; never commit it, print
  it in a PR, or ship it in a production build.

Use `@statelyai/sdk` 0.59 or later and the `statelyai` CLI. Install the SDK
with the app's own package manager in each package that runs instrumented
code.

## 1. Connect

From the app's root, run:

```sh
npx statelyai inspect --no-open
```

It creates one live session (owned by the person's Stately account when the
CLI is signed in, otherwise an anonymous 24-hour session), writes
`STATELY_INSPECT_URL` plus the browser-exposed copy each detected framework
needs (`VITE_`, `NEXT_PUBLIC_`, `REACT_APP_`, `EXPO_PUBLIC_`, `PUBLIC_`,
`NUXT_PUBLIC_`) into `.env.development.local` for browser frameworks (their
production builds also read `.env.local` and would bundle the token) or
`.env.local` otherwise, git-ignores it, and prints a one-time viewer link. It
refuses a file git already tracks. Angular, plain Node, Python and Go do not
load the file by themselves: read the variable from it when the app starts, or
in an Angular development build pass the URL to `connect()` yourself (from
`localStorage`, for example). In a monorepo, pass `--env-path
apps/web/.env.development.local --env-path apps/api/.env` (repeatable) so every
process gets the same URL. Running it again reuses the session; a renewed
session writes to the same files. If the app loads env from somewhere else (a
`.env` only, a process manager, Docker Compose), add the same variable there
or tell the person where to put it. For a local relay, pass `--relay
ws://localhost:4242` after installing `ws` beside `@statelyai/sdk` and starting
one with `npx stately-sdk relay --port 4242`.

## 2. Pick the path

Read the app's README, package manifests, and entry points first: which
processes run (server, web client, workers, cron), how they talk (HTTP,
WebSocket, socket.io, SSE, queues), and where state is held. Then pick, per
process:

| The process… | Path |
| --- | --- |
| runs XState actors (`createActor`, `useMachine`, `useActor`, `interpret`) | **XState**: pass `inspect: stately.inspect`. The charts are the real machines. |
| already exports OpenTelemetry traces (`@opentelemetry/sdk-node`, `@vercel/otel`, the AI SDK's telemetry, LangSmith/LangGraph) | **OpenTelemetry**: point the OTLP/HTTP JSON exporter at the relay. No code. |
| neither | **Manual**: choose actors and states (step 3), hook choke points with `stately.state` / `stately.event`. |

A process can use more than one path (an XState checkout plus a manual
`server` actor). All paths report into the same session.

**XState.** In the module that creates the actor system:

```js
import { connect } from '@statelyai/sdk/connect';
export const stately = connect({
  name: 'Shop (web)',
  // Dev builds only: the URL carries the session's producer token.
  url: import.meta.env.DEV ? import.meta.env.VITE_STATELY_INSPECT_URL : undefined,
});

const actor = createActor(checkoutMachine, { inspect: stately.inspect });
// React: useMachine(machine, { inspect: stately.inspect }); @xstate/store and
// other hosts that take an `inspect` option work the same way.
```

Node processes omit `url`; `connect()` reads `STATELY_INSPECT_URL`. Machines,
invoked and spawned children, and events between them show up as they run.
Then go to [step 5](#5-run-and-verify).

**OpenTelemetry.** Set the exporter's endpoint and header from the
inspection URL's `r` and `producerToken` parameters, in the same env file
(dev only):

```sh
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://sky.stately.ai/v1/traces?r=<r>
OTEL_EXPORTER_OTLP_TRACES_HEADERS=authorization=Bearer%20<producerToken>
OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/json
```

AI agent spans become `agent:<name>` actors (`thinking`, `tool: <name>`,
LangGraph nodes), server and consumer spans become `service:<name>` actors.
Then go to [step 5](#5-run-and-verify).

**Manual.** Search the source only (skip `node_modules`, build output, and
tests):

| Look for | Typical signs |
| --- | --- |
| Status fields | `status`, `state`, `phase`, `stage`, `mode`, enums, DB columns with a fixed set of values, constants like `UP = 1` |
| Stores | Redux reducers or slices, `createStore`, Zustand `create`, Pinia `defineStore`, Vuex modules, MobX, signals, `useReducer` |
| Realtime | `io.on`/`socket.on`/`emit`, `broadcast`, `ws.on('message')`, `EventSource`, pub/sub topics |
| Routes and actions | route tables, controllers, RPC handlers, server actions, router configs (client routes are states too) |
| Lifecycles | create/update/delete handlers, connect/disconnect, start/stop, retry loops, timers, `setInterval`, job queues |
| Booleans that travel together | `isLoading` + `error` + `data`, `isOpen`, `isEditing`: these are one state, not three |

Write down, with file and line: each candidate thing, where its value
changes, what causes each change, and which process owns it. Stop surveying
when you can name the actors below; you do not need every store.

## 3. Choose actors and states

This is the hard part and the reason this skill exists. Choose before you
edit.

**An actor** is something with identity and a lifecycle that reacts to
events. Good kinds, roughly in order of value:

1. **Domain entities with a status**: an order, a card, a monitor, a job, a
   todo. One actor per instance, id `<kind>:<human name or id>`.
2. **Participants**: each signed-in user, browser tab, device, or socket
   connection, id `user:<name>` or `browser:<name>`.
3. **Processes**: the server, a worker, a scheduler. Usually one actor each,
   and the natural `source` or target of most events.
4. **App-level UI state**: the current route, a filter, a wizard step, a
   modal, as one actor for the client.

Skip things that only hold data (caches, lists, form text), and anything with
no events that change it.

**A state** is a small, finite label a person would draw as a box:

- Use the app's own vocabulary: the enum name, the list a card sits in, the
  route name, the connection status. Map numeric codes to names (`1` to
  `up`).
- Keep it finite. Never use counters, timestamps, text, ids, or whole objects
  as the value. Bucket unbounded values when they matter (`0` items to
  `empty`, more to `filled`).
- Use an object value for independent dimensions; each key becomes a
  parallel region: `{ status: 'active', mode: 'editing' }`.
- Aim for 2 to 12 states per actor kind. The relay keeps 256 distinct
  transitions per actor.
- A transition is drawn only when the value changed; something that happened
  without a change of state is an event. `stately.state()` decides this for
  you, so report the current state at each choke point.

**An event** is the cause, named the way the code names it: the Redux action
type, the route's action (`cards/update`), the socket event name, the method
that ran. Keep payloads out, except a small, non-sensitive discriminator.
When one generic request (`batch-update`) causes different changes, add the
field that changed (`cleared=false`); otherwise every arrow has the same
label and the chart shows guards instead of the workflow.

**An arrow** needs a `source`: the actor that sent the event. Within one
process, pass the local actor id. Across processes, every producer reports
into the same room and names the sender by its session id,
`stately.ref(actorId)` (`<producerId>:<actorId>`). Send that id with the request (a
`stately-source` header, a socket handshake field, a job property) so the
receiver can pass it as `source`. When the request is authenticated, build the
id from the signed-in user instead of trusting the sent value.

Keep it small: 3 to 6 actor kinds and at most a few hundred live instances
(register the first N entities, or only those touched while inspecting).

Before editing, show the person a short plan and proceed with it unless they
object, because every change is easy to revert:

| Actor | Id | States | Events | Hooked at |
| --- | --- | --- | --- | --- |
| server | `server` | `running` | route actions from users | `server/app.js:42` route middleware |
| monitor | `monitor:<name>` | `pending`, `up`, `down`, `maintenance`, `paused` | `heartbeat`, `pause`, `resume` | `server/model/monitor.js:900` after each beat |

## 4. Instrument

Create one module per process, named after the app's conventions
(`stately.js`, `server/stately.ts`, a Sails hook). It only connects; call
sites then read like `stately.state(id, value, event)`.

```js
// server/stately.js: Stately live inspection. Off unless STATELY_INSPECT_URL is set.
import { connect } from '@statelyai/sdk/connect';

export const stately = connect({ name: 'My app (server)', producerId: 'my-app-server' });
stately.actor('server', 'running');
```

Browser modules pass the bundler's variable as `url`, behind the bundler's
development check (`import.meta.env.DEV`, `process.env.NODE_ENV !==
'production'`) so a production bundle never carries the producer token;
`connect()` never reads the environment or the page URL in a browser. CommonJS servers load it with
`const { connect } = await import('@statelyai/sdk/connect')`. Calls made
before the inspector loads are queued, so first states are not lost.

The calls that matter:

- `stately.actor(id, state, { parent })` registers an actor in its current
  state, once. Register existing entities at startup, in their current
  state, so their first change is charted.
- `stately.state(id, state, event, { source })` reports the actor's state at a
  choke point. It draws a transition labeled `event` only when the state
  differs from the last one reported; otherwise it logs `event` alone. It
  registers the actor on first use.
- `stately.event(id, event, { source })` reports an event that did not change
  state (a request, a push, a message).
- `stately.stop(id)` ends an actor (deleted, disconnected, finished).
- `stately.ref(id)` is the id another process passes as `source`
  (`<producerId>:<id>`); give servers a fixed `producerId` so browsers can
  name them.
- `stately.inspect` is the XState `inspect` option.
- `await stately.flush()` before a serverless function or script returns
  (`connect({ http: true })`).

Hook at choke points; `state` does the diffing. It still logs the event for an
unchanged actor, so report only the actors the action touched, never every
entity on every action:

- **Server request handling**: one middleware or a wrapped broadcast that
  reports `event('server', action, { source: requestSender })`. Allowlist the
  verbs that change something (`add`, `edit`, `delete`, `pause`, ...); reads,
  polling, and telemetry otherwise bury them.
- **Realtime**: wrap the server's emit or broadcast once, and in the browser
  use `socket.onAny` for pushes received.
- **Workers**: when the backend runs in a web worker, wrap the port the app
  gets from its own factory (`postMessage` out, `message` in) and chart the
  worker as a `backend` actor.
- **Entity status**: hook the single place the status is written or emitted
  and call `stately.state(id, status, cause)` there.
- **Client stores**: Redux middleware, Zustand `subscribe`, Pinia
  `$onAction` or `$subscribe`, Vue `watch`, a React context provider's
  reducer. Select the state label and report it with the action as the
  event.
- **Client routes**: the router's after-each or location listener, as one
  `app` actor whose state is the route name.

See [references/patterns.md](references/patterns.md) for code for each.

Use one producer per tab (`web-<user or random>`). Serverless functions and
short scripts use `connect({ http: true })` and `await stately.flush()`.

Keep the app's lint and format rules, module system, and test suite green.

## 5. Run and verify

1. **Run the app** the way its README says. Restart processes that were
   running before `statelyai inspect` wrote the env file. Check logs for
   `[stately]` warnings.
2. **Exercise it.** Drive the flows that change each chosen state: by hand,
   with the app's e2e tests, or a short Playwright script. Use two users or
   tabs when the app is collaborative. To watch while you drive it, run
   `npx statelyai inspect status --listen 60` alongside.
3. **Read what the session saw:**

   ```sh
   npx statelyai inspect status          # text: actors, states, transitions, notes
   npx statelyai inspect status --json   # the same, for scripts
   ```

   Check, for every actor kind in the plan: the actor appears under its
   parent; its states are the ones you saw in the app; transitions carry the
   real event names; `from:` lists the right senders across processes. Act on
   every note (an actor that never changed state, states that are not
   finite). Without a shell in the app's folder, use the `read_live_inspection`
   MCP tool with a viewer link from `npx statelyai inspect link`.
4. **Show it.** `npx statelyai inspect link` prints a fresh one-time viewer
   link; open it (or pass `--open`) and take a screenshot of each chart.
5. **Keep it, if useful.** `npx statelyai inspect save` writes the run as a
   `stately-session` file (`.statelyai/sessions/`), which a project's
   Sessions view imports ("Import log…") and `replay_session` verifies
   against a machine. The inspector's Save as session button does the same
   from the browser.
6. **Report** to the person: the path per process, the plan table (manual
   path), the files changed (with line counts), how to turn inspection on and
   off, the `inspect status` output, the screenshots, and anything you chose
   to leave out or could not verify. `npx statelyai inspect stop` ends the
   session and removes the env entries when they are done.

If an actor is missing or its chart is wrong, fix the hook, not the chart:
usually a state reported before the actor was registered with its real initial
state, a value that is not finite, or a missing `source`.

## Pitfalls

- An actor registered after its first change shows the second state as
  initial. Register entities at startup or at creation.
- Deletion often runs the app's stop or cleanup path first. End the actor on
  the delete request so the cleanup is not charted as a state.
- Reporting from every render floods the room with events even when
  `state()` drops unchanged states. Report from choke points, not renders.
- High-frequency events (heartbeats, ticks, typing): report them with
  `state()` so only changes chart, or skip them, or report a sample.
- Ids must be stable and unique within the producer. Use names people
  recognize, with the id appended when names can collide.
- Two producers with the same `producerId` replace each other. Give each
  process and tab its own (`connect()` adds a random suffix unless you set
  one).
- A process started before `statelyai inspect` wrote the env file is not
  connected. Restart it.
- Viewer links and the inspection URL are bearer secrets while valid. Do not
  commit them or paste them anywhere public. Viewer links work once.
- Native modules and the app's Node version: install and run the app with the
  Node version its `engines` field asks for, or native dependencies (SQLite
  drivers) fail to load.
