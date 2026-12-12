// Export a session as an eval suite: the accepted outputs, the rules, the judge, and a script
// that reruns a program on every accepted input and fails when an output got worse.
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { ROOT, Session, readJson, writeJson } from "./session.ts";
import { hasJudge, renderedOf } from "./judge.ts";

export function exportEval(session: Session, outDir: string) {
  const config = session.config;
  if (config.adapter !== "program") throw new Error(`--eval works for the program adapter (this session uses ${config.adapter}).`);
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const cases = session.goldens().filter((g) => g.outputFile && existsSync(session.path("inputs", `${g.inputId}.json`))).map((g) => {
    const input = session.input(g.inputId);
    const f = session.feedback(g.round)?.items[g.inputId];
    return {
      id: g.inputId,
      title: input.title,
      input: input.data,
      output: readJson(session.path(g.outputFile!)),
      rendered: renderedOf(session, g.renderFile),
      keep: [...(f?.pins ?? []).filter((p) => p.tone === "like").map((p) => p.note), ...(f?.note ? [f.note] : [])],
    };
  });
  writeJson(join(out, "cases.json"), cases);
  writeFileSync(join(out, "rules.md"), session.rules);
  copyFileSync(join(ROOT, "adapters", "program", "runner.ts"), join(out, "runner.ts"));
  copyFileSync(join(ROOT, "adapters", "program", "eval-template.ts"), join(out, "eval.ts"));
  if (hasJudge(session)) cpSync(session.path("judge"), join(out, "judge"), { recursive: true });
  writeJson(join(out, "eval.json"), {
    goal: config.goal,
    // Where the program lived at export, relative to the eval folder. Pass --program to test another.
    program: relative(out, config.artifact) || ".",
    options: config.adapterOptions,
    judgeOptions: config.judge ?? {},
    exportedAt: new Date().toISOString(),
  });
  return { out, cases: cases.length, judge: hasJudge(session) };
}
