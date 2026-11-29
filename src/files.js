import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from './errors.js';
import { ensurePrivateDir, TMP_PREFIX } from './fsAtomic.js';
import { FILE_MAX_BYTES, SHA256_RE } from './records.js';

// The install's local file bytes (docs/architecture.md → Files): a content-addressed store of verified blobs, the
// upload area a file is hashed into before its message is signed, and retention. Records carry only a file's manifest
// ({name, size, sha256}); the bytes live here, under the data dir:
//   files/blobs/<sha256>        verified bytes, one copy however many messages cite them
//   files/upload/.tmp-<32 hex>  a file being hashed for a send; cleared at boot
// Retention is a reconciliation, not a hook per closing: a blob is kept exactly while `fileMessages()` (the engine's
// valid file messages in inboxes this install belongs to, in memory) cites its sha256.

const writeAll = async (handle, buf) => {
  for (let off = 0; off < buf.length;) off += (await handle.write(buf, off, buf.length - off)).bytesWritten;
};

// `fileMessages()` → [{id, route, signer, file}] (synchronous). `maxBytes` caps what `ingest` takes (tests set less
// than FILE_MAX_BYTES).
export function createFiles({ dataDir, fileMessages, maxBytes = FILE_MAX_BYTES, log = console }) {
  const root = path.join(dataDir, 'files');
  const blobsDir = path.join(root, 'blobs');
  const uploadDir = path.join(root, 'upload');
  const held = new Set();
  let chain = Promise.resolve();
  let queued = null;
  let stopped = false;

  const blobPath = (sha256) => path.join(blobsDir, sha256);
  const cited = () => new Set(fileMessages().map((m) => m.file.sha256));

  // Deletes every blob no valid file message cites. Everything after the listing is synchronous, so a message published
  // (and its blob committed) while it runs is either in `cited()` or not yet in the listing: a fresh blob is never
  // taken.
  async function reconcile() {
    let names;
    try { names = await fs.readdir(blobsDir); } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    const keep = cited();
    for (const name of names) {
      if (keep.has(name)) { held.add(name); continue; }
      try { fsSync.unlinkSync(path.join(blobsDir, name)); } catch (err) {
        if (err.code !== 'ENOENT') { log.warn(`code-inbox: deleting the unreferenced file ${name} failed: ${err.message}`); continue; }
      }
      held.delete(name);
    }
  }

  return {
    maxBytes,
    blobPath,

    // Creates the dirs, clears what an interrupted send left in upload/, and runs retention once.
    async boot() {
      await ensurePrivateDir(blobsDir);
      await fs.rm(uploadDir, { recursive: true, force: true });
      await ensurePrivateDir(uploadDir);
      await reconcile();
    },

    // Retention, coalesced: one run after the current one, however many calls arrive meanwhile. Resolves when that run
    // ends; never rejects (a failure is logged).
    refresh() {
      if (stopped) return chain;
      if (queued) return queued;
      const run = chain
        .then(() => new Promise((resolve) => setImmediate(resolve)))
        .then(() => { queued = null; return stopped ? undefined : reconcile(); })
        .catch((err) => log.warn(`code-inbox: file retention failed: ${err.message}`));
      queued = run;
      chain = run;
      return run;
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
      await chain;
    },
  };
}
