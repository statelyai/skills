# XState v5 skill

The `xstate-v5` skill teaches coding agents to design, implement, review, and
migrate XState v5 state machines and statecharts in TypeScript. It models the
problem first and checks API correctness second, and it recommends
`@xstate/store` when a machine is more than the problem needs.

## Install

<!-- install command matching skills/xstate-v5/SKILL.md#name -->

```bash
npx skills add statelyai/skills --skill xstate-v5
```

The `stately` plugin also includes this skill. See
[Install](../../README.md#install) for Claude Code and Codex.

## Use

Ask for XState work in a project that depends on `xstate` 5:

```text
Model the checkout flow as an XState machine.
```

```text
Review this machine for missing error and cancellation paths.
```

```text
Migrate this XState v4 machine to v5.
```

The skill picks a mode before writing code:

| Mode       | Behavior                                                                       |
| ---------- | ------------------------------------------------------------------------------ |
| New code   | Uses modern v5 patterns: `setup(...)`, named implementations, typed actors.    |
| Local edit | Keeps the surrounding structure and naming unless the code is broken or mixed. |
| Migration  | Makes the smallest safe translation from v4 patterns to v5.                    |

When requirements are unclear, it sketches the states, events, context, and
actors before writing TypeScript.

## Contents

<!-- files and directories in skills/xstate-v5/ with a one-line description each -->

| Path                                       | Contents                                                          |
| ------------------------------------------ | ----------------------------------------------------------------- |
| `SKILL.md`                                 | Workflow, modeling questions, and v5 code style                   |
| `references/advanced-patterns.md`          | Actor kinds, typed actions, emitted events, and persistence       |
| `references/adapters.md`                   | `@xstate/react`, `@xstate/vue`, `@xstate/svelte`, `@xstate/solid` |
| `references/examples.md`                   | Example machines, React actors, and `@xstate/store`               |
| `references/observables-and-inspection.md` | Observables and the inspection API                                |
| `references/v4-to-v5-quick-ref.md`         | v4 to v5 migration table                                          |
| `evals/`                                   | Evaluation prompts and graders                                    |

## Related skills

- [xstate-v6](../xstate-v6/README.md) for projects on `xstate` 6
- [state-management](../state-management/README.md) when the problem is state
  design without XState
- [stately](../stately/README.md) to view or check a machine in Stately
