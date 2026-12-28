# Understand and maintain an app

Use this workflow when someone asks what their application does, wants a feature
inventory, or wants existing Stately documentation updated after a code change.
The coding host reads source. Stately stores and displays the resulting estimates.

## First use

1. Discover the actual exposed tools. Inspect the repository and tests, and read
   `statelyai.json` for a linked project.
2. Inventory capabilities, including those without a stateful flow. List each
   capability as its own feature and group them by user task with `category`.
   Give each feature a summary, `path:start-end` citations of the code that
   implements it (not a route table or dispatcher that only references it),
   uncertainty and evidence-supported entry points. For a full inventory, include
   stories and requirements for features with and without flows. Follow the
   writing guidance below.
   Before finishing, sweep each user-facing surface for missed capabilities:
   settings and preferences, configuration options and environment variables,
   keyboard shortcuts and gestures, themes and localization, integrations,
   import and export, and CLI or API commands.
   Give each feature its exact facts, each with a `source` and a `quote` of the
   code that proves it: `availability` (plan, role, platform, stage, setting),
   every way to do it in `ways`, settings, limits and errors in `facts`, and
   releases in `changes`. Quote the constant, label or check that would change
   if the fact did. `statelyai spec status` looks for the quotes without AI.
   Leave out what the code does not show; an absent list means unknown.
3. Save one core task first with `save_stately_models`. Include the feature,
   story, requirement and a success scenario. Check the response, then save
   the remaining inventory in batches before any flow work.
   Omit `machines` to save features alone; they go to the project's one
   feature spec, where each feature keeps the id it gets on first save. Save
   up to 100 features per batch with `featuresMode: "merge"`. Honor
   project links and retain the returned IDs. If the tool is absent, keep the
   inventory as an artifact and report saving as pending. Never call missing
   tools or invent links.
4. Then map meaningful stateful flows, if any: call `get_stately_flow_guidance`
   and save them with `featuresMode: "merge"`, passing the features they map.
   For a first-time-user journey backed by tests, docs and the running app,
   continue with [evidence-angles.md](evidence-angles.md).
5. For a repository project with the app running, show the features: write a
   walkthrough for each feature that has a screen and save them with the
   `walkthroughs` input. Find names with `statelyai spec screen <path>`, which
   prints the screen as text; never read screenshots. Then run
   `statelyai spec visuals` and fix every step it rejects. Two to four steps per
   feature: where it starts, the action that matters, and the result, with the
   result named in the last step's `point`. A step with nothing to do needs a
   `point` too, so that the reader sees where to look. For a feature with a
   flow, add `flow` to the walkthrough, which plays every transition in the app
   and turns the screens into a mockup that the flow runs. When the screen shows
   the flow's context, such as a cart's rows and total, add `show`, so that the
   mockup follows it. For a hosted project, `statelyai spec upload-visuals`
   uploads the pictures (Pro); ask the user first, because it publishes
   screenshots of their app to the project.
6. Return the project Features URL, scope and gaps. The user reads
   through the inventory before future updates.

For docs the user already has, run `statelyai spec check-docs <folder>`: it lists
the sentences the product contradicts, without AI. Compare each one with the
product before you edit the page. `statelyai spec changes` lists what changed for
readers since the last version, for release notes. `statelyai spec export
--format pages --out <folder>` writes a page per feature for their docs site.

## Prove a flow against the running app

Reading source shows what an app should do. Generated tests show what it does.
Offer them once a flow has requirements, and start with one flow. They need
local storage (`statelyai.json` with `{ "storage": "local" }`) and the app
running on this machine.

1. Export the flow as an XState machine in `.statelyai/flows/`, one state for
   each thing the user can see. Bind each requirement to it: `machine` is
   `<file>#<export>` and `entityIds` are its states, `<machineId>.<state>`.
2. Install the test packages in `.statelyai`, away from the app's own
   dependencies. The app can then use any language or XState version:
   `npm install --prefix .statelyai -D xstate@beta @xstate/test@beta @playwright/test`,
   then `npx --prefix .statelyai playwright install chromium`. Git-ignore
   `.statelyai/node_modules`.
3. Run `npx statelyai spec tests`. In the `<flow>.sut.ts` it writes, say how a
   user does each event and what they see in each state. Prefer the app's own
   end-to-end tests for locators. Give every test its own data, because tests
   run in parallel. Set the app's address in `playwright.config.ts`.
4. Commit, then run `npx statelyai spec verify`. When a flow fails, decide
   whether the adapter, the model or the app is wrong before changing anything.
   Report a wrong app to the user; never edit the model to hide it.

## Write for a reader new to the project

- Keep the feature name short. Start the summary with what someone can do.
  Name the role when the evidence supports it. Otherwise use "You can".
  Explain unfamiliar terms, timing and effects in a short second paragraph.
  Give each entry point a label and location, such as
  `{label: "Receipt", location: "Orders > select an order > Download receipt"}`.
  Check the visible labels and final action. Group equivalent options under
  the same feature. Separate options that change the steps, access or result.
- Give each story one goal. Write a title that makes sense in a collapsed
  list, such as "A shopper can track a delivery". Use the same role in
  `asA`. Explain the person's intent and motivation in `iWant` and `soThat`.
  Link only the features needed for this goal. Split unrelated tasks even
  when they share a screen.
- In `independentTest`, give a starting point, an action and a result the
  person can observe. Keep priority and review status out of the prose.
- A requirement explains what to expect from this feature in this story.
  Start with a successful example. Give supported alternatives and errors
  separate named Given/When/Then scenarios. Read each feature in isolation
  and check that its stories and examples still make sense.
- Apply these rules to new and changed prose. Preserve human edits and
  review decisions when updating an existing project.

## During ordinary coding work

1. Scope the read to the changed capability. Reuse saved IDs and results already
   in this task's context. Use `get_stately_spec` with `machineId` and `query` when the model is known,
   or `projectId` and `query` otherwise (a feature name or source path fragment).
   Keep `query` on small reads. Read the
   full project inventory only for an app-wide audit, export, or an explicit
   inventory replacement. A scoped result does not establish full coverage.
2. Inspect current source and tests. Read only models whose flow, stories or
   acceptance criteria need changes. Reuse an unchanged graph already in context;
   when freshness needs checking, pass its `knownRevision` to
   `read_stately_model({ machineId, knownRevision })`. A match returns a short
   confirmation; a changed revision returns the current graph. After a conflict,
   reread and reconcile. Do not reuse results across connections or projects, or
   after losing the graph from context. Fetch flow guidance once per task,
   connection and scope, and reuse it while it remains in context. Fetch again
   after a scope/connection change or tool catalog refresh.
3. Update only affected summaries, entry points and citations. Use
   `save_stately_models` with `featuresMode: "merge"` to send changed features by
   stable name and preserve unrelated entries on the target machines. Omit
   `features` when the inventory did not change. Send `expectedRevision` for
   existing machines. `replace` mode, the default before `@statelyai/mcp`
   0.45, requires the complete retained inventory; never use a scoped read as replacement input. On older deployments
   without merge/query/revision options, read the affected machine's full
   inventory before a replacement and preserve all its entries, or report the
   scoped update as pending. Preserve human-authored prose and confirmed or
   retired decisions. New authored entries remain drafts. Surface conflicting
   interpretations for review. Missing functionality is **possibly removed**:
   resend its feature with `featuresMode: "merge"`, the same name, summary and
   citations, and `possiblyRemoved` naming what is gone. Do not silently delete
   it or restore retired requirements.
   Background maintenance must not open a view. Saves return links without an
   editor attachment. Use `open_stately_editor` or `visualize_machine` only when
   the user asks to see the result. If a host lacks `read_stately_model`, reuse
   graph/revision data already in context or report the update pending. Do not
   open the editor as a workaround.
4. Save into the same project and existing models with current revision guards
   wherever the tool supports them. Reopen and reconcile conflicts. Never copy a
   proposal into a fresh estimate to manufacture a match. Use source snapshots
   and evidence according to [the native workflow](native-workflow.md).
5. Return added, changed and possibly removed items, application checks actually
   run, unknowns, and the Features link. Ask the user to refresh and **Review
   changes**. If the connection/project is unavailable, report the update as
   pending and retain a local artifact.

The review baseline compares saved documentation with a snapshot retained for
that account in that browser. It is not a code scan, shared approval, or runtime
verification. **Mark changes reviewed** advances that baseline only. Requirement
confirmation/retirement remains in Stories. Partial reads block baseline saves;
load remaining machines and resolve failures first.

## Browser-local projects

MCP cannot read or write IndexedDB. For maintenance, ask for the exported spec
JSON (Stories or Features page, **Download JSON**) and exported XGraph files
before claiming to have read the existing inventory. Return an updated spec
file (`format: "stately-feature-spec"`, keeping every id) and updated XGraph
JSON for changed flows. The user imports each graph as a copy, reconciles
changes, then chooses **Import spec file**; new and changed entries arrive as
drafts. Preserve the original until reconciliation.

## Repository instruction

Offer this snippet for the app repository's AGENTS.md or CLAUDE.md, naming the
linked project, and add it only when the user agrees:

> Before completing a user-visible change, read and update the affected Stately
> features, entry points and source citations. Update stories/acceptance criteria
> when intent changes and flows when behavior changes. Reuse saved IDs, preserve
> unrelated inventory entries and human decisions, and leave new entries as
> drafts. Report added/changed/possibly removed items, actual application checks
> and evidence gaps, then return the Features link for review. If Stately cannot
> be reached, report the documentation update as pending.

This is an instruction for future coding tasks. It installs no background watcher.

## Managed GitHub App updates

For automatic merge-triggered drafts, use the hosted project's **Automatic updates
from GitHub** setup when available. A project owner/admin installs the existing
Stately GitHub App on selected repositories and creates pairing instructions.
Add the supplied projectId and an empty `maintenance: {}` to statelyai.json,
preserving other settings. Do not ask for, read, or write the one-time
maintenance.connectionCode: tell the user to paste it into
`maintenance.connectionCode` and commit the file to the default branch
themselves. The challenge expires after 24 hours. After pairing, the user
removes the code and keeps `maintenance: {}`. Never provision a project-edit
key or AI secret for this managed workflow. The CLI preserves pairing settings
during config rewrites.

The service produces separate generated drafts with cited source and coverage
gaps. The Features page shows saved/proposed text and lets the user accept or reject
each feature with its related stories and prose flows. Acceptance saves managed
GitHub documentation, separate from authored model/spec data. Download is optional,
not a required coding-agent handoff. Accepted documentation survives disconnect.
CLI spec export/import remains scoped to authored specs; managed documentation uses
the shared project documentation API. Read both layers before a user-requested
reconciliation; apply the preservation and draft rules above. Do not imply the
bot has changed existing authored models, confirmed requirements or advanced a
review baseline. Source scans execute no application code or tests.

## Verification recipes and evidence

Acceptance criteria may contain `checks` with command arguments, user steps,
expected results, scope and an optional recorded run. Preserve these annotations
when updating matching criterion IDs. Keep old results when instructions change;
the Features page identifies outdated results. Removing a criterion also removes
its checks. An empty checks array explicitly removes that criterion's recipes.

For runtime evidence, use the target repository's verification runner and import
its report from Features.
Source-derived observations never establish a runtime pass. Imported outcomes
are caller-reported. A matching documented source revision does not establish
freshness against the current repository or deployment.
