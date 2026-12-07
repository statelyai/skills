// etude review overlay. Injected into a page under review (a live app through the proxy,
// or a generated HTML output). Draws the output's marks and the reviewer's comments over
// the page, and in review mode turns clicks into element picks sent to the review feed.
//
// Parent -> page: { etude: "set", mode: "use" | "review", marks, pins, showMarks }
// Page -> parent: { etude: "ready" } | { etude: "pick", selector, text, marks, url, rect }
(() => {
  if (window.__etude || window.parent === window) return;
  window.__etude = true;

  let mode = "use";
  let marks = [];
  let pins = [];
  let showMarks = true;
  let hovered = null;

  const host = document.createElement("etude-overlay");
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>
    :host { all: initial; }
    .layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; font: 600 11px/1.2 ui-sans-serif, system-ui, sans-serif; }
    .box { position: fixed; border: 1.5px solid #7aa2ff; border-radius: 3px; background: rgb(122 162 255 / .06); }
    .box.hover { border: 2px solid #f5a524; background: rgb(245 165 36 / .1); }
    .label { position: fixed; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 5px; border-radius: 3px; background: #7aa2ff; color: #0b1220; }
    .pin { position: fixed; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%; background: #fbbf24; color: #0b0f16; display: grid; place-items: center; box-shadow: 0 0 0 2px #fff; }
    .pin.like { background: #4ade80; }
    .pin.prior { background: #8792a2; }
  </style><div class="layer"></div>`;
  const layer = shadow.querySelector(".layer");
  // The crosshair has to reach the page's own elements, so this style lives outside the shadow root.
  const cursor = document.createElement("style");
  const mount = () => document.documentElement.append(host, cursor);
  if (document.documentElement) mount();
  else addEventListener("DOMContentLoaded", mount);

  const send = (msg) => parent.postMessage(msg, "*");

  /** The smallest element whose text contains the quote (a judge comment names text, not an element). */
  function byText(quote) {
    const want = quote.replace(/\s+/g, " ").trim();
    let best = null;
    for (const el of document.body.querySelectorAll("*")) {
      if (el.closest("script, style") || !el.textContent.replace(/\s+/g, " ").includes(want)) continue;
      if (!best || best.contains(el)) best = el;
    }
    return best;
  }

  /** A selector that finds this element again: an id, a test id, or a short class/nth path. */
  function selectorOf(el) {
    if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`;
    for (const attr of ["data-testid", "data-test", "data-cy", "aria-label", "name"]) {
      const v = el.getAttribute(attr);
      if (v) {
        const sel = `${el.localName}[${attr}="${CSS.escape(v)}"]`;
        if (document.querySelectorAll(sel).length === 1) return sel;
      }
    }
    const parts = [];
    for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
      let part = node.localName;
      const classes = [...node.classList].filter((c) => !/^(hover|active|focus|selected)$/.test(c)).slice(0, 2);
      if (classes.length) part += classes.map((c) => `.${CSS.escape(c)}`).join("");
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.localName === node.localName) : [];
      if (same.length > 1 && !classes.length) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      parts.unshift(part);
      const sel = parts.join(" > ");
      if (document.querySelectorAll(sel).length === 1) return sel;
      if (node.id) break;
    }
    return parts.join(" > ");
  }

  const query = (sel) => {
    try {
      return [...document.querySelectorAll(sel)];
    } catch {
      return [];
    }
  };
  const visible = (r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  const div = (cls, r, text) => {
    const d = document.createElement("div");
    d.className = cls;
    if (r) Object.assign(d.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    if (text != null) d.textContent = text;
    return d;
  };

  function draw() {
    const out = [];
    // Labels of nested or shared elements would land on the same spot; step each one down
    // until it clears the labels already placed.
    const placed = [];
    const place = (left, top, width) => {
      while (placed.some((p) => Math.abs(p.top - top) < 16 && left < p.left + p.width && p.left < left + width)) top += 16;
      placed.push({ left, top, width });
      return top;
    };
    if (showMarks)
      for (const m of marks) {
        const els = query(m.selector);
        // Boxes always; a label only for the marks under the pointer, to keep the app readable.
        const under = hovered && els.find((x) => x === hovered || x.contains(hovered));
        els.forEach((el) => {
          const r = el.getBoundingClientRect();
          if (!visible(r)) return;
          out.push(div("box", r));
          const label = m.label ?? marks.find((x) => x.id === m.id && x.label)?.label;
          if (el === under && label && !out.some((o) => o.textContent === label)) {
            const l = div("label", null, label);
            l.title = m.detail ?? "";
            const width = Math.min(220, label.length * 6.5 + 10);
            Object.assign(l.style, { left: `${r.left}px`, top: `${place(r.left, Math.max(0, r.top - 17), width)}px` });
            out.push(l);
          }
        });
      }
    if (mode === "review" && hovered) out.push(div("box hover", hovered.getBoundingClientRect()));
    for (const p of pins) {
      const el = (p.selector && query(p.selector)[0]) || (p.quote && byText(p.quote));
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!visible(r)) continue;
      const d = div(`pin ${p.tone === "like" ? "like" : ""} ${p.prior ? "prior" : ""}`, null, p.n);
      Object.assign(d.style, { left: `${r.right - 2}px`, top: `${r.top + 2}px` });
      d.title = p.note;
      out.push(d);
    }
    layer.replaceChildren(...out);
  }

  let queued = false;
  const redraw = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      draw();
    });
  };
  addEventListener("scroll", redraw, { capture: true, passive: true });
  addEventListener("resize", redraw);
  new MutationObserver((records) => {
    if (records.some((r) => !host.contains(r.target) && r.target !== host)) redraw();
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });

  const pageTarget = (e) => {
    const el = e.composedPath().find((n) => n instanceof Element && n !== host);
    return el && el !== document.documentElement && el !== document.body ? el : null;
  };

  // In review mode the page doesn't see pointer or click events: they become picks.
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "submit", "contextmenu"])
    addEventListener(type, (e) => {
      if (mode !== "review") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (type !== "click") return;
      const el = pageTarget(e);
      if (!el) return;
      const r = el.getBoundingClientRect();
      send({
        etude: "pick",
        selector: selectorOf(el),
        text: (el.innerText || el.value || el.getAttribute("placeholder") || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ").slice(0, 200),
        marks: marks.filter((m) => query(m.selector).some((x) => x === el || x.contains(el))).map((m) => m.id),
        url: location.pathname + location.search + location.hash,
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      });
    }, true);
  addEventListener("pointermove", (e) => {
    const el = pageTarget(e);
    if (el !== hovered) {
      hovered = el;
      redraw();
    }
  }, true);
  document.documentElement.addEventListener("mouseleave", () => {
    hovered = null;
    redraw();
  });
  addEventListener("keydown", (e) => {
    // Let the feed's shortcuts work while the page has focus in review mode.
    if (mode === "review" && e.key === "Escape") send({ etude: "escape" });
  }, true);

  addEventListener("message", (e) => {
    if (e.source !== parent || e.data?.etude !== "set") return;
    ({ mode = mode, marks = marks, pins = pins, showMarks = showMarks } = e.data);
    cursor.textContent = mode === "review" ? "* { cursor: crosshair !important; }" : "";
    redraw();
  });
  send({ etude: "ready" });
})();
