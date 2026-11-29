import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createFiles } from '../src/files.js';
import { personalInbox, sharedInbox, world } from './closeHarness.mjs';
import { makeInstall, makeNetwork, connectPersonal, silentLog, tmpDir } from './helpers.mjs';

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
  const rows = a.engine.messages(inbox);
  assert.deepEqual(rows.map((m) => [m.body, m.file]), [
    ['see attached', { name: 'résumé.pdf', size: 5000, sha256: sha(buf), state: 'held', have: 5000 }],
    ['', { name: 'copy.pdf', size: 5000, sha256: sha(buf), state: 'held', have: 5000 }],
  ]);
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
    await n.engine.reconcileFiles();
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
    await n.engine.reconcileFiles();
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
  await m1.engine.reconcileFiles();
  await owner.engine.reconcileFiles();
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
  await m1.engine.reconcileFiles();
  await owner.engine.reconcileFiles();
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
  await a.engine.reconcileFiles();
  assert.deepEqual(blobs(a.dataDir), [sha(buf)]);
  await a.engine.deleteInbox(ac);
  await w.settle(3);
  await a.engine.reconcileFiles();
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
