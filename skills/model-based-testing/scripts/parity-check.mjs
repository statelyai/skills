#!/usr/bin/env node
// Checks that every legacy end-to-end test has a parity ledger entry, and that
// each entry is complete enough to delete the legacy test safely.
//
// Usage:
//   node parity-check.mjs --inventory <file>... --ledger <file> [--root <dir>]
//   node parity-check.mjs --inventory <file>... --init [--root <dir>] > e2e-parity.json
//
// Repeat --inventory once per runner (Playwright and Vitest, for example).
// --init prints a ledger skeleton with one "todo" entry per legacy test.
//
// Inventory formats (detected automatically):
//   - Playwright: `npx playwright test --list --reporter=json > inventory.json`
//   - Vitest:     `npx vitest list <dir> --json=inventory.json`
//   - Generic:    a JSON array of { "id": "..." } or { "file": "...", "name": "..." }
//
// Exit codes: 0 = parity complete, 1 = gaps found, 2 = bad input.

import { readFileSync } from 'node:fs';
import { relative, resolve, isAbsolute } from 'node:path';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

function args(name) {
  return process.argv.flatMap((a, i) => (a === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]] : []));
}

function fail(message) {
  console.error(`parity-check: ${message}`);
  process.exit(2);
}

const inventoryPaths = args('inventory');
const ledgerPath = arg('ledger');
const root = resolve(arg('root') ?? process.cwd());
const init = process.argv.includes('--init');
if (inventoryPaths.length === 0 || (!ledgerPath && !init)) {
  fail('usage: parity-check.mjs --inventory <file>... (--ledger <file> | --init) [--root <dir>]');
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`cannot read ${path}: ${error.message}`);
  }
}

const normalizeFile = (file) =>
  (isAbsolute(file) ? relative(root, file) : file).split('\\').join('/');

const testId = (file, titles) =>
  `${normalizeFile(file)} > ${titles.filter(Boolean).join(' > ')}`;

// Returns one { id, project } record per test the runner reported.
function inventoryRecords(data) {
  // Playwright JSON report: { suites: [{ file, specs, suites }], errors: [] }
  if (data && Array.isArray(data.suites)) {
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const first = data.errors[0]?.message ?? JSON.stringify(data.errors[0]);
      fail(`inventory has ${data.errors.length} collection error(s); fix them and list again. First: ${first}`);
    }
    const records = [];
    const walk = (suite, titles, isFileSuite) => {
      const path = isFileSuite ? titles : [...titles, suite.title];
      for (const spec of suite.specs ?? []) {
        // One spec covers every browser project, so it is one record.
        records.push({ id: testId(spec.file ?? suite.file, [...path, spec.title]) });
      }
      for (const child of suite.suites ?? []) walk(child, path, false);
    };
    for (const fileSuite of data.suites) walk(fileSuite, [], true);
    return records;
  }
  if (Array.isArray(data)) {
    return data.map((entry, i) => {
      if (typeof entry === 'string') return { id: entry };
      const project = entry.projectName ?? entry.project;
      if (entry.id) return { id: entry.id, project };
      if (entry.file && entry.name) return { id: testId(entry.file, [entry.name]), project };
      fail(`inventory entry ${i} has no "id" or "file" and "name"`);
    });
  }
  fail('unrecognized inventory format');
}

// The same id in different projects is one legacy test. The same id twice in
// one project is two tests the ledger cannot tell apart.
function uniqueIds(records) {
  const seen = new Set();
  const ambiguous = new Set();
  for (const { id, project } of records) {
    const key = `${project ?? ''}\u0000${id}`;
    if (seen.has(key)) ambiguous.add(id);
    seen.add(key);
  }
  if (ambiguous.size > 0) {
    fail(
      `inventory has ${ambiguous.size} ambiguous id(s); give these tests unique titles:\n` +
        [...ambiguous].map((id) => `  ${id}`).join('\n')
    );
  }
  return [...new Set(records.map((r) => r.id))];
}

const inventory = uniqueIds(inventoryPaths.flatMap((path) => inventoryRecords(readJson(path))));

if (init) {
  const tests = inventory.map((id) => ({ id, status: 'todo', events: [], assertions: [] }));
  console.log(JSON.stringify({ version: 1, tests }, null, 2));
  process.exit(0);
}
const ledger = readJson(ledgerPath);
if (!Array.isArray(ledger.tests)) fail('ledger has no "tests" array');

const byId = new Map();
const errors = [];
const warnings = [];

for (const [i, entry] of ledger.tests.entries()) {
  const where = entry.id ? `"${entry.id}"` : `tests[${i}]`;
  if (!entry.id) {
    errors.push(`${where}: missing "id"`);
    continue;
  }
  if (byId.has(entry.id)) errors.push(`${where}: duplicate entry`);
  byId.set(entry.id, entry);

  switch (entry.status) {
    case 'mapped': {
      // An empty array is valid: the replay checks the initial state.
      if (!Array.isArray(entry.events)) {
        errors.push(`${where}: mapped entry has no "events" array`);
      } else if (entry.events.some((e) => !e || typeof e.type !== 'string')) {
        errors.push(`${where}: every event needs a string "type"`);
      }
      if (!Array.isArray(entry.assertions) || entry.assertions.length === 0) {
        errors.push(`${where}: mapped entry has no "assertions"`);
        break;
      }
      for (const [j, a] of entry.assertions.entries()) {
        if (!a.legacy) errors.push(`${where}: assertions[${j}] has no "legacy" text`);
        if (!a.oracle) errors.push(`${where}: assertions[${j}] has no "oracle"`);
        const steps = entry.events?.length ?? 0;
        if (!Number.isInteger(a.afterStep) || a.afterStep < 0 || a.afterStep > steps) {
          errors.push(`${where}: assertions[${j}].afterStep must be an integer from 0 to ${steps}`);
        }
      }
      break;
    }
    case 'residual':
      if (!entry.reason) errors.push(`${where}: residual entry has no "reason"`);
      if (!entry.keptIn) errors.push(`${where}: residual entry has no "keptIn" (where the legacy test still runs)`);
      break;
    case 'dropped':
      if (!entry.reason) errors.push(`${where}: dropped entry has no "reason"`);
      if (!entry.approvedBy) errors.push(`${where}: dropped entry has no "approvedBy" (a person must approve dropping coverage)`);
      break;
    default:
      errors.push(`${where}: status is "${entry.status}"; it must be "mapped", "residual", or "dropped"`);
  }
}

const unmapped = inventory.filter((id) => !byId.has(id));
for (const id of unmapped) errors.push(`"${id}": legacy test has no ledger entry`);

// A deleted mapped test is expected after migration. A residual test must
// keep running, so a missing one is lost coverage.
const inventorySet = new Set(inventory);
for (const [id, entry] of byId) {
  if (inventorySet.has(id)) continue;
  if (entry.status === 'residual') {
    errors.push(`"${id}": residual test is missing from the inventory; restore it or update "keptIn" and the id`);
  } else if (entry.status !== 'dropped') {
    warnings.push(`"${id}": ledger entry has no matching legacy test (renamed or already deleted?)`);
  }
}

const count = (status) => ledger.tests.filter((t) => t.status === status).length;
console.log(
  `legacy tests: ${inventory.length}, mapped: ${count('mapped')}, residual: ${count('residual')}, ` +
    `dropped: ${count('dropped')}, unmapped: ${unmapped.length}`
);
for (const w of warnings) console.log(`warning: ${w}`);
for (const e of errors) console.log(`error: ${e}`);
console.log(errors.length ? 'parity: INCOMPLETE' : 'parity: complete');
process.exit(errors.length ? 1 : 0);
