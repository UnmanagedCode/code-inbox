import net from 'node:net';
import tls from 'node:tls';
import { CodedError } from '../errors.js';
import { ADDRESS_MAX_CHARS, PROTOS, TCP_LOOKUP_MS, formatAddress, hidesSecret, isHost, isWildcardHost, lookupAll, maskAddress, maskInput, parseAddress, targetKey } from './addr.js';
import { connectionLink } from './connection.js';
import { createEndpoint } from './endpoint.js';
import { listenerLink } from './listener.js';

// Network mode (docs/transport.md → Network endpoint): the endpoint core with an optional listener and any number
// of user-configured connections. A connection is an address and nothing else; the far end may be a peer's
// listener or a hub, told apart by its hello.

export const TCP_DEFAULT_PORT = 47821;
export const CONNECTIONS_MAX = 32;

const refuse = (why) => { throw new CodedError('NETWORK_INVALID', why); };
const given = (v) => v !== undefined && v !== null && v !== '';

// Normalizes the network settings a human saves, or refuses NETWORK_INVALID. Pure.
//   listen: null (no listener) or {host, port, proto}: host an IP literal or hostname, default 127.0.0.1, a wildcard
//           allowed; port 0–65535, default TCP_DEFAULT_PORT (0 = ephemeral); proto one of PROTOS, default 'tcp'.
//           Normalized without `proto` when it is 'tcp' (read it with addr.js's listenProto). Absent = null.
//   connections: at most CONNECTIONS_MAX addresses (parseAddress: `host:port`, `ws://…`, `wss://…` or `wss+insecure://…`, the URL forms
//           with optional `user:password@` and `?query`; host not a wildcard literal), at most ADDRESS_MAX_CHARS given
//           and normalized (formatAddress), distinct once normalized, credential-, query- and verification-free (addr.js
//           targetKey: `wss://h/` and `wss+insecure://h/` are one target).
//           Absent = []. An entry whose password or any query value is SECRET_MASK stands for the `saved` connection
//           (full addresses) with the same masked form (the certificate-verification flag aside) and is replaced by its
//           secrets, keeping the given entry's flag; with none it is refused. No refusal
//           message carries a password or a query value.
export function validateNetworkConfig(input, { saved = [] } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse('the network settings must be an object');
  const { listen: l, connections: c } = input;
  let listen = null;
  if (l !== undefined && l !== null) {
    if (typeof l !== 'object' || Array.isArray(l)) refuse('listen must be null or an object {host, port, proto}');
    const host = given(l.host) ? l.host : '127.0.0.1';
    if (!isHost(host)) refuse('the listen host must be an IP address or a hostname');
    const port = given(l.port) ? l.port : TCP_DEFAULT_PORT;
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) refuse('the listen port must be an integer 0–65535');
    const proto = given(l.proto) ? l.proto : 'tcp';
    if (!PROTOS.includes(proto)) refuse(`the listen proto must be ${PROTOS.join(' or ')}`);
    listen = proto === 'tcp' ? { host, port } : { host, port, proto };
  }
  const list = c === undefined || c === null ? [] : c;
  if (!Array.isArray(list) || list.length > CONNECTIONS_MAX) refuse(`connections must be an array of at most ${CONNECTIONS_MAX} addresses`);
  const connections = list.map((a) => {
    if (typeof a !== 'string' || a.length > ADDRESS_MAX_CHARS) refuse(`a connection must be an address string of at most ${ADDRESS_MAX_CHARS} characters`);
    let p = parseAddress(a.trim());
    if (!p) refuse(`${JSON.stringify(maskInput(a).slice(0, 80))} is not host:port, ws://[user:password@]host[:port][/path][?query] or wss://[user:password@]host[:port][/path][?query] with a port 1–65535`);
    if (hidesSecret(p)) {
      const masked = formatAddress(p);
      const match = saved.find((s) => { // an unreadable one masks to text that may parse
        const q = parseAddress(s);
        return q !== null && maskAddress(formatAddress({ ...q, insecure: p.insecure })) === masked;
      });
      if (!match) refuse(`${JSON.stringify(maskAddress(masked).slice(0, 80))} shows a saved connection's hidden password or query value, but no saved connection matches: give it in full`);
      p = { ...parseAddress(match), insecure: p.insecure };
    }
    if (isWildcardHost(p.host)) refuse(`${p.host} is every interface, not an address to connect to`);
    const address = formatAddress(p);
    if (address.length > ADDRESS_MAX_CHARS) refuse(`${JSON.stringify(maskAddress(address).slice(0, 80))} is longer than ${ADDRESS_MAX_CHARS} characters`);
    return address;
  });
  const keys = connections.map((a) => targetKey(parseAddress(a)));
  const dup = connections.find((a, i) => keys.indexOf(keys[i]) !== i);
  if (dup) refuse(`${maskAddress(dup)} is listed twice`);
  return { listen, connections };
}

// validateNetworkConfig, then DNS for every non-literal host: a listen host must resolve within `lookupMs`
// (TCP_LOOKUP_MS), on a save and at boot. A connection host that resolves to a wildcard is refused; one that does
// not resolve (or not in time) is refused only with `mustResolve` (a save): at boot it may be unreachable for now,
// and the connection keeps retrying. Refuses NETWORK_INVALID; resolves the normalized config. Runs outside the
// engine lock. `lookup(name)` → [{address, family}] is dns.lookup with {all: true} unless injected (tests). `saved`
// is validateNetworkConfig's.
export async function resolveNetworkConfig(input, { lookup, lookupMs = TCP_LOOKUP_MS, mustResolve = true, saved } = {}) {
  const cfg = validateNetworkConfig(input, { saved });
  const resolve = async (name, what, required) => {
    if (net.isIP(name) !== 0) return null;
    try {
      return await lookupAll(name, { lookup, lookupMs });
    } catch (err) {
      if (!required) return null;
      return refuse(err.timedOut ? `${what} ${name}: the lookup timed out (${err.message})` : `${what} ${name} does not resolve (${err.code ?? err.message})`);
    }
  };
  if (cfg.listen) await resolve(cfg.listen.host, 'the listen host', true);
  await Promise.all(cfg.connections.map(async (a) => {
    const { host } = parseAddress(a);
    const addrs = await resolve(host, 'the connection host', mustResolve);
    const wild = addrs?.find((x) => isWildcardHost(x.address));
    if (wild) refuse(`the connection host ${host} resolves to ${wild.address}, every interface: name an address`);
  }));
  return cfg;
}

/**
 * The endpoint for one network config: the listener (when `listen` is set) and one link per connection, in order.
 * `connect(opts)` opens a connection's socket (net.connect), `tlsConnect(opts)` a `wss://` connection's (tls.connect)
 * and `createServer` builds the listener (net.createServer); tests inject them. → {attach(binding), stats(), close()}.
 */
export function createNetworkEndpoint({ listen = null, connections = [], connect = net.connect, tlsConnect = tls.connect, createServer = net.createServer, ...opts }) {
  const makeLinks = (core) => [
    ...(listen ? [listenerLink({ host: listen.host ?? '127.0.0.1', port: listen.port ?? TCP_DEFAULT_PORT, proto: listen.proto, createServer })(core)] : []),
    ...connections.map((address) => connectionLink({ address, connect, tlsConnect })(core)),
  ];
  return createEndpoint({ ...opts, makeLinks });
}

// One install, one endpoint: what production uses.
export function createNetwork({ identity, view, cursors, ...opts }) {
  return createNetworkEndpoint(opts).attach({ identity, view, cursors });
}
