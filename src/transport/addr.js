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
const URL_RE = /^(wss?):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?(\/.*)?$/i;
const PATH_RE = /^\/(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/; // RFC 3986 path characters only

/**
 * A connection address (docs/transport.md → Connections) → {proto, tls, host, port, path}, or null:
 *   `host:port`                  → proto 'tcp' (parseHostPort; path null)
 *   `ws://host[:port][/path]`    → proto 'ws', tls false, port default 80
 *   `wss://host[:port][/path]`   → proto 'ws', tls true, port default 443
 * The host follows parseHostPort's rules; the path is '/' when absent. Refused: any other scheme, userinfo, a query,
 * a fragment, an empty host, a port outside 1–65535.
 */
export function parseAddress(s) {
  if (typeof s !== 'string') return null;
  const m = URL_RE.exec(s);
  if (!m) {
    const hp = parseHostPort(s);
    return hp && { proto: 'tcp', tls: false, host: hp.host, port: hp.port, path: null };
  }
  const tls = m[1].toLowerCase() === 'wss';
  const path = m[4] ?? '/';
  if (!PATH_RE.test(path)) return null;
  const hp = parseHostPort(`${m[2]}:${m[3] ?? DEFAULT_PORT[tls]}`);
  return hp && { proto: 'ws', tls, host: hp.host, port: hp.port, path };
}

// The one spelling of a parsed address: `host:port` (formatHostPort), or a lowercased ws:// / wss:// with the port
// only when it is not the scheme's default and the path as given.
export function formatAddress({ proto, tls, host, port, path }) {
  if (proto === 'tcp') return formatHostPort(host, port);
  const h = formatHostPort(host, port);
  return `${tls ? 'wss' : 'ws'}://${port === DEFAULT_PORT[tls] ? h.slice(0, h.lastIndexOf(':')) : h}${path}`;
}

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
