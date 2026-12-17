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
const URL_RE = /^(wss?|wss\+insecure):\/\/(?:([^@/?#\s]*)@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/[^?#]*)?(?:\?([^#]*))?(#.*)?$/i;
const PATH_RE = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/; // RFC 3986 path characters only
const QUERY_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})+$/; // RFC 3986 query characters only, at least one
const USERINFO_RE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/; // RFC 3986 userinfo characters only
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const SECRET_MASK = '***'; // what an address shows in place of its password and of each query value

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
 * A connection address (docs/transport.md → Connections) → {proto, tls, insecure, host, port, path, query, auth}, or null:
 *   `host:port`                          → proto 'tcp' (parseHostPort; path and query null)
 *   `ws://[user:password@]host[:port][/path][?query]`  → proto 'ws', tls false, port default 80
 *   `wss://[user:password@]host[:port][/path][?query]` → proto 'ws', tls true, port default 443
 *   `wss+insecure://…` as wss://, with insecure true: the TLS certificate is not verified (false for every other form)
 * The host follows parseHostPort's rules; the path is '/' when absent (so `wss://host?q` is `wss://host/?q`). `query`
 * is the raw text after '?' (QUERY_RE characters, kept as given), or null without one. `auth` is {user, password}
 * (percent-decoded; see parseUserinfo for what is refused) for an address with credentials, else null (always null for
 * tcp). Refused: any other scheme, userinfo on `host:port`, an empty query, a query outside QUERY_RE, a fragment, an
 * empty host, a port outside 1–65535.
 */
export function parseAddress(s) {
  if (typeof s !== 'string') return null;
  const m = URL_RE.exec(s);
  if (!m) {
    const hp = parseHostPort(s);
    return hp && { proto: 'tcp', tls: false, host: hp.host, port: hp.port, path: null, query: null, auth: null, insecure: false };
  }
  const scheme = m[1].toLowerCase();
  const tls = scheme !== 'ws';
  const insecure = scheme === 'wss+insecure';
  const path = m[5] ?? '/';
  if (!PATH_RE.test(path) || m[7] !== undefined) return null;
  const query = m[6] ?? null;
  if (query !== null && !QUERY_RE.test(query)) return null;
  const auth = m[2] === undefined ? null : parseUserinfo(m[2]);
  if (m[2] !== undefined && !auth) return null;
  const hp = parseHostPort(`${m[3]}:${m[4] ?? DEFAULT_PORT[tls]}`);
  return hp && { proto: 'ws', tls, host: hp.host, port: hp.port, path, query, auth, insecure };
}

// The one spelling of a parsed address: `host:port` (formatHostPort), or a lowercased ws:// / wss:// with the userinfo
// re-encoded, the port only when it is not the scheme's default, and the path and query as given. `insecure` writes
// the scheme wss+insecure://.
export function formatAddress({ proto, tls, insecure = false, host, port, path, query = null, auth = null }) {
  if (proto === 'tcp') return formatHostPort(host, port);
  const h = formatHostPort(host, port);
  const userinfo = auth ? `${encodeUser(auth.user)}:${encodePassword(auth.password)}@` : '';
  return `${tls ? (insecure ? 'wss+insecure' : 'wss') : 'ws'}://${userinfo}${port === DEFAULT_PORT[tls] ? h.slice(0, h.lastIndexOf(':')) : h}${path}${query === null ? '' : `?${query}`}`;
}

// Raw text a human typed, safe to echo in a refusal. Anything that could be a password or a query value is hidden:
//   no '?' or '#': everything up to the last '@' (the userinfo, wherever the '/' that would end an authority fell);
//   a '?' or '#' after the last '@' (or no '@'): that userinfo as above, then the delimiter and `***` in place of the rest;
//   a '?' or '#' before the last '@': userinfo and query cannot be told apart, so nothing after the scheme is kept.
export function maskInput(s) {
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(s)?.[0] ?? '';
  const rest = s.slice(scheme.length);
  const at = rest.lastIndexOf('@');
  const q = rest.search(/[?#]/);
  if (q < 0) return at < 0 ? s : `${scheme}${SECRET_MASK}@${rest.slice(at + 1)}`;
  if (at > q) return `${scheme}${SECRET_MASK}`;
  const head = at < 0 ? rest.slice(0, q) : `${SECRET_MASK}@${rest.slice(at + 1, q)}`;
  return `${scheme}${head}${rest[q]}${SECRET_MASK}`;
}

// A raw query with every value SECRET_MASK: `name=value` → `name=***`, a part without '=' (it may be the secret itself)
// → `***`, an empty part stays empty.
const maskQuery = (q) => q.split('&').map((part) => {
  if (!part) return part;
  const eq = part.indexOf('=');
  return eq < 0 ? SECRET_MASK : `${part.slice(0, eq)}=${SECRET_MASK}`;
}).join('&');

// Whether a parsed address shows a hidden secret: its password or any query value (or bare part) is SECRET_MASK.
export const hidesSecret = (p) => p.auth?.password === SECRET_MASK || (p.query ?? '').split('&').some((part) => part.slice(part.indexOf('=') + 1) === SECRET_MASK);

// An address as it may be shown: its one spelling with the password and every query value SECRET_MASK (unchanged
// without either). One that does not parse (a hand-edited settings.json) is masked as raw text (maskInput), never shown
// as it is.
export function maskAddress(address) {
  const p = parseAddress(address);
  if (!p) return maskInput(String(address));
  return formatAddress({
    ...p,
    auth: p.auth && { ...p.auth, password: SECRET_MASK },
    query: p.query === null ? null : maskQuery(p.query),
  });
}

// What a connection dials, credentials, query and certificate verification aside: two addresses with one target key reach the same far end.
export const targetKey = (p) => formatAddress({ ...p, auth: null, query: null, insecure: false });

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
