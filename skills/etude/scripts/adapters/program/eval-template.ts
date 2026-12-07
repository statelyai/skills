// Eval exported from an etude session. Reruns a program on every accepted input and fails when
// an output got worse. An output identical to the accepted one passes. A changed output passes
// when the judge (./judge) accepts it against the accepted one; with no judge it fails unless
// --allow-changed.
//
//   node eval.ts [--program <dir>] [--only id,id] [--allow-changed]
//
// Needs Node 24 or later, and `claude` or `codex` on PATH when the program or judge calls a model.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { promisify } from "node:util";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { program: { type: "string" }, only: { type: "string" }, "allow-changed": { type: "boolean" } } });

interface Case { id: string; title?: string; input: unknown; output: unknown; rendered?: { kind: string; body: string }; keep: string[] }
const config = JSON.parse(readFileSync(join(HERE, "eval.json"), "utf8"));
const only = values.only?.split(",");
const cases = (JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8")) as Case[]).filter((c) => !only || only.includes(c.id));
const rules = readFileSync(join(HERE, "rules.md"), "utf8");
const program = resolve(values.program ?? resolve(HERE, config.program));

async function run(dir: string, inputs: { id: string; data: unknown; options?: Record<string, unknown> }[], options: Record<string, unknown>, examples: unknown[]) {
  const scratch = mkdtempSync(join(tmpdir(), "etude-eval-"));
  try {
    const job = join(scratch, "job.json"), out = join(scratch, "out.json");
    writeFileSync(job, JSON.stringify({ inputs, options, context: { goal: config.goal, rules, examples } }));
    await exec(process.execPath, [join(HERE, "runner.ts"), dir, job, out], { cwd: dir, maxBuffer: 64 << 20 });
    return JSON.parse(readFileSync(out, "utf8")) as Record<string, { output?: unknown; error?: string }>;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** What a person would see of an output (a smaller version of the etude program adapter's render). */
function rendered(output: unknown): { kind: string; body: string } {
  if (typeof output === "string") return { kind: output.trimStart().startsWith("<svg") ? "svg" : "text", body: output };
  const o = (output ?? {}) as Record<string, unknown>;
  for (const [key, kind] of [["svg", "svg"], ["html", "html"], ["text", "text"], ["markdown", "text"]] as const) if (typeof o[key] === "string") return { kind, body: o[key] as string };
  return { kind: "text", body: JSON.stringify(output, null, 2) };
}

const examples = cases.map((c) => ({ inputId: c.id, input: c.input, output: c.output }));
const results = await run(program, cases.map((c) => ({ id: c.id, data: c.input, options: { __artifact: program } })), config.options, examples);

const changed = cases.filter((c) => !results[c.id]?.error && JSON.stringify(results[c.id]!.output) !== JSON.stringify(c.output));
const judgeEntry = ["judge.ts", "judge.mjs", "judge.js"].find((f) => existsSync(join(HERE, "judge", f)));
const verdicts: Record<string, { output?: any; error?: string }> = judgeEntry && changed.length
  ? await run(join(HERE, "judge"), changed.map((c) => ({ id: c.id, data: { input: c.input, title: c.title, output: results[c.id]!.output, rendered: rendered(results[c.id]!.output), reference: { output: c.output, rendered: c.rendered, keep: c.keep.length ? c.keep : undefined } } })), { ...config.options, ...config.judgeOptions, entry: judgeEntry }, [])
  : {};

const parse = (v: unknown): any => {
  if (typeof v !== "string") return v;
  for (const s of [v, /```(?:json)?\s*([\s\S]*?)```/.exec(v)?.[1], v.slice(v.indexOf("{"), v.lastIndexOf("}") + 1)]) {
    try {
      if (s) return JSON.parse(s);
    } catch {
      // Try the next shape.
    }
  }
};

let failed = 0;
for (const c of cases) {
  const r = results[c.id];
  let line: string;
  if (!r || r.error) line = `FAIL ${c.id}: ${(r?.error ?? "no result").split("\n")[0]}`;
  else if (!changed.includes(c)) line = `pass ${c.id}: same output`;
  else if (judgeEntry) {
    const j = verdicts[c.id];
    const v = parse(j?.output);
    line = j?.error ? `FAIL ${c.id}: judge failed: ${j.error.split("\n")[0]}` : v?.verdict === "accept" ? `pass ${c.id}: changed, judge accepts${v.note ? ` (${v.note})` : ""}` : `FAIL ${c.id}: changed, judge rejects: ${v?.note ?? JSON.stringify(v?.pins ?? v)}`;
  } else line = values["allow-changed"] ? `pass ${c.id}: changed (no judge)` : `FAIL ${c.id}: changed, and there is no judge to compare it (--allow-changed to pass)`;
  if (line.startsWith("FAIL")) failed++;
  console.log(line);
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
