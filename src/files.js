import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from './errors.js';
import { ensurePrivateDir, TMP_PREFIX } from './fsAtomic.js';
import { FILE_MAX_BYTES, ID_RE, SHA256_RE } from './records.js';

// The install's local file bytes (docs/architecture.md → Files): a content-addressed store of verified blobs, the
// upload area a file is hashed into before its message is signed, the fetches of other installs' files, and retention.
// Records carry only a file's manifest ({name, size, sha256}); the bytes live here, under the data dir:
//   files/blobs/<sha256>        verified bytes, one copy however many messages cite them
//   files/partial/<msgId>       a fetch in progress: its existence is the request (fetches are on demand); resumed by
//                               offset, after a restart too
//   files/upload/.tmp-<32 hex>  a file being hashed for a send; cleared at boot
// Retention is a reconciliation, not a hook per closing: a blob is kept exactly while `fileMessages()` (the engine's
// valid file messages in inboxes this install belongs to, in memory) cites its sha256, and a partial while it cites
// its message id. Bytes move through the transport interface only (`fetchFile`, `setOffers`, `publishing`).

// How long a fetch that waits for its sender (FILE_WAITING) rests before it is tried again, besides peerOnline.
export const FILE_RETRY_MS = 15_000;
// Fetches running at once: one per sender, at most this many in all.
export const FILE_FETCHES_MAX = 2;
const REHASH_BYTES = 1024 * 1024;

const writeAll = async (handle, buf) => {
  for (let off = 0; off < buf.length;) off += (await handle.write(buf, off, buf.length - off)).bytesWritten;
};
const unlinkQuiet = (p) => { try { fsSync.unlinkSync(p); } catch (err) { if (err.code !== 'ENOENT') throw err; } };
const ABORT = Symbol('abort');

const defaultSchedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

// `fileMessages()` → [{id, route, signer, file}] (synchronous); `self` this install's fp (its own files are offered,
// never fetched). `maxBytes` caps what `ingest` takes (tests set less than FILE_MAX_BYTES); `schedule(fn, ms)` →
// cancel drives the retry of waiting fetches every `retryMs`.
export function createFiles({ dataDir, self, fileMessages, maxBytes = FILE_MAX_BYTES, schedule = defaultSchedule, retryMs = FILE_RETRY_MS, log = console }) {
  const root = path.join(dataDir, 'files');
  const blobsDir = path.join(root, 'blobs');
  const partialDir = path.join(root, 'partial');
  const uploadDir = path.join(root, 'upload');
  const held = new Set();
  // msgId → {state: queued|fetching|waiting|unavailable|failed, have, error}: every requested fetch not yet held.
  const wanted = new Map();
  // msgId → {signer, abort(), done}: the running fetches.
  const active = new Map();
  let transport = null;
  let offersKey = null;
  let retryCancel = null;
  let chain = Promise.resolve();
  let queued = null;
  let stopped = false;

  const blobPath = (sha256) => path.join(blobsDir, sha256);
  const partialPath = (msgId) => path.join(partialDir, msgId);
  const citedBy = () => new Map(fileMessages().map((m) => [m.id, m]));

  function abortFetch(msgId) {
    active.get(msgId)?.abort();
  }

  // Deletes every blob no valid file message cites, and every partial (and request) of a message no longer cited or
  // whose bytes are already held. Everything after the listings is synchronous, so a message published (and its blob
  // committed) while it runs is either cited here or not yet listed: a fresh blob is never taken.
  async function reconcile() {
    const list = (dir) => fs.readdir(dir).catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
    const [blobNames, partialNames] = await Promise.all([list(blobsDir), list(partialDir)]);
    const cited = citedBy();
    const shas = new Set([...cited.values()].map((m) => m.file.sha256));
    for (const name of blobNames) {
      if (shas.has(name)) { held.add(name); continue; }
      try { unlinkQuiet(path.join(blobsDir, name)); } catch (err) { log.warn(`code-inbox: deleting the unreferenced file ${name} failed: ${err.message}`); continue; }
      held.delete(name);
    }
    for (const sha of [...held]) if (!shas.has(sha)) held.delete(sha);
    const drop = (msgId) => {
      abortFetch(msgId);
      wanted.delete(msgId);
      try { unlinkQuiet(partialPath(msgId)); } catch (err) { log.warn(`code-inbox: deleting the partial file ${msgId} failed: ${err.message}`); }
    };
    for (const name of partialNames) {
      const m = cited.get(name);
      if (!m || held.has(m.file.sha256)) drop(name);
    }
    for (const msgId of [...wanted.keys()]) {
      const m = cited.get(msgId);
      if (!m || held.has(m.file.sha256)) drop(msgId);
    }
  }

  // This install's own held files, offered to the transport whenever the set changes (and on every attach).
  function pushOffers() {
    if (!transport) return;
    const offers = fileMessages().filter((m) => m.signer === self && held.has(m.file.sha256))
      .map((m) => ({ route: m.route, msg: m.id, sha256: m.file.sha256, size: m.file.size, path: blobPath(m.file.sha256) }));
    const key = JSON.stringify(offers.map((o) => [o.route, o.msg, o.sha256]));
    if (key === offersKey) return;
    offersKey = key;
    transport.setOffers(offers);
  }

  // Starts queued fetches: one per sender, FILE_FETCHES_MAX in all, only while a transport is attached.
  function pump() {
    if (!transport || stopped) return;
    const cited = citedBy();
    const busy = new Set([...active.values()].map((a) => a.signer));
    for (const [msgId, w] of wanted) {
      if (active.size >= FILE_FETCHES_MAX) return;
      if (w.state !== 'queued' || !w.ready) continue;
      const m = cited.get(msgId);
      if (!m || busy.has(m.signer)) continue;
      busy.add(m.signer);
      start(msgId, m, w);
    }
  }

  function armRetry() {
    if (retryCancel || stopped) return;
    retryCancel = schedule(() => {
      retryCancel = null;
      for (const w of wanted.values()) if (w.state === 'waiting') w.state = 'queued';
      pump();
    }, retryMs);
  }

  function start(msgId, m, w) {
    w.state = 'fetching';
    w.error = null;
    const t = transport;
    // `wake` settles the pull in progress (a fresh promise per pull: one promise kept pending for the whole fetch
    // would keep every chunk it ever raced against reachable).
    const ctl = { signer: m.signer, aborted: false, wake: null, abort: () => { ctl.aborted = true; ctl.wake?.(ABORT); } };
    ctl.done = transfer(msgId, m, w, t, ctl)
      .catch((err) => log.warn(`code-inbox: fetching ${msgId} failed: ${err.message}`))
      .finally(() => { if (active.get(msgId) === ctl) active.delete(msgId); pump(); });
    active.set(msgId, ctl);
  }

  // One fetch: append to the partial from its size (its prefix re-hashed first), verify size and sha256, then move it
  // into the store. A sha256 mismatch deletes the partial (failed, FILE_MISMATCH, no automatic retry); FILE_WAITING
  // waits for the sender (peerOnline or the retry timer); FILE_ABSENT is unavailable until fetched again; any other
  // error fails with its code and keeps the partial.
  async function transfer(msgId, m, w, t, ctl) {
    const { sha256, size } = m.file;
    const part = partialPath(msgId);
    let out = null;
    let it = null;
    try {
      out = await fs.open(part, fsSync.constants.O_WRONLY | fsSync.constants.O_APPEND);
      let have = (await out.stat()).size;
      if (have > size) throw new CodedError('FILE_MISMATCH', 'the partial file is larger than the file');
      const hash = crypto.createHash('sha256');
      if (have) {
        const prefix = await fs.open(part, 'r');
        try {
          const buf = Buffer.allocUnsafe(REHASH_BYTES);
          for (let pos = 0; pos < have;) {
            const { bytesRead } = await prefix.read(buf, 0, Math.min(buf.length, have - pos), pos);
            if (!bytesRead) throw new Error('the partial file shrank');
            hash.update(buf.subarray(0, bytesRead));
            pos += bytesRead;
          }
        } finally {
          await prefix.close();
        }
      }
      w.have = have;
      if (ctl.aborted) return;
      it = t.fetchFile({ route: m.route, from: m.signer, msg: msgId, sha256, size, offset: have })[Symbol.asyncIterator]();
      for (;;) {
        const next = it.next();
        next.catch(() => {});
        const stop = new Promise((resolve) => { ctl.wake = resolve; });
        if (ctl.aborted) return;
        const r = await Promise.race([next, stop]);
        ctl.wake = null;
        if (r === ABORT) return;
        if (r.done) break;
        const chunk = Buffer.from(r.value.buffer, r.value.byteOffset, r.value.byteLength);
        if (have + chunk.length > size) throw new CodedError('FILE_MISMATCH', 'the source sent more bytes than the file has');
        await writeAll(out, chunk);
        hash.update(chunk);
        have += chunk.length;
        w.have = have;
        if (ctl.aborted) return;
      }
      it = null;
      if (have !== size) throw new CodedError('FILE_WAITING', 'the source ended before the last byte');
      await out.sync();
      await out.close();
      out = null;
      if (hash.digest('hex') !== sha256) throw new CodedError('FILE_MISMATCH', 'the bytes do not hash to the manifest sha256');
      // Synchronous from the check to the rename, as retention is: a message no longer cited never gets its blob.
      if (ctl.aborted || !citedBy().has(msgId)) return;
      fsSync.renameSync(part, blobPath(sha256));
      held.add(sha256);
      wanted.delete(msgId);
      // Any other request for the same bytes is answered too.
      const cited = citedBy();
      for (const other of [...wanted.keys()]) {
        if (cited.get(other)?.file.sha256 !== sha256) continue;
        abortFetch(other);
        wanted.delete(other);
        unlinkQuiet(partialPath(other));
      }
      pushOffers();
    } catch (err) {
      if (ctl.aborted) return;
      if (err.code === 'FILE_MISMATCH') {
        unlinkQuiet(part);
        Object.assign(w, { state: 'failed', have: 0, error: 'FILE_MISMATCH' });
      } else if (err.code === 'FILE_WAITING') {
        Object.assign(w, { state: 'waiting', error: null });
        armRetry();
      } else if (err.code === 'FILE_ABSENT') {
        Object.assign(w, { state: 'unavailable', error: 'FILE_ABSENT' });
      } else if (err.code === 'ENOENT' && !fsSync.existsSync(part)) {
        // The partial went (retention, a delete) under the fetch: nothing is wanted any more.
        wanted.delete(msgId);
      } else {
        Object.assign(w, { state: 'failed', error: err.code ?? 'ERROR' });
        log.warn(`code-inbox: fetching ${msgId} failed (${err.code ?? 'ERROR'}): ${err.message}`);
      }
    } finally {
      if (it) it.return?.().catch(() => {});
      if (out) await out.close().catch(() => {});
    }
  }

  function detach() {
    for (const [msgId, a] of active) {
      a.abort();
      const w = wanted.get(msgId);
      if (w) w.state = 'queued';
    }
    transport = null;
  }

  function refresh() {
    if (stopped) return chain;
    if (queued) return queued;
    const run = chain
      .then(() => new Promise((resolve) => setImmediate(resolve)))
      .then(async () => {
        queued = null;
        if (stopped) return;
        await reconcile();
        pushOffers();
        pump();
      })
      .catch((err) => log.warn(`code-inbox: file retention failed: ${err.message}`));
    queued = run;
    chain = run;
    return run;
  }

  return {
    maxBytes,
    blobPath,

    // Creates the dirs, clears what an interrupted send left in upload/, takes every surviving partial as a queued
    // request, and runs retention once.
    async boot() {
      await ensurePrivateDir(blobsDir);
      await ensurePrivateDir(partialDir);
      await fs.rm(uploadDir, { recursive: true, force: true });
      await ensurePrivateDir(uploadDir);
      for (const name of await fs.readdir(partialDir)) {
        if (!ID_RE.test(name)) { unlinkQuiet(partialPath(name)); continue; }
        const st = await fs.stat(partialPath(name));
        wanted.set(name, { state: 'queued', have: st.size, error: null, ready: true });
      }
      await reconcile();
    },

    // Retention, then offers and the fetch queue, coalesced: one run after the current one, however many calls arrive
    // meanwhile. Resolves when that run ends; never rejects (a failure is logged).
    refresh,

    // Resolves once a refresh has run and no fetch is running (tests).
    async settle() {
      await refresh();
      while (active.size) await Promise.all([...active.values()].map((a) => a.done));
    },

    // A new transport: running fetches stop (each resumes by offset), its offers are pushed, the queue starts.
    attach(t) {
      detach();
      transport = t;
      offersKey = null;
      pushOffers();
      pump();
    },

    detach,

    // The sender `fp` is reachable now: its waiting fetches are tried again.
    peerOnline(fp) {
      const cited = citedBy();
      for (const [msgId, w] of wanted) if (w.state === 'waiting' && cited.get(msgId)?.signer === fp) w.state = 'queued';
      pump();
    },

    // Requests the file of message `m` (a cited entry, not this install's own): an empty partial marks it wanted, and
    // the fetch is queued. A request that failed or was unavailable is queued again; one queued, running or waiting
    // (retried on peerOnline and by the timer), or a file already held, is left as it is.
    // The request is registered before anything is awaited, so a call meanwhile only reports and a delete (or
    // retention) meanwhile cancels it: once its partial exists, a request no longer registered takes it back.
    async fetch(m) {
      if (held.has(m.file.sha256) || m.signer === self) return;
      const w = wanted.get(m.id);
      if (w && ['queued', 'fetching', 'waiting'].includes(w.state)) return;
      const entry = { state: 'queued', have: w?.have ?? 0, error: null, ready: false };
      wanted.set(m.id, entry);
      try {
        await fs.writeFile(partialPath(m.id), '', { flag: 'a', mode: 0o600 });
      } catch (err) {
        if (wanted.get(m.id) === entry) wanted.delete(m.id);
        throw err;
      }
      // Synchronous from here: no delete can come between the check and the registration taking effect.
      if (wanted.get(m.id) !== entry || !citedBy().has(m.id)) {
        if (wanted.get(m.id) === entry) wanted.delete(m.id);
        if (!wanted.has(m.id)) unlinkQuiet(partialPath(m.id));
        return;
      }
      entry.have = fsSync.statSync(partialPath(m.id)).size;
      entry.ready = true;
      pump();
    },

    // The manual delete of message `m`'s file: its fetch stops, its partial goes, and its blob goes if held (every
    // message citing the same sha256 shares it). This install's own file is withdrawn from the transport too. Nothing
    // is remembered: a receiver can fetch its copy again (an own file is never fetched).
    remove(m) {
      abortFetch(m.id);
      wanted.delete(m.id);
      unlinkQuiet(partialPath(m.id));
      if (held.has(m.file.sha256)) {
        unlinkQuiet(blobPath(m.file.sha256));
        held.delete(m.file.sha256);
      }
      pushOffers();
    },

    // What this install holds of message `m`'s file: {state, have, error, publish}. `state`: held, queued, fetching,
    // waiting, unavailable, failed or none. `publish` is the transport's copy progress for this install's own file
    // ({have, size, error} while not fully published), else null.
    status(m) {
      const publish = m.signer === self ? transport?.publishing()[m.file.sha256] ?? null : null;
      if (held.has(m.file.sha256)) return { state: 'held', have: m.file.size, error: null, publish };
      const w = wanted.get(m.id);
      if (w) return { state: w.state, have: w.have, error: w.error, publish };
      return { state: 'none', have: 0, error: null, publish };
    },

    // Counts for diagnostics.
    counts() {
      let fetching = 0;
      let waiting = 0;
      for (const w of wanted.values()) {
        if (w.state === 'fetching') fetching += 1;
        if (w.state === 'waiting') waiting += 1;
      }
      return { fetching, waiting };
    },

    // Streams `readable` into a fresh upload tmp while hashing it; resolves {tmp, size, sha256} once it is synced. Over
    // `maxBytes` refuses FILE_TOO_LARGE. The tmp is removed on any failure; `readable` is never destroyed here (an HTTP
    // request must still be answered).
    async ingest(readable) {
      const tmp = path.join(uploadDir, `${TMP_PREFIX}${crypto.randomBytes(16).toString('hex')}`);
      const handle = await fs.open(tmp, 'wx', 0o600);
      const hash = crypto.createHash('sha256');
      let size = 0;
      try {
        for await (const chunk of readable.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > maxBytes) throw new CodedError('FILE_TOO_LARGE', `the file is larger than ${maxBytes} bytes`);
          hash.update(chunk);
          await writeAll(handle, chunk);
        }
        await handle.sync();
        await handle.close();
      } catch (err) {
        await handle.close().catch(() => {});
        await fs.rm(tmp, { force: true });
        throw err;
      }
      return { tmp, size, sha256: hash.digest('hex') };
    },

    // Moves an ingested tmp into the store as the blob of `sha256`. Called under the engine lock right after the
    // message citing it is published, so retention sees the citation before the blob.
    async commit(tmp, sha256) {
      if (!SHA256_RE.test(sha256)) throw new Error(`not a sha256: ${sha256}`);
      await fs.rename(tmp, blobPath(sha256));
      held.add(sha256);
    },

    discard: (tmp) => fs.rm(tmp, { force: true }),

    held: (sha256) => held.has(sha256),

    async stop() {
      stopped = true;
      if (retryCancel) { retryCancel(); retryCancel = null; }
      const running = [...active.values()].map((a) => a.done);
      detach();
      await Promise.all(running);
      await chain;
    },
  };
}
