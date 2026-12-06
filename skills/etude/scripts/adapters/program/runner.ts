// Runs a session's program in its own process: node runner.ts <artifact> <job.json> <out.json>
// The program is <artifact>/run.ts (or run.mjs / run.js, or options.entry):
//
//   export default async function run(input, ctx) { return output }
//
// ctx.llm(prompt, { system?, model?, tools?, cwd? }) calls a model through a local agent CLI:
//   `claude -p` (default when installed) or `codex exec` (options.llm = "codex", or when only
//   codex is installed). No tools by default. `tools: ["Read", "Grep", "Glob"]` with `cwd` lets
//   it read a codebase (codex: a read-only sandbox in `cwd`).
// ctx.goal is the session goal. ctx.rules is rules.md.
// ctx.examples holds accepted outputs and human-supplied examples (never the current input's).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface Example {
  inputId: string;
  input: unknown;
  output: unknown;
}
interface Job {
  inputs: { id: string; data: unknown; options?: Record<string, unknown> }[];
  options: Record<string, any>;
  context: { goal: string; rules: string; examples: Example[] };
}

const [artifact, jobFile, outFile] = process.argv.slice(2) as [string, string, string];
const job = JSON.parse(readFileSync(jobFile, "utf8")) as Job;

interface LlmOptions {
  system?: string;
  model?: string;
  /** Built-in tools to allow, e.g. ["Read", "Grep", "Glob"]. Default none. */
  tools?: string[];
  /** Working directory for tool use. */
  cwd?: string;
}

const onPath = (bin: string) => {
  try {
    execFileSync("which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const backend: "claude" | "codex" = job.options.llm ?? process.env.ETUDE_LLM ?? (onPath("claude") ? "claude" : "codex");

// Model calls in flight. On a timeout the adapter stops this process (SIGTERM); stop them too,
// or a retry can start a second call for the same input while the first one still runs.
const children = new Set<ReturnType<typeof spawn>>();
process.on("SIGTERM", () => {
  for (const child of children) child.kill();
  process.exit(143);
});

function exec(bin: string, args: string[], stdin: string, cwd?: string): Promise<string> {
  return new Promise((ok, fail) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], cwd });
    children.add(child);
    child.on("exit", () => children.delete(child));
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", fail);
    child.on("close", (code) => (code === 0 ? ok(out.trim()) : fail(new Error(`${bin} exited ${code}: ${err.trim().slice(-500)}`))));
    child.stdin.end(stdin);
  });
}

async function llm(prompt: string, opts: LlmOptions = {}): Promise<string> {
  const tools = opts.tools ?? [];
  const model = opts.model ?? job.options.model;
  if (backend === "claude") {
    const args = ["-p", "--model", model ?? "sonnet", "--tools", tools.join(","), "--no-session-persistence", "--output-format", "text"];
    if (tools.length) args.push("--allowedTools", ...tools);
    if (opts.system) args.push("--system-prompt", opts.system);
    return exec("claude", args, prompt, opts.cwd);
  }
  // codex exec has no system prompt or tool list: the system text leads the prompt, and the
  // agent runs in a read-only sandbox, in `cwd` when tools were asked for, else an empty folder.
  const scratch = mkdtempSync(join(tmpdir(), "etude-codex-"));
  try {
    const last = join(scratch, "last.txt");
    const args = ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", tools.length && opts.cwd ? opts.cwd : scratch, "-o", last];
    // Claude model aliases mean nothing to codex; use its configured default.
    if (model && !/^(sonnet|opus|haiku|fable|claude)/.test(model)) args.push("-m", model);
    args.push("-");
    const text = [opts.system && `<instructions>\n${opts.system}\n</instructions>`, tools.length ? "" : "Answer from this message alone; don't run commands.", prompt].filter(Boolean).join("\n\n");
    await exec("codex", args, text);
    return readFileSync(last, "utf8").trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const entry = job.options.entry
    ? resolve(artifact, job.options.entry)
    : ["run.ts", "run.mjs", "run.js"].map((f) => join(artifact, f)).find(existsSync);
  if (!entry || !existsSync(entry)) throw new Error(`No program found. Write ${join(artifact, "run.ts")} exporting a default run(input, ctx).`);
  const run = (await import(pathToFileURL(entry).href)).default as (input: unknown, ctx: unknown) => unknown;

  const out: Record<string, { output?: unknown; error?: string }> = {};
  const queue = [...job.inputs];
  const worker = async () => {
    for (let input = queue.shift(); input; input = queue.shift()) {
      const ctx = {
        llm,
        goal: job.context.goal,
        rules: job.context.rules,
        examples: job.context.examples.filter((e) => e.inputId !== input!.id),
        options: { ...job.options, ...input.options },
        inputId: input.id,
      };
      try {
        const output = await run(input.data, ctx);
        if (output === undefined) throw new Error("run returned undefined. Return a string or a JSON value.");
        // Serialize here, so an output JSON can't hold (a cycle, a BigInt) fails this input only.
        out[input.id] = { output: JSON.parse(JSON.stringify(output)) };
      } catch (error) {
        out[input.id] = { error: error instanceof Error ? (error.stack ?? error.message) : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Number(job.options.concurrency ?? 4) }, worker));
  writeFileSync(outFile, JSON.stringify(out));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
