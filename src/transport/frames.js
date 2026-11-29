import { ANNOUNCE_MAX_BYTES, FP_RE, RECORD_MAX_BYTES } from '../records.js';
import { WIRE } from '../wire.js';
import { isRoute } from './index.js';

// The TCP wire format (docs/protocol.md → TCP wire format): a 4-byte unsigned big-endian length, then that many
// bytes of UTF-8 JSON, one object with a string field `t`. Every frame is checked against an exact schema for the
// phase it arrives in. Pure: no sockets here. What a hub needs (limits, the common and hub-link schemas, the hub
// phases) is wire/spec.json's (`WIRE.frames`, `WIRE.hubLink`); the endpoint-only frames are defined here.

const F = WIRE.frames;
const H = WIRE.hubLink;
export const TCP_HELLO_FRAME_MAX = F.TCP_HELLO_FRAME_MAX; // every frame before the session is ready
export const TCP_FRAME_MAX = 1024 * 1024; // every frame after
export const TCP_BATCH_BYTES = 512 * 1024; // record bytes a server packs into one `recs`
export const TCP_MAX_IDENTITIES = F.TCP_MAX_IDENTITIES; // ids in one `prove`; identities on one endpoint
export const TCP_PULL_ROUTES_MAX = 512; // routes in one `pull`
export const HELLO_VERSION = F.HELLO_VERSION;
// Who sends a `hello`: every install says `endpoint` (listener, dialer, hub client, inside hub streams); a hub says
// `hub`. An outbound connection learns from the far end's hello which protocol it reached.
export const HELLO_KINDS = F.HELLO_KINDS;
export const BYE_REASONS = F.BYE_REASONS;

// `code` is the `bye` reason the session closes with: LIMIT (a size limit) or PROTOCOL (anything else).
export class FrameError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

// Reassembles frames from socket chunks. `next()` yields one parsed JSON object or null (incomplete); it throws
// FrameError LIMIT as soon as a header declares more than the current max, before the body is buffered, so
// `setMax` takes effect from the very next frame. `pending()` is the bytes of an incomplete frame held.
export function createDecoder({ maxFrame }) {
  let max = maxFrame;
  let buf = Buffer.alloc(0);
  return {
    setMax(n) { max = n; },
    pending: () => buf.length,
    // The bytes after the last frame taken: what a reader that stops here hands to the next one.
    rest: () => buf,
    push(chunk) { buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk); },
    next() {
      if (buf.length < 4) return null;
      const len = buf.readUInt32BE(0);
      if (len > max) throw new FrameError('LIMIT', `a frame of ${len} bytes exceeds ${max}`);
      if (len === 0) throw new FrameError('PROTOCOL', 'an empty frame');
      if (buf.length < 4 + len) return null;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let obj;
      try { obj = JSON.parse(body.toString('utf8')); } catch { throw new FrameError('PROTOCOL', 'a frame is not JSON'); }
      return obj;
    },
  };
}

// ---- schemas ----

const B64URL_RE = new RegExp(WIRE.records.B64URL_RE);
const NONCE_RE = new RegExp(F.NONCE_RE);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isFp = (v) => typeof v === 'string' && FP_RE.test(v);
const isUint = (v) => Number.isSafeInteger(v) && v >= 0;
const exact = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const bad = (what) => { throw new FrameError('PROTOCOL', what); };

// Canonical base64url → bytes of a length in [min, max], or a PROTOCOL error.
function bytesOf(v, min, max, what) {
  if (typeof v !== 'string' || !B64URL_RE.test(v) || v.length > Math.ceil((max * 4) / 3)) bad(`${what} is not base64url`);
  const b = Buffer.from(v, 'base64url');
  if (b.toString('base64url') !== v) bad(`${what} is not canonical base64url`);
  if (b.length < min || b.length > max) bad(`${what} has ${b.length} bytes`);
  return b;
}
const recordBytes = (v) => bytesOf(v, 1, RECORD_MAX_BYTES, 'a record');

function list(v, min, max, what) {
  if (!Array.isArray(v) || v.length < min || v.length > max) bad(`${what} must be an array of ${min}–${max}`);
  return v;
}

function ids(v) {
  return list(v, 1, TCP_MAX_IDENTITIES, 'ids').map((x) => {
    if (!exact(x, ['key', 'sig'])) bad('an id is not exactly {key, sig}');
    return { key: bytesOf(x.key, 32, 32, 'key'), sig: bytesOf(x.sig, 64, 64, 'sig') };
  });
}

// ---- field kinds: the vocabulary wire/spec.json's frame schemas are written in ----

export const HUB_CHUNK_BYTES = H.HUB_CHUNK_BYTES; // raw tunneled bytes a client puts in one `data` frame
export const HUB_DATA_MAX = Math.ceil((HUB_CHUNK_BYTES * 4) / 3); // base64url chars of one chunk
export const HUB_FRAME_MAX = H.HUB_FRAME_MAX; // every hub-link frame after `ok`: one `data` at most
export const HUB_CLOSE_REASONS = H.HUB_CLOSE_REASONS;

const ENUMS = { BYE_REASONS, HUB_CLOSE_REASONS, HELLO_KINDS };
const isStreamId = (v) => Number.isSafeInteger(v) && v > 0;
const streamId = (parity) => (v) => (isStreamId(v) && (parity === undefined || v % 2 === parity) ? v : undefined);
const announceBytes = (v) => bytesOf(v, 1, ANNOUNCE_MAX_BYTES, 'an announce');

// kind → {parse(value) → the parsed value, `undefined` for a value the kind refuses; message(field) → why; transforms}.
// `transforms` marks a kind whose parsed value differs from the wire value (bytes decoded). `ids` and the announce
// kinds throw their own PROTOCOL errors.
const KINDS = {
  helloVersion: { parse: (v) => (v === HELLO_VERSION ? v : undefined), message: () => `hello needs v ${HELLO_VERSION}` },
  nonce: { parse: (v) => (typeof v === 'string' && NONCE_RE.test(v) ? v : undefined), message: () => 'hello needs a 64-hex nonce' },
  fp: { parse: (v) => (isFp(v) ? v : undefined), message: (k) => `${k} must be a fingerprint` },
  ids: { parse: (v) => ids(v), transforms: true },
  streamId: { parse: streamId(), message: () => 's must be a positive integer' },
  oddStreamId: { parse: streamId(1), message: () => 's must be an odd positive integer' },
  evenStreamId: { parse: streamId(0), message: () => 's must be an even positive integer' },
  chunk: { parse: (v) => (typeof v === 'string' && v.length >= 1 && v.length <= HUB_DATA_MAX && B64URL_RE.test(v) ? v : undefined), message: () => `b must be 1–${HUB_DATA_MAX} base64url characters` },
  announce: { parse: announceBytes, transforms: true },
  announceOrNull: { parse: (v) => (v === null ? null : announceBytes(v)), transforms: true },
};

// A field's parser from its spec kind: a name from KINDS or `{oneOf: [...] | ENUM_NAME}`.
function fieldOf(kind, name) {
  if (typeof kind === 'string' && Object.hasOwn(KINDS, kind)) {
    const { parse, message, transforms } = KINDS[kind];
    return { transforms: !!transforms, parse: (v) => { const out = parse(v); return out === undefined ? bad(message(name)) : out; } };
  }
  if (kind && typeof kind === 'object' && kind.oneOf !== undefined) {
    const values = typeof kind.oneOf === 'string' && Object.hasOwn(ENUMS, kind.oneOf) ? ENUMS[kind.oneOf] : kind.oneOf;
    if (!Array.isArray(values)) throw new Error(`wire spec: unknown enum ${JSON.stringify(kind.oneOf)}`);
    return { transforms: false, parse: (v) => (values.includes(v) ? v : bad(`${name} ${JSON.stringify(v)?.slice(0, 20)} is not expected here`)) };
  }
  throw new Error(`wire spec: unknown frame field kind ${JSON.stringify(kind)}`);
}

// `fields` (name → kind, in order) → [keys, check(frame) → parsed frame]: the frame has exactly `t` and the fields;
// a frame holding a byte-decoded field comes back rebuilt in spec order, any other as itself.
function schemaOf(fields) {
  const parsers = Object.entries(fields).map(([k, kind]) => [k, fieldOf(kind, k)]);
  const rebuild = parsers.some(([, p]) => p.transforms);
  return [['t', ...Object.keys(fields)], (f) => {
    const out = { t: f.t };
    for (const [k, p] of parsers) out[k] = p.parse(f[k]);
    return rebuild ? out : f;
  }];
}

const route = (v) => (isRoute(v) ? v : bad('an invalid route'));
const fromTo = (f) => { if (!isFp(f.from) || !isFp(f.to)) bad('from/to must be fingerprints'); };
const reqId = (f) => { if (!isUint(f.id)) bad('id must be a non-negative integer'); };

// The common schemas (hello, ok, ping, pong, bye) as wire/spec.json defines them, in the [keys, check] form.
const COMMON = Object.fromEntries(Object.entries(F.common).map(([t, spec]) => [t, schemaOf(spec.fields)]));

// t → [keys, check(frame) → parsed frame]. `prove` differs by who sends it: the dialer names its target, or null
// when it dials an address without knowing who is there.
const SCHEMAS = {
  // An endpoint session talks only to another endpoint: a hub's hello is refused like any other bad frame.
  hello: COMMON.hello,
  'prove-dial': [['t', 'target', 'ids'], (f) => (f.target === null || isFp(f.target) ? { t: f.t, target: f.target, ids: ids(f.ids) } : bad('target must be a fingerprint or null'))],
  'prove-accept': [['t', 'ids'], (f) => ({ t: f.t, ids: ids(f.ids) })],
  ok: COMMON.ok,
  rec: [['t', 'from', 'to', 'route', 'rec'], (f) => { fromTo(f); return { ...f, route: route(f.route), rec: recordBytes(f.rec) }; }],
  pull: [['t', 'id', 'from', 'to', 'routes'], (f) => {
    fromTo(f); reqId(f);
    const routes = list(f.routes, 1, TCP_PULL_ROUTES_MAX, 'routes').map((r) => {
      if (!exact(r, ['route', 'since']) || !isUint(r.since)) bad('a pulled route is not exactly {route, since}');
      return { route: route(r.route), since: r.since };
    });
    return { ...f, routes };
  }],
  recs: [['t', 'id', 'from', 'to', 'routes'], (f) => {
    fromTo(f); reqId(f);
    const routes = list(f.routes, 1, TCP_PULL_ROUTES_MAX, 'routes').map((r) => {
      // A denial carries nothing but the route: no head, so it says nothing of what the server holds.
      if (exact(r, ['route', 'status']) && r.status === 'denied') return { route: route(r.route), status: 'denied' };
      if (!exact(r, ['route', 'status', 'recs', 'more', 'head']) || r.status !== 'ok') bad('a served route is exactly {route, status:"denied"} or {route, status:"ok", recs, more, head}');
      if (!isUint(r.head) || typeof r.more !== 'boolean' || !Array.isArray(r.recs)) bad('a served route needs recs, more and head');
      const recs = r.recs.map((x) => {
        if (!exact(x, ['seq', 'rec']) || !Number.isSafeInteger(x.seq) || x.seq < 1) bad('a served record is not exactly {seq, rec}');
        return { seq: x.seq, rec: recordBytes(x.rec) };
      });
      return { route: route(r.route), status: r.status, recs, more: r.more, head: r.head };
    });
    return { ...f, routes };
  }],
  ping: COMMON.ping,
  pong: COMMON.pong,
  bye: COMMON.bye,
};

// The frame types each phase accepts. `prove-dial`: the acceptor waits for the dialer's proof; `prove-accept`:
// the dialer waits for the acceptor's.
export const PHASES = {
  hello: ['hello', 'bye'],
  'prove-dial': ['prove', 'bye'],
  'prove-accept': ['prove', 'bye'],
  ok: ['ok', 'bye'],
  ready: ['rec', 'pull', 'recs', 'ping', 'pong', 'bye'],
};

// Validates a decoded frame against its exact schema for `phase`. Resolves the frame with record, key and sig
// fields decoded to bytes; throws FrameError PROTOCOL for an unknown `t`, a frame the phase does not allow, or
// any schema failure.
export function parseFrame(obj, phase) {
  if (!isObj(obj) || typeof obj.t !== 'string') bad('a frame is not an object with a string t');
  if (!PHASES[phase]?.includes(obj.t)) bad(`a ${obj.t.slice(0, 20)} frame is not allowed in phase ${phase}`);
  return checked(obj, SCHEMAS[obj.t === 'prove' ? phase : obj.t]);
}

function checked(obj, [keys, check]) {
  if (!exact(obj, keys)) bad(`a ${obj.t} frame must have exactly ${keys.join(', ')}`);
  return check(obj);
}

// A hello from a sender of any known kind.
const GREETING = schemaOf({ ...F.common.hello.fields, kind: { oneOf: 'HELLO_KINDS' } });

// The first frame an outbound connection reads (greeting.js): a v2 `hello` of any known kind, nothing else. Its
// `kind` says whether the far end is an endpoint or a hub. Throws FrameError PROTOCOL otherwise.
export function parseGreeting(obj) {
  if (!isObj(obj) || obj.t !== 'hello') bad('the first frame is not a hello');
  return checked(obj, GREETING);
}

// ---- the hub link (docs/protocol.md → Hub link wire format) ----

const HUB_SCHEMAS = {
  hello: COMMON.hello,
  ...Object.fromEntries(Object.entries(H.frames).map(([t, spec]) => [t, schemaOf(spec.fields)])),
  ok: COMMON.ok,
  ping: COMMON.ping,
  pong: COMMON.pong,
  bye: COMMON.bye,
};

// role → phase → the frame types that side accepts. The hub waits for `register` after `hello`, the client for
// `ok`; a frame meant for the other direction is refused like an unknown one. A client has no hello phase: its
// greeting (greeting.js) read the hub's hello before the link was built.
export const HUB_PHASES = H.phases;

// A client closes a stream it is done with (CLOSED) or cannot buffer (LIMIT); ABSENT and GONE are the hub's word.
const closeOf = (reasons) => schemaOf({ s: 'streamId', reason: { oneOf: reasons } });
const CLOSE_BY = Object.fromEntries(Object.entries(H.closeReasonsBy).map(([role, reasons]) => [role, closeOf(typeof reasons === 'string' ? ENUMS[reasons] : reasons)]));

// Validates a decoded hub-link frame received by `role` ('hub' | 'client') in `phase`, against its exact schema.
// Resolves the frame (`register` ids and announce `rec` decoded to bytes); throws FrameError PROTOCOL otherwise.
export function parseHubFrame(obj, role, phase) {
  if (!isObj(obj) || typeof obj.t !== 'string') bad('a frame is not an object with a string t');
  if (!HUB_PHASES[role]?.[phase]?.includes(obj.t)) bad(`a ${obj.t.slice(0, 20)} frame is not allowed for the ${role} in phase ${phase}`);
  return checked(obj, obj.t === 'close' ? CLOSE_BY[role] : HUB_SCHEMAS[obj.t]);
}
