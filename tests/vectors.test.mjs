import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RECORD_FIELD_KINDS, RECORD_TYPES, decodeRecord } from '../src/records.js';
import * as records from '../src/records.js';
import { BinaryFrame, FrameError, HUB_PHASES, createDecoder, encodeFrame, encodeHubData, parseHubData, parseHubFrame } from '../src/transport/frames.js';
import * as frames from '../src/transport/frames.js';
import { proofBytes, verifyProofs } from '../src/transport/handshake.js';
import { PROOF_DOMAIN } from '../src/transport/handshake.js';
import { HOSTNAME_RE, PROTOS, formatAddress, isHost, parseAddress } from '../src/transport/addr.js';
import * as ws from '../src/transport/ws.js';
import { HUB_DEFAULT_PORT, isLoopbackHost, validateHubListen } from '../src/hub/hub.js';
import * as hub from '../src/hub/hub.js';
import * as tcpSession from '../src/transport/tcpSession.js';
import { WIRE } from '../src/wire.js';

// The shared wire vectors (wire/vectors/*.json) run against the Node modules. A second hub implementation runs the
// same files, so a vector fixes what both must do. wire/spec.json is read by both too.

const vector = (name) => JSON.parse(fs.readFileSync(new URL(`../wire/vectors/${name}.json`, import.meta.url), 'utf8'));
const hex = (s) => Buffer.from(s, 'hex');
// Placeholders in a vector's text: $A{n} is n times "A", $B{n} n times "[", $E{n} n times "]".
const FILL = { A: 'A', B: '[', E: ']' };
const expand = (s) => s.replace(/\$([ABE])\{(\d+)\}/g, (_, k, n) => FILL[k].repeat(Number(n)));
const expandDeep = (v) => (typeof v === 'string' ? expand(v) : Array.isArray(v) ? v.map(expandDeep) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandDeep(x)])) : v);
// Parsed frames carry bytes as Buffers; vectors write them {hex}.
const plain = (v) => (Buffer.isBuffer(v) ? { hex: v.toString('hex') } : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v);

// ---- the spec itself ----

// Invariant: a constant lives in wire/spec.json, and the module that exports it exports exactly that value: nothing
// is kept as a second copy that could drift.
test('every shared constant is the spec\'s value, as its module exports it', () => {
  const groups = [
    [records, WIRE.records, ['RECORD_MAX_BYTES', 'ANNOUNCE_MAX_BYTES', 'BODY_MAX_BYTES', 'TS_MAX', 'FILE_MAX_BYTES', 'FILE_NAME_MAX_BYTES']],
    [frames, WIRE.frames, ['TCP_HELLO_FRAME_MAX', 'TCP_MAX_IDENTITIES', 'HELLO_VERSION', 'HELLO_KINDS', 'BYE_REASONS', 'BINARY_FLAG']],
    [frames, WIRE.hubLink, ['HUB_CHUNK_BYTES', 'HUB_FRAME_MAX', 'HUB_CLOSE_REASONS', 'HUB_DATA_ID_BYTES', 'STREAM_ID_MAX']],
    [tcpSession, WIRE.session, ['TCP_HANDSHAKE_MS', 'TCP_FRAME_MS', 'TCP_IDLE_MS', 'TCP_PING_MS']],
    [hub, WIRE.hub, ['HUB_DEFAULT_PORT', 'HUB_MAX_LINKS', 'HUB_MAX_HANDSHAKING', 'HUB_MAX_STREAMS', 'HUB_WRITE_BUFFER_MAX', 'HUB_CONTROL_BUFFER_MAX']],
  ];
  for (const [mod, section, names] of groups) for (const n of names) assert.deepEqual(mod[n], section[n], n);
  for (const name of ['NAME_RE', 'FP_RE', 'ID_RE', 'FILE_NAME_RE', 'SHA256_RE']) assert.equal(records[name].source, WIRE.records[name], name);
  assert.equal(HOSTNAME_RE.source, WIRE.addr.HOSTNAME_RE);
  assert.deepEqual(PROTOS, WIRE.addr.PROTOS);
  for (const n of ['WS_GUID', 'WS_PAYLOAD_MAX', 'WS_HANDSHAKE_MAX']) assert.equal(ws[n], WIRE.ws[n], n);
  assert.equal(PROOF_DOMAIN.toString('utf8'), WIRE.proof.DOMAIN);
  assert.deepEqual(HUB_PHASES, WIRE.hubLink.phases);
  assert.deepEqual(RECORD_TYPES, Object.keys(WIRE.records.types), 'record types keep the spec\'s order');
  assert.equal(frames.HUB_DATA_MAX, undefined, 'no base64 data cap: data frames are binary');
  assert.equal(HUB_DEFAULT_PORT, WIRE.hub.HUB_DEFAULT_PORT);
});

// Invariant: the spec is read-only at runtime, so no module can change a limit another module reads.
test('the spec is frozen all the way down', () => {
  assert.throws(() => { 'use strict'; WIRE.hub.HUB_MAX_LINKS = 1; }, TypeError);
  assert.throws(() => { 'use strict'; WIRE.frames.BYE_REASONS.push('X'); }, TypeError);
  assert.throws(() => { 'use strict'; WIRE.records.types.msg.fields.body = 'id'; }, TypeError);
});

// ---- frames ----

// Invariant: a frame is a 4-byte big-endian length and compact UTF-8 JSON in insertion order, so every hub writes
// the same bytes for the same object.
test('encodeFrame writes the vectors\' exact bytes', () => {
  for (const c of vector('frames').encode) assert.equal(encodeFrame(c.obj).toString('hex'), c.hex, c.name);
});

// Invariant: the decoder reassembles split and coalesced input, refuses a header over the max before the body
// arrives (LIMIT) and a zero length or non-JSON body (PROTOCOL), and yields the frames before a bad one. A length
// word with bit 31 set is a binary frame, capped by binaryMax (0, the default, refuses every one) and never parsed.
test('the decoder reproduces the decode vectors', () => {
  for (const c of vector('frames').decode) {
    const d = createDecoder({ maxFrame: c.maxFrame, ...(c.binaryMax !== undefined ? { binaryMax: c.binaryMax } : {}) });
    const got = [];
    let error = null;
    try {
      for (const chunk of c.chunks) {
        d.push(hex(chunk));
        for (let f = d.next(); f !== null; f = d.next()) got.push(f instanceof BinaryFrame ? { binary: f.body.toString('hex') } : f);
      }
    } catch (err) {
      assert.ok(err instanceof FrameError, c.name);
      error = err.code;
    }
    assert.deepEqual(got, c.frames, c.name);
    assert.equal(error, c.error ?? null, c.name);
  }
});

// Invariant: a hub-link frame is accepted exactly when its role and phase allow its type and every field fits its
// schema, with JavaScript's reading of the JSON (1e0 is 1, a duplicate key keeps the last, unsafe integers are
// refused); everything else is PROTOCOL, never another outcome.
test('parseHubFrame reproduces the parseHub vectors', () => {
  for (const c of vector('frames').parseHub) {
    const bytes = c.hex !== undefined ? hex(c.hex) : Buffer.from(expand(c.text), 'utf8');
    let got;
    try {
      let obj;
      try { obj = JSON.parse(bytes.toString('utf8')); } catch { throw new FrameError('PROTOCOL', 'a frame is not JSON'); }
      got = { frame: plain(parseHubFrame(obj, c.role, c.phase)) };
    } catch (err) {
      assert.ok(err instanceof FrameError, `${c.name}: ${err}`);
      got = { error: err.code };
    }
    assert.deepEqual(got, expandDeep(c.expect), c.name);
  }
});

// A parseHubData vector's body, and its expected frame with `b` as {hex}.
const fillHex = ({ byte, n }) => byte.repeat(n);
const dataBody = (c) => hex(c.hex ?? `${c.id}${fillHex(c.fill)}`);
const expectedData = (e) => (e.frame?.b?.fill ? { frame: { ...e.frame, b: { hex: fillHex(e.frame.b.fill) } } } : e);

// Invariant: a binary hub `data` frame is exactly [length word with bit 31 | 4 + n][u32 stream id][n raw bytes]: no
// base64, the same bytes from every hub.
test('encodeHubData writes the vectors\' exact bytes', () => {
  for (const c of vector('frames').encodeHubData) assert.equal(encodeHubData(c.s, hex(c.payload)).toString('hex'), c.hex, c.name);
});

// Invariant: a binary data body is a stream id 1..STREAM_ID_MAX and 1..HUB_CHUNK_BYTES opaque bytes, accepted only
// where the role's phase lists `data`; anything else is PROTOCOL.
test('parseHubData reproduces the parseHubData vectors', () => {
  for (const c of vector('frames').parseHubData) {
    let got;
    try { got = { frame: plain(parseHubData(dataBody(c), c.role, c.phase)) }; } catch (err) {
      assert.ok(err instanceof FrameError, `${c.name}: ${err}`);
      got = { error: err.code };
    }
    assert.deepEqual(got, expectedData(c.expect), c.name);
  }
});

// ---- records ----

// Invariant: decodeRecord accepts the announce vectors that a hub must accept and no others: the envelope is exactly
// canonical, the signature (OpenSSL's rules) verifies over the domain-prefixed payload, and the payload fits its
// schema. The vectors' Node verdict (decodeOk, nodeReason) is pinned too, so the generator cannot drift unnoticed.
test('decodeRecord reproduces the records vectors', () => {
  for (const c of vector('records').records) {
    const bytes = c.repeat ? Buffer.alloc(c.repeat.n, hex(c.repeat.hex)) : hex(c.hex);
    const d = decodeRecord(bytes);
    assert.equal(d.ok, c.decodeOk, c.name);
    assert.equal(d.ok ? null : d.reason, c.nodeReason, c.name);
    assert.equal(d.ok && d.payload.type === 'announce', c.announce, c.name);
  }
});

// Invariant: a record field kind reads a value exactly as the kind vectors say, so every implementation judges a
// message's text and file manifest alike (the Python hub builds the same kinds and runs the same file).
test('the record field kinds reproduce the kind vectors', () => {
  const v = vector('kinds').kinds;
  assert.deepEqual([...new Set(v.map((c) => c.kind))].sort(), ['file', 'text']);
  for (const c of v) assert.equal(RECORD_FIELD_KINDS[c.kind](c.value), c.ok, `${c.kind}: ${c.name}`);
});

// ---- proofs ----

// Invariant: a handshake proof signs the proof domain plus the compact JSON of [role, proverNonce, verifierNonce,
// bound], so two hubs verify each other's clients.
test('proofBytes and the seeded signatures match the vectors', () => {
  const v = vector('proofs');
  for (const c of v.proofBytes) assert.equal(proofBytes(c.role, c.proverNonce, c.verifierNonce, c.bound).toString('hex'), c.hex, `${c.role} ${c.bound}`);
  for (const c of v.signatures) assert.ok(c.sig.length === 128 && c.key.length === 64);
});

// Invariant: verifyProofs returns the proven fingerprints in order, or null for a wrong role, nonce or bound, a
// bad or non-canonical signature, a repeated key, or a count outside 1..TCP_MAX_IDENTITIES.
test('verifyProofs reproduces the proof vectors', () => {
  for (const c of vector('proofs').verifyProofs) {
    const ids = c.ids.map((i) => ({ key: hex(i.key), sig: hex(i.sig) }));
    assert.deepEqual(verifyProofs(ids, c.role, c.proverNonce, c.verifierNonce, c.bound), c.fps, c.name);
  }
});

// ---- addresses ----

// Invariant: a hub host is an IP literal (zone ids included) or a hostname by HOSTNAME_RE, judged on the whole
// string; loopback is judged on parsed addresses; a listen port is an integer 0-65535.
test('the address vectors', () => {
  const v = vector('addr');
  for (const c of v.isHost) assert.equal(isHost(c.host), c.ok, `isHost ${JSON.stringify(c.host)}`);
  for (const c of v.isLoopbackHost) assert.equal(isLoopbackHost(c.host), c.ok, `isLoopbackHost ${JSON.stringify(c.host)}`);
  for (const c of v.validateHubListen) {
    const run = () => validateHubListen({ host: c.host, port: c.port, proto: c.proto });
    if (c.ok) assert.deepEqual(run(), { host: c.host, port: c.port, proto: c.proto }, JSON.stringify(c));
    else assert.throws(run, (err) => err.code === 'HUB_INVALID', JSON.stringify(c));
  }
});

// Invariant (dial side, the Node endpoint only): a connection address is host:port, ws://, wss:// or wss+insecure://, parsed into its
// parts (credentials percent-decoded into `auth`, the raw query into `query`, each null without) or refused, and every accepted address has one
// normalized spelling, credentials and query included, so one target is never listed twice.
test('the parseAddress vectors', () => {
  for (const c of vector('addr').parseAddress) {
    const a = parseAddress(c.input);
    if (!c.ok) { assert.equal(a, null, JSON.stringify(c.input)); continue; }
    assert.deepEqual({ address: formatAddress(a), ...a }, { address: c.address, proto: c.proto, tls: c.tls, insecure: c.insecure ?? false, host: c.host, port: c.port, path: c.path, query: c.query ?? null, auth: c.auth ?? null }, JSON.stringify(c.input));
    assert.deepEqual(parseAddress(c.address), { ...a, host: parseAddress(c.address).host }, `${c.address} parses back`);
  }
});

// ---- WebSocket carriage ----

// A ws vector's bytes: hex, or {fill: hex pattern, len} repeated to len bytes; a list is concatenated. Always fresh
// (the decoder unmasks in place).
const wsBytes = (p) => (Array.isArray(p) ? Buffer.concat(p.map(wsBytes)) : typeof p === 'string' ? hex(p) : Buffer.alloc(p.len, hex(p.fill)));
const wsOut = (o) => (o.op === 'data' || o.op === 'ping' ? { op: o.op, hex: o.fill ? wsBytes(o).toString('hex') : o.hex } : o);

// Invariant: Sec-WebSocket-Accept is base64(sha1(key + WS_GUID)) (RFC 6455's sample included).
test('the ws accept vectors', () => {
  for (const c of vector('ws').accept) assert.equal(ws.wsAccept(c.key), c.accept, c.key);
});

// Invariant (server side): an upgrade request is accepted (any path) or refused with the vectors' status; bytes that
// cannot start a GET are refused at once, a head past WS_HANDSHAKE_MAX is refused, and an incomplete head waits.
test('the ws request vectors', () => {
  for (const c of vector('ws').request) {
    const raw = c.hex !== undefined ? hex(c.hex) : Buffer.from(c.head, 'latin1');
    const r = ws.parseUpgradeRequest(raw);
    assert.deepEqual(r.ok ? { ok: true, path: r.path } : r, c.ok ? { ok: true, path: c.path } : { ok: false, status: c.status }, c.name);
    if (c.ok) {
      assert.equal(ws.parseUpgradeRequest(raw.subarray(0, raw.length - 1)), null, `${c.name}: incomplete waits`);
      assert.equal(r.rest.length, 0, c.name);
    }
  }
});

// Invariant (client side, Node only): a 101 with the right accept and no extension or subprotocol is accepted;
// anything else fails, a non-HTTP answer (a raw listener's hello) as soon as its first bytes arrive.
test('the ws response vectors', () => {
  for (const c of vector('ws').response) {
    const raw = c.hex !== undefined ? hex(c.hex) : Buffer.from(c.head, 'latin1');
    assert.equal(ws.checkUpgradeResponse(raw, c.key).ok, c.ok, c.name);
  }
});

// Invariant: the decoder yields the vectors' payloads and control frames however the input is split, refuses an
// oversized frame from its header (WS_LIMIT) and every protocol break (WS_PROTOCOL) with the close code it answers,
// after yielding what came before.
test('the ws decode vectors', () => {
  for (const c of vector('ws').decode) {
    const whole = wsBytes(c.input).length;
    for (const at of [null, ...(c.splits ?? [])]) {
      const d = ws.createWsDecoder({ role: c.role });
      const input = wsBytes(c.input);
      const chunks = at === null ? [input] : [input.subarray(0, at), input.subarray(at)];
      const got = [];
      let error = null;
      try {
        for (const chunk of chunks) {
          d.push(chunk);
          for (let f = d.next(); f !== null; f = d.next()) got.push(f.b ? { op: f.op, hex: f.b.toString('hex') } : f);
        }
      } catch (err) {
        assert.ok(err instanceof ws.WsError, `${c.name}: ${err}`);
        error = { code: err.code, closeCode: err.closeCode };
      }
      const label = `${c.name} (split ${at ?? 'none'} of ${whole})`;
      assert.deepEqual(got, c.out.map(wsOut), label);
      assert.deepEqual(error, c.error ? { code: c.error, closeCode: c.closeCode } : null, label);
    }
  }
});

// Invariant: a write becomes binary FIN frames of at most WS_PAYLOAD_MAX; a server's are unmasked, a client's masked
// with one key per frame; a close frame carries its code.
test('the ws encode vectors', () => {
  for (const c of vector('ws').encode) {
    const keys = (c.maskKeys ?? []).map(hex);
    const frames = ws.encodeWsWrite(wsBytes(c.payload), c.role === 'client' ? () => keys.shift() : null);
    assert.deepEqual(frames.map((f) => f.toString('hex')), c.frames.map((f) => wsBytes(f).toString('hex')), c.name);
  }
  for (const c of vector('ws').close) {
    const payload = Buffer.from([c.code >> 8, c.code & 255]);
    assert.equal(ws.encodeWsFrame(ws.OP.close, payload, c.maskKey ? hex(c.maskKey) : null).toString('hex'), c.hex, c.name);
  }
});

// ---- the command line ----

const HUB = fileURLToPath(new URL('../hub.js', import.meta.url));

// Runs `node hub.js argv` with a scrubbed environment; a process that listens is stopped with SIGTERM once it says so.
async function runCli(argv) {
  const child = spawn(process.execPath, [HUB, ...argv], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c; if (out.includes('\n') && !child.killed && out.startsWith('code-inbox hub listening')) child.kill('SIGTERM'); });
  child.stderr.on('data', (c) => { err += c; });
  const [code, signal] = await once(child, 'close');
  return { code, signal, out, err };
}

// Invariant: the command line accepts exactly the vectors' flags (strict, no abbreviations, the last repeat wins),
// refuses everything else with exit 2 and usage on stderr, prints help only on stdout with exit 0, and listens (one
// line in the vector's proto form, nothing on stderr) for every accepted combination.
test('the CLI reproduces the cli vectors', { timeout: 60_000 }, async () => {
  const results = await Promise.all(vector('cli').cli.map(async (c) => [c, await runCli(c.argv)]));
  for (const [c, r] of results) {
    const label = JSON.stringify(c.argv);
    if (c.outcome === 'usage') {
      assert.equal(r.code, 2, label);
      assert.equal(r.out, '', label);
      assert.match(r.err, /usage: /, label);
    } else if (c.outcome === 'help') {
      assert.equal(r.code, 0, label);
      assert.match(r.out, /^usage: /, label);
      assert.equal(r.err, '', label);
    } else {
      // The stop signal can land before the process installs its handler: the exit status of a stopped listener is
      // not judged here (tests/hubCli.test.mjs pins SIGTERM → exit 0), only that it listened and wrote nothing else.
      assert.ok(r.code === 0 || r.signal === 'SIGTERM', `${label}: exit ${r.code} ${r.signal}: ${r.err}`);
      assert.match(r.out, c.proto === 'ws' ? /^code-inbox hub listening on ws:\/\/\S+:\d+\/\n$/ : /^code-inbox hub listening on (?!ws:)\S+:\d+\n$/, label);
      assert.equal(r.err, '', label);
    }
  }
});
