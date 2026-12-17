import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { maskAddress } from '../src/transport/addr.js';
import { validateNetworkConfig } from '../src/transport/network.js';
import { startHub } from './hubHelpers.mjs';
import { netNode } from './netHelpers.mjs';
import { personal, settle, waitFor } from './tcpHelpers.mjs';
import { selfSignedCert, tlsFront, tlsReply } from './tlsHelpers.mjs';

// Turning TLS certificate verification off per wss:// connection (the `wss+insecure://` scheme: src/transport/addr.js,
// network.js, connection.js), over real loopback sockets: a TLS front end with a self-signed certificate stands in
// front of a ws listener or hub, as a private TLS proxy does.

const SHORT = { redialMinMs: 20, redialMaxMs: 40 };
const closeAll = (t, ...things) => t.after(async () => { for (const x of things) await (x.close ?? x.destroy).call(x); });
const WS = { port: 0, proto: 'ws' };
const message = (node, inbox, body) => node.engine.messages(inbox).find((m) => m.body === body);
const refusal = (connections, saved) => {
  try { validateNetworkConfig({ connections }, { saved }); } catch (err) { assert.equal(err.code, 'NETWORK_INVALID'); return err.message; }
  return assert.fail(`not refused: ${connections}`);
};
const rowError = (node, address) => node.status(address)?.error;

// ---- dialing ----

// Invariant: by default a wss:// connection verifies the far end: a self-signed certificate fails the connection with
// TLS_UNTRUSTED, whose message gives Node's reason and names the option that turns verification off, and no session forms.
test('a self-signed certificate fails a wss:// connection as TLS_UNTRUSTED naming the option', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const front = await tlsFront(t, alice.port(), selfSignedCert({ ips: ['127.0.0.1'] }));
  const address = `wss://127.0.0.1:${front.port}/`;
  const bob = await netNode('bob', { listen: null, connections: [address], limits: SHORT });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await waitFor(() => rowError(bob, address), 'the failed attempt');
  const err = rowError(bob, address);
  assert.equal(err.code, 'TLS_UNTRUSTED');
  assert.match(err.message, /DEPTH_ZERO_SELF_SIGNED_CERT/);
  assert.match(err.message, /wss\+insecure:\/\//);
  assert.equal(bob.sessionsWith(alice.fp).length, 0);
});

// Invariant: the same far end through `wss+insecure://` is reached, and messages cross both ways through it.
test('a wss+insecure:// connection reaches a self-signed far end end to end', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const front = await tlsFront(t, alice.port(), selfSignedCert({ ips: ['127.0.0.1'] }));
  const address = `wss+insecure://127.0.0.1:${front.port}/`;
  const bob = await netNode('bob', { listen: null, connections: [address] });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.status(address)?.state === 'up', 'the connection up');
  assert.equal(bob.status(address).error, null);
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'over unverified tls');
  await bob.engine.sendMessage(inbox, 'and back');
  await settle([alice, bob]);
  assert.ok(message(bob, inbox, 'over unverified tls'));
  assert.ok(message(alice, inbox, 'and back'));
});

// Invariant (one dial path): the setting needs no hub-specific handling: behind a self-signed front a hub link fails
// verified as TLS_UNTRUSTED and registers once verification is off.
test('a hub behind a self-signed TLS front: verified fails, wss+insecure:// registers', async (t) => {
  const { port } = await startHub(t, { proto: 'ws' });
  const front = await tlsFront(t, port, selfSignedCert({ ips: ['127.0.0.1'] }));
  const verified = `wss://127.0.0.1:${front.port}/`;
  const insecure = `wss+insecure://127.0.0.1:${front.port}/`;
  const strict = await netNode('strict', { listen: null, connections: [verified], limits: SHORT });
  const loose = await netNode('loose', { listen: null, connections: [insecure] });
  closeAll(t, strict, loose);
  await waitFor(() => rowError(strict, verified), 'the verified failure');
  assert.equal(rowError(strict, verified).code, 'TLS_UNTRUSTED');
  await waitFor(() => loose.status(insecure)?.state === 'up', 'the hub link up');
  assert.equal(loose.status(insecure).kind, 'hub');
});

// Invariant: the failure above is about trust and nothing else: with the certificate trusted (an injected `ca`) the
// verified connection reaches up.
test('a verified wss:// connection reaches a far end whose certificate is trusted', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const pair = selfSignedCert({ ips: ['127.0.0.1'] });
  const front = await tlsFront(t, alice.port(), pair);
  const address = `wss://127.0.0.1:${front.port}/`;
  const bob = await netNode('bob', { listen: null, connections: [address], tlsConnect: (o) => tls.connect({ ...o, ca: pair.cert }) });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await waitFor(() => bob.status(address)?.state === 'up', 'the verified connection up');
});

// Invariant: hostname verification is part of what verification off skips: a trusted certificate that does not name the
// host fails as TLS_UNTRUSTED (ERR_TLS_CERT_ALTNAME_INVALID in the message), and the insecure form reaches up.
test('a certificate for another name fails verified and passes insecure', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const pair = selfSignedCert({ dns: ['other.example'] });
  const front = await tlsFront(t, alice.port(), pair);
  const trusting = (o) => tls.connect({ ...o, ca: pair.cert });
  const verified = `wss://127.0.0.1:${front.port}/`;
  const insecure = `wss+insecure://127.0.0.1:${front.port}/`;
  const strict = await netNode('strict', { listen: null, connections: [verified], tlsConnect: trusting, limits: SHORT });
  const loose = await netNode('loose', { listen: null, connections: [insecure], tlsConnect: trusting });
  closeAll(t, alice, strict, loose);
  await strict.engine.importCard(alice.card());
  await loose.engine.importCard(alice.card());
  await waitFor(() => rowError(strict, verified), 'the hostname failure');
  assert.equal(rowError(strict, verified).code, 'TLS_UNTRUSTED');
  assert.match(rowError(strict, verified).message, /ERR_TLS_CERT_ALTNAME_INVALID/);
  await waitFor(() => loose.status(insecure)?.state === 'up', 'the insecure connection up');
});

// Invariant: only certificate failures are TLS_UNTRUSTED: a wss:// dial at a far end that does not speak TLS keeps the
// socket's own error code (EPROTO: the TLS stack's protocol error).
test('a far end that does not speak TLS keeps its own error code', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const address = `wss://127.0.0.1:${alice.port()}/`;
  const bob = await netNode('bob', { listen: null, connections: [address], limits: SHORT });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await waitFor(() => rowError(bob, address), 'the failed attempt');
  assert.equal(rowError(bob, address).code, 'EPROTO');
});

// Invariant: with verification off, Node still sets authorizationError on the socket (the certificate does not verify),
// but that is not why a later failure happened: a self-signed far end that refuses the upgrade (401) or closes before
// its hello keeps the code that failure has (WS_UPGRADE, CONNECTION_PROTOCOL), never TLS_UNTRUSTED.
test('a failure after unverified TLS keeps its own code, not TLS_UNTRUSTED', async (t) => {
  const pair = selfSignedCert({ ips: ['127.0.0.1'] });
  const refusing = await tlsReply(t, pair, 'HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
  const closing = await tlsReply(t, pair, 'upgrade-then-close');
  const unauthorized = `wss+insecure://127.0.0.1:${refusing.port}/`;
  const silent = `wss+insecure://127.0.0.1:${closing.port}/`;
  const bob = await netNode('bob', { listen: null, connections: [unauthorized, silent], limits: SHORT });
  closeAll(t, bob);
  await waitFor(() => rowError(bob, unauthorized) && rowError(bob, silent), 'both failures');
  assert.equal(rowError(bob, unauthorized).code, 'WS_UPGRADE');
  assert.match(rowError(bob, unauthorized).message, /401/);
  assert.equal(rowError(bob, silent).code, 'CONNECTION_PROTOCOL');
});

// Invariant (wiring): rejectUnauthorized: false goes to tlsConnect for a wss+insecure:// connection and only for it
// (the verified wiring is pinned by wsNetwork.test.mjs); SNI, ALPN and the default port 443 are as for wss://.
test('a wss+insecure:// connection passes rejectUnauthorized: false to tlsConnect', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  closeAll(t, alice);
  const calls = [];
  const tlsConnect = (opts) => { calls.push(opts); return net.connect({ host: '127.0.0.1', port: alice.port() }); };
  const lookup = async () => [{ address: '127.0.0.1', family: 4 }];
  const bob = await netNode('bob', { listen: null, connections: ['wss+insecure://Peer.Example/'], tlsConnect, lookup });
  closeAll(t, bob);
  await bob.engine.importCard(alice.card());
  await waitFor(() => bob.status('wss+insecure://peer.example/')?.state === 'up', 'the connection up');
  assert.deepEqual(calls[0], { host: 'peer.example', port: 443, servername: 'peer.example', ALPNProtocols: ['http/1.1'], rejectUnauthorized: false });
});

// ---- settings ----

// Invariant: the scheme is read case-insensitively and normalized lowercase with its default port elided; a plain ws://
// (no TLS to verify) or any other scheme with +insecure is refused; the flag does not make a second target (a connection
// listed both ways is a duplicate).
test('wss+insecure:// is normalized, refused on other schemes and not a second target', () => {
  assert.deepEqual(validateNetworkConfig({ connections: ['WSS+INSECURE://H.example:443'] }).connections, ['wss+insecure://h.example/']);
  assert.deepEqual(validateNetworkConfig({ connections: ['wss+insecure://h.example:8443/x?t=1'] }).connections, ['wss+insecure://h.example:8443/x?t=1']);
  for (const a of ['ws+insecure://h.example/', 'https+insecure://h.example/', 'wss+insecure:h.example', 'wss+insecure+insecure://h.example/']) refusal([a]);
  assert.match(refusal(['wss://h.example/', 'wss+insecure://h.example/']), /listed twice/);
});

// Invariant: the flag is not a secret: a mask keeps the scheme and hides only the password and query values.
test('masking keeps the wss+insecure:// scheme', () => {
  assert.equal(maskAddress('wss+insecure://u:pw@h.example/?t=tok'), 'wss+insecure://u:***@h.example/?t=***');
});

// Invariant: a masked entry restores its saved secrets across a flag flip in either direction, taking the flag from the
// entry as given (so the UI can switch verification without asking for the password again); no refusal message carries
// a secret.
test('a masked entry restores its secrets across a flag flip', () => {
  const restore = (given, saved) => validateNetworkConfig({ connections: [given] }, { saved: [saved] }).connections[0];
  assert.equal(restore('wss+insecure://u:***@h.example/?t=***', 'wss://u:pw@h.example/?t=tok'), 'wss+insecure://u:pw@h.example/?t=tok');
  assert.equal(restore('wss://u:***@h.example/?t=***', 'wss+insecure://u:pw@h.example/?t=tok'), 'wss://u:pw@h.example/?t=tok');
  assert.equal(restore('wss+insecure://u:***@h.example/?t=***', 'wss+insecure://u:pw@h.example/?t=tok'), 'wss+insecure://u:pw@h.example/?t=tok');
  const m = refusal(['wss+insecure://u:***@other.example/?t=***'], ['wss://u:SECRETPW@h.example/?t=SECRETTOK']);
  assert.ok(!/SECRET/.test(m), m);
  assert.ok(!/SECRET/.test(refusal(['wss+insecure://u:SECRETPW@h.example/?t=SECRETTOK#f'])));
});
