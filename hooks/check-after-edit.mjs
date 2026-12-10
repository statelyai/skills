#!/usr/bin/env node
// After-edit hook for Claude Code, Codex and Cursor. When the agent writes or
// edits a file that defines an XState machine, reads the machine statically
// (application code never runs), checks it, and hands the result back to the
// agent: v6 syntax errors, dead ends, unreachable states, and the rules in a
// FILE.rules.json beside the source. Set STATELY_AFTER_EDIT_CHECK=0 to turn it off.
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const FOOTER =
  'Fix these in the machine; the check runs again after each edit. Write rules (never, reachable, leads-to, ...) to FILE.rules.json beside the machine to check behavior, not only structure. Model checks cover the statechart, not the rest of the application.';

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** Edited file paths from any host's hook payload. */
export function editedFiles(payload) {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : (payload.workspace_roots?.[0] ?? process.cwd());
  const found = new Set();
  const add = (value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const path = value.trim();
    found.add(isAbsolute(path) ? path : resolve(cwd, path));
  };
  add(payload.file_path); // Cursor afterFileEdit
  const visit = (value, key) => {
    if (typeof value === 'string') {
      if (key === 'file_path' || key === 'path' || key === 'filePath' || key === 'target_file') add(value);
      // Codex apply_patch and other patch-shaped tools.
      for (const match of value.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) add(match[1] ?? match[2]);
    } else if (Array.isArray(value)) value.forEach((item) => visit(item, key));
    else if (value && typeof value === 'object') for (const [field, item] of Object.entries(value)) visit(item, field);
  };
  visit(payload.tool_input);
  // An edited rules file rechecks the machine beside it.
  for (const file of [...found]) {
    const stem = /^(.*?)(?:\.[^./\\]+)?\.rules\.json$/.exec(file)?.[1];
    if (!stem) continue;
    for (const extension of SOURCE_EXTENSIONS) if (existsSync(stem + extension)) found.add(stem + extension);
  }
  return { cwd, files: [...found].filter((file) => existsSync(file)) };
}

/** The JSON each host reads back from a post-edit hook. */
export function hookOutput(payload, text, problems) {
  const event = payload.hook_event_name;
  if (event === 'postToolUse' || event === 'afterFileEdit' || payload.cursor_version !== undefined)
    return { additional_context: text };
  const context = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } };
  // Codex replaces the tool result on "block"; Claude Code shows the reason to the agent.
  const codex = payload.tool_name === 'apply_patch' || payload.turn_id !== undefined;
  return problems && !codex ? { decision: 'block', reason: text } : context;
}

export async function run(input) {
  if (process.env.STATELY_AFTER_EDIT_CHECK === '0') return undefined;
  const payload = JSON.parse(input || '{}');
  const { cwd, files } = editedFiles(payload);
  const { mayDefineMachine, checkSourceFile, formatSourceReport } = await import(
    '../skills/stately/scripts/source-check.mjs'
  );
  const candidates = files.filter((file) => mayDefineMachine(file));
  if (!candidates.length) return undefined;
  // Evals record that the hook ran on a machine file.
  if (process.env.STATELY_HOOK_MARKER) writeFileSync(process.env.STATELY_HOOK_MARKER, '');
  const reports = [];
  for (const file of candidates) reports.push(await checkSourceFile(file, { cwd }));
  const text = formatSourceReport(reports);
  if (!text) return undefined;
  const problems = reports.reduce((sum, report) => sum + report.problems, 0);
  return hookOutput(payload, problems ? `${text}\n${FOOTER}` : text, problems);
}

const isMain =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isMain) {
  try {
    const output = await run(await readStdin());
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    // Never break the agent's edit loop over a checker failure.
    process.stderr.write(`Stately after-edit check skipped: ${error?.message ?? error}\n`);
  }
}
