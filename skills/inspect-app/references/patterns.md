# Hook patterns

Each pattern assumes the inspection module from SKILL.md, which exports
`stately.actor`, `stately.snapshot`, `stately.event`, and `stately.stop`, all
safe no-ops when inspection is off. Adapt names, module syntax, and lint rules
to the app. Report after the app's own work, and diff before `snapshot`.

## Server: one event per user request

Express, Koa, Fastify, Hono: a middleware after authentication.

```js
app.use((req, res, next) => {
  res.on('finish', () => {
    if (!req.user) return;
    const name = req.user.username;
    const user = `user:${name}`;
    stately.actor(user, 'online', 'server');
    // The header only says a browser actor is reporting. Derive its id from
    // the signed-in user and ignore the value, so a caller cannot attribute
    // a request to someone else.
    const source = req.get('stately-source') ? `web-${name}:browser:${name}` : user;
    stately.event('server', `${req.method} ${req.route?.path ?? req.path}`, source);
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
    stately.actor(`user:${user}`, 'online', 'server');
    stately.event('server', type, `user:${user}`);
  });
});
```

Wrap the broadcast once to draw server-to-user arrows, calling the original
first:

```js
const { broadcast } = sails.sockets; // or io.to(room).emit, ws.send, a pub/sub publish
sails.sockets.broadcast = function (room, type, data, omit) {
  const result = broadcast.apply(this, arguments);
  for (const user of usersInRoom(room, omit)) stately.event(`user:${user}`, type, 'server');
  return result;
};
```

An allowlist of verbs (`add|edit|delete|pause|resume|set|save|...`) keeps
polling and telemetry (`getMonitorBeats`, `dashboardRendered`) out. Run once,
read the event list, and tighten it.

## Entity status

Find the single place the status is written or emitted (a model's save, a
`setStatus`, the emit after each check) and report changes only:

```js
const last = new Map();
export function reportStatus(entity, status, cause, source) {
  const id = `order:${entity.number}`;
  if (!last.has(id)) {
    last.set(id, status);
    stately.actor(id, status, 'server');
    return;
  }
  if (last.get(id) === status) return;
  last.set(id, status);
  stately.snapshot(id, status, cause, source);
}
```

At startup, register existing entities in their current state (cap the
count). When an entity is deleted, `stop` it before any stop or cleanup hook
reports a different state for it.

## Redux and Redux Toolkit

```js
export const statelyMiddleware = (store) => (next) => (action) => {
  const before = selectLabel(store.getState());
  const result = next(action);
  const after = selectLabel(store.getState());
  if (after !== before) stately.snapshot('checkout', after, action.type);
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
    if (CHANGES.test(message?.name)) stately.event('backend', message.name, 'app');
  };
  socket.addEventListener('message', ({ data }) => {
    if (data?.type === 'push' && !NOISY.has(data.name)) stately.event('app', data.name, 'backend');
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
useCartStore.subscribe((state, prev) => {
  const value = state.items.length ? 'filled' : 'empty';
  const before = prev.items.length ? 'filled' : 'empty';
  if (value !== before) stately.snapshot('cart', value, state.lastAction ?? 'set');
});
```

Zustand has no action names; wrap the store's actions or name the event after
the method that ran when it matters.

## Pinia and Vuex

```js
store.$onAction(({ name, after }) => {
  const before = label(store);
  after(() => {
    const value = label(store);
    if (value !== before) stately.snapshot(store.$id, value, name);
  });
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
  if (next.status !== state.status) stately.snapshot('upload', next.status, action.type);
  return next;
};
const [state, dispatch] = useReducer(inspected, initial);
```

Do not report from render bodies or effects that run on every render.

## Client routes

```js
router.afterEach((to, from) => stately.snapshot('app', to.name ?? to.path, { type: 'NAVIGATE', from: from.name }));
// React Router: useEffect on useLocation(); Next.js: router events or a usePathname effect.
```

Register `app` once at startup in the initial route.

## Browser producers and cross-process arrows

```js
// Off unless configured: with no url, createInspector would use the hosted relay.
// Read the relay from config only, never from the page URL.
const relay = import.meta.env.VITE_STATELY_INSPECT_URL;
if (!relay) return;
// producerId per tab: web-<user> when signed in, else web-<random>
const { createInspector } = await import('@statelyai/sdk');
inspector = createInspector({ url: relay, producerId: `web-${user}`, name: `App (${user})` });
inspector.actor(`browser:${user}`, { snapshot: { value: 'connected' } });
const sender = `web-${user}:browser:${user}`; // the full session id

// Send it with requests so the server can name the sender
fetch(url, { headers: { 'stately-source': sender } });
socket.request({ ...options, headers: { ...options.headers, 'stately-source': sender } });

// Pushes from the server
socket.onAny((type) => stately.event(`browser:${user}`, type, 'my-app-server:server'));
```

For a signed-in user, the server builds `source` from the authenticated
identity and uses the header only as a signal (see the middleware above).
Allow the header in CORS if the API is on another origin. Every producer needs
the same room: pass one relay URL with the same `?r=<room id>` to all of
them.

## Jobs, queues, timers

A job is an actor (`job:<queue>:<id>`) whose state follows the queue's own
lifecycle (`waiting`, `active`, `completed`, `failed`, `delayed`). Hook the
queue's events (`worker.on('completed')`, BullMQ `QueueEvents`) once, and
`stop` the actor when the job is removed. A worker process is its own
producer.

## Serverless and short scripts

```js
if (!process.env.STATELY_INSPECT_URL) return; // off unless configured
const inspector = createInspector({ url: process.env.STATELY_INSPECT_URL, http: true, producerId: 'checkout-fn' });
// ... actor, snapshot, event ...
await inspector.flush(); // before returning
```

To report into one session across invocations, pass the saved `roomId` and
`producerToken`.
