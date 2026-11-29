import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { CodedError } from '../src/errors.js';
import { FILE_FETCHES_MAX, createFiles } from '../src/files.js';
import { personalInbox, sharedInbox, world } from './closeHarness.mjs';
import { connectPersonal, fakeClock, makeInstall, makeNetwork, silentLog, tmpDir } from './helpers.mjs';
import { waitFor } from './tcpHelpers.mjs';

// The local file store (src/files.js) through the engine: ingest, the content-addressed blobs, and retention.

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const blobs = (dataDir) => { try { return fs.readdirSync(path.join(dataDir, 'files', 'blobs')).sort(); } catch { return []; } };
const uploads = (dataDir) => fs.readdirSync(path.join(dataDir, 'files', 'upload'));
const bytes = (n, seed = 1) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff));
const send = (node, inbox, buf, name = 'data.bin', body) => node.engine.sendFile(inbox, { source: Readable.from([buf]), name, body });

// Invariant: a sent file is stored once by its sha256 and its message carries exactly {name, size, sha256}; the
// sender's own row says it is held.
test('a sent file is stored by sha256, once however often it is sent', async (t) => {
  const { installs: [a, b] } = await makeNetwork(['alice', 'bob']);
  t.after(async () => { await a.close(); await b.close(); });
  const inbox = await connectPersonal(a, b);
  const buf = bytes(5000);
  const first = await send(a, inbox, buf, 'résumé.pdf', 'see attached');
  assert.deepEqual(first.file, { name: 'résumé.pdf', size: 5000, sha256: sha(buf) });
  await send(a, inbox, buf, 'copy.pdf');
  assert.deepEqual(blobs(a.dataDir), [sha(buf)]);
  assert.deepEqual(fs.readFileSync(path.join(a.dataDir, 'files', 'blobs', sha(buf))), buf);
  await a.engine.settleFiles();
  await a.engine.sync(); // the share copy is published
  const rows = a.engine.messages(inbox);
  const row = { size: 5000, sha256: sha(buf), state: 'held', have: 5000, error: null, publish: null };
  assert.deepEqual(rows.map((m) => [m.body, m.file]), [['see attached', { name: 'résumé.pdf', ...row }], ['', { name: 'copy.pdf', ...row }]]);
  assert.deepEqual(uploads(a.dataDir), [], 'no upload tmp is left');
});

// Invariant: an empty file is a file: it is stored and cited like any other.
test('an empty file is sent and held', async (t) => {
  const { installs: [a, b] } = await makeNetwork(['alice', 'bob']);
  t.after(async () => { await a.close(); await b.close(); });
  const inbox = await connectPersonal(a, b);
  const r = await send(a, inbox, Buffer.alloc(0), 'empty');
  assert.deepEqual(r.file, { name: 'empty', size: 0, sha256: sha(Buffer.alloc(0)) });
  assert.deepEqual(blobs(a.dataDir), [sha(Buffer.alloc(0))]);
});

// Invariant: the size cap is enforced while streaming: a larger file is refused FILE_TOO_LARGE and leaves no tmp, no
// blob and no message.
test('a file over the cap is refused FILE_TOO_LARGE and leaves nothing behind', async (t) => {
  const shareDir = tmpDir('code-inbox-share-');
  const a = await makeInstall(shareDir, { name: 'alice', fileMaxBytes: 1000 });
  const b = await makeInstall(shareDir, { name: 'bob' });
  t.after(async () => { await a.close(); await b.close(); });
  await a.engine.sync();
  await b.engine.sync();
  const inbox = await connectPersonal(a, b);
  await send(a, inbox, bytes(1000));
  await assert.rejects(send(a, inbox, bytes(1001, 2)), { code: 'FILE_TOO_LARGE' });
  assert.deepEqual(blobs(a.dataDir), [sha(bytes(1000))]);
  assert.deepEqual(uploads(a.dataDir), []);
  assert.equal(a.engine.messages(inbox).length, 1);
});

// Invariant: a send refused for its inbox or its name reads none of the file (a 1 GiB upload is not streamed only to
// be refused), and stores nothing.
test('membership and the name are checked before a byte is read', async (t) => {
  const { installs: [a, b, c] } = await makeNetwork(['alice', 'bob', 'carol']);
  t.after(async () => { await a.close(); await b.close(); await c.close(); });
  const inbox = await connectPersonal(a, b, [a, b, c]);
  let reads = 0;
  const source = () => new Readable({ read() { reads += 1; this.push(null); } });
  await assert.rejects(c.engine.sendFile(inbox, { source: source(), name: 'x' }), { code: 'INBOX_UNKNOWN' });
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', 'x'.repeat(256), undefined]) {
    await assert.rejects(a.engine.sendFile(inbox, { source: source(), name }), { code: 'FILE_NAME_INVALID' }, String(name));
  }
  await assert.rejects(a.engine.sendFile(inbox, { source: source(), name: 'x', body: 7 }), { code: 'BAD_REQUEST' });
  assert.equal(reads, 0);
  assert.deepEqual(blobs(a.dataDir), []);
  assert.deepEqual(uploads(a.dataDir), []);
});

// ---- retention: a file is kept exactly while a valid message of an inbox this install belongs to cites it ----

// Invariant: a revoke takes the file of every party's message on both installs.
test('a revoked personal inbox loses its files on both installs', async (t) => {
  const w = await world(t, 'file-share', ['alice', 'bob']);
  const [a, b] = w.nodes;
  const inbox = await personalInbox(w, a, b);
  await send(a, inbox, bytes(100, 1));
  await send(b, inbox, bytes(100, 2));
  await w.settle();
  await b.engine.deleteInbox(inbox);
  await w.settle(3);
  for (const n of [a, b]) {
    await n.engine.settleFiles();
    assert.deepEqual(blobs(n.dataDir), [], n.name);
  }
});

// Invariant: the owner's delete of a shared inbox takes every install's own files of it.
test('a deleted shared inbox loses its files everywhere', async (t) => {
  const w = await world(t, 'file-share', ['owner', 'm1']);
  const [owner, m1] = w.nodes;
  const id = await sharedInbox(w, owner, [m1]);
  await send(owner, id, bytes(10, 1));
  await send(m1, id, bytes(10, 2));
  await w.settle();
  await owner.engine.deleteInbox(id);
  await w.settle(3);
  for (const n of w.nodes) {
    await n.engine.settleFiles();
    assert.deepEqual(blobs(n.dataDir), [], n.name);
  }
});

// Invariant: a member that leaves loses its files of the inbox; the owner keeps its own.
test('a member that leaves loses its files; the owner keeps its own', async (t) => {
  const w = await world(t, 'file-share', ['owner', 'm1']);
  const [owner, m1] = w.nodes;
  const id = await sharedInbox(w, owner, [m1]);
  await send(owner, id, bytes(10, 1));
  await send(m1, id, bytes(10, 2));
  await w.settle();
  await m1.engine.leaveInbox(id);
  await w.settle(3);
  await m1.engine.settleFiles();
  await owner.engine.settleFiles();
  assert.deepEqual(blobs(m1.dataDir), []);
  assert.deepEqual(blobs(owner.dataDir), [sha(bytes(10, 1))]);
});

// Invariant: a removed member loses its files of the inbox (it no longer belongs to it), including a message the
// removal made invalid; the owner keeps its own.
test('a removed member loses its files, valid and invalidated alike', async (t) => {
  const w = await world(t, 'file-share', ['owner', 'm1']);
  const [owner, m1] = w.nodes;
  const id = await sharedInbox(w, owner, [m1]);
  await send(owner, id, bytes(10, 1));
  await send(m1, id, bytes(10, 2));
  await w.settle();
  // m1 sends again before it learns of its removal: the removal's keepHead leaves that message invalid.
  await owner.engine.removeMember(id, m1.fp);
  await owner.engine.sync();
  await send(m1, id, bytes(10, 3));
  await w.settle(3);
  assert.ok(!m1.engine.listInboxes().some((b) => b.id === id), 'm1 is removed');
  await m1.engine.settleFiles();
  await owner.engine.settleFiles();
  assert.deepEqual(blobs(m1.dataDir), []);
  assert.deepEqual(blobs(owner.dataDir), [sha(bytes(10, 1))]);
});

// Invariant: one blob serves every message that cites its sha256: it stays while any of them is valid.
test('a blob cited by two inboxes survives the first one\'s revoke', async (t) => {
  const w = await world(t, 'file-share', ['alice', 'bob', 'carol']);
  const [a, b, c] = w.nodes;
  const ab = await personalInbox(w, a, b);
  const ac = await personalInbox(w, a, c);
  const buf = bytes(64);
  await send(a, ab, buf);
  await send(a, ac, buf);
  await a.engine.deleteInbox(ab);
  await w.settle(3);
  await a.engine.settleFiles();
  assert.deepEqual(blobs(a.dataDir), [sha(buf)]);
  await a.engine.deleteInbox(ac);
  await w.settle(3);
  await a.engine.settleFiles();
  assert.deepEqual(blobs(a.dataDir), []);
});

// Invariant: boot clears an interrupted upload, drops a blob nothing cites, and keeps (and reports held) a cited one.
test('boot clears upload/, drops an uncited blob and keeps a cited one', async (t) => {
  const { installs: [a, b] } = await makeNetwork(['alice', 'bob']);
  t.after(async () => { await b.close(); });
  const inbox = await connectPersonal(a, b);
  const buf = bytes(300);
  await send(a, inbox, buf);
  await a.close();
  fs.writeFileSync(path.join(a.dataDir, 'files', 'upload', '.tmp-0123'), 'half an upload');
  fs.writeFileSync(path.join(a.dataDir, 'files', 'blobs', 'e'.repeat(64)), 'stray');
  const again = await makeInstall(null, { dataDir: a.dataDir });
  t.after(() => again.close());
  assert.deepEqual(uploads(a.dataDir), []);
  assert.deepEqual(blobs(a.dataDir), [sha(buf)]);
  assert.equal(again.engine.messages(inbox)[0].file.state, 'held');
});

// Invariant (race guard): a blob whose citation exists before it is committed is never taken by a retention run that
// overlaps the commit; an uncited one is.
test('retention never takes a blob committed while it runs, and takes an uncited one', async () => {
  const dataDir = tmpDir();
  const cites = [];
  const files = createFiles({ dataDir, fileMessages: () => cites.map((s) => ({ file: { sha256: s } })), log: silentLog });
  await files.boot();
  const a = await files.ingest(Readable.from([bytes(10, 1)]));
  const b = await files.ingest(Readable.from([bytes(10, 2)]));
  await files.commit(b.tmp, b.sha256); // never cited
  const run = files.refresh();
  cites.push(a.sha256); // the engine publishes the message, then commits under its lock
  await files.commit(a.tmp, a.sha256);
  await run;
  assert.deepEqual(blobs(dataDir), [a.sha256]);
  assert.equal(files.held(a.sha256), true);
  assert.equal(files.held(b.sha256), false);
  await files.stop();
});

// ---- fetching (createFiles with a fake transport and a fake clock) ----

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const SELF = 'f'.repeat(64);
const ROUTE = { kind: 'inbox', id: '1'.repeat(32) };
const msgId = (n) => n.toString(16).padStart(32, '0');

// A transport whose sources are set per message id: bytes (served in 1000-byte chunks, optionally held at a gate until
// released), 'waiting' or 'absent'. Every request is recorded.
function fakeTransport() {
  const sources = new Map();
  const calls = [];
  const gates = new Map(); // id → {promise, open()}: made by whichever side gets there first
  const gate = (id) => {
    if (!gates.has(id)) { let open; const promise = new Promise((r) => { open = r; }); gates.set(id, { promise, open }); }
    return gates.get(id);
  };
  return {
    sources,
    calls,
    offers: null,
    release(id) { gate(id).open(); },
    setOffers(o) { this.offers = o; },
    publishing: () => ({}),
    async *fetchFile(req) {
      calls.push(req);
      const src = sources.get(req.msg);
      if (src === undefined || src === 'waiting') throw new CodedError('FILE_WAITING', 'not reachable');
      if (src === 'absent') throw new CodedError('FILE_ABSENT', 'not offered');
      if (src.gated) await gate(req.msg).promise;
      for (let pos = req.offset; pos < src.bytes.length; pos += 1000) {
        // `gateAt`: the source stalls once it has sent that many bytes, until released.
        if (src.gateAt !== undefined && pos >= src.gateAt) await gate(req.msg).promise;
        yield src.bytes.subarray(pos, Math.min(src.bytes.length, pos + 1000));
      }
    },
  };
}

// A file store over `cites` (mutable: [{id, signer, bytes}], or {id, signer, size, sha256} for a manifest stated
// outright) with its own data dir, a fake clock and a fake transport.
async function store(cites, { dataDir = tmpDir(), clock = fakeClock(), t = fakeTransport() } = {}) {
  const fileMessages = () => cites.map((c) => ({ id: c.id, route: ROUTE, signer: c.signer, file: { name: 'f', size: c.size ?? c.bytes.length, sha256: c.sha256 ?? sha(c.bytes) } }));
  const files = createFiles({ dataDir, self: SELF, fileMessages, schedule: clock.schedule, retryMs: 1000, log: silentLog });
  await files.boot();
  files.attach(t);
  const entry = (id) => fileMessages().find((m) => m.id === id);
  return { files, t, clock, dataDir, entry, status: (id) => files.status(entry(id)), fetch: (id) => files.fetch(entry(id)) };
}
const partials = (dataDir) => fs.readdirSync(path.join(dataDir, 'files', 'partial')).sort();

// Invariant: fetches run one per sender and FILE_FETCHES_MAX in all; the rest queue and start as others end.
test('fetches run one per sender and at most FILE_FETCHES_MAX at once', async () => {
  assert.equal(FILE_FETCHES_MAX, 2);
  const cites = [[1, A], [2, A], [3, B], [4, C]].map(([n, signer]) => ({ id: msgId(n), signer, bytes: bytes(3000, n) }));
  const s = await store(cites);
  for (const c of cites) s.t.sources.set(c.id, { bytes: c.bytes, gated: true });
  for (const c of cites) await s.fetch(c.id);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(cites.map((c) => s.status(c.id).state), ['fetching', 'queued', 'fetching', 'queued']);
  s.t.release(msgId(1));
  await waitFor(() => s.status(msgId(2)).state === 'fetching');
  assert.deepEqual(cites.map((c) => s.status(c.id).state), ['held', 'fetching', 'fetching', 'queued']);
  for (const n of [2, 3]) s.t.release(msgId(n));
  await waitFor(() => s.status(msgId(4)).state === 'fetching');
  s.t.release(msgId(4));
  await s.files.settle();
  assert.deepEqual(cites.map((c) => s.status(c.id).state), ['held', 'held', 'held', 'held']);
  assert.deepEqual(partials(s.dataDir), []);
  await s.files.stop();
});

// Invariant: a fetch that waits for its sender is retried by the timer (armed only while something waits) and at
// once when the sender comes online; asking again does not restart it.
test('a waiting fetch is retried on the timer and on peerOnline', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(2500) };
  const s = await store([c]);
  await s.fetch(c.id);
  await s.files.settle();
  assert.deepEqual([s.status(c.id).state, s.t.calls.length, s.clock.pending()], ['waiting', 1, 1]);
  await s.fetch(c.id);
  await s.files.settle();
  assert.equal(s.t.calls.length, 1, 'asking again only reports');
  s.clock.advance(1000);
  await s.files.settle();
  assert.deepEqual([s.status(c.id).state, s.t.calls.length], ['waiting', 2]);
  s.t.sources.set(c.id, { bytes: c.bytes });
  s.files.peerOnline(B);
  await s.files.settle();
  assert.equal(s.status(c.id).state, 'waiting', 'another sender coming online changes nothing');
  s.files.peerOnline(A);
  await s.files.settle();
  assert.equal(s.status(c.id).state, 'held');
  assert.equal(s.clock.pending(), 1, 'the armed timer only fires once more');
  s.clock.advance(1000);
  assert.equal(s.clock.pending(), 0, 'nothing waits: no timer');
  await s.files.stop();
});

// Invariant: a file its sender does not serve is unavailable, with no automatic retry, until fetched again.
test('an unavailable file waits for an explicit fetch', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(10) };
  const s = await store([c]);
  s.t.sources.set(c.id, 'absent');
  await s.fetch(c.id);
  await s.files.settle();
  assert.deepEqual([s.status(c.id).state, s.status(c.id).error, s.clock.pending()], ['unavailable', 'FILE_ABSENT', 0]);
  s.t.sources.set(c.id, { bytes: c.bytes });
  await s.files.settle();
  assert.equal(s.status(c.id).state, 'unavailable');
  await s.fetch(c.id);
  await s.files.settle();
  assert.equal(s.status(c.id).state, 'held');
  await s.files.stop();
});

// Invariant: bytes that do not hash to the manifest never enter the store: the partial is deleted, the fetch fails
// FILE_MISMATCH without retrying, and fetching again starts from the first byte.
test('a sha256 mismatch fails FILE_MISMATCH, drops the partial, and a new fetch starts over', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(5000) };
  const s = await store([c]);
  s.t.sources.set(c.id, { bytes: bytes(5000, 9) });
  await s.fetch(c.id);
  await s.files.settle();
  assert.deepEqual([s.status(c.id).state, s.status(c.id).error, s.status(c.id).have], ['failed', 'FILE_MISMATCH', 0]);
  assert.deepEqual([partials(s.dataDir), blobs(s.dataDir), s.clock.pending()], [[], [], 0]);
  s.t.sources.set(c.id, { bytes: c.bytes });
  await s.fetch(c.id);
  await s.files.settle();
  assert.equal(s.t.calls.at(-1).offset, 0);
  assert.equal(s.status(c.id).state, 'held');
  await s.files.stop();
});

// Invariant (resume): a partial survives a restart and is fetched on from its size, its prefix kept and hashed with
// the rest: a correct prefix completes the file, a corrupt one is caught by the sha256.
test('a fetch resumes from its partial after a restart, the prefix verified with the rest', async () => {
  const good = { id: msgId(1), signer: A, bytes: bytes(8000, 1) };
  const bad = { id: msgId(2), signer: B, bytes: bytes(8000, 2) };
  const dataDir = tmpDir();
  fs.mkdirSync(path.join(dataDir, 'files', 'partial'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'files', 'partial', good.id), good.bytes.subarray(0, 3000));
  fs.writeFileSync(path.join(dataDir, 'files', 'partial', bad.id), Buffer.alloc(3000, 0xee));
  const t = fakeTransport();
  for (const c of [good, bad]) t.sources.set(c.id, { bytes: c.bytes });
  const s = await store([good, bad], { dataDir, t });
  await s.files.settle();
  assert.deepEqual(t.calls.map((r) => [r.msg, r.offset]).sort(), [[good.id, 3000], [bad.id, 3000]].sort());
  assert.equal(s.status(good.id).state, 'held');
  assert.ok(fs.readFileSync(path.join(dataDir, 'files', 'blobs', sha(good.bytes))).equals(good.bytes));
  assert.deepEqual([s.status(bad.id).state, s.status(bad.id).error], ['failed', 'FILE_MISMATCH']);
  await s.files.stop();
});

// Invariant: a manual delete leaves no marker: the bytes and the request go, a restart shows nothing, and the file can
// be fetched again.
test('a deleted file is gone across a restart and can be fetched again', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(700) };
  const t = fakeTransport();
  t.sources.set(c.id, { bytes: c.bytes });
  const s = await store([c], { t });
  await s.fetch(c.id);
  await s.files.settle();
  assert.equal(s.status(c.id).state, 'held');
  s.files.remove(s.entry(c.id));
  assert.deepEqual([s.status(c.id).state, blobs(s.dataDir), partials(s.dataDir)], ['none', [], []]);
  await s.files.stop();
  const again = await store([c], { dataDir: s.dataDir, t });
  await again.files.settle();
  assert.equal(again.status(c.id).state, 'none');
  await again.fetch(c.id);
  await again.files.settle();
  assert.equal(again.status(c.id).state, 'held');
  await again.files.stop();
});

// Invariant: only this install's own held files are offered, the set is pushed whenever it changes, and a deleted own
// file is withdrawn.
test('offers are this install\'s own held files, withdrawn when deleted', async () => {
  const own = { id: msgId(1), signer: SELF, bytes: bytes(100, 1) };
  const theirs = { id: msgId(2), signer: A, bytes: bytes(100, 2) };
  const s = await store([own, theirs]);
  s.t.sources.set(theirs.id, { bytes: theirs.bytes });
  const tmp = await s.files.ingest(Readable.from([own.bytes]));
  await s.files.commit(tmp.tmp, tmp.sha256);
  await s.fetch(theirs.id);
  await s.files.settle();
  assert.equal(s.status(theirs.id).state, 'held');
  assert.deepEqual(s.t.offers.map((o) => [o.msg, o.sha256, o.size, o.path]), [[own.id, sha(own.bytes), 100, path.join(s.dataDir, 'files', 'blobs', sha(own.bytes))]]);
  assert.equal(await s.fetch(own.id), undefined, 'an own file is never fetched');
  s.files.remove(s.entry(own.id));
  assert.deepEqual(s.t.offers, []);
  await s.files.stop();
});

// Invariant: retention stops the fetch of a message no longer cited and deletes its partial.
test('retention stops a running fetch whose message is gone and drops its partial', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(5000) };
  const cites = [c];
  const s = await store(cites);
  s.t.sources.set(c.id, { bytes: c.bytes, gated: true });
  await s.fetch(c.id);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.status(c.id).state, 'fetching');
  cites.length = 0;
  await s.files.settle();
  assert.deepEqual([partials(s.dataDir), blobs(s.dataDir)], [[], []]);
  s.t.release(c.id);
  await s.files.settle();
  assert.deepEqual([partials(s.dataDir), blobs(s.dataDir)], [[], []]);
  await s.files.stop();
});

// ---- retention on a receiver ----

// Invariant: a file a receiver holds goes when its message turns invalid while the inbox stays readable: a removal
// whose kept chain does not reach the message.
test('a held file goes when its message is invalidated, the inbox still read', async (t) => {
  const w = await world(t, 'file-share', ['owner', 'm1', 'm2']);
  const [owner, m1, m2] = w.nodes;
  const id = await sharedInbox(w, owner, [m1, m2]);
  const buf = bytes(4000, 7);
  // The owner does not scan until it has removed m1, so its removal keeps none of m1's messages.
  const sent = await send(m1, id, buf);
  await m1.engine.settleFiles();
  await m1.engine.sync();
  await m2.engine.sync();
  await m2.engine.fetchFile(id, sent.id);
  await m2.engine.settleFiles();
  assert.equal((await m2.engine.fetchFile(id, sent.id)).state, 'held');
  await owner.engine.removeMember(id, m1.fp);
  await owner.engine.sync();
  await m2.engine.sync();
  await m2.engine.settleFiles();
  assert.ok(m2.engine.listInboxes().some((b) => b.id === id), 'm2 still reads the inbox');
  assert.ok(!m2.engine.messages(id).some((m) => m.id === sent.id), 'the message is invalid');
  assert.deepEqual(blobs(m2.dataDir), []);
});

// Invariant: a fetch streams: what it holds in memory is bounded by a chunk or two, never by the file's size.
test('a fetch streams: memory stays flat however large the file', { timeout: 120_000 }, async (t0) => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const CHUNK = 1024 * 1024;
  const N = 160;
  const chunkOf = (i) => Buffer.alloc(CHUNK, i & 0xff);
  const h = crypto.createHash('sha256');
  for (let i = 0; i < N; i += 1) h.update(chunkOf(i));
  const c = { id: msgId(1), signer: A, size: N * CHUNK, sha256: h.digest('hex') };
  const used = () => { gc(); return process.memoryUsage().external; };
  let peak = 0;
  const t = {
    setOffers() {},
    publishing: () => ({}),
    async *fetchFile({ offset }) {
      for (let i = offset / CHUNK; i < N; i += 1) {
        if (i % 8 === 0) peak = Math.max(peak, used());
        yield chunkOf(i); // a fresh buffer each time, as a real transport's
      }
    },
  };
  // About N MiB of bytes land in this data dir: it goes with the test.
  const dataDir = tmpDir();
  t0.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const s = await store([c], { t, dataDir });
  const base = used();
  await s.fetch(c.id);
  await s.files.settle();
  peak = Math.max(peak, used());
  assert.equal(s.status(c.id).state, 'held');
  t0.diagnostic(`external memory grew by ${((peak - base) / CHUNK).toFixed(1)} MiB fetching a ${N} MiB file`);
  assert.ok(peak - base < 48 * CHUNK, `memory grew by ${Math.round((peak - base) / CHUNK)} MiB fetching a ${N} MiB file`);
  await s.files.stop();
});

// Invariant: a delete issued while a fetch request is still being set up cancels it: no error, no partial, no
// fetch, and the file shows none.
test('a delete during a fetch request cancels it cleanly', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(3000) };
  const s = await store([c]);
  s.t.sources.set(c.id, { bytes: c.bytes });
  const pending = s.fetch(c.id);
  s.files.remove(s.entry(c.id));
  await pending;
  await s.files.settle();
  assert.deepEqual([s.status(c.id).state, partials(s.dataDir), blobs(s.dataDir), s.t.calls.length], ['none', [], [], 0]);
  await s.files.stop();
});

// Invariant: a message has one fetch request however often it is asked for at once: one transport fetch, and its
// outcome is what the status shows.
test('fetches asked for at once register one request', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(3000) };
  const s = await store([c]);
  s.t.sources.set(c.id, { bytes: bytes(3000, 5) }); // the wrong bytes: the one fetch must end failed
  await Promise.all([s.fetch(c.id), s.fetch(c.id), s.fetch(c.id)]);
  await s.files.settle();
  assert.equal(s.t.calls.length, 1);
  assert.deepEqual([s.status(c.id).state, s.status(c.id).error], ['failed', 'FILE_MISMATCH']);
  await s.files.stop();
});

// Invariant: a source that sends a byte past the manifest's size is a mismatch: the fetch fails FILE_MISMATCH and
// its partial is dropped.
test('a byte past the manifest size fails FILE_MISMATCH and drops the partial', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(2500) };
  const s = await store([c]);
  s.t.sources.set(c.id, { bytes: Buffer.concat([c.bytes, Buffer.from('x')]) });
  await s.fetch(c.id);
  await s.files.settle();
  assert.deepEqual([s.status(c.id).state, s.status(c.id).error, partials(s.dataDir), blobs(s.dataDir)], ['failed', 'FILE_MISMATCH', [], []]);
  await s.files.stop();
});

// Invariant: a transport change stops a running fetch without losing what it has: it goes back to queued and, on the
// next transport, resumes from the bytes it kept.
test('a transport change stops a running fetch, which resumes by offset on the next one', async () => {
  const c = { id: msgId(1), signer: A, bytes: bytes(10_000) };
  const s = await store([c]);
  s.t.sources.set(c.id, { bytes: c.bytes, gateAt: 4000 });
  await s.fetch(c.id);
  await waitFor(() => s.status(c.id).have === 4000, 'the first 4000 bytes');
  s.files.detach();
  await waitFor(() => s.status(c.id).state === 'queued', 'the fetch to stop');
  assert.equal(fs.statSync(path.join(s.dataDir, 'files', 'partial', c.id)).size, 4000);
  const next = fakeTransport();
  next.sources.set(c.id, { bytes: c.bytes });
  s.files.attach(next);
  await s.files.settle();
  assert.deepEqual(next.calls.map((r) => r.offset), [4000]);
  assert.equal(s.status(c.id).state, 'held');
  assert.ok(fs.readFileSync(path.join(s.dataDir, 'files', 'blobs', sha(c.bytes))).equals(c.bytes));
  s.t.release(c.id);
  await s.files.stop();
});
