// Structural findings for an XState machine config, independent of guard and
// action implementations: dead ends and unreachable states. Shared by the
// after-edit source check and hosted check_machine (synced into graph-tools).
import { check, normalizeModel } from './native-check.mjs';

/** Structural checks stay small: they run after every edit. */
export const STRUCTURAL_LIMITS = { maxStates: 5000, timeoutMs: 5000 };

/**
 * Over-approximates the transitions: every guard becomes an unknown condition
 * the checker explores both ways, and actions and context are dropped. A state
 * this model never enters is unreachable in the real machine. Only state node,
 * transition and invoke fields are touched: state and event names stay as written.
 */
const DROPPED_STATE_FIELDS = new Set(['entry', 'exit', 'context', 'guards', 'actors', 'delays', 'schemas', 'meta', 'data', 'timeout', 'route']);
const DROPPED_TRANSITION_FIELDS = new Set(['actions', 'meta']);
export function structuralConfig(config) {
  let guards = 0;
  let computedTargets = 0;
  let timeouts = 0;
  // XState v6 `route`: an event on the root enters the state from anywhere.
  const routes = [];
  const transition = (value) => {
    if (Array.isArray(value)) return value.map(transition);
    if (!value || typeof value !== 'object') return value;
    if (value.meta?.['@statelyai.xstate.v6.unresolvedTarget']) computedTargets++;
    const out = {};
    for (const [field, item] of Object.entries(value)) {
      if (DROPPED_TRANSITION_FIELDS.has(field)) continue;
      if (field === 'guard') out.guard = `condition ${++guards}`;
      else if (field === 'target') {
        // A target computed at runtime (read as a code expression) is left out:
        // the transition still leaves the state, to somewhere the checker cannot name.
        const targets = (Array.isArray(item) ? item : [item]).filter((target) => typeof target === 'string');
        if (targets.length) out.target = Array.isArray(item) ? targets : targets[0];
        if (targets.length < (Array.isArray(item) ? item.length : 1)) computedTargets++;
      } else out[field] = item;
    }
    return out;
  };
  const transitionMap = (map) =>
    map && typeof map === 'object' && !Array.isArray(map)
      ? Object.fromEntries(Object.entries(map).map(([key, value]) => [key, transition(value)]))
      : map;
  const node = (state) => {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
    const out = {};
    // A deadline (`timeout` + `onTimeout`, on the state or an invocation) may fire
    // at any time, so it is explored as one more event the state handles.
    const deadlines = [];
    if (state !== config && state.route && typeof state.id === 'string')
      routes.push({
        target: `#${state.id}`,
        ...(state.route.guard || state.route['@type'] || typeof state.route !== 'object' ? { guard: `condition ${++guards}` } : {}),
      });
    for (const [field, value] of Object.entries(state)) {
      if (DROPPED_STATE_FIELDS.has(field)) continue;
      if (field === 'states')
        out.states = Object.fromEntries(Object.entries(value ?? {}).map(([name, child]) => [name, node(child)]));
      else if (field === 'on' || field === 'after') out[field] = transitionMap(value);
      else if (['always', 'onDone', 'onError', 'onSnapshot'].includes(field)) out[field] = transition(value);
      else if (field === 'onTimeout') deadlines.push(value);
      else if (field === 'invoke') {
        const invoke = (item) => {
          if (!item || typeof item !== 'object') return item;
          const copy = {};
          for (const [key, entry] of Object.entries(item)) {
            if (key === 'timeout') continue;
            if (key === 'onTimeout') deadlines.push(entry);
            else copy[key] = ['onDone', 'onError', 'onSnapshot'].includes(key) ? transition(entry) : entry;
          }
          return copy;
        };
        out.invoke = Array.isArray(value) ? value.map(invoke) : invoke(value);
      } else out[field] = value;
    }
    if (deadlines.length) {
      out.on = { ...(out.on ?? {}) };
      for (const deadline of deadlines) out.on[`stately.deadline.${++timeouts}`] = transition(deadline);
    }
    return out;
  };
  const structural = node(config);
  if (routes.length) {
    structural.on = { ...(structural.on ?? {}) };
    routes.forEach((route, index) => (structural.on[`stately.route.${index + 1}`] = route));
  }
  return { config: structural, computedTargets };
}

function stateLabel(model, id) {
  const node = model.nodes.get(id);
  return node?.path.length ? node.path.join('.') : id;
}

/**
 * `{ findings, states }` for one XState config. Each finding has `kind`
 * (`unreachable`, `dead-end` or `not-checked`), `severity`, `state` and `message`.
 */
export function structuralFindings({ config, xstate, limits = STRUCTURAL_LIMITS }) {
  const { config: structural, computedTargets } = structuralConfig(config);
  const model = normalizeModel(structural);
  const run = check({
    model: structural,
    rules: { rules: [{ id: 'no-dead-ends', kind: 'no-dead-ends' }] },
    xstate,
    limits,
  });
  const result = run.result;
  const findings = [];
  if (!result.checker.complete)
    return {
      findings: [{ kind: 'not-checked', severity: 'info', message: `Structure not fully explored: ${result.checker.bounds.incompleteReason}` }],
      states: result.states.length,
    };
  const root = model.root.id;
  const seen = new Set();
  const edges = new Map(model.edges.map((edge) => [edge.id, edge]));
  // Stable configurations list leaves only; a final child left at once by
  // onDone shows up only as the target of a taken edge.
  const entered = [
    ...result.states.flatMap((state) => state.nodeIds),
    ...result.transitions.flatMap((transition) => transition.edgeIds.flatMap((id) => edges.get(id)?.targetIds ?? [])),
  ];
  // Entering a state enters its initial (or, for parallel, every) child, even
  // when an eventless transition leaves it in the same step.
  const enterDown = (id) => {
    const node = model.nodes.get(id);
    if (!node) return;
    seen.add(id);
    if (node.type === 'parallel') node.children.forEach((child) => enterDown(child.id));
    else if (node.type === 'compound' && node.initialId) enterDown(node.initialId);
  };
  enterDown(root);
  for (let id of entered) {
    enterDown(id);
    for (id = model.nodes.get(id)?.parentId; id && !seen.has(id); id = model.nodes.get(id)?.parentId) seen.add(id);
  }
  const leaving = new Set(result.transitions.map((transition) => transition.from));
  if (computedTargets)
    findings.push({
      kind: 'not-checked',
      severity: 'info',
      message: 'Some transition targets are computed at runtime, so unreachable states are not reported.',
    });
  for (const node of computedTargets ? [] : model.nodes.values()) {
    if (node.id === root || node.history || node.parentId === null || seen.has(node.id)) continue;
    // Report the outermost unreachable state only.
    if (node.parentId !== root && !seen.has(node.parentId)) continue;
    findings.push({
      kind: 'unreachable',
      severity: 'error',
      state: stateLabel(model, node.id),
      message: `State "${stateLabel(model, node.id)}" is unreachable: no sequence of events enters it from the initial state, whichever way each guard goes.`,
    });
  }
  // XState's isInFinalState: a compound is done in a final child, a parallel
  // state when every region is done. XState only checks it on entering a final
  // state, so a done root has an active final and has finished, not stalled.
  const isDone = (id, active) => {
    const node = model.nodes.get(id);
    if (node?.type === 'compound') return node.children.some((child) => child.type === 'final' && active.has(child.id));
    if (node?.type === 'parallel') return node.children.every((child) => isDone(child.id, active));
    return node?.type === 'final' && active.has(id);
  };
  const reported = new Set();
  for (const state of result.states) {
    if (leaving.has(state.id)) continue;
    const active = new Set(state.nodeIds);
    if (state.nodeIds.some((id) => model.nodes.get(id)?.type === 'final') && isDone(root, active)) continue;
    const leaves = state.nodeIds.filter((id) => model.nodes.get(id)?.type === 'atomic' || model.nodes.get(id)?.type === 'final');
    const label = leaves.map((id) => stateLabel(model, id)).join(' + ');
    if (reported.has(label)) continue;
    reported.add(label);
    findings.push({
      kind: 'dead-end',
      severity: 'error',
      state: label,
      message: `State "${label}" is a dead end: no event leaves it and it is not a final state. Add the missing transition (retry, cancel, reset) or mark it type: 'final' if the flow is meant to end there.`,
    });
  }
  return { findings, states: result.states.length };
}
