import { spawn } from "node:child_process";
import { copyFileSync, existsSync, openSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, Session, loadAdapter, readJson, sessionDir, writeJson } from "./session.ts";
import { check, createNextRound, digest, importInputs } from "./round.ts";
import { evalJudge, hasJudge, initJudge, judgeRoundStats, pct } from "./judge.ts";
import { money, stopStatus, usageByRound } from "./progress.ts";
import { lintRules } from "./rules.ts";
import { exportEval } from "./evalExport.ts";
import { serve } from "./server.ts";
import type { RoundNotes, SessionConfig, Variant } from "./types.ts";

const USAGE = `etude: shape a program by rating its outputs

A session is a name (stored in <project>/.etude/<name>) or a path.

  etude init <session> --goal <text> [--examples <file>] [--outputs]
        [--adapter program] [--artifact <dir>] [--options <json>] [--variants <json>] [--round-size 6] [--streak 8]
  etude goal <session> <text>                change the goal (kept in history; rounds record theirs)
  etude add <session> <files...> [--outputs] [--generated] [--holdout-split] [--tag <t>] [--options <json>]
        examples: a JSON array of inputs, { input, output? } pairs, or { output } references;
        a non-JSON file is one example. --outputs reads bare entries as example outputs.
  etude next <session> [--notes notes.json] [--size N] [--fresh N] [--inputs a,b] [--recheck N] [--variant id=path]... [--force]
                                             fixes first, then new inputs fill the round (at least 2 when size >= 4);
                                             --fresh N: exactly N new; --inputs: revise only these, new still fill the rest
  etude next <session> --holdout N           exam round: N unseen held-out inputs
  etude next <session> --screen N [--untrusted]
                                             run N new inputs; show only what the judge flags plus a sample it passed
  etude judge <session> --init               add a judge (judge/judge.ts, judge/judge.md): it rates outputs before you do
  etude judge <session> --eval [--limit 30]  rerun the judge on outputs you rated, and report agreement
  etude rules <session>                      rule upkeep: duplicate ids, rules without a source, rules similar enough to merge
  etude serve <session> [--port 4477] [--detach]
                                             review feed (next free port if taken; prints the URL).
                                             --detach starts it in the background and returns; reuses a running one
  etude stop <session>                       stop a detached feed
  etude wait <session> [--timeout <seconds>] block until the latest round is submitted, then print the digest.
                                             With --timeout, exit 2 if it isn't submitted by then
  etude digest <session> [--round N]
  etude check <session> [--all]              rerun accepted and open items at the current program, without a round
                                             (--all: every accepted item, also for model-calling programs)
  etude status <session>                     progress, whether the stop rule is met, judge trust, and spend
  etude export <session> [--out goldens.json]  accepted pairs as [{ id, input, output }], for tests or evals
  etude export <session> --eval [--out dir]  an eval suite: cases, rules, judge, and eval.ts that fails when outputs got worse

notes.json: { "summary": "what changed this round", "items": { "<inputId>": "response to its feedback" } }
`;

const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: {
    adapter: { type: "string" },
    artifact: { type: "string" },
    goal: { type: "string" },
    examples: { type: "string" },
    outputs: { type: "boolean" },
    recheck: { type: "string" },
    all: { type: "boolean" },
    out: { type: "string" },
    options: { type: "string" },
    fresh: { type: "string" },
    size: { type: "string" },
    "round-size": { type: "string" },
    streak: { type: "string" },
    generated: { type: "boolean" },
    "holdout-split": { type: "boolean" },
    tag: { type: "string", multiple: true },
    notes: { type: "string" },
    inputs: { type: "string" },
    variant: { type: "string", multiple: true },
    variants: { type: "string" },
    holdout: { type: "string" },
    force: { type: "boolean" },
    detach: { type: "boolean" },
    timeout: { type: "string" },
    port: { type: "string" },
    round: { type: "string" },
    screen: { type: "string" },
    untrusted: { type: "boolean" },
    init: { type: "boolean" },
    eval: { type: "boolean" },
    limit: { type: "string" },
  },
});

const dir = positionals[0];

/** The session's feed, if one is running: from .serve.json, checked by asking it. */
async function runningServer(session: Session): Promise<{ pid: number; port: number; url: string } | undefined> {
  if (!existsSync(session.path(".serve.json"))) return undefined;
  const info = readJson<{ pid: number; port: number; url: string }>(session.path(".serve.json"));
  try {
    const res = await fetch(`${info.url}/api/stamp`, { signal: AbortSignal.timeout(1000) });
    // Another session's feed can hold the port a stale .serve.json names.
    return res.ok && (await res.json()).dir === session.dir ? info : undefined;
  } catch {
    return undefined;
  }
}
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

/** A count option: undefined when absent, else a whole number of at least `min`. */
function count(name: string, value: string | undefined, min = 1): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) fail(`--${name} must be a whole number of at least ${min}, got ${value}`);
  return n;
}

async function main() {
  if (!command || command === "help" || command === "--help" || !dir) return console.log(USAGE);

  if (command === "init") {
    const root = sessionDir(dir!);
    if (existsSync(resolve(root, "session.json"))) fail(`Session already exists at ${root}`);
    if (!values.goal) fail("init needs --goal");
    const adapterName = values.adapter ?? "program";
    const adapter = await loadAdapter(adapterName);
    // By default the program lives in the session, versioned by a hash of its files.
    const artifact = resolve(values.artifact ?? resolve(root, "program"));
    mkdirSync(artifact, { recursive: true });
    // A new program starts from a working template that documents ctx.
    if (!values.artifact && adapterName === "program") copyFileSync(resolve(ROOT, "adapters/program/starter.ts"), resolve(artifact, "run.ts"));
    const config: SessionConfig = {
      name: root.split("/").filter((p) => p !== ".etude").at(-1)!,
      goal: values.goal!,
      adapter: adapterName,
      adapterOptions: values.options ? JSON.parse(values.options) : {},
      // Relative to the session, so the session still finds its program after the project moves.
      artifact: relative(root, artifact) || ".",
      variants: values.variants ? JSON.parse(values.variants) : [{ id: "main", label: "Output" }],
      // --fresh at init is from before round sizes; keep it so the size derives from it.
      ...(values.fresh && !values["round-size"] ? { freshPerRound: count("fresh", values.fresh, 0) } : { roundSize: count("round-size", values["round-size"]) ?? 6 }),
      streakTarget: count("streak", values.streak) ?? 8,
      createdAt: new Date().toISOString(),
    };
    writeJson(resolve(root, "session.json"), config);
    mkdirSync(resolve(root, "inputs"), { recursive: true });
    // Commit the goal, rules, examples, goldens and program. Rounds are scratch.
    // Add to an existing .gitignore rather than replace it.
    const gitignore = resolve(root, ".gitignore");
    const kept = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
    const missing = ["rounds/", "log.jsonl", ".check/", "serve.log", ".serve.json"].filter((l) => !kept.split("\n").includes(l));
    if (missing.length) writeFileSync(gitignore, `${kept}${kept && !kept.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
    writeFileSync(resolve(root, "rules.md"), `# Rules\n\n<!-- One rule per line: - R1: <rule>. (from r<round>: <inputIds>) -->\n`);
    console.log(`Initialized ${root} (adapter ${adapterName}, program ${artifact})`);
    if (values.examples) {
      const ids = importInputs(new Session(root), adapter, [values.examples], { source: "seed", outputs: values.outputs });
      console.log(`Added ${ids.length} example(s).`);
    }
    return;
  }

  const session = new Session(dir);

  switch (command) {
    case "add": {
      const adapter = await loadAdapter(session.config.adapter);
      const ids = importInputs(session, adapter, positionals.slice(1), {
        source: values.generated ? "generated" : "seed",
        split: values["holdout-split"] ? "holdout" : undefined,
        tags: values.tag,
        options: values.options ? JSON.parse(values.options) : undefined,
        outputs: values.outputs,
      });
      return console.log(`Added ${ids.length} example(s): ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ", …" : ""}`);
    }
    case "goal": {
      const goal = positionals.slice(1).join(" ").trim();
      if (!goal) return console.log(session.config.goal);
      // The stored config, not the resolved one, so the program path stays relative.
      const config = readJson<SessionConfig>(session.path("session.json"));
      config.goals = [...(config.goals ?? []), { goal: config.goal, until: new Date().toISOString(), round: session.latestRound() }];
      config.goal = goal;
      writeJson(session.path("session.json"), config);
      session.log({ event: "goal", goal });
      return console.log(`Goal: ${goal}`);
    }
    case "export": {
      if (values.eval) {
        const r = exportEval(session, values.out ?? session.path("eval"));
        return console.log(`Wrote an eval with ${r.cases} case(s)${r.judge ? " and the judge" : " (no judge: changed outputs fail)"} to ${r.out}\nRun it: node ${relative(process.cwd(), resolve(r.out, "eval.ts")) || "eval.ts"}`);
      }
      const pairs = session.goldens().map((g) => {
        const input = session.input(g.inputId);
        return { id: g.inputId, title: input.title, input: input.data, output: g.outputFile ? readJson(session.path(g.outputFile)) : undefined };
      });
      const out = resolve(values.out ?? session.path("goldens.json"));
      writeJson(out, pairs);
      return console.log(`Wrote ${pairs.length} accepted pair(s) to ${out}`);
    }
    case "next": {
      const variants: Variant[] = (values.variant ?? []).map((v) => {
        const [id, path] = v.split("=");
        if (!id || !path) fail(`--variant must be id=path, got ${v}`);
        return { id: id!, artifact: resolve(path!), options: session.config.variants[0]?.options };
      });
      const notes = values.notes ? readJson<RoundNotes>(values.notes) : undefined;
      const round = await createNextRound(session, {
        fresh: count("fresh", values.fresh, 0),
        size: count("size", values.size),
        inputs: values.inputs?.split(",").map((s) => s.trim()).filter(Boolean),
        extraVariants: variants,
        holdout: count("holdout", values.holdout),
        notes,
        allowUnsubmitted: values.force,
        recheck: values.recheck === "all" ? Infinity : count("recheck", values.recheck, 0),
        screen: count("screen", values.screen),
        untrusted: values.untrusted,
      });
      const kinds = (k: string) => round.items.filter((i) => i.kind === k).length;
      const errors = round.items.flatMap((i) => i.candidates.filter((c) => c.error).map((c) => `  ${i.inputId}.${c.id}: ${c.error}`));
      console.log(`Round ${round.n} @ ${round.version}: ${kinds("revision")} revised, ${kinds("regression")} recheck, ${kinds("fresh")} new, ${kinds("exam")} holdout${round.unchanged?.length ? ` (${round.unchanged.length} accepted unchanged, hidden)` : ""}${round.waitingFixes ? `. ${round.waitingFixes} more fixes waiting` : ""}`);
      if (errors.length) console.log(`Errors:\n${errors.join("\n")}`);
      if (errors.some((e) => /Operation not permitted|EPERM|sandbox/i.test(e)))
        console.log("The program looks blocked by a sandbox (its model calls need network and their own config). Rerun `etude next` outside the sandbox (with escalated permissions), or ask the person to run it.");
      if (round.judgedSame?.length) console.log(`${round.judgedSame.length} changed recheck(s) passed by the judge against the accepted output, hidden.`);
      if (round.screened?.length) console.log(`Screened: the judge passed ${round.screened.length} new input(s) without a human look; ${kinds("fresh")} shown (flagged, plus an audit sample).`);
      const judged = round.items.filter((i) => i.judgment);
      if (judged.length) {
        const failedJ = judged.filter((i) => i.judgment!.error);
        console.log(`Judge: ${judged.length - failedJ.length} judged${failedJ.length ? `, ${failedJ.length} failed (${failedJ[0]!.judgment!.error!.split("\n")[0]})` : ""}.`);
      }
      const spent = usageByRound(session).at(-1);
      if (spent && (spent.program.calls || spent.judge.calls))
        console.log(`Spend: program ${spent.program.calls} model call(s), ${money(spent.program.costUsd)}; judge ${spent.judge.calls}, ${money(spent.judge.costUsd)}.`);
      const stop = stopStatus(session);
      if (stop.done) console.log("Stop rule met: every condition in `etude status` holds. Tell the person the session can end here.");
      if (round.shortOfFresh)
        console.log(`Out of new inputs: this round has ${round.shortOfFresh} fewer than asked for. Write more inputs (etude add ${session.config.name} <file> --generated) and they join the next round.`);
      return;
    }
    case "serve": {
      const running = await runningServer(session);
      if (values.detach) {
        if (running) return console.log(`Reviewing ${session.config.name} at ${running.url} (already running, pid ${running.pid})`);
        // Start a server that outlives this command (for agents without background jobs).
        rmSync(session.path(".serve.json"), { force: true });
        const log = openSync(session.path("serve.log"), "a");
        const child = spawn(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url)), "serve", session.dir, "--port", values.port ?? "4477"], { detached: true, stdio: ["ignore", log, log] });
        child.unref();
        for (let i = 0; i < 100 && !existsSync(session.path(".serve.json")); i++) await new Promise((ok) => setTimeout(ok, 100));
        const started = await runningServer(session);
        if (!started) {
          const log = readFileSync(session.path("serve.log"), "utf8").trim().split("\n").slice(-3).join("\n");
          fail(/EPERM|EACCES/.test(log)
            ? `The feed could not open a port: a sandbox blocks it. Rerun this command outside the sandbox (with escalated permissions), or ask the person to run it.\n${log}`
            : `The feed did not start. See ${session.path("serve.log")}\n${log}`);
        }
        return console.log(`Reviewing ${session.config.name} at ${started!.url} (pid ${started!.pid}; stop with: etude stop ${session.config.name})`);
      }
      const { port } = await serve(session, Number(values.port ?? 4477));
      const url = `http://127.0.0.1:${port}`;
      writeJson(session.path(".serve.json"), { pid: process.pid, port, url });
      return console.log(`Reviewing ${session.config.name} at ${url}`);
    }
    case "stop": {
      const running = await runningServer(session);
      if (!running) return console.log("No feed running for this session.");
      process.kill(running.pid);
      rmSync(session.path(".serve.json"), { force: true });
      return console.log(`Stopped the feed at ${running.url}`);
    }
    case "wait": {
      const target = session.latestRound();
      if (target === undefined) fail("No rounds yet.");
      // --timeout lets agents with command time limits wait in slices: exit 2 means "not yet".
      const deadline = values.timeout ? Date.now() + Number(values.timeout) * 1000 : Infinity;
      while (!session.feedback(target!)) {
        if (Date.now() > deadline) {
          console.log(`Round ${target} is not submitted yet. Run \`etude wait ${session.config.name} --timeout ${values.timeout}\` again. If you end your turn instead, tell the person: "Submit the round in the feed, then say next round."`);
          process.exit(2);
        }
        await new Promise((ok) => setTimeout(ok, 1000));
      }
      return console.log(digest(session, target));
    }
    case "digest":
      return console.log(digest(session, values.round ? Number(values.round) : undefined));
    case "check": {
      const result = await check(session, { all: values.all });
      const verdict = (g: (typeof result.changedGoldens)[number]) => (g.judgment ? (g.judgment.error ? "  judge failed" : `  judge ${g.judgment.verdict} ${pct(g.judgment.confidence)}${g.judgment.verdict === "reject" && g.judgment.note ? `: ${g.judgment.note}` : ""}`) : "");
      console.log(result.goldens || result.deterministic
        ? `Artifact ${result.version}. Accepted: ${result.goldens}, changed: ${result.changedGoldens.length}${result.deterministic ? "" : " (model output varies run to run: judge each changed one against its accepted output)"}`
        : `Artifact ${result.version}. Non-deterministic: accepted outputs are rechecked by sample in each round, or all with --all.`);
      const describe = (delta: Record<string, string>) => (Object.keys(delta).length ? JSON.stringify(delta) : "output changed, metrics equal");
      for (const g of result.changedGoldens) console.log(`  ${g.judgment?.verdict === "accept" ? "changed, judged ok" : "REGRESSION?"} ${g.id}: ${g.error ?? describe(g.delta)}${verdict(g)}  now ${g.render ?? "-"}  accepted ${g.accepted ?? "-"}`);
      if (result.judged) console.log(`Judge: ${result.changedGoldens.filter((g) => g.judgment?.verdict === "accept").length} of ${result.changedGoldens.length} changed outputs judged as good as the accepted ones.`);
      for (const o of result.openItems) console.log(`  open ${o.id}: ${o.error ?? (o.changed ? describe(o.delta) : "UNCHANGED")}  ${o.render ?? ""}`);
      return;
    }
    case "status": {
      const stats = session.stats();
      const stop = stopStatus(session);
      const judge = session.roundNumbers().map((n) => judgeRoundStats(session.round(n), session.feedback(n))).filter(Boolean);
      console.log(JSON.stringify({ goal: session.config.goal, artifact: session.config.artifact, ...stats, stop, judgeRounds: judge, usage: usageByRound(session) }, null, 2));
      console.log(`\n${stop.done ? "Done: the stop rule is met." : "Not done yet:"}`);
      for (const c of stop.checks) console.log(`  ${c.met ? "✓" : "·"} ${c.label}: ${c.detail}`);
      if (stop.judge) console.log(`  judge ${stop.judge.trusted ? "trusted" : `not trusted (${stop.judge.reasons.join("; ")})`}`);
      return;
    }
    case "judge": {
      if (values.init) {
        const dir = initJudge(session);
        return console.log(`Added a judge at ${dir}. Edit judge.ts (its prompt) and judge.md (its notes). It runs on every output from the next round on.`);
      }
      if (!hasJudge(session)) fail(`No judge yet. Add one: etude judge ${session.config.name} --init`);
      if (values.eval) {
        const r = await evalJudge(session, { limit: count("limit", values.limit) });
        for (const row of r.rows)
          if (row.error) console.log(`  error ${row.id} (r${row.round}): ${row.error.split("\n")[0]}`);
          else if (row.judge !== row.person) console.log(`  DISAGREE ${row.id} (r${row.round}): you ${row.person}, judge ${row.judge} ${pct(row.confidence)}${row.judgeNote ? `: ${row.judgeNote}` : ""}${row.personNote ? `\n      you said: ${row.personNote}` : ""}`);
        return console.log(`Judge ${r.version}: agreed on ${r.agreed} of ${r.compared} rated outputs (${pct(r.agreement)}). Spend ${money(r.costUsd)}.`);
      }
      return console.log(USAGE);
    }
    case "rules": {
      const r = lintRules(session.rules);
      console.log(`${r.count} rules.`);
      for (const d of r.duplicateIds) console.log(`  duplicate id ${d.id} on lines ${d.lines.join(", ")}`);
      for (const u of r.unsourced) console.log(`  no source (line ${u.line}): ${u.text.slice(0, 100)}`);
      for (const p of r.similar) console.log(`  similar (${pct(p.score)}): line ${p.a.line} "${p.a.text.slice(0, 70)}" / line ${p.b.line} "${p.b.text.slice(0, 70)}"`);
      if (!r.duplicateIds.length && !r.unsourced.length && !r.similar.length) console.log("  Nothing to merge or source.");
      return;
    }
    default:
      fail(USAGE);
  }
}

main().catch((error) => fail(`etude ${command}: ${(error as Error).message}`));
