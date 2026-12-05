import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { WIRE } from '../wire.js';

// WebSocket carriage (docs/protocol.md → WebSocket carriage): the unchanged framed byte stream of an endpoint session
// or a hub link, carried in binary WebSocket messages (RFC 6455), so a listener or a hub can sit behind an HTTP(S)
// tunnel. Message boundaries carry no meaning: the inner length-prefixed framing re-frames. A pure transport module:
// the hub imports it too.

export const WS_GUID = WIRE.ws.WS_GUID;
export const WS_PAYLOAD_MAX = WIRE.ws.WS_PAYLOAD_MAX; // the largest frame payload either side sends or accepts
export const WS_HANDSHAKE_MAX = WIRE.ws.WS_HANDSHAKE_MAX; // an upgrade head, its blank line included

export const OP = { cont: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 };
const CLOSE_NORMAL = 1000;
const CLOSE_PROTOCOL = 1002;
const CLOSE_UNSUPPORTED = 1003;
const CLOSE_TOO_BIG = 1009;
const NO_CODE = 1005;
const CONTROL_MAX = 125;

// A broken frame stream: `code` WS_PROTOCOL or WS_LIMIT; `closeCode` the close frame it is answered with.
export class WsError extends Error {
  constructor(code, closeCode, message) {
    super(message);
    this.code = code;
    this.closeCode = closeCode;
  }
}

const protocol = (message) => new WsError('WS_PROTOCOL', CLOSE_PROTOCOL, message);
const upgradeError = (message) => Object.assign(new Error(message), { code: 'WS_UPGRADE' });

export const wsAccept = (key) => crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

// ---- the upgrade ----

const TERMINATOR = Buffer.from('\r\n\r\n');
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const KEY_RE = /^[A-Za-z0-9+/]{21}[AQgw]==$/; // base64 of exactly 16 bytes, canonical

// The head of `raw` (text before its blank line) and the bytes after it; null while it may still arrive; 'overflow'
// when no blank line ends within WS_HANDSHAKE_MAX bytes.
function splitHead(raw) {
  const at = raw.indexOf(TERMINATOR);
  if (at < 0) return raw.length >= WS_HANDSHAKE_MAX ? 'overflow' : null;
  if (at + TERMINATOR.length > WS_HANDSHAKE_MAX) return 'overflow';
  return { head: raw.subarray(0, at).toString('latin1'), rest: raw.subarray(at + TERMINATOR.length) };
}

// [first line, Map(lowercased name → [values])], or null when a header line is malformed.
function parseHead(head) {
  const [first, ...lines] = head.split('\r\n');
  const headers = new Map();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0 || !TOKEN_RE.test(line.slice(0, colon))) return null;
    const name = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).replace(/^[ \t]+|[ \t]+$/g, '');
    headers.set(name, [...(headers.get(name) ?? []), value]);
  }
  return [first, headers];
}

// Whether the comma-separated header `name` lists `token` (case-insensitive).
const lists = (headers, name, token) => (headers.get(name) ?? []).some((v) => v.split(',').some((x) => x.trim().toLowerCase() === token));

// Whether `raw` cannot be the start of `prefix`-led text, judged on the bytes so far.
const notPrefix = (raw, prefix) => !Buffer.from(prefix).subarray(0, Math.min(raw.length, prefix.length)).equals(raw.subarray(0, Math.min(raw.length, prefix.length)));

/**
 * Server side: the client's upgrade request at the start of `raw`. → null (incomplete), {ok: true, key, path, rest}
 * or {ok: false, status}: 400 for a request that is not an HTTP/1.1 GET of an origin-form target (judged from the
 * first bytes: anything not starting `GET ` is refused at once), a malformed header, a head past WS_HANDSHAKE_MAX, or
 * a missing, repeated or malformed Sec-WebSocket-Key; 426 for a GET that does not ask for a version-13 WebSocket.
 * Any path is accepted (a tunnel may strip or add one); offered extensions and subprotocols are ignored.
 */
export function parseUpgradeRequest(raw) {
  if (notPrefix(raw, 'GET ')) return { ok: false, status: 400 };
  const split = splitHead(raw);
  if (split === null) return null;
  if (split === 'overflow') return { ok: false, status: 400 };
  const parsed = parseHead(split.head);
  if (!parsed) return { ok: false, status: 400 };
  const [first, headers] = parsed;
  const m = /^GET (\/\S*) HTTP\/1\.1$/.exec(first);
  if (!m) return { ok: false, status: 400 };
  if (!lists(headers, 'upgrade', 'websocket') || !lists(headers, 'connection', 'upgrade')) return { ok: false, status: 426 };
  const version = headers.get('sec-websocket-version') ?? [];
  if (version.length !== 1 || version[0] !== '13') return { ok: false, status: 426 };
  const key = headers.get('sec-websocket-key') ?? [];
  if (key.length !== 1 || !KEY_RE.test(key[0])) return { ok: false, status: 400 };
  return { ok: true, key: key[0], path: m[1], rest: split.rest };
}

export const upgradeResponse = (key) => Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`, 'latin1');

const STATUS_TEXT = { 400: 'Bad Request', 426: 'Upgrade Required' };
export const refusal = (status) => Buffer.from(`HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\n${status === 426 ? 'Sec-WebSocket-Version: 13\r\n' : ''}Connection: close\r\nContent-Length: 0\r\n\r\n`, 'latin1');

/**
 * Client side: the server's answer at the start of `raw` to a request with `key`. → null (incomplete),
 * {ok: true, rest} or {ok: false, reason}: not HTTP (judged from the first bytes: a raw listener's hello is refused at
 * once), a status other than 101, a wrong accept, an extension or subprotocol the client never offered, or a head past
 * WS_HANDSHAKE_MAX.
 */
export function checkUpgradeResponse(raw, key) {
  if (notPrefix(raw, 'HTTP/')) return { ok: false, reason: 'the far end does not answer HTTP (a raw TCP listener or hub?)' };
  const split = splitHead(raw);
  if (split === null) return null;
  if (split === 'overflow') return { ok: false, reason: `no HTTP response head within ${WS_HANDSHAKE_MAX} bytes` };
  const parsed = parseHead(split.head);
  if (!parsed) return { ok: false, reason: 'a malformed HTTP response head' };
  const [first, headers] = parsed;
  const status = first.slice(0, 80);
  if (!/^HTTP\/1\.1 101(?: |$)/.test(first)) return { ok: false, reason: `the far end answered ${JSON.stringify(status)}, not 101` };
  if (!lists(headers, 'upgrade', 'websocket') || !lists(headers, 'connection', 'upgrade')) return { ok: false, reason: 'the 101 does not upgrade to websocket' };
  const accept = headers.get('sec-websocket-accept') ?? [];
  if (accept.length !== 1 || accept[0] !== wsAccept(key)) return { ok: false, reason: 'the 101 carries a wrong Sec-WebSocket-Accept' };
  if (headers.has('sec-websocket-extensions') || headers.has('sec-websocket-protocol')) return { ok: false, reason: 'the 101 names an extension or subprotocol never offered' };
  return { ok: true, rest: split.rest };
}

// ---- frames ----

// XORs `buf` in place with the 4-byte `key`, a word at a time where aligned.
export function xorMask(buf, key) {
  const n = buf.length;
  let i = 0;
  for (; i < n && (buf.byteOffset + i) % 4 !== 0; i += 1) buf[i] ^= key[i & 3];
  const words = (n - i) >>> 2;
  if (words) {
    const k32 = new Uint32Array(new Uint8Array([key[i & 3], key[(i + 1) & 3], key[(i + 2) & 3], key[(i + 3) & 3]]).buffer)[0];
    const w = new Uint32Array(buf.buffer, buf.byteOffset + i, words);
    for (let j = 0; j < words; j += 1) w[j] ^= k32;
    i += words * 4;
  }
  for (; i < n; i += 1) buf[i] ^= key[i & 3];
}

// The header of a FIN frame: opcode, payload length, and the mask key when given.
export function wsHeader(opcode, len, maskKey = null) {
  const ext = len < 126 ? 0 : len < 65536 ? 2 : 8;
  const h = Buffer.allocUnsafe(2 + ext + (maskKey ? 4 : 0));
  h[0] = 0x80 | opcode;
  h[1] = (maskKey ? 0x80 : 0) | (ext === 0 ? len : ext === 2 ? 126 : 127);
  if (ext === 2) h.writeUInt16BE(len, 2);
  if (ext === 8) { h.writeUInt32BE(Math.floor(len / 2 ** 32), 2); h.writeUInt32BE(len >>> 0, 6); }
  if (maskKey) maskKey.copy(h, 2 + ext);
  return h;
}

// One FIN frame: header and payload, the payload masked (a copy) when `maskKey` is given.
export function encodeWsFrame(opcode, payload, maskKey = null) {
  const h = wsHeader(opcode, payload.length, maskKey);
  const out = Buffer.allocUnsafe(h.length + payload.length);
  h.copy(out, 0);
  payload.copy(out, h.length);
  if (maskKey) xorMask(out.subarray(h.length), maskKey);
  return out;
}

// One write as binary FIN frames of at most WS_PAYLOAD_MAX each; `maskKey()` gives each frame's key (client) or is
// null (server).
export function encodeWsWrite(buf, maskKey = null) {
  const out = [];
  for (let i = 0; i < buf.length; i += WS_PAYLOAD_MAX) out.push(encodeWsFrame(OP.binary, buf.subarray(i, i + WS_PAYLOAD_MAX), maskKey ? maskKey() : null));
  return out;
}

const closePayload = (code) => { const b = Buffer.allocUnsafe(2); b.writeUInt16BE(code, 0); return b; };

/**
 * The frames arriving at `role` ('server': every frame must be masked; 'client': none may be). push(buf) takes
 * ownership of `buf` (payloads are unmasked in place); next() → {op: 'data', b} (a binary or continuation frame's
 * payload), {op: 'ping', b}, {op: 'pong'}, {op: 'close', code} (1005 when none), or null until a whole frame is
 * here. Throws WsError: WS_LIMIT for a payload over WS_PAYLOAD_MAX, judged from the header before the body;
 * WS_PROTOCOL for a text frame (close 1003), reserved bits, an unknown opcode, wrong masking, a fragmented or
 * oversized control frame, or a continuation with no message open or a new message inside an open one.
 */
export function createWsDecoder({ role }) {
  const mustMask = role === 'server';
  const chunks = [];
  let total = 0;
  let head = null; // {fin, op, len, key} of the frame whose payload is awaited
  let open = false; // a fragmented data message is open

  function peek(n) {
    const out = Buffer.allocUnsafe(n);
    let o = 0;
    for (const c of chunks) {
      const k = Math.min(c.length, n - o);
      c.copy(out, o, 0, k);
      o += k;
      if (o === n) break;
    }
    return out;
  }

  function take(n) {
    total -= n;
    if (n === 0) return Buffer.alloc(0);
    if (chunks[0].length >= n) {
      const c = chunks[0];
      if (c.length === n) chunks.shift(); else chunks[0] = c.subarray(n);
      return c.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let o = 0;
    while (o < n) {
      const c = chunks[0];
      const k = Math.min(c.length, n - o);
      c.copy(out, o, 0, k);
      o += k;
      if (k === c.length) chunks.shift(); else chunks[0] = c.subarray(k);
    }
    return out;
  }

  function readHead() {
    const b = peek(Math.min(total, 14));
    const fin = (b[0] & 0x80) !== 0;
    const op = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    if (b[0] & 0x70) throw protocol('a frame with reserved bits set');
    if (op === OP.text) throw new WsError('WS_PROTOCOL', CLOSE_UNSUPPORTED, 'a text frame: only binary messages are carried');
    if (![OP.cont, OP.binary, OP.close, OP.ping, OP.pong].includes(op)) throw protocol(`unknown opcode ${op}`);
    if (masked !== mustMask) throw protocol(mustMask ? 'an unmasked frame from a client' : 'a masked frame from a server');
    if (op >= OP.close && !fin) throw protocol('a fragmented control frame');
    if (op === OP.cont && !open) throw protocol('a continuation with no message open');
    if (op === OP.binary && open) throw protocol('a new message inside a fragmented one');
    let len = b[1] & 0x7f;
    let at = 2;
    if (len === 126) {
      if (b.length < 4) return false;
      len = b.readUInt16BE(2);
      at = 4;
    } else if (len === 127) {
      if (b.length < 10) return false;
      const hi = b.readUInt32BE(2);
      if (hi !== 0) throw new WsError('WS_LIMIT', CLOSE_TOO_BIG, `a frame over ${WS_PAYLOAD_MAX} bytes`);
      len = b.readUInt32BE(6);
      at = 10;
    }
    if (op >= OP.close && len > CONTROL_MAX) throw protocol(`a control frame over ${CONTROL_MAX} bytes`);
    if (len > WS_PAYLOAD_MAX) throw new WsError('WS_LIMIT', CLOSE_TOO_BIG, `a frame of ${len} bytes, over ${WS_PAYLOAD_MAX}`);
    const hlen = at + (masked ? 4 : 0);
    if (total < hlen) return false;
    const h = take(hlen);
    head = { fin, op, len, key: masked ? Buffer.from(h.subarray(at, at + 4)) : null };
    return true;
  }

  return {
    push(buf) {
      if (!buf.length) return;
      chunks.push(buf);
      total += buf.length;
    },
    next() {
      if (!head && (total < 2 || !readHead())) return null;
      if (total < head.len) return null;
      const { fin, op, len, key } = head;
      head = null;
      const b = take(len);
      if (key) xorMask(b, key);
      if (op === OP.cont || op === OP.binary) { open = !fin; return { op: 'data', b }; }
      if (op === OP.ping) return { op: 'ping', b };
      if (op === OP.pong) return { op: 'pong' };
      if (len === 1) throw protocol('a close frame of one byte');
      return { op: 'close', code: len >= 2 ? b.readUInt16BE(0) : NO_CODE };
    },
  };
}

// ---- the socket ----

/**
 * A byte stream over WebSocket on `raw` (a net or TLS socket), presenting the part of net.Socket the session layer,
 * the greeting and the hub link use: write(buf, cb), writableLength, destroyed, destroy(), destroySoon(),
 * setNoDelay(), pause(), resume(), and the `data`, `error` and `close` events. Built by wsClient or wsServer.
 *
 * - Writes made before the upgrade completes are queued in order (counted in writableLength) and sent right after it.
 * - Once open it holds no write buffer of its own: each write becomes binary FIN frames of at most WS_PAYLOAD_MAX
 *   straight onto `raw`, and its callback rides on the last frame's write (Node's meaning: the bytes left the
 *   process, or an error when the socket dies).
 * - Each data payload is emitted as it is decoded; while paused, decoded payloads are held (raw is paused too) and
 *   released in order by resume().
 * - Pings are answered, pongs ignored, a close is echoed; a broken frame stream sends its close code, emits
 *   `error` (WS_PROTOCOL / WS_LIMIT) and destroys. A failed upgrade emits `error` WS_UPGRADE.
 */
export class WsSocket extends EventEmitter {
  constructor(raw, role, { key = null } = {}) {
    super();
    this.raw = raw;
    this.role = role;
    this.key = key; // client: the Sec-WebSocket-Key sent
    this.state = 'opening'; // 'open', 'closing'
    this.queue = []; // writes before the upgrade: {buf, cb}
    this.queued = 0;
    this.head = Buffer.alloc(0);
    this.decoder = createWsDecoder({ role });
    this.paused = false;
    this.held = [];
    this.closeSent = false;
    this.refusing = false;
    raw.on('data', (chunk) => this.onRaw(chunk));
    raw.on('error', (err) => this.emit('error', err));
    raw.on('close', () => { this.state = 'closing'; this.failQueue(); this.emit('close'); });
  }

  get destroyed() { return this.state === 'closing' || this.raw.destroyed; }

  get writableLength() { return this.raw.writableLength + this.queued; }

  // ---- writing ----

  write(buf, cb) {
    if (this.destroyed) {
      if (cb) process.nextTick(cb, Object.assign(new Error('the WebSocket is closed'), { code: 'ERR_STREAM_DESTROYED' }));
      return false;
    }
    if (this.state === 'opening') {
      this.queue.push({ buf, cb });
      this.queued += buf.length;
      return true;
    }
    this.frames(buf, cb);
    return true;
  }

  frames(buf, cb) {
    if (!buf.length) { if (cb) process.nextTick(cb); return; }
    const { raw } = this;
    if (this.role === 'client') {
      for (let i = 0; i < buf.length; i += WS_PAYLOAD_MAX) {
        const part = buf.subarray(i, i + WS_PAYLOAD_MAX);
        raw.write(encodeWsFrame(OP.binary, part, crypto.randomFillSync(Buffer.allocUnsafe(4))), i + WS_PAYLOAD_MAX >= buf.length ? cb : undefined);
      }
      return;
    }
    raw.cork();
    for (let i = 0; i < buf.length; i += WS_PAYLOAD_MAX) {
      const part = buf.subarray(i, i + WS_PAYLOAD_MAX);
      raw.write(wsHeader(OP.binary, part.length));
      raw.write(part, i + WS_PAYLOAD_MAX >= buf.length ? cb : undefined);
    }
    raw.uncork();
  }

  control(opcode, payload) {
    const mask = this.role === 'client' ? crypto.randomFillSync(Buffer.allocUnsafe(4)) : null;
    this.raw.write(encodeWsFrame(opcode, payload, mask));
  }

  sendClose(code) {
    if (this.closeSent || this.raw.destroyed) return;
    this.closeSent = true;
    this.control(OP.close, closePayload(code));
  }

  failQueue() {
    const q = this.queue;
    this.queue = [];
    this.queued = 0;
    for (const { cb } of q) if (cb) process.nextTick(cb, Object.assign(new Error('the WebSocket closed before it opened'), { code: 'ERR_STREAM_DESTROYED' }));
  }

  // ---- the upgrade ----

  opened(rest) {
    this.state = 'open';
    this.head = null;
    const q = this.queue;
    this.queue = [];
    this.queued = 0;
    for (const { buf, cb } of q) this.frames(buf, cb);
    if (rest.length) this.decode(rest);
  }

  upgrade(chunk) {
    this.head = Buffer.concat([this.head, chunk]);
    if (this.role === 'server') {
      const r = parseUpgradeRequest(this.head);
      if (r === null) return;
      if (!r.ok) {
        // The refusal is flushed, then the socket ends: destroy() no longer aborts it.
        this.refusing = true;
        this.state = 'closing';
        this.failQueue();
        this.raw.write(refusal(r.status));
        this.raw.destroySoon();
        this.emit('error', upgradeError(`the WebSocket upgrade was refused ${r.status}`));
        return;
      }
      this.raw.write(upgradeResponse(r.key));
      this.opened(Buffer.from(r.rest));
      return;
    }
    const r = checkUpgradeResponse(this.head, this.key);
    if (r === null) return;
    if (!r.ok) {
      this.state = 'closing';
      this.failQueue();
      this.raw.destroy();
      this.emit('error', upgradeError(`the WebSocket upgrade failed: ${r.reason}`));
      return;
    }
    this.opened(Buffer.from(r.rest));
  }

  // ---- reading ----

  onRaw(chunk) {
    if (this.destroyed) return;
    if (this.state === 'opening') this.upgrade(chunk); else this.decode(chunk);
  }

  decode(chunk) {
    this.decoder.push(chunk);
    try {
      for (let f; !this.destroyed && (f = this.decoder.next()) !== null;) {
        if (f.op === 'data') {
          if (!f.b.length) continue;
          if (this.paused) this.held.push(f.b); else this.emit('data', f.b);
        } else if (f.op === 'ping') {
          if (!this.closeSent) this.control(OP.pong, f.b);
        } else if (f.op === 'close') {
          this.sendClose(f.code === NO_CODE ? CLOSE_NORMAL : f.code);
          this.state = 'closing';
          this.raw.end();
        }
      }
    } catch (err) {
      if (!(err instanceof WsError)) throw err;
      this.sendClose(err.closeCode);
      this.state = 'closing';
      this.raw.destroy();
      this.emit('error', err);
    }
  }

  pause() {
    this.paused = true;
    this.raw.pause();
  }

  resume() {
    this.paused = false;
    while (this.held.length && !this.paused && !this.destroyed) this.emit('data', this.held.shift());
    if (!this.paused) this.raw.resume();
  }

  setNoDelay(on = true) { this.raw.setNoDelay(on); }

  // ---- closing ----

  // A close frame (1000), then raw ends once flushed. Before the upgrade there is nothing to close politely.
  destroySoon() {
    if (this.destroyed) return;
    if (this.state === 'opening') { this.destroy(); return; }
    this.sendClose(CLOSE_NORMAL);
    this.state = 'closing';
    this.raw.destroySoon();
  }

  destroy() {
    if (this.refusing) return;
    this.state = 'closing';
    this.held = [];
    this.failQueue();
    this.raw.destroy();
  }
}

// The address as a Host header: the port only when it is not the scheme's default.
const hostHeader = (host, port, tls) => `${net.isIPv6(host) ? `[${host}]` : host}${port === (tls ? 443 : 80) ? '' : `:${port}`}`;

// The client end on `socket` (net.connect or tls.connect, not yet connected is fine): sends the upgrade request at
// once; writes wait for the 101. `auth` {user, password} adds `Authorization: Basic` (RFC 7617, UTF-8) for a front end
// that asks for it. `query` (raw text after '?', or null) is appended to the request target as given.
export function wsClient({ socket, host, port, path = '/', query = null, tls = false, auth = null }) {
  const key = crypto.randomBytes(16).toString('base64');
  const ws = new WsSocket(socket, 'client', { key });
  const authorization = auth ? `Authorization: Basic ${Buffer.from(`${auth.user}:${auth.password}`, 'utf8').toString('base64')}\r\n` : '';
  socket.write(`GET ${path}${query === null ? '' : `?${query}`} HTTP/1.1\r\nHost: ${hostHeader(host, port, tls)}\r\n${authorization}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`, 'latin1');
  return ws;
}

// The server end on an accepted socket: answers the upgrade request (any path) with 101 or a refusal.
export const wsServer = (socket) => new WsSocket(socket, 'server');
