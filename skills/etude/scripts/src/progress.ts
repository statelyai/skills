// Whether the session is done, and what each round cost.
import { judgeRoundStats, judgeTrust, hasJudge, pct, stopRule } from "./judge.ts";
import type { Session } from "./session.ts";
import type { Usage } from "./types.ts";

/** Each condition of the stop rule, with whether it holds now. */
export function stopStatus(session: Session) {
  const rule = stopRule(session);
  const submitted = session.roundNumbers().filter((n) => session.feedback(n));
  const firstTry = (n: number) => {
    const fb = session.feedback(n)!;
    const seen = session.round(n).items.filter((i) => i.kind === "fresh" || i.kind === "exam").map((i) => fb.items[i.inputId]?.verdict).filter((v) => v === "accept" || v === "reject");
    return { n, items: seen.length, good: seen.filter((v) => v === "accept").length };
  };
  // Rounds with enough first-sight outputs to count; a round of only fixes says nothing about new inputs.
  const counted = submitted.map(firstTry).filter((r) => r.items >= rule.minItems);
  const last = counted.slice(-rule.rounds);
  const checks: { label: string; met: boolean; detail: string }[] = [];
  checks.push({
    label: `first try good in the last ${rule.rounds} rounds`,
    met: last.length === rule.rounds && last.every((r) => r.good / r.items >= rule.firstTry),
    detail: last.length ? last.map((r) => `r${r.n} ${r.good}/${r.items}`).join(", ") + ` (need ${pct(rule.firstTry)} each)` : `no round yet with ${rule.minItems}+ new outputs`,
  });
  if (session.inputs().some((i) => i.split === "holdout")) {
    const exams = submitted.filter((n) => session.round(n).items.some((i) => i.kind === "exam")).map((n) => {
      const fb = session.feedback(n)!;
      const v = session.round(n).items.filter((i) => i.kind === "exam").map((i) => fb.items[i.inputId]?.verdict).filter((x) => x === "accept" || x === "reject");
      return { n, items: v.length, good: v.filter((x) => x === "accept").length };
    });
    const exam = exams.at(-1);
    checks.push({
      label: "latest holdout round",
      met: Boolean(exam && exam.items && exam.good / exam.items >= rule.firstTry && exam.n >= (last[0]?.n ?? Infinity)),
      detail: exam ? `r${exam.n} ${exam.good}/${exam.items}${exam.n < (last[0]?.n ?? 0) ? " (older than the counted rounds: run another)" : ""}` : "none yet (etude next --holdout N)",
    });
  }
  if (hasJudge(session)) {
    const rounds = last.map((r) => judgeRoundStats(session.round(r.n), session.feedback(r.n))).filter((x) => x?.compared);
    const compared = rounds.reduce((a, r) => a + r!.compared, 0), agreed = rounds.reduce((a, r) => a + r!.agreed, 0);
    checks.push({ label: "judge agrees with you", met: compared > 0 && agreed / compared >= rule.judgeAgreement, detail: compared ? `${agreed}/${compared} (need ${pct(rule.judgeAgreement)})` : "no verdicts compared yet" });
  }
  return { done: checks.every((c) => c.met), rule, checks, judge: hasJudge(session) ? judgeTrust(session) : undefined };
}

const add = (a: Usage, b?: Usage): Usage => (b ? { ms: a.ms + b.ms, calls: a.calls + b.calls, costUsd: b.costUsd === undefined ? a.costUsd : (a.costUsd ?? 0) + b.costUsd, tokens: b.tokens === undefined ? a.tokens : (a.tokens ?? 0) + b.tokens } : a);

/** Program and judge spend per round. ms is summed per input (inputs run in parallel, so it exceeds wall time). */
export function usageByRound(session: Session) {
  return session.roundNumbers().map((n) => {
    const round = session.round(n);
    let program: Usage = { ms: 0, calls: 0 }, judge: Usage = { ms: 0, calls: 0 };
    let runs = 0;
    for (const item of round.items) {
      for (const c of item.candidates) if (c.usage) (program = add(program, c.usage)), runs++;
      judge = add(judge, item.judgment?.usage);
    }
    return { n, runs, program, judge };
  });
}

export const money = (x?: number) => (x === undefined ? "–" : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);
