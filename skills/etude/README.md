# etude skill

The `etude` skill shapes a program by having you rate its outputs. The agent
writes a program for a goal (a prompt, code, or an agent), runs it on a batch of
inputs, and shows the outputs in a local review feed. You mark each output Good,
Needs work, or Skip, and comment on parts of it. The agent turns your feedback
into `rules.md` and changes to the program, reruns accepted outputs to catch
regressions, and shows the next round. You stop when new inputs come out right
on the first try.

## Install

<!-- install command matching skills/etude/SKILL.md#name -->

```bash
npx skills add statelyai/skills --skill etude
```

The Codex `stately` plugin also includes this skill. The Claude Code plugin
does not. See [Install](../../README.md#install).

The bundled CLI needs Node 24 or later and has no dependencies. Programs that
call a model use `claude -p` when it is installed, otherwise `codex exec`.

## Use

Start a session with a goal. The agent infers what an input looks like, writes
starting inputs and a program, and opens the feed:

```text
Use etude for a state machine summarizer.
```

Change any of it while the session runs:

```text
Always include a two-sentence summary and a list of the main transitions.
```

```text
Here are some example outputs.
```

After you submit a round in the feed, tell the agent to continue:

```text
next round
```

For longer sessions, ask for a judge. It rates each output before you do: its
verdict shows as a suggestion, and its comments as drafts you keep, edit, or
delete. The agent turns your edits into notes for the judge. Once the judge
agrees with you often enough, it screens new inputs and shows you only the ones
it flags, plus a sample of the ones it passed:

```text
Add a judge.
```

`etude status` reports whether the session meets its stop rule: new outputs
right on the first try for two rounds, a passing holdout round, and the judge
agreeing with you. Each round also reports its model calls and cost.

When the rounds are done, ask the agent to cut its changes down to the ones the
accepted outputs need. It removes changes one at a time, reruns every accepted
input, and shows you the outputs that changed:

```text
ablate
```

Finish the session:

```text
done with etude
```

## Outputs

<!-- output forms from skills/etude/scripts/adapters/program/index.ts render() -->

The program's `run(input, ctx)` returns one of these, and the feed shows it so
you can comment on parts of it:

| Return | Shown as | Commented by |
| --- | --- | --- |
| a string, `{ text }`, `{ markdown }`, or any JSON | text | selecting a span |
| an SVG string or `{ svg }` | a drawing | clicking (elements tagged `data-etude-id`) |
| `{ image }` | an image | clicking a spot |
| `{ html }` | a sandboxed page | clicking elements in Review mode |
| `{ app: { url \| dir, marks? }, text? }` | a running app with marks over elements | clicking elements in Review mode, selecting text |

With Chrome installed, page and app outputs are also loaded headless. The DOM
fingerprints the output for regression checks, and the judge reads the
screenshot to judge layout and style.

## Files

<!-- session layout written by skills/etude/scripts/src/cli.ts init and round.ts -->

A session lives in `<project>/.etude/<name>/`:

| Path | Contents | Commit |
| --- | --- | --- |
| `session.json` | Goal, program location, round settings | yes |
| `rules.md` | The rules distilled from your feedback | yes |
| `judge/` | The judge's prompt (`judge.ts`) and notes (`judge.md`) | yes |
| `inputs/` | Inputs and example outputs | yes, unless private |
| `program/` | The program, when it lives in the session | yes |
| `goldens/` | Accepted outputs | yes, unless private |
| `rounds/` | Each round's outputs, feedback, and a copy of the program and rules | no |

At the end, `etude export <session> --eval` writes an eval suite: the accepted
cases, the rules, the judge, and `eval.ts`, which reruns a program on every
accepted input and exits 1 when an output got worse.

## Tests

```bash
node --test skills/etude/scripts/test/
```
