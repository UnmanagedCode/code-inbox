"""The hub (docs/hub.md): a standalone router every install can connect out to. Clients prove their fingerprints on
their link (`register`); a stream opened to a fingerprint reaches only the link that proved it, and its bytes pass
through as opaque chunks the hub never parses. Each client gives the hub its own signed announce, and the hub keeps
every link told who else is registered (the roster: `peer` and `gone`). It stores nothing on disk, holds no key and is
never trusted for authenticity. The same behaviour as src/hub/hub.js, limits and schemas from wire/spec.json."""
import asyncio
import base64

from .frames import STREAM_ID_MAX, FrameError, encode_frame, encode_hub_data
from .hubconn import create_hub_conn
from .netio import create_server as default_create_server
from .records import decode_announce
from .wire import WIRE
from .ws import WsLinkSocket

HUB = WIRE['hub']
SESSION = WIRE['session']
HUB_DEFAULT_PORT = HUB['HUB_DEFAULT_PORT']

# The names are Node's HUB_LIMITS, so a test can pass the same limits to either hub.
HUB_LIMITS = {
    'handshakeMs': SESSION['TCP_HANDSHAKE_MS'],
    'frameMs': SESSION['TCP_FRAME_MS'],
    'idleMs': SESSION['TCP_IDLE_MS'],
    'pingMs': SESSION['TCP_PING_MS'],
    'maxLinks': HUB['HUB_MAX_LINKS'],
    'maxHandshaking': HUB['HUB_MAX_HANDSHAKING'],
    'maxStreams': HUB['HUB_MAX_STREAMS'],
    'writeBufferMax': HUB['HUB_WRITE_BUFFER_MAX'],
    'controlBufferMax': HUB['HUB_CONTROL_BUFFER_MAX'],
}


class _Hub:
    def __init__(self, host, port, proto, limits, create_server):
        unknown = set(limits) - set(HUB_LIMITS)
        if unknown:
            raise ValueError(f'unknown hub limits: {sorted(unknown)}')
        self.host, self.port, self.proto = host, port, proto
        self.lim = {**HUB_LIMITS, **limits}
        # What the hub holds toward one link, at most: `data_max` + `controlBufferMax`. Stream data is admitted up to
        # `data_max` (every stream end at its cap, counted across the link) and only while the whole total has room;
        # a control frame is admitted while the whole total has room. A frame that does not fit is dropped, never
        # the link.
        self.data_max = self.lim['maxStreams'] * self.lim['writeBufferMax']
        self.link_limits = {**self.lim, 'writeBufferMax': self.data_max + self.lim['controlBufferMax']}
        self.create_server = create_server
        self.links = {}  # conn → None (insertion-ordered set)
        self.by_fp = {}  # fp → the link that proved it (newest registration)
        self.handshake_failures = 0
        self.dropped = 0
        self.server = None
        self.bound = None
        self.loop = None  # the loop `listen()` ran on: `close()` may be called from outside it

    # ---- the roster ----
    # Each link owes the roster entries in its `dirty` set: one frame per fp, built from the current state when it is
    # written (`peer` while the fp is registered on another ready link, else `gone`). An entry that does not fit the
    # link's whole total waits there, never dropped; a flush toward the link pumps it again.

    def ready_links(self):
        return [c for c in self.links if c.ready and not c.closed]

    def roster_frame(self, link, fp):
        holder = self.by_fp.get(fp)
        if holder is not None and holder is not link and holder.ready and not holder.closed:
            rec = holder.anns.get(fp)
            return {'t': 'peer', 'fp': fp, 'rec': base64.urlsafe_b64encode(rec).rstrip(b'=').decode('ascii') if rec else None}
        return {'t': 'gone', 'fp': fp}

    def pump(self, link):
        link.pump_armed = False
        if link.closed or not link.ready:
            return
        for fp in list(link.dirty):
            buf = encode_frame(self.roster_frame(link, fp))
            if not link.fits(len(buf)):
                return
            link.dirty.pop(fp, None)
            link.send(buf)

    def kick(self, link):
        """Pumps once, after the current event: a burst of changes (a registration replacing another) settles first."""
        if link.pump_armed or not link.dirty:
            return
        link.pump_armed = True
        self.loop.call_soon(self.pump, link)

    def mark_dirty(self, fps, except_link):
        for link in self.ready_links():
            if link is except_link:
                continue
            for fp in fps:
                link.dirty[fp] = None
            self.kick(link)

    @staticmethod
    def drop_pair(end, reason, tell_both=False):
        """Forgets a stream pair; the end that did not ask hears `close {reason}`."""
        peer = end['peer']
        end['conn'].streams.pop(end['s'], None)
        peer['conn'].streams.pop(peer['s'], None)
        peer['conn'].send({'t': 'close', 's': peer['s'], 'reason': reason})
        if tell_both:
            end['conn'].send({'t': 'close', 's': end['s'], 'reason': reason})

    # ---- link events ----

    def on_registered(self, c, fps):
        """Newest registration wins: every other link holding one of these fps is told DUPLICATE and torn down."""
        for fp in fps:
            other = self.by_fp.get(fp)
            if other is not None and other is not c:
                other.close('DUPLICATE')
        for fp in fps:
            self.by_fp[fp] = c

    def on_ready(self, c):
        """A newcomer: every other link hears of its fps, and it hears of every fp registered on another link."""
        self.mark_dirty(c.fps, c)
        for fp, holder in self.by_fp.items():
            if holder is not c:
                c.dirty[fp] = None
        self.kick(c)

    def on_frame(self, c, f):
        t = f['t']
        if t == 'open':
            if f['s'] in c.streams:
                raise FrameError('PROTOCOL', f"stream {f['s']} is already open")
            target = self.by_fp.get(f['to'])
            if len(c.streams) >= self.lim['maxStreams']:
                c.send({'t': 'close', 's': f['s'], 'reason': 'LIMIT'})
                return
            if target is None or target is c:
                c.send({'t': 'close', 's': f['s'], 'reason': 'ABSENT'})
                return
            # A target whose stream ids are used up takes no more streams (it reconnects for fresh ones).
            if len(target.streams) >= self.lim['maxStreams'] or target.next_s > STREAM_ID_MAX:
                c.send({'t': 'close', 's': f['s'], 'reason': 'LIMIT'})
                return
            s2 = target.next_s
            target.next_s += 2
            mine = {'conn': c, 's': f['s'], 'bytes': 0, 'peer': None}
            theirs = {'conn': target, 's': s2, 'bytes': 0, 'peer': mine}
            mine['peer'] = theirs
            c.streams[f['s']] = mine
            target.streams[s2] = theirs
            target.send({'t': 'incoming', 's': s2})
        elif t == 'data':
            end = c.streams.get(f['s'])
            if end is None:  # it raced a close
                self.dropped += 1
                return
            peer = end['peer']
            buf = encode_hub_data(peer['s'], f['b'])
            to = peer['conn']
            # A receiver that does not keep up loses this stream, never its link, nor its other streams before the
            # link's whole data budget is held.
            n = len(buf)
            if peer['bytes'] + n > self.lim['writeBufferMax'] or to.data_bytes + n > self.data_max:
                self.drop_pair(end, 'LIMIT', True)
                return
            peer['bytes'] += n
            to.data_bytes += n
            flushed = []

            def release(err=None):
                if not flushed:
                    flushed.append(1)
                    peer['bytes'] -= n
                    to.data_bytes -= n
            if not to.send(buf, release):
                release()
                if not to.closed:
                    self.drop_pair(end, 'LIMIT', True)
        elif t == 'close':
            end = c.streams.get(f['s'])
            if end is not None:
                self.drop_pair(end, 'CLOSED')
        elif t == 'announce':
            # Bound by its own signature to its signer, which must be an fp this link proved and still holds.
            payload = decode_announce(f['rec'])
            if payload is None or self.by_fp.get(payload['signer']) is not c:
                raise FrameError('PROTOCOL', 'an announce must be signed by an identity this link registered')
            c.anns[payload['signer']] = f['rec']
            self.mark_dirty([payload['signer']], c)

    def on_close(self, c):
        self.links.pop(c, None)
        c.anns.clear()
        c.dirty.clear()
        if not c.ready:
            self.handshake_failures += 1
            return
        gone = [fp for fp in c.fps if self.by_fp.get(fp) is c]
        for fp in gone:
            del self.by_fp[fp]
        self.mark_dirty(gone, c)
        for end in list(c.streams.values()):
            self.drop_pair(end, 'GONE')

    def accept(self, link):
        handshaking = sum(1 for c in self.links if not c.ready)
        if len(self.links) >= self.lim['maxLinks'] or handshaking >= self.lim['maxHandshaking']:
            link.destroy()
            return
        # Over WebSocket the hub's hello waits for the upgrade; `fits` reads the WebSocket's length (the link's plus
        # that wait).
        socket = WsLinkSocket(asyncio.get_running_loop(), link) if self.proto == 'ws' else link
        c = create_hub_conn(
            socket, self.link_limits, self.on_frame, self.on_close, drop_overflow=True, on_drop=self.count_drop,
            on_registered=self.on_registered, on_ready=self.on_ready)
        c.streams = {}  # s → {conn, s, bytes, peer}
        c.data_bytes = 0  # unflushed stream data toward this link, every end counted
        c.next_s = 2
        c.anns = {}  # fp → this link's announce bytes for it
        c.dirty = {}  # roster entries owed to this link (an insertion-ordered set)
        c.pump_armed = False
        # Room left under the link's whole total, and a pump after every flush while roster entries wait.
        c.fits = lambda n: socket.writable_length + n <= self.link_limits['writeBufferMax']
        send = c.send

        def send_and_kick(frame, on_flushed=None):
            def flushed(*a):
                if on_flushed:
                    on_flushed(*a)
                self.kick(c)
            return send(frame, flushed)
        c.send = send_and_kick
        self.links[c] = None

    def count_drop(self):
        self.dropped += 1

    # ---- the public surface ----

    async def listen(self):
        self.loop = asyncio.get_running_loop()
        srv = self.create_server(self.accept)
        self.server = srv
        await srv.listen(self.port, self.host)
        self.bound = {'host': self.host, 'port': srv.port}
        return self.bound

    def close(self):
        """Closes the listener synchronously, then tells every link STOP."""
        if self.server is not None:
            self.server.close()
        self.server = None
        self.bound = None
        for c in list(self.links):
            c.close('STOP')

    def stats(self):
        return {
            'listening': self.bound,
            'links': len(self.links),
            'handshaking': sum(1 for c in self.links if not c.ready),
            'fps': len(self.by_fp),
            'streams': sum(len(c.streams) for c in self.links) // 2,
            'announces': sum(len(c.anns) for c in self.links),
            'rosterPending': sum(len(c.dirty) for c in self.links),
            'handshakeFailures': self.handshake_failures,
            'dropped': self.dropped,
        }


def create_hub(host='127.0.0.1', port=HUB_DEFAULT_PORT, proto='tcp', limits=None, create_server=default_create_server):
    """`proto` 'ws' carries every link inside WebSocket (ws.py), for a tunnel to front. `create_server(accept)`
    builds the listener (netio.create_server); tests inject one to reach the accepted sockets. → an object with
    `async listen() → {host, port}`, `close()`, `stats()`."""
    return _Hub(host, port, proto, limits or {}, create_server)
