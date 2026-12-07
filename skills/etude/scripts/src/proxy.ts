// Serves an app for review with the overlay script injected into its HTML pages.
// One local port per target (any free port), so the app's absolute paths (/assets/x.js) keep working.
// A target is a folder of static files or the origin of a running app (a dev server).
import { createServer, request as httpRequest, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { ROOT } from "./session.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

const OVERLAY_PATH = "/__etude/overlay.js";
const TAG = `<script src="${OVERLAY_PATH}"></script>`;

function inject(html: string): string {
  if (html.includes(OVERLAY_PATH)) return html;
  const at = html.search(/<\/head>/i);
  return at >= 0 ? html.slice(0, at) + TAG + html.slice(at) : TAG + html;
}

const proxies = new Map<string, { server: Server; port: number }>();

/** Start (or reuse) a proxy for `target` and return the URL that opens `path` through it. */
export async function proxyUrl(target: { url?: string; dir?: string; entry?: string }): Promise<string> {
  const key = target.dir ? `dir:${resolve(target.dir)}` : `url:${new URL(target.url!).origin}`;
  let proxy = proxies.get(key);
  if (!proxy) {
    const server = target.dir ? staticServer(resolve(target.dir)) : forwardServer(new URL(target.url!).origin);
    await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
    proxy = { server, port: (server.address() as { port: number }).port };
    proxies.set(key, proxy);
  }
  const path = target.dir ? `/${(target.entry ?? "index.html").replace(/^\//, "")}` : (() => {
    const u = new URL(target.url!);
    return u.pathname + u.search + u.hash;
  })();
  return `http://127.0.0.1:${proxy.port}${path}`;
}

/** Stop every proxy this process started (a CLI command would otherwise stay alive). */
export function closeProxies() {
  for (const { server } of proxies.values()) server.close();
  proxies.clear();
}

function overlay(res: import("node:http").ServerResponse) {
  res.writeHead(200, { "content-type": TYPES[".js"]!, "cache-control": "no-store" });
  res.end(readFileSync(join(ROOT, "ui", "overlay.js")));
}

function staticServer(root: string): Server {
  return createServer((req, res) => {
    // This server runs in the feed's process: a bad request must not stop the feed.
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === OVERLAY_PATH) return overlay(res);
      let file = join(root, normalize(decodeURIComponent(url.pathname)));
      if (file !== root && !file.startsWith(root + sep)) return res.writeHead(403).end();
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
      if (!existsSync(file)) return res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      const type = TYPES[extname(file)] ?? "application/octet-stream";
      const body = readFileSync(file);
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      res.end(type.startsWith("text/html") ? inject(body.toString("utf8")) : body);
    } catch (error) {
      if (!res.headersSent) res.writeHead(400, { "content-type": "text/plain" });
      res.end(String((error as Error).message));
    }
  });
}

function forwardServer(origin: string): Server {
  const target = new URL(origin);
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return createServer((req, res) => {
    if (req.url === OVERLAY_PATH) return overlay(res);
    const upstream = request(
      { protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host, "accept-encoding": "identity" } },
      (up) => {
        const headers = { ...up.headers };
        // The app is framed by the review feed, and the overlay is a same-origin script.
        delete headers["x-frame-options"];
        delete headers["content-security-policy"];
        const html = String(headers["content-type"] ?? "").includes("text/html");
        if (!html) {
          res.writeHead(up.statusCode ?? 502, headers);
          return up.pipe(res);
        }
        const chunks: Buffer[] = [];
        up.on("data", (c) => chunks.push(c));
        up.on("end", () => {
          const body = inject(Buffer.concat(chunks).toString("utf8"));
          delete headers["content-length"];
          res.writeHead(up.statusCode ?? 502, headers);
          res.end(body);
        });
      },
    );
    upstream.on("error", (error) => res.writeHead(502, { "content-type": "text/plain" }).end(`Could not reach ${origin}: ${error.message}`));
    req.pipe(upstream);
  });
}
