import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { maskAddress } from '../src/transport/addr.js';
import { validateNetworkConfig } from '../src/transport/network.js';
import { tmpDir } from './helpers.mjs';
import { startHub } from './hubHelpers.mjs';
import { netNode } from './netHelpers.mjs';
import { personal, settle, waitFor } from './tcpHelpers.mjs';

// Credentials in ws:// and wss:// connection addresses (src/transport/addr.js, ws.js, connection.js, network.js,
// engine.js), over real loopback sockets: a Basic-auth proxy stands in front of a listener or a hub as a code-hub
// share would, and answers 401 without the right Authorization header.

const SHORT = { redialMinMs: 20, redialMaxMs: 40 };
const closeAll = (t, ...things) => t.after(async () => { for (const x of things) await (x.close ?? x.destroy).call(x); });
const WS = { port: 0, proto: 'ws' };
const PASSWORD = 'p@ss';
const ENCODED = 'p%40ss'; // as typed in an address
const message = (node, inbox, body) => node.engine.messages(inbox).find((m) => m.body === body);

// A TCP server in front of `targetPort`: it reads each upgrade head and forwards the connection only when the head
// carries `Authorization: Basic base64("cc:p@ss")`; any other gets `401 Unauthorized`. `stats` counts both.
async function authProxy(t, targetPort) {
  const want = `Basic ${Buffer.from(`cc:${PASSWORD}`).toString('base64')}`;
  const stats = { forwarded: 0, refused: 0 };
  const sockets = new Set();
  const srv = net.createServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    let buf = Buffer.alloc(0);
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const auth = /^authorization: (.*)$/im.exec(buf.subarray(0, end).toString('latin1'))?.[1];
      if (auth !== want) {
        stats.refused += 1;
        client.end('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="share"\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      stats.forwarded += 1;
      const up = net.connect({ host: '127.0.0.1', port: targetPort });
      sockets.add(up);
      up.on('error', () => client.destroy());
      client.on('error', () => up.destroy());
      up.write(buf);
      client.pipe(up);
      up.pipe(client);
    };
    client.on('data', onData);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); for (const s of sockets) s.destroy(); });
  return { port: srv.address().port, stats };
}

// ---- dialing through an auth proxy ----

// Invariant: an address's credentials reach the far end as Basic auth on the upgrade request, so a peer behind an auth
// proxy is reached and messages cross; the row shows the address with the password masked.
test('a ws:// address with credentials reaches a listener behind a Basic-auth proxy', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const proxy = await authProxy(t, alice.port());
  const bobDir = tmpDir('code-inbox-net-');
  const bob = await netNode('bob', { dataDir: bobDir, listen: null, connections: [`ws://cc:${ENCODED}@127.0.0.1:${proxy.port}/`] });
  closeAll(t, alice, bob);
  const masked = `ws://cc:***@127.0.0.1:${proxy.port}/`;
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.status(masked)?.state === 'up', 'the connection up through the proxy');
  assert.equal(proxy.stats.refused, 0);
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'through the proxy');
  await settle([alice, bob]);
  assert.ok(message(bob, inbox, 'through the proxy'));
  assert.deepEqual(bob.engine.settings().transport.connections, [`ws://cc:${ENCODED}@127.0.0.1:${proxy.port}/`], 'the saved address keeps the password');
});

// Invariant: a proxy's 401 (no credentials, or wrong ones) is WS_UPGRADE naming the status on the connection's row,
// retried with backoff, and the error never contains the password the address carried.
test('missing or wrong credentials fail as WS_UPGRADE 401 without leaking the password', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const proxy = await authProxy(t, alice.port());
  const none = `ws://127.0.0.1:${proxy.port}/a`; // distinct paths: one target twice is a duplicate
  const wrong = `ws://cc:wrongsecret@127.0.0.1:${proxy.port}/b`;
  const bob = await netNode('bob', { listen: null, connections: [none, wrong], limits: SHORT });
  closeAll(t, alice, bob);
  const maskedWrong = maskAddress(wrong);
  await waitFor(() => bob.status(none)?.error && bob.status(maskedWrong)?.error, 'both refusals');
  for (const a of [none, maskedWrong]) {
    assert.equal(bob.status(a).error.code, 'WS_UPGRADE');
    assert.match(bob.status(a).error.message, /401/);
  }
  assert.ok(!JSON.stringify(bob.engine.state()).includes('wrongsecret'));
  assert.equal(proxy.stats.forwarded, 0);
});

// Invariant (one dial path): a connection is dialed before the far end says peer or hub, so credentials work for a hub
// behind the same proxy with no hub-specific handling; the row's kind is detected as 'hub'.
test('a ws:// address with credentials reaches a hub behind a Basic-auth proxy', async (t) => {
  const { port } = await startHub(t, { proto: 'ws' });
  const proxy = await authProxy(t, port);
  const bob = await netNode('bob', { listen: null, connections: [`ws://cc:${ENCODED}@127.0.0.1:${proxy.port}/`] });
  closeAll(t, bob);
  const masked = `ws://cc:***@127.0.0.1:${proxy.port}/`;
  await waitFor(() => bob.status(masked)?.state === 'up', 'the hub link up');
  assert.equal(bob.status(masked).kind, 'hub');
});

// ---- masking ----

// Invariant: the password lives only in settings.json and the upgrade request. Every surface that shows an address
// (connection rows, the directory's presence, the state, the setNetwork reply) shows the masked form, and the
// password string appears nowhere in them.
test('the password is masked in the state, the directory and the setNetwork reply, and kept in settings.json', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const proxy = await authProxy(t, alice.port());
  const bobDir = tmpDir('code-inbox-net-');
  const full = `ws://cc:${ENCODED}@127.0.0.1:${proxy.port}/`;
  const masked = `ws://cc:***@127.0.0.1:${proxy.port}/`;
  const bob = await netNode('bob', { dataDir: bobDir, listen: null, connections: [full] });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.status(masked)?.state === 'up', 'the connection up');

  const state = bob.engine.state();
  assert.deepEqual(state.transport.connections.map((c) => c.address), [masked]);
  const presence = state.directory.flatMap((d) => d.presence);
  assert.deepEqual(presence.map((p) => p.address), [masked]);
  assert.ok(!JSON.stringify(state).includes(PASSWORD) && !JSON.stringify(state).includes(ENCODED));

  const reply = await bob.engine.setNetwork({ listen: null, connections: [masked] });
  assert.deepEqual(reply.connections, [masked]);
  assert.ok(!JSON.stringify(reply).includes(ENCODED));
  assert.ok(fs.readFileSync(path.join(bobDir, 'settings.json'), 'utf8').includes(full), 'settings.json holds the full address');
  assert.ok(fs.readFileSync(path.join(bobDir, 'settings.json'), 'utf8').includes(ENCODED));
});

// Invariant: with no transport running, the saved list is shown masked as well.
test('the saved connection list is masked while no transport runs', async (t) => {
  const bob = await netNode('bob', { listen: null, connections: ['ws://cc:secretpw@127.0.0.1:9/'] });
  closeAll(t, bob);
  await bob.engine.stop();
  const shown = bob.engine.state().transport.connections;
  assert.ok(shown.every((c) => !c.address.includes('secretpw')), JSON.stringify(shown));
});

// Invariant: a refusal message never carries a password: a parsed address is named by its mask (a normalized form
// past the length limit, a duplicate), and an unparseable input is echoed with its userinfo masked.
test('refusal messages never carry a password', () => {
  const refusals = (connections) => {
    try { validateNetworkConfig({ connections }); } catch (err) { assert.equal(err.code, 'NETWORK_INVALID'); return err.message; }
    return assert.fail(`not refused: ${connections}`);
  };
  const messages = [
    refusals(['ws://cc:secretpw@h.example:99999/']), // port out of range: unparseable
    refusals(['ws://cc:secretpw@h.example:80/é']), // a path that is not RFC 3986
    refusals(['ws://cc:sec/ret@h.example/']), // a raw '/' in the password: the authority would end inside it
    refusals(['ws://cc:secretpw@0.0.0.0/']), // wildcard: names the host only
    refusals(['ws://cc:secretone@h.example/', 'ws://cc:secrettwo@H.example:80/']), // duplicate once credential-free
    refusals([`ws://cc:secretpw@${['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(47)].join('.')}`]), // 256 given, 257 normalized
  ];
  for (const m of messages) assert.ok(!/sec|ret@/.test(m), m);
  assert.match(messages[4], /listed twice/);
  assert.match(messages[5], /longer than/);
});

// Invariant: no unparseable saved address reaches a surface raw. A settings.json edited by hand can hold one; the state
// and the boot error show it masked (maskInput) and never carry the password.
test('an unparseable saved address is shown masked in the state and the boot error', async (t) => {
  const dataDir = tmpDir('code-inbox-net-');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ transport: { kind: 'network', listen: null, connections: ['ws://u:secret@h.example:99999/', 'ws://u:sec/ret@h.example/'] } }));
  const bob = await netNode('bob', { dataDir, configure: false });
  closeAll(t, bob);
  const state = bob.engine.state();
  assert.deepEqual(state.transport.connections.length, 2);
  assert.equal(state.transport.error?.code, 'NETWORK_INVALID');
  assert.ok(!/secret|sec\/|ret@/.test(JSON.stringify(state)), JSON.stringify(state.transport));
});

// ---- saving a masked list ----

// Invariant: two entries for one target (same scheme, host, port and path) are a duplicate whatever their credentials:
// they would dial the same far end.
test('two addresses that differ only in credentials are listed twice', () => {
  assert.throws(() => validateNetworkConfig({ connections: ['ws://a:x@h.example/', 'ws://b:y@h.example/'] }), { code: 'NETWORK_INVALID', message: /listed twice/ });
  assert.throws(() => validateNetworkConfig({ connections: ['ws://a:x@h.example/', 'ws://h.example/'] }), { code: 'NETWORK_INVALID', message: /listed twice/ });
  assert.equal(validateNetworkConfig({ connections: ['ws://a:x@h.example/', 'ws://a:x@h.example/other'] }).connections.length, 2);
});

// Invariant (`***` is never a real password): an entry whose password is `***` stands for the saved connection with
// the same masked form and takes its real address; with no such saved connection it is refused NETWORK_INVALID.
test('an entry with password *** restores the matching saved connection, or is refused', () => {
  const saved = ['ws://cc:real%40pw@h.example/', 'wss://dd:other@g.example:8443/x'];
  const out = validateNetworkConfig({ connections: ['ws://cc:***@h.example/', 'wss://dd:***@g.example:8443/x', 'plain.example:5'] }, { saved });
  assert.deepEqual(out.connections, [...saved, 'plain.example:5']);
  for (const a of ['ws://cc:***@h.example/other', 'ws://ee:***@h.example/', 'ws://cc:***@h.example:81/']) {
    assert.throws(() => validateNetworkConfig({ connections: [a] }, { saved }), { code: 'NETWORK_INVALID' }, a);
  }
  assert.throws(() => validateNetworkConfig({ connections: ['ws://cc:***@h.example/'] }), { code: 'NETWORK_INVALID' }, 'nothing saved');
});

// Invariant (the page round-trips what it was shown): re-saving the masked list keeps each saved password, whether the
// listener changes, a connection is added or another is removed; the dialer still connects and a `***` entry that
// matches nothing is refused with the saved list unchanged.
test('re-saving the masked connection list keeps the saved passwords', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const proxy = await authProxy(t, alice.port());
  const full = `ws://cc:${ENCODED}@127.0.0.1:${proxy.port}/`;
  const bob = await netNode('bob', { listen: null, connections: [full, 'ws://zz:gone@127.0.0.1:9/'], limits: SHORT });
  closeAll(t, alice, bob);
  const shown = () => bob.engine.state().transport.connections.map((c) => c.address);
  const saved = () => bob.engine.settings().transport.connections;
  assert.deepEqual(shown(), [maskAddress(full), 'ws://zz:***@127.0.0.1:9/']);

  await bob.engine.setNetwork({ listen: { port: 0 }, connections: shown() }); // a listener change
  assert.deepEqual(saved(), [full, 'ws://zz:gone@127.0.0.1:9/']);
  await bob.engine.setNetwork({ listen: { port: 0 }, connections: [...shown(), '127.0.0.1:1'] }); // an addition
  assert.deepEqual(saved(), [full, 'ws://zz:gone@127.0.0.1:9/', '127.0.0.1:1']);
  await bob.engine.setNetwork({ listen: { port: 0 }, connections: shown().filter((a) => !a.includes('zz:')) }); // a removal
  assert.deepEqual(saved(), [full, '127.0.0.1:1']);

  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.status(maskAddress(full))?.state === 'up', 'still connected with the kept password');

  await assert.rejects(() => bob.engine.setNetwork({ listen: null, connections: [`ws://cc:***@127.0.0.1:${proxy.port}/other`] }), { code: 'NETWORK_INVALID' });
  assert.deepEqual(saved(), [full, '127.0.0.1:1'], 'a refused save changes nothing');
});
