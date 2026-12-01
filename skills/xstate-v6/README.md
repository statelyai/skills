# XState v6 skill

The `xstate-v6` skill teaches coding agents to write, review, test, and migrate
XState v6 machines and actors. XState v6 ships its documentation inside the
`xstate` package, so the skill points the agent at the installed docs instead
of relying on memory or v5 examples.

## Install

<!-- install command matching skills/xstate-v6/SKILL.md#name -->

```bash
npx skills add statelyai/skills --skill xstate-v6
```

The `stately` plugin also includes this skill. See
[Install](../../README.md#install) for Claude Code and Codex.

## Use

Ask for XState v6 work in a project that depends on `xstate` 6:

```text
Add a retry state to the upload machine.
```

```text
Migrate this machine from XState v5 to v6.
```

The skill:

- finds the `xstate` version each workspace resolves, and hands off to the
  `xstate-v5` skill for projects on v5
- reads `node_modules/xstate/docs/agents.md` before writing code, then only the
  doc pages the task needs
- checks the v6 rules that cause most mistakes, such as object-form transitions
- verifies with the typechecker, the project's tests, and the `xstate` CLI
  (`validate`, `simulate`, `test`, `replay`)
- migrates v5 code with `@xstate/codemod` and reports done only when `verify`
  exits 0

When `xstate` is not installed, the skill asks before adding it, since v6 is in
beta.

## Requirements

- `xstate` 6.x (beta) in the project, or permission to read the `xstate@beta`
  tarball from npm

## Related skills

- [xstate-v5](../xstate-v5/README.md) for projects on `xstate` 5
- [stately](../stately/README.md) to view or check a machine in Stately
- [model-based-testing](../model-based-testing/README.md) to generate tests
  from a v6 machine
