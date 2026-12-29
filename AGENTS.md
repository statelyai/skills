# Stately skills

Agent skills and plugin manifests for Claude Code, Codex and Cursor. There is no package to install or build.

## Where things live

- `skills/<name>/SKILL.md`: the instructions an agent loads. `README.md` beside it is for people. `references/`, `scripts/` and `evals/` are optional.
- `plugins/stately-agent/skills/`: skills for `@statelyai/agent`. They are unlisted, and each sets `metadata.internal: true`. Keep their API names in step with the `next` branch of statelyai/agent.
- `.claude-plugin/marketplace.json`: the skills that the Claude Code plugin loads.

## Do not edit synced paths

These are copied from statelyai/viz, and the next sync overwrites changes made here:

- `skills/stately/`, `skills/inspect-app/`, `assets/`, `hooks/`
- `plugin.json`, `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`
- `.mcp.json`, `mcp.json`, `.agents/plugins/marketplace.json`, `LICENSE`

## Changing a skill

- The frontmatter `description` decides when an agent loads the skill. Name the tasks and words a person would use.
- Check API names against the published package or its source, not from memory.
- When you add, rename or remove a skill, update the list in the root `README.md`. Add it to `.claude-plugin/marketplace.json` if the plugin should load it.
- Test the parity checker after changing it: `node --test skills/model-based-testing/scripts/parity-check.test.mjs`.
