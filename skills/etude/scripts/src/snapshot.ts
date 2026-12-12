// Snapshots of page outputs through headless Chrome: the rendered DOM (so a live app's output
// gets a fingerprint and can be rechecked like any other) and a screenshot (so a judge can see it).
// Optional: without Chrome, app outputs count as changed on every rerun, as before.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { closeProxies, proxyUrl } from "./proxy.ts";
import { stableHash } from "./session.ts";
import type { AppView } from "./types.ts";

const exec = promisify(execFile);

let chrome: string | null | undefined;
export function findChrome(): string | null {
  if (chrome !== undefined) return chrome;
  const candidates = [
    process.env.ETUDE_CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map((bin) => {
      try {
        return execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      } catch {
        return undefined;
      }
    }),
  ];
  chrome = process.env.ETUDE_CHROME === "off" ? null : (candidates.find((c) => c && existsSync(c)) ?? null);
  return chrome;
}

async function headless(url: string, extra: string[]): Promise<string> {
  const profile = mkdtempSync(join(tmpdir(), "etude-chrome-"));
  try {
    const { stdout } = await exec(findChrome()!, [
      "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--mute-audio",
      `--user-data-dir=${profile}`, "--window-size=1280,900", "--virtual-time-budget=4000", ...extra, url,
    ], { maxBuffer: 64 << 20, timeout: 60_000 });
    return stdout;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

/** Page text without markup, scripts, or styles. */
export function pageText(dom: string): string {
  return dom
    .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

export interface Snapshot {
  /** Files next to the render: the DOM after load, and a 1280x900 screenshot. */
  dom?: string;
  screenshot?: string;
  /** Hash of the DOM without scripts or the review overlay. */
  fingerprint?: string;
  error?: string;
}

/** Snapshot an app output (url or dir) or a generated page (html). `base` is the path prefix for the files. */
export async function snapshot(kind: "app" | "html", body: string, base: string): Promise<Snapshot | undefined> {
  if (!findChrome()) return undefined;
  try {
    let url: string;
    if (kind === "html") {
      writeFileSync(`${base}.page.html`, body);
      url = pathToFileURL(`${base}.page.html`).href;
    } else {
      const view = JSON.parse(body) as AppView;
      url = view.dir ? await proxyUrl(view) : view.url!;
    }
    const dom = await headless(url, ["--dump-dom"]);
    await headless(url, [`--screenshot=${base}.png`]);
    writeFileSync(`${base}.dom.html`, dom);
    const stable = dom.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/\s+/g, " ");
    return { dom: `${base}.dom.html`, screenshot: existsSync(`${base}.png`) ? `${base}.png` : undefined, fingerprint: stableHash(stable) };
  } catch (error) {
    return { error: (error as Error).message.split("\n")[0] };
  }
}

export { closeProxies };
