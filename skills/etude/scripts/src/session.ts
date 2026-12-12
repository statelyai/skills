import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  Adapter,
  Feedback,
  Golden,
  InputRecord,
  InputStatus,
  Round,
  SessionConfig,
} from "./types.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const pad = (n: number) => String(n).padStart(3, "0");

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

export function stableHash(value: unknown): string {
  return createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12);
}

/**
 * Where a session lives. A bare name means `.etude/<name>` in the current project
 * (the git root, or the current directory outside a repo); anything else is a path.
 */
export function sessionDir(arg: string): string {
  if (existsSync(join(resolve(arg), "session.json"))) return resolve(arg);
  if (/^[\w.-]+$/.test(arg)) return join(projectRoot(process.cwd()), ".etude", arg);
  return resolve(arg);
}

export function projectRoot(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return resolve(dir);
  }
}

export class Session {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = sessionDir(dir);
    if (!existsSync(join(this.dir, "session.json")))
      throw new Error(`No session at ${this.dir} (missing session.json). Run \`etude init\`.`);
  }

  path(...parts: string[]) {
    return join(this.dir, ...parts);
  }

  /** The config, with the program path resolved against the session folder. */
  get config(): SessionConfig {
    const config = readJson<SessionConfig>(this.path("session.json"));
    return { ...config, artifact: resolve(this.dir, config.artifact) };
  }

  get rules(): string {
    const file = this.path("rules.md");
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  log(event: Record<string, unknown>) {
    appendFileSync(this.path("log.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
  }

  inputs(): InputRecord[] {
    const dir = this.path("inputs");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => readJson<InputRecord>(join(dir, f)));
  }

  input(id: string): InputRecord {
    return readJson(this.path("inputs", `${id}.json`));
  }

  roundNumbers(): number[] {
    const dir = this.path("rounds");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((d) => /^\d+$/.test(d) && existsSync(join(dir, d, "round.json")))
      .map(Number)
      .sort((a, b) => a - b);
  }

  round(n: number): Round {
    return readJson(this.path("rounds", pad(n), "round.json"));
  }

  feedback(n: number): Feedback | undefined {
    const file = this.path("rounds", pad(n), "feedback.json");
    return existsSync(file) ? readJson(file) : undefined;
  }

  latestRound(): number | undefined {
    return this.roundNumbers().at(-1);
  }

  goldens(): Golden[] {
    const dir = this.path("goldens");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => readJson<Golden>(join(dir, f)));
  }

  golden(id: string): Golden | undefined {
    const file = this.path("goldens", `${id}.json`);
    return existsSync(file) ? readJson(file) : undefined;
  }

  /** Status of every runnable input (not reference outputs), derived from rounds + feedback. */
  statuses(): Map<string, InputStatus> {
    const status = new Map<string, InputStatus>(this.inputs().filter((i) => !i.reference).map((i) => [i.id, "unseen"]));
    for (const n of this.roundNumbers()) {
      const round = this.round(n);
      const fb = this.feedback(n);
      for (const s of round.screened ?? []) status.set(s.inputId, "judged");
      for (const item of round.items) {
        const verdict = fb?.items[item.inputId]?.verdict;
        if (verdict === "accept") status.set(item.inputId, "golden");
        else if (verdict === "skip") status.set(item.inputId, "skipped");
        else status.set(item.inputId, "open");
      }
    }
    return status;
  }

  /** Per-round first-sight acceptance and the current fresh-accept streak. */
  stats() {
    const rounds = this.roundNumbers().map((n) => {
      const round = this.round(n);
      const fb = this.feedback(n);
      const count = (kind: string, verdict: string) =>
        round.items.filter((i) => i.kind === kind && fb?.items[i.inputId]?.verdict === verdict).length;
      return {
        n,
        version: round.version,
        submitted: Boolean(fb),
        fresh: { accept: count("fresh", "accept"), reject: count("fresh", "reject"), skip: count("fresh", "skip") },
        revision: { accept: count("revision", "accept"), reject: count("revision", "reject") },
        regression: { accept: count("regression", "accept"), reject: count("regression", "reject") },
        exam: { accept: count("exam", "accept"), reject: count("exam", "reject"), skip: count("exam", "skip") },
      };
    });
    // Streak: consecutive first-sight accepts, most recent backwards. Skips don't break it.
    let streak = 0;
    outer: for (const n of [...this.roundNumbers()].reverse()) {
      const fb = this.feedback(n);
      if (!fb) continue;
      const fresh = this.round(n).items.filter((i) => i.kind === "fresh" || i.kind === "exam").reverse();
      for (const item of fresh) {
        const v = fb.items[item.inputId]?.verdict;
        if (v === "accept") streak++;
        else if (v === "reject") break outer;
      }
    }
    const holdout = new Set(this.inputs().filter((i) => i.split === "holdout").map((i) => i.id));
    const statusMap = this.statuses();
    const statuses = [...statusMap.values()];
    const by = (s: InputStatus) => statuses.filter((x) => x === s).length;
    return {
      rounds,
      streak,
      streakTarget: this.config.streakTarget,
      inputs: {
        total: statuses.length,
        unseen: by("unseen"),
        open: by("open"),
        golden: by("golden"),
        skipped: by("skipped"),
        judged: by("judged"),
        holdoutUnseen: [...statusMap].filter(([id, s]) => s === "unseen" && holdout.has(id)).length,
      },
    };
  }
}

/**
 * Version of the program. A git repo root: its commit, plus a hash of uncommitted changes
 * (`abc1234+9f2e01`). Any other folder: a hash of its files, so a program kept inside the
 * session (and committed with the project, or not) still gets a distinct version per edit.
 */
export function artifactVersion(dir: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 << 20 });
  try {
    if (realpathSync(git("rev-parse", "--show-toplevel").trim()) === realpathSync(dir)) {
      const sha = git("rev-parse", "--short", "HEAD").trim();
      // Uncommitted work counts: tracked edits, and new files that aren't ignored (a program
      // kept in .etude/ before its first commit).
      const untracked = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean).sort();
      const dirty = git("diff", "HEAD") + untracked.map((f) => `${f}\0${readFileSync(join(dir, f), "utf8")}`).join("\0");
      return dirty ? `${sha}+${stableHash(dirty).slice(0, 6)}` : sha;
    }
  } catch {
    // Not a repo, or a repo with no commits yet.
  }
  return `files-${filesHash(dir)}`;
}

const SKIP = new Set(["node_modules", ".git", ".DS_Store", ".etude"]);

/**
 * Copy a program folder into a round, so later work (ablation) can see the program as it was.
 * Skipped for a git worktree (its commits are the history) and for folders over 20 MB.
 */
export function snapshotProgram(dir: string, dest: string): boolean {
  try {
    if (realpathSync(execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) === realpathSync(dir)) return false;
  } catch {
    // Not a repo: snapshot below.
  }
  let size = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (SKIP.has(name)) continue;
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else size += st.size;
    }
  };
  walk(dir);
  if (size > 20 << 20) return false;
  cpSync(dir, dest, { recursive: true, filter: (src) => !SKIP.has(src.split(/[\\/]/).pop()!) });
  return true;
}

function filesHash(dir: string): string {
  const hash = createHash("sha1");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === "node_modules" || name === ".git" || name === ".DS_Store") continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else hash.update(relative(dir, p)).update("\0").update(readFileSync(p));
    }
  };
  if (existsSync(dir)) walk(dir);
  return hash.digest("hex").slice(0, 10);
}

export async function loadAdapter(name: string): Promise<Adapter> {
  const file = isAbsolute(name) || name.startsWith(".") ? resolve(name) : join(ROOT, "adapters", name, "index.ts");
  const mod = await import(pathToFileURL(file).href);
  return mod.default as Adapter;
}
