# State management skill

The `state-management` skill teaches coding agents to model, review, and
refactor application state. It keeps source state minimal, computes derived
state instead of synchronizing it, replaces boolean flags with explicit finite
states, and places each value in the right home. It maps the model to a library
only after the model is sound.

## Install

<!-- install command matching skills/state-management/SKILL.md#name -->

```bash
npx skills add statelyai/skills --skill state-management
```

The Codex `stately` plugin also includes this skill. The Claude Code plugin
does not. See [Install](../../README.md#install).

## Use

Ask about state in any framework or library:

```text
This form component has isLoading, isError, and isSuccess flags. Clean up the state.
```

```text
Review this Zustand store for duplicated and derived state.
```

```text
Design the state for a multi-step checkout wizard.
```

The skill works in one of four modes:

| Mode            | Output                                                                           |
| --------------- | -------------------------------------------------------------------------------- |
| Design          | A new state model built from requirements                                        |
| Review          | Invalid states, duplication, synchronization bugs, and misplaced state           |
| Refactor        | A simpler model with the same behavior and tighter invariants                    |
| Library mapping | A sound model translated to React, Redux, Zustand, Vue/Pinia, or plain functions |

It classifies every value as source, derived, finite, server, URL, ephemeral, or
history state before deciding where it belongs.

## Contents

<!-- files and directories in skills/state-management/ with a one-line description each -->

| Path                                | Contents                                           |
| ----------------------------------- | -------------------------------------------------- |
| `SKILL.md`                          | Taxonomy, principles, and workflow                 |
| `references/review-checklist.md`    | Checklist for reviewing existing state code        |
| `references/typescript-modeling.md` | Discriminated unions and other TypeScript patterns |
| `references/async-state.md`         | Loading, errors, cancellation, and server state    |
| `references/react.md`               | React state and effects                            |
| `references/redux.md`               | Redux and Redux Toolkit                            |
| `references/zustand.md`             | Zustand                                            |
| `references/vue-pinia.md`           | Vue and Pinia                                      |
| `references/no-library.md`          | Plain functions and reducers                       |
| `evals/`                            | Evaluation prompts                                 |

## Related skills

- [xstate-v5](../xstate-v5/README.md) and [xstate-v6](../xstate-v6/README.md)
  when the model needs a state machine
- [stately](../stately/README.md) to find implicit state machines across a
  codebase
