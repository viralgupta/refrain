#!/usr/bin/env node
// Tiny Chrome DevTools Protocol client for the Car Thing's on-device Chromium.
// The stock firmware starts Chromium with --remote-debugging-port=2222 bound to
// localhost on the device; reach it with:  adb forward tcp:2222 tcp:2222
//
// usage:
//   node cdp.mjs eval "<js expression>"        evaluate (await-able), print JSON result
//   node cdp.mjs evalfile <file.js>            evaluate a file's contents
//   node cdp.mjs screenshot <out.png>          capture the screen
//   node cdp.mjs burst <dir> [count]           capture many frames quickly (jpeg)
//   node cdp.mjs shots <dir> <ms,ms,...>       capture when playback reaches each position
//   node cdp.mjs profile [seconds]             CPU profile of the page: where script time goes
//   node cdp.mjs trace [seconds]               browser trace: where rendering time goes, by thread
//   node cdp.mjs layers                        compositor layers right now, and why each exists
//   node cdp.mjs until "<js>" [seconds]        wait until the expression is truthy, print it
//   node cdp.mjs feed <fixture.json> [startMs]  give Refrain's page a song to play (page opened with ?offline=1)
//   node cdp.mjs navigate <url>                load a URL in the kiosk tab
//   node cdp.mjs reload                        reload ignoring cache
//   node cdp.mjs console [seconds]             print console + exceptions for a while
//   node cdp.mjs targets                       list debuggable pages
// env: CDP_PORT (default 2222), CDP_HOST (default 127.0.0.1)
import { readFileSync, writeFileSync } from 'node:fs';

const host = process.env.CDP_HOST || '127.0.0.1';
const port = process.env.CDP_PORT || '2222';
const [cmd, ...args] = process.argv.slice(2);

async function targets() {
  const res = await fetch(`http://${host}:${port}/json`);
  return res.json();
}

async function connect() {
  const list = await targets();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('websocket error'));
  });
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const myId = ++id;
      pending.set(myId, { resolve, reject });
      ws.send(JSON.stringify({ id: myId, method, params }));
    });
  return { send, on: (l) => listeners.push(l), close: () => ws.close(), page };
}

async function evaluate(c, expression) {
  const r = await c.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`page exception: ${d.text} ${d.exception ? d.exception.description : ''}`);
  }
  return r.result.value;
}

async function main() {
  if (cmd === 'targets') {
    console.log(JSON.stringify(await targets(), null, 2));
    return;
  }
  const c = await connect();
  try {
    if (cmd === 'eval' || cmd === 'evalfile') {
      const src = cmd === 'eval' ? args.join(' ') : readFileSync(args[0], 'utf8');
      const v = await evaluate(c, src);
      console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    } else if (cmd === 'screenshot') {
      const r = await c.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(args[0], Buffer.from(r.data, 'base64'));
      console.log(`wrote ${args[0]}`);
    } else if (cmd === 'burst') {
      // burst <dir> [count] — screenshots as fast as the device can take them
      // (roughly 8-12 a second), to catch things that only last a few frames.
      const [dir, countArg] = args;
      const count = Number(countArg || 20);
      const t0 = Date.now();
      for (let i = 0; i < count; i++) {
        const r = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 });
        const name = `${dir}/burst_${String(i).padStart(3, '0')}_${String(Date.now() - t0).padStart(5, '0')}ms.jpg`;
        writeFileSync(name, Buffer.from(r.data, 'base64'));
      }
      console.log(`wrote ${count} frames to ${dir} in ${Date.now() - t0} ms`);
    } else if (cmd === 'shots') {
      // shots <dir> <ms,ms,...> - one screenshot as playback passes each position
      // (Refrain's own page only: it reads the page's playback clock)
      const [dir, list] = args;
      const times = list.split(',').map(Number).sort((a, b) => a - b);
      for (const t of times) {
        const deadline = Date.now() + 120000;
        let pos = -1;
        while (Date.now() < deadline) {
          pos = await evaluate(c, 'Math.round(window.__refrain ? __refrain.position() : -1)');
          if (pos >= t && pos < t + 3000) break;
          await new Promise((r) => setTimeout(r, pos >= 0 && t - pos > 400 && pos < t ? 150 : 15));
        }
        const r = await c.send('Page.captureScreenshot', { format: 'png' });
        const name = `${dir}/at_${String(t).padStart(6, '0')}.png`;
        writeFileSync(name, Buffer.from(r.data, 'base64'));
        console.log(`${name} (asked ${t} ms, playback was at ${pos} ms)`);
      }
    } else if (cmd === 'profile') {
      // profile [seconds] - sampling CPU profile, summarised by function (self time)
      const secs = Number(args[0] || 5);
      await c.send('Profiler.enable');
      await c.send('Profiler.setSamplingInterval', { interval: 500 });
      await c.send('Profiler.start');
      await new Promise((r) => setTimeout(r, secs * 1000));
      const { profile } = await c.send('Profiler.stop');
      const byId = new Map(profile.nodes.map((n) => [n.id, n]));
      const self = new Map();
      const deltas = profile.timeDeltas || [];
      let total = 0;
      profile.samples.forEach((id, i) => {
        const n = byId.get(id);
        const f = n.callFrame;
        const key = `${f.functionName || '(anonymous)'} ${String(f.url).split('/').pop()}:${f.lineNumber + 1}`;
        const dt = deltas[i] || 0;
        self.set(key, (self.get(key) || 0) + dt);
        total += dt;
      });
      const rows = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, Number(args[1] || 25));
      console.log(`sampled ${(total / 1000).toFixed(0)} ms over ${secs} s`);
      for (const [k, v] of rows) console.log(`${(100 * v / total).toFixed(1).padStart(5)}%  ${(v / 1000).toFixed(0).padStart(6)} ms  ${k}`);
    } else if (cmd === 'trace') {
      // trace [seconds] [rows] - records a browser trace and sums the time of
      // each kind of work per thread (style, layout, paint, compositing, raster)
      const secs = Number(args[0] || 4);
      const events = [];
      let done;
      const finished = new Promise((r) => { done = r; });
      c.on((m) => {
        if (m.method === 'Tracing.dataCollected') events.push(...m.params.value);
        else if (m.method === 'Tracing.tracingComplete') done();
      });
      await c.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,cc,blink,gpu,benchmark,toplevel', transferMode: 'ReportEvents' });
      await new Promise((r) => setTimeout(r, secs * 1000));
      await c.send('Tracing.end');
      await finished;
      const threads = new Map();
      for (const e of events) if (e.ph === 'M' && e.name === 'thread_name') threads.set(`${e.pid}:${e.tid}`, e.args.name);
      const sums = new Map();
      for (const e of events) {
        if (e.ph !== 'X' || !e.dur) continue;
        const key = `${threads.get(`${e.pid}:${e.tid}`) || e.tid} | ${e.name}`;
        const rec = sums.get(key) || { dur: 0, n: 0 };
        rec.dur += e.dur; rec.n++;
        sums.set(key, rec);
      }
      const rows = [...sums.entries()].sort((a, b) => b[1].dur - a[1].dur).slice(0, Number(args[1] || 40));
      console.log(`${events.length} events over ${secs} s (times are inclusive: a task contains the work listed under it)`);
      for (const [k, v] of rows) console.log(`${(v.dur / 1000 / secs).toFixed(0).padStart(5)} ms/s ${String(v.n).padStart(6)}x  ${k}`);
    } else if (cmd === 'layers') {
      // layers - how many compositor layers the page has, grouped by the reason each exists
      let got;
      const first = new Promise((r) => { got = r; });
      c.on((m) => { if (m.method === 'LayerTree.layerTreeDidChange' && m.params.layers) got(m.params.layers); });
      await c.send('DOM.enable');
      await c.send('LayerTree.enable');
      const layers = await Promise.race([first, new Promise((r) => setTimeout(() => r(null), 5000))]);
      if (!layers) { console.log('no layer tree reported'); return; }
      const groups = new Map();
      let pixels = 0;
      for (const l of layers) {
        let why = '?';
        try { why = (await c.send('LayerTree.compositingReasons', { layerId: l.layerId })).compositingReasons.join(' + ') || '(none)'; } catch (e) { why = '(unavailable)'; }
        const rec = groups.get(why) || { n: 0, px: 0, sample: `${l.width}x${l.height}` };
        rec.n++; rec.px += l.width * l.height;
        if (l.drawsContent) pixels += l.width * l.height;
        groups.set(why, rec);
      }
      console.log(`${layers.length} layers, ${(pixels / 1e6).toFixed(2)} megapixels of drawn content (the screen is 0.38)`);
      for (const [k, v] of [...groups.entries()].sort((a, b) => b[1].n - a[1].n)) console.log(`${String(v.n).padStart(4)}x  ${(v.px / 1e6).toFixed(2).padStart(6)} MP  e.g. ${v.sample.padEnd(9)}  ${k}`);
    } else if (cmd === 'until') {
      // until "<js>" [seconds] - polls once a second; exit code 3 if it never became truthy
      const [expr, secsArg] = args;
      const deadline = Date.now() + Number(secsArg || 600) * 1000;
      let value;
      while (Date.now() < deadline) {
        try { value = await evaluate(c, expr); } catch (e) { value = undefined; }
        if (value) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (value) console.log(typeof value === 'string' ? value : JSON.stringify(value));
      else { console.log('timed out'); process.exitCode = 3; }
    } else if (cmd === 'feed') {
      // feed <fixture.json> [startMs] - plays a fixture in Refrain's own page with no computer attached
      const doc = JSON.parse(readFileSync(args[0], 'utf8'));
      const inject = (msg) => evaluate(c, `__refrain.inject(${JSON.stringify(msg)})`);
      await inject({ type: 'link', connected: true });
      await inject({ type: 'track', ...doc.track });
      await inject({ type: 'lyrics', id: doc.track.id, status: 'ok', sync: doc.sync, count: doc.lines.length, language: doc.language || undefined });
      for (let i = 0; i < doc.lines.length; i++) await inject({ type: 'line', index: i, ...doc.lines[i] });
      await inject({ type: 'lyrics_end', id: doc.track.id });
      await inject({ type: 'state', id: doc.track.id, playing: true, position: Number(args[1] || 0), rate: 1, volume: 50, muted: false });
      console.log(`playing ${doc.track.title}: ${doc.lines.length} lines, sync=${doc.sync}`);
    } else if (cmd === 'navigate') {
      await c.send('Page.enable');
      await c.send('Page.navigate', { url: args[0] });
      await new Promise((r) => setTimeout(r, 1500));
      console.log(await evaluate(c, 'location.href'));
    } else if (cmd === 'reload') {
      await c.send('Page.reload', { ignoreCache: true });
      await new Promise((r) => setTimeout(r, 1500));
      console.log(await evaluate(c, 'location.href'));
    } else if (cmd === 'console') {
      const secs = Number(args[0] || 5);
      c.on((m) => {
        if (m.method === 'Runtime.consoleAPICalled') {
          const text = m.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
          console.log(`[${m.params.type}] ${text}`);
        } else if (m.method === 'Runtime.exceptionThrown') {
          const d = m.params.exceptionDetails;
          console.log(`[exception] ${d.text} ${d.exception ? d.exception.description : ''} @ ${d.url}:${d.lineNumber}`);
        } else if (m.method === 'Log.entryAdded') {
          console.log(`[log:${m.params.entry.level}] ${m.params.entry.text} ${m.params.entry.url || ''}`);
        }
      });
      await c.send('Runtime.enable');
      await c.send('Log.enable');
      await new Promise((r) => setTimeout(r, secs * 1000));
    } else {
      console.error('unknown command; see the header of this file');
      process.exitCode = 2;
    }
  } finally {
    c.close();
  }
}

main().catch((e) => {
  console.error(String(e.message || e));
  process.exit(1);
});
