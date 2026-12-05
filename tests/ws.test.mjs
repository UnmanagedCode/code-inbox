import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { OP, WS_PAYLOAD_MAX, createWsDecoder, encodeWsFrame, upgradeResponse, wsClient, wsServer } from '../src/transport/ws.js';
import { waitFor } from './tcpHelpers.mjs';

// WsSocket (src/transport/ws.js) over real loopback sockets: the net.Socket surface the session layer, the greeting
// and the hub link rely on, kept over WebSocket framing. A "raw" end speaks the WebSocket wire by hand and decodes
// what arrives with the codec the vectors pin.

// A listening server; `accepted()` resolves the next accepted socket, wrapped with wsServer (at once, so it answers
// the upgrade) unless `raw`.
async function server(t, { raw = false } = {}) {
  const waiting = [];
  const ready = [];
  const all = [];
  const srv = net.createServer((s) => {
    all.push(s);
    const sock = raw ? s : wsServer(s);
    if (!raw) sock.on('error', () => {});
    const w = waiting.shift();
    if (w) w(sock); else ready.push(sock);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); for (const s of all) s.destroy(); });
  const port = srv.address().port;
  return { port, accepted: () => (ready.length ? Promise.resolve(ready.shift()) : new Promise((r) => waiting.push(r))) };
}

function client(t, port, path = '/') {
  const raw = net.connect({ host: '127.0.0.1', port });
  const ws = wsClient({ socket: raw, host: '127.0.0.1', port, path });
  ws.on('error', () => {});
  t.after(() => raw.destroy());
  return ws;
}

// Every `data` payload `ws` emits, concatenated.
function collect(ws) {
  const got = { bytes: Buffer.alloc(0), chunks: 0 };
  ws.on('data', (b) => { got.bytes = Buffer.concat([got.bytes, b]); got.chunks += 1; });
  return got;
}

// A raw socket's incoming WebSocket frames (as the `role` end), after the HTTP head; `head` is that head's text.
function rawFrames(socket, role, { onFrame } = {}) {
  const dec = createWsDecoder({ role });
  const seen = { head: null, frames: [], masks: [], buf: Buffer.alloc(0) };
  socket.on('data', (chunk) => {
    let c = chunk;
    if (seen.head === null) {
      seen.buf = Buffer.concat([seen.buf, c]);
      const at = seen.buf.indexOf('\r\n\r\n');
      if (at < 0) return;
      seen.head = seen.buf.subarray(0, at).toString('latin1');
      c = seen.buf.subarray(at + 4);
    }
    // Record each frame's mask bit from its header as it passes (single-frame chunks are enough here: small frames).
    if (c.length >= 2) seen.masks.push((c[1] & 0x80) !== 0);
    dec.push(Buffer.from(c));
    try {
      for (let f; (f = dec.next()) !== null;) { seen.frames.push(f); onFrame?.(f); }
    } catch (err) { seen.error = err; }
  });
  return seen;
}

// A hand-made client: sends a valid upgrade, reads the 101, then frames (masked with `key`) are written by hand.
async function rawClient(t, port) {
  const s = net.connect({ host: '127.0.0.1', port });
  t.after(() => s.destroy());
  await once(s, 'connect');
  const key = crypto.randomBytes(16).toString('base64');
  s.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  const seen = rawFrames(s, 'client');
  await waitFor(() => seen.head !== null, 'the 101');
  assert.match(seen.head, /^HTTP\/1\.1 101 /);
  const mask = () => crypto.randomBytes(4);
  return { s, seen, send: (op, payload) => s.write(encodeWsFrame(op, Buffer.from(payload), mask())) };
}

// Invariant: writes made before the upgrade completes are queued in order, counted in writableLength, and arrive
// after it; so a party's first frame (an acceptor's or a greeting's hello) needs no wait.
test('writes before the upgrade arrive in order once it completes', async (t) => {
  const srv = await server(t);
  const c = client(t, srv.port);
  c.write(Buffer.from('one,'));
  c.write(Buffer.from('two,'));
  assert.equal(c.writableLength >= 8, true, 'queued bytes count');
  const s = await srv.accepted();
  s.write(Buffer.from('hello from the server'));
  const atServer = collect(s);
  const atClient = collect(c);
  c.write(Buffer.from('three'));
  await waitFor(() => atServer.bytes.toString() === 'one,two,three' && atClient.bytes.toString() === 'hello from the server', 'both directions');
});

// Invariant: with `auth`, the upgrade request carries exactly one `Authorization: Basic` line whose value is the base64
// of the UTF-8 "user:password" (a colon in the password and non-ASCII characters intact); without `auth`, none.
test('wsClient sends one Basic Authorization header only when given credentials', async (t) => {
  const srv = await server(t, { raw: true });
  const heads = [];
  for (const auth of [{ user: 'cc', password: 'p@:\u20ac' }, undefined]) {
    const raw = net.connect({ host: '127.0.0.1', port: srv.port });
    t.after(() => raw.destroy());
    const ws = wsClient({ socket: raw, host: '127.0.0.1', port: srv.port, auth });
    ws.on('error', () => {});
    const s = await srv.accepted();
    const seen = rawFrames(s, 'server');
    await waitFor(() => seen.head !== null, 'the upgrade request');
    heads.push(seen.head.split('\r\n'));
  }
  const lines = heads[0].filter((l) => /^authorization:/i.test(l));
  assert.equal(lines.length, 1);
  assert.equal(Buffer.from(lines[0].replace(/^Authorization: Basic /, ''), 'base64').toString('utf8'), 'cc:p@:\u20ac');
  assert.equal(heads[1].filter((l) => /^authorization:/i.test(l)).length, 0);
});

// Invariant: with `query`, the request target is `<path>?<query>` verbatim (escapes untouched, a bare part kept), alone
// or with Basic credentials (still one Authorization line); without it, the target is the path alone.
test('wsClient puts the query verbatim on the request line', async (t) => {
  const srv = await server(t, { raw: true });
  const heads = [];
  const cases = [
    { path: '/x', query: '__hubauth=t%2F1&y' },
    { path: '/x', query: '__hubauth=t%2F1&y', auth: { user: 'cc', password: 'pw' } },
    { path: '/x' },
  ];
  for (const extra of cases) {
    const raw = net.connect({ host: '127.0.0.1', port: srv.port });
    t.after(() => raw.destroy());
    const ws = wsClient({ socket: raw, host: '127.0.0.1', port: srv.port, ...extra });
    ws.on('error', () => {});
    const s = await srv.accepted();
    const seen = rawFrames(s, 'server');
    await waitFor(() => seen.head !== null, 'the upgrade request');
    heads.push(seen.head.split('\r\n'));
  }
  assert.equal(heads[0][0], 'GET /x?__hubauth=t%2F1&y HTTP/1.1');
  assert.equal(heads[1][0], 'GET /x?__hubauth=t%2F1&y HTTP/1.1');
  assert.equal(heads[1].filter((l) => /^authorization: Basic /i.test(l)).length, 1);
  assert.equal(heads[2][0], 'GET /x HTTP/1.1');
});

// Invariant: a write larger than WS_PAYLOAD_MAX is split into several frames and arrives byte-exact, both ways.
test('a write over WS_PAYLOAD_MAX arrives intact as several frames', async (t) => {
  const srv = await server(t);
  const c = client(t, srv.port);
  const s = await srv.accepted();
  const big = crypto.randomBytes(3 * WS_PAYLOAD_MAX + 17);
  const atServer = collect(s);
  const atClient = collect(c);
  c.write(big);
  s.write(big);
  await waitFor(() => atServer.bytes.length === big.length && atClient.bytes.length === big.length, 'both copies');
  assert.ok(atServer.bytes.equals(big) && atClient.bytes.equals(big));
  assert.ok(atServer.chunks >= 4, `${atServer.chunks} payloads`);
});

// Invariant (Node's write-callback meaning, which the hub's per-stream budgets rely on): each write's callback runs
// exactly once and only after its own bytes are flushed: toward a receiver that stops reading, a write still in the
// buffer has not called back, and when any write calls back only later writes' bytes are still buffered (FIFO). Writes
// a destroy cuts call back with an error.
test('each write callback runs once after the flush, or with an error on destroy', async (t) => {
  const srv = await server(t);
  const c = client(t, srv.port);
  const s = await srv.accepted();
  const got = collect(c);
  await waitFor(() => s.writableLength === 0, 'the upgrade');
  c.pause(); // the receiver stops reading: kernel buffers fill, then the sender's own buffer
  const CHUNK = 1024 * 1024;
  const WIRE = CHUNK + (CHUNK / WS_PAYLOAD_MAX) * 10; // one write's bytes with its frame headers
  const calls = [];
  const heldAt = []; // per write: s.writableLength when its callback ran
  let n = 0;
  while (n < 64 && !(n > 0 && s.writableLength > 0 && calls.length < n)) {
    const i = n;
    s.write(crypto.randomBytes(CHUNK), (err) => { calls.push({ i, err: err ?? null }); heldAt[i] = s.writableLength; });
    n += 1;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(s.writableLength > 0 && calls.length < n, `the receiver's buffers filled (${n} MiB written)`);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(calls.length < n, 'the write still buffered has not called back');
  assert.ok(!calls.some((x) => x.i === n - 1), 'the last write has not called back');
  c.resume();
  await waitFor(() => calls.length === n && got.bytes.length === n * CHUNK, 'every callback and every byte', 10_000);
  assert.deepEqual(calls.map((x) => x.i), [...Array(n).keys()], 'once each, in order');
  assert.ok(calls.every((x) => x.err === null));
  heldAt.forEach((held, i) => assert.ok(held <= (n - 1 - i) * WIRE, `write ${i} called back with ${held} bytes held: only later writes may be`));
  assert.equal(s.writableLength, 0);
  // Before the upgrade: queued writes fail when the socket is destroyed.
  const early = client(t, srv.port);
  const failed = [];
  early.write(Buffer.from('never'), (err) => failed.push(err));
  early.destroy();
  await waitFor(() => failed.length === 1, 'the queued callback');
  assert.ok(failed[0] instanceof Error);
  const late = [];
  assert.equal(early.write(Buffer.from('after'), (err) => late.push(err)), false);
  await waitFor(() => late.length === 1, 'the late callback');
  assert.ok(late[0] instanceof Error);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([calls.length, failed.length, late.length], [n, 1, 1], 'never twice');
});

// Invariant (the greeting's hand-off): pause() inside a `data` event holds every later payload, even ones already
// decoded from the same read, and resume() releases them in order.
test('pause() inside a data event holds the rest and resume() releases it in order', async (t) => {
  const srv = await server(t);
  const raw = await rawClient(t, srv.port);
  const s = await srv.accepted();
  const got = [];
  s.on('data', (b) => { got.push(b.toString()); if (got.length === 1) s.pause(); });
  // Three frames in one TCP write: all decoded from one read.
  raw.s.write(Buffer.concat(['a', 'b', 'c'].map((x) => encodeWsFrame(OP.binary, Buffer.from(x), crypto.randomBytes(4)))));
  await waitFor(() => got.length === 1, 'the first payload');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, ['a'], 'held while paused');
  s.resume();
  assert.deepEqual(got, ['a', 'b', 'c']);
});

// Invariant: a ping is answered with a pong carrying its payload and never surfaces as data; a pong is ignored.
test('a ping is answered with a pong and never surfaces as data', async (t) => {
  const srv = await server(t);
  const raw = await rawClient(t, srv.port);
  const s = await srv.accepted();
  const got = collect(s);
  raw.send(OP.ping, 'are you there');
  raw.send(OP.pong, 'unasked');
  raw.send(OP.binary, 'data');
  await waitFor(() => raw.seen.frames.some((f) => f.op === 'pong'), 'the pong');
  await waitFor(() => got.bytes.toString() === 'data', 'the data');
  assert.equal(got.chunks, 1);
  assert.equal(raw.seen.frames.length, 1, 'only the pong came back');
});

// Invariant: a close frame from the far end is echoed and closes both ends; destroySoon() sends close 1000, then
// FIN once flushed.
test('a close frame closes both ends; destroySoon sends close 1000 then FIN', async (t) => {
  const srv = await server(t);
  const raw = await rawClient(t, srv.port);
  const s = await srv.accepted();
  const closed = once(s, 'close');
  raw.send(OP.close, Buffer.from([0x03, 0xe8]));
  await closed;
  await waitFor(() => raw.seen.frames.some((f) => f.op === 'close'), 'the echoed close');
  assert.deepEqual(raw.seen.frames.at(-1), { op: 'close', code: 1000 });
  assert.equal(s.destroyed, true);

  const raw2 = await rawClient(t, srv.port);
  const s2 = await srv.accepted();
  s2.write(Buffer.from('last words'));
  const ended = once(raw2.s, 'end');
  s2.destroySoon();
  assert.equal(s2.destroyed, true, 'destroyed once closing has begun');
  await ended;
  assert.deepEqual(raw2.seen.frames.map((f) => f.op), ['data', 'close']);
  assert.equal(raw2.seen.frames.at(-1).code, 1000);
});

// Invariant: a text frame breaks the carriage: the server answers close 1003 and fails WS_PROTOCOL.
test('a text frame is WS_PROTOCOL and answered with close 1003', async (t) => {
  const srv = await server(t);
  const raw = await rawClient(t, srv.port);
  const s = await srv.accepted();
  const errors = [];
  s.on('error', (err) => errors.push(err.code));
  const rawClosed = once(raw.s, 'close');
  raw.send(OP.text, 'hello');
  await waitFor(() => raw.seen.frames.some((f) => f.op === 'close'), 'the close');
  assert.deepEqual(raw.seen.frames.at(-1), { op: 'close', code: 1003 });
  assert.deepEqual(errors, ['WS_PROTOCOL']);
  await rawClosed;
});

// Invariant: a server that answers anything but a valid 101 (a tunnel's 502 while the origin is down) fails the
// client WS_UPGRADE with the status line in the message, and its queued writes fail.
test('a non-101 answer is WS_UPGRADE naming the status', async (t) => {
  const srv = await server(t, { raw: true });
  const c = client(t, srv.port);
  const errors = [];
  c.on('error', (err) => errors.push(err));
  const cb = [];
  c.write(Buffer.from('hello'), (err) => cb.push(err));
  const s = await srv.accepted();
  s.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  await waitFor(() => errors.length === 1 && cb.length === 1, 'the failure');
  assert.equal(errors[0].code, 'WS_UPGRADE');
  assert.match(errors[0].message, /502 Bad Gateway/);
  assert.ok(cb[0] instanceof Error);
  assert.equal(c.destroyed, true);
});

// Invariant (RFC 6455 masking): every frame a client sends is masked, data and control alike; no server frame is.
test('every client frame is masked and no server frame is', async (t) => {
  const atClient = { frames: null };
  const all = [];
  const srv = net.createServer((sock) => {
    all.push(sock);
    const seen = rawFrames(sock, 'server');
    atClient.frames = seen;
    sock.once('data', () => {});
    const key = /Sec-WebSocket-Key: (\S+)/i;
    const head = [];
    const onHead = (chunk) => {
      head.push(chunk);
      const m = key.exec(Buffer.concat(head).toString('latin1'));
      if (m && Buffer.concat(head).includes('\r\n\r\n')) { sock.off('data', onHead); sock.write(upgradeResponse(m[1])); sock.write(encodeWsFrame(OP.ping, Buffer.from('p'))); }
    };
    sock.on('data', onHead);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); for (const s of all) s.destroy(); });
  const c = client(t, srv.address().port);
  c.write(Buffer.from('masked data'));
  await waitFor(() => atClient.frames?.frames.some((f) => f.op === 'pong') && atClient.frames.frames.some((f) => f.op === 'data'), 'data and the pong at the server');
  assert.equal(atClient.frames.error, undefined, 'the server-role decoder accepted every client frame (each masked)');
  assert.ok(atClient.frames.masks.every(Boolean));
  // A server frame with the mask bit set would be WS_PROTOCOL at a client: wsServer's frames decode as client frames.
  const srv2 = await server(t);
  const raw = await rawClient(t, srv2.port);
  const s = await srv2.accepted();
  s.write(Buffer.from('unmasked'));
  await waitFor(() => raw.seen.frames.length === 1, 'the frame');
  assert.equal(raw.seen.error, undefined);
  assert.deepEqual(raw.seen.masks, [false]);
});
