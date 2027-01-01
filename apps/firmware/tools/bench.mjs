#!/usr/bin/env node
// Measures how hard the Car Thing works to draw one configuration of its
// screen, by playing a fixture in the page with no computer attached.
// Needs:  adb forward tcp:2222 tcp:2222
//
//   node bench.mjs <url> <fixture.json> [startMs] [seconds]
//
// Three passes over the same stretch of the song:
//   1. left alone: processor idle share, from /proc/stat over adb;
//   2. with a frame counter in the page: frames a second, the slowest frame,
//      and how many took longer than 25 ms;
//   3. a browser trace: frames the compositor drew (effects that run there
//      do not show in pass 2's count alone), and where each thread's time went.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [url, fixturePath, startArg, secsArg] = process.argv.slice(2);
if (!url || !fixturePath) { console.error('usage: node bench.mjs <url> <fixture.json> [startMs] [seconds]'); process.exit(2); }
const startMs = Number(startArg || 0);
const secs = Number(secsArg || 10);
const host = process.env.CDP_HOST || '127.0.0.1';
const port = process.env.CDP_PORT || '2222';
const doc = JSON.parse(readFileSync(fixturePath, 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://${host}:${port}/json`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('websocket error')); });
let id = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
  } else if (msg.method) { for (const l of listeners) l(msg); }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const myId = ++id;
  pending.set(myId, { resolve, reject });
  ws.send(JSON.stringify({ id: myId, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page exception: ${r.exceptionDetails.text} ${r.exceptionDetails.exception ? r.exceptionDetails.exception.description : ''}`);
  return r.result.value;
};
const inject = (msg) => evaluate(`__refrain.inject(${JSON.stringify(msg)})`);

function procStat() {
  const line = execFileSync('adb', ['shell', 'head -1 /proc/stat'], { encoding: 'utf8' }).trim().split(/\s+/).slice(1).map(Number);
  return { idle: line[3] + (line[4] || 0), total: line.reduce((a, b) => a + b, 0) };
}

await send('Page.enable');
await send('Page.navigate', { url });
await sleep(2500);
await inject({ type: 'link', connected: true });
await inject({ type: 'track', ...doc.track });
await inject({ type: 'lyrics', id: doc.track.id, status: 'ok', sync: doc.sync, count: doc.lines.length, language: doc.language || undefined });
for (let i = 0; i < doc.lines.length; i++) await inject({ type: 'line', index: i, ...doc.lines[i] });
await inject({ type: 'lyrics_end', id: doc.track.id });
// the computer would repeat the position every couple of seconds; do the same from inside the page
await evaluate(`window.__benchFeed = setInterval(function () { var p = __refrain.state.play; if (p && p.playing) { __refrain.inject({ type: 'state', id: ${JSON.stringify(doc.track.id)}, playing: true, position: __refrain.position(), rate: 1, volume: 50, muted: false }); } }, 2000); 0`);
const seek = () => inject({ type: 'state', id: doc.track.id, playing: true, position: startMs, rate: 1, volume: 50, muted: false });
const where = async () => JSON.parse(await evaluate(`JSON.stringify({ engine: (__refrain.engine && __refrain.engine.name) || 'built-in', pos: Math.round(__refrain.position()), glow: document.querySelectorAll('.rf-glow').length, boxes: document.querySelectorAll('.rf-wg').length })`));

// pass 1: processor
await seek();
await sleep(1500);
const a = procStat();
await sleep(secs * 1000);
const b = procStat();
const idle = 100 * (b.idle - a.idle) / (b.total - a.total);
const w1 = await where();

// pass 2: frames, counted in the page
await seek();
await sleep(1500);
await evaluate(`(function () {
  var f = window.__benchFrames = { n: 0, worst: 0, slow: 0, last: 0, t0: performance.now(), stop: false };
  function step(t) {
    if (f.stop) { return; }
    if (f.last) { var d = t - f.last; if (d > f.worst) { f.worst = d; } if (d > 25) { f.slow++; } }
    f.last = t; f.n++;
    requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
  return 0;
})()`);
await sleep(secs * 1000);
const frames = JSON.parse(await evaluate(`(function () { var f = window.__benchFrames; f.stop = true; return JSON.stringify({ fps: (f.n - 1) * 1000 / (f.last - f.t0), worst: f.worst, slow: f.slow, glow: document.querySelectorAll('.rf-glow').length }); })()`));

// pass 3: trace
await seek();
await sleep(1500);
const events = [];
let done;
const finished = new Promise((r) => { done = r; });
listeners.push((m) => {
  if (m.method === 'Tracing.dataCollected') events.push(...m.params.value);
  else if (m.method === 'Tracing.tracingComplete') done();
});
const traceSecs = Math.min(secs, 6);
await send('Tracing.start', { categories: 'devtools.timeline,cc,gpu,benchmark,toplevel', transferMode: 'ReportEvents' });
await sleep(traceSecs * 1000);
await send('Tracing.end');
await finished;
const threads = new Map();
for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') threads.set(`${e.pid}:${e.tid}`, e.args.name);
const sums = new Map();
const counts = new Map();
for (const e of events) {
  const thread = threads.get(`${e.pid}:${e.tid}`) || String(e.tid);
  if (/DrawFrame|SwapBuffers|DrawAndSwap|BeginMainThreadFrame|RasterTask|ActivateLayerTree/.test(e.name)) {
    const key = `${thread} | ${e.name}`;
    counts.set(key, (counts.get(key) || 0) + (e.ph === 'X' || e.ph === 'B' || e.ph === 'I' || e.ph === 'i' ? 1 : 0));
  }
  if (e.ph !== 'X' || !e.dur) continue;
  const key = `${thread} | ${e.name}`;
  const rec = sums.get(key) || { dur: 0, n: 0, max: 0, over: 0 };
  rec.dur += e.dur; rec.n++;
  if (e.dur > rec.max) rec.max = e.dur;
  if (e.dur > 8000) rec.over++;
  sums.set(key, rec);
}

console.log(`\n${url}`);
console.log(`  ${w1.engine}, ${doc.track.title}, from ${startMs} ms, ${secs} s per pass; word boxes ${w1.boxes}`);
console.log(`  processor idle (left alone): ${idle.toFixed(0)}%`);
console.log(`  page frames: ${frames.fps.toFixed(1)} a second, slowest ${frames.worst.toFixed(0)} ms, ${frames.slow} over 25 ms; glow copies on screen at the end: ${frames.glow}`);
const interesting = [...counts.entries()].filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]).slice(0, 8);
for (const [k, n] of interesting) console.log(`  ${(n / traceSecs).toFixed(1).padStart(6)} /s  ${k}`);
// BENCH_THREAD=CrRendererMain keeps only that thread's rows
const only = process.env.BENCH_THREAD;
const rows = [...sums.entries()].filter(([k]) => !only || k.startsWith(only + ' |')).sort((x, y) => y[1].dur - x[1].dur).slice(0, Number(process.env.BENCH_ROWS || 14));
for (const [k, v] of rows) console.log(`  ${(v.dur / 1000 / traceSecs).toFixed(0).padStart(5)} ms/s ${String(v.n).padStart(6)}x  longest ${(v.max / 1000).toFixed(1).padStart(5)} ms, ${String(v.over).padStart(3)} over 8 ms  ${k}`);
await evaluate('clearInterval(window.__benchFeed); 0');
ws.close();
