import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { loadIdentity } from '../src/identity.js';
import { ADDRESS_MAX_CHARS } from '../src/transport/addr.js';
import { TCP_REDIAL_MIN_MS } from '../src/transport/endpoint.js';
import { proofSigner } from '../src/transport/handshake.js';
import { createNetworkEndpoint, validateNetworkConfig } from '../src/transport/network.js';
import { fakeClock, silentLog, tmpDir } from './helpers.mjs';
import { netNode } from './netHelpers.mjs';
import { freePort, memCursors, personal, settle, stubSink, stubView, waitFor } from './tcpHelpers.mjs';

// Network mode over WebSocket (src/transport/ws.js under listener.js and connection.js): the listener's `proto`,
// ws:// and wss:// connections, and how a mismatch fails. Real loopback sockets; no TLS (a wss:// connection gets
// its socket from an injected tlsConnect).

const SHORT = { redialMinMs: 20, redialMaxMs: 40 };
const closeAll = (t, ...things) => t.after(async () => { for (const x of things) await (x.close ?? x.destroy).call(x); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS = { port: 0, proto: 'ws' };
const message = (node, inbox, body) => node.engine.messages(inbox).find((m) => m.body === body);

// ---- settings ----

// Invariant: a listen proto is one of PROTOS (absent or empty: tcp), and connections are host:port, ws:// or wss://,
// each normalized to one spelling (so two spellings of one target are a duplicate) and refused otherwise, the
// normalized form within ADDRESS_MAX_CHARS.
test('network settings take a listen proto and ws:// / wss:// connections, normalized', () => {
  assert.deepEqual(validateNetworkConfig({ listen: { proto: 'ws' } }).listen, { host: '127.0.0.1', port: 47821, proto: 'ws' });
  for (const proto of ['WS', 'http', 'TCP', 5, true]) assert.throws(() => validateNetworkConfig({ listen: { proto } }), { code: 'NETWORK_INVALID' }, String(proto));
  const { connections } = validateNetworkConfig({ connections: ['WS://Peer.Example:80/x', 'wss://Foo.trycloudflare.com:443', 'ws://[::1]:9000', 'h.example:80', 'ws://h.example/', 'wss://H.example?__hubauth=x'] });
  assert.deepEqual(connections, ['ws://peer.example/x', 'wss://foo.trycloudflare.com/', 'ws://[::1]:9000/', 'h.example:80', 'ws://h.example/', 'wss://h.example/?__hubauth=x']);
  for (const pair of [['ws://h.example/', 'WS://H.example:80/'], ['wss://h.example', 'wss://h.example:443/'], ['h.example:5', 'H.EXAMPLE:5']]) {
    assert.throws(() => validateNetworkConfig({ connections: pair }), { code: 'NETWORK_INVALID' }, pair.join(' '));
  }
  for (const a of ['http://h.example/', 'https://h.example/', 'ws://h.example/?', 'ws://u@h.example/', 'ws://h.example/#x', 'ws://0.0.0.0/', 'wss://[::]/', 'ws://h.example:0/']) {
    assert.throws(() => validateNetworkConfig({ connections: [a] }), { code: 'NETWORK_INVALID' }, a);
  }
  const host = (n) => ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(n)].join('.');
  const fits = `ws://${host(58)}`; // normalized with a trailing '/': exactly ADDRESS_MAX_CHARS
  assert.equal(validateNetworkConfig({ connections: [fits] }).connections[0].length, ADDRESS_MAX_CHARS);
  assert.throws(() => validateNetworkConfig({ connections: [`ws://${host(59)}`] }), { code: 'NETWORK_INVALID' }, 'normalized past ADDRESS_MAX_CHARS');
});

// Invariant (the canonical listen form): a tcp listen carries no proto key, given or not, in the saved settings,
// the state and the live listener; a ws listen keeps proto 'ws' through save, a restart and status().listening.
test('a tcp listen has no proto key; a ws listen keeps proto ws through save, reload and listening', async (t) => {
  const tcp = await netNode('tcp', { configure: false });
  closeAll(t, tcp);
  const saved = await tcp.engine.setNetwork({ listen: { port: 0, proto: 'tcp' } });
  assert.equal('proto' in saved.listen, false);
  assert.equal('proto' in saved.listening, false);
  assert.equal('proto' in tcp.engine.settings().transport.listen, false);
  assert.equal('proto' in tcp.transport.stats().listening, false);

  const dataDir = tmpDir('code-inbox-net-');
  const first = await netNode('ws', { dataDir, listen: WS });
  assert.deepEqual([first.engine.settings().transport.listen.proto, first.engine.state().transport.listening.proto], ['ws', 'ws']);
  await first.close();
  const again = await netNode('ws', { dataDir });
  closeAll(t, again);
  assert.equal(again.engine.settings().transport.listen.proto, 'ws');
  assert.equal(again.engine.state().transport.listen.proto, 'ws');
  assert.equal(again.transport.stats().listening.proto, 'ws');
  assert.equal(again.engine.state().transport.listening.proto, 'ws');
});

// ---- end to end ----

// Invariant (the inbox is transport-agnostic): over a ws listener dialed at any path, two installs invite, accept and
// exchange messages both ways, and a message written while the dialer was gone arrives after it reconnects. The
// session is via 'direct' at both ends, so the duplicate rule ranks it as a TCP session.
test('a personal inbox works over a ws listener dialed at any path, and catches up after a reconnect', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const bobDir = tmpDir('code-inbox-net-');
  const address = `ws://127.0.0.1:${alice.port()}/any/path`;
  let bob = await netNode('bob', { dataDir: bobDir, listen: null, connections: [address] });
  closeAll(t, alice);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  assert.deepEqual([bob.sessionsWith(alice.fp).map((s) => s.via), alice.sessionsWith(bob.fp).map((s) => s.via)], [['direct'], ['direct']]);
  assert.equal(bob.status(address).state, 'up');
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'from alice');
  await bob.engine.sendMessage(inbox, 'from bob');
  await settle([alice, bob]);
  assert.ok(message(bob, inbox, 'from alice') && message(alice, inbox, 'from bob'));

  await bob.close();
  await alice.engine.sendMessage(inbox, 'while bob was away');
  bob = await netNode('bob', { dataDir: bobDir });
  closeAll(t, bob);
  await waitFor(async () => { await settle([bob, alice], 1); return !!message(bob, inbox, 'while bob was away'); }, 'the message after the reconnect', 5000);
});

// Invariant: an idle WebSocket session is kept up by the inner pings (every pingMs, both ways): nothing in the
// carriage times it out or needs pings of its own.
test('an idle ws session stays up past idleMs on the inner pings', async (t) => {
  const limits = { pingMs: 30, idleMs: 100 };
  const alice = await netNode('alice', { listen: WS, limits });
  const bob = await netNode('bob', { listen: null, connections: [`ws://127.0.0.1:${alice.port()}/`], limits });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await settle([bob]);
  await waitFor(() => bob.sessionsWith(alice.fp).length === 1, 'the session');
  const before = alice.transport.stats().handshakeFailures;
  await sleep(400);
  assert.equal(bob.sessionsWith(alice.fp).length, 1);
  assert.equal(alice.transport.stats().sessions.length, 1, 'never re-established');
  assert.equal(alice.transport.stats().handshakeFailures, before);
});

// Invariant: re-saving a ws listener on the same port rebinds at once (stop() is synchronous over WebSocket too), and
// the dialer reconnects.
test('re-saving a ws listener on the same port rebinds', async (t) => {
  const port = await freePort();
  const alice = await netNode('alice', { listen: { port, proto: 'ws' } });
  const bob = await netNode('bob', { listen: null, connections: [`ws://127.0.0.1:${port}/`], limits: SHORT });
  closeAll(t, alice, bob);
  await waitFor(() => bob.transport.stats().sessions.length === 1, 'the session');
  assert.deepEqual((await alice.engine.setNetwork({ listen: { port, proto: 'ws' } })).listening, { host: '127.0.0.1', port, proto: 'ws' });
  await waitFor(async () => { await bob.engine.sync(); return bob.transport.stats().sessions.length === 1 && alice.transport.stats().sessions.length === 1; }, 'bob back', 5000);
});

// ---- mismatches ----

// Invariant: a mismatch fails cleanly on the connection's row, never hangs to the handshake deadline: ws:// to a raw
// TCP listener is WS_UPGRADE (its hello is not HTTP), host:port to a ws listener is CONNECTION_PROTOCOL (its 400 is
// not a hello).
test('ws:// to a tcp listener is WS_UPGRADE; host:port to a ws listener is CONNECTION_PROTOCOL', async (t) => {
  const tcp = await netNode('tcp');
  const ws = await netNode('ws', { listen: WS });
  closeAll(t, tcp, ws);
  const a1 = `ws://127.0.0.1:${tcp.port()}/`;
  const a2 = `127.0.0.1:${ws.port()}`;
  const dialer = await netNode('dialer', { listen: null, connections: [a1, a2] });
  closeAll(t, dialer);
  await waitFor(() => dialer.status(a1).error && dialer.status(a2).error, 'both refusals', 2000);
  assert.equal(dialer.status(a1).error.code, 'WS_UPGRADE');
  assert.match(dialer.status(a1).error.message, /does not answer HTTP/);
  assert.equal(dialer.status(a2).error.code, 'CONNECTION_PROTOCOL');
  assert.deepEqual([dialer.status(a1).state, dialer.status(a2).state], ['waiting', 'waiting']);
});

// Invariant: an HTTP answer other than 101 (a tunnel's 502 while its origin is down) is WS_UPGRADE naming the status,
// retried with the connection's backoff.
test('a 502 from a tunnel is WS_UPGRADE and retried with backoff', async (t) => {
  const clock = fakeClock();
  let accepted = 0;
  const srv = net.createServer((s) => { accepted += 1; s.on('error', () => {}); s.on('data', () => s.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const addr = `ws://127.0.0.1:${srv.address().port}/`;
  const identity = await loadIdentity(tmpDir());
  const e = createNetworkEndpoint({ connections: [addr], syncMs: 3_600_000, log: silentLog, now: clock.now, schedule: clock.schedule });
  t.after(() => e.close());
  await e.attach({ identity: proofSigner(identity), view: stubView(), cursors: memCursors() }).start(stubSink());
  await waitFor(() => e.stats().connections[0].error?.code === 'WS_UPGRADE', 'the refusal');
  assert.match(e.stats().connections[0].error.message, /502 Bad Gateway/);
  assert.equal(e.stats().connections[0].state, 'waiting');
  clock.advance(TCP_REDIAL_MIN_MS);
  await waitFor(() => accepted === 2 && e.stats().connections[0].state === 'waiting', 'the retry');
  clock.advance(TCP_REDIAL_MIN_MS);
  await sleep(20);
  assert.equal(accepted, 2, 'the second wait doubles');
});

// ---- wss:// ----

// Invariant (wss:// wiring, no TLS in tests): a wss:// connection opens its socket through tlsConnect with the host,
// the default port 443, SNI for a name and ALPN http/1.1 only; its Host header omits the default port; and the
// WebSocket on the socket it returns (here plain TCP to a ws listener) reaches a ready session.
test('a wss:// connection goes through tlsConnect with SNI and ALPN http/1.1, and reaches ready', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  closeAll(t, alice);
  const calls = [];
  const written = [];
  const tlsConnect = (opts) => {
    calls.push(opts);
    const s = net.connect({ host: '127.0.0.1', port: alice.port() });
    const write = s.write.bind(s);
    s.write = (d, ...rest) => { written.push(String(d)); return write(d, ...rest); };
    return s;
  };
  const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
  const bob = await netNode('bob', { listen: null, connections: ['wss://Peer.Example/inbox'], tlsConnect, lookup });
  closeAll(t, bob);
  await bob.engine.importCard(alice.card());
  await settle([bob]);
  await waitFor(() => bob.sessionsWith(alice.fp).length === 1, 'the session over the injected socket');
  assert.deepEqual(calls[0], { host: 'peer.example', port: 443, servername: 'peer.example', ALPNProtocols: ['http/1.1'] });
  assert.match(written[0], /^GET \/inbox HTTP\/1\.1\r\nHost: peer\.example\r\n/);
  assert.equal(bob.status('wss://peer.example/inbox').state, 'up');
});
