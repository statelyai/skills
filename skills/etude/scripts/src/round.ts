import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { Session, artifactVersion, loadAdapter, pad, readJson, snapshotProgram, stableHash, writeJson } from "./session.ts";
import { closeProxies, snapshot } from "./snapshot.ts";
import { caseFor, hasJudge, judgeTrust, pct, reviewItem, runJudge, type JudgeCase } from "./judge.ts";
import type {
  Adapter,
  SessionConfig,
  AppView,
  Baseline,
  Candidate,
  Example,
  Rendered,
  Feedback,
  Golden,
  InputRecord,
  Judgment,
  InputStatus,
  ItemFeedback,
  ItemKind,
  Pin,
  Round,
  RoundItem,
  RoundNotes,
  Variant,
} from "./types.ts";

const RENDER_EXT: Record<string, string> = { text: "txt", app: "app.json" };

async function runCandidates(
  session: Session,
  adapter: Adapter,
  inputs: InputRecord[],
  variants: Variant[],
  outDir: string,
): Promise<Map<string, Candidate[]>> {
  const config = session.config;
  const byInput = new Map<string, Candidate[]>(inputs.map((i) => [i.id, []]));
  if (!inputs.length) return byInput;
  const context = { goal: config.goal, rules: session.rules, examples: examples(session) };
  let snapshots = false;
  for (const variant of variants) {
    const artifact = variant.artifact ?? config.artifact;
    const version = artifactVersion(artifact);
    const results = await adapter.run({ artifact, inputs, options: { ...config.adapterOptions, ...variant.options }, context });
    for (const input of inputs) {
      const result = results[input.id] ?? { error: "adapter returned no result" };
      const base = `${input.id}.${variant.id}`;
      const candidate: Candidate = { id: variant.id, version, ...(result.usage ? { usage: result.usage } : {}) };
      if (result.error !== undefined) {
        candidate.error = result.error;
      } else {
        const outFile = join(outDir, `${base}.json`);
        writeJson(outFile, result.output);
        candidate.outputFile = relative(session.dir, outFile);
        let body: string | undefined;
        let kind: string | undefined;
        try {
          const rendered: Rendered = adapter.render(result.output, input);
          const r = typeof rendered === "string" ? { kind: "svg", body: rendered } : rendered;
          [body, kind] = [r.body, r.kind];
          const renderFile = join(outDir, `${base}.${RENDER_EXT[r.kind] ?? r.kind}`);
          writeFileSync(renderFile, r.body);
          candidate.renderFile = relative(session.dir, renderFile);
        } catch (error) {
          candidate.error = `render failed: ${(error as Error).message}`;
        }
        // Pages: snapshot the DOM (a live app's fingerprint) and a screenshot (for the judge).
        if (body !== undefined && (kind === "app" || kind === "html")) {
          const snap = await snapshot(kind, body, join(outDir, base));
          if (snap) {
            snapshots = true;
            const rel = (f?: string) => f && relative(session.dir, f);
            candidate.snapshot = { dom: rel(snap.dom), screenshot: rel(snap.screenshot), fingerprint: snap.fingerprint, error: snap.error };
          }
        }
        candidate.metrics = adapter.metrics?.(result.output, input);
        // The render counts too: an output can name a file (an image) whose contents changed.
        candidate.fingerprint = adapter.fingerprint?.(result.output) ?? stableHash([result.output, body, candidate.snapshot?.fingerprint]);
      }
      byInput.get(input.id)!.push(candidate);
    }
  }
  if (snapshots) closeProxies();
  return byInput;
}

/** Accepted outputs plus human-supplied example outputs, for adapters that learn from examples. */
export function examples(session: Session): Example[] {
  const inputs = new Map(session.inputs().map((i) => [i.id, i]));
  const statuses = session.statuses();
  const out: Example[] = [];
  // Unseen holdout inputs stay hidden, or the holdout would stop measuring anything.
  for (const i of inputs.values())
    if (i.expected !== undefined && !(i.split === "holdout" && statuses.get(i.id) === "unseen")) out.push({ inputId: i.id, input: i.reference ? undefined : i.data, output: i.expected });
  for (const g of session.goldens()) {
    const input = inputs.get(g.inputId);
    if (!input || !g.outputFile || input.expected !== undefined) continue;
    out.push({ inputId: g.inputId, input: input.data, output: readJson(session.path(g.outputFile)) });
  }
  return out;
}

/** Last time an input was shown, with its feedback. */
function lastShown(session: Session, inputId: string) {
  for (const n of [...session.roundNumbers()].reverse()) {
    const item = session.round(n).items.find((i) => i.inputId === inputId);
    if (item) return { n, item, feedback: session.feedback(n)?.items[inputId] };
  }
  return undefined;
}

/** The primary candidate is the first variant's; verdicts and goldens apply to it. */
export const primary = (item: RoundItem) => item.candidates[0];

/** Whether the primary variant's program gives the same output for the same input, with the options it runs with. */
function isDeterministic(config: SessionConfig, adapter: Adapter): boolean {
  const options = { ...config.adapterOptions, ...config.variants[0]?.options };
  return (options.deterministic as boolean | undefined) ?? adapter.deterministic ?? true;
}

/**
 * Whether a rerun matches its accepted output. A live app can change behind the same
 * descriptor (its folder or server), so it counts as changed unless a DOM snapshot was taken.
 */
const unchangedFrom = (golden: Golden, now: Candidate) =>
  !now.error && (!now.renderFile?.endsWith(".app.json") || Boolean(now.snapshot?.fingerprint)) && now.fingerprint === golden.fingerprint;

export interface NextOptions {
  /** Items this round (rechecks not counted). Default: config.roundSize. */
  size?: number;
  /** Exact number of new inputs this round; fixes fill the rest of the size. 0: fixes only. */
  fresh?: number;
  holdout?: number;
  inputs?: string[];
  /** Extra primary-shaped variants (e.g. swarm worktrees), shown beside the configured ones. */
  extraVariants?: Variant[];
  notes?: RoundNotes;
  allowUnsubmitted?: boolean;
  /** Accepted outputs to rerun this round (LLM programs). Default: config.regressionSample ?? 2. */
  recheck?: number;
  /** Run this many new inputs and show only those the judge flags, plus a sample it passed. Needs a trusted judge. */
  screen?: number;
  /** Screen even when the judge isn't trusted yet. */
  untrusted?: boolean;
}

/** Items per round. Sessions from before roundSize derive it from their new-inputs count. */
export function roundSize(config: SessionConfig, override?: number): number {
  return override ?? config.roundSize ?? Math.min(8, Math.max(3, (config.freshPerRound ?? 4) + 2));
}

export async function createNextRound(session: Session, opts: NextOptions = {}): Promise<Round> {
  const config = session.config;
  const adapter = await loadAdapter(config.adapter);
  const latest = session.latestRound();
  if (latest !== undefined && !session.feedback(latest) && !opts.allowUnsubmitted)
    throw new Error(`Round ${latest} has no feedback yet. Wait for it (etude wait) or pass --force.`);

  const statuses = session.statuses();
  const allInputs = new Map(session.inputs().map((i) => [i.id, i]));
  const plan = new Map<string, ItemKind>();
  let shortOfFresh = 0;
  let waitingFixes = 0;
  // Unseen inputs: generated stress inputs first, then a stable shuffle that
  // round-robins across the first tag (e.g. corpus family) for variety.
  const unseen = (split: "train" | "holdout") => {
    const pool = [...statuses]
      .filter(([id, s]) => s === "unseen" && (allInputs.get(id)!.split ?? "train") === split)
      .map(([id]) => allInputs.get(id)!)
      .sort((a, b) => stableHash(a.id).localeCompare(stableHash(b.id)));
    const generated = pool.filter((i) => i.source === "generated");
    const groups = new Map<string, InputRecord[]>();
    for (const i of pool.filter((i) => i.source !== "generated")) {
      const key = i.tags?.[0] ?? "";
      groups.set(key, [...(groups.get(key) ?? []), i]);
    }
    const mixed: InputRecord[] = [];
    for (let k = 0; mixed.length < pool.length - generated.length; k++)
      for (const group of groups.values()) if (group[k]) mixed.push(group[k]!);
    return [...generated, ...mixed].map((i) => i.id);
  };

  if (opts.holdout && !opts.inputs?.length) {
    for (const id of unseen("holdout").slice(0, opts.holdout)) plan.set(id, "exam");
  } else {
    // A round has a size. Fixes (revisions of rejected inputs, oldest first) go first but leave
    // room for new inputs, which measure whether the program generalizes. New inputs fill the
    // rest; if they run out, waiting fixes take the empty slots.
    const size = roundSize(config, opts.size);
    const minFresh = Math.min(2, Math.ceil(size / 3));
    let fixes: string[];
    if (opts.inputs?.length) {
      for (const id of opts.inputs) {
        const input = allInputs.get(id);
        if (!input) throw new Error(`Unknown input: ${id}`);
        if (input.reference) throw new Error(`Input ${id} is a reference output with no input to run.`);
      }
      fixes = opts.inputs.filter((id) => statuses.get(id) !== "unseen");
      // A named unseen holdout input is still an exam: it measures first-try quality.
      for (const id of opts.inputs) if (statuses.get(id) === "unseen") plan.set(id, allInputs.get(id)!.split === "holdout" ? "exam" : "fresh");
    } else {
      fixes = [...statuses].filter(([, s]) => s === "open").map(([id]) => id)
        .sort((a, b) => (lastShown(session, a)?.n ?? 0) - (lastShown(session, b)?.n ?? 0));
    }
    const named = Boolean(opts.inputs?.length);
    const namedFresh = [...plan.values()].filter((k) => k === "fresh").length;
    const fixSlots = named ? fixes.length : Math.max(0, size - (opts.fresh ?? minFresh));
    for (const id of fixes.slice(0, fixSlots)) plan.set(id, "revision");
    // --fresh N counts named new inputs. Named inputs alone can fill the round; new ones only fill what is left.
    const wanted = opts.fresh !== undefined ? Math.max(0, opts.fresh - namedFresh)
      : named ? Math.max(0, size - plan.size)
      : Math.max(minFresh, size - plan.size);
    const added = unseen("train").filter((id) => !plan.has(id)).slice(0, wanted);
    for (const id of added) plan.set(id, "fresh");
    if (added.length < wanted) shortOfFresh = wanted - added.length;
    if (!named) for (const id of fixes.slice(fixSlots)) if (plan.size < size) plan.set(id, "revision");
    waitingFixes = fixes.filter((id) => !plan.has(id)).length;
  }

  // Screening: more new inputs than a person could review, filtered by the judge in fillRound.
  let screenPool: string[] = [];
  if (opts.screen) {
    if (!hasJudge(session)) throw new Error("--screen needs a judge. Add one with `etude judge <session> --init`.");
    const trust = judgeTrust(session);
    if (!trust.trusted && !opts.untrusted)
      throw new Error(`The judge isn't trusted yet: ${trust.reasons.join("; ")}. Keep reviewing with the judge's drafts, or pass --untrusted.`);
    // Screened inputs replace the new inputs the plan picked.
    for (const [id, kind] of plan) if (kind === "fresh") plan.delete(id);
    screenPool = unseen("train").filter((id) => !plan.has(id)).slice(0, opts.screen);
    shortOfFresh = Math.max(0, opts.screen - screenPool.length);
  }

  const variants = [...config.variants, ...(opts.extraVariants ?? [])];
  const ids = variants.map((v) => v.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate) throw new Error(`Two variants have the id ${duplicate}. Give each variant its own id.`);

  const n = (latest ?? 0) + 1;
  const roundDir = session.path("rounds", pad(n));
  // Reserve the round: a second `next` running at the same time fails here instead of writing over it.
  mkdirSync(session.path("rounds"), { recursive: true });
  try {
    mkdirSync(roundDir);
  } catch {
    throw new Error(`Round ${n} is already being created. Wait for the other \`etude next\` to finish.`);
  }
  try {
    return await fillRound(session, adapter, { n, roundDir, plan, screenPool, variants, statuses, allInputs, shortOfFresh, waitingFixes, opts });
  } catch (error) {
    rmSync(roundDir, { recursive: true, force: true });
    throw error;
  }
}

async function fillRound(
  session: Session,
  adapter: Adapter,
  { n, roundDir, plan, screenPool, variants, statuses, allInputs, shortOfFresh, waitingFixes, opts }: {
    n: number;
    roundDir: string;
    plan: Map<string, ItemKind>;
    screenPool: string[];
    variants: Variant[];
    statuses: Map<string, InputStatus>;
    allInputs: Map<string, InputRecord>;
    shortOfFresh: number;
    waitingFixes: number;
    opts: NextOptions;
  },
): Promise<Round> {
  const config = session.config;
  const outDir = join(roundDir, "out");
  mkdirSync(outDir, { recursive: true });

  // Regression gate. Deterministic adapters rerun every golden; others rerun a rotating sample.
  // Only outputs that changed (or failed) are shown: an identical accepted output needs no second look.
  // A rejected input keeps its old golden as a baseline, but it waits as a fix, not as a recheck.
  const deterministic = isDeterministic(config, adapter);
  let goldens = session.goldens().filter((g) => !plan.has(g.inputId) && allInputs.has(g.inputId) && statuses.get(g.inputId) !== "open");
  if (!deterministic) {
    const shown = new Map<string, number>();
    for (const r of session.roundNumbers()) {
      const past = session.round(r);
      for (const id of [...past.items.filter((it) => it.kind === "regression").map((it) => it.inputId), ...(past.unchanged ?? [])]) shown.set(id, (shown.get(id) ?? 0) + 1);
    }
    goldens = goldens
      .sort((a, b) => (shown.get(a.inputId) ?? 0) - (shown.get(b.inputId) ?? 0) || stableHash(a.inputId + n).localeCompare(stableHash(b.inputId + n)))
      .slice(0, opts.recheck ?? (opts.holdout ? 0 : (config.regressionSample ?? 2)));
  }
  const goldenRuns = await runCandidates(session, adapter, goldens.map((g) => allInputs.get(g.inputId)!), [variants[0]!], join(roundDir, "golden-check"));
  let regressions: { golden: Golden; candidate: Candidate }[] = [];
  const unchanged: string[] = [];
  for (const golden of goldens) {
    const [candidate] = goldenRuns.get(golden.inputId)!;
    if (unchangedFrom(golden, candidate!)) unchanged.push(golden.inputId);
    else regressions.push({ golden, candidate: candidate! });
  }
  // A judge rates every output the person will see. Changed rechecks are judged against the
  // accepted output; a trusted judge's confident pass hides them, like an identical output.
  const judging = hasJudge(session);
  const trusted = judging && judgeTrust(session).trusted;
  const judgments = new Map<string, Judgment>();
  const judgedSame: string[] = [];
  if (judging && regressions.length) {
    const cases = regressions.map(({ golden, candidate }) => caseFor(session, allInputs.get(golden.inputId)!, candidate, { ...golden, keep: keepNotes(session, golden) })).filter((c): c is JudgeCase => Boolean(c));
    for (const [id, j] of await runJudge(session, cases)) judgments.set(id, j);
    if (trusted) {
      const same = (id: string) => judgments.get(id)?.verdict === "accept" && (judgments.get(id)?.confidence ?? 0) >= 0.8;
      judgedSame.push(...regressions.filter((r) => same(r.golden.inputId)).map((r) => r.golden.inputId));
      regressions = regressions.filter((r) => !same(r.golden.inputId));
    }
  }
  if (!plan.size && !regressions.length && !screenPool.length)
    throw new Error("Nothing to review: no open, changed, or unseen inputs. Add inputs (etude add --generated).");

  const planned = [...plan.keys(), ...screenPool].map((id) => allInputs.get(id)!);
  const runs = await runCandidates(session, adapter, planned, variants, outDir);
  if (judging) {
    const cases = planned.map((input) => caseFor(session, input, runs.get(input.id)![0]!)).filter((c): c is JudgeCase => Boolean(c));
    for (const [id, j] of await runJudge(session, cases)) judgments.set(id, j);
  }
  // Screened inputs: the person sees what the judge flags (a reject, low confidence, an error)
  // and a sample of what it passed, so its passes stay audited. The rest are recorded, not shown.
  const screened: NonNullable<Round["screened"]> = [];
  if (screenPool.length) {
    const passed = screenPool.filter((id) => !runs.get(id)![0]!.error && judgments.get(id)?.verdict === "accept" && (judgments.get(id)?.confidence ?? 0) >= 0.8);
    const audit = new Set([...passed].sort((a, b) => stableHash(a + n).localeCompare(stableHash(b + n))).slice(0, Math.max(1, Math.ceil(passed.length / 10))));
    for (const id of screenPool) {
      if (passed.includes(id) && !audit.has(id)) screened.push({ inputId: id, confidence: judgments.get(id)?.confidence, note: judgments.get(id)?.note });
      else plan.set(id, "fresh");
    }
  }
  const items: RoundItem[] = [];
  for (const [id, kind] of plan) {
    const item: RoundItem = { inputId: id, kind, candidates: runs.get(id)!, ...(judgments.has(id) ? { judgment: judgments.get(id) } : {}) };
    const prev = kind === "revision" ? lastShown(session, id) : undefined;
    if (prev) {
      const before = primary(prev.item);
      item.baseline = { label: "previous", round: prev.n, version: before?.version ?? "?", renderFile: before?.renderFile, metrics: before?.metrics };
      item.priorFeedback = prev.feedback;
    }
    if (opts.notes?.items?.[id]) item.response = opts.notes.items[id];
    items.push(item);
  }
  for (const { golden, candidate } of regressions) {
    const baseline: Baseline = { label: "golden", round: golden.round, version: golden.version, renderFile: golden.renderFile, metrics: golden.metrics };
    items.push({ inputId: golden.inputId, kind: "regression", candidates: [candidate], baseline, response: opts.notes?.items?.[golden.inputId], ...(judgments.has(golden.inputId) ? { judgment: judgments.get(golden.inputId) } : {}) });
  }

  const round: Round = {
    n,
    createdAt: new Date().toISOString(),
    version: artifactVersion(variants[0]!.artifact ?? config.artifact),
    goal: config.goal,
    summary: opts.notes?.summary,
    variants,
    items,
    ...(unchanged.length ? { unchanged } : {}),
    ...(shortOfFresh ? { shortOfFresh } : {}),
    ...(waitingFixes ? { waitingFixes } : {}),
    ...(judgedSame.length ? { judgedSame } : {}),
    ...(screened.length ? { screened } : {}),
  };
  writeJson(join(roundDir, "round.json"), round);
  snapshotProgram(variants[0]!.artifact ?? config.artifact, join(roundDir, "program"));
  if (existsSync(session.path("rules.md"))) copyFileSync(session.path("rules.md"), join(roundDir, "rules.md"));
  session.log({ event: "round", n, version: round.version, items: items.map((i) => [i.inputId, i.kind]) });
  return round;
}

/** What the person said to keep in an accepted output, from the round that accepted it. */
function keepNotes(session: Session, golden: Golden): string[] {
  const f = session.feedback(golden.round)?.items[golden.inputId];
  return [...(f?.pins ?? []).filter((p) => p.tone === "like").map((p) => p.note), ...(f?.note ? [f.note] : [])];
}

/** Dry run: how do goldens and open items look at the current artifact? Creates no round. */
export async function check(session: Session, opts: { all?: boolean; noJudge?: boolean } = {}) {
  const config = session.config;
  const adapter = await loadAdapter(config.adapter);
  const inputs = new Map(session.inputs().map((i) => [i.id, i]));
  // Outputs of non-deterministic programs differ every run, so comparing goldens is meaningless here.
  const deterministic = isDeterministic(config, adapter);
  // --all reruns every golden anyway (ablation); the caller judges changed outputs.
  const goldens = deterministic || opts.all ? session.goldens().filter((g) => inputs.has(g.inputId)) : [];
  const open = [...session.statuses()].filter(([, s]) => s === "open").map(([id]) => inputs.get(id)!);
  const targets = [...goldens.map((g) => inputs.get(g.inputId)!), ...open];
  const runs = await runCandidates(session, adapter, targets, [config.variants[0]!], session.path(".check"));
  const changed = goldens.map((g) => ({ golden: g, now: runs.get(g.inputId)![0]! })).filter(({ golden, now }) => !unchangedFrom(golden, now));
  // With a judge, each changed output is judged against its accepted one: the oracle for ablation
  // when model outputs differ run to run.
  const judged = hasJudge(session) && !opts.noJudge
    ? await runJudge(session, changed.map(({ golden, now }) => caseFor(session, inputs.get(golden.inputId)!, now, { ...golden, keep: keepNotes(session, golden) })).filter((c): c is JudgeCase => Boolean(c)))
    : new Map<string, Judgment>();
  const changedGoldens = changed.map(({ golden, now }) => ({ id: golden.inputId, error: now.error, delta: metricDelta(golden.metrics, now.metrics), render: now.renderFile && session.path(now.renderFile), accepted: golden.renderFile && session.path(golden.renderFile), judgment: judged.get(golden.inputId) }));
  const openItems = open.map((input) => {
    const now = runs.get(input.id)![0]!;
    const prev = lastShown(session, input.id);
    const before = prev && primary(prev.item);
    return { id: input.id, error: now.error, changed: now.fingerprint !== before?.fingerprint, delta: metricDelta(before?.metrics, now.metrics), render: now.renderFile && session.path(now.renderFile) };
  });
  return { version: artifactVersion(config.artifact), deterministic, goldens: goldens.length, changedGoldens, openItems, judged: judged.size > 0 };
}

export function metricDelta(before?: Record<string, number>, after?: Record<string, number>) {
  const out: Record<string, string> = {};
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const a = before?.[key], b = after?.[key];
    if (a === b) continue;
    out[key] = `${fmt(a)} → ${fmt(b)}`;
  }
  return out;
}

function pinWhere(pin: Pin): string {
  const parts: string[] = [];
  if (pin.targetId) parts.push(`\`${pin.targetId}\``);
  if (pin.selector) parts.push(`element \`${pin.selector}\``);
  if (pin.quote !== undefined) parts.push(`"${clip(pin.quote, 160)}"`);
  if (pin.url) parts.push(`at ${pin.url}`);
  if (!parts.length) parts.push(`(${Math.round(pin.x ?? 0)}, ${Math.round(pin.y ?? 0)})`);
  return `on ${parts.join(" ")}`;
}

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n)}…` : text);
const fmt = (v?: number) => (v === undefined ? "–" : Number.isInteger(v) ? String(v) : v.toFixed(1));

/** Persist feedback and promote accepted primary candidates to goldens. */
export function submitFeedback(session: Session, feedback: Feedback) {
  if (feedback.round !== session.latestRound()) throw new Error(`Round ${feedback.round} is not the latest round.`);
  const round = session.round(feedback.round);
  const accepted = round.items.filter((item) => feedback.items[item.inputId]?.verdict === "accept");
  const failed = accepted.filter((item) => !primary(item) || primary(item)!.error).map((item) => item.inputId);
  if (failed.length) throw new Error(`Cannot accept ${failed.join(", ")}: the output failed. Mark it needs work or skip.`);
  // Copy accepted outputs next to the goldens: rounds/ is scratch (gitignored), goldens are kept.
  // Each round gets its own folder, so baselines that earlier rounds point at stay as they were.
  const filesDir = join("goldens", "files", pad(round.n));
  const keep = (file?: string) => {
    if (!file) return undefined;
    const to = join(filesDir, basename(file));
    copyFileSync(session.path(file), session.path(to));
    return to;
  };
  if (accepted.length) mkdirSync(session.path(filesDir), { recursive: true });
  // Promote first and publish feedback.json last: a failed copy leaves the round open to resubmit.
  for (const item of accepted) {
    const cand = primary(item)!;
    const golden: Golden = {
      inputId: item.inputId,
      round: round.n,
      candidateId: cand.id,
      version: cand.version,
      fingerprint: cand.fingerprint,
      outputFile: keep(cand.outputFile),
      renderFile: keep(cand.renderFile),
      metrics: cand.metrics,
      acceptedAt: feedback.submittedAt,
    };
    writeJson(session.path("goldens", `${item.inputId}.json`), golden);
  }
  writeJson(session.path("rounds", pad(feedback.round), "feedback.json"), feedback);
  session.log({ event: "feedback", n: round.n, verdicts: Object.fromEntries(Object.entries(feedback.items).map(([k, v]) => [k, v.verdict])) });
}

/** Markdown digest of a round's feedback, written for the climber. */
export function digest(session: Session, n = session.latestRound()): string {
  if (n === undefined) return "No rounds yet.";
  const round = session.round(n);
  const fb = session.feedback(n);
  const lines: string[] = [`# Round ${n} feedback (artifact ${round.version})`, ""];
  if (!fb) return lines.concat("_Not submitted yet._").join("\n");
  lines.push(`**Goal:** ${session.config.goal}`, "");
  if (round.goal && round.goal !== session.config.goal) lines.push(`_This round ran under an earlier goal: ${round.goal}_`, "");
  if (fb.overall) lines.push(`**Overall:** ${fb.overall}`, "");
  const rank: Record<string, number> = { reject: 0, accept: 1, skip: 2 };
  const items = [...round.items].sort((a, b) => (rank[fb.items[a.inputId]?.verdict ?? "reject"] ?? 0) - (rank[fb.items[b.inputId]?.verdict ?? "reject"] ?? 0));
  const quiet: string[] = [];
  for (const item of items) {
    const f: ItemFeedback | undefined = fb.items[item.inputId];
    const cand = primary(item);
    const verdict = (f?.verdict ?? "unreviewed").toUpperCase();
    const review = reviewItem(item, f);
    const judgeNews = review && (review.agree === false || review.deleted.length || review.edited.length);
    const ownPins = (f?.pins ?? []).filter((p) => !(f?.judgeSeen === "after" && p.judge !== undefined && item.judgment?.pins?.[p.judge]?.note === p.note));
    if ((f?.verdict === "accept" || f?.verdict === "skip") && !f.note && !ownPins.length && !judgeNews) {
      quiet.push(`${item.inputId} ${verdict} (${item.kind}${f.pick ? `, preferred ${f.pick}` : ""})`);
      continue;
    }
    lines.push(`## ${item.inputId}: ${verdict} (${item.kind})`);
    if (f?.pick) lines.push(`- preferred: ${f.pick} (of ${item.candidates.map((c) => c.id).join(", ")})`);
    const input = session.input(item.inputId);
    lines.push(`- input: ${clip(typeof input.data === "string" ? input.data : JSON.stringify(input.data), 400)}`);
    const indent = (text: string) => ["", ...text.split("\n").map((l) => `    ${l}`), ""];
    for (const c of item.candidates) {
      if (!c.renderFile) continue;
      const body = () => readFileSync(session.path(c.renderFile!), "utf8");
      if (c.renderFile.endsWith(".txt")) lines.push(`- output ${c.id}:`, ...indent(body()));
      else if (c.renderFile.endsWith(".app.json")) {
        const view = JSON.parse(body()) as AppView;
        lines.push(`- app ${c.id}: ${view.url ?? view.dir} (${view.marks?.length ?? 0} marks)`);
        if (view.text) lines.push(...indent(view.text));
      } else lines.push(`- render ${c.id}: ${session.path(c.renderFile)}`);
    }
    if (cand?.metrics && Object.keys(cand.metrics).length) lines.push(`- metrics: ${Object.entries(cand.metrics).map(([k, v]) => `${k}=${fmt(v)}`).join(", ")}`);
    if (item.baseline) lines.push(`- vs ${item.baseline.label} (r${item.baseline.round}): ${JSON.stringify(metricDelta(item.baseline.metrics, cand?.metrics))}`);
    if (item.priorFeedback?.note) lines.push(`- earlier note: ${item.priorFeedback.note}`);
    if (f?.note) lines.push(`- **note:** ${f.note}`);
    // Judge comments revealed after a blind rating and left untouched aren't the person's words.
    const untouched = (pin: Pin) => f?.judgeSeen === "after" && pin.judge !== undefined && item.judgment?.pins?.[pin.judge]?.note === pin.note;
    for (const pin of (f?.pins ?? []).filter((p) => !untouched(p))) lines.push(`- ${pin.tone === "like" ? "**keep**" : "**fix**"} ${pin.candidateId && item.candidates.length > 1 ? `[${pin.candidateId}] ` : ""}${pinWhere(pin)}: ${pin.note}${pin.judge !== undefined ? ` (judge's comment, ${pin.note === item.judgment?.pins?.[pin.judge]?.note ? "kept" : "edited"} by the person)` : ""}`);
    const j = item.judgment;
    if (j?.error) lines.push(`- judge failed: ${clip(j.error, 200)}`);
    else if (j) {
      lines.push(`- judge: ${j.verdict?.toUpperCase()} (${pct(j.confidence)})${j.note ? `: ${j.note}` : ""}${review?.agree === false ? ` **the person said ${review.person?.toUpperCase()}${review.blind ? ", rating blind" : ""}**` : ""}`);
      for (const e of review?.edited ?? []) lines.push(`- judge comment edited: "${clip(e.from, 200)}" → "${clip(e.to, 200)}"`);
      for (const d of review?.deleted ?? []) lines.push(`- judge comment deleted (wrong): "${clip(d, 200)}"`);
      if (review?.missed.length) lines.push(`- judge missed: ${review.missed.map((m) => `"${clip(m, 160)}"`).join("; ")}`);
      if (review?.unreviewed.length) lines.push(`- judge comments shown after a blind rating, left as is (not reviewed): ${review.unreviewed.map((m) => `"${clip(m, 120)}"`).join("; ")}`);
    }
    lines.push("");
  }
  if (quiet.length) lines.push("## Without comments", ...quiet.map((q) => `- ${q}`), "");
  if (round.unchanged?.length) lines.push(`Rechecked and identical to the accepted output (not shown): ${round.unchanged.join(", ")}`, "");
  if (round.judgedSame?.length) lines.push(`Rechecked, changed, and passed by the judge against the accepted output (not shown): ${round.judgedSame.join(", ")}`, "");
  if (round.screened?.length) lines.push(`New inputs the judge passed without a human look (not shown): ${round.screened.map((x) => x.inputId).join(", ")}`, "");
  const judged = round.items.map((i) => reviewItem(i, fb.items[i.inputId])).filter((r) => r?.agree !== undefined);
  if (judged.length) {
    const agreed = judged.filter((r) => r!.agree).length, blind = judged.filter((r) => r!.blind);
    const sum = (k: "kept" | "edited" | "deleted" | "missed") => judged.reduce((a, r) => a + r![k].length, 0);
    const trust = judgeTrust(session);
    lines.push("## Judge",
      `- verdicts: agreed on ${agreed} of ${judged.length}${blind.length ? ` (blind: ${blind.filter((r) => r!.agree).length} of ${blind.length})` : ""}`,
      `- comments: ${sum("kept")} kept, ${sum("edited")} edited, ${sum("deleted")} deleted, ${sum("missed")} missed`,
      `- ${trust.trusted ? "trusted: it can screen new inputs (etude next --screen N)" : `not trusted yet: ${trust.reasons.join("; ")}`}`,
      "- Update judge/judge.md from disagreements, edits, deletions, and misses (and judge/judge.ts if its prompt is the problem), then run `etude judge <session> --eval` to measure it on every rated output.",
      "");
  }
  if (n === session.latestRound()) {
    lines.push(`Next: apply this feedback (rules.md, program), run \`etude check ${session.config.name}\`, then \`etude next ${session.config.name} --notes <file>\` for round ${n + 1}. Finish the session only if the person asked to finish it.`);
  }
  return lines.join("\n");
}

/**
 * Default import. A JSON array of examples, each one of:
 *   a bare input;
 *   { id?, title?, input, output? }  an input, with an example of a good output;
 *   { id?, title?, output }          an example output with no input (a reference).
 * With `outputs`, bare entries are reference outputs instead of inputs.
 */
function defaultImport(raw: any, file: string, outputs = false): Omit<InputRecord, "source">[] {
  const base = file.replace(/^.*\//, "").replace(/\.json(\.gz)?$/, "");
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item, i) => {
    const obj = item && typeof item === "object" && !Array.isArray(item);
    const hasInput = obj && "input" in item;
    const wrappedOutput = obj && !hasInput && "output" in item;
    const reference = !hasInput && (wrappedOutput || outputs);
    const wrapped = hasInput || wrappedOutput;
    const id = (wrapped && item.id) || (list.length === 1 ? base : `${base}-${i + 1}`);
    return {
      id: String(id).replace(/[^\w.-]/g, "_"),
      title: wrapped ? item.title : undefined,
      reference: reference || undefined,
      data: hasInput ? item.input : reference ? undefined : item,
      expected: wrapped ? item.output : reference ? item : undefined,
    };
  });
}

export function importInputs(
  session: Session,
  adapter: Adapter,
  files: string[],
  opts: { source: "seed" | "generated"; split?: "train" | "holdout"; tags?: string[]; options?: Record<string, unknown>; outputs?: boolean },
) {
  const added: string[] = [];
  for (const file of files) {
    const bytes = readFileSync(file);
    const text = (file.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8");
    // A non-JSON file (an email, an essay, a code file) is one example as is.
    const raw = /\.json(\.gz)?$/.test(file) ? JSON.parse(text) : text;
    const records = (!opts.outputs && adapter.importInputs?.(raw, file, opts.options ?? {})) || defaultImport(raw, file, opts.outputs);
    for (const base of records) {
      const record: InputRecord = {
        ...base,
        source: (base as InputRecord).source ?? opts.source,
        split: opts.split ?? base.split ?? "train",
        tags: [...new Set([...(base.tags ?? []), ...(opts.tags ?? [])])],
      };
      if (!/^[\w.-]+$/.test(record.id)) throw new Error(`Input id must be filename-safe: ${record.id}`);
      const existing = session.path("inputs", `${record.id}.json`);
      if (existsSync(existing)) {
        // Rounds, feedback, and goldens refer to inputs by id, so an id keeps its data and split.
        const old = readJson<InputRecord>(existing);
        if (old.split !== record.split || stableHash([old.data, old.expected]) !== stableHash([record.data, record.expected]))
          throw new Error(`Input ${record.id} already exists with different data or split. Give ${file}'s inputs distinct ids.`);
      }
      writeJson(session.path("inputs", `${record.id}.json`), record);
      added.push(record.id);
    }
  }
  return added;
}
