import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { maskAddress, maskInput } from '../src/transport/addr.js';
import { validateNetworkConfig } from '../src/transport/network.js';
import { tmpDir } from './helpers.mjs';
import { startHub } from './hubHelpers.mjs';
import { netNode } from './netHelpers.mjs';
import { personal, settle, waitFor } from './tcpHelpers.mjs';
import { gateProxy } from './wsHelpers.mjs';

// A query in ws:// and wss:// connection addresses (src/transport/addr.js, ws.js, connection.js, network.js, engine.js),
// over real loopback sockets: a gate proxy stands in front of a listener or a hub as a code-hub share link does,
// wanting `__hubauth=<token>` in the request line (and stripping it before forwarding).

const SHORT = { redialMinMs: 20, redialMaxMs: 40 };
const closeAll = (t, ...things) => t.after(async () => { for (const x of things) await (x.close ?? x.destroy).call(x); });
const WS = { port: 0, proto: 'ws' };
const TOKEN = 'Tok3n_SECRET-xyz';
const message = (node, inbox, body) => node.engine.messages(inbox).find((m) => m.body === body);
const refusal = (connections, saved) => {
  try { validateNetworkConfig({ connections }, { saved }); } catch (err) { assert.equal(err.code, 'NETWORK_INVALID'); return err.message; }
  return assert.fail(`not refused: ${connections}`);
};

// ---- dialing through a token gate ----

// Invariant: the query reaches the far end on the upgrade request, so a peer behind a token gate (alone, or with Basic
// credentials as well) is reached and messages cross.
test('a token address reaches a listener behind a token gate', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const tokenGate = await gateProxy(t, alice.port(), { token: TOKEN });
  const bothGate = await gateProxy(t, alice.port(), { basic: 'cc:p@ss', token: TOKEN });
  const bob = await netNode('bob', {
    listen: null,
    connections: [`ws://127.0.0.1:${tokenGate.port}/?__hubauth=${TOKEN}`, `ws://cc:p%40ss@127.0.0.1:${bothGate.port}/?__hubauth=${TOKEN}`],
  });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.engine.state().transport.connections.some((c) => c.state === 'up'), 'a connection up through a gate');
  assert.equal(tokenGate.stats.refused + bothGate.stats.refused, 0);
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'through the gate');
  await settle([alice, bob]);
  assert.ok(message(bob, inbox, 'through the gate'));
});

// Invariant (one dial path): the query goes out before the far end says peer or hub, so a hub behind a token gate is
// reached with no hub-specific handling.
test('a token address reaches a hub behind a token gate', async (t) => {
  const { port } = await startHub(t, { proto: 'ws' });
  const gate = await gateProxy(t, port, { token: TOKEN });
  const bob = await netNode('bob', { listen: null, connections: [`ws://127.0.0.1:${gate.port}/?__hubauth=${TOKEN}`] });
  closeAll(t, bob);
  const masked = `ws://127.0.0.1:${gate.port}/?__hubauth=***`;
  await waitFor(() => bob.status(masked)?.state === 'up', 'the hub link up');
  assert.equal(bob.status(masked).kind, 'hub');
});

// Invariant: a gate's 401 for a missing or wrong token is WS_UPGRADE on the connection's row, and neither the row's
// error nor the state carries the token.
test('a missing or wrong token fails as WS_UPGRADE 401 without leaking the token', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const gate = await gateProxy(t, alice.port(), { token: TOKEN });
  const none = `ws://127.0.0.1:${gate.port}/a`;
  const wrong = `ws://127.0.0.1:${gate.port}/b?__hubauth=WrongSECRET`;
  const bob = await netNode('bob', { listen: null, connections: [none, wrong], limits: SHORT });
  closeAll(t, alice, bob);
  await waitFor(() => bob.status(none)?.error && bob.status(maskAddress(wrong))?.error, 'both refusals');
  for (const a of [none, maskAddress(wrong)]) {
    assert.equal(bob.status(a).error.code, 'WS_UPGRADE');
    assert.match(bob.status(a).error.message, /401/);
  }
  assert.ok(!JSON.stringify(bob.engine.state()).includes('WrongSECRET'));
  assert.equal(gate.stats.forwarded, 0);
});

// Invariant: a listener accepts any request target, query included, with no gate in between.
test('a listener accepts a query on the upgrade request directly', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const bob = await netNode('bob', { listen: null, connections: [`ws://127.0.0.1:${alice.port()}/?__hubauth=x&y=1`] });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.engine.state().transport.connections.some((c) => c.state === 'up'), 'the connection up');
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'direct');
  await settle([alice, bob]);
  assert.ok(message(bob, inbox, 'direct'));
});

// ---- masking ----

// Invariant: the query's values live only in settings.json and the upgrade request. Every surface that shows an
// address (connection rows, the directory's presence, the state, the setNetwork reply) shows `?__hubauth=***`, and the
// token appears in none of them.
test('the token is masked in the state, the directory and the setNetwork reply, and kept in settings.json', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const gate = await gateProxy(t, alice.port(), { token: TOKEN });
  const full = `ws://127.0.0.1:${gate.port}/?__hubauth=${TOKEN}`;
  const masked = `ws://127.0.0.1:${gate.port}/?__hubauth=***`;
  const bobDir = tmpDir('code-inbox-net-');
  const bob = await netNode('bob', { dataDir: bobDir, listen: null, connections: [full] });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.status(masked)?.state === 'up', 'the connection up');
  const state = bob.engine.state();
  assert.deepEqual(state.transport.connections.map((c) => c.address), [masked]);
  assert.deepEqual(state.directory.flatMap((d) => d.presence).map((p) => p.address), [masked]);
  assert.ok(!JSON.stringify(state).includes(TOKEN));
  const reply = await bob.engine.setNetwork({ listen: null, connections: [masked] });
  assert.deepEqual(reply.connections, [masked]);
  assert.ok(!JSON.stringify(reply).includes(TOKEN));
  assert.ok(fs.readFileSync(path.join(bobDir, 'settings.json'), 'utf8').includes(TOKEN), 'settings.json holds the full address');
});

// Invariant: a refusal message never carries a query value: a parsed address is named by its mask, an unparseable input
// is echoed with everything that could be a password or a query value hidden, and a partly masked restore names its
// masked form.
test('refusal messages never carry a query value', () => {
  const long = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(30)].join('.');
  const messages = [
    refusal(['wss://h.example/?__hubauth=SECRETTOKEN#f']),
    refusal(['wss://h.example:99999/?__hubauth=SECRETTOKEN']),
    refusal(['wss://h.example/?__hubauth=SECRET TOKEN']),
    refusal(['wss://h.example/?t=SEC@RET#f']),
    refusal(['ws://0.0.0.0/?t=SECRET']),
    refusal(['wss://h.example/?t=SECRET1', 'wss://H.example/?t=SECRET2']),
    refusal([`wss://${long}?t=SECRET${'x'.repeat(256 - 15 - long.length)}`]), // 256 given, 257 normalized (the '/' added)
    refusal(['wss://h.example/?a=***&b=SECRET'], ['wss://h.example/?a=1&b=SECRET']),
  ];
  for (const m of messages) assert.ok(!/SEC|RET/.test(m), m);
  assert.match(messages[5], /listed twice/);
});

// Invariant: no unparseable saved address with a query reaches a surface raw: the state and the boot error show it
// masked and carry no secret.
test('an unparseable saved address with a query is shown masked in the state and the boot error', async (t) => {
  const dataDir = tmpDir('code-inbox-net-');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ transport: { kind: 'network', listen: null, connections: ['wss://h.example:99999/?__hubauth=SECRET', 'wss://h.example/?t=SEC@RET#x'] } }));
  const bob = await netNode('bob', { dataDir, configure: false });
  closeAll(t, bob);
  const state = bob.engine.state();
  assert.equal(state.transport.connections.length, 2);
  assert.equal(state.transport.error?.code, 'NETWORK_INVALID');
  assert.ok(!/SEC|RET/.test(JSON.stringify(state)), JSON.stringify(state.transport));
});

// Invariant: raw text is echoed without any character that could be userinfo or query.
test('maskInput hides every userinfo and query character', () => {
  const cases = [
    ['wss://h/?t=SECRET#x', ['SECRET']],
    ['wss://u:PW@h:99999/?t=SECRET', ['PW', 'SECRET']],
    ['ws://u:PW?q@h/', ['PW', 'q@']],
    ['wss://h/?t=a@SECRET#f', ['SECRET']],
    ['h.example:80?x=SECRET', ['SECRET']],
    ['wss://h/#SECRET', ['SECRET']],
    ['ws://u:PW@h/x', ['PW']],
  ];
  for (const [input, secrets] of cases) {
    const out = maskInput(input);
    for (const s of secrets) assert.ok(!out.includes(s), `${input} → ${out}`);
  }
});

// ---- duplicates and restore ----

// Invariant: two entries for one target (scheme, host, port, path) are a duplicate whatever their queries, as for
// credentials; entries on different paths are not.
test('two addresses that differ only in the query are listed twice', () => {
  for (const pair of [['wss://h.example/?t=1', 'wss://h.example/?t=2'], ['wss://h.example/?t=1', 'wss://h.example/']]) {
    assert.match(refusal(pair), /listed twice/);
  }
  assert.equal(validateNetworkConfig({ connections: ['wss://h.example/x?t=1', 'wss://h.example/?t=1'] }).connections.length, 2);
});

// Invariant (`***` is never a real query value): an entry with a masked password or query value stands for the saved
// connection with the same masked form and takes its real address; anything else with a `***` (other names, a partly
// masked query, a masked password over a clear query, nothing saved) is refused NETWORK_INVALID.
test('a masked query restores the saved connection, or is refused', () => {
  const saved = ['wss://h.example/?__hubauth=real', 'wss://u:pw@g.example/x?t=1&k'];
  const out = validateNetworkConfig({ connections: ['wss://h.example/?__hubauth=***', 'wss://u:***@g.example/x?t=***&***'] }, { saved });
  assert.deepEqual(out.connections, saved);
  for (const a of ['wss://h.example/?other=***', 'wss://h.example/?__hubauth=***&b=1', 'wss://u:***@g.example/x?t=1&k']) {
    assert.throws(() => validateNetworkConfig({ connections: [a] }, { saved }), { code: 'NETWORK_INVALID' }, a);
  }
  assert.throws(() => validateNetworkConfig({ connections: ['wss://h.example/?__hubauth=***'] }), { code: 'NETWORK_INVALID' }, 'nothing saved');
});

// Invariant (the page round-trips what it was shown): re-saving the masked list keeps the token whether the listener
// changes, a connection is added or another is removed, and the dialer stays connected.
test('re-saving the masked connection list keeps the saved token', async (t) => {
  const alice = await netNode('alice', { listen: WS });
  const gate = await gateProxy(t, alice.port(), { token: TOKEN });
  const full = `ws://127.0.0.1:${gate.port}/?__hubauth=${TOKEN}`;
  const other = 'ws://127.0.0.1:9/?k=gone';
  const bob = await netNode('bob', { listen: null, connections: [full, other], limits: SHORT });
  closeAll(t, alice, bob);
  const shown = () => bob.engine.state().transport.connections.map((c) => c.address);
  const saved = () => bob.engine.settings().transport.connections;
  await bob.engine.setNetwork({ listen: { port: 0 }, connections: shown() });
  assert.deepEqual(saved(), [full, other]);
  await bob.engine.setNetwork({ listen: { port: 0 }, connections: [...shown(), '127.0.0.1:1'] });
  assert.deepEqual(saved(), [full, other, '127.0.0.1:1']);
  await bob.engine.setNetwork({ listen: { port: 0 }, connections: shown().filter((a) => !a.includes('k=')) });
  assert.deepEqual(saved(), [full, '127.0.0.1:1']);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  await waitFor(() => bob.status(maskAddress(full))?.state === 'up', 'still connected with the kept token');
});

// Invariant: only a value or bare part that is exactly `***` stands for a saved secret. A `***` after a later `=` or
// inside a longer value is a real value, accepted as given with nothing saved.
test('a query value that merely ends in *** is a real value, not a mask', () => {
  for (const a of ['wss://h.example/?a=foo=***', 'wss://h.example/?a==***', 'wss://h.example/?a=***x']) {
    assert.deepEqual(validateNetworkConfig({ connections: [a] }).connections, [a], a);
  }
  for (const a of ['wss://h.example/?a=***', 'wss://h.example/?***', 'wss://h.example/?a=1&b=***']) {
    assert.throws(() => validateNetworkConfig({ connections: [a] }), { code: 'NETWORK_INVALID' }, a);
  }
});

// Invariant: an unreadable saved address never matches a restore. A saved `wss://h.example/?q=1#f` is unparseable but
// masks to the parseable `wss://h.example/?***`; saving that shown form is refused NETWORK_INVALID with a masked
// message, never a crash, and the saved list is untouched.
test('saving the masked form of an unreadable saved address is refused cleanly', async (t) => {
  const dataDir = tmpDir('code-inbox-net-');
  const bad = 'wss://h.example/?q=1#f';
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ transport: { kind: 'network', listen: null, connections: [bad] } }));
  const bob = await netNode('bob', { dataDir, configure: false });
  closeAll(t, bob);
  const shown = bob.engine.state().transport.connections.map((c) => c.address);
  assert.deepEqual(shown, ['wss://h.example/?***']);
  await assert.rejects(() => bob.engine.setNetwork({ listen: null, connections: shown }), (err) => {
    assert.equal(err.code, 'NETWORK_INVALID');
    assert.ok(!/q=1/.test(err.message), err.message);
    return true;
  });
  assert.ok(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8').includes(bad), 'a refused save changes nothing');
  assert.throws(() => validateNetworkConfig({ connections: shown }, { saved: [bad] }), { code: 'NETWORK_INVALID' });
});
