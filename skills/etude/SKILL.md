---
name: etude
description: Shape a program by having a person rate its outputs. Write a program (prompt, code, or an agent) for a goal, show its outputs in a scrollable review feed (text, code, drawings, images, generated pages, or a running app with an overlay), read the ratings and comments, update rules.md and the program, recheck accepted outputs, and repeat until new inputs come out right on the first try. Use when the user says "etude", "use etude for X", "review loop", or wants to improve any generator (emails in their voice, summaries, layouts, feature maps of an app, code) by critiquing examples.
---

# Etude

The person judges. You practice. `etude` below means `node SKILL_DIR/scripts/etude.js`, where `SKILL_DIR` is the folder holding this file (run `etude help` for every flag). It needs Node 24 or later and no dependencies.

## What the person gives you, at any time

Everything below can arrive at the start or in the middle of a session. Handle each when it arrives; never ask for all of it up front.

- **A goal.** Often implied: "use etude for a state machine summarizer" means the goal is "a program that summarizes a state machine". Infer it, say it back in one line, and start.
- **A goal change.** "Always include a 2-sentence summary and a list of main transitions." Run `etude goal <session> "<new goal>"`, add the change as a rule, change the program, and recheck accepted outputs (see Each round).
- **Examples, in any combination:** inputs only, input/output pairs, or outputs only (what good looks like, with no input). Convert them to a JSON array and run `etude add <session> <file>`:
  - `"<input>"` or `{ "id", "title", "input" }`: an input to run;
  - `{ "id", "title", "input", "output" }`: an input with a good output, shown beside the program's output;
  - `{ "id", "title", "output" }`: a reference output, passed to the program as an example and never run.
  A non-JSON file is one example. `--outputs` reads bare entries as reference outputs.
- **A starting point**, optional: an existing repo, function, or prompt to improve instead of writing one.
- **A request to finish** names the session or the practice: "done with etude", "finish the session", "ship it". Finish (see the last section), even with feedback unapplied.
- **A request to ablate**: "ablate", "minimize the changes", "what's actually needed". See Ablate.
- **A bare "done", "ok", "submitted", or "next"** after you showed a round means the person finished reviewing that round, not the session: run `etude digest <session>` and continue with Each round. When unsure which they mean, ask.

Ask at most one question, and only when neither the goal nor the examples tell you what an input looks like. The cost check for a paid API (see Rules for you) is separate and does not count toward this limit.

## Concepts

- **Session**: `<project>/.etude/<name>/`, where the project is the git repo of the current directory (or the directory itself outside a repo). A bare name in any command means that folder. Worth committing: `session.json`, `rules.md`, `inputs/`, `goldens/`, and the program. `rounds/`, `log.jsonl`, and `.check/` (scratch output of `etude check`) are gitignored.
- **Where to put it**: in the project the program belongs to. If that project's instructions (CLAUDE.md, AGENTS.md) require a worktree for changes, create one first and run `etude init` inside it. If the program belongs to no project, use a new folder of its own. If inputs hold private data (email, customer records), add `inputs/` and `goldens/` to the session's `.gitignore` and tell the person.
- **Program**: the thing being shaped. By default `<session>/program/run.ts` exporting `default async function run(input, ctx)`, plus prompt files it reads. To shape existing code, pass `--artifact <path>` (a worktree off the default branch), and `--options '{"entry": "<path to run.ts>"}'` if the entry is elsewhere. Every round records the program's version: a commit plus a hash of uncommitted changes, or a hash of the program folder.
- **ctx**: `ctx.goal` (string); `ctx.rules` (rules.md, string); `ctx.examples` (`{ inputId, input, output }[]`: accepted outputs plus the person's examples, never the current input's or an unseen holdout's; `input` is undefined for example outputs given alone); `ctx.options` (adapter options); `ctx.llm(prompt, { system?, model?, tools?, cwd? })`, which returns `Promise<string>` from a local agent CLI on the person's login: `claude -p` when it's installed, else `codex exec`. Choose with `--options '{"llm": "codex", "model": "<model>"}'` at init (or `adapterOptions` in `session.json`). Claude model names (`sonnet`) are ignored by codex; if codex rejects its default model, set one the account allows. `tools: ["Read", "Grep", "Glob"]` with `cwd` lets it read a codebase (codex: a read-only sandbox in `cwd`). `etude init` writes a working `program/run.ts` that uses all of these; start from it.
- **Outputs**, by what the program returns:

  | Return | Shown as | Commented by |
  | --- | --- | --- |
  | a string, `{ text }`, `{ markdown }`, anything else as JSON | text | selecting a span |
  | `<svg…>` string or `{ svg }` | drawing with zoom and pan | clicking; tag elements with `data-etude-id` |
  | `{ image }` (a path relative to the program, or a data: URL) | image with zoom and pan | clicking a spot |
  | `{ html }` | the page, sandboxed | clicking elements in Review mode |
  | `{ app: { url \| dir, entry?, marks? }, text? }` | the running app, with marks outlined over elements, and `text` under it | clicking elements in Review mode; selecting text |

  Pick the form the person judges best in. A generated diagram, layout, or state machine reads better as an SVG with `data-etude-id` on each state and edge than as JSON; if the project can render one (a renderer, a layout package), use it and return `{ svg }`.

  Add `metrics: { name: number }` to any object output to show numbers in the card. `marks` are `{ id, selector, label, detail? }`: what the output says about each element.
- **Live apps**: `url` is a running dev server; `dir` is a folder of static files. The feed serves the app through a local proxy that injects the overlay script, so the app works normally in **Use** mode (`m` toggles) and clicks become comments in **Review** mode. Each comment records the element's selector, its text, the marks it falls under, and the page path. Start dev servers in the background yourself. Hot reload over websockets is not proxied; reload the frame.
- **Inputs** show in each card. A field holding an image path (absolute, or relative to the session) or a `data:image/` URL is shown as the image, so image-to-X programs can be judged against their source.
- **Comments** are **Fix** (change this) or **Keep** (this is right, preserve it). Keep comments are as important as fixes: they are the regression set in words.
- **Item kinds**: `new` (an unseen input), `revised` (a rejected output after your change), `recheck` (an accepted output rerun whose output changed; identical ones are hidden), `holdout` (an unseen held-out input).
- **Goldens**: accepted outputs, copied into `goldens/`. They become `ctx.examples`, so accepting teaches the program.
- **rules.md**: the spec distilled from feedback, in the person's terms. The program implements it and can read it.

## Setup

1. `etude init <name> --goal "<goal>" [--examples <file>]`. Pass `--round-size N` for how many new and revised items each round has (default 6; rechecks of changed accepted outputs are extra): 6 to 8 for quick outputs, 2 or 3 for outputs that take minutes to review (apps).
2. Adapt `program/run.ts` (and any prompt files it reads) to the goal. Keep it short and readable.
3. Inputs. If the person gave fewer than about 8, write more with variety (easy, typical, awkward) and `etude add <session> inputs.json --generated`. If there are many, hold some out: `etude add <session> holdout.json --holdout-split`.
4. Seed `rules.md` from what is known (the goal, their examples, memory files). One rule per line: `- R<n>: <rule>. (from <source>)`.
5. Start the feed: `etude serve <session> --detach`. It runs in the background, takes the next free port after `--port` (default 4477), prints the URL, and returns; running it again reuses the same feed. `etude stop <session>` stops it. Give the person the URL, and open it for them if your environment has a browser pane.
6. `etude next <session>` creates round 1. Outputs land in `rounds/NNN/out/<inputId>.<variant>.<ext>`, and errors are printed. Read a few outputs; if any is broken (an error, empty, the wrong shape), fix the program, delete `rounds/001/` (nothing has been rated yet), and run `etude next <session>` again before telling the person. Then tell them it's ready.

**Sandboxes.** `etude serve` opens a local port, and `etude next` and `etude check` run the program, whose model calls need network access and the CLI's own config. If a sandbox blocks them (`EPERM`, "Operation not permitted"; etude says so), rerun that command with escalated permissions or ask the person to run it. Codex: approve running it outside the sandbox.

## Each round

1. Wait for the person to submit. `etude wait <session>` blocks until they do, then prints the digest: goal, verdicts, notes, and every comment with what it points at.
   - If your environment runs commands in the background and tells you when they exit (Claude Code), run it that way and do nothing else on the loop until it exits.
   - Otherwise (Codex, or any agent with command time limits), run `etude wait <session> --timeout 300` repeatedly; exit code 2 means not submitted yet.
   - If you end your turn before they submit, your last message must say: "Submit the round in the feed, then say next round." When they reply, run `etude digest <session>` and continue at step 2. Never end a turn after showing a round without this line.
2. Read the digest. For drawings and pages, look at the item in the feed to see what the person saw.
3. Update `rules.md`: add, sharpen, or merge rules. Cite the round and inputs: `(from r3: a, b)`. A note that contradicts a rule replaces it. Keep comments become rules too.
4. Change the program to satisfy the rules. Prefer general mechanisms over special cases for one input.
5. `etude check <session>`. Every rejected output must change; UNCHANGED means the fix didn't reach it. For deterministic programs, accepted outputs must not change unless intended. For LLM programs, read the new outputs of rejected items yourself and judge them against the rules before spending the person's attention.
6. If the person or the project allows you to commit, commit the program and rules (`etude r<n>: <summary>`). Otherwise leave them uncommitted; versions come from file hashes either way.
7. Write `notes.json` (anywhere, for example the session folder) and create the round:
   ```json
   { "summary": "What changed and why, which rules", "items": { "<inputId>": "What you changed for this feedback" } }
   ```
   ```bash
   etude next <session> --notes notes.json
   ```
   After a goal change or a big rewrite, add `--recheck all` so every accepted output is rerun.
   Let etude fill the round to its size. Rejected inputs come back first, oldest first, but always leave room for new inputs (at least 2 when the size is 4 or more), because new inputs are what show the program generalizes. New inputs fill the rest, and fixes that don't fit wait for the next round. Rechecks are extra and don't count. Don't hand-pick items with `--inputs`; use it only when the person asks to see specific inputs (new inputs still fill the round). `--size N` changes one round's size. Pass `--fresh 0` only for the Ablate confirmation round or when the person asks for fixes only. If `etude next` says it is out of new inputs, write more with variety (`etude add <session> inputs.json --generated`) before the next round. Keep at least two rounds' worth unseen.
8. Tell the person in one or two lines: round number, counts, what to look at. Go to step 1.

If the person speaks in chat mid-round (a goal change, new examples), apply it now; it takes effect in the next round. Don't create a round while one is unsubmitted unless they ask (`--force`).

## Escalation and upkeep

- **Parallel attempts** when an input is rejected twice: make 2 or 3 copies of the program (worktrees or branches), each trying a different approach to the rule and comments. Use subagents if your environment has them; otherwise write the copies yourself, one after another. Show them as extra candidates: `etude next <session> --variant a=<path> --variant b=<path>`. Merge the one the person prefers.
- **Consolidate rules** every 3 rounds or past 15 rules: rewrite into fewer, more general rules, then `--recheck all`.
- **Stress inputs**: when new inputs pass on the first try, write inputs that probe the newest rules and add them with `--generated`. They're drawn first.
- **Holdout**: when the streak reaches the target, propose `etude next <session> --holdout 8`. Never read holdout inputs before they're shown.

## Done

When the person asks to finish the whole session, not one round, or a holdout round passes and they agree:

1. `etude status <session>`: summarize rounds, first-try rate, rules, and where the program lives.
2. `etude export <session> --out <path>`: accepted pairs as `[{ id, input, output }]`, ready to become a test or eval set.
3. Put the result where it belongs: the program and rules in the project, the rules ported into the prompt or skill that was being shaped, or a PR from the worktree. Commit the session folder unless it holds private data.

## Ablate

Shrink everything the session changed down to the smallest set that still produces the accepted outputs. Each removal is an ablation: take a piece out, rerun, and see whether the accepted outputs survive. Do this when the person asks, usually after the last round, with no rejected outputs left open.

1. **Baseline.** The program before round 1 is `rounds/001/program/` (etude snapshots the program folder each round). For a program in a git worktree, it's the commit the branch started from (`git merge-base HEAD origin/<default>`). The rules before round 1 are `rounds/001/rules.md`.
2. **Units.** Diff the baseline against the current program and rules. List the changes as small units: one rule, one prompt sentence or section, one code hunk, one example.
3. **Oracle.** `etude check <session> --all` reruns every accepted input and lists the outputs that changed, each with its accepted output.
   - Deterministic programs pass when nothing changed.
   - Programs that call a model pass when every changed output would still be accepted: it says the same things, satisfies the rules, and keeps everything the person's Keep comments named. Read each one and judge. Run the oracle on the current program first, to learn how much its outputs vary.
4. **Remove.** Take out half of the remaining units at once and run the oracle. If it passes, keep them out. If it fails, put them back and try each half on its own, down to single units. For programs that call a model, rerun a failing single unit once before you keep it, since one bad output can be noise.
5. **Simplify.** For each unit that has to stay, try a shorter form (a shorter sentence, two rules merged, a smaller hunk) under the same oracle.
6. **Stop** when no unit can be removed or shortened.
7. **Confirm with the person.** Write notes listing what you removed and what stayed, then `etude next <session> --recheck all --fresh 0 --notes notes.json`. Accepted outputs that came out identical are hidden, so the person reviews only the changed ones. Restore whatever they reject.
8. **Report** the size before and after: diff lines and rule count. Then continue with Done.

## Rules for you

- Never write `feedback.json` or goldens yourself. Ratings belong to the person.
- Never show a round that fails `etude check` without saying why in the notes.
- Metrics are hints. Ratings and comments decide.
- When the program wraps production code, keep its settings identical to production.
- If the program calls a paid API (its own provider keys, not `ctx.llm`), estimate the cost of a round and ask before round 1. Keep `--round-size` small.
