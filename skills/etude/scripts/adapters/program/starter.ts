// The program being shaped. etude calls run(input, ctx) once per input and shows the result.
//
// Return a string (text), or one of:
//   { text } | { markdown } | { svg } | { image } | { html } | { app: { url | dir, marks? }, text? }
// plus optional { metrics: Record<string, number> }.
//
// ctx.goal: string                        the session goal
// ctx.rules: string                       rules.md
// ctx.examples: { inputId, input, output }[]
//                                         accepted outputs and the person's examples (never this input's);
//                                         input is undefined for example outputs given without one
// ctx.options: Record<string, unknown>    the session's adapter options
// ctx.llm(prompt, { system?, model?, tools?, cwd? }): Promise<string>
//                                         a model through `claude -p` or `codex exec` (session option "llm").
//                                         No tools unless given, e.g. ["Read", "Grep", "Glob"].

export default async function run(input: unknown, ctx: any) {
  const show = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
  const examples = ctx.examples
    .slice(0, 4)
    .map((e: any) => `<example>\n<input>${show(e.input)}</input>\n<output>${show(e.output)}</output>\n</example>`)
    .join("\n");
  const system = [`<goal>${ctx.goal}</goal>`, `<rules>\n${ctx.rules}\n</rules>`, examples && `<examples>\n${examples}\n</examples>`, "Reply with the output only."]
    .filter(Boolean)
    .join("\n\n");
  return { text: await ctx.llm(show(input), { system }) };
}
