// etude review feed. No build step; talks to src/server.ts.
const $ = (sel, root = document) => root.querySelector(sel);
const h = (tag, attrs = {}, ...children) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
};
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

const KIND = {
  revision: { label: "Revised", order: 0, title: "You rejected this before. This is the output after the change." },
  regression: { label: "Recheck", order: 1, title: "You accepted this before and its output changed. Is it still good?" },
  exam: { label: "Holdout", order: 2, title: "An input held out from training" },
  fresh: { label: "New", order: 3, title: "An input you have not seen" },
};

const state = {
  data: null,
  roundN: null,
  draft: null,
  focus: null, // inputId
  compare: new Map(), // inputId -> boolean
  collapsed: new Set(), // inputIds shown as their header row only
  viewBoxes: new Map(), // inputId -> shared viewBox across the card's drawings
  files: new Map(), // path -> Promise<string|null>
  frames: new Map(), // Window -> { id, paneKey, frame, view } for live app and HTML panes
  modes: new Map(), // `${inputId}:${paneKey}` -> "use" | "review"
};

// ---------- data ----------

async function load(round) {
  const res = await fetch(`/api/state${round ? `?round=${round}` : ""}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  const changedRound = data.round?.n !== state.roundN;
  state.data = data;
  state.roundN = data.round?.n ?? null;
  state.draft = loadDraft();
  prefillJudge();
  if (changedRound) {
    state.compare.clear();
    state.collapsed.clear();
    state.viewBoxes.clear();
    state.focus = items()[0]?.inputId ?? null;
    scrollTo({ top: 0 });
  }
  renderAll();
}

const items = () => [...(state.data?.round?.items ?? [])].sort((a, b) => KIND[a.kind].order - KIND[b.kind].order);
const item = (id) => items().find((i) => i.inputId === id);
const isLatest = () => state.roundN != null && state.roundN === state.data.latest;
const submitted = () => Boolean(state.data?.feedback);
const editable = () => isLatest() && !submitted();
const draftKey = () => `hc:${state.data.config.name}:${state.data.config.createdAt}:r${state.roundN}`;
const variantLabel = (id) => (state.data.round?.variants ?? []).find((v) => v.id === id)?.label ?? id;

function loadDraft() {
  if (state.data.feedback) return { overall: state.data.feedback.overall ?? "", items: structuredClone(state.data.feedback.items) };
  try {
    return JSON.parse(localStorage.getItem(draftKey())) ?? { overall: "", items: {} };
  } catch {
    return { overall: "", items: {} };
  }
}
function saveDraft() {
  if (editable()) localStorage.setItem(draftKey(), JSON.stringify(state.draft));
}
function fb(id) {
  if (!state.draft.items[id]) state.draft.items[id] = { verdict: null, pick: null, note: "", pins: [] };
  return state.draft.items[id];
}
// ---------- judge ----------
// The judge's verdict is a suggestion (the person still rates); its comments become draft
// comments the person keeps, edits, or deletes. "after": the judge stays hidden until the item
// is rated, so the rating is blind. Holdout items are always rated blind.

const pct = (x) => (x == null ? "–" : `${Math.round(x * 100)}%`);
const judgeKey = () => `etude:judge:${state.data.config.name}`;
const judgeAfter = () => localStorage.getItem(judgeKey()) === "after";
const judgment = (id) => { const j = item(id)?.judgment; return j && !j.error ? j : null; };
/** Whether the person can see the judge's take on an item now. */
const judgeShown = (id) => Boolean(judgment(id)) && (!editable() || Boolean(state.draft.items[id]?.judgeSeen));
const blindItem = (it) => judgeAfter() || it.kind === "exam";

/** Put the judge's comments into the draft, once, and record when the person saw them. */
function revealJudge(id) {
  const j = judgment(id);
  const f = fb(id);
  if (!j || f.judgeSeen) return;
  f.pins = [...(j.pins ?? []).map((p, i) => ({ ...p, judge: i })), ...(f.pins ?? [])];
  f.judgeSeen = f.verdict ? "after" : "before";
}

function prefillJudge() {
  if (!editable()) return;
  let changed = false;
  for (const it of items()) if (judgment(it.inputId) && !blindItem(it) && !state.draft.items[it.inputId]?.judgeSeen) revealJudge(it.inputId), (changed = true);
  if (changed) saveDraft();
}

function setJudgeAfter(after) {
  remember(judgeKey(), after ? "after" : "before");
  prefillJudge();
  renderAll();
}

function file(path) {
  if (!path) return Promise.resolve(null);
  if (!state.files.has(path)) state.files.set(path, fetch(`/api/file?path=${encodeURIComponent(path)}`).then((r) => (r.ok ? r.text() : null)));
  return state.files.get(path);
}
const kindOf = (path) => (path?.endsWith(".svg") ? "svg" : path?.endsWith(".html") ? "html" : path?.endsWith(".app.json") ? "app" : "text");

// ---------- top bar ----------

function renderBar() {
  const d = state.data;
  const goal = d.round?.goal ?? d.config.goal;
  $("#session-name").textContent = d.config.name;
  $("#session-name").title = goal;
  const label = $("#round-label");
  label.replaceChildren(state.roundN ? `Round ${state.roundN}` : "No rounds");
  if (state.roundN && !isLatest()) label.append(" ", h("small", {}, `of ${d.latest}`));
  $("#round-prev").disabled = !state.roundN || state.roundN <= d.rounds[0];
  $("#round-next").disabled = !state.roundN || isLatest();

  const s = d.stats;
  const rated = items().filter((i) => state.draft.items[i.inputId]?.verdict).length;
  $("#stats").replaceChildren(...[
    h("span", {}, h("b", {}, `${rated}/${items().length}`), " rated"),
    h("span", { class: s.streak >= s.streakTarget ? "good" : "", title: "Consecutive new or holdout outputs that were good on first sight" }, "streak ", h("b", {}, `${s.streak}/${s.streakTarget}`)),
    d.stop?.judge?.agreement != null ? h("span", { class: d.stop.judge.trusted ? "good" : "", title: `How often the judge's verdict matched yours (last 3 rounds). ${d.stop.judge.trusted ? "Trusted: it can screen new inputs." : `Not trusted yet: ${d.stop.judge.reasons.join("; ")}.`}` }, "judge ", h("b", {}, pct(d.stop.judge.agreement))) : null,
  ].filter(Boolean));
  const hasJudgments = items().some((i) => i.judgment);
  $("#judge-mode").hidden = !hasJudgments;
  $("#judge-mode").textContent = judgeAfter() ? "Judge after rating" : "Judge shown";
  $("#judge-mode").setAttribute("aria-pressed", String(judgeAfter()));
  const rules = ruleLines(d.roundRules || d.rules || "");
  $("#drawer-open").textContent = rules.length ? `Rules ${rules.length}` : "Rules";
  const btn = $("#submit");
  btn.disabled = !editable() || items().length === 0;
  btn.textContent = submitted() ? "Submitted" : "Submit";
  $("#submit-hint").hidden = !(isLatest() && submitted());
  if (!$("#drawer").hidden) renderDrawer();
}

const ruleLines = (md) => md.split("\n").filter((l) => /^\s*[-*] /.test(l));

// ---------- drawer: goal, rules, history, keys ----------

function renderDrawer() {
  const d = state.data;
  const rules = d.roundRules || d.rules || "";
  const rulesBody = h("div", { class: "md" });
  rulesBody.innerHTML = mdToHtml(rules, d.prevRules) || "<p>No rules yet.</p>";
  const s = d.stats;
  const seen = s.rounds.flatMap((r) => [r.fresh, r.exam]).reduce((a, x) => ({ acc: a.acc + x.accept, n: a.n + x.accept + x.reject }), { acc: 0, n: 0 });
  $("#drawer-body").replaceChildren(
    h("h2", {}, "Goal"), h("p", { class: "md" }, d.config.goal),
    h("h2", {}, "Rules"), rulesBody,
    ...progressSection(),
    h("h2", {}, "History"),
    h("p", { class: "md" }, `First try good: ${seen.n ? `${Math.round((100 * seen.acc) / seen.n)}%` : "–"} · kept: ${s.inputs.golden}`),
    chart(),
    h("h2", {}, "Keys"),
    h("div", { class: "keys" }, ...[["j k", "next / previous"], ["g", "judge shown / after rating"], ["a", "good"], ["r", "needs work"], ["s", "skip"], ["c", "compare"], ["← →", "collapse / expand"], ["f", "full screen"], ...(wide() ? [["v", "input beside output"]] : []), ["n", "note"], ["m", "use / review a page"], ["?", "this panel"], ["⌘↵", "submit"], ["select text, click a drawing or page", "comment"], ["⌘ + wheel", "zoom a drawing"]].map(([k, v]) => h("span", {}, h("kbd", {}, k), " ", v))),
  );
}
function progressSection() {
  const d = state.data;
  if (!d.stop) return [];
  const spent = d.usage?.at(-1);
  const money = (x) => (x == null ? null : x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);
  const cost = (u) => [`${u.calls} model call${u.calls === 1 ? "" : "s"}`, money(u.costUsd), u.tokens ? `${u.tokens} tokens` : null].filter(Boolean).join(", ");
  return [
    h("h2", {}, d.stop.done ? "Done" : "Progress"),
    h("ul", { class: "checks" }, ...d.stop.checks.map((c) => h("li", { class: c.met ? "met" : "" }, h("span", { "aria-hidden": "true" }, c.met ? "✓" : "·"), ` ${c.label}: `, h("span", { class: "muted" }, c.detail)))),
    d.stop.judge ? h("p", { class: "md muted" }, d.stop.judge.trusted ? "The judge is trusted: the agent can screen new inputs with it." : `Judge not trusted yet: ${d.stop.judge.reasons.join("; ")}.`) : null,
    spent && (spent.program.calls || spent.judge.calls) ? h("p", { class: "md muted" }, `This round: program ${cost(spent.program)}; judge ${cost(spent.judge)}.`) : null,
  ];
}

function toggleDrawer(open = $("#drawer").hidden) {
  $("#drawer").hidden = !open;
  if (open) renderDrawer();
}

// ---------- feed ----------

function renderAll() {
  renderBar();
  $("#feed").replaceChildren(...notices(), intro(), ...items().map((it) => card(it)), outro());
  markFocus();
}

function notices() {
  const s = state.data.stats;
  const out = [];
  if (!state.roundN) out.push(h("div", { class: "notice" }, "No rounds yet. The agent is preparing the first round. It appears here when ready."));
  if (state.data.stop?.done)
    out.push(h("div", { class: "notice done" }, "The stop rule is met: new outputs come out right on the first try. Stop here, or ask for a holdout round to confirm."));
  else if (s.streak >= s.streakTarget)
    out.push(h("div", { class: "notice done" }, `${s.streak} outputs in a row were good on first sight. Ask for a holdout round to confirm, or stop here.`));
  return out;
}

function mdToHtml(md, prev = "") {
  const prevLines = new Set(prev.split("\n").map((l) => l.trim()));
  const out = [];
  let inList = false;
  const inline = (t) => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (/^<!--.*-->$/.test(line.trim())) continue;
    if (/^\s*[-*] /.test(line)) {
      if (!inList) out.push("<ul>"), (inList = true);
      out.push(`<li class="${prev && !prevLines.has(line.trim()) ? "new" : ""}">${inline(line.replace(/^\s*[-*] /, ""))}</li>`);
      continue;
    }
    if (inList) out.push("</ul>"), (inList = false);
    if (/^#{1,6} /.test(line)) out.push(`<h2>${inline(line.replace(/^#+ /, ""))}</h2>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (inList) out.push("</ul>");
  return out.join("");
}

function intro() {
  const d = state.data;
  const rules = ruleLines(d.roundRules || d.rules || "");
  const prevLines = new Set((d.prevRules || "").split("\n").map((l) => l.trim()));
  const added = d.prevRules ? rules.filter((l) => !prevLines.has(l.trim())).length : 0;
  const summary = h("div", { class: "md" });
  summary.innerHTML = d.round?.summary ? mdToHtml(d.round.summary) : `<p>${state.roundN === 1 ? "First batch, made from the goal and the starting rules." : "No notes from the agent this round."}</p>`;
  const counts = Object.keys(KIND).map((k) => [KIND[k].label, items().filter((i) => i.kind === k).length]).filter(([, n]) => n);
  const goalChanged = d.round?.goal && d.round.goal !== d.config.goal;
  return h("section", { class: "intro" },
    goalChanged ? h("div", { class: "callout prior" }, h("b", {}, "Goal changed since this round: "), d.config.goal) : null,
    summary,
    h("p", { class: "meta" },
      [...counts.map(([k, n]) => `${n} ${k.toLowerCase()}`), d.round?.unchanged?.length ? `${d.round.unchanged.length} accepted unchanged, hidden` : "", d.round?.waitingFixes ? `${d.round.waitingFixes} more fixes waiting` : "", d.round?.judgedSame?.length ? `${d.round.judgedSame.length} changed but passed by the judge, hidden` : "", d.round?.screened?.length ? `${d.round.screened.length} new passed by the judge, hidden` : ""].filter(Boolean).join(" · "),
      added ? h("button", { class: "link", onclick: () => toggleDrawer(true) }, `+${added} rules`) : null,
    ),
  );
}

function outro() {
  const overall = h("textarea", { rows: 1, placeholder: "Notes on the whole round (optional)", disabled: !editable() });
  overall.value = state.draft.overall ?? "";
  if (overall.value) overall.rows = 3;
  overall.addEventListener("focus", () => (overall.rows = Math.max(overall.rows, 3)));
  overall.addEventListener("input", () => {
    state.draft.overall = overall.value;
    saveDraft();
  });
  return h("section", { class: "outro" },
    overall,
    h("button", { class: "primary", disabled: !editable() || !items().length, onclick: submit }, submitted() ? "Submitted" : "Submit round"),
  );
}

function chart() {
  const rounds = state.data.stats.rounds.filter((r) => r.submitted);
  if (!rounds.length) return h("p", { class: "muted", style: "margin:0;font-size:12px" }, "After a round is submitted, this shows how often new outputs were good on first sight.");
  const W = 520, H = 90, bw = Math.min(26, W / rounds.length - 6);
  const parts = [`<svg class="chart" viewBox="0 0 ${W} ${H + 16}" role="img" aria-label="First-try good rate per round">`, `<line class="axis" x1="0" y1="${H}" x2="${W}" y2="${H}"/>`];
  rounds.forEach((r, i) => {
    const acc = r.fresh.accept + r.exam.accept, n = acc + r.fresh.reject + r.exam.reject;
    const bh = Math.max(1, (n ? acc / n : 0) * (H - 6));
    const x = 4 + i * (bw + 6);
    parts.push(`<rect x="${x}" y="${H - bh}" width="${bw}" height="${bh}" rx="2" class="${r.exam.accept + r.exam.reject ? "bar-exam" : "bar-train"}"><title>Round ${r.n}: ${acc}/${n} good on first try</title></rect>`, `<text x="${x + bw / 2}" y="${H + 12}" text-anchor="middle">${r.n}</text>`);
  });
  const wrap = h("div");
  wrap.innerHTML = parts.join("") + "</svg>";
  return wrap;
}

// ---------- card ----------

function card(it, skipOutputs = false) {
  const id = it.inputId;
  const f = state.draft.items[id];
  const meta = state.data.inputs.find((x) => x.id === id);
  const ri = state.data.roundInputs?.[id] ?? {};
  const hasAlternatives = it.candidates.length > 1 || Boolean(it.baseline) || ri.expected !== undefined;
  if (!state.compare.has(id)) state.compare.set(id, it.candidates.length > 1 || it.kind === "regression" || ri.expected !== undefined);
  const comparing = hasAlternatives && state.compare.get(id);

  const open = !state.collapsed.has(id);
  const verdictLabel = { accept: "Good", reject: "Needs work", skip: "Skipped" }[f?.verdict];
  return h("article", { class: `card ${f?.verdict ?? ""} ${open ? "" : "collapsed"}`, "data-id": id, onclick: () => setFocus(id, false) },
    // The whole header row toggles the case, except its own buttons.
    h("header", { class: "card-head", onclick: (e) => { if (!e.target.closest("button:not(.chev)")) toggleCollapsed(id); } },
      h("button", { class: "chev icon", "aria-expanded": String(open), "aria-label": `${open ? "Collapse" : "Expand"} ${meta?.title ?? id}`, title: "Collapse or expand (← →)" }, "▾"),
      h("span", { class: `badge ${it.kind}`, title: KIND[it.kind].title }, KIND[it.kind].label),
      h("h3", { title: meta?.title ? `${meta.title} (${id})` : id }, meta?.title ?? id),
      verdictLabel ? h("span", { class: `verdict-tag ${f.verdict}` }, verdictLabel) : null,
      judgeChip(it),
      h("span", { class: "spacer" }),
      hasAlternatives ? h("button", { "aria-pressed": String(Boolean(comparing)), title: "Show previous, reference, or example outputs (c)", onclick: () => toggleCompare(id) }, "Compare") : null,
    ),
    priorCallout(it),
    judgeShown(id) && it.judgment.note ? h("div", { class: "callout judge" }, h("b", {}, "Judge: "), it.judgment.note) : null,
    it.response ? h("div", { class: "callout response" }, h("b", {}, "Changed: "), it.response) : null,
    inputBlock(ri.data, ri.media),
    skipOutputs ? h("div", { class: "outputs" }) : outputs(it, ri, comparing),
    foot(it),
  );
}

function judgeChip(it) {
  const j = it.judgment;
  if (!j) return null;
  if (j.error) return h("span", { class: "judge-tag failed", title: j.error }, "Judge failed");
  if (!judgeShown(it.inputId)) return h("span", { class: "judge-tag hidden", title: it.kind === "exam" ? "Holdout items are rated before you see the judge." : "Rate first; the judge's take appears after." }, "Judge after you rate");
  const label = { accept: "Good", reject: "Needs work" }[j.verdict];
  return h("span", { class: `judge-tag ${j.verdict}`, title: "The judge's verdict. It's a suggestion: your rating decides." }, `Judge: ${label} · ${pct(j.confidence)}`);
}

function priorCallout(it) {
  const p = it.priorFeedback;
  if (!p?.note && !p?.pins?.length) return null;
  return h("div", { class: "callout prior" },
    h("b", {}, "You said: "), p.note ?? "",
    ...(p.pins ?? []).map((pin, i) => h("div", {}, `${i + 1}. ${pin.tone === "like" ? "(keep) " : ""}${pinWhere(pin)}: ${pin.note}`)),
  );
}

const CODE_LINE = /^\s*(import|export|const|let|var|function|class|def|return|if|for|while)\b.*[({:=]|[{};]\s*$|=>|^\s*[<#]\w|^\s*\/\//;
function looksLikeCode(text) {
  const lines = text.split("\n").filter((l) => l.trim());
  return lines.filter((l) => CODE_LINE.test(l)).length >= Math.max(1, lines.length / 4);
}

function inputBlock(data, media = []) {
  if (data === undefined) return null;
  const images = media.map((m) => h("figure", { class: "input-media" }, h("img", { src: m.url, alt: m.key || "input", loading: "lazy" }), m.key ? h("figcaption", {}, m.key) : null));
  const flat = typeof data === "string" ? data : JSON.stringify(data);
  // Short inputs read in one line.
  if (!images.length && flat.length <= 140 && !flat.includes("\n")) return h("div", { class: "input one" }, h("span", { class: "label" }, "Input"), flat);
  // Objects show field by field: short values in one line, long text and code as blocks.
  // A `lang` or `language` field names the language of the code fields.
  const body = h("div", { class: "body" });
  const isLong = (v) => typeof v === "string" && (v.includes("\n") || v.length > 140);
  // Long strings are code only when they read like code; prose wraps as text.
  const textField = (v, lang) => (looksLikeCode(v) ? codeBlock(v, lang) : h("p", { class: "prose" }, v));
  if (typeof data === "string") body.append(textField(data, ""));
  else if (data && typeof data === "object" && !Array.isArray(data)) {
    const lang = String(data.lang ?? data.language ?? "");
    const short = h("dl");
    const long = [];
    for (const [k, v] of Object.entries(data)) {
      if (media.some((m) => m.key === k)) continue;
      if (isLong(v)) long.push(h("div", { class: "field" }, h("span", { class: "label" }, k), textField(v, lang)));
      else if (v && typeof v === "object") long.push(h("div", { class: "field" }, h("span", { class: "label" }, k), codeBlock(JSON.stringify(v, null, 2), "json")));
      else short.append(h("dt", {}, k), h("dd", {}, String(v)));
    }
    if (short.children.length) body.append(short);
    body.append(...long);
  } else body.append(codeBlock(JSON.stringify(data, null, 2), "json"));
  if (images.length) body.prepend(h("div", { class: "input-media-row" }, ...images));
  return h("details", { class: "input", open: true }, h("summary", {}, h("span", { class: "label" }, "Input"), h("span", { class: "preview" }, flat.slice(0, 160))), body);
}

function metricsCaption(metrics, compareTo) {
  const info = state.data.metricInfo ?? {};
  return Object.entries(metrics ?? {}).map(([k, v]) => {
    const meta = info[k];
    const m = h("span", { class: `m ${meta?.hard && v > 0 ? "bad" : ""}`, title: meta?.label ?? k }, `${meta?.label ?? k} `, h("b", {}, fmt(v)));
    const base = compareTo?.[k];
    if (base !== undefined && base !== v) {
      const cls = meta ? ((meta.better === "lower" ? v < base : v > base) ? "better" : "worse") : "";
      m.append(" ", h("span", { class: `d ${cls}` }, `${v > base ? "+" : ""}${fmt(v - base)}`));
    }
    return m;
  });
}

function outputs(it, ri, comparing) {
  const f = state.draft.items[it.inputId];
  const primary = it.candidates[0];
  const panes = [{ key: primary.id, name: it.candidates.length > 1 ? variantLabel(primary.id) : "Output", path: primary.renderFile, metrics: primary.metrics, error: primary.error, primary: true, compareTo: comparing ? (it.baseline?.metrics ?? it.candidates[1]?.metrics) : undefined }];
  if (comparing) {
    if (it.baseline) {
      const label = it.baseline.label === "golden" ? `Accepted in round ${it.baseline.round}` : `Round ${it.baseline.round}`;
      const textual = kindOf(it.baseline.renderFile) === "text" && kindOf(primary.renderFile) === "text";
      panes.push({ key: "baseline", name: textual ? `Changes since ${label.toLowerCase()}` : label, path: it.baseline.renderFile, metrics: it.baseline.metrics, diffAgainst: textual ? primary.renderFile : undefined });
    }
    for (const c of it.candidates.slice(1)) panes.push({ key: c.id, name: variantLabel(c.id), path: c.renderFile, metrics: c.metrics, error: c.error, compareTo: primary.metrics });
    if (ri.expected !== undefined) panes.push({ key: "expected", name: "Your example", text: asText(ri.expected) });
  }
  const grid = h("div", { class: `outputs ${comparing ? "compare" : ""}` });
  for (const p of panes) {
    const body = h("div");
    grid.append(h("figure", { class: `out ${p.primary ? "primary" : ""}` },
      h("figcaption", {}, h("span", { class: "name" }, p.name), ...metricsCaption(p.metrics, p.compareTo), f?.pick === p.key ? h("span", { class: "picked" }, "preferred") : null),
      body,
    ));
    fillPane(it, p, body, grid);
  }
  return grid;
}

/**
 * A drawing from the program, made safe to inline in the feed: no scripts, event handlers,
 * javascript: links, or embedded HTML, and its <style> rules apply to this drawing only.
 * Parsed in an inert document, so nothing in it runs before it is cleaned.
 */
function safeSvg(markup) {
  const svg = new DOMParser().parseFromString(markup, "text/html").querySelector("svg");
  if (!svg) return null;
  for (const el of svg.querySelectorAll("script, foreignObject")) el.remove();
  for (const el of svg.querySelectorAll("set, animate")) if (/href/i.test(el.getAttribute("attributeName") ?? "")) el.remove();
  for (const el of [svg, ...svg.querySelectorAll("*")])
    for (const { name, value } of [...el.attributes])
      if (/^on/i.test(name) || (/href$/i.test(name) && /^\s*javascript:/i.test(value))) el.removeAttribute(name);
  for (const style of svg.querySelectorAll("style")) style.textContent = `@scope {\n${style.textContent}\n}`;
  return document.importNode(svg, true);
}

function asText(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") for (const k of ["text", "markdown"]) if (typeof value[k] === "string") return value[k];
  return JSON.stringify(value, null, 2);
}

async function fillPane(it, p, body, grid) {
  if (p.error) return body.append(h("div", { class: "error" }, p.error));
  if (p.text !== undefined) return body.append(textView(it, p.text, p.key, false));
  const content = await file(p.path);
  if (content == null) return body.append(h("div", { class: "error" }, "No output."));
  const kind = kindOf(p.path);
  if (kind === "text") {
    if (p.diffAgainst) {
      const now = await file(p.diffAgainst);
      if (now != null) return body.append(diffView(content, now));
    }
    return body.append(textView(it, content, p.key, Boolean(p.primary)));
  }
  if (kind === "html" || kind === "app") return body.append(await livePane(it, p, kind, content));
  // SVG drawing: pan/zoom shared across the card's panes, click to comment.
  const canvas = h("div", { class: "canvas", "data-pane": p.key });
  const svg = safeSvg(content);
  if (!svg) return body.append(h("div", { class: "error" }, "The output is not an SVG drawing."));
  canvas.append(svg);
  // Pan and zoom need a viewBox of four space-separated numbers. Without one, use the drawing's size.
  const size = (a, fallback) => parseFloat(svg.getAttribute(a)) || fallback;
  svg.setAttribute("viewBox", (svg.getAttribute("viewBox") ?? `0 0 ${size("width", 300)} ${size("height", 150)}`).trim().split(/[\s,]+/).join(" "));
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.dataset.fit = svg.getAttribute("viewBox");
  const vb = svg.getAttribute("viewBox").split(/\s+/).map(Number);
  if (vb[2] / vb[3] > 2.2) grid.classList.add("stack");
  // The box takes the drawing's shape, so a tall drawing gets a tall box (capped by CSS).
  canvas.style.setProperty("--ar", String(vb[2] / vb[3]));
  if (state.viewBoxes.has(it.inputId)) svg.setAttribute("viewBox", state.viewBoxes.get(it.inputId));
  const zoom = (k) => {
    const [x, y, w, hh] = svg.getAttribute("viewBox").split(/\s+/).map(Number);
    setViewBox(it, `${x + (w - w * k) / 2} ${y + (hh - hh * k) / 2} ${w * k} ${hh * k}`);
  };
  body.append(
    h("div", { class: "draw-tools" },
      h("button", { class: "icon", title: "Zoom out (⌘ + wheel)", "aria-label": "Zoom out", onclick: () => zoom(1.25) }, "−"),
      h("button", { class: "icon", title: "Zoom in (⌘ + wheel)", "aria-label": "Zoom in", onclick: () => zoom(0.8) }, "+"),
      h("button", { title: "Fit the drawing (double-click)", onclick: () => setViewBox(it, svg.dataset.fit) }, "Fit"),
      h("button", { title: "Fill the window (f, Esc to leave)", onclick: (e) => toggleFull(e.target.closest("figure")) }, "Full screen"),
    ),
    canvas,
  );
  drawPins(it, svg, p.key);
  attachPanZoom(it, canvas, svg, p.key);
}

// ---------- text: comments and diffs ----------

/** Text with Markdown in it: not JSON, and has a heading, list, quote, emphasis, or inline code. */
const looksMarkdown = (text) => !/^\s*[[{]/.test(text) && /(^|\n)(#{1,6} |\s*([-*+]|\d+\.) |> |```)|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)/.test(text);

/**
 * Markdown styles as [start, end, class] ranges over the raw text. The symbols stay in the
 * text (styled faint), so selection offsets for comments still index the raw text.
 */
// ---------- code: a small highlighter, no dependencies ----------

const KEYWORDS = new Set(("abstract as async await break case catch class const continue def default defer del delete do elif else enum "
  + "except export extends false finally fn for from func function go if impl implements import in instanceof interface is lambda let "
  + "match mod mut new nil none None null of package pass private protected pub public raise readonly return satisfies select self "
  + "static struct super switch this throw true True False try type typeof undefined use var void when where while with yield").split(" "));
const HASH_COMMENTS = new Set(["py", "python", "rb", "ruby", "sh", "bash", "zsh", "yaml", "yml", "toml", "r", "elixir", "ex"]);

/** Token ranges ({start, end, cls}) for code, offset by `at`. Comments, strings, numbers, keywords, types. */
function codeRanges(code, lang = "", at = 0) {
  const hash = HASH_COMMENTS.has(lang.toLowerCase());
  const re = new RegExp([
    hash ? String.raw`#[^\n]*` : String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`,
    String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60`,
    String.raw`\b\d[\d_]*(?:\.\d+)?\b`,
    String.raw`[A-Za-z_$][\w$]*`,
  ].map((s) => `(${s})`).join("|"), "g");
  const out = [];
  for (const m of code.matchAll(re)) {
    const [tok, comment, str, num, word] = m;
    const cls = comment ? "tok-comment" : str ? "tok-string" : num ? "tok-number"
      : KEYWORDS.has(word) ? "tok-keyword" : /^[A-Z][a-z]/.test(word) ? "tok-type" : code[m.index + tok.length] === "(" ? "tok-fn" : null;
    if (cls) out.push({ start: at + m.index, end: at + m.index + tok.length, cls });
  }
  return out;
}

/** Highlighted code as a <pre>. */
function codeBlock(code, lang) {
  const pre = h("pre", { class: "code" });
  let pos = 0;
  for (const r of codeRanges(code, lang)) {
    if (r.start > pos) pre.append(code.slice(pos, r.start));
    pre.append(h("span", { class: r.cls }, code.slice(r.start, r.end)));
    pos = r.end;
  }
  pre.append(code.slice(pos));
  return pre;
}

function markdownRanges(text) {
  const out = [];
  const add = (start, end, cls) => end > start && out.push({ start, end, cls });
  let pos = 0;
  let fence = null; // { lang, start } while inside a fenced block
  for (const line of text.split("\n")) {
    const end = pos + line.length;
    const open = /^\s*```\s*([\w+-]*)/.exec(line);
    if (open) {
      if (fence) out.push(...codeRanges(text.slice(fence.start, pos), fence.lang, fence.start)), (fence = null);
      else fence = { lang: open[1], start: end + 1 };
      add(pos, end, "md-sym");
    } else if (fence) add(pos, end, "md-pre");
    else {
      const heading = /^(#{1,6})\s+/.exec(line);
      if (heading) add(pos, end, `md-h md-h${Math.min(heading[1].length, 3)}`), add(pos, pos + heading[0].length, "md-sym");
      const quote = /^>\s?/.exec(line);
      if (quote) add(pos, end, "md-quote"), add(pos, pos + quote[0].length, "md-sym");
      const bullet = /^(\s*)([-*+]|\d+\.)\s/.exec(line);
      if (bullet && !heading) add(pos + bullet[1].length, pos + bullet[0].length, "md-sym md-bullet");
      const inline = [
        [/`([^`]+)`/g, "md-code", 1],
        [/\*\*([^*]+)\*\*|__([^_]+)__/g, "md-b", 2],
        [/(?<![*\w])\*(?!\s)([^*]+?)\*(?![*\w])|(?<![_\w])_(?!\s)([^_]+?)_(?![_\w])/g, "md-i", 1],
        [/\[([^\]]+)\]\(([^)]+)\)/g, "md-link", 0],
      ];
      const code = [];
      for (const [re, cls, sym] of inline)
        for (const m of line.matchAll(re)) {
          const a = pos + m.index, b = a + m[0].length;
          if (cls !== "md-code" && code.some(([x, y]) => a < y && x < b)) continue;
          if (cls === "md-code") code.push([a, b]);
          if (cls === "md-link") {
            const label = m[1].length;
            add(a + 1, a + 1 + label, "md-link"), add(a, a + 1, "md-sym"), add(a + 1 + label, b, "md-sym");
          } else add(a + sym, b - sym, cls), add(a, a + sym, "md-sym"), add(b - sym, b, "md-sym");
        }
    }
    pos = end + 1;
  }
  if (fence) out.push(...codeRanges(text.slice(fence.start), fence.lang, fence.start));
  return out;
}

/** JSON text is shown as code. */
const looksJson = (text) => {
  if (!/^\s*[[{]/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
};

function textView(it, text, paneKey, commentable) {
  const json = looksJson(text);
  const div = h("div", { class: `text ${json ? "is-code" : ""}` });
  const pins = (state.draft.items[it.inputId]?.pins ?? []).map((p, i) => ({ ...p, n: i + 1 })).filter((p) => p.start !== undefined && (p.candidateId ?? it.candidates[0].id) === paneKey);
  const styles = json ? codeRanges(text, "json") : looksMarkdown(text) ? markdownRanges(text) : [];
  // Split the text at comment and style boundaries. Each segment takes every style
  // covering it and the first comment covering it.
  const cuts = [...new Set([0, text.length, ...pins.flatMap((p) => [p.start, p.end]), ...styles.flatMap((r) => [r.start, r.end])])].filter((x) => x >= 0 && x <= text.length).sort((a, b) => a - b);
  // Sweep the styles in start order, keeping only those still open, so a large JSON output
  // (thousands of tokens) costs one pass instead of every style for every segment.
  const byStart = [...styles].sort((x, y) => x.start - y.start);
  let next = 0, open = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]];
    const pin = pins.find((p) => p.start <= a && p.end >= b);
    while (next < byStart.length && byStart[next].start <= a) open.push(byStart[next++]);
    open = open.filter((r) => r.end > a);
    const cls = open.filter((r) => r.end >= b).map((r) => r.cls).join(" ");
    const seg = cls ? h("span", { class: cls }, text.slice(a, b)) : text.slice(a, b);
    if (!pin) div.append(seg);
    else {
      const mark = h("mark", { title: pin.note }, seg);
      if (pin.end === b) mark.dataset.n = pin.n;
      div.append(mark);
    }
  }
  if (commentable && editable())
    div.addEventListener("mouseup", (e) => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !div.contains(sel.anchorNode) || !div.contains(sel.focusNode)) return;
      const range = sel.getRangeAt(0);
      const before = document.createRange();
      before.selectNodeContents(div);
      before.setEnd(range.startContainer, range.startOffset);
      // Snap to whole words so a sloppy drag still quotes something readable.
      let start = before.toString().length;
      let end = start + range.toString().length;
      while (start > 0 && /[\p{L}\p{N}'’]/u.test(text[start - 1])) start--;
      while (end < text.length && /[\p{L}\p{N}'’]/u.test(text[end])) end++;
      const quote = text.slice(start, end);
      if (!quote.trim()) return;
      openPop(e.clientX, e.clientY, it.inputId, { quote, start, end, candidateId: paneKey }, `“${quote.length > 120 ? `${quote.slice(0, 120)}…` : quote}”`);
    });
  return div;
}

function diffView(before, after) {
  const tok = (s) => s.split(/(\s+)/).filter((t) => t !== "");
  const a = tok(before), b = tok(after);
  const div = h("div", { class: "text" });
  if (a.length * b.length > 4_000_000) return div.append(before), div;
  // Word-level LCS.
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) ops.push(["=", a[i++]]), j++;
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(["-", a[i++]]);
    else ops.push(["+", b[j++]]);
  }
  while (i < a.length) ops.push(["-", a[i++]]);
  while (j < b.length) ops.push(["+", b[j++]]);
  // Mostly rewritten: a word diff is noise, so show the earlier text as is.
  const words = (xs) => xs.filter((t) => t.trim()).length;
  const kept = words(ops.filter(([o]) => o === "=").map(([, t]) => t));
  if (kept < 0.5 * Math.min(words(a), words(b))) {
    div.append(h("div", { class: "muted", style: "font-size:12px;margin-bottom:8px" }, "Mostly rewritten. Earlier version:"), before);
    return div;
  }
  // Group each run of changes (whitespace inside a run joins it) as removed text, then added text.
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === "=") {
      div.append(ops[k++][1]);
      continue;
    }
    let del = "", ins = "";
    while (k < ops.length && (ops[k][0] !== "=" || (!ops[k][1].trim() && ops[k + 1] && ops[k + 1][0] !== "="))) {
      const [o, t] = ops[k++];
      if (o !== "+") del += t;
      if (o !== "-") ins += t;
    }
    if (del.trim()) div.append(h("del", {}, del));
    if (ins.trim()) div.append(h("ins", {}, ins));
    if (!del.trim() && !ins.trim()) div.append(ins || del);
  }
  return div;
}

// ---------- live pages: running apps and generated HTML ----------

const live = new WeakMap(); // iframe -> { id, paneKey, kind, view, commentable }
let overlaySource = null;

async function livePane(it, p, kind, content) {
  const id = it.inputId;
  const view = kind === "app" ? JSON.parse(content) : { marks: [] };
  const commentable = Boolean(p.primary);
  const frame = h("iframe", { class: "live-frame", title: p.name });
  let openUrl = null;
  if (kind === "html") {
    // Scripts run in an opaque origin: the page talks to the feed only through postMessage,
    // and can't fetch from localhost, so the overlay goes in inline.
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    overlaySource ??= fetch("/overlay.js").then((r) => r.text());
    const tag = `<script>${(await overlaySource).replaceAll("</script", "<\\/script")}</script>`;
    frame.srcdoc = /<\/head>/i.test(content) ? content.replace(/<\/head>/i, (m) => tag + m) : tag + content;
  } else {
    const res = await (await fetch(`/api/app?path=${encodeURIComponent(p.path)}`)).json();
    if (res.error) return h("div", { class: "error" }, `Could not open the app: ${res.error}`);
    frame.src = openUrl = res.url;
  }
  live.set(frame, { id, paneKey: p.key, kind, view, commentable });

  const key = `${id}:${p.key}`;
  const setMode = (m) => {
    state.modes.set(key, m);
    for (const b of tools.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === m));
    syncFrame(frame);
  };
  const marksBtn = view.marks?.length
    ? h("button", { "aria-pressed": "true", title: "Show or hide what the output points at", onclick: () => { const on = marksBtn.getAttribute("aria-pressed") !== "true"; marksBtn.setAttribute("aria-pressed", String(on)); live.get(frame).showMarks = on; syncFrame(frame); } }, `Marks · ${view.marks.length}`)
    : null;
  const tools = h("div", { class: "live-tools" },
    h("div", { class: "seg", role: "group", "aria-label": "Mode" },
      h("button", { "data-mode": "use", title: "Use the page normally (m)", onclick: () => setMode("use") }, "Use"),
      h("button", { "data-mode": "review", title: "Click elements to comment on them (m)", onclick: () => setMode("review") }, "Review"),
    ),
    marksBtn,
    h("span", { class: "spacer" }),
    openUrl ? h("a", { href: openUrl, target: "_blank", rel: "noopener", class: "ghost-link" }, "Open in tab") : null,
    h("button", { title: "Fill the window (Esc to leave)", onclick: (e) => toggleFull(e.target.closest("figure")) }, "Full screen"),
  );
  for (const b of tools.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === modeOf(frame)));
  const out = h("div", { class: "live" }, tools, h("div", { class: "live-body" }, frame));
  if (view.text) {
    const textBox = h("div", { class: "live-text" });
    const fill = () => textBox.replaceChildren(textView(it, view.text, `${p.key}:text`, commentable));
    textBox.refresh = fill;
    fill();
    out.append(textBox);
  }
  return out;
}

function modeOf(frame) {
  const info = live.get(frame);
  return state.modes.get(`${info.id}:${info.paneKey}`) ?? (info.kind === "html" ? "review" : "use");
}

function syncFrame(frame) {
  const info = live.get(frame);
  const it = info && item(info.id);
  if (!it || !frame.contentWindow) return;
  const primaryId = it.candidates[0].id;
  const own = (state.draft.items[info.id]?.pins ?? []).map((p, i) => ({ ...p, n: i + 1 })).filter((p) => (p.selector || (p.judge !== undefined && p.quote)) && (p.candidateId ?? primaryId) === info.paneKey);
  const prior = info.commentable ? (it.priorFeedback?.pins ?? []).map((p, i) => ({ ...p, n: i + 1, prior: true })).filter((p) => p.selector) : [];
  frame.contentWindow.postMessage({ etude: "set", mode: modeOf(frame), marks: info.view.marks ?? [], showMarks: info.showMarks ?? true, pins: [...prior, ...own] }, "*");
}

addEventListener("message", (e) => {
  if (!e.data?.etude) return;
  const frame = [...document.querySelectorAll("iframe.live-frame")].find((f) => f.contentWindow === e.source);
  const info = frame && live.get(frame);
  if (!info) return;
  if (e.data.etude === "ready") return syncFrame(frame);
  if (e.data.etude === "escape") return toggleFull(null);
  if (e.data.etude !== "pick" || !info.commentable || !editable()) return;
  const { selector, text, marks = [], url, rect } = e.data;
  const fr = frame.getBoundingClientRect();
  const labels = marks.map((m) => info.view.marks?.find((x) => x.id === m)?.label ?? m);
  const label = [labels.join(", "), text ? `“${text.length > 80 ? `${text.slice(0, 80)}…` : text}”` : selector].filter(Boolean).join(" · ");
  setFocus(info.id, false);
  openPop(fr.left + rect.x + Math.min(rect.w, 24), fr.top + rect.y + Math.min(rect.h, 24), info.id,
    { selector, quote: text || undefined, targetId: marks[0], url: info.kind === "app" ? url : undefined, candidateId: info.paneKey }, label);
});

function toggleFull(figure) {
  const current = document.querySelector("figure.full");
  current?.classList.remove("full");
  document.body.classList.remove("has-full");
  if (figure && figure !== current) {
    figure.classList.add("full");
    document.body.classList.add("has-full");
  }
}

// ---------- drawings: pins, pan, zoom ----------

function drawPins(it, svg, paneKey) {
  $(".hc-pins", svg)?.remove();
  const primaryId = it.candidates[0].id;
  const g = document.createElementNS("http://www.w3.org/2000/svg", "g");
  g.setAttribute("class", "hc-pins");
  const vb = svg.viewBox.baseVal;
  const r = Math.max(vb.width, vb.height) / 70;
  const own = (state.draft.items[it.inputId]?.pins ?? []).map((p, i) => ({ p: { ...p }, n: i + 1, cls: `hc-pin ${p.judge !== undefined ? "judge" : ""}` })).filter(({ p }) => (p.x !== undefined || p.targetId) && (p.candidateId ?? primaryId) === paneKey);
  const prior = paneKey === "baseline" && it.baseline?.label === "previous"
    ? (it.priorFeedback?.pins ?? []).map((p, i) => ({ p, n: i + 1, cls: "hc-pin prior" })).filter(({ p }) => p.x !== undefined && (p.candidateId ?? primaryId) === primaryId)
    : [];
  for (const { p, n, cls } of [...prior, ...own]) {
    // A judge comment names an element, not a point: pin it at the element's center.
    if (p.x === undefined && p.targetId) {
      const el = svg.querySelector(`[data-etude-id="${CSS.escape(p.targetId)}"]`);
      const box = el?.getBBox?.();
      if (!box) continue;
      p.x = Math.round(box.x + box.width / 2);
      p.y = Math.round(box.y + box.height / 2);
    }
    const pin = document.createElementNS("http://www.w3.org/2000/svg", "g");
    pin.setAttribute("class", cls);
    pin.innerHTML = `<circle cx="${p.x}" cy="${p.y}" r="${r}"/><text x="${p.x}" y="${p.y + r * 0.4}" font-size="${r * 1.1}">${n}</text><title>${esc(p.note)}</title>`;
    g.append(pin);
  }
  svg.append(g);
}

function svgPoint(svg, x, y) {
  const pt = svg.createSVGPoint();
  pt.x = x;
  pt.y = y;
  return pt.matrixTransform(svg.getScreenCTM().inverse());
}

function setViewBox(it, vb) {
  state.viewBoxes.set(it.inputId, vb);
  const cardEl = document.querySelector(`.card[data-id="${CSS.escape(it.inputId)}"]`);
  for (const svg of cardEl?.querySelectorAll(".canvas svg") ?? []) {
    svg.setAttribute("viewBox", vb);
    drawPins(it, svg, svg.closest(".canvas").dataset.pane);
  }
}

/** The tagged element under the pointer, or the closest one within ~12px. */
function nearestTarget(canvas, x, y) {
  for (let r = 0; r <= 12; r += 3)
    for (let a = 0; a < (r ? 8 : 1); a++) {
      const el = document.elementFromPoint(x + r * Math.cos((a * Math.PI) / 4), y + r * Math.sin((a * Math.PI) / 4));
      const hit = el?.closest("[data-etude-id], [data-hc-id]");
      if (hit && canvas.contains(hit)) return hit;
    }
  return null;
}

function attachPanZoom(it, canvas, svg, paneKey) {
  // Plain wheel scrolls the feed. ⌘/ctrl + wheel (and trackpad pinch) zooms.
  canvas.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const [x, y, w, hh] = svg.getAttribute("viewBox").split(/\s+/).map(Number);
    const p = svgPoint(svg, e.clientX, e.clientY);
    const k = Math.exp(e.deltaY * 0.01);
    setViewBox(it, `${p.x - (p.x - x) * k} ${p.y - (p.y - y) * k} ${w * k} ${hh * k}`);
  }, { passive: false });
  let start = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    start = { x: e.clientX, y: e.clientY, vb: svg.getAttribute("viewBox").split(/\s+/).map(Number), moved: false, ctm: svg.getScreenCTM() };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!start) return;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!start.moved && Math.hypot(dx, dy) < 4) return;
    start.moved = true;
    canvas.classList.add("panning");
    const [x, y, w, hh] = start.vb;
    setViewBox(it, `${x - dx / start.ctm.a} ${y - dy / start.ctm.d} ${w} ${hh}`);
  });
  canvas.addEventListener("pointerup", (e) => {
    canvas.classList.remove("panning");
    const s = start;
    start = null;
    canvas.releasePointerCapture(e.pointerId);
    if (!s || s.moved || !editable()) return;
    const hit = nearestTarget(canvas, e.clientX, e.clientY);
    const p = svgPoint(svg, e.clientX, e.clientY);
    const target = hit?.dataset.etudeId ?? hit?.dataset.hcId;
    openPop(e.clientX, e.clientY, it.inputId, { x: Math.round(p.x), y: Math.round(p.y), candidateId: paneKey, targetId: target }, target ?? `point (${Math.round(p.x)}, ${Math.round(p.y)})`);
  });
  canvas.addEventListener("dblclick", () => setViewBox(it, svg.dataset.fit));
}

// ---------- comment popover ----------

let pending = null;
function setTone(tone) {
  if (pending) pending.tone = tone;
  for (const b of document.querySelectorAll("#pop [data-tone]")) b.setAttribute("aria-pressed", String(b.dataset.tone === tone));
  $("#pop-note").placeholder = tone === "like" ? "What should stay this way?" : "What's wrong here?";
}
for (const b of document.querySelectorAll("#pop [data-tone]")) b.onclick = () => setTone(b.dataset.tone);
function openPop(cx, cy, inputId, pin, label) {
  pending = { inputId, pin };
  setTone("fix");
  $("#pop-target").textContent = label;
  $("#pop-note").value = "";
  const pop = $("#pop");
  pop.hidden = false;
  pop.style.left = `${Math.min(cx + 12, innerWidth - 316)}px`;
  pop.style.top = `${Math.min(cy + 12, innerHeight - 170)}px`;
  $("#pop-note").focus();
}
function closePop() {
  pending = null;
  $("#pop").hidden = true;
}
function savePop() {
  const note = $("#pop-note").value.trim();
  if (!pending || !note) return closePop();
  const id = pending.inputId;
  const f = fb(id);
  f.pins.push({ ...pending.pin, tone: pending.tone, note });
  if (!f.verdict && pending.tone === "fix") f.verdict = "reject";
  closePop();
  getSelection()?.removeAllRanges();
  saveDraft();
  rerenderCard(id);
}
$("#pop-save").onclick = savePop;
$("#pop-cancel").onclick = closePop;
$("#pop-note").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    savePop();
  } else if (e.key === "Escape") closePop();
});

// ---------- card footer: verdicts, preference, notes ----------

function foot(it) {
  const id = it.inputId;
  const f = state.draft.items[id] ?? { verdict: null, pick: null, note: "", pins: [] };
  const ro = !editable();
  const suggest = !f.verdict && judgeShown(id) ? judgment(id)?.verdict : null;
  const vbtn = (v, text, key) => h("button", { class: `${v} ${suggest === v ? "suggested" : ""}`, title: suggest === v ? "The judge suggests this" : null, "aria-pressed": String(f.verdict === v), disabled: ro, onclick: (e) => { e.stopPropagation(); setVerdict(id, v); } }, text, h("kbd", {}, key));
  const prefer = it.candidates.length > 1
    ? [h("span", { class: "sep" }), ...it.candidates.map((c) => h("button", { class: "prefer", "aria-pressed": String(f.pick === c.id), disabled: ro, onclick: () => setPick(id, c.id) }, `Prefer ${variantLabel(c.id)}`)),
       h("button", { class: "prefer", "aria-pressed": String(f.pick === "same"), disabled: ro, onclick: () => setPick(id, "same") }, "Same")]
    : [];
  const note = h("textarea", { class: "note", rows: f.verdict === "reject" || f.note ? 3 : 1, placeholder: f.verdict === "reject" ? "What's wrong? Be as specific as you like." : "Note (optional)", disabled: ro });
  note.value = f.note ?? "";
  note.addEventListener("input", () => {
    fb(id).note = note.value;
    saveDraft();
  });
  note.addEventListener("focus", () => (note.rows = Math.max(note.rows, 3)));
  note.addEventListener("keydown", (e) => {
    if (e.key === "Escape") note.blur();
  });
  const pins = (f.pins ?? []).map((p, i) => {
    const fromJudge = p.judge !== undefined;
    const edited = fromJudge && judgment(id)?.pins?.[p.judge]?.note !== p.note;
    const text = h("span", { class: `pin-note ${ro ? "" : "editable"}`, title: ro ? null : "Click to edit", onclick: ro ? null : (e) => editPin(id, i, e.currentTarget) }, p.note);
    return h("li", { class: fromJudge ? "from-judge" : "" }, h("span", { class: `num ${p.tone === "like" ? "like" : ""}`, title: p.tone === "like" ? "Keep" : "Fix" }, i + 1),
      h("span", {}, text, fromJudge ? h("span", { class: "judge-mark", title: edited ? "The judge's comment, edited by you" : "The judge's comment. Delete it if it's wrong; edit it if it's partly right." }, edited ? "judge, edited" : "judge") : null,
        h("span", { class: "where" }, pinWhere(p), it.candidates.length > 1 && p.candidateId ? ` · ${variantLabel(p.candidateId.replace(/:text$/, ""))}` : "")),
      ro ? null : h("button", { class: "ghost", title: fromJudge ? "Delete: the judge was wrong" : "Remove comment", onclick: () => { fb(id).pins.splice(i, 1); saveDraft(); rerenderCard(id); } }, "×"));
  });
  return h("footer", { class: "card-foot" },
    pins.length ? h("ul", { class: "comments" }, ...pins) : null,
    h("div", { class: "verdicts" }, vbtn("accept", "Good", "a"), vbtn("reject", "Needs work", "r"), vbtn("skip", "Skip", "s"), ...prefer, note),
  );
}

/** Edit a comment in place. Enter saves, Escape cancels, an empty note deletes it. */
function editPin(id, i, span) {
  if (span.querySelector("textarea")) return;
  const pin = fb(id).pins[i];
  const input = h("textarea", { class: "pin-edit", rows: 2 });
  input.value = pin.note;
  const done = (save) => {
    if (save) {
      const note = input.value.trim();
      if (note) pin.note = note;
      else fb(id).pins.splice(i, 1);
      saveDraft();
    }
    rerenderCard(id);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) e.preventDefault(), done(true);
    else if (e.key === "Escape") e.stopPropagation(), done(false);
  });
  input.addEventListener("blur", () => done(true));
  span.replaceChildren(input);
  input.focus();
}

function pinWhere(p) {
  if (p.selector) return [p.targetId, p.quote ? `“${p.quote}”` : p.selector].filter(Boolean).join(" · ");
  if (p.quote !== undefined) return `“${p.quote}”`;
  return p.targetId ?? `(${p.x}, ${p.y})`;
}

/** Rebuild a card. Live pages keep their frame (and the app's state) unless `full`. */
function rerenderCard(id, full = false) {
  const old = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  const it = item(id);
  if (!old || !it) return;
  const keep = !full && old.querySelector(".live-frame") ? old.querySelector(":scope > .outputs") : null;
  const fresh = card(it, Boolean(keep));
  const fullAt = [...old.querySelectorAll("figure")].findIndex((f) => f.classList.contains("full"));
  if (!keep) {
    old.replaceWith(fresh);
    // Stay full screen on the rebuilt figure; the old one is gone, and has-full would lock scrolling.
    if (fullAt >= 0) toggleFull(fresh.querySelectorAll("figure")[fullAt] ?? null);
  } else {
    const kids = [...fresh.children];
    const at = kids.findIndex((k) => k.classList.contains("outputs"));
    for (const c of [...old.children]) if (c !== keep) c.remove();
    keep.before(...kids.slice(0, at));
    keep.after(...kids.slice(at + 1));
    old.className = fresh.className;
    for (const f of keep.querySelectorAll("iframe.live-frame")) syncFrame(f);
    for (const t of keep.querySelectorAll(".live-text")) t.refresh?.();
  }
  markFocus();
  renderBar();
}

function setVerdict(id, v) {
  if (!editable() || !id) return;
  const f = fb(id);
  f.verdict = f.verdict === v ? null : v;
  // A blind rating reveals the judge's take, now that it can't sway the verdict.
  if (f.verdict) revealJudge(id);
  saveDraft();
  rerenderCard(id);
}
function setPick(id, p) {
  if (!editable()) return;
  const f = fb(id);
  f.pick = f.pick === p ? null : p;
  saveDraft();
  rerenderCard(id);
}
function toggleCollapsed(id, collapse = !state.collapsed.has(id)) {
  if (!id) return;
  if (collapse) state.collapsed.add(id);
  else state.collapsed.delete(id);
  // Toggle in place: hidden live frames keep the app's state.
  const el = document.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
  el?.classList.toggle("collapsed", collapse);
  const chev = el?.querySelector(".chev");
  if (chev) {
    chev.setAttribute("aria-expanded", String(!collapse));
    chev.ariaLabel = chev.ariaLabel.replace(/^(Collapse|Expand)/, collapse ? "Expand" : "Collapse");
  }
}

function toggleCompare(id) {
  state.compare.set(id, !state.compare.get(id));
  rerenderCard(id, true);
}

// ---------- focus and keyboard ----------

let programmaticScroll = 0;
function markFocus() {
  for (const el of document.querySelectorAll(".card")) el.classList.toggle("focused", el.dataset.id === state.focus);
}
function setFocus(id, scroll = true) {
  if (!id) return;
  state.focus = id;
  markFocus();
  if (scroll) {
    programmaticScroll = Date.now();
    document.querySelector(`.card[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}
function step(delta) {
  const ids = items().map((i) => i.inputId);
  const at = ids.indexOf(state.focus);
  setFocus(ids[Math.max(0, Math.min(ids.length - 1, at + delta))]);
}
function nextUnrated() {
  const ids = items().map((i) => i.inputId);
  const at = ids.indexOf(state.focus);
  const next = [...ids.slice(at + 1), ...ids.slice(0, at)].find((id) => !state.draft.items[id]?.verdict);
  if (next) setFocus(next);
}

// While scrolling by hand, the keyboard acts on the topmost visible card.
addEventListener("scroll", () => {
  if (Date.now() - programmaticScroll < 800) return;
  const top = 52 + 40;
  const best = [...document.querySelectorAll(".card")].find((el) => el.getBoundingClientRect().bottom > top);
  if (best && best.dataset.id !== state.focus) {
    state.focus = best.dataset.id;
    markFocus();
  }
}, { passive: true });

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") return submit();
  if (e.target.closest("textarea, input") || e.metaKey || e.ctrlKey || e.altKey) return;
  const id = state.focus;
  if (["j", "k", "a", "s", "r", "c", "n", "m"].includes(e.key)) e.preventDefault();
  switch (e.key) {
    case "j": return step(1);
    case "k": return step(-1);
    case "a": setVerdict(id, "accept"); return state.draft.items[id]?.verdict && nextUnrated();
    case "s": setVerdict(id, "skip"); return state.draft.items[id]?.verdict && nextUnrated();
    case "r":
      setVerdict(id, "reject");
      if (state.draft.items[id]?.verdict === "reject") document.querySelector(`.card[data-id="${CSS.escape(id)}"] textarea`)?.focus();
      return;
    case "c": return id && item(id) && toggleCompare(id);
    case "n": return document.querySelector(`.card[data-id="${CSS.escape(id)}"] textarea`)?.focus();
    case "m": {
      const frame = document.querySelector(`.card[data-id="${CSS.escape(id)}"] iframe.live-frame`);
      return frame && frame.closest(".live").querySelector(`[data-mode="${modeOf(frame) === "review" ? "use" : "review"}"]`).click();
    }
    case "?": return toggleDrawer();
    case "g": return items().some((i) => i.judgment) && setJudgeAfter(!judgeAfter());
    case "v": return wide() && setSide(!document.body.classList.contains("side"));
    case "f": {
      if (document.querySelector("figure.full")) return toggleFull(null);
      return toggleFull(document.querySelector(`.card[data-id="${CSS.escape(id)}"] figure.out`));
    }
    case "ArrowLeft": return toggleCollapsed(id, true);
    case "ArrowRight": return toggleCollapsed(id, false);
    case "Escape": return pending ? closePop() : !$("#drawer").hidden ? toggleDrawer(false) : toggleFull(null);
  }
});

// ---------- submit and live reload ----------

// In-page messages. Native confirm() and alert() are cancelled by embedded browsers.
function toast(message, actions = []) {
  const el = $("#toast");
  el.replaceChildren(h("span", {}, message), ...actions.map(({ label, primary, run }) => h("button", { class: primary ? "primary" : "", onclick: () => { el.hidden = true; run?.(); } }, label)));
  if (!actions.length) el.append(h("button", { class: "ghost", onclick: () => (el.hidden = true) }, "Dismiss"));
  el.hidden = false;
}

async function submit(confirmed = false) {
  if (!editable()) return;
  const unrated = items().filter((i) => !state.draft.items[i.inputId]?.verdict);
  if (unrated.length && confirmed !== true)
    return toast(`${unrated.length} of ${items().length} outputs are unrated. They come back next round.`, [
      { label: "Keep rating", run: () => setFocus(unrated[0].inputId) },
      { label: "Submit anyway", primary: true, run: () => submit(true) },
    ]);
  $("#toast").hidden = true;
  const body = { round: state.roundN, overall: state.draft.overall?.trim() || undefined, items: {} };
  // Unrated outputs keep their comments and preference; they come back next round with them.
  for (const [id, f] of Object.entries(state.draft.items)) {
    if (!f.verdict && !f.pick && !f.note?.trim() && !f.pins?.length && !f.judgeSeen) continue;
    body.items[id] = { verdict: f.verdict, pick: f.pick || undefined, note: f.note?.trim() || undefined, pins: f.pins?.length ? f.pins : undefined, judgeSeen: f.judgeSeen };
  }
  const res = await fetch("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json();
  if (!res.ok) return toast(`Submit failed: ${out.error ?? res.status}`);
  localStorage.removeItem(draftKey());
  await load(state.roundN);
}

let lastStamp = null;
async function poll() {
  try {
    const { stamp } = await (await fetch("/api/stamp")).json();
    if (lastStamp && stamp !== lastStamp) await load(isLatest() || state.roundN == null ? undefined : state.roundN);
    lastStamp = stamp;
  } catch {
    // Retry next tick; lastStamp stays stale so the reload happens again.
  }
  setTimeout(poll, 1500);
}

$("#submit").onclick = submit;
$("#drawer-open").onclick = () => toggleDrawer();
$("#judge-mode").onclick = () => setJudgeAfter(!judgeAfter());
/** Save a display preference. A full localStorage only means it isn't remembered. */
function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered; the current page still uses it.
  }
}
// Side by side needs a wide window (app.css hides the button below 900px).
const wide = () => matchMedia("(min-width: 900px)").matches;
// Layout: input above the outputs, or beside them. Remembered per browser.
function setSide(on, save = true) {
  document.body.classList.toggle("side", on);
  if (save) remember("etude:layout", on ? "side" : "stacked");
  $("#layout").setAttribute("aria-pressed", String(on));
}
setSide(localStorage.getItem("etude:layout") === "side", false);
$("#layout").onclick = () => setSide(!document.body.classList.contains("side"));

function setTheme(theme, save = true) {
  document.documentElement.dataset.theme = theme;
  if (save) remember("etude:theme", theme);
  const next = theme === "dark" ? "light" : "dark";
  $("#theme").textContent = theme === "dark" ? "☀" : "☾";
  $("#theme").title = $("#theme").ariaLabel = `Switch to ${next} theme`;
}
setTheme(document.documentElement.dataset.theme, false);
$("#theme").onclick = () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
$("#drawer-close").onclick = () => toggleDrawer(false);
$("#round-prev").onclick = () => load(state.roundN - 1);
$("#round-next").onclick = () => load(state.roundN + 1);

load().then(poll).catch((error) => {
  $("#feed").replaceChildren(h("div", { class: "empty" }, h("h2", {}, "Could not load session"), h("p", {}, String(error.message))));
});
