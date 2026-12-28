#!/usr/bin/env node
// After-edit hook for Claude Code, Codex and Cursor. When the agent writes or
// edits a file that defines an XState machine, reads the machine statically
// (application code never runs), checks it, and hands the result back to the
// agent: v6 syntax errors, dead ends, unreachable states, and the rules in a
// FILE.rules.json beside the source. Set STATELY_AFTER_EDIT_CHECK=0 to turn it off.
//
// Agents also write files through the shell (`cat > machine.ts <<EOF`), which
// no edit hook sees. So the same script answers SessionStart (records when the
// session began) and Stop (checks machine files changed since then that no
// edit hook already checked in their current form).
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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
  // Claude Code's Bash tool: files the command writes through the shell.
  if (payload.tool_name === 'Bash' && typeof payload.tool_input?.command === 'string')
    for (const file of shellWriteTargets(payload.tool_input.command)) add(file);
  // An edited rules file rechecks the machine beside it.
  for (const file of [...found]) {
    const stem = /^(.*?)(?:\.[^./\\]+)?\.rules\.json$/.exec(file)?.[1];
    if (!stem) continue;
    for (const extension of SOURCE_EXTENSIONS) if (existsSync(stem + extension)) found.add(stem + extension);
  }
  return { cwd, files: [...found].filter((file) => existsSync(file)) };
}

/**
 * Files a shell command writes: `>` and `>>` redirects (heredocs included),
 * `tee`, and in-place `sed -i` / `perl -pi` edits. Paths that do not exist or
 * cannot define a machine are dropped later, so a stray match is harmless.
 */
export function shellWriteTargets(command) {
  const targets = [];
  const word = `(?:"([^"]+)"|'([^']+)'|([^\\s'"\`;&|<>()]+))`;
  const pick = (match) => match[1] ?? match[2] ?? match[3];
  for (const match of command.matchAll(new RegExp(`(?:^|[^<>&=\\-\\d])\\d?>>?\\|?\\s*${word}`, 'gm')))
    targets.push(pick(match));
  for (const match of command.matchAll(new RegExp(`\\btee\\s+(?:-a\\s+)?${word}`, 'g'))) targets.push(pick(match));
  for (const segment of command.split(/\n|;|&&|\|\|/)) {
    if (!/\b(?:sed\s+-i|perl\s+-p?i)/.test(segment)) continue;
    const last = segment.trim().split(/\s+/).at(-1)?.replace(/^['"]|['"]$/g, '');
    if (last) targets.push(last);
  }
  return targets.filter((target) => !target.startsWith('/dev/'));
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

// Directories a Stop scan never enters, and how much of a tree it reads.
const SKIP_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor']);
const MAX_SCANNED_ENTRIES = 20_000;
const MAX_STOP_FILES = 20;

/** Per-session state: when it started and the file versions already checked. */
export function sessionStatePath(payload) {
  const key = String(payload.session_id ?? payload.conversation_id ?? payload.cwd ?? process.cwd());
  const id = createHash('sha256').update(key).digest('hex').slice(0, 24);
  const directory = process.env.STATELY_HOOK_STATE_DIR ?? join(tmpdir(), 'stately-after-edit');
  return join(directory, `${id}.json`);
}

// State lives in a per-user folder: created 0700, refused if another user owns
// it or it is a symlink, and each file is written 0600.
function stateDirectory(payload) {
  const directory = join(sessionStatePath(payload), '..');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) return undefined;
  if (uid !== undefined && (stat.mode & 0o077) !== 0) chmodSync(directory, 0o700);
  return directory;
}

function readState(payload) {
  try {
    if (!stateDirectory(payload)) return undefined;
    return JSON.parse(readFileSync(sessionStatePath(payload), 'utf8'));
  } catch {
    return undefined;
  }
}

function writeState(payload, state) {
  if (!stateDirectory(payload)) return false;
  writeFileSync(sessionStatePath(payload), JSON.stringify(state), { mode: 0o600 });
  return true;
}

function stamp(file) {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '-';
  }
}

/** Rules files beside a machine source: FILE.rules.json and FILE.<machineId>.rules.json. */
function rulesFiles(file) {
  const stem = file.replace(/\.[^./\\]+$/, '');
  const base = basename(stem);
  try {
    return readdirSync(dirname(file))
      .filter((name) => name === `${base}.rules.json` || (name.startsWith(`${base}.`) && name.endsWith('.rules.json')))
      .sort()
      .map((name) => join(dirname(file), name));
  } catch {
    return [];
  }
}

/** A source file's checked version: its own stamp plus its rules files'. */
function version(file) {
  return [file, ...rulesFiles(file)].map((entry) => `${basename(entry)}=${stamp(entry)}`).join('|');
}

/** Records the versions checked (or found to hold no machine), so Stop does not read or report them twice. */
function remember(payload, files) {
  const state = readState(payload);
  if (!state) return;
  for (const file of files) state.checked[file] = version(file);
  writeState(payload, state);
}

/** Source files under `root` changed at or after `since` (ms), directly or through a rules file beside them. */
export function changedSourceFiles(root, since) {
  const found = new Set();
  const pending = [root];
  let seen = 0;
  const changed = (path) => {
    try {
      return statSync(path).mtimeMs >= since;
    } catch {
      return false; // Removed while scanning.
    }
  };
  while (pending.length && seen < MAX_SCANNED_ENTRIES) {
    const directory = pending.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > MAX_SCANNED_ENTRIES) break;
      if (entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) pending.push(path);
      } else if (!entry.isFile()) {
        continue;
      } else if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
        if (changed(path)) found.add(path);
      } else if (entry.name.endsWith('.rules.json') && changed(path)) {
        // A changed rules file rechecks the machine beside it.
        const stem = /^(.*?)(?:\.[^./\\]+)?\.rules\.json$/.exec(path)?.[1];
        for (const extension of SOURCE_EXTENSIONS) if (stem && existsSync(stem + extension)) found.add(stem + extension);
      }
    }
  }
  return [...found].sort();
}

const DOWNLOAD_LIMIT_MS = Number(process.env.STATELY_HOOK_DOWNLOAD_LIMIT_MS ?? 45_000);
const DOWNLOAD_RETRY_MS = 60 * 60_000;

/**
 * Checks one file, downloading the pinned tools on first use. A network that
 * hangs rather than failing would hold up every edit until the host's timeout,
 * so a download that stalls is not tried again for an hour. The marker is
 * written first, so it also counts a hook the host killed mid-download.
 */
async function checkWithTools(checkSourceFile, payload, file, cwd) {
  try {
    return await checkSourceFile(file, { cwd, offline: true });
  } catch (error) {
    if (!/is not cached/.test(error?.message)) throw error;
  }
  const directory = stateDirectory(payload);
  const marker = directory && join(directory, 'download-started');
  if (marker && existsSync(marker) && Date.now() - statSync(marker).mtimeMs < DOWNLOAD_RETRY_MS) return undefined;
  if (marker) writeFileSync(marker, '', { mode: 0o600 });
  let timer;
  let stalled = false;
  const signal = AbortSignal.timeout(DOWNLOAD_LIMIT_MS);
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      stalled = true;
      reject(Error('the first-use download stalled; trying again in an hour'));
    }, DOWNLOAD_LIMIT_MS);
  });
  try {
    return await Promise.race([checkSourceFile(file, { cwd, signal }), limit]);
  } catch (error) {
    // Aborting the request can reject just before the timer does.
    stalled ||= signal.aborted;
    throw error;
  } finally {
    clearTimeout(timer);
    if (marker && !stalled) rmSync(marker, { force: true });
  }
}

async function checkFiles(payload, cwd, candidates) {
  const { checkSourceFile, formatSourceReport } = await import('../skills/stately/scripts/source-check.mjs');
  if (!candidates.length) return undefined;
  // Evals record that the hook ran on a machine file.
  if (process.env.STATELY_HOOK_MARKER) writeFileSync(process.env.STATELY_HOOK_MARKER, '');
  const reports = [];
  for (const file of candidates) {
    const report = await checkWithTools(checkSourceFile, payload, file, cwd);
    if (!report) return undefined; // Tools unavailable for now; stays unchecked.
    // A file that only mentions XState holds nothing worth telling the agent.
    if (report.machines.length || report.findings.length) reports.push(report);
  }
  remember(payload, candidates);
  const text = formatSourceReport(reports);
  if (!text) return undefined;
  const problems = reports.reduce((sum, report) => sum + report.problems, 0);
  return { text: problems ? `${text}\n${FOOTER}` : text, problems };
}

async function onStop(payload) {
  const state = readState(payload);
  if (!state) return undefined;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
  const { mayDefineMachine } = await import('../skills/stately/scripts/source-check.mjs');
  const unseen = changedSourceFiles(cwd, state.start).filter((file) => state.checked[file] !== version(file));
  // Read each changed file once: files without a machine are remembered too,
  // so they never crowd machines out of the per-Stop limit on later turns.
  const machines = [];
  const plain = [];
  for (const file of unseen) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    (mayDefineMachine(file, text) ? machines : plain).push(file);
  }
  remember(payload, plain);
  const result = await checkFiles(payload, cwd, machines.slice(0, MAX_STOP_FILES));
  // Report problems once; a second Stop in the same turn always lets the agent
  // finish. Codex turns a Stop hook's reason into a new user prompt, so there
  // the findings (which quote names from the repository) are never sent.
  const codex = payload.turn_id !== undefined;
  if (!result?.problems || payload.stop_hook_active || codex) return undefined;
  return { decision: 'block', reason: result.text };
}

export async function run(input) {
  if (process.env.STATELY_AFTER_EDIT_CHECK === '0') return undefined;
  const payload = JSON.parse(input || '{}');
  const event = payload.hook_event_name;
  if (event === 'SessionStart') {
    if (!readState(payload)) {
      const now = Date.now();
      if (writeState(payload, { start: now, checked: {} })) {
        // Filesystem mtime uses a coarser clock than Date.now() (e.g. Linux
        // CLOCK_REALTIME_COARSE), so anchor `start` to the state file's mtime.
        const start = Math.min(now, statSync(sessionStatePath(payload)).mtimeMs);
        if (start < now) writeState(payload, { start, checked: {} });
      }
    }
    return undefined;
  }
  if (event === 'Stop') return onStop(payload);
  const { cwd, files } = editedFiles(payload);
  if (!files.length) return undefined;
  const { mayDefineMachine } = await import('../skills/stately/scripts/source-check.mjs');
  const result = await checkFiles(payload, cwd, files.filter((file) => mayDefineMachine(file)));
  return result && hookOutput(payload, result.text, result.problems);
}

const isMain =
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isMain) {
  try {
    const output = await run(await readStdin());
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    // Never break the agent's edit loop over a checker failure.
    // Exit even if a stalled download still holds a socket open.
    process.stderr.write(`Stately after-edit check skipped: ${error?.message ?? error}\n`, () => process.exit(0));
  }
}
