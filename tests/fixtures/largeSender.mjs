// The sending install of tests/largeFile.test.mjs, in its own process (a real sender is another install): one
// network-mode engine driven over IPC. Messages: {id, op, args} → {id, ok, value} | {id, ok: false, error}.
//   start {dataDir, listen, connections} → {fp, card, addr}; engine {method, args} → the engine method's result;
//   bigFile {path, size = FILE_MAX_BYTES} → its sha256; memStart / memStop / settled → this process's memory
//   growth (see largeFile.test.mjs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import { FILE_MAX_BYTES } from '../../src/records.js';
import { netNode } from '../netHelpers.mjs';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');
const MIB = 1024 * 1024;
let node = null;
let mem = null;

const ops = {
  async start({ dataDir, listen, connections }) {
    node = await netNode('alice', { dataDir, listen, connections });
    return { fp: node.fp, card: node.card(), addr: listen ? node.addr() : null };
  },
  engine: ({ method, args }) => node.engine[method](...args),
  async bigFile({ path, size = FILE_MAX_BYTES }) {
    const cipher = crypto.createCipheriv('aes-128-ctr', Buffer.alloc(16, 7), Buffer.alloc(16, 1));
    const hash = crypto.createHash('sha256');
    const out = await fs.promises.open(path, 'w');
    const zeros = Buffer.alloc(MIB);
    for (let i = 0; i < size / MIB; i += 1) {
      const chunk = cipher.update(zeros);
      hash.update(chunk);
      await out.write(chunk);
    }
    await out.close();
    return hash.digest('hex');
  },
  memStart() {
    gc();
    const base = process.memoryUsage();
    mem = { base, live: { rss: base.rss, ab: base.arrayBuffers }, raw: { rss: base.rss, ab: base.arrayBuffers } };
    mem.timer = setInterval(() => {
      const r = process.memoryUsage();
      mem.raw.rss = Math.max(mem.raw.rss, r.rss);
      mem.raw.ab = Math.max(mem.raw.ab, r.arrayBuffers);
      gc();
      const m = process.memoryUsage();
      mem.live.rss = Math.max(mem.live.rss, m.rss);
      mem.live.ab = Math.max(mem.live.ab, m.arrayBuffers);
    }, 100);
  },
  memStop() {
    clearInterval(mem.timer);
    const g = (v, b) => +((v - b) / MIB).toFixed(1);
    return {
      rss: g(mem.live.rss, mem.base.rss), arrayBuffers: g(mem.live.ab, mem.base.arrayBuffers), rawRss: g(mem.raw.rss, mem.base.rss), rawArrayBuffers: g(mem.raw.ab, mem.base.arrayBuffers),
      abs: { rss: g(mem.live.rss, 0), arrayBuffers: g(mem.live.ab, 0) }, rawAbs: { rss: g(mem.raw.rss, 0), arrayBuffers: g(mem.raw.ab, 0) },
      base: { rss: g(mem.base.rss, 0), arrayBuffers: g(mem.base.arrayBuffers, 0) },
    };
  },
  // Growth since memStart once garbage is gone: array buffers are swept lazily, so GC twice around a pause.
  async settled() {
    gc();
    await new Promise((r) => setTimeout(r, 1000));
    gc();
    await new Promise((r) => setTimeout(r, 500));
    gc();
    const m = process.memoryUsage();
    const g = (v, b) => +((v - b) / MIB).toFixed(1);
    return { rss: g(m.rss, mem.base.rss), arrayBuffers: g(m.arrayBuffers, mem.base.arrayBuffers), heapUsed: g(m.heapUsed, mem.base.heapUsed) };
  },
  async stop() { await node?.close(); },
};

// `stop` exits once its answer is sent.
process.on('message', async ({ id, op, args }) => {
  const done = op === 'stop' ? () => process.exit(0) : undefined;
  try {
    const value = await ops[op](args);
    process.send({ id, ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) }, done);
  } catch (err) {
    process.send({ id, ok: false, error: { message: err.message, code: err.code } }, done);
  }
});
