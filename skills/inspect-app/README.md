# Inspect-app skill

The `inspect-app` skill teaches coding agents to add Stately live inspection to
an existing app that does not use XState. The agent finds where the app keeps
state (status fields, stores, sockets, routes, jobs), proposes which things
are actors and what their states and events are, adds one small inspection
module per process and a few one-line hooks, then runs the app and checks the
charts in the Stately inspector. The charts are inferred from the states the
app really passed through, so nothing is rewritten and nothing is guessed.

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

- "Inspect this app in Stately."
- "Show me how orders move through this server, live."
- "Instrument the server and the web client so I can watch alice's change
  reach bob."

The agent shows a short plan (actors, states, events, and where each hook
goes) before it edits. Inspection stays off until you set the relay variable
it names, such as `STATELY_INSPECT_URL`. It needs `@statelyai/sdk` 0.55 or
later. No Stately account is required.

The skill keeps its changes local to your checkout and does not open pull
requests against the app's repository unless you ask.

## What it was tested on

[`references/examples.md`](references/examples.md) records four existing
open-source apps instrumented with it: TodoMVC, Planka (Sails, React and
socket.io), Uptime Kuma (Node, socket.io, Vue and SQLite), and Actual Budget
(React, Redux Toolkit, and a backend in a web worker).
