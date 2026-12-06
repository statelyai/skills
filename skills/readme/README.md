# README skill

The `readme` skill keeps README files in sync with the repository. HTML comments
in markdown describe what the section below them reflects, such as an API
table, an install command, or a file listing. When the agent changes code or
repository structure, it finds the comments the change affects and regenerates
those sections.

```markdown
## API

<!-- exported functions and their signatures from src/index.ts -->

| Function                | Description             |
| ----------------------- | ----------------------- |
| `createMachine(config)` | Creates a state machine |
```

## Install

<!-- install command matching skills/readme/SKILL.md#name -->

```bash
npx skills add statelyai/skills --skill readme
```

The Codex `stately` plugin also includes this skill. The Claude Code plugin
does not. See [Install](../../README.md#install).

## Use

The skill runs when a change touches something a README comment refers to. To
run it on request:

```text
Update the README sections that should stay consistent with the codebase.
```

```text
Add symbolic comments to this README.
```

In Codex, invoke it with `$readme`.

A comment can name a file (`exported functions from src/index.ts`) or describe
a set of constructs (`all exported creator functions`). The agent:

- scans every non-gitignored markdown file for comments
- regenerates only the content below an affected comment, keeping the comment
  and surrounding prose
- adds comments to unannotated sections the change affects
- flags comments that refer to something that no longer exists, instead of
  deleting the section

Editorial comments such as `<!-- TODO: rewrite -->` are ignored.

## Contents

<!-- files and directories in skills/readme/ with a one-line description each -->

| Path                 | Contents                      |
| -------------------- | ----------------------------- |
| `SKILL.md`           | Comment syntax and workflow   |
| `agents/openai.yaml` | Codex display name and prompt |
