// End-to-end tests with a code-only program and judge (no model calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session, writeJson } from "../src/session.ts";
import { createNextRound, digest, submitFeedback, check } from "../src/round.ts";
import { reviewItem, judgeTrust } from "../src/judge.ts";
import { stopStatus } from "../src/progress.ts";
import { lintRules } from "../src/rules.ts";
import type { Feedback, ItemFeedback, Round } from "../src/types.ts";

const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
const cli = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

// A program that says "bad" for inputs marked bad, and a judge that rejects outputs saying "bad".
const PROGRAM = `export default (input) => ({ text: input.bad ? "this is bad output " + input.n : "good output " + input.n });\n`;
const JUDGE = `export default (c) => c.rendered.body.includes("bad")
  ? { verdict: "reject", confidence: 0.9, note: "says bad", pins: [{ quote: "bad", note: "the word bad" }, { quote: "not in output", note: "a misquote" }] }
  : { verdict: "accept", confidence: 0.95 };\n`;

function makeSession(opts: { inputs?: number; bad?: number[]; roundSize?: number; judge?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "etude-test-"));
  const dir = join(root, "s");
  cli("init", dir, "--goal", "Say good things", "--round-size", String(opts.roundSize ?? 4), "--options", '{"deterministic":true}');
  writeFileSync(join(dir, "program", "run.ts"), PROGRAM);
  const inputs = Array.from({ length: opts.inputs ?? 12 }, (_, i) => ({ id: `in${String(i + 1).padStart(2, "0")}`, input: { n: i + 1, bad: opts.bad?.includes(i + 1) ?? false } }));
  writeFileSync(join(root, "inputs.json"), JSON.stringify(inputs));
  cli("add", dir, join(root, "inputs.json"));
  if (opts.judge) {
    cli("judge", dir, "--init");
    writeFileSync(join(dir, "judge", "judge.ts"), JUDGE);
  }
  return { root, dir, session: new Session(dir), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Rate a round: accept what doesn't say bad, reject the rest. Extra per-item fields override. */
function rate(session: Session, round: Round, extra: (id: string, out: string) => Partial<ItemFeedback> = () => ({})) {
  const items: Record<string, ItemFeedback> = {};
  for (const it of round.items) {
    const out = readFileSync(session.path(it.candidates[0]!.renderFile!), "utf8");
    items[it.inputId] = { verdict: out.includes("bad") ? "reject" : "accept", ...extra(it.inputId, out) };
  }
  const fb: Feedback = { round: round.n, submittedAt: new Date().toISOString(), items };
  submitFeedback(session, fb);
  return fb;
}

test("rounds: fixes first, new inputs fill the rest", async () => {
  const { session, cleanup } = makeSession({ bad: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
  try {
    const r1 = await createNextRound(session);
    assert.equal(r1.items.length, 4);
    assert.ok(r1.items.every((i) => i.kind === "fresh"));
    rate(session, r1);
    const r2 = await createNextRound(session);
    assert.deepEqual(r2.items.map((i) => i.kind).sort(), ["fresh", "fresh", "revision", "revision"]);
    assert.equal(r2.waitingFixes, 2);
  } finally {
    cleanup();
  }
});

test("judge: judges every shown output and places quotes", async () => {
  const { session, cleanup } = makeSession({ judge: true, bad: [1, 3, 5, 7, 9, 11] });
  try {
    const r1 = await createNextRound(session);
    const isBad = (i: Round["items"][number]) => readFileSync(session.path(i.candidates[0]!.renderFile!), "utf8").includes("bad");
    const bad = r1.items.find(isBad)!;
    assert.equal(bad.judgment?.verdict, "reject");
    const [quoted, misquoted] = bad.judgment!.pins!;
    assert.equal(quoted!.quote, "bad");
    assert.equal(readFileSync(session.path(bad.candidates[0]!.renderFile!), "utf8").slice(quoted!.start, quoted!.end), "bad");
    assert.equal(misquoted!.start, undefined);
    assert.equal(r1.items.find((i) => !isBad(i))!.judgment?.verdict, "accept");
  } finally {
    cleanup();
  }
});

test("judge review: kept, edited, deleted, missed, agreement", () => {
  const item = { inputId: "x", kind: "fresh" as const, candidates: [], judgment: { verdict: "reject" as const, pins: [{ note: "a" }, { note: "b" }, { note: "c" }] } };
  const r = reviewItem(item, { verdict: "accept", judgeSeen: "before", pins: [{ note: "a", judge: 0 }, { note: "B!", judge: 1 }, { note: "mine" }, { note: "nice", tone: "like" }] })!;
  assert.deepEqual(r.kept, ["a"]);
  assert.deepEqual(r.edited, [{ from: "b", to: "B!" }]);
  assert.deepEqual(r.deleted, ["c"]);
  assert.deepEqual(r.missed, ["mine"]);
  assert.equal(r.agree, false);
  assert.equal(r.blind, false);
  // Rated blind and never revealed: the verdict counts, the comments don't.
  const blind = reviewItem({ ...item, kind: "exam" }, { verdict: "reject" })!;
  assert.equal(blind.agree, true);
  assert.equal(blind.blind, true);
  assert.deepEqual(blind.deleted, []);
});

test("judge trust gates screening; screening hides passes but audits a sample", async () => {
  const { session, cleanup } = makeSession({ judge: true, inputs: 30, roundSize: 5, bad: [2, 9, 17, 25] });
  try {
    const r1 = await createNextRound(session);
    rate(session, r1, () => ({ judgeSeen: "before" }));
    await assert.rejects(createNextRound(session, { screen: 10 }), /isn't trusted yet/);
    for (let i = 0; i < 2; i++) rate(session, await createNextRound(session), () => ({ judgeSeen: "before" }));
    assert.ok(judgeTrust(session).trusted, judgeTrust(session).reasons.join("; "));
    const before = new Set([...session.statuses()].filter(([, s]) => s === "unseen").map(([id]) => id));
    const r = await createNextRound(session, { screen: 10 });
    const shownFresh = r.items.filter((i) => i.kind === "fresh");
    assert.ok(r.screened!.length >= 1);
    assert.equal(shownFresh.length + r.screened!.length, Math.min(10, before.size));
    // Every flagged one is shown; at least one pass is shown as an audit.
    assert.ok(shownFresh.some((i) => i.judgment?.verdict === "accept"));
    for (const s of r.screened!) assert.equal(session.statuses().get(s.inputId), "judged");
  } finally {
    cleanup();
  }
});

test("a trusted judge hides changed rechecks it passes; an untrusted one shows them", async () => {
  const { session, dir, cleanup } = makeSession({ judge: true, inputs: 30, roundSize: 4 });
  try {
    // Model-like program: the wording changes every run.
    const cfg = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
    writeJson(join(dir, "session.json"), { ...cfg, adapterOptions: {}, regressionSample: 2 });
    writeFileSync(join(dir, "program", "run.ts"), `export default (input) => ({ text: "good output " + input.n + " " + Math.random().toString(36).slice(2, 6) });\n`);
    rate(session, await createNextRound(session), () => ({ judgeSeen: "before" }));
    const r2 = await createNextRound(session);
    assert.equal(r2.items.filter((i) => i.kind === "regression").length, 2);
    assert.equal(r2.judgedSame, undefined);
    rate(session, r2, () => ({ judgeSeen: "before" }));
    rate(session, await createNextRound(session), () => ({ judgeSeen: "before" }));
    assert.ok(judgeTrust(session).trusted);
    const r4 = await createNextRound(session);
    assert.equal(r4.items.filter((i) => i.kind === "regression").length, 0);
    assert.equal(r4.judgedSame?.length, 2);
  } finally {
    cleanup();
  }
});

test("stop rule: needs consecutive good first tries and judge agreement", async () => {
  const { session, cleanup } = makeSession({ judge: true, inputs: 16, roundSize: 4 });
  try {
    rate(session, await createNextRound(session), () => ({ judgeSeen: "before" }));
    assert.equal(stopStatus(session).done, false);
    rate(session, await createNextRound(session), () => ({ judgeSeen: "before" }));
    const s = stopStatus(session);
    assert.equal(s.done, true, JSON.stringify(s.checks));
  } finally {
    cleanup();
  }
});

test("digest reports the judge", async () => {
  const { session, cleanup } = makeSession({ judge: true, bad: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
  try {
    const r1 = await createNextRound(session);
    const first = r1.items[0]!.inputId;
    rate(session, r1, (id) => (id === first ? { verdict: "accept", judgeSeen: "before", pins: [{ note: "the word bad", judge: 0, quote: "bad" }] } : { judgeSeen: "before" }));
    const d = digest(session);
    assert.match(d, /## Judge/);
    assert.match(d, /agreed on 3 of 4/);
    assert.match(d, /judge comment kept|judge's comment, kept/);
    assert.match(d, /judge comment deleted \(wrong\): "a misquote"/);
    assert.match(d, /the person said ACCEPT/);
  } finally {
    cleanup();
  }
});

test("check judges changed accepted outputs", async () => {
  const { session, dir, cleanup } = makeSession({ judge: true });
  try {
    const r1 = await createNextRound(session);
    rate(session, r1);
    const n = Number(r1.items[0]!.inputId.slice(2));
    writeFileSync(join(dir, "program", "run.ts"), `export default (input) => ({ text: input.n === ${n} ? "now bad" : "good, reworded " + input.n });\n`);
    const r = await check(session);
    assert.equal(r.changedGoldens.length, 4);
    assert.equal(r.changedGoldens.find((g) => g.id === r1.items[0]!.inputId)!.judgment?.verdict, "reject");
    assert.equal(r.changedGoldens.filter((g) => g.judgment?.verdict === "accept").length, 3);
  } finally {
    cleanup();
  }
});

test("export --eval: same outputs pass, a worse one fails", async () => {
  const { session, dir, root, cleanup } = makeSession({ judge: true });
  try {
    const r1 = await createNextRound(session);
    rate(session, r1);
    const first = r1.items[0]!.inputId;
    const out = join(root, "eval");
    cli("export", dir, "--eval", "--out", out);
    const run = () => spawnSync(process.execPath, [join(out, "eval.ts")], { encoding: "utf8" });
    let res = run();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /4\/4 passed/);
    writeFileSync(join(dir, "program", "run.ts"), `export default (input) => ({ text: input.n === ${Number(first.slice(2))} ? "now bad" : "good output " + input.n });\n`);
    res = run();
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stdout, new RegExp(`FAIL ${first}: changed, judge rejects`));
    assert.match(res.stdout, /3\/4 passed/);
  } finally {
    cleanup();
  }
});

test("rules lint: duplicate ids, missing sources, similar rules", () => {
  const r = lintRules(["# Rules", "- R1: Keep headings short and plain. (from r1: a)", "- R1: Use plain short headings always. (from r2: b)", "- R2: Never invent data."].join("\n"));
  assert.equal(r.count, 3);
  assert.deepEqual(r.duplicateIds.map((d) => d.id), ["R1"]);
  assert.deepEqual(r.unsourced.map((u) => u.id), ["R2"]);
  assert.equal(r.similar.length, 1);
});
