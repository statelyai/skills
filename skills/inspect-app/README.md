# Inspect-app skill

The `inspect-app` skill teaches coding agents to connect any running app to
the Stately live inspector, so you watch its actors, their states and the
events between them while it runs. One command, `npx statelyai inspect`,
creates a session every process of the app shares. Then the agent picks the
path that fits each process:

- **XState apps**: pass `inspect: stately.inspect` to the actors; the charts
  are the real machines.
- **Apps that already export OpenTelemetry traces**: point the exporter at
  the relay; agents and services show up with no code.
- **Everything else**: the agent finds where the app keeps state (status
  fields, stores, sockets, routes, jobs), proposes which things are actors
  and what their states and events are, and adds one `connect()` module per
  process and a few one-line hooks. The charts are inferred from the states
  the app really passed through.

Finally it runs the app, reads what the session saw with
`npx statelyai inspect status`, and fixes the hooks until the charts are
right.

This README is the skill's documentation. It lives next to `SKILL.md` and ships
with every copy of the skill.

## Install

```bash
npx skills add statelyai/skills --skill inspect-app
```

In Claude Code, the `stately` plugin includes it:

```text
/plugin marketplace add statelyai/skills
/plugin install stately@stately
```

## Use

Ask in plain words, or invoke it with `/stately:inspect-app` in Claude Code or
`$inspect-app` in Codex:

- "Connect this app to Stately so I can watch it live."
- "Inspect this app in Stately."
- "Show me how orders move through this server, live."
- "Instrument the server and the web client so I can watch alice's change
  reach bob."

The agent shows a short plan (actors, states, events, and where each hook
goes) before it edits. Inspection stays off unless `STATELY_INSPECT_URL` (or
its browser-prefixed copy) is set; `npx statelyai inspect` writes it into a
git-ignored, development-only env file (`.env.development.local` for browser frameworks, else `.env.local`), and `npx statelyai inspect stop` removes it. It
needs `@statelyai/sdk` 0.59 or later. No Stately account is required: signed
out, sessions are anonymous and last 24 hours.

The skill keeps its changes local to your checkout and does not open pull
requests against the app's repository unless you ask.

## What it was tested on

[`references/examples.md`](references/examples.md) records four existing
open-source apps instrumented with it: TodoMVC, Planka (Sails, React and
socket.io), Uptime Kuma (Node, socket.io, Vue and SQLite), and Actual Budget
(React, Redux Toolkit, and a backend in a web worker).
