#!/usr/bin/env node
// Shows a model in a Stately embed. State nodes and transitions turn green
// when a reported run covers them and red when no run has.
//
// Usage:
//   node coverage-viewer.mjs --machine <file> [--sdk <dir>] [--viz <url>] [--port <n>]
//
// Tests report each run with:
//   POST http://127.0.0.1:<port>/coverage
//   { "coverage": testCoverageToJSON(coverage), "label": "<test id>" }
//
// --sdk is the @statelyai/sdk dist directory (default: resolved from the cwd).
// --viz is the editor base URL (default: https://editor.stately.ai, which needs
// sign-in or STATELY_API_KEY).

import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve, extname, dirname, sep } from 'node:path';
import { createRequire } from 'node:module';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const machinePath = arg('machine');
if (!machinePath) {
  console.error('usage: coverage-viewer.mjs --machine <file> [--sdk <dir>] [--viz <url>] [--port <n>]');
  process.exit(2);
}
// Loopback only: the page can contain STATELY_API_KEY.
const host = '127.0.0.1';
const port = Number(arg('port', '5173'));
const viz = arg('viz', 'https://editor.stately.ai').replace(/\/+$/, '');
let sdkDir = arg('sdk');
if (!sdkDir) {
  const require = createRequire(join(process.cwd(), 'package.json'));
  try {
    sdkDir = join(dirname(require.resolve('@statelyai/sdk/package.json')), 'dist');
  } catch {
    console.error('coverage-viewer: @statelyai/sdk not found. Run `npm i -D @statelyai/sdk` or pass --sdk <dist dir>.');
    process.exit(2);
  }
}
sdkDir = resolve(sdkDir);

// Union of everything any test run reported.
const covered = { stateNodes: new Set(), transitions: new Set() };
const known = { stateNodes: new Set(), transitions: new Set() };
const runs = [];
const clients = new Set();

// @xstate/test transition id ["transition", source, event, index] -> Stately edge id.
function edgeId(id) {
  try {
    const [kind, source, event, index] = JSON.parse(id);
    return kind === 'transition' ? `${source}-${event}-${index}` : undefined;
  } catch {
    return undefined;
  }
}

function merge(json) {
  const dims = json?.dimensions ?? {};
  for (const id of dims.stateNodes?.coveredIds ?? []) covered.stateNodes.add(id);
  for (const id of [...(dims.stateNodes?.coveredIds ?? []), ...(dims.stateNodes?.uncovered ?? [])]) known.stateNodes.add(id);
  for (const id of dims.transitions?.coveredIds ?? []) {
    const e = edgeId(id);
    if (e) covered.transitions.add(e);
  }
  for (const id of [...(dims.transitions?.coveredIds ?? []), ...(dims.transitions?.uncovered ?? [])]) {
    const e = edgeId(id);
    if (e) known.transitions.add(e);
  }
}

function snapshot() {
  const uncovered = [
    ...[...known.stateNodes].filter((id) => !covered.stateNodes.has(id)),
    ...[...known.transitions].filter((id) => !covered.transitions.has(id))
  ];
  return {
    covered: [...covered.stateNodes, ...covered.transitions],
    uncovered,
    counts: {
      stateNodes: [covered.stateNodes.size, known.stateNodes.size],
      transitions: [covered.transitions.size, known.transitions.size]
    },
    runs: runs.slice(-20)
  };
}

function broadcast() {
  const data = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of clients) res.write(data);
}

const page = `<!doctype html>
<meta charset="utf-8">
<title>Model coverage</title>
<style>
  html, body { margin: 0; height: 100%; font: 13px system-ui, sans-serif; background: #111; color: #ddd; }
  #bar { padding: 6px 10px; display: flex; gap: 16px; align-items: center; }
  #bar b { color: #22c55e; }
  #last { opacity: .7; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; flex: 1; }
  iframe { border: 0; width: 100%; height: calc(100% - 30px); }
</style>
<div id="bar"><span>states <b id="s">0/0</b></span><span>transitions <b id="t">0/0</b></span><span id="last"></span><button id="reset">Reset</button></div>
<iframe id="viz"></iframe>
<script type="module">
  import { createStatelyEmbed } from '/sdk/embed.mjs';
  const machine = await (await fetch('/machine')).text();
  let last, loaded = false;
  const embed = createStatelyEmbed({
    baseUrl: ${JSON.stringify(viz)},
    apiKey: ${JSON.stringify(process.env.STATELY_API_KEY)},
    iframe: document.getElementById('viz'),
    theme: 'dark',
    onLoaded: (graph) => { loaded = true; window.graph = graph; if (last) apply(last); }
  });
  window.embed = embed;
  embed.init({ machine, format: 'xstate', mode: 'view' });
  const apply = async (state) => {
    last = state;
    document.getElementById('s').textContent = state.counts.stateNodes.join('/');
    document.getElementById('t').textContent = state.counts.transitions.join('/');
    const run = state.runs.at(-1);
    document.getElementById('last').textContent = run ? 'last: ' + run.label : '';
    const highlights = [{ kind: 'entities', ids: state.covered, color: '#22c55e', label: 'Covered' }];
    if (state.uncovered.length) highlights.push({ kind: 'entities', ids: state.uncovered, color: '#ef4444', label: 'Not covered' });
    if (!loaded) return;
    const result = await embed.setSession({ highlights, showLegend: true });
    if (result.diagnostics?.length) console.warn('session diagnostics', result.diagnostics);
  };
  new EventSource('/events').onmessage = (e) => apply(JSON.parse(e.data));
  document.getElementById('reset').onclick = () => fetch('/reset', { method: 'POST' });
</script>`;

const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.map': 'application/json' };

// No CORS headers: the page is same-origin and tests post from Node. `/` can
// contain STATELY_API_KEY, so other origins must not read it.
createServer((req, res) => {
  const url = new URL(req.url, `http://${host}`);
  if (url.pathname === '/') return res.end(page);
  if (url.pathname === '/machine') return res.end(readFileSync(machinePath, 'utf8'));
  if (url.pathname.startsWith('/sdk/')) {
    const file = join(sdkDir, url.pathname.slice(5));
    try {
      if (!file.startsWith(sdkDir + sep) || !statSync(file).isFile()) return res.writeHead(404).end();
      const body = readFileSync(file);
      res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
      return res.end(body);
    } catch {
      return res.writeHead(404).end();
    }
  }
  if (url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res);
    return req.on('close', () => clients.delete(res));
  }
  if (url.pathname === '/reset' && req.method === 'POST') {
    for (const s of [...Object.values(covered), ...Object.values(known)]) s.clear();
    runs.length = 0;
    broadcast();
    return res.end();
  }
  if (url.pathname === '/coverage' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const msg = JSON.parse(body);
        merge(msg.coverage);
        runs.push({ label: msg.label ?? `run ${runs.length + 1}` });
        broadcast();
        res.end();
      } catch (error) {
        res.writeHead(400).end(String(error));
      }
    });
    return;
  }
  res.writeHead(404).end();
}).listen(port, host, () => console.log(`coverage viewer: http://${host}:${port}`));
