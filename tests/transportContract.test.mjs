import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createEngine } from '../src/engine.js';
import { CodedError } from '../src/errors.js';
import { loadIdentity } from '../src/identity.js';
import { createStore } from '../src/store.js';
import { assertTransport, routeKey } from '../src/transport/index.js';
import { createFileShare } from '../src/transport/fileShare.js';
import { createHub } from '../src/hub/hub.js';
import { proofSigner } from '../src/transport/handshake.js';
import { createNetwork } from '../src/transport/network.js';
import { silentLog, tmpDir } from './helpers.mjs';

// One contract, run against every Transport implementation: it proves the engine works through the interface
// alone. Each implementation provides makeTransport(identity, shareDir, view, store, config) and configure(engine,
// shareDir, i, nodes) (node i, after nodes 0..i-1), and optionally setup() / teardown() around a network (a loopback
// hub). A transport without a directory (`directory: false`) bootstraps the way humans do: every node after the first
// imports node 0's contact card (identity only); routes come from the network settings:
//   direct: node 0 listens; every later node has a connection to node 0's listener;
//   hub:    every node has one connection to a loopback hub;
//   mixed:  node 0 listens and connects to the hub; every later node connects to node 0's listener and the hub.

// An in-memory push transport: records reach online peers' sinks immediately; a send to an offline peer comes back
// `pending`, and when the peer comes online every other transport's sink hears peerOnline(fp). Directory records
// go to every online peer (it stands in for a directory-capable push transport).
// A real push transport never waits for the recipient's ingest: its send only writes a frame. This fake awaits it, so
// a test sees a record arrive as soon as its send returns, except toward an install that is itself inside a send:
// that install holds its engine lock while it waits, so awaiting its ingest would deadlock (an owner admitting the
// invitee whose acceptance it is ingesting writes a member record back to that invitee). Such a delivery is queued,
// and sync() awaits every queued delivery.
// Files: a node serves its offers' local paths while it is online; a fetch from an offline node waits (FILE_WAITING),
// one from an online node that does not offer the file is refused (FILE_ABSENT).
function memoryHub() {
  const nodes = new Map(); // fp → {sink, online, interest:Set<routeKey>, offers: Map<routeKey|msg, Offer>}
  const sending = new Map(); // fp → how many of its sends are in progress
  const queued = new Set(); // deliveries not awaited by their send
  const deliver = (node, route, writer, bytes) => (node.online && node.sink && (route.kind === 'directory' || node.interest.has(routeKey(route)))
    ? node.sink.record({ route, writer, bytes }) : null);
  return {
    setOnline(fp, online) {
      nodes.get(fp).online = online;
      if (online) for (const [other, n] of nodes) if (other !== fp && n.online) n.sink.peerOnline(fp);
    },
    makeTransport(identity) {
      const node = { sink: null, online: true, interest: new Set(), offers: new Map() };
      nodes.set(identity.fp, node);
      return {
        capabilities: { directory: true, push: true, pull: false },
        async start(sink) { node.sink = sink; },
        setAnnounce() {},
        setInterest(routes) { node.interest = new Set(routes.map(routeKey)); },
        async send(bytes, { route, to }) {
          const delivered = [];
          const pending = [];
          const targets = route.kind === 'directory' ? [...nodes.keys()].filter((fp) => fp !== identity.fp) : to;
          sending.set(identity.fp, (sending.get(identity.fp) ?? 0) + 1);
          try {
            for (const fp of targets) {
              const n = nodes.get(fp);
              if (!n?.online) { pending.push(fp); continue; }
              if (sending.get(fp)) {
                const p = Promise.resolve(deliver(n, route, identity.fp, bytes)).finally(() => queued.delete(p));
                queued.add(p);
              } else await deliver(n, route, identity.fp, bytes);
              delivered.push(fp);
            }
          } finally {
            sending.set(identity.fp, sending.get(identity.fp) - 1);
          }
          return { delivered: delivered.filter((fp) => to.includes(fp)), pending: pending.filter((fp) => to.includes(fp)) };
        },
        async sync() { while (queued.size) await Promise.allSettled([...queued]); },
        async stop() { node.online = false; },
        setOffers(offers) { node.offers = new Map(offers.map((o) => [`${routeKey(o.route)}|${o.msg}`, o])); },
        publishing: () => ({}),
        async *fetchFile({ route, from, msg, sha256, size, offset }) {
          const n = nodes.get(from);
          if (!n?.online) throw new CodedError('FILE_WAITING', 'the sender is offline');
          const o = n.offers.get(`${routeKey(route)}|${msg}`);
          if (!o || o.sha256 !== sha256 || o.size !== size) throw new CodedError('FILE_ABSENT', 'the sender does not offer it');
          const bytes = await fs.promises.readFile(o.path);
          for (let pos = offset; pos < size; pos += 4096) yield bytes.subarray(pos, Math.min(size, pos + 4096));
        },
      };
    },
  };
}

const useShare = (engine, shareDir) => engine.setShare(shareDir);
const networkTransport = (identity, _shareDir, view, store, config) => createNetwork({
  listen: config.listen ?? null, connections: config.connections ?? [], identity: proofSigner(identity), view,
  cursors: { load: store.loadPullCursors, save: store.savePullCursors }, syncMs: 3_600_000, log: silentLog,
});
const listenerOf = (node) => `127.0.0.1:${node.transport.stats().listening.port}`;
// A loopback hub around the network, for the implementations that use one.
const withHub = (configure, proto = 'tcp') => () => {
  const at = { hub: null, addr: null };
  return {
    async setup() {
      at.hub = createHub({ port: 0, proto });
      const { port } = await at.hub.listen();
      at.addr = proto === 'ws' ? `ws://127.0.0.1:${port}/` : `127.0.0.1:${port}`;
    },
    teardown: () => at.hub.close(),
    makeTransport: networkTransport,
    configure: (engine, _shareDir, i, nodes) => configure(engine, i, nodes, at.addr),
  };
};
const IMPLEMENTATIONS = {
  fileShare: () => ({ makeTransport: (identity, shareDir, _view, store) => createFileShare({ shareDir, dataDir: store.dataDir, selfFp: identity.fp, pollMs: 3_600_000, log: silentLog }), configure: useShare }),
  memoryPush: () => { const hub = memoryHub(); return { makeTransport: (identity) => hub.makeTransport(identity), configure: useShare, hub }; },
  direct: () => ({
    makeTransport: networkTransport,
    configure: (engine, _shareDir, i, nodes) => engine.setNetwork(i === 0 ? { listen: { port: 0 } } : { listen: null, connections: [listenerOf(nodes[0])] }),
  }),
  // The same over WebSocket: a ws listener dialed at a ws:// address.
  'direct-ws': () => ({
    makeTransport: networkTransport,
    configure: (engine, _shareDir, i, nodes) => engine.setNetwork(i === 0 ? { listen: { port: 0, proto: 'ws' } } : { listen: null, connections: [`ws://${listenerOf(nodes[0])}/`] }),
  }),
  hub: withHub((engine, _i, _nodes, hub) => engine.setNetwork({ listen: null, connections: [hub] })),
  // The same through a hub that speaks WebSocket (--proto ws), reached at its ws:// address.
  'hub-ws': withHub((engine, _i, _nodes, hub) => engine.setNetwork({ listen: null, connections: [hub] }), 'ws'),
  mixed: withHub((engine, i, nodes, hub) => engine.setNetwork(i === 0 ? { listen: { port: 0 }, connections: [hub] } : { listen: null, connections: [listenerOf(nodes[0]), hub] })),
};

async function network(impl, names) {
  const net = IMPLEMENTATIONS[impl]();
  await net.setup?.();
  const shareDir = tmpDir('code-inbox-share-');
  const nodes = [];
  for (const name of names) {
    const dataDir = tmpDir('code-inbox-data-');
    const store = createStore(dataDir, { log: silentLog });
    await store.load();
    const identity = await loadIdentity(dataDir);
    // `offered`: every record the transport hands the engine's sink, before the engine judges it.
    const node = { name, fp: identity.fp, store, transport: null, offered: [] };
    node.engine = createEngine({
      store, identity, log: silentLog,
      makeTransport: (config, view) => {
        const t = net.makeTransport(identity, shareDir, view, store, config);
        const start = t.start;
        t.start = (sink) => start.call(t, { ...sink, record: (i) => { node.offered.push(i); return sink.record(i); } });
        node.transport = t;
        return t;
      },
    });
    await node.engine.boot();
    await net.configure(node.engine, shareDir, nodes.length, nodes);
    await node.engine.setName(name);
    nodes.push(node);
  }
  const settle = async () => { for (let i = 0; i < 2; i += 1) for (const n of nodes) await n.engine.sync(); };
  for (const n of nodes) await n.engine.announce();
  if (!nodes[0].transport.capabilities.directory) {
    const card = nodes[0].engine.state().transport.card;
    for (const n of nodes.slice(1)) await n.engine.importCard(card);
  }
  await settle();
  return { ...net, nodes, settle, close: async () => { for (const n of nodes) await n.engine.stop(); net.teardown?.(); } };
}

for (const impl of Object.keys(IMPLEMENTATIONS)) {
  // Invariant: every implementation has the Transport shape the engine relies on.
  test(`${impl}: has the Transport shape`, async () => {
    const dataDir = tmpDir();
    const store = createStore(dataDir, { log: silentLog });
    const t = IMPLEMENTATIONS[impl]().makeTransport(await loadIdentity(dataDir), tmpDir(), {}, store, { listen: { port: 0 } });
    assert.equal(assertTransport(t), t);
  });

  // Invariant: announces travel on the directory route to every install.
  test(`${impl}: announces reach every install`, async () => {
    const net = await network(impl, ['alice', 'bob']);
    const [a, b] = net.nodes;
    assert.deepEqual(a.engine.state().directory.map((d) => d.name), ['bob']);
    assert.deepEqual(b.engine.state().directory.map((d) => d.name), ['alice']);
    // Mixed routes: every pooled session is the direct one.
    if (impl === 'mixed') for (const n of net.nodes) assert.deepEqual(n.transport.stats().sessions.map((x) => x.via), ['direct'], n.name);
    await net.close();
  });

  // Invariant: the invite → accept → message flow works through the interface alone (mailbox and inbox routes).
  test(`${impl}: invite, accept and messages work through the interface alone`, async () => {
    const net = await network(impl, ['alice', 'bob']);
    const [a, b] = net.nodes;
    const { id, inbox } = await a.engine.invite(b.fp);
    await net.settle();
    await b.engine.respondInvite(id, true);
    await net.settle();
    await a.engine.sendMessage(inbox, 'over the interface');
    await net.settle();
    assert.deepEqual(b.engine.messages(inbox).map((m) => m.body), ['over the interface']);
    await net.close();
  });

  // Invariant: a replayed record (the same bytes delivered again) is deduplicated by record id.
  test(`${impl}: a record delivered twice is accepted once`, async () => {
    const net = await network(impl, ['alice', 'bob']);
    const [a, b] = net.nodes;
    const { id, inbox } = await a.engine.invite(b.fp);
    await net.settle();
    await b.engine.respondInvite(id, true);
    await net.settle();
    await a.engine.sendMessage(inbox, 'once');
    await net.settle();
    const last = (await a.store.load()).accepted.at(-1);
    await a.transport.send(last.bytes, { route: last.route, to: [b.fp] });
    await net.settle();
    assert.deepEqual(b.engine.messages(inbox).map((m) => m.body), ['once']);
    assert.equal(b.engine.state().diagnostics.rejected, 0);
    await net.close();
  });

  // Invariant: a shared inbox member's message reaches every member through the interface alone. In `direct` the
  // members connect only to node 0, the owner: a star, where the owner relays. Not on memoryPush: a push-only
  // transport with no pull and no history never brings a member admitted later the member records sent before it
  // joined, so it never becomes a member; no real transport is push-only (the network pulls, the share stores).
  if (impl !== 'memoryPush') test(`${impl}: a shared inbox member's message reaches every member`, async () => {
    const net = await network(impl, ['alice', 'bob', 'carol']);
    try {
      const [a, b, c] = net.nodes;
      const { id } = await a.engine.createSharedInbox('team');
      for (const m of [b, c]) await a.engine.inviteMember(id, m.fp);
      await net.settle();
      for (const m of [b, c]) await m.engine.respondInvite(m.engine.state().invites.incoming[0].id, true);
      await net.settle();
      await net.settle();
      await b.engine.sendMessage(id, 'to the team');
      await net.settle();
      for (const n of net.nodes) assert.deepEqual(n.engine.messages(id).map((m) => m.body), ['to the team'], n.name);
    } finally {
      await net.close();
    }
  });

  // Invariant (the delivery-position contract, docs/transport.md → Interface): a route that leaves the interest loses
  // its delivery position, so when it returns the transport delivers it from the start again; a route that stays is
  // never delivered again. Not on memoryPush: it keeps no history to deliver from.
  if (impl !== 'memoryPush') test(`${impl}: a route that leaves the interest and returns is delivered from the start`, async () => {
    const net = await network(impl, ['alice', 'bob']);
    try {
      const [a, b] = net.nodes;
      const { id, inbox } = await a.engine.invite(b.fp);
      await net.settle();
      await b.engine.respondInvite(id, true);
      await net.settle();
      await a.engine.sendMessage(inbox, 'from the start');
      await net.settle();
      assert.deepEqual(b.engine.messages(inbox).map((m) => m.body), ['from the start']);
      const route = { kind: 'inbox', id: inbox };
      const msgBytes = Buffer.from((await a.store.load()).accepted.at(-1).bytes);
      const offersOfMsg = () => b.offered.filter((i) => routeKey(i.route) === routeKey(route) && Buffer.from(i.bytes).equals(msgBytes)).length;
      const before = offersOfMsg();
      assert.ok(before >= 1);
      const routes = [{ kind: 'directory' }, { kind: 'mailbox', fp: b.fp }, route];
      b.transport.setInterest(routes);
      await net.settle();
      assert.equal(offersOfMsg(), before, 'a route that stays keeps its position');
      b.transport.setInterest(routes.slice(0, 2));
      b.transport.setInterest(routes);
      await net.settle();
      assert.ok(offersOfMsg() > before, 'the returning route is delivered from the start');
    } finally {
      await net.close();
    }
  });
}

// Invariant: with a push transport, a send to an offline recipient is kept in the outbox and re-sent when the
// transport reports the peer online.
test('memoryPush: an offline recipient gets the record from the outbox on peerOnline', async () => {
  const net = await network('memoryPush', ['alice', 'bob']);
  const [a, b] = net.nodes;
  const { id, inbox } = await a.engine.invite(b.fp);
  await b.engine.respondInvite(id, true);
  net.hub.setOnline(b.fp, false);
  await a.engine.sendMessage(inbox, 'while you were out');
  assert.equal(a.engine.state().diagnostics.outbox, 1);
  assert.deepEqual(b.engine.messages(inbox), []);
  net.hub.setOnline(b.fp, true);
  await a.engine.sync(); // waits behind the outbox flush peerOnline queued
  assert.deepEqual(b.engine.messages(inbox).map((m) => m.body), ['while you were out']);
  assert.equal(a.engine.state().diagnostics.outbox, 0);
  await net.close();
});

// ---- files ----

// Every implementation carries file bytes.
const CARRIES_FILES = { fileShare: true, memoryPush: true, direct: true, 'direct-ws': true, hub: true, 'hub-ws': true, mixed: true };

const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
async function collect(iterable) {
  const parts = [];
  for await (const c of iterable) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}
// Two installs with an accepted personal inbox; `files()` settles both engines' file work and the transports (the
// share's publish rounds run in sync()).
async function filePair(impl) {
  const net = await network(impl, ['alice', 'bob']);
  const [a, b] = net.nodes;
  const { id, inbox } = await a.engine.invite(b.fp);
  await net.settle();
  await b.engine.respondInvite(id, true);
  await net.settle();
  const files = async () => {
    for (const n of net.nodes) await n.engine.settleFiles();
    await net.settle();
    for (const n of net.nodes) await n.engine.settleFiles();
  };
  return { net, a, b, inbox, route: { kind: 'inbox', id: inbox }, files };
}
const sendBytes = (node, inbox, buf, name = 'data.bin') => node.engine.sendFile(inbox, { source: Readable.from([buf]), name });
const blobsOf = (node) => { try { return fs.readdirSync(path.join(node.store.dataDir, 'files', 'blobs')).sort(); } catch { return []; } };

for (const impl of Object.keys(IMPLEMENTATIONS)) {
  // Invariant: a sender's offered file is fetched through the interface byte-exact from the start, and from any offset
  // (a resume); where the transport carries no files yet, a fetch waits.
  test(`${impl}: an offered file is fetched byte-exact, from the start and from an offset`, async () => {
    const { net, a, b, route, inbox, files } = await filePair(impl);
    try {
      const buf = crypto.randomBytes(300_000);
      const { id, file } = await sendBytes(a, inbox, buf);
      await files();
      const req = (offset) => b.transport.fetchFile({ route, from: a.fp, msg: id, sha256: file.sha256, size: file.size, offset });
      if (!CARRIES_FILES[impl]) {
        await assert.rejects(collect(req(0)), { code: 'FILE_WAITING' });
        return;
      }
      assert.ok((await collect(req(0))).equals(buf));
      assert.ok((await collect(req(123_457))).equals(buf.subarray(123_457)));
      assert.equal((await collect(req(buf.length))).length, 0);
    } finally {
      await net.close();
    }
  });

  // Invariant: nothing is served that its sender does not offer: a fetch of an unoffered file never yields bytes.
  test(`${impl}: a file that is not offered is never served`, async () => {
    const { net, a, b, route } = await filePair(impl);
    try {
      const err = await collect(b.transport.fetchFile({ route, from: a.fp, msg: 'c'.repeat(32), sha256: 'd'.repeat(64), size: 10, offset: 0 })).then(() => null, (e) => e);
      assert.ok(['FILE_ABSENT', 'FILE_WAITING'].includes(err?.code), String(err?.code));
    } finally {
      await net.close();
    }
  });

  // Invariant (engine end to end): fetch_file's engine path takes a file to held with the exact bytes (an empty one
  // too), and a revoke drops the file on both installs. Where files are not carried yet the request waits, and the
  // revoke drops the request.
  test(`${impl}: a fetched file is held byte-exact, and a revoke drops it on both ends`, async () => {
    const { net, a, b, inbox, files } = await filePair(impl);
    try {
      const buf = crypto.randomBytes(70_000);
      const sent = await sendBytes(a, inbox, buf);
      const empty = await sendBytes(a, inbox, Buffer.alloc(0), 'empty');
      await files();
      for (const s of [sent, empty]) await b.engine.fetchFile(inbox, s.id);
      await files();
      const got = await b.engine.fetchFile(inbox, sent.id);
      const none = await b.engine.fetchFile(inbox, empty.id);
      if (CARRIES_FILES[impl]) {
        assert.deepEqual([got.state, got.have, got.error], ['held', buf.length, null]);
        assert.ok(fs.readFileSync(got.path).equals(buf));
        assert.equal(none.state, 'held');
        assert.deepEqual(blobsOf(b), [sha256Of(buf), sha256Of(Buffer.alloc(0))].sort());
      } else {
        assert.deepEqual([got.state, got.path], ['waiting', null]);
        assert.deepEqual(blobsOf(b), []);
      }
      await a.engine.deleteInbox(inbox);
      await net.settle();
      await files();
      for (const n of [a, b]) {
        assert.deepEqual(blobsOf(n), [], n.name);
        assert.deepEqual(fs.readdirSync(path.join(n.store.dataDir, 'files', 'partial')), [], n.name);
      }
    } finally {
      await net.close();
    }
  });

  // Invariant: a file its sender deleted is withdrawn: a receiver that had not fetched it never gets it (unavailable
  // where the source answers, waiting on the share, which cannot tell withdrawn from not yet published).
  test(`${impl}: a file its sender deleted is never served`, async () => {
    const { net, a, b, inbox, files } = await filePair(impl);
    try {
      const sent = await sendBytes(a, inbox, crypto.randomBytes(1000));
      await files();
      a.engine.removeFile(inbox, sent.id);
      await files();
      await b.engine.fetchFile(inbox, sent.id);
      await files();
      const st = b.engine.messages(inbox).find((m) => m.id === sent.id).file;
      assert.ok(['unavailable', 'waiting'].includes(st.state), st.state);
      assert.deepEqual(blobsOf(b), []);
    } finally {
      await net.close();
    }
  });
}

// Invariant: a fetch from an offline sender waits, and runs as soon as the transport reports the sender online.
test('memoryPush: a fetch waits while its sender is offline and completes on peerOnline', async () => {
  const { net, a, b, inbox, files } = await filePair('memoryPush');
  try {
    const buf = crypto.randomBytes(5000);
    const sent = await sendBytes(a, inbox, buf);
    await files();
    net.hub.setOnline(a.fp, false);
    await b.engine.fetchFile(inbox, sent.id);
    await b.engine.settleFiles();
    assert.equal((await b.engine.fetchFile(inbox, sent.id)).state, 'waiting');
    net.hub.setOnline(a.fp, true);
    await b.engine.settleFiles();
    const got = await b.engine.fetchFile(inbox, sent.id);
    assert.equal(got.state, 'held');
    assert.ok(fs.readFileSync(got.path).equals(buf));
  } finally {
    await net.close();
  }
});
