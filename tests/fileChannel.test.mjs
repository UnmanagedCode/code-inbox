import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { loadIdentity } from '../src/identity.js';
import { encodeRecord } from '../src/records.js';
import { WIRE } from '../src/wire.js';
import { HUB_WRITE_BUFFER_MAX } from '../src/hub/hub.js';
import { FILE_CHUNK_BYTES, FILE_DATA_ID_BYTES, FILE_STALL_MS, FILE_WINDOW_BYTES } from '../src/transport/fileChannel.js';
import { HUB_CHUNK_BYTES, HUB_DATA_ID_BYTES, TCP_FRAME_MAX, binaryHeader, encodeFileData } from '../src/transport/frames.js';
import { proofSigner } from '../src/transport/handshake.js';
import { HUB_STREAM_BUFFER_MAX } from '../src/transport/hubLink.js';
import { createNetworkEndpoint } from '../src/transport/network.js';
import { TCP_REQUEST_MS, TCP_WRITE_BUFFER_MAX } from '../src/transport/tcpSession.js';
import { WS_PAYLOAD_MAX } from '../src/transport/ws.js';
import { fakeClock, silentLog, tmpDir } from './helpers.mjs';
import { relay } from './netHelpers.mjs';
import { helloFrame, memCursors, rawConnect, rawPeer, stubSink, stubView, waitFor } from './tcpHelpers.mjs';

// The network file channel (src/transport/fileChannel.js) between endpoints on loopback: no engine. The sender
// offers a local file; the fetcher pulls it through transport.fetchFile.

const ROUTE = { kind: 'inbox', id: '1'.repeat(32) };
const MSG = '2'.repeat(32);
const SMALL = { fileChunkBytes: 16 * 1024, fileWindowBytes: 256 * 1024, redialMinMs: 20, redialMaxMs: 40 };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function endpoint(t, { view = stubView(), listen = { port: 0 }, connections = [], limits = SMALL, schedule, now, connect } = {}) {
  const identity = await loadIdentity(tmpDir());
  const e = createNetworkEndpoint({ listen, connections, limits, syncMs: 3_600_000, log: silentLog, ...(schedule ? { schedule } : {}), ...(now ? { now } : {}), ...(connect ? { connect } : {}) });
  const transport = e.attach({ identity: proofSigner(identity), view, cursors: memCursors() });
  const sink = stubSink();
  await transport.start(sink);
  t.after(() => e.close());
  return { identity, fp: identity.fp, e, transport, sink, port: e.stats().listening?.port };
}

// A sender that listens and offers one file of `size` random bytes, and a fetcher connected to it (through `via`, a
// relay, when given). `mayRead` is the sender's answer for the fetcher. `proto` 'ws': the sender's listener speaks
// WebSocket and the fetcher dials its ws:// address. `limits` and `connect` reach both endpoints.
async function pair(t, { size = 2 * 1024 * 1024, mayRead = () => true, via, proto = 'tcp', limits = SMALL, connect } = {}) {
  const bytes = crypto.randomBytes(size);
  const file = path.join(tmpDir(), 'blob');
  fs.writeFileSync(file, bytes);
  const sender = await endpoint(t, { view: { ...stubView(), mayRead }, listen: { port: 0, proto }, limits });
  const target = via ? await via(sender.port) : proto === 'ws' ? `ws://127.0.0.1:${sender.port}/` : `127.0.0.1:${sender.port}`;
  const fetcher = await endpoint(t, { listen: null, connections: [target], view: stubView({ contacts: [sender.fp] }), limits, connect });
  await fetcher.transport.sync();
  await waitFor(() => fetcher.e.stats().sessions.length === 1, 'a session');
  const offer = { route: ROUTE, msg: MSG, sha256: sha(bytes), size, path: file };
  sender.transport.setOffers([offer]);
  const req = (offset = 0) => ({ route: ROUTE, from: sender.fp, msg: MSG, sha256: offer.sha256, size, offset });
  return { bytes, sender, fetcher, offer, req, target };
}

async function collect(iterable) {
  const parts = [];
  for await (const c of iterable) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

// Invariant (the budget that lets every hub stay unchanged): a whole window of fdata frames plus the largest JSON
// frame fits a session's write buffer, and the same bytes as hub data frames fit both hubs' per-stream cap and a
// client stream's hold cap; one whole fdata frame is exactly one hub data payload. Over WebSocket the same bytes plus
// their framing (at most 14 bytes per WS_PAYLOAD_MAX) still fit every one of them.
test('the file window and a full frame fit every per-stream buffer', () => {
  assert.equal(4 + FILE_DATA_ID_BYTES + FILE_CHUNK_BYTES, HUB_CHUNK_BYTES, 'one fdata frame is one hub data payload');
  assert.equal(HUB_WRITE_BUFFER_MAX, WIRE.hub.HUB_WRITE_BUFFER_MAX);
  const W = FILE_WINDOW_BYTES;
  const Wf = W + Math.ceil(W / FILE_CHUNK_BYTES) * (4 + FILE_DATA_ID_BYTES);
  const E = Wf + TCP_FRAME_MAX;
  const H = E + Math.ceil(E / HUB_CHUNK_BYTES) * (4 + HUB_DATA_ID_BYTES);
  assert.ok(E <= TCP_WRITE_BUFFER_MAX, `a session holds ${E} of ${TCP_WRITE_BUFFER_MAX}`);
  assert.ok(H <= HUB_WRITE_BUFFER_MAX, `a hub stream holds ${H} of ${HUB_WRITE_BUFFER_MAX}`);
  assert.ok(H <= HUB_STREAM_BUFFER_MAX, `a client stream holds ${H} of ${HUB_STREAM_BUFFER_MAX}`);
  const ws = (n) => n + Math.ceil(n / WS_PAYLOAD_MAX) * 14;
  assert.ok(ws(E) <= TCP_WRITE_BUFFER_MAX, `a session over ws holds ${ws(E)} of ${TCP_WRITE_BUFFER_MAX}`);
  assert.ok(ws(H) <= HUB_WRITE_BUFFER_MAX, `a hub stream over ws holds ${ws(H)} of ${HUB_WRITE_BUFFER_MAX}`);
  assert.ok(ws(H) <= HUB_STREAM_BUFFER_MAX, `a client stream over ws holds ${ws(H)} of ${HUB_STREAM_BUFFER_MAX}`);
  assert.equal(FILE_STALL_MS, TCP_REQUEST_MS);
});

// Invariant (credit bound, no starvation): a fetcher that stops pulling stalls the sender at exactly its window,
// and records still cross the same session meanwhile; once it pulls again the file arrives byte-exact. The same over
// a WebSocket session (direct, a ws listener).
for (const proto of ['tcp', 'ws']) test(`a stalled consumer holds the sender at its window; records still flow; the file completes${proto === 'ws' ? ' (over ws)' : ''}`, async (t) => {
  const { bytes, sender, fetcher, req } = await pair(t, { proto });
  const it = fetcher.transport.fetchFile(req())[Symbol.asyncIterator]();
  const first = await it.next();
  await waitFor(() => sender.e.stats().files.inFlightMax === SMALL.fileWindowBytes, 'the sender to reach its window');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sender.e.stats().files.inFlightMax, SMALL.fileWindowBytes, 'never past the window');
  fetcher.transport.setInterest([{ kind: 'directory' }]);
  const rec = encodeRecord(sender.identity, { type: 'announce', signer: sender.fp, ts: Date.now(), name: 'sender' }).bytes;
  await sender.transport.send(rec, { route: { kind: 'directory' }, to: [fetcher.fp] });
  await waitFor(() => fetcher.sink.records.some((r) => Buffer.from(r.bytes).equals(rec)), 'the record past the stalled transfer');
  const parts = [Buffer.from(first.value)];
  for (let r = await it.next(); !r.done; r = await it.next()) parts.push(Buffer.from(r.value));
  assert.ok(Buffer.concat(parts).equals(bytes));
  assert.ok(sender.e.stats().files.inFlightMax <= SMALL.fileWindowBytes);
  assert.deepEqual([sender.e.stats().files.serving, fetcher.e.stats().files.fetching], [0, 0]);
});

// Invariant (wire overhead over WebSocket): with the shipped chunk size one fdata frame is one WebSocket frame, so a
// file fetched over a direct ws session costs at most 0.1% more bytes on the fetcher's TCP socket than the file
// itself (fdata and WebSocket headers, facks' answers, pings).
test('a file over a ws session costs at most 0.1% on the wire', async (t) => {
  const sockets = [];
  const connect = (o) => { const s = net.connect(o); sockets.push(s); return s; };
  const size = 8 * 1024 * 1024;
  const { bytes, fetcher, req } = await pair(t, { size, proto: 'ws', limits: { redialMinMs: 20, redialMaxMs: 40 }, connect });
  assert.equal(sockets.length, 1);
  const before = sockets[0].bytesRead;
  const got = await collect(fetcher.transport.fetchFile(req()));
  assert.ok(got.equals(bytes));
  const wire = sockets[0].bytesRead - before;
  t.diagnostic(`ws wire overhead: ${wire} bytes for ${size} (ratio ${(wire / size).toFixed(5)})`);
  assert.ok(wire <= size * 1.001, `${wire} bytes on the wire for ${size} (${((wire / size - 1) * 100).toFixed(3)}% overhead)`);
});

// Invariant (resume): a session that drops mid-transfer makes the fetch wait (FILE_WAITING); on the next session a
// fetch from the bytes already kept completes the file.
test('a dropped session makes the fetch wait; it resumes by offset on the next session', async (t) => {
  let r1;
  let senderPort;
  const { bytes, fetcher, req } = await pair(t, { via: async (port) => { senderPort = port; r1 = await relay(t, port); return r1.addr; } });
  const it = fetcher.transport.fetchFile(req())[Symbol.asyncIterator]();
  const kept = [];
  let have = 0;
  while (have < bytes.length / 2) { const r = await it.next(); kept.push(Buffer.from(r.value)); have += r.value.length; }
  await r1.close();
  await assert.rejects(async () => { for (let r = await it.next(); !r.done; r = await it.next()) kept.push(Buffer.from(r.value)); }, { code: 'FILE_WAITING' });
  have = Buffer.concat(kept).length;
  await relay(t, senderPort, { port: r1.port });
  await waitFor(async () => { await fetcher.transport.sync(); return fetcher.e.stats().sessions.length === 1; }, 'a new session', 5000);
  const rest = await collect(fetcher.transport.fetchFile(req(have)));
  assert.ok(Buffer.concat([...kept, rest]).equals(bytes));
});

// Invariant: leaving the loop cancels the transfer: the sender stops serving it.
test('return() sends fcancel and frees the sender', async (t) => {
  const { sender, fetcher, req } = await pair(t);
  const it = fetcher.transport.fetchFile(req())[Symbol.asyncIterator]();
  await it.next();
  assert.equal(sender.e.stats().files.serving, 1);
  await it.return();
  await waitFor(() => sender.e.stats().files.serving === 0, 'the sender to stop');
  assert.equal(fetcher.e.stats().files.fetching, 0);
});

// Invariant: a fetch whose sender stops sending while credit is outstanding gives up after fileStallMs
// (FILE_WAITING) and tells the sender fcancel.
test('a fetch with no fdata for fileStallMs waits and cancels', async (t) => {
  const clock = fakeClock();
  const fetcher = await endpoint(t, { limits: { ...SMALL, fileStallMs: 1000 }, schedule: clock.schedule, now: clock.now });
  const silent = await loadIdentity(tmpDir());
  const peer = await rawPeer(fetcher.port, silent, fetcher.fp);
  t.after(() => peer.destroy());
  await waitFor(() => fetcher.e.stats().sessions.length === 1, 'the raw peer\'s session');
  const pending = collect(fetcher.transport.fetchFile({ route: ROUTE, from: silent.fp, msg: MSG, sha256: 'a'.repeat(64), size: 10, offset: 0 }));
  const fget = await peer.nextOf('fget');
  assert.deepEqual([fget.from, fget.to, fget.offset, fget.credit], [fetcher.fp, silent.fp, 0, 10]);
  clock.advance(1000);
  await assert.rejects(pending, { code: 'FILE_WAITING' });
  assert.deepEqual(await peer.nextOf('fcancel'), { t: 'fcancel', id: fget.id, from: fetcher.fp, to: silent.fp });
});

// Invariant: a sender serves only a reader of the route, and only what it offers now: a non-reader, and an offer
// withdrawn mid-transfer, get FILE_ABSENT and never the rest of the bytes. Withdrawing writes nothing inside setOffers.
test('a non-reader and a withdrawn offer get FILE_ABSENT', async (t) => {
  const denied = await pair(t, { mayRead: () => false });
  await assert.rejects(collect(denied.fetcher.transport.fetchFile(denied.req())), { code: 'FILE_ABSENT' });
  const { sender, fetcher, req } = await pair(t);
  const it = fetcher.transport.fetchFile(req())[Symbol.asyncIterator]();
  await it.next();
  sender.transport.setOffers([]);
  // setOffers only stores (it may run under the engine lock): the transfer it withdrew ends after it returns.
  assert.equal(sender.e.stats().files.serving, 1, 'nothing ended inside setOffers');
  await assert.rejects(async () => { for (let r = await it.next(); !r.done; r = await it.next()); }, { code: 'FILE_ABSENT' });
  assert.equal(sender.e.stats().files.serving, 0);
  await assert.rejects(collect(fetcher.transport.fetchFile(req())), { code: 'FILE_ABSENT' });
});

// Invariant: binary frames exist only on a ready session: one during the handshake closes it LIMIT; after ready an
// fdata for no transfer this endpoint opened (it raced a cancel) is dropped and counted, never fatal.
test('fdata before ready is LIMIT; an unknown fdata id after ready is dropped', async (t) => {
  const e = await endpoint(t);
  const early = await rawConnect(e.port);
  t.after(() => early.destroy());
  await early.nextOf('hello');
  early.send(helloFrame());
  early.write(encodeFileData(1, Buffer.from('too early')));
  await early.whenClosed;
  assert.deepEqual(early.frames.at(-1), { t: 'bye', reason: 'LIMIT' });
  const other = await loadIdentity(tmpDir());
  const peer = await rawPeer(e.port, other, e.fp);
  t.after(() => peer.destroy());
  await waitFor(() => e.e.stats().sessions.length === 1, 'the session');
  peer.write(encodeFileData(7, Buffer.from('nobody asked')));
  await waitFor(() => e.e.stats().files.dropped === 1, 'the stray fdata to be dropped');
  assert.equal(e.e.stats().sessions.length, 1, 'the session stays');
  peer.write(binaryHeader(4 + SMALL.fileChunkBytes + 1));
  await peer.whenClosed;
  assert.deepEqual(peer.frames.at(-1), { t: 'bye', reason: 'LIMIT' }, 'an fdata over the chunk is LIMIT from its header');
});
