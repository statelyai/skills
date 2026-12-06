export type Verdict = "accept" | "reject" | "skip";
export type ItemKind = "fresh" | "revision" | "regression" | "exam";
export type InputStatus = "unseen" | "open" | "golden" | "skipped";

export interface SessionConfig {
  name: string;
  goal: string;
  /** Earlier goals, oldest first. The goal can change at any time; rounds record the goal they ran under. */
  goals?: { goal: string; until: string; round?: number }[];
  adapter: string;
  adapterOptions: Record<string, unknown>;
  /** Directory the adapter runs against (e.g. a git worktree of the code being climbed). */
  artifact: string;
  /**
   * Candidates produced per input. The first is the primary (the thing being climbed):
   * verdicts, goldens and the regression gate apply to it. Others are references or
   * alternatives shown side by side.
   */
  variants: Variant[];
  /** Items per round, not counting rechecks: fixes first, then new inputs fill the rest. */
  roundSize?: number;
  /** Sessions made before roundSize: new inputs per round. Read only to derive a round size. */
  freshPerRound?: number;
  /** Consecutive first-sight accepts needed to call the rules "good enough". */
  streakTarget: number;
  /** Non-deterministic adapters: how many goldens to recheck per round. */
  regressionSample?: number;
  createdAt: string;
}

export interface Variant {
  id: string;
  label?: string;
  /** Defaults to the session artifact. */
  artifact?: string;
  /** Merged over the session adapterOptions. */
  options?: Record<string, unknown>;
}

export interface InputRecord {
  id: string;
  /** Holdout inputs are only drawn for exam rounds (etude next --holdout N). */
  split?: "train" | "holdout";
  title?: string;
  tags?: string[];
  source: "seed" | "generated";
  /** An example output with no input. Never run; only passed to the program as ctx.examples. */
  reference?: boolean;
  /** Why this input exists (for generated stress inputs). */
  note?: string;
  options?: Record<string, unknown>;
  data: unknown;
  /** An example of a good output for this input, if the human supplied one. */
  expected?: unknown;
}

export interface Candidate {
  id: string;
  version: string;
  outputFile?: string;
  renderFile?: string;
  metrics?: Record<string, number>;
  fingerprint?: string;
  error?: string;
}

export interface Baseline {
  label: "golden" | "previous";
  round: number;
  version: string;
  renderFile?: string;
  metrics?: Record<string, number>;
}

export interface RoundItem {
  inputId: string;
  kind: ItemKind;
  candidates: Candidate[];
  baseline?: Baseline;
  /** Feedback this item received last time it was shown. */
  priorFeedback?: ItemFeedback;
  /** What the climber changed in response to priorFeedback. */
  response?: string;
}

export interface RoundNotes {
  summary?: string;
  items?: Record<string, string>;
}

export interface Round {
  n: number;
  createdAt: string;
  version: string;
  goal?: string;
  summary?: string;
  variants: Variant[];
  items: RoundItem[];
  /** Accepted outputs rerun this round whose output came out identical. Not shown. */
  unchanged?: string[];
  /** How many fewer new inputs the round got than it asked for, because the unseen pool ran out. */
  shortOfFresh?: number;
  /** Rejected inputs left for a later round because the round was full. */
  waitingFixes?: number;
}

/**
 * A comment anchored to a spot in a drawing (x, y, targetId), a span of text (quote, start, end),
 * or an element of a page (selector, quote = its text, url).
 */
export interface Pin {
  x?: number;
  y?: number;
  quote?: string;
  start?: number;
  end?: number;
  candidateId?: string;
  targetId?: string;
  selector?: string;
  url?: string;
  /** "like" marks something to keep. Default: something to fix. */
  tone?: "like" | "fix";
  note: string;
}

export interface ItemFeedback {
  /** Absent when the person commented on an output without rating it. */
  verdict?: Verdict;
  pick?: string;
  note?: string;
  pins?: Pin[];
}

export interface Feedback {
  round: number;
  submittedAt: string;
  overall?: string;
  items: Record<string, ItemFeedback>;
}

export interface Golden {
  inputId: string;
  round: number;
  candidateId: string;
  version: string;
  fingerprint?: string;
  outputFile?: string;
  renderFile?: string;
  metrics?: Record<string, number>;
  acceptedAt: string;
}

export interface MetricInfo {
  label?: string;
  better: "lower" | "higher";
  /** Hard constraint: any nonzero value is a defect. */
  hard?: boolean;
}

export interface RunResult {
  output?: unknown;
  error?: string;
}

/**
 * svg: a drawing (click to comment). text: prose, code, JSON (select to comment).
 * html: a generated page (click elements to comment). app: a running app at a URL or a
 * folder of static files, with marks drawn over its elements (body is AppView JSON).
 */
export type RenderKind = "svg" | "text" | "html" | "app";

/** A live app to review. `marks` outline elements that the output refers to. */
export interface AppView {
  /** URL of a running app (a dev server), or */
  url?: string;
  /** a folder of static files to serve, opened at `entry` (default index.html). */
  dir?: string;
  entry?: string;
  marks?: { id: string; selector: string; label?: string; detail?: string }[];
  /** Optional text shown under the app, commentable like any text output. */
  text?: string;
}
export type Rendered = string | { kind: RenderKind; body: string };

export interface Example {
  inputId: string;
  /** Undefined for reference outputs supplied without an input. */
  input: unknown;
  output: unknown;
}

export interface Adapter {
  name: string;
  /** False when the same input can produce different outputs (e.g. LLM calls). Default true. */
  deterministic?: boolean;
  metricInfo?: Record<string, MetricInfo>;
  /** Turn a raw file (a fixture, a corpus) into one or more inputs. */
  importInputs?(raw: unknown, file: string, options: Record<string, unknown>): Omit<InputRecord, "source">[];
  run(args: {
    artifact: string;
    inputs: InputRecord[];
    options: Record<string, unknown>;
    /** The goal, the current rules, and accepted pairs plus human-supplied examples. */
    context: { goal: string; rules: string; examples: Example[] };
  }): Promise<Record<string, RunResult>>;
  /** A string is SVG markup. Tag hit-testable SVG elements with data-etude-id. */
  render(output: unknown, input: InputRecord): Rendered;
  metrics?(output: unknown, input: InputRecord): Record<string, number>;
  fingerprint?(output: unknown): string;
}
