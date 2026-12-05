import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Adapter, AppView, Rendered } from "../../src/types.ts";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Generic adapter: the artifact is a small program (run.ts) that the agent writes
 * and rewrites.
 *
 * Output shapes: a string (text, or SVG if it starts with <svg), or an object with one of
 *   { text | markdown }   text, commented by selecting a span
 *   { svg }               a drawing, commented by clicking (tag elements with data-etude-id)
 *   { image }             a PNG/JPEG/GIF/WebP path (relative to the program) or data: URL, commented by clicking
 *   { html }              a generated page, commented by clicking its elements
 *   { app: AppView }      a running app (url) or static folder (dir), with marks over elements;
 *                         an optional { text } beside it is shown under the app
 * plus optional { metrics: Record<string, number> }. Anything else is shown as JSON.
 */
const adapter: Adapter = {
  name: "program",
  // Programs usually call an LLM. Set adapterOptions.deterministic = true for pure code.
  deterministic: false,

  async run({ artifact, inputs, options, context }) {
    const dir = mkdtempSync(join(tmpdir(), "hc-program-"));
    try {
      const jobFile = join(dir, "job.json"), outFile = join(dir, "out.json");
      for (const input of inputs) input.options = { ...input.options, __artifact: artifact };
      writeFileSync(jobFile, JSON.stringify({ inputs: inputs.map(({ id, data, options }) => ({ id, data, options })), options, context }));
      await exec(process.execPath, [join(HERE, "runner.ts"), artifact, jobFile, outFile], {
        cwd: artifact,
        maxBuffer: 64 << 20,
        timeout: Number(options.timeoutMs ?? 15 * 60_000),
      });
      return JSON.parse(readFileSync(outFile, "utf8"));
    } catch (error) {
      const e = error as { stderr?: string; message: string };
      throw new Error(e.stderr?.trim().split("\n").slice(-8).join("\n") || e.message);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },

  render(output, input): Rendered {
    if (typeof output === "string") return output.trimStart().startsWith("<svg") ? { kind: "svg", body: output } : { kind: "text", body: output };
    const o = (output ?? {}) as Record<string, unknown>;
    if (o.app && typeof o.app === "object") {
      const view = { ...(o.app as AppView) };
      if (view.dir && !isAbsolute(view.dir)) view.dir = resolve(artifactOf(input), view.dir);
      if (view.text === undefined && typeof o.text === "string") view.text = o.text;
      return { kind: "app", body: JSON.stringify(view) };
    }
    if (typeof o.image === "string") return { kind: "svg", body: imageSvg(o.image, artifactOf(input), o.width as number, o.height as number) };
    if (typeof o.svg === "string") return { kind: "svg", body: o.svg };
    if (typeof o.html === "string") return { kind: "html", body: o.html };
    if (typeof o.text === "string") return { kind: "text", body: o.text };
    if (typeof o.markdown === "string") return { kind: "text", body: o.markdown };
    return { kind: "text", body: JSON.stringify(output, null, 2) };
  },

  metrics(output) {
    const o = output as Record<string, unknown> | string;
    if (o && typeof o === "object" && o.metrics && typeof o.metrics === "object") return o.metrics as Record<string, number>;
    const text = typeof o === "string" ? o : typeof o?.text === "string" ? o.text : typeof o?.markdown === "string" ? o.markdown : undefined;
    return text === undefined ? {} : { words: text.split(/\s+/).filter(Boolean).length };
  },
};

// render() only sees the input; the runner records the program folder on it for relative paths.
const artifactOf = (input: { options?: Record<string, unknown> }) => String(input.options?.__artifact ?? process.cwd());

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

/** Wrap a raster image in SVG so it gets the drawing tools: zoom, pan, click to comment. */
function imageSvg(src: string, base: string, width?: number, height?: number): string {
  let href = src;
  if (!src.startsWith("data:")) {
    const file = isAbsolute(src) ? src : resolve(base, src);
    if (!existsSync(file)) throw new Error(`image not found: ${file}`);
    const bytes = readFileSync(file);
    href = `data:${MIME[extname(file).toLowerCase()] ?? "image/png"};base64,${bytes.toString("base64")}`;
    // PNG header carries the size; other formats fall back to the given or a default size.
    if (!width && bytes.subarray(1, 4).toString() === "PNG") [width, height] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  const [w, h] = [width || 1200, height || 800];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><image href="${href}" width="${w}" height="${h}" data-etude-id="image"/></svg>`;
}

export default adapter;
