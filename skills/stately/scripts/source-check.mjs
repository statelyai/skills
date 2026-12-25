// Checks the XState machines in one source file without executing it: reads
// each machine statically, flags XState v6 syntax errors, finds dead ends and
// unreachable states, and runs a rules file beside the source when there is one.
// The after-edit hook and `stately-check check-source` share this module.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';

export const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
// Aliased (`createMachine as cm`) and typed (`createMachine<Ctx>(`) factories are
// caught by the import alone; the static reader decides what is a machine.
const MACHINE_MARKER = /\b(?:createMachine|createFSM|setup)\b/;
const MAX_SOURCE_BYTES = 1_000_000;
const RULE_LIMITS = { maxStates: 50000, timeoutMs: 20000 };

/** True when `file` is source that may define an XState machine. */
export function mayDefineMachine(file, text) {
  if (!SOURCE_EXTENSIONS.has(extname(file).toLowerCase())) return false;
  if (/\.d\.[cm]?ts$/.test(file)) return false;
  if (/(^|[\\/])node_modules[\\/]/.test(file)) return false;
  return text === undefined || (/xstate/.test(text) && MACHINE_MARKER.test(text));
}

// Removed in XState v6 (xstate/docs/xstate-v5-to-v6.md).
const V6_REMOVED_EXPORTS = new Set([
  'assign', 'raise', 'sendTo', 'sendParent', 'forwardTo', 'emit', 'log', 'cancel',
  'enqueueActions', 'spawnChild', 'stopChild', 'stop', 'interpret', 'fromPromise',
  'fromCallback', 'fromObservable', 'fromEventObservable', 'fromTransition',
]);
const ACTION_CREATORS = new Set(['assign', 'raise', 'sendTo', 'sendParent', 'forwardTo', 'emit', 'log', 'cancel', 'enqueueActions', 'spawnChild', 'stopChild', 'stop']);

/**
 * The XState major the file's project uses, or undefined. Only package.json
 * files are read: the check never runs code from the workspace, so a
 * repository cannot run code through the hook by shipping its own xstate.
 */
async function projectXState(file) {
  const require = createRequire(file);
  try {
    const { version } = JSON.parse(readFileSync(require.resolve('xstate/package.json'), 'utf8'));
    return { major: Number(version.split('.')[0]), version };
  } catch {}
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const manifest = join(directory, 'package.json');
    if (existsSync(manifest)) {
      try {
        const data = JSON.parse(readFileSync(manifest, 'utf8'));
        const spec = data.dependencies?.xstate ?? data.devDependencies?.xstate ?? data.peerDependencies?.xstate;
        const major = /^[~^]?(\d+)/.exec(spec ?? '')?.[1];
        if (major) return { major: Number(major), version: spec };
      } catch {}
    }
    if (dirname(directory) === directory) return undefined;
  }
}

/** Named value imports from 'xstate' that XState v6 does not export. */
function missingV6Imports(text) {
  const findings = [];
  for (const statement of text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])xstate\3/g)) {
    if (statement[1]) continue;
    let offset = statement.index + statement[0].indexOf('{') + 1;
    for (const part of statement[2].split(',')) {
      const name = /^\s*([A-Za-z_$][\w$]*)/.exec(part)?.[1];
      const start = offset + (part.length - part.trimStart().length);
      offset += part.length + 1;
      if (!name || /^\s*type\s/.test(part)) continue;
      if (V6_REMOVED_EXPORTS.has(name)) findings.push({ name, start });
    }
  }
  return findings;
}

const TRANSITION_KEYS = new Set(['on', 'after', 'always', 'onDone', 'onError', 'onSnapshot', 'onTimeout']);

/** Positions of transitions written as functions (v6), which the static reader projects without their conditions or context updates. */
function functionTransitions(ts, text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = [];
  // Anything but a literal may be (or name) a function: `on: { OPEN: open }`.
  const unwrap = (node) => {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node))) node = node.expression;
    return node;
  };
  const isFunction = (node) => {
    node = unwrap(node);
    if (!node) return false;
    if (ts.isArrayLiteralExpression(node)) return node.elements.some(isFunction);
    return !(ts.isObjectLiteralExpression(node) || ts.isStringLiteralLike(node) || node.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(node) && node.text === 'undefined'));
  };
  const name = (node) => (ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined);
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && TRANSITION_KEYS.has(name(node.name) ?? '')) {
      const value = node.initializer;
      const map = unwrap(value);
      if (!ts.isObjectLiteralExpression(map) || ['always', 'onDone', 'onError', 'onSnapshot', 'onTimeout'].includes(name(node.name))) {
        if (isFunction(value)) found.push(value.getStart(source));
      } else
        for (const property of map.properties)
          if (ts.isPropertyAssignment(property) && isFunction(property.initializer)) found.push(property.initializer.getStart(source));
          else if (ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property) || ts.isSpreadAssignment(property)) found.push(property.getStart(source));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Position of the first state or transition whose name or content is only known
 * by running code (an enum key, an import, a loop), or undefined. The static
 * reader leaves these out, so the model it returns is missing exits and states.
 */
function unreadPart(ts, text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constants = new Map();
  const functions = new Set();
  const assigned = new Set();
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const value = unwrap(node.initializer);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) functions.add(node.name.text);
      else if (node.parent.flags & ts.NodeFlags.Const) constants.set(node.name.text, value);
    } else if (ts.isFunctionDeclaration(node) && node.name) functions.add(node.name.text);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      let target = node.left;
      while (ts.isElementAccessExpression(target) || ts.isPropertyAccessExpression(target)) target = target.expression;
      if (target !== node.left && ts.isIdentifier(target)) assigned.add(target.text);
    }
    ts.forEachChild(node, collect);
  };
  const unwrap = (node) => {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node)) node = node.expression;
    return node;
  };
  const nameOf = (name) => (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : undefined);
  /** The value an expression names in this file, or undefined when it comes from elsewhere. */
  const resolveValue = (node, depth = 0) => {
    node = unwrap(node);
    if (depth > 20) return undefined;
    if (ts.isIdentifier(node))
      return constants.has(node.text) && !assigned.has(node.text) ? resolveValue(constants.get(node.text), depth + 1) : undefined;
    if (ts.isPropertyAccessExpression(node)) {
      const owner = resolveValue(node.expression, depth + 1);
      if (!owner || !ts.isObjectLiteralExpression(owner)) return undefined;
      const property = owner.properties.find((item) => item.name && nameOf(item.name) === node.name.text);
      return property && ts.isPropertyAssignment(property) ? resolveValue(property.initializer, depth + 1) : undefined;
    }
    return node;
  };
  const isLocalCall = (node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && functions.has(node.expression.text);
  /** The first unread part of an `on`, `after` or `states` map, or (kind `state`) of one state. */
  const inspect = (expression, kind, depth = 0) => {
    const value = resolveValue(expression);
    if (!value || depth > 20) return expression;
    if (isLocalCall(value)) return undefined;
    if (kind === 'state' && ts.isCallExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'createStateConfig')
      return value.arguments[0] ? inspect(value.arguments[0], kind, depth + 1) : undefined;
    if (!ts.isObjectLiteralExpression(value)) return expression;
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        const found = inspect(property.expression, kind, depth + 1);
        if (found) return property;
      } else if (ts.isComputedPropertyName(property.name)) {
        const name = resolveValue(property.name.expression);
        if (!name || !(ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))) return property;
      }
      if (kind === 'states' && !ts.isSpreadAssignment(property)) {
        const state = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
        if (!state || inspect(state, 'state', depth + 1)) return property;
      }
      if (kind === 'transitions') {
        // A named transition from another file: its target is unknown.
        const transition = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
        if (!transition || (ts.isIdentifier(transition) && (transition.text === 'undefined' || functions.has(transition.text)))) continue;
        if ((ts.isIdentifier(transition) || ts.isPropertyAccessExpression(transition)) && !resolveValue(transition)) return property;
        if (ts.isCallExpression(transition) && !isLocalCall(transition)) return property;
      }
    }
    return undefined;
  };
  const MAPS = { states: 'states', on: 'transitions', after: 'transitions' };
  let first;
  const visit = (node) => {
    if (first) return;
    const map = ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ? nameOf(node.name) : undefined;
    if (map && Object.hasOwn(MAPS, map)) {
      // Names used as a state or event (`states: { on: {...} }`) hold a state, not a map.
      const owner = node.parent.parent;
      const isEntry = ts.isPropertyAssignment(owner) && Object.hasOwn(MAPS, nameOf(owner.name) ?? '');
      const found = isEntry ? undefined : inspect(ts.isPropertyAssignment(node) ? node.initializer : node.name, MAPS[map]);
      if (found) first = found.getStart(source);
    }
    ts.forEachChild(node, visit);
  };
  collect(source);
  visit(source);
  return first;
}

/** The first syntax error, or undefined. Flow files are left alone: TypeScript cannot parse them. */
function syntaxError(ts, text, file) {
  if (/@flow\b/.test(text)) return undefined;
  const extension = extname(file).toLowerCase();
  const kind = extension === '.tsx' ? ts.ScriptKind.TSX : /^\.[cm]?ts$/.test(extension) ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  const [error] = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind).parseDiagnostics ?? [];
  return error && { start: error.start, message: ts.flattenDiagnosticMessageText(error.messageText, ' ') };
}

let loaded;
async function loadTools({ file, offline, signal, progress, xstate: suppliedXState }) {
  if (loaded && (!suppliedXState || loaded.xstate === suppliedXState)) return loaded;
  if (!globalThis.__statelyTypeScript) {
    // The pinned, hash-checked compiler, never the workspace's own copy.
    const { ensureTypeScript } = await import('./toolchain.mjs');
    const { file: compiler } = await ensureTypeScript({ offline, signal, progress });
    globalThis.__statelyTypeScript = createRequire(import.meta.url)(compiler);
  }
  const [source, check, structure] = await Promise.all([
    import('./xstate-source.mjs'),
    import('./native-check.mjs'),
    import('./structure-check.mjs'),
  ]);
  // A host that already has XState v6 (with getMicrosteps) can supply it.
  const xstate = suppliedXState ?? (await check.loadCachedXState({ offline, progress }));
  loaded = { source, check, structure, xstate };
  return loaded;
}

const lineOf = (text, offset) => {
  const before = text.slice(0, offset).split('\n');
  return { line: before.length, column: before.at(-1).length + 1 };
};

function stateLabel(model, id) {
  const node = model.nodes.get(id);
  return node?.path.length ? node.path.join('.') : id;
}

function eventPath(result, counterexample, model) {
  const states = new Map(result.states.map((state) => [state.id, state]));
  const transitions = new Map(result.transitions.map((transition) => [transition.id, transition]));
  const describe = (id) => {
    const state = states.get(id);
    if (!state) return id;
    const leaves = state.nodeIds.filter((node) => ['atomic', 'final'].includes(model.nodes.get(node)?.type));
    const vars = Object.entries(state.variables ?? {}).filter(([key]) => key !== 'state').map(([key, value]) => `${key}=${JSON.stringify(value)}`);
    return `${leaves.map((node) => stateLabel(model, node)).join(' + ')}${vars.length ? ` {${vars.join(', ')}}` : ''}`;
  };
  const steps = [describe(counterexample.states[0])];
  counterexample.transitions.forEach((id, index) => {
    const transition = transitions.get(id);
    steps.push(`-${transition?.eventType ?? transition?.action ?? '?'}-> ${describe(counterexample.states[index + 1])}`);
  });
  return steps.join(' ');
}

function ruleFindings(check, xstate, config, rules, rulesPath) {
  const model = check.normalizeModel(config);
  const run = check.check({ model: config, rules, xstate, limits: RULE_LIMITS });
  const result = run.result;
  return result.rules.map((rule) => {
    const counterexample = result.counterexamples.find((item) => item.ruleId === rule.id);
    const name = rule.name ?? rule.id;
    if (rule.outcome === 'broken')
      return {
        kind: 'rule-broken',
        severity: 'error',
        rule: name,
        message: `Rule "${name}" (${rulesPath}) is broken${rule.reason ? `: ${rule.reason}` : ''}.${counterexample ? ` Path: ${eventPath(result, counterexample, model)}` : ''}`,
      };
    if (rule.outcome === 'not-checked')
      return { kind: 'rule-not-checked', severity: 'info', rule: name, message: `Rule "${name}" not checked: ${rule.reason}` };
    return { kind: 'rule-holds', severity: 'ok', rule: name, message: `Rule "${name}" holds.` };
  });
}

function rulesFor(file, machineId, count) {
  const stem = join(dirname(file), basename(file, extname(file)));
  const candidates = [`${stem}.${machineId}.rules.json`, ...(count === 1 ? [`${stem}.rules.json`] : [])];
  return candidates.find((candidate) => existsSync(candidate));
}

/**
 * Checks every machine in `file`. Never executes the source. Returns
 * `{ file, machines: [{ id, findings, states }], findings, problems }`, where
 * `problems` counts error findings across the file.
 */
export async function checkSourceFile(file, { cwd = process.cwd(), offline = false, signal, progress = () => {}, rules: rulesPath, xstate: suppliedXState } = {}) {
  file = resolve(cwd, file);
  const display = relative(cwd, file) || file;
  const report = { file: display, machines: [], findings: [], problems: 0 };
  if (statSync(file).size > MAX_SOURCE_BYTES) return { ...report, skipped: 'file is larger than 1 MB' };
  const text = readFileSync(file, 'utf8');
  if (!mayDefineMachine(file, text)) return { ...report, skipped: 'no XState machine' };
  const { source, check, structure, xstate } = await loadTools({ file, offline, signal, progress, xstate: suppliedXState });

  // A half-written file reads as a different machine, so report only the syntax error.
  const invalid = syntaxError(globalThis.__statelyTypeScript, text, file);
  if (invalid) {
    const { line, column } = lineOf(text, invalid.start);
    report.findings.push({
      kind: 'syntax-error',
      severity: 'error',
      line,
      column,
      message: `${display}:${line}:${column} Syntax error, so its machines were not checked: ${invalid.message}`,
    });
    return { ...report, problems: 1 };
  }

  for (const diagnostic of source.analyzeV6Transitions(text, file)) {
    const { line, column } = lineOf(text, diagnostic.start);
    report.findings.push({
      kind: 'v6-string-transition',
      severity: 'error',
      line,
      column,
      message: `${display}:${line}:${column} XState v6 forbids the bare string transition ${diagnostic.target}; write { target: ${diagnostic.target} }.`,
    });
  }

  const xstateVersion = await projectXState(file);
  if (xstateVersion?.major === 6)
    for (const { name, start } of missingV6Imports(text)) {
      const { line, column } = lineOf(text, start);
      const hint = ACTION_CREATORS.has(name)
        ? ' v6 removed action creators: update context by returning a patch from a transition function, e.g. on: { ADD: ({ context }) => ({ context: { count: context.count + 1 } }) }.'
        : '';
      report.findings.push({
        kind: 'v6-missing-export',
        severity: 'error',
        line,
        column,
        message: `${display}:${line}:${column} XState ${xstateVersion.version} has no export ${name}.${hint} See node_modules/xstate/docs/xstate-v5-to-v6.md.`,
      });
    }

  let entries;
  try {
    entries = source.extractXStateMachineConfigEntries(text);
  } catch (error) {
    report.findings.push({ kind: 'not-checked', severity: 'info', message: `Could not read machines statically: ${error.message}` });
    entries = [];
  }
  let computed = [];
  try {
    computed = source
      .collectXStateSourceDiagnostics(text)
      .filter((diagnostic) => ['dynamic_target', 'opaque_transition', 'unresolved_config_spread'].includes(diagnostic.code));
  } catch {}
  if (computed.length) {
    const { line } = lineOf(text, computed[0].start);
    report.findings.push({
      kind: 'not-checked',
      severity: 'info',
      message: `Some transitions are computed at runtime (first at line ${line}), so unreachable states are not reported.`,
    });
  }
  const functions = functionTransitions(globalThis.__statelyTypeScript, text, file);
  const unread = entries.length ? unreadPart(globalThis.__statelyTypeScript, text, file) : undefined;
  if (unread !== undefined)
    report.findings.push({
      kind: 'not-checked',
      severity: 'info',
      message: `Some states or transitions come from other files or are named by code (first at line ${lineOf(text, unread).line}), so dead ends, unreachable states and rules are not reported.`,
    });
  for (const [index, entry] of entries.entries()) {
    const id = typeof entry.config?.id === 'string' ? entry.config.id : `machine ${index + 1}`;
    const config = entry.config;
    const machine = { id, findings: [] };
    report.machines.push(machine);
    try {
      const structural = structure.structuralFindings({ config, xstate });
      machine.states = structural.states;
      // createFSM has no final states (`type` is a type error there), so a
      // state with no transitions is the only way to end one.
      if (entry.factory === 'createFSM')
        for (const finding of structural.findings)
          if (finding.kind === 'dead-end')
            Object.assign(finding, {
              severity: 'info',
              message: `No event leaves state "${finding.state}". createFSM has no final states, so this is right if the flow ends there; otherwise add the missing transition (retry, cancel, reset).`,
            });
      for (const finding of structural.findings) {
        if (finding.kind !== 'dead-end' || finding.severity !== 'error') continue;
        const actor = longLivedActor(config, finding.state, text);
        if (actor)
          Object.assign(finding, {
            severity: 'info',
            message: `No event leaves state "${finding.state}", where "${actor}" keeps running. That is right if it should run until the machine is stopped; otherwise add the missing transition.`,
          });
      }
      machine.findings.push(
        ...structural.findings.filter(
          (finding) =>
            !(computed.length && finding.kind === 'unreachable') &&
            !(unread !== undefined && ['unreachable', 'dead-end'].includes(finding.kind)),
        ),
      );
    } catch (error) {
      const message = String(error?.message ?? error).replace(/^native-check:\s*/, '');
      // An invalid target or initial state is an authoring error, not a checker limit.
      const invalid = unread === undefined && /unknown|not found|does not exist|invalid|no state/i.test(message);
      machine.findings.push({ kind: invalid ? 'invalid-machine' : 'not-checked', severity: invalid ? 'error' : 'info', message: invalid ? `Machine is invalid: ${message}` : `Not checked: ${message}` });
      continue;
    }
    const rulesFile = rulesPath ?? rulesFor(file, id, entries.length);
    if (!rulesFile) continue;
    machine.rules = relative(cwd, rulesFile) || rulesFile;
    try {
      const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
      const verdicts = ruleFindings(check, xstate, config, rules, machine.rules);
      if (functions.length || unread !== undefined) {
        // A function transition's conditions and context updates are not in the
        // statically read model, so neither verdict describes the machine. The
        // same goes for states and transitions the reader left out.
        const { line } = lineOf(text, unread ?? functions[0]);
        const cause =
          unread === undefined
            ? `transitions written as functions (first at line ${line}) are read without their conditions and context updates`
            : `states or transitions from other files or named by code (first at line ${line}) are not read`;
        for (const verdict of verdicts)
          if (verdict.kind !== 'rule-not-checked')
            Object.assign(verdict, {
              kind: 'rule-not-checked',
              severity: 'info',
              message: `Rule "${verdict.rule}" not checked: ${cause}, so the checker cannot decide it. Confirm it with a test that sends the events.`,
            });
      }
      machine.findings.push(...verdicts);
    } catch (error) {
      // The rule may name a state or event that was not read.
      const unreadName = unread !== undefined && /unknown/i.test(String(error?.message));
      machine.findings.push({ kind: unreadName ? 'not-checked' : 'rules-error', severity: unreadName ? 'info' : 'error', message: `Rules file ${machine.rules} could not be checked: ${String(error?.message ?? error).replace(/^native-check:\s*/, '')}` });
    }
  }
  report.problems =
    report.findings.filter((finding) => finding.severity === 'error').length +
    report.machines.reduce((sum, machine) => sum + machine.findings.filter((finding) => finding.severity === 'error').length, 0);
  return report;
}

/**
 * The first invoked actor that keeps a dead-end state busy until the machine
 * stops: a callback, observable or transition actor, which has no result to
 * wait for. `label` is the finding's state, such as `a.b` or `a.b + c`.
 */
function longLivedActor(config, label, text) {
  const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const path of String(label).split(' + ')) {
    let node = config;
    const active = [node];
    for (const key of path.split('.')) active.push((node = node?.states?.[key]));
    for (const invoke of active.flatMap((state) => state?.invoke ?? [])) {
      const src = typeof invoke === 'string' ? invoke : invoke?.src;
      if (
        typeof src === 'string' &&
        new RegExp(`(?<![\\w$])['"]?${escape(src)}['"]?\\s*[:=]\\s*(?:\\w+\\.)?from(?:Callback|Observable|EventObservable|Transition)\\b`).test(text)
      )
        return src;
    }
  }
  return undefined;
}

/** Compact text for a coding agent: problems first, one line each. */
export function formatSourceReport(reports) {
  const lines = [];
  for (const report of reports) {
    if (report.skipped) continue;
    const names = report.machines.map((machine) => machine.id).join(', ') || 'no statically readable machine';
    const partly = [...report.findings, ...report.machines.flatMap((machine) => machine.findings)].some((finding) => finding.kind.endsWith('not-checked'));
    lines.push(`Stately check of ${report.file} (${names}): ${report.problems ? `${report.problems} problem${report.problems === 1 ? '' : 's'}` : partly ? 'no problems found in the parts that were checked' : 'no problems found'}.`);
    for (const finding of report.findings) lines.push(`- ${finding.message}`);
    for (const machine of report.machines)
      for (const finding of machine.findings)
        if (finding.severity !== 'ok' || machine.rules) lines.push(`- ${report.machines.length > 1 ? `[${machine.id}] ` : ''}${finding.message}`);
  }
  return lines.join('\n');
}
