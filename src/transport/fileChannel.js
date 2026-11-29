import fs from 'node:fs/promises';
import { CodedError } from '../errors.js';
import { FILE_CHUNK_BYTES, FILE_DATA_ID_BYTES, writeFileDataHeader } from './frames.js';
import { routeKey } from './index.js';
import { TCP_REQUEST_MS } from './tcpSession.js';

// The network file channel (docs/protocol.md → File channel): the bytes of a file a message carries, from its sender
// (the only source) to a fetcher, inside an ordinary endpoint session (a direct one or a hub stream). The fetcher asks
// with `fget`; the sender answers raw binary `fdata` frames, then `fend`. Flow control is the fetcher's: the sender
// never has more than the fetcher's outstanding credit unacknowledged (at most `fileWindowBytes`), and the fetcher
// grants credit (`fack`) only once its consumer has written the bytes. So whatever a transfer has in flight anywhere
// (socket buffers, a hub, a paused stream, a queue) is at most one window: no per-link buffer cap is ever reached.

export { FILE_CHUNK_BYTES, FILE_DATA_ID_BYTES };
// What a fetcher grants a sender at most: the bytes one transfer may have in flight.
export const FILE_WINDOW_BYTES = 1024 * 1024;
// A fetch that gets no `fdata` this long while it has credit outstanding gives up for now (FILE_WAITING).
export const FILE_STALL_MS = TCP_REQUEST_MS;

// The endpoint `limits` keys that tune the channel (tests set small ones).
export const FILE_LIMITS = { fileChunkBytes: FILE_CHUNK_BYTES, fileWindowBytes: FILE_WINDOW_BYTES, fileStallMs: FILE_STALL_MS };

const offerKey = (route, msg) => `${routeKey(route)}|${msg}`;

/**
 * `lim`: {fileChunkBytes, fileWindowBytes, fileStallMs}; `schedule(fn, ms)` → cancel. → {offers(b, list), onFrame(s,
 * b, f), onFileData(s, f), fetch(s, b, req), closeSession(s), stats()}. Per session it keeps the transfers it serves
 * and the fetches it runs, by id (a fetch's id is chosen by this endpoint and unique on the session).
 */
export function createFileChannel({ lim, schedule, log }) {
  const perSession = new Map(); // session → {nextId, serves: Map<id, serve>, fetches: Map<id, fetch>}
  const counters = { inFlightMax: 0, dropped: 0 };

  function stateOf(s) {
    let st = perSession.get(s);
    if (!st) { st = { nextId: 1, serves: new Map(), fetches: new Map() }; perSession.set(s, st); }
    return st;
  }

  // ---- serving (this endpoint holds the file) ----

  function endServe(s, serve, status) {
    if (serve.done) return;
    serve.done = true;
    stateOf(s).serves.delete(serve.id);
    if (status) s.write({ t: 'fend', id: serve.id, from: serve.from, to: serve.to, status });
    serve.handle?.close().catch(() => {});
  }

  // Sends while the fetcher's credit lasts; one pump at a time per transfer, every read awaited.
  async function pump(s, serve) {
    if (serve.pumping || serve.done) return;
    serve.pumping = true;
    try {
      while (!serve.done && serve.allowance > 0 && serve.pos < serve.size) {
        const n = Math.min(lim.fileChunkBytes, serve.allowance, serve.size - serve.pos);
        // The file is read straight into the frame, after its 8-byte header.
        const head = 4 + FILE_DATA_ID_BYTES;
        const frame = writeFileDataHeader(Buffer.allocUnsafe(head + n), serve.id, n);
        for (let got = 0; got < n;) {
          const { bytesRead } = await serve.handle.read(frame, head + got, n - got, serve.pos + got);
          if (!bytesRead) throw new Error('the file is shorter than offered');
          got += bytesRead;
        }
        if (serve.done) return;
        if (!s.writeBytes(frame)) { endServe(s, serve, null); return; }
        serve.pos += n;
        serve.sent += n;
        serve.allowance -= n;
        counters.inFlightMax = Math.max(counters.inFlightMax, serve.sent - serve.acked);
      }
      if (!serve.done && serve.pos >= serve.size) endServe(s, serve, 'ok');
    } catch (err) {
      // The blob went (retention, a delete) or could not be read: the fetcher hears it is not served. A read cut off by
      // a cancel or the session's end is no failure.
      if (serve.done) return;
      log.warn(`code-inbox: serving a file failed: ${err.message}`);
      endServe(s, serve, 'absent');
    } finally {
      serve.pumping = false;
    }
  }

  // An `fget` addressed to binding `b`: served only from b's current offers, of exactly that sha256, to a reader of
  // the route (mayRead); anything else is `fend absent`, which says nothing more.
  async function serveGet(s, b, f) {
    const st = stateOf(s);
    const base = { id: f.id, from: f.to, to: f.from };
    const offer = b.offers.get(offerKey(f.route, f.msg));
    if (st.serves.has(f.id) || !offer || offer.sha256 !== f.sha256 || f.offset > offer.size || !b.view.mayRead(f.from, f.route)) {
      s.write({ t: 'fend', ...base, status: 'absent' });
      return;
    }
    const serve = {
      ...base, key: offerKey(f.route, f.msg), b, size: offer.size, pos: f.offset, sent: 0, acked: 0,
      allowance: Math.min(f.credit, lim.fileWindowBytes), handle: null, pumping: false, done: false,
    };
    st.serves.set(f.id, serve);
    try {
      serve.handle = await fs.open(offer.path, 'r');
    } catch {
      endServe(s, serve, 'absent');
      return;
    }
    if (serve.done) { serve.handle.close().catch(() => {}); return; }
    void pump(s, serve);
  }

  // ---- fetching (this endpoint wants the file) ----

  // The bytes of `req` from the peer on session `s`, as an async iterator. Pulling the next chunk means the previous
  // one is written: its bytes are acknowledged then, in `fack`s of at least half a window.
  function fetch(s, b, req) {
    const st = stateOf(s);
    const id = st.nextId++;
    const queue = [];
    let wake = null;
    let ending = null; // {done: true} or {error}
    let lastLen = 0; // the chunk handed out last: acknowledged on the next pull
    let toAck = 0;
    let stall = null;
    const window = lim.fileWindowBytes;
    let outstanding = req.size - req.offset > 0 ? Math.min(window, req.size - req.offset) : 0;

    const notify = () => { const w = wake; wake = null; w?.(); };
    const cancelStall = () => { if (stall) { stall(); stall = null; } };
    const armStall = () => {
      cancelStall();
      if (ending || outstanding <= 0) return;
      stall = schedule(() => {
        stall = null;
        s.write({ t: 'fcancel', id, from: b.fp, to: req.from });
        finish({ error: new CodedError('FILE_WAITING', 'the sender stopped sending') });
      }, lim.fileStallMs);
    };
    function finish(how) {
      if (ending) return;
      ending = how;
      cancelStall();
      st.fetches.delete(id);
      notify();
    }

    const f = {
      data(chunk) {
        if (ending) return;
        queue.push(chunk);
        outstanding -= chunk.length;
        armStall();
        notify();
      },
      end(status) {
        finish(status === 'ok' ? { done: true } : { error: new CodedError('FILE_ABSENT', 'the sender does not serve that file') });
      },
      closed() { finish({ error: new CodedError('FILE_WAITING', 'the session to the sender closed') }); },
    };

    let started = false;
    const iterator = {
      async next() {
        if (!started) {
          started = true;
          if (req.offset >= req.size) return { done: true, value: undefined };
          st.fetches.set(id, f);
          if (!s.write({ t: 'fget', id, from: b.fp, to: req.from, route: req.route, msg: req.msg, sha256: req.sha256, offset: req.offset, credit: outstanding })) {
            finish({ error: new CodedError('FILE_WAITING', 'the session to the sender could not take the request') });
          } else armStall();
        }
        // The chunk handed out last is written: its bytes may come again.
        toAck += lastLen;
        lastLen = 0;
        if (!ending && toAck >= window / 2) {
          s.write({ t: 'fack', id, from: b.fp, to: req.from, credit: toAck });
          outstanding += toAck;
          toAck = 0;
          armStall();
        }
        for (;;) {
          if (queue.length) {
            const chunk = queue.shift();
            lastLen = chunk.length;
            return { done: false, value: chunk };
          }
          if (ending?.error) throw ending.error;
          if (ending) return { done: true, value: undefined };
          await new Promise((r) => { wake = r; });
        }
      },
      // Leaving the loop: the sender is told to stop.
      async return() {
        if (started && !ending) s.write({ t: 'fcancel', id, from: b.fp, to: req.from });
        finish({ done: true });
        queue.length = 0;
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() { return this; },
    };
    return iterator;
  }

  return {
    // Binding `b`'s offers: the full set (setOffers, which may run under the engine lock, so this only stores). A
    // transfer of an offer no longer in the set ends `absent` on the next turn, judged against the offers then.
    offers(b, list) {
      b.offers = new Map(list.map((o) => [offerKey(o.route, o.msg), o]));
      setImmediate(() => {
        for (const [s, st] of perSession) {
          for (const serve of [...st.serves.values()]) if (serve.b === b && !b.offers.has(serve.key)) endServe(s, serve, 'absent');
        }
      });
    },

    // The file channel's JSON frames on session `s`, `from` proven and `to` (binding `b`) attached.
    async onFrame(s, b, f) {
      const st = stateOf(s);
      if (f.t === 'fget') { await serveGet(s, b, f); return; }
      if (f.t === 'fack') {
        const serve = st.serves.get(f.id);
        if (!serve || serve.to !== f.from) return;
        serve.acked += f.credit;
        // Never more than a window unacknowledged, whatever the fetcher grants.
        serve.allowance = Math.max(0, Math.min(serve.allowance + f.credit, lim.fileWindowBytes - (serve.sent - serve.acked)));
        void pump(s, serve);
        return;
      }
      if (f.t === 'fcancel') {
        const serve = st.serves.get(f.id);
        if (serve && serve.to === f.from) endServe(s, serve, null);
        return;
      }
      if (f.t === 'fend') {
        const fe = st.fetches.get(f.id);
        if (fe) fe.end(f.status);
      }
    },

    // A binary `fdata` on session `s`: queued to its fetch; an unknown id (it raced a cancel) is dropped and counted.
    onFileData(s, f) {
      const fe = perSession.get(s)?.fetches.get(f.id);
      if (!fe) { counters.dropped += 1; return; }
      fe.data(f.b);
    },

    fetch,

    // The session ended: its serves stop, its fetches wait (they resume by offset on the next session).
    closeSession(s) {
      const st = perSession.get(s);
      if (!st) return;
      perSession.delete(s);
      for (const serve of [...st.serves.values()]) endServe(s, serve, null);
      for (const fe of [...st.fetches.values()]) fe.closed();
    },

    // `inFlightMax`: the most bytes any transfer this endpoint served had sent and not yet had acknowledged.
    stats() {
      let serving = 0;
      let fetching = 0;
      for (const st of perSession.values()) { serving += st.serves.size; fetching += st.fetches.size; }
      return { serving, fetching, inFlightMax: counters.inFlightMax, dropped: counters.dropped };
    },
  };
}
