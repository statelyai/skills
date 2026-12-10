---
name: inspect-app
description: Add Stately live inspection to an existing app that does not use XState, so the Stately inspector draws its actors, their states and the events between them as charts inferred from what really runs. Use for "inspect my app in Stately", "show my app's state machines live", "instrument this repo for Stately", "watch how my server and browsers talk", or seeing a running app's behavior without rewriting it. Not for apps that already run XState actors (pass `inspector.inspect` to `createActor` instead).
---

# Inspect any app

The goal: a person runs their existing app, opens one Stately link, and sees
each meaningful thing in it (the server, each connected user, each order or
card or job) as an actor with a state chart that grows from the states it
really passed through, with arrows for the events between them. No XState, no
rewrite. The `@statelyai/sdk` manual actor API does the drawing; your job is
the judgment of what to report and the smallest hooks that report it.

Work in four steps: [survey](#1-survey-where-state-lives),
[choose actors and states](#2-choose-actors-and-states),
[instrument](#3-instrument), and [run and verify](#4-run-and-verify).
[references/patterns.md](references/patterns.md) has hook code for common
stacks, and [references/examples.md](references/examples.md) has four real
open-source apps instrumented this way.

## Rules

- **Sprinkle on, never rewrite.** Add one new inspection module per process
  (server, browser, worker) and the fewest one-line hooks into the app. Prefer
  one choke point (a dispatch, a broadcast, a store subscription, a route
  middleware) over editing every call site. The diff must be easy to review
  and to revert. Do not convert the app to XState here; that is the `stately`
  skill's "Make a machine explicit" workflow.
- **Off unless asked.** With no relay setting (an environment variable on a
  server, a URL parameter or build-time variable in a browser) the module does
  nothing and imports nothing heavy.
- **Never break the app.** Wrap every SDK call so an error is logged with a
  `[stately]` prefix and swallowed. Never change a request, response, store
  value, or broadcast. Call the original function first and report after.
- **Report names, not data.** States are short labels and events are type
  names. Do not send passwords, tokens, emails, message bodies, or whole
  records. Put at most a short display name in `context`.
- **Use real evidence.** Every actor, state, and event you report comes from a
  code path you read. Never invent a state the app has no code for.
- **Say what was verified.** Report only charts you saw in a running app. If
  you could not run it, say so and list what remains unverified.
- **Keep it local unless asked.** Commit, push, or open a pull request only
  when the person asks. For a project they do not own, read its contribution
  rules (`CONTRIBUTING.md`, `AGENTS.md`) first: some refuse AI-written changes.

Use `@statelyai/sdk` 0.55 or later (manual actors with `source`, charts
inferred from snapshots, HTTP ingest, and a browser-safe main entry). Install
it with the app's own package manager in the package that runs the code.

## 1. Survey where state lives

Read the app's README, package manifests, and entry points first: which
processes run (server, web client, workers, cron), how they talk (HTTP,
WebSocket, socket.io, SSE, queues), and where state is held. Then search, in
the source only (skip `node_modules`, build output, and tests):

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

## 2. Choose actors and states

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
- Report a snapshot only when the value changed. Something that happened
  without a change of state is an `event()`, not a `snapshot()`.

**An event** is the cause, named the way the code names it: the Redux action
type, the route's action (`cards/update`), the socket event name, the method
that ran. Keep payloads out, except a small, non-sensitive discriminator.
When one generic request (`batch-update`) causes different changes, add the
field that changed (`cleared=false`); otherwise every arrow has the same
label and the chart shows guards instead of the workflow.

**An arrow** needs a `source`: the actor that sent the event. Within one
process, pass the local actor id. Across processes, every producer reports
into the same room and names the sender by its session id,
`<producerId>:<actorId>` for manual actors. Send that id with the request (a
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

## 3. Instrument

Create one module per process, named after the app's conventions
(`stately.js`, `server/stately.ts`, a Sails hook). It owns the inspector, the
safe wrappers, and helpers that turn app values into states. Call sites then
read like `stately.snapshot(id, value, event)`. For servers in other
languages, post the same messages to the relay's HTTP ingest endpoint (see the
SDK docs, "HTTP producers") from a small helper in that language.

```js
// stately.js: Stately inspection. Does nothing unless STATELY_INSPECT_URL is set.
let inspector = null;
const registered = new Set();

export async function startInspection() {
  const url = process.env.STATELY_INSPECT_URL;
  if (!url) return;
  try {
    const { createInspector } = await import('@statelyai/sdk');
    // The SDK prints the inspector link once it is connected.
    inspector = createInspector({ url, producerId: 'my-app-server', name: 'My app (server)' });
    inspector.ready.catch((error) => console.warn('[stately] relay unavailable', error));
  } catch (error) {
    console.warn('[stately] inspection disabled', error);
  }
}

const safely = (fn) => {
  if (!inspector) return;
  try { fn(inspector); } catch (error) { console.warn('[stately]', error); }
};

export const stately = {
  actor: (id, value, parent, context) => {
    if (registered.has(id)) return;
    registered.add(id);
    safely((i) => i.actor(id, { snapshot: { value, context }, ...(parent && { parent }) }));
  },
  snapshot: (id, value, event, source, context) =>
    safely((i) => i.snapshot(id, { value, context }, typeof event === 'string' ? { type: event } : event, source ? { source } : undefined)),
  event: (id, event, source) =>
    safely((i) => i.event(id, typeof event === 'string' ? { type: event } : event, source ? { source } : undefined)),
  stop: (id) => { registered.delete(id); safely((i) => i.stop(id)); },
};
```

The SDK calls that matter:

- `inspector.actor(id, { snapshot: { value }, parent })` registers an actor
  in its first state. Register existing entities at startup, in their current
  state, so their first change is charted.
- `inspector.snapshot(id, { value }, { type }, { source })` reports a new
  state and the event that caused it. It registers the actor if needed.
- `inspector.event(id, { type }, { source })` reports an event that did not
  change state (a request, a push, a message).
- `inspector.stop(id)` ends an actor (deleted, disconnected, finished).
- Do not pass `machine`: without one, the inspector infers the chart from the
  snapshots. Pass `machine` only when the app has a real definition.

Hook at choke points and remember the previous value so you report changes
only:

- **Server request handling**: one middleware or a wrapped broadcast that
  reports `event('server', action, { source: requestSender })`. Allowlist the
  verbs that change something (`add`, `edit`, `delete`, `pause`, ...); reads,
  polling, and telemetry otherwise bury them.
- **Realtime**: wrap the server's emit or broadcast once, and in the browser
  use `socket.onAny` for pushes received.
- **Workers**: when the backend runs in a web worker, wrap the port the app
  gets from its own factory (`postMessage` out, `message` in) and chart the
  worker as a `backend` actor.
- **Entity status**: hook the single place the status is written or emitted;
  keep a `Map` of id to last value and call `snapshot` when it differs.
- **Client stores**: Redux middleware, Zustand `subscribe`, Pinia
  `$onAction` or `$subscribe`, Vue `watch`, a React context provider's
  reducer. Select the state label, diff it, report on change with the action
  as the event.
- **Client routes**: the router's after-each or location listener, as one
  `app` actor whose state is the route name.

See [references/patterns.md](references/patterns.md) for code for each.

Browser modules read their relay from a build variable with the bundler's
prefix (`VITE_`, `NEXT_PUBLIC_`, or the app's own `envPrefix`) and do nothing
when it is unset; `createInspector` with no `url` connects to the hosted relay, so check
before calling it. Do not read the relay from the page URL: a link could send
a visitor's inspection stream to someone else's relay. Use one producer per
tab, `web-<user or random>`. A browser loads the SDK asynchronously, so queue
calls made before the inspector exists instead of dropping them, or the
first state is lost. Serverless functions and short scripts use
`createInspector({ http: true })` behind the same check and
`await inspector.flush()` before returning.

Keep the app's lint and format rules, module system (CommonJS servers load
the SDK with `await import('@statelyai/sdk')`), and test suite green.

## 4. Run and verify

1. **Relay.** Single process: set the relay variable to
   `wss://sky.stately.ai`, Stately's hosted relay; the SDK prints a one-time
   inspector link. Several processes in one view: run a local relay with its
   WebSocket dependency, `npx -p @statelyai/sdk -p ws stately-sdk relay --port 4242`,
   generate one random room id (`node -e "console.log(crypto.randomUUID())"`),
   and give every producer the same URL, `ws://localhost:4242/?r=<room id>`,
   with `inspectorBaseUrl` set to a Stately editor's `/inspect` page. Without
   the shared `r`, each process creates its own room. Or reuse one hosted
   session by passing its `roomId` and `producerToken` to the other
   producers.
2. **Run the app** the way its README says, with the relay variable set.
   Check the server log for `[stately]` warnings.
3. **Exercise it.** Drive the flows that change each chosen state: by hand,
   with the app's e2e tests, or a short Playwright script. Use two users or
   tabs when the app is collaborative.
4. **Open the inspector link** and check, for every actor kind in the plan:
   the actor appears under its parent; its chart has the states you saw in
   the app and arrows labeled with the real events; cross-process arrows
   connect the right actors; opening a second viewer later shows the same
   charts (a late viewer's event list starts with each actor's current state,
   so compare charts, not lists). Read the event list for noise and tighten
   the hooks. Take a screenshot of each chart.
5. **Report** to the person: the plan table, the files changed (with line
   counts), how to turn inspection on, the screenshots, and anything you
   chose to leave out or could not verify.

If an actor is missing or its chart is wrong, fix the hook, not the chart:
usually a snapshot sent before the actor was registered with its real initial
state, a value that is not finite, or a missing `source`.

## Pitfalls

- An actor registered after its first change shows the second state as
  initial. Register entities at startup or at creation.
- Deletion often runs the app's stop or cleanup path first. End the actor on
  the delete request so the cleanup is not charted as a state.
- Reporting on every render or store update floods the room. Diff first.
- High-frequency events (heartbeats, ticks, typing) belong in `snapshot` only
  when the state changes; otherwise skip them or report a sample.
- Ids must be stable and unique within the producer. Use names people
  recognize, with the id appended when names can collide.
- Two producers with the same `producerId` replace each other. Give each
  process and tab its own.
- Inspector links are bearer links while valid. The SDK prints them to the
  console; do not commit them or paste them anywhere public.
- Native modules and the app's Node version: install and run the app with the
  Node version its `engines` field asks for, or native dependencies (SQLite
  drivers) fail to load.
