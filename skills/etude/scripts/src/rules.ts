// Upkeep for rules.md: rules only accumulate, so flag what to merge, source, or drop.
const STOP = new Set("a an the and or of to in on for with without is are be it its this that as at by from not no do don't when each every any all use keep".split(" "));

export interface RuleLine {
  line: number;
  id?: string;
  text: string;
  source?: string;
}

export function parseRules(md: string): RuleLine[] {
  const out: RuleLine[] = [];
  md.split("\n").forEach((raw, i) => {
    const m = /^\s*[-*]\s+(?:(\w+\d+):\s*)?(.*)$/.exec(raw);
    if (!m) return;
    const source = /\((?:from|source:?)\s+([^)]*)\)\s*$/i.exec(m[2]!)?.[1];
    out.push({ line: i + 1, id: m[1], text: m[2]!.replace(/\s*\((?:from|source:?)\s+[^)]*\)\s*$/i, "").trim(), source });
  });
  return out;
}

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9']+/g)?.filter((w) => w.length > 2 && !STOP.has(w)) ?? []);

/** Duplicate ids, rules with no source, and pairs similar enough to merge (word overlap). */
export function lintRules(md: string, similarity = 0.5) {
  const rules = parseRules(md);
  const ids = new Map<string, number[]>();
  for (const r of rules) if (r.id) ids.set(r.id, [...(ids.get(r.id) ?? []), r.line]);
  const duplicateIds = [...ids].filter(([, lines]) => lines.length > 1).map(([id, lines]) => ({ id, lines }));
  const unsourced = rules.filter((r) => !r.source);
  const sets = rules.map((r) => words(r.text));
  const similar: { a: RuleLine; b: RuleLine; score: number }[] = [];
  for (let i = 0; i < rules.length; i++)
    for (let j = i + 1; j < rules.length; j++) {
      const [x, y] = [sets[i]!, sets[j]!];
      const shared = [...x].filter((w) => y.has(w)).length;
      const score = shared / (x.size + y.size - shared || 1);
      if (score >= similarity) similar.push({ a: rules[i]!, b: rules[j]!, score });
    }
  return { count: rules.length, duplicateIds, unsourced, similar: similar.sort((p, q) => q.score - p.score) };
}
