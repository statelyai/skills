// The judge: a second program that rates outputs before the person does. Its verdicts are
// suggestions and its comments are drafts the person keeps, edits, or deletes. Those edits are
// the judge's feedback, and agreement measures whether its verdicts can be trusted.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ROOT, Session, artifactVersion, readJson } from "./session.ts";
import { pageText } from "./snapshot.ts";
import type { Candidate, Feedback, InputRecord, ItemFeedback, Judgment, Round, RoundItem, StopRule } from "./types.ts";

const exec = promisify(execFile);

export const DEFAULT_STOP: StopRule = { firstTry: 0.9, rounds: 2, minItems: 3, judgeAgreement: 0.85 };
export const stopRule = (session: Session): StopRule => ({ ...DEFAULT_STOP, ...session.config.stop });

const ENTRIES = ["judge.ts", "judge.mjs", "judge.js"];
const judgeEntry = (session: Session) => ENTRIES.find((f) => existsSync(session.path("judge", f)));
export const hasJudge = (session: Session) => Boolean(judgeEntry(session));

/** Write the starter judge into <session>/judge. */
export function initJudge(session: Session): string {
  const dir = session.path("judge");
  if (hasJudge(session)) throw new Error(`The session already has a judge: ${dir}`);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(ROOT, "adapters", "program", "judge-starter.ts"), join(dir, "judge.ts"));
  if (!existsSync(join(dir, "judge.md")))
    writeFileSync(join(dir, "judge.md"), "# Judge notes\n\n<!-- Where the judge's verdicts or comments were wrong, and what to do instead. One line each: - J1: <note>. (from r<round>: <inputIds>) -->\n");
  return dir;
}

/** What the judge sees of one output. */
export interface JudgeCase {
  id: string;
  input: InputRecord;
  output: unknown;
  rendered?: { kind: string; body: string };
  /** A 1280x900 screenshot of a page output (absolute path), when Chrome took one. */
  screenshot?: string;
  /** An accepted output for this input, and what the person said to keep in it. */
  reference?: { output: unknown; rendered?: { kind: string; body: string }; keep?: string[] };
}

const KIND_BY_EXT: [RegExp, string][] = [[/\.app\.json$/, "app"], [/\.svg$/, "svg"], [/\.html$/, "html"], [/\.txt$/, "text"]];
const MAX_BODY = 60_000;

/** A candidate's rendered output, as the judge reads it. */
export function renderedOf(session: Session, file?: string): { kind: string; body: string } | undefined {
  if (!file || !existsSync(session.path(file))) return undefined;
  const kind = KIND_BY_EXT.find(([re]) => re.test(file))?.[1] ?? "text";
  const body = readFileSync(session.path(file), "utf8");
  return { kind, body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}\n…(cut at ${MAX_BODY} characters)` : body };
}

/** A live app's render is only its address and marks; add the text of the page as loaded. */
function withPageText(session: Session, rendered: { kind: string; body: string } | undefined, cand: Candidate) {
  if (!rendered || rendered.kind !== "app" || !cand.snapshot?.dom || !existsSync(session.path(cand.snapshot.dom))) return rendered;
  const text = pageText(readFileSync(session.path(cand.snapshot.dom), "utf8"));
  return { ...rendered, body: `${rendered.body}\n\nPage text:\n${text.slice(0, MAX_BODY)}` };
}

export function caseFor(session: Session, input: InputRecord, cand: Candidate, reference?: { outputFile?: string; renderFile?: string; keep?: string[] }): JudgeCase | undefined {
  if (cand.error || !cand.outputFile) return undefined;
  return {
    id: input.id,
    input,
    output: readJson(session.path(cand.outputFile)),
    rendered: withPageText(session, renderedOf(session, cand.renderFile), cand),
    screenshot: cand.snapshot?.screenshot && session.path(cand.snapshot.screenshot),
    reference: reference?.outputFile
      ? { output: readJson(session.path(reference.outputFile)), rendered: renderedOf(session, reference.renderFile), keep: reference.keep?.length ? reference.keep : undefined }
      : undefined,
  };
}

/** Run the judge on each case. Results by case id. A failed judge run gives { error }, never throws. */
export async function runJudge(session: Session, cases: JudgeCase[]): Promise<Map<string, Judgment>> {
  const out = new Map<string, Judgment>();
  const entry = judgeEntry(session);
  if (!entry || !cases.length) return out;
  const config = session.config;
  const dir = session.path("judge");
  const version = artifactVersion(dir);
  const scratch = mkdtempSync(join(tmpdir(), "etude-judge-"));
  try {
    const jobFile = join(scratch, "job.json"), outFile = join(scratch, "out.json");
    writeFileSync(jobFile, JSON.stringify({
      inputs: cases.map((c) => ({ id: c.id, data: { input: c.input.data, title: c.input.title, output: c.output, rendered: c.rendered, screenshot: c.screenshot, reference: c.reference } })),
      options: { ...config.adapterOptions, ...config.judge, entry, deterministic: undefined },
      context: { goal: config.goal, rules: session.rules, examples: [] },
    }));
    await exec(process.execPath, [join(ROOT, "adapters", "program", "runner.ts"), dir, jobFile, outFile], {
      cwd: dir,
      maxBuffer: 64 << 20,
      timeout: Number(config.judge?.timeoutMs ?? 15 * 60_000),
    });
    const results = readJson<Record<string, { output?: unknown; error?: string; usage?: Judgment["usage"] }>>(outFile);
    for (const c of cases) {
      const r = results[c.id];
      out.set(c.id, r?.error !== undefined || !r ? { error: r?.error ?? "judge returned no result", version, usage: r?.usage } : { ...normalize(r.output, c.rendered), version, usage: r.usage });
    }
  } catch (error) {
    const e = error as { stderr?: string; message: string };
    const message = e.stderr?.trim().split("\n").slice(-6).join("\n") || e.message;
    for (const c of cases) out.set(c.id, { error: `judge failed: ${message}`, version });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return out;
}

/** Keep only well-formed fields, and place quoted comments in text outputs. */
function normalize(raw: unknown, rendered?: { kind: string; body: string }): Judgment {
  const o = (typeof raw === "string" ? parseLoose(raw) : raw) as Record<string, any> | undefined;
  if (!o || typeof o !== "object") return { error: "the judge returned no JSON object" };
  const verdict = o.verdict === "accept" || o.verdict === "reject" ? o.verdict : undefined;
  const confidence = typeof o.confidence === "number" ? Math.max(0, Math.min(1, o.confidence)) : undefined;
  const pins = (Array.isArray(o.pins) ? o.pins : [])
    .filter((p: any) => p && typeof p.note === "string" && p.note.trim())
    .map((p: any) => {
      const pin: NonNullable<Judgment["pins"]>[number] = { note: p.note.trim(), tone: p.tone === "like" ? "like" : "fix" };
      for (const k of ["quote", "targetId", "selector"] as const) if (typeof p[k] === "string" && p[k]) pin[k] = p[k];
      // A quote in a text output becomes a highlighted span, like a person's selection.
      if (pin.quote && rendered?.kind === "text") {
        const at = rendered.body.indexOf(pin.quote);
        if (at >= 0) [pin.start, pin.end] = [at, at + pin.quote.length];
      }
      return pin;
    });
  return {
    verdict,
    confidence,
    note: typeof o.note === "string" && o.note.trim() ? o.note.trim() : undefined,
    pins: pins.length ? pins : undefined,
    ...(verdict ? {} : { error: "the judge gave no verdict (accept or reject)" }),
  };
}

/** JSON from a model reply: the whole reply, a fenced block, or the outermost braces. */
export function parseLoose(text: string): unknown {
  for (const candidate of [text, /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try the next shape.
    }
  }
  return undefined;
}

// ---------- what the person did with the judge's take ----------

export interface JudgeReview {
  judge?: "accept" | "reject";
  person?: "accept" | "reject";
  /** Both gave a verdict: did they match? */
  agree?: boolean;
  /** The person rated before seeing the judge (rate first, or a holdout item). */
  blind: boolean;
  kept: string[];
  /** Judge comments shown after a blind rating and left as they were: no signal either way. */
  unreviewed: string[];
  edited: { from: string; to: string }[];
  deleted: string[];
  /** Fix comments the person wrote that the judge did not have. */
  missed: string[];
}

export function reviewItem(item: RoundItem, f?: ItemFeedback): JudgeReview | undefined {
  const j = item.judgment;
  if (!j || j.error || !f) return undefined;
  const person = f.verdict === "accept" || f.verdict === "reject" ? f.verdict : undefined;
  const pins = f.pins ?? [];
  const fromJudge = new Map(pins.filter((p) => p.judge !== undefined).map((p) => [p.judge!, p]));
  // Comments only count when the person saw them: a blind rating that never revealed the judge says nothing about them.
  const saw = f.judgeSeen !== undefined;
  const review: JudgeReview = {
    judge: j.verdict,
    person,
    agree: person && j.verdict ? person === j.verdict : undefined,
    blind: f.judgeSeen === "after" || (item.kind === "exam" && f.judgeSeen !== "before"),
    kept: [],
    unreviewed: [],
    edited: [],
    deleted: [],
    missed: saw ? pins.filter((p) => p.judge === undefined && p.tone !== "like").map((p) => p.note) : [],
  };
  if (saw)
    (j.pins ?? []).forEach((orig, i) => {
      const now = fromJudge.get(i);
      if (!now) review.deleted.push(orig.note);
      else if (now.note.trim() === orig.note.trim()) (f.judgeSeen === "after" ? review.unreviewed : review.kept).push(orig.note);
      else review.edited.push({ from: orig.note, to: now.note });
    });
  return review;
}

export interface JudgeRoundStats {
  n: number;
  compared: number;
  agreed: number;
  blindCompared: number;
  blindAgreed: number;
  kept: number;
  edited: number;
  deleted: number;
  missed: number;
}

export function judgeRoundStats(round: Round, fb?: Feedback): JudgeRoundStats | undefined {
  if (!fb || !round.items.some((i) => i.judgment)) return undefined;
  const s: JudgeRoundStats = { n: round.n, compared: 0, agreed: 0, blindCompared: 0, blindAgreed: 0, kept: 0, edited: 0, deleted: 0, missed: 0 };
  for (const item of round.items) {
    const r = reviewItem(item, fb.items[item.inputId]);
    if (!r) continue;
    if (r.agree !== undefined) {
      s.compared++;
      if (r.agree) s.agreed++;
      if (r.blind) {
        s.blindCompared++;
        if (r.agree) s.blindAgreed++;
      }
    }
    s.kept += r.kept.length;
    s.edited += r.edited.length;
    s.deleted += r.deleted.length;
    s.missed += r.missed.length;
  }
  return s;
}

/**
 * Whether the judge can stand in for the person: over its last 3 rounds, at least 8 verdicts
 * compared and agreement at the stop rule's level; blind ratings (if 4 or more) at least 0.8.
 */
export function judgeTrust(session: Session) {
  const rule = stopRule(session);
  const rounds = session.roundNumbers().map((n) => judgeRoundStats(session.round(n), session.feedback(n))).filter((s): s is JudgeRoundStats => Boolean(s?.compared)).slice(-3);
  const sum = (k: keyof JudgeRoundStats) => rounds.reduce((a, r) => a + r[k], 0);
  const compared = sum("compared"), agreed = sum("agreed"), blindCompared = sum("blindCompared"), blindAgreed = sum("blindAgreed");
  const agreement = compared ? agreed / compared : undefined;
  const blindAgreement = blindCompared ? blindAgreed / blindCompared : undefined;
  const reasons: string[] = [];
  if (compared < 8) reasons.push(`only ${compared} verdicts compared (need 8)`);
  else if (agreement! < rule.judgeAgreement) reasons.push(`agreement ${pct(agreement)} (need ${pct(rule.judgeAgreement)})`);
  if (blindCompared >= 4 && blindAgreement! < 0.8) reasons.push(`blind agreement ${pct(blindAgreement)} (need 80%)`);
  return { trusted: hasJudge(session) && !reasons.length, compared, agreement, blindCompared, blindAgreement, reasons };
}

export const pct = (x?: number) => (x === undefined ? "–" : `${Math.round(x * 100)}%`);

/** Rerun the current judge on outputs the person already rated, and compare verdicts. */
export async function evalJudge(session: Session, opts: { limit?: number } = {}) {
  const inputs = new Map(session.inputs().map((i) => [i.id, i]));
  const rated: { n: number; item: RoundItem; f: ItemFeedback }[] = [];
  for (const n of session.roundNumbers()) {
    const fb = session.feedback(n);
    if (!fb) continue;
    for (const item of session.round(n).items) {
      const f = fb.items[item.inputId];
      if ((f?.verdict === "accept" || f?.verdict === "reject") && item.candidates[0]?.outputFile && inputs.has(item.inputId)) rated.push({ n, item, f });
    }
  }
  const picked = rated.slice(-(opts.limit ?? 30));
  const cases = picked.map(({ n, item }) => {
    const c = caseFor(session, inputs.get(item.inputId)!, item.candidates[0]!);
    return c && { ...c, id: `${item.inputId}@${n}` };
  }).filter((c): c is JudgeCase => Boolean(c));
  const results = await runJudge(session, cases);
  const rows = picked.map(({ n, item, f }) => {
    const j = results.get(`${item.inputId}@${n}`);
    return { id: item.inputId, round: n, person: f.verdict as "accept" | "reject", judge: j?.verdict, confidence: j?.confidence, error: j?.error, judgeNote: j?.note, personNote: [f.note, ...(f.pins ?? []).map((p) => p.note)].filter(Boolean).join(" / ") };
  });
  const compared = rows.filter((r) => r.judge);
  const agreed = compared.filter((r) => r.judge === r.person).length;
  const costUsd = [...results.values()].reduce((a, j) => a + (j.usage?.costUsd ?? 0), 0);
  return { version: artifactVersion(session.path("judge")), rows, compared: compared.length, agreed, agreement: compared.length ? agreed / compared.length : undefined, costUsd };
}
