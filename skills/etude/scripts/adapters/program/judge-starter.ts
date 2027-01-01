// The judge. etude calls judge(c, ctx) for each output before the person sees it, and shows
// the verdict as a suggestion and the comments as drafts the person keeps, edits, or deletes.
//
// c.input       the input
// c.output      the program's output (raw)
// c.rendered    { kind: "text" | "svg" | "html" | "app", body } what the person sees
//               (for an app: its address, marks, and the page text)
// c.screenshot  a 1280x900 screenshot of a page output, when Chrome is installed
// c.reference   { output, rendered, keep? } an accepted output for this input, when rechecking;
//               keep lists what the person said to keep in it
// ctx.goal, ctx.rules (rules.md), ctx.llm(prompt, { system }) (model: session.json judge.model)
//
// Return { verdict: "accept" | "reject", confidence: 0..1, note?, pins?: [{ quote | targetId | selector, note, tone? }] }.
// A pin's quote must be copied exactly from the rendered text. tone "like" marks something to keep.
//
// judge.md (next to this file) holds what the person corrected in earlier judgments.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";

const notes = readFileSync(new URL("./judge.md", import.meta.url), "utf8");

export default async function judge(c: any, ctx: any) {
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
  const system = [
    "You review outputs of a program for a person, before they do. Rate each output the way they would.",
    `<goal>${ctx.goal}</goal>`,
    `<rules>\n${ctx.rules}\n</rules>`,
    `<judge_notes>\n${notes}\n</judge_notes>`,
    `Reply with JSON only: {"verdict":"accept"|"reject","confidence":0-1,"note":"one sentence","pins":[{"quote":"exact text from the output","note":"what is wrong","tone":"fix"}]}.`,
    "Reject when any rule is broken or the output fails the goal. Pin each problem to the smallest exact quote (text), targetId (data-etude-id in a drawing), or CSS selector (a page). No pins when you accept, unless something is worth keeping (tone like).",
  ].join("\n\n");
  const prompt = [
    `<input>\n${show(c.input)}\n</input>`,
    `<output kind="${c.rendered?.kind ?? "json"}">\n${c.rendered?.body ?? show(c.output)}\n</output>`,
    c.reference && `<accepted_before>\n${c.reference.rendered?.body ?? show(c.reference.output)}\n</accepted_before>\nThe person accepted the output above for this input before.${c.reference.keep ? ` They said to keep: ${c.reference.keep.join("; ")}.` : ""} Reject the new output only if it is worse.`,
    // A page is judged by how it looks too: let the model open the screenshot.
    c.screenshot && `A screenshot of the page as rendered (1280x900) is at ${c.screenshot}. Read it, and judge the layout and style as well as the content.`,
  ].filter(Boolean).join("\n\n");
  return await ctx.llm(prompt, c.screenshot ? { system, tools: ["Read"], cwd: dirname(c.screenshot) } : { system });
}
