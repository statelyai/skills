import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, normalize, sep } from "node:path";
import { ROOT, Session, loadAdapter, pad } from "./session.ts";
import { submitFeedback } from "./round.ts";
import { proxyUrl } from "./proxy.ts";
import { stopStatus, usageByRound } from "./progress.ts";
import { judgeRoundStats } from "./judge.ts";
import type { Feedback } from "./types.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i;

/** Top-level fields of an input (or the input itself) that are image paths or data: URLs. */
function mediaFields(data: unknown): { key: string; value: string }[] {
  const isImage = (v: unknown): v is string => typeof v === "string" && (IMAGE.test(v) || /^data:image\//.test(v));
  if (isImage(data)) return [{ key: "", value: data }];
  if (!data || typeof data !== "object") return [];
  return Object.entries(data).filter((e): e is [string, string] => isImage(e[1])).map(([key, value]) => ({ key, value }));
}

/** Cheap change stamp: number of rounds + whether the latest has feedback + rules mtime. */
function stamp(session: Session) {
  const latest = session.latestRound();
  const rules = session.path("rules.md");
  return [
    latest ?? 0,
    latest !== undefined && session.feedback(latest) ? 1 : 0,
    existsSync(rules) ? statSync(rules).mtimeMs : 0,
  ].join(":");
}

export async function serve(session: Session, port: number) {
  const adapter = await loadAdapter(session.config.adapter);
  const uiDir = join(ROOT, "ui");

  const server = createServer(async (req, res) => {
    const send = (status: number, body: string | Buffer, type = "application/json") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    const json = (value: unknown, status = 200) => send(status, JSON.stringify(value));
    try {
      const url = new URL(req.url ?? "/", "http://x");
      // Only the feed's own page may talk to it. A Host check stops DNS rebinding; an Origin check
      // stops other pages (including a reviewed app on another local port) from posting feedback.
      const { port: bound } = server.address() as { port: number };
      const host = req.headers.host;
      if (host !== `127.0.0.1:${bound}` && host !== `localhost:${bound}`) return send(403, "forbidden", "text/plain");
      if (req.method !== "GET" && req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) return send(403, "forbidden", "text/plain");
      // The session dir tells `serve --detach` that a feed on this port is this session's.
      if (url.pathname === "/api/stamp") return json({ stamp: stamp(session), dir: session.dir });
      if (url.pathname === "/api/state") {
        const rounds = session.roundNumbers();
        const n = Number(url.searchParams.get("round") ?? rounds.at(-1) ?? 0);
        const prevRules = n > 1 && existsSync(session.path("rounds", pad(n - 1), "rules.md"))
          ? readFileSync(session.path("rounds", pad(n - 1), "rules.md"), "utf8")
          : "";
        const roundRules = n && existsSync(session.path("rounds", pad(n), "rules.md"))
          ? readFileSync(session.path("rounds", pad(n), "rules.md"), "utf8")
          : session.rules;
        return json({
          stamp: stamp(session),
          config: session.config,
          metricInfo: adapter.metricInfo ?? {},
          rules: session.rules,
          roundRules,
          prevRules,
          rounds,
          round: n ? session.round(n) : null,
          feedback: n ? (session.feedback(n) ?? null) : null,
          latest: rounds.at(-1) ?? null,
          stats: session.stats(),
          stop: stopStatus(session),
          usage: usageByRound(session),
          judgeRounds: Object.fromEntries(rounds.map((r) => [r, judgeRoundStats(session.round(r), session.feedback(r))]).filter(([, v]) => v)),
          goldens: session.goldens(),
          inputs: session.inputs().map(({ data: _data, expected: _expected, ...meta }) => meta),
          // Full input data (and human examples) only for the items in view.
          roundInputs: n
            ? Object.fromEntries(session.round(n).items.map((it) => {
                const { data, expected } = session.input(it.inputId);
                const media = mediaFields(data).map(({ key }) => ({ key, url: `/api/input-media?id=${encodeURIComponent(it.inputId)}&key=${encodeURIComponent(key)}` }));
                return [it.inputId, { data, expected, media }];
              }))
            : {},
          statuses: Object.fromEntries(session.statuses()),
        });
      }
      // An image an input points at (a path or data: URL in one of its fields), so the card
      // can show it. Only files named by that input are served.
      if (url.pathname === "/api/input-media") {
        const id = url.searchParams.get("id") ?? "";
        if (!/^[\w.-]+$/.test(id) || !existsSync(session.path("inputs", `${id}.json`))) return send(404, "not found", "text/plain");
        const input = session.input(id);
        const field = mediaFields(input.data).find((m) => m.key === url.searchParams.get("key"));
        if (!field) return send(404, "not found", "text/plain");
        if (field.value.startsWith("data:")) {
          const [, type, b64] = /^data:([^;,]+);base64,(.*)$/s.exec(field.value) ?? [];
          return b64 ? send(200, Buffer.from(b64, "base64"), type) : send(415, "unsupported", "text/plain");
        }
        const file = isAbsolute(field.value) ? field.value : join(session.dir, field.value);
        if (!existsSync(file)) return send(404, "not found", "text/plain");
        return send(200, readFileSync(file), TYPES[extname(file).toLowerCase()] ?? "application/octet-stream");
      }
      if (url.pathname === "/api/file") {
        const rel = normalize(url.searchParams.get("path") ?? "");
        const file = join(session.dir, rel);
        if (rel.startsWith("..") || !file.startsWith(session.dir + sep) || !existsSync(file)) return send(404, "not found", "text/plain");
        return send(200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
      }
      // A live app output: start its proxy (overlay injected) and return the URL to frame.
      if (url.pathname === "/api/app") {
        const rel = normalize(url.searchParams.get("path") ?? "");
        const file = join(session.dir, rel);
        // Only rendered app outputs, not any JSON file in the session.
        if (rel.startsWith("..") || !rel.endsWith(".app.json") || !file.startsWith(session.dir + sep) || !existsSync(file)) return json({ error: "not found" }, 404);
        return json({ url: await proxyUrl(JSON.parse(readFileSync(file, "utf8"))) });
      }
      if (url.pathname === "/api/feedback" && req.method === "POST") {
        // A JSON content type makes a cross-origin post need a preflight, which this server never grants.
        if (!String(req.headers["content-type"]).startsWith("application/json")) return json({ error: "expected application/json" }, 415);
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const feedback = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Feedback;
        feedback.submittedAt = new Date().toISOString();
        submitFeedback(session, feedback);
        return json({ ok: true });
      }
      const rel = url.pathname === "/" ? "index.html" : normalize(url.pathname.slice(1));
      const file = join(uiDir, rel);
      if (!file.startsWith(uiDir + sep) || !existsSync(file)) return send(404, "not found", "text/plain");
      return send(200, readFileSync(file), TYPES[extname(file)] ?? "application/octet-stream");
    } catch (error) {
      return json({ error: (error as Error).message }, 500);
    }
  });
  // Take the next free port if the asked-for one is in use.
  for (;; port++) {
    const taken = await new Promise<boolean>((ok, fail) => {
      server.once("error", (e: NodeJS.ErrnoException) => (e.code === "EADDRINUSE" ? ok(true) : fail(e)));
      server.listen(port, "127.0.0.1", () => ok(false));
    });
    if (!taken) return { server, port };
  }
}
