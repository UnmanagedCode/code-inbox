import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { loadIdentity } from '../src/identity.js';
import { tmpDir } from './helpers.mjs';
import { HUB_IMPLS, eachHub } from './hubImpls.mjs';
import { rawHubLink } from './hubHelpers.mjs';
import { netNode } from './netHelpers.mjs';
import { personal, settle, waitFor } from './tcpHelpers.mjs';
import { rawWsConnect } from './wsHelpers.mjs';

// Both hubs with --proto ws (src/hub/hub.js, hub-py) over real loopback sockets: the hub link inside WebSocket, as a
// tunnel would front it. Every case runs on the Node and the Python hub (eachHub).

const WS = { proto: 'ws' };
const newIdentity = () => loadIdentity(tmpDir('code-inbox-id-'));
const closeAll = (t, ...things) => t.after(async () => { for (const x of things) await (x.close ?? x.destroy).call(x); });
const of = (frames, t) => frames.filter((f) => f.t === t);
const wsLink = (port, ids) => rawHubLink(port, ids, { connect: rawWsConnect });

// Invariant (the hub is unchanged over WebSocket): links register over ws, every link hears the others in the roster,
// and two installs on a ws:// connection exchange messages through the hub.
eachHub('over ws: links register, the roster flows, and installs exchange messages', async (t, impl) => {
  const { hub, port, addr } = await impl.start(t, WS);
  assert.match(addr, /^ws:\/\/127\.0\.0\.1:\d+\/$/);
  const [a, b] = [await newIdentity(), await newIdentity()];
  const A = await wsLink(port, [a]);
  const B = await wsLink(port, [b]);
  closeAll(t, A, B);
  await waitFor(() => of(A.frames, 'peer').some((f) => f.fp === b.fp) && of(B.frames, 'peer').some((f) => f.fp === a.fp), 'the roster both ways');
  const alice = await netNode('alice', { listen: null, connections: [addr] });
  const bob = await netNode('bob', { listen: null, connections: [addr] });
  closeAll(t, alice, bob);
  await bob.engine.importCard(alice.card());
  await alice.engine.importCard(bob.card());
  await settle([alice, bob]);
  const inbox = await personal(alice, bob);
  await alice.engine.sendMessage(inbox, 'through a ws hub');
  await settle([alice, bob]);
  assert.deepEqual(bob.engine.messages(inbox).map((m) => m.body), ['through a ws hub']);
  assert.deepEqual([alice.status(addr).kind, alice.status(addr).state], ['hub', 'up']);
  assert.equal((await hub.stats()).links, 4);
});

// What the hub at `port` answers `request` before it closes the connection: [the HTTP status, the bytes that follow
// the response head].
async function answer(port, request) {
  const s = net.connect({ host: '127.0.0.1', port });
  let got = Buffer.alloc(0);
  s.on('data', (c) => { got = Buffer.concat([got, c]); });
  s.on('error', () => {});
  await once(s, 'connect');
  s.write(request);
  await once(s, 'close');
  const end = got.indexOf('\r\n\r\n');
  return [Number(/^HTTP\/1\.1 (\d{3}) /.exec(got.toString('latin1'))?.[1] ?? 0), end < 0 ? null : got.subarray(end + 4).toString('hex')];
}

// Invariant: both hubs refuse a request that is not a WebSocket upgrade with the same status (the vectors' 426 for a
// plain GET; 400 for a raw TCP hub client's hello) and close it: nothing follows the refusal's head, so the hub's
// queued hello never reaches a connection that did not upgrade.
test('a plain GET and a raw TCP client get the same refusal from both hubs', async (t) => {
  const statuses = {};
  await eachHubOnce(t, async (impl, st) => {
    const { port } = await impl.start(st, WS);
    statuses[impl.name] = [await answer(port, 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'), await answer(port, Buffer.from('0000004a7b2274223a2268656c6c6f22', 'hex'))];
  });
  for (const [name, got] of Object.entries(statuses)) assert.deepEqual(got, [[426, ''], [400, '']], name);
});

// Runs `fn(impl, st)` for each available hub as a subtest of `t`.
async function eachHubOnce(t, fn) {
  for (const impl of HUB_IMPLS) await t.test(impl.name, { skip: impl.skip }, (st) => fn(impl, st));
}

// Invariant (per-stream back-pressure survives the carriage): toward a receiver that stops reading, the stream pushed
// past its own cap is closed LIMIT on both ends, while another stream under its cap and the receiver's link survive
// and deliver everything once it reads again.
eachHub('over ws: a slow receiver loses only the busy stream, never its link or the other streams', async (t, impl) => {
  const { port, accepted } = await impl.start(t, { ...WS, limits: { writeBufferMax: 8192 } });
  const [r, s1, s2] = [await newIdentity(), await newIdentity(), await newIdentity()];
  const R = await wsLink(port, [r]);
  const S1 = await wsLink(port, [s1]);
  const S2 = await wsLink(port, [s2]);
  closeAll(t, R, S1, S2);
  S1.send({ t: 'open', s: 1, to: r.fp });
  S2.send({ t: 'open', s: 1, to: r.fp });
  const toR = [await R.nextOf('incoming'), await R.nextOf('incoming')];
  await accepted[0].cork();
  const chunk = Buffer.alloc(3000, 'B');
  for (let i = 0; i < 4; i += 1) S1.sendData(1, chunk);
  assert.deepEqual(await S1.nextOf('close'), { t: 'close', s: 1, reason: 'LIMIT' });
  for (let i = 0; i < 2; i += 1) S2.sendData(1, chunk);
  S2.send({ t: 'ping' });
  await S2.nextOf('pong');
  await accepted[0].uncork();
  await waitFor(() => of(R.frames, 'close').length === 1 && of(R.frames, 'data').filter((f) => f.s !== of(R.frames, 'close')[0].s).length === 2, 'the busy stream closed at R and the other stream\'s data');
  assert.equal(of(R.frames, 'close')[0].reason, 'LIMIT');
  assert.ok(toR.some((f) => f.s === of(R.frames, 'close')[0].s));
  assert.deepEqual(of(S2.frames, 'close'), [], 'the other stream stays');
  R.send({ t: 'ping' });
  await R.nextOf('pong');
  assert.equal(R.closed, false, 'the receiver keeps its link');
});
