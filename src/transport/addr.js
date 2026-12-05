import dns from 'node:dns/promises';
import net from 'node:net';
import { WIRE } from '../wire.js';

// Host and connection-address rules shared by the network endpoint and the hub. Pure, apart from `lookupAll` (DNS).

export const TCP_LOOKUP_MS = 5000; // a host's DNS lookup when network settings are checked
export const ADDRESS_MAX_CHARS = 256; // one configured connection address

export const HOSTNAME_RE = new RegExp(WIRE.addr.HOSTNAME_RE); // wire/spec.json's: a hub judges hosts by the same rule
export const PROTOS = WIRE.addr.PROTOS; // what a listener speaks: raw TCP or WebSocket (docs/transport.md → The listener)

// What a listen config (or a listener's `listening`) speaks. The canonical form leaves `proto` out for 'tcp' and
// carries it for every other proto: read it only through here.
export const listenProto = (listen) => listen.proto ?? 'tcp';
export const isHost = (h) => typeof h === 'string' && (net.isIP(h) !== 0 || HOSTNAME_RE.test(h));

// The unspecified addresses, compared as parsed addresses: `::0`, `0:0:0:0:0:0:0:0` and `::ffff:0.0.0.0` are `::`
// or `0.0.0.0` too.
const UNSPECIFIED = new net.BlockList();
UNSPECIFIED.addAddress('0.0.0.0', 'ipv4');
UNSPECIFIED.addAddress('::', 'ipv6');

// Whether `host` is an IP literal for "every interface" (a listener may bind it; nothing can dial it).
export function isWildcardHost(host) {
  const family = net.isIP(host);
  return family !== 0 && UNSPECIFIED.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

// The one address form: `host:port`, an IPv6 host bracketed. Hosts are lowercased, so one address has one spelling.
export const formatHostPort = (host, port) => `${net.isIPv6(host) ? `[${host.toLowerCase()}]` : host.toLowerCase()}:${port}`;

// {host, port} of a `host:port` address (host unbracketed; port 1–65535), or null.
export function parseHostPort(s) {
  const m = typeof s === 'string' ? /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(s) : null;
  if (!m) return null;
  const bracketed = m[1].startsWith('[');
  const host = bracketed ? m[1].slice(1, -1) : m[1];
  const port = Number(m[2]);
  if (bracketed ? !net.isIPv6(host) : !(net.isIPv4(host) || HOSTNAME_RE.test(host))) return null;
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

const DEFAULT_PORT = { false: 80, true: 443 }; // ws, wss
const URL_RE = /^(wss?):\/\/(?:([^@/?#\s]*)@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/.*)?$/i;
const PATH_RE = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/; // RFC 3986 path characters only
const USERINFO_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/; // RFC 3986 userinfo characters only
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const PASSWORD_MASK = '***'; // what an address shows in place of its password

// {user, password} (percent-decoded) of a raw userinfo `user:password`, or null. The split is at the first ':' (RFC 7617:
// a Basic user has none), so the password may hold ':'. Refused: no ':', an empty part, a decoded ':' in the user, a
// decoded control character, an escape that is not UTF-8.
function parseUserinfo(raw) {
  const at = raw.indexOf(':');
  if (at < 0 || !USERINFO_RE.test(raw)) return null;
  let user;
  let password;
  try {
    user = decodeURIComponent(raw.slice(0, at));
    password = decodeURIComponent(raw.slice(at + 1));
  } catch {
    return null;
  }
  if (!user || !password || user.includes(':') || CONTROL_RE.test(user) || CONTROL_RE.test(password)) return null;
  return { user, password };
}

// One part of a userinfo in its one spelling: ASCII `keep` characters as they are, every other UTF-8 byte as uppercase %XX.
const encodePart = (s, keep) => [...Buffer.from(s, 'utf8')].map((b) => (b < 0x80 && keep.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
const encodeUser = (s) => encodePart(s, /[A-Za-z0-9\-._~!$&'()*+,;=]/);
const encodePassword = (s) => encodePart(s, /[A-Za-z0-9\-._~!$&'()*+,;=:]/);

/**
 * A connection address (docs/transport.md → Connections) → {proto, tls, host, port, path, auth}, or null:
 *   `host:port`                          → proto 'tcp' (parseHostPort; path null)
 *   `ws://[user:password@]host[:port][/path]`  → proto 'ws', tls false, port default 80
 *   `wss://[user:password@]host[:port][/path]` → proto 'ws', tls true, port default 443
 * The host follows parseHostPort's rules; the path is '/' when absent. `auth` is {user, password} (percent-decoded; see
 * parseUserinfo for what is refused) for an address with credentials, else null (always null for tcp). Refused: any
 * other scheme, userinfo on `host:port`, a query, a fragment, an empty host, a port outside 1–65535.
 */
export function parseAddress(s) {
  if (typeof s !== 'string') return null;
  const m = URL_RE.exec(s);
  if (!m) {
    const hp = parseHostPort(s);
    return hp && { proto: 'tcp', tls: false, host: hp.host, port: hp.port, path: null, auth: null };
  }
  const tls = m[1].toLowerCase() === 'wss';
  const path = m[5] ?? '/';
  if (!PATH_RE.test(path)) return null;
  const auth = m[2] === undefined ? null : parseUserinfo(m[2]);
  if (m[2] !== undefined && !auth) return null;
  const hp = parseHostPort(`${m[3]}:${m[4] ?? DEFAULT_PORT[tls]}`);
  return hp && { proto: 'ws', tls, host: hp.host, port: hp.port, path, auth };
}

// The one spelling of a parsed address: `host:port` (formatHostPort), or a lowercased ws:// / wss:// with the userinfo
// re-encoded, the port only when it is not the scheme's default and the path as given.
export function formatAddress({ proto, tls, host, port, path, auth = null }) {
  if (proto === 'tcp') return formatHostPort(host, port);
  const h = formatHostPort(host, port);
  const userinfo = auth ? `${encodeUser(auth.user)}:${encodePassword(auth.password)}@` : '';
  return `${tls ? 'wss' : 'ws'}://${userinfo}${port === DEFAULT_PORT[tls] ? h.slice(0, h.lastIndexOf(':')) : h}${path}`;
}

// Raw text a human typed, safe to echo in a refusal: everything up to the last '@' (the userinfo, wherever the '/' or
// '?' that would end an authority fell) is replaced by `***@`, the scheme kept.
export const maskInput = (s) => s.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)?[^]*@/, '$1***@');

// An address as it may be shown: its one spelling with the password PASSWORD_MASK (unchanged without credentials). One
// that does not parse (a hand-edited settings.json) is masked as raw text (maskInput), never shown as it is.
export function maskAddress(address) {
  const p = parseAddress(address);
  return p ? formatAddress(p.auth ? { ...p, auth: { ...p.auth, password: PASSWORD_MASK } } : p) : maskInput(String(address));
}

// What a connection dials, credentials aside: two addresses with one target key reach the same far end.
export const targetKey = (p) => formatAddress({ ...p, auth: null });

const defaultLookup = (name) => dns.lookup(name, { all: true });

// Every address `name` resolves to ([{address, family}]), racing the lookup against `lookupMs`. Rejects with the
// lookup's own error, or with an error whose `timedOut` is true. `lookup(name)` is dns.lookup with {all: true}
// unless injected (tests).
export async function lookupAll(name, { lookup = defaultLookup, lookupMs = TCP_LOOKUP_MS } = {}) {
  let cancel;
  try {
    return await Promise.race([
      lookup(name),
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error(`no answer within ${lookupMs} ms`), { timedOut: true })), lookupMs);
        t.unref?.();
        cancel = () => clearTimeout(t);
      }),
    ]);
  } finally {
    cancel?.();
  }
}
