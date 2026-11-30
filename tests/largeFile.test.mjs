import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import v8 from 'node:v8';
import vm from 'node:vm';
import { FILE_MAX_BYTES } from '../src/records.js';
import { tmpDir } from './helpers.mjs';
import { eachHub } from './hubImpls.mjs';
import { netNode } from './netHelpers.mjs';
import { waitFor } from './tcpHelpers.mjs';

// A real file of FILE_MAX_BYTES, sent and fetched engine to engine on loopback, directly and through each hub, over
// raw TCP and over WebSocket. The sender is another process (tests/fixtures/largeSender.mjs), as another install would
// be; the receiver (and the Node hub, when it is the one) run here. Slow and disk-hungry (about 6 GiB per case,
// removed as it goes), so it runs only with RUN_LARGE_FILE=1 (about a minute per case).
//
// What "a 1 GiB transfer must not blow memory" is held to, in each process (sender and receiver):
// - No retention: once the transfer is over and garbage is collected (array buffers are swept lazily, so GC twice
//   around a pause), array buffers and heap have grown by less than SETTLED_MAX. A transfer that kept its bytes would
//   show about a GiB here.
// - Bounded peaks: rss and array buffers, sampled during the transfer (after a GC each time), grow by less than
//   PEAK_MAX. The peaks are short-lived chunk buffers V8 has not swept yet and allocator high-water: bounded, not zero.
// - Sublinear: the FILE_MAX_BYTES peak is under SCALE times the peak of a SMALL transfer plus SCALE_FLOOR (a loaded
//   machine moves peaks by tens of MiB). The SMALL peak is the largest of every sample of both SMALL transfers, raw
//   (before the GC) and live (after it), so a quiet post-GC sample cannot understate the baseline and tighten the bound. SMALL is large
//   enough that its chunk churn reaches the point where V8 collects external buffers, so its peak sits on the same
//   plateau as the big one; a much smaller transfer ends before that and peaks near zero for that reason alone. Every
//   peak here is measured from one origin, the baseline before the first transfer: rss is a high-water mark, so a
//   later transfer's growth from its own baseline would read near zero. The big file is twice SMALL: anything that
//   grew with it would add hundreds of MiB.
// Also: the receiver's event-loop p99 delay stays under LOOP_P99_MAX, and a text message sent mid-transfer is accepted
// before the transfer ends.

const RUN = process.env.RUN_LARGE_FILE === '1';
const SKIP = RUN ? false : 'set RUN_LARGE_FILE=1 to run the 1 GiB transfer tests';
const MIB = 1024 * 1024;
const SMALL = 512 * MIB;
const SETTLED_MAX = 8;
const PEAK_MAX = 128;
const SCALE = 2;
const SCALE_FLOOR = 32;
const LOOP_P99_MAX = 100;
const SENDER = new URL('./fixtures/largeSender.mjs', import.meta.url);

// The sending install's process: `call(op, args)` → its answer; `engine(method, ...args)` calls its engine. After the
// test it stops its engine (a few seconds at most) and is killed; a call still waiting when it exits is refused.
function sender(t) {
  const child = fork(SENDER, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const waiting = new Map();
  let next = 1;
  child.on('message', ({ id, ok, value, error }) => {
    const w = waiting.get(id);
    waiting.delete(id);
    if (ok) w.resolve(value); else w.reject(Object.assign(new Error(error.message), { code: error.code }));
  });
  child.on('exit', () => { for (const w of waiting.values()) w.reject(new Error('the sender process exited')); waiting.clear(); });
  const call = (op, args = {}) => new Promise((resolve, reject) => { const id = next++; waiting.set(id, { resolve, reject }); child.send({ id, op, args }); });
  t.after(async () => {
    await Promise.race([call('stop').catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    child.kill('SIGKILL');
  });
  return { call, engine: (method, ...args) => call('engine', { method, args }) };
}

const gc = (() => { v8.setFlagsFromString('--expose-gc'); return vm.runInNewContext('gc'); })();
const mib = (v, b) => +((v - b) / MIB).toFixed(1);

// This process's memory from now, measured as the sender's process measures its own: stop() → sampled peaks;
// settled() → growth once garbage is gone.
function memory() {
  gc();
  const base = process.memoryUsage();
  const live = { rss: base.rss, ab: base.arrayBuffers };
  const raw = { rss: base.rss, ab: base.arrayBuffers };
  const timer = setInterval(() => {
    const r = process.memoryUsage();
    raw.rss = Math.max(raw.rss, r.rss);
    raw.ab = Math.max(raw.ab, r.arrayBuffers);
    gc();
    const m = process.memoryUsage();
    live.rss = Math.max(live.rss, m.rss);
    live.ab = Math.max(live.ab, m.arrayBuffers);
  }, 100);
  return {
    stop() {
      clearInterval(timer);
      return {
        rss: mib(live.rss, base.rss), arrayBuffers: mib(live.ab, base.arrayBuffers), rawRss: mib(raw.rss, base.rss), rawArrayBuffers: mib(raw.ab, base.arrayBuffers),
        abs: { rss: mib(live.rss, 0), arrayBuffers: mib(live.ab, 0) }, rawAbs: { rss: mib(raw.rss, 0), arrayBuffers: mib(raw.ab, 0) },
        base: { rss: mib(base.rss, 0), arrayBuffers: mib(base.arrayBuffers, 0) },
      };
    },
    async settled() {
      gc();
      await new Promise((r) => setTimeout(r, 1000));
      gc();
      await new Promise((r) => setTimeout(r, 500));
      gc();
      const m = process.memoryUsage();
      return { rss: mib(m.rss, base.rss), arrayBuffers: mib(m.arrayBuffers, base.arrayBuffers), heapUsed: mib(m.heapUsed, base.heapUsed) };
    },
  };
}

// Two installs with an accepted personal inbox: the sender listens (speaking `proto`) and the receiver connects to it
// (direct), or both connect to the hub at `hubAddr`. → {a (the sender process), b (the receiver engine), inbox, dir,
// settle}.
async function installs(t, hubAddr, proto = 'tcp') {
  const dirs = [tmpDir('code-inbox-large-'), tmpDir('code-inbox-large-'), tmpDir('code-inbox-large-')];
  t.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
  const a = sender(t);
  const A = await a.call('start', hubAddr ? { dataDir: dirs[0], listen: null, connections: [hubAddr] } : { dataDir: dirs[0], listen: { port: 0, proto }, connections: [] });
  const b = await netNode('bob', { dataDir: dirs[1], listen: null, connections: [hubAddr ?? A.addr] });
  t.after(() => b.close());
  await b.engine.importCard(A.card);
  const settle = async () => { for (let i = 0; i < 2; i += 1) { await a.engine('sync'); await b.engine.sync(); } };
  await settle();
  const { id: invite, inbox } = await a.engine('invite', b.fp);
  await settle();
  await b.engine.respondInvite(invite, true);
  await settle();
  return { a, b, inbox, dir: dirs[2], settle };
}

// One file of `size` bytes from a to b, measured in both processes. The source file goes once it is sent. With
// `textMidway`, a text message is sent once 64 MiB have arrived and must be accepted before the transfer ends (the
// small baseline transfers end too soon for that).
async function transferOnce({ a, b, inbox, dir, settle }, size, { textMidway = false } = {}) {
  const file = path.join(dir, `file-${size}.bin`);
  const sha256 = await a.call('bigFile', { path: file, size });
  const mine = memory();
  await a.call('memStart');
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const started = Date.now();

  const sent = await a.engine('sendFileFromPath', inbox, { path: file });
  const sendMs = Date.now() - started;
  fs.rmSync(file);
  assert.equal(sent.file.sha256, sha256);
  await settle();
  await b.engine.fetchFile(inbox, sent.id);
  const row = () => b.engine.messages(inbox).find((m) => m.id === sent.id)?.file;
  let haveAtText = null;
  if (textMidway) {
    await waitFor(() => row()?.have > 64 * MIB, 'the transfer under way', 120_000);
    const mid = await a.engine('sendMessage', inbox, `sent while ${size} bytes stream`);
    await waitFor(() => b.engine.messages(inbox).some((m) => m.id === mid.id), 'the text message', 30_000);
    haveAtText = row().have;
  }
  await waitFor(() => row()?.state === 'held', 'the file held', 600_000);
  const totalMs = Date.now() - started;
  loop.disable();
  const peaks = { sender: await a.call('memStop'), receiver: mine.stop() };
  const settled = { sender: await a.call('settled'), receiver: await mine.settled() };

  const got = await b.engine.fetchFile(inbox, sent.id);
  const check = crypto.createHash('sha256');
  for await (const c of fs.createReadStream(got.path, { highWaterMark: MIB })) check.update(c);
  assert.equal(check.digest('hex'), sha256, 'the received file is the sent file');
  if (textMidway) assert.ok(haveAtText < size, 'the text message was accepted before the transfer ended');
  return {
    MiB: size / MIB,
    sendMs,
    totalMs,
    fetchMiBPerS: Math.round(size / MIB / ((totalMs - sendMs) / 1000)),
    peaks,
    settled,
    loopP99Ms: +(loop.percentile(99) / 1e6).toFixed(1),
    loopMaxMs: +(loop.max / 1e6).toFixed(1),
    textArrivedAtMiB: haveAtText === null ? null : Math.round(haveAtText / MIB),
  };
}

async function transfer(t, hubAddr = null, proto = 'tcp') {
  const pair = await installs(t, hubAddr, proto);
  const small = [await transferOnce(pair, SMALL), await transferOnce(pair, SMALL)];
  const big = await transferOnce(pair, FILE_MAX_BYTES, { textMidway: true });
  for (const n of [...small, big]) t.diagnostic(JSON.stringify(n));
  for (const who of ['sender', 'receiver']) {
    const p = big.peaks[who];
    const s = big.settled[who];
    assert.ok(s.arrayBuffers < SETTLED_MAX && s.heapUsed < SETTLED_MAX, `${who} retained array buffers ${s.arrayBuffers}, heap ${s.heapUsed} MiB`);
    assert.ok(p.rss < PEAK_MAX && p.arrayBuffers < PEAK_MAX, `${who} peaks: rss ${p.rss}, array buffers ${p.arrayBuffers} MiB`);
    for (const k of ['rss', 'arrayBuffers']) {
      const origin = small[0].peaks[who].base[k];
      const smallPeak = Math.max(...small.flatMap((x) => [x.peaks[who].abs[k], x.peaks[who].rawAbs[k]]).map((v) => v - origin));
      const bigPeak = +(p.abs[k] - origin).toFixed(1);
      const bound = SCALE * Math.max(0, smallPeak) + SCALE_FLOOR;
      assert.ok(bigPeak < bound, `${who} ${k}: ${bigPeak} MiB at ${FILE_MAX_BYTES / MIB} MiB vs ${smallPeak.toFixed(1)} at ${SMALL / MIB} MiB, from one origin (bound ${bound.toFixed(1)})`);
    }
  }
  assert.ok(big.loopP99Ms < LOOP_P99_MAX, `event-loop p99 ${big.loopP99Ms} ms`);
}

// Invariant: a file of FILE_MAX_BYTES streams directly between installs in bounded memory, retaining nothing, without
// blocking the event loop or holding up other messages.
// Over WebSocket (a ws listener, a --proto ws hub) the same bounds hold.
for (const proto of ['tcp', 'ws']) {
  const over = proto === 'ws' ? ' (over ws)' : '';
  test(`a 1 GiB file direct: bounded memory, a free event loop, messages meanwhile${over}`, { skip: SKIP, timeout: 900_000 }, async (t) => {
    await transfer(t, null, proto);
  });

  // Invariant: the same through each hub. Unless run, one skipped test stands for both hubs (no hub is started).
  const THROUGH_HUB = `a 1 GiB file through the hub: bounded memory, a free event loop, messages meanwhile${over}`;
  if (RUN) {
    eachHub(THROUGH_HUB, async (t, impl) => {
      const { addr } = await impl.start(t, { proto });
      await transfer(t, addr);
    });
  } else test(THROUGH_HUB, { skip: SKIP }, () => {});
}
