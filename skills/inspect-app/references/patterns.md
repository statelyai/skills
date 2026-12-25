# Hook patterns

Each pattern assumes the process's inspection module from SKILL.md, which
exports `stately = connect({ ... })` from `@statelyai/sdk/connect`:
`stately.actor(id, state, { parent })`, `stately.state(id, state, event, { source })`,
`stately.event(id, event, { source })`, `stately.stop(id)` and `stately.ref(id)`.
All are safe no-ops when inspection is off, and `state` reports a transition
only when the state changed, so call sites need no diffing. Adapt names,
module syntax, and lint rules to the app. Report after the app's own work.

## Server: one event per user request

Express, Koa, Fastify, Hono: a middleware after authentication.

```js
app.use((req, res, next) => {
  res.on('finish', () => {
    if (!req.user) return;
    const name = req.user.username;
    const user = `user:${name}`;
    stately.actor(user, 'online', { parent: 'server' });
    // The header only says a browser actor is reporting. Derive its id from
    // the signed-in user and ignore the value, so a caller cannot attribute
    // a request to someone else.
    const source = req.get('stately-source') ? `web-${name}:browser:${name}` : user;
    stately.event('server', `${req.method} ${req.route?.path ?? req.path}`, { source });
  });
  next();
});
```

Prefer the app's own action names when the router has them (Sails
`config/routes.js` maps `PATCH /api/cards/:id` to `cards/update`; Rails-style
controllers, tRPC procedure names, GraphQL operation names, Next.js server
action names).

## Server: socket.io requests and pushes

```js
io.on('connection', (socket) => {
  socket.onAny((type, ...args) => {
    const user = socket.data.user?.username;
    if (!user || !ACTIONS.test(type)) return; // allowlist the verbs that change things
    stately.actor(`user:${user}`, 'online', { parent: 'server' });
    stately.event('server', type, { source: `user:${user}` });
  });
});
```

Wrap the broadcast once to draw server-to-user arrows, calling the original
first:

```js
const { broadcast } = sails.sockets; // or io.to(room).emit, ws.send, a pub/sub publish
sails.sockets.broadcast = function (room, type, data, omit) {
  const result = broadcast.apply(this, arguments);
  for (const user of usersInRoom(room, omit)) stately.event(`user:${user}`, type, { source: 'server' });
  return result;
};
```

An allowlist of verbs (`add|edit|delete|pause|resume|set|save|...`) keeps
polling and telemetry (`getMonitorBeats`, `dashboardRendered`) out. Run once,
read the event list, and tighten it.

## Entity status

Find the single place the status is written or emitted (a model's save, a
`setStatus`, the emit after each check) and report it there. `state` reports
a transition only when the status changed; an unchanged status is logged as
an event:

```js
export function reportStatus(entity, status, cause, source) {
  stately.state(`order:${entity.number}`, status, cause, { source, parent: 'server' });
}
```

At startup, register existing entities in their current state (cap the
count). When an entity is deleted, `stop` it before any stop or cleanup hook
reports a different state for it.

## Redux and Redux Toolkit

```js
export const statelyMiddleware = (store) => (next) => (action) => {
  const result = next(action);
  stately.state('checkout', selectLabel(store.getState()), action.type);
  return result;
};
```

`selectLabel` maps the slice to a finite label (`status`, a step name, or an
object of independent flags). With redux-saga or thunks, the action type is
still the event. Add the middleware with
`getDefaultMiddleware().concat(statelyMiddleware)` in `configureStore`.

## Web workers and in-browser backends

Local-first apps (Actual, apps on SQLite in WASM, PGlite) run their real
backend in a `Worker`, `SharedWorker`, or `MessagePort`, and the UI talks to
it with `postMessage`. Treat the worker as a `backend` actor and wrap the one
place the app obtains the port, not the global prototypes:

```js
// The app's own factory, e.g. window.Actual.getServerSocket in Actual.
const getSocket = app.getServerSocket;
app.getServerSocket = async () => {
  const socket = await getSocket();
  const post = socket.postMessage.bind(socket);
  socket.postMessage = (message) => {
    post(message);
    if (CHANGES.test(message?.name)) stately.event('backend', message.name, { source: 'app' });
  };
  socket.addEventListener('message', ({ data }) => {
    if (data?.type === 'push' && !NOISY.has(data.name)) stately.event('app', data.name, { source: 'backend' });
  });
  return socket;
};
```

Build the `CHANGES` allowlist from the worker's handler registrations (for
example `app.method('transaction-update', ...)`), not from guesses: a minute
of normal use sent 250 `get-cell` and 140 `query` reads in Actual. Entity
states can come from the same request's arguments (a batch update's
`added`, `updated`, and `deleted`).

## Zustand

```js
useCartStore.subscribe((state) => {
  stately.state('cart', state.items.length ? 'filled' : 'empty', state.lastAction ?? 'set');
});
```

Zustand has no action names; wrap the store's actions or name the event after
the method that ran when it matters.

## Pinia and Vuex

```js
store.$onAction(({ name, after }) => {
  after(() => stately.state(store.$id, label(store), name));
});
```

Vuex: `store.subscribe((mutation, state) => ...)` with the mutation type as
the event.

## React local state and context

Hook the reducer that already exists rather than every `setState`:

```js
function reducer(state, action) { /* unchanged */ }
const inspected = (state, action) => {
  const next = reducer(state, action);
  stately.state('upload', next.status, action.type);
  return next;
};
const [state, dispatch] = useReducer(inspected, initial);
```

Do not report from render bodies or effects that run on every render.

## Client routes

```js
router.afterEach((to, from) => stately.state('app', to.name ?? to.path, { type: 'NAVIGATE', from: from.name }));
// React Router: useEffect on useLocation(); Next.js: router events or a usePathname effect.
```

Register `app` once at startup in the initial route.

## Browser producers and cross-process arrows

```js
// src/stately.js in the web app. Read the URL from build config only, never
// from the page URL: a link could send a visitor's stream to someone else.
import { connect } from '@statelyai/sdk/connect';

const user = currentUser?.name ?? crypto.randomUUID().slice(0, 6);
export const stately = connect({
  // Dev builds only (the URL carries a producer token). NEXT_PUBLIC_…,
  // REACT_APP_… per bundler, with process.env.NODE_ENV !== 'production'.
  url: import.meta.env.DEV ? import.meta.env.VITE_STATELY_INSPECT_URL : undefined,
  name: `App (${user})`,
  producerId: `web-${user}`, // one producer per tab
});
stately.actor(`browser:${user}`, 'connected');
const sender = stately.ref(`browser:${user}`); // web-<user>:browser:<user>

// Send it with requests so the server can name the sender
fetch(url, { headers: { 'stately-source': sender } });
socket.request({ ...options, headers: { ...options.headers, 'stately-source': sender } });

// Pushes from the server (its producer id is set in the server's module)
socket.onAny((type) => stately.event(`browser:${user}`, type, { source: 'my-app-server:server' }));
```

For a signed-in user, the server builds `source` from the authenticated
identity and uses the header only as a signal (see the middleware above).
Allow the header in CORS if the API is on another origin. Every producer joins
the same session because `statelyai inspect` wrote the same URL for all of
them; give the server a fixed `producerId` so browsers can name it.

## Jobs, queues, timers

A job is an actor (`job:<queue>:<id>`) whose state follows the queue's own
lifecycle (`waiting`, `active`, `completed`, `failed`, `delayed`). Hook the
queue's events (`worker.on('completed')`, BullMQ `QueueEvents`) once, and
`stop` the actor when the job is removed. A worker process is its own
producer.

## Serverless and short scripts

```js
import { connect } from '@statelyai/sdk/connect';
const stately = connect({ name: 'Checkout function', http: true }); // STATELY_INSPECT_URL
// ... stately.state(...), stately.event(...) ...
await stately.flush(); // before returning
```

Every invocation reports into the same session, because the URL carries it.

## Other languages

Post JSON to the relay's HTTP ingest endpoint. The `STATELY_INSPECT_URL` that
`statelyai inspect` wrote has everything: change `ws` to `http`, add `/ingest`
to the path, keep `r`, and send `producerToken` (hosted sessions only) as a
bearer token. A batch holds up to 500 messages:

```json
{
  "producerId": "shop-server",
  "messages": [
    { "type": "@statelyai.system.init", "protocolVersion": 2, "actors": [] },
    {
      "type": "@statelyai.system.actorRegistered",
      "sessionId": "shop-server:order-42", "actorId": "order-42",
      "parentSessionId": null, "machine": null,
      "snapshot": { "status": "active", "value": "pending" }
    },
    {
      "type": "@statelyai.system.actorSnapshot",
      "sessionId": "shop-server:order-42",
      "snapshot": { "status": "active", "value": "paid" },
      "event": { "type": "pay" }
    },
    { "type": "@statelyai.system.actorStopped", "sessionId": "shop-server:order-42" }
  ]
}
```

- Send `init` once, when the process starts. A second one replaces every actor.
- Register an actor before its first snapshot. A `sessionId` is
  `<producerId>:<actorId>`, and `producerId` must differ between processes.
- Send a snapshot only when `value` changed. For something that changed
  nothing, send `{ "type": "@statelyai.system.actorEvent", "sessionId", "event" }`.
- Post in order from one background thread or worker, with a short timeout, and
  swallow errors, so inspection never slows or breaks a request.

In Python with Django, one queue, one daemon thread and the `post_save` and
`post_delete` signals chart a model's whole lifecycle:

```python
def send():
    messages.put({"type": "@statelyai.system.init", "protocolVersion": 2, "actors": []})
    while True:
        body = json.dumps({"producerId": PRODUCER, "messages": [messages.get()]}).encode()
        headers = {"Content-Type": "application/json", "Authorization": f"Bearer {TOKEN}"}
        try:
            urlopen(Request(INGEST_URL, body, headers), timeout=2).read()
        except OSError:
            pass  # inspection must never break the app

threading.Thread(target=send, daemon=True).start()
```

A service that already exports OpenTelemetry traces needs no code at all: point
its OTLP/HTTP JSON exporter at `https://<relay>/v1/traces?r=<room>` with the
same bearer token. The relay reads JSON only, not protobuf.
