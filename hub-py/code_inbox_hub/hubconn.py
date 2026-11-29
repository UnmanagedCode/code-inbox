"""One hub-link connection, hub role (docs/protocol.md → Hub link wire format): the hello exchange, `register` / `ok`,
phase frame limits, deadlines, keepalive, the write-buffer cap and `bye`. Every frame is handled synchronously, so
there is no inbound queue and the socket is never paused. Teardown runs synchronously inside `close()` / `destroy()`:
the hub's bookkeeping (`on_close`) must be done before the next registration is handled, not when the socket's own
close event arrives a turn later."""
import asyncio

from .frames import BinaryFrame, FrameError, Decoder, TCP_HELLO_FRAME_MAX, HUB_BINARY_MAX, HUB_FRAME_MAX, HELLO_VERSION, encode_frame, parse_hub_data, parse_hub_frame
from .handshake import new_handshake_nonce, verify_proofs

ROLE = 'hub'


class HubConn:
    """The link as the hub sees it (hashable by identity; the hub hangs its own state on it)."""

    def __init__(self):
        self.fps = []  # what the client proved
        self.ready = False
        self.closed = False


def schedule(fn, ms):
    """Runs `fn` after `ms` milliseconds; returns the function that cancels it."""
    return asyncio.get_running_loop().call_later(ms / 1000, fn).cancel


def create_hub_conn(socket, limits, on_frame, on_close, drop_overflow=False, on_drop=lambda: None, on_registered=lambda conn, fps: None, on_ready=lambda conn: None):
    """`limits`: handshakeMs, frameMs, idleMs, pingMs, writeBufferMax (unflushed link bytes). With `drop_overflow` a
    frame that would pass writeBufferMax is dropped (send → False) instead of destroying the link, so no stream or
    peer can cost a client its link. `on_frame(conn, frame)` gets every ready-phase frame but ping/pong/bye and may
    raise FrameError; `on_close(conn)` runs once, ready or not."""
    decoder = Decoder(TCP_HELLO_FRAME_MAX)
    my_nonce = new_handshake_nonce()
    state = {'phase': 'hello', 'peer_nonce': None}
    timers = {'handshake': None, 'frame': None, 'idle': None, 'ping': None}

    conn = HubConn()

    def send(frame, on_flushed=None):
        """`frame`: an object, or bytes already encoded. `on_flushed` runs once the bytes leave the process (or the
        socket dies). False when nothing was written."""
        if conn.closed or socket.destroyed:
            return False
        buf = frame if isinstance(frame, (bytes, bytearray)) else encode_frame(frame)
        if drop_overflow and socket.writable_length + len(buf) > limits['writeBufferMax']:
            on_drop()
            return False
        socket.write(buf, on_flushed)
        if socket.writable_length > limits['writeBufferMax']:
            destroy()
            return False
        return True

    def cancel(name):
        if timers[name]:
            timers[name]()
            timers[name] = None

    def teardown():
        if conn.closed:
            return
        conn.closed = True
        for name in timers:
            cancel(name)
        on_close(conn)

    def close(reason):
        if conn.closed:
            return
        if not socket.destroyed:
            socket.write(encode_frame({'t': 'bye', 'reason': reason}))  # a bye bypasses the cap
        teardown()
        socket.destroy_soon()

    def destroy():
        teardown()
        socket.destroy()

    def arm_idle():
        cancel('idle')
        timers['idle'] = schedule(lambda: close('LIMIT'), limits['idleMs'])

    def become_ready():
        state['phase'] = 'ready'
        conn.ready = True
        decoder.set_max(HUB_FRAME_MAX)
        decoder.set_binary_max(HUB_BINARY_MAX)  # `data`: binary frames, ready only
        cancel('handshake')
        arm_idle()

        def ping():
            send({'t': 'ping'})
            timers['ping'] = schedule(ping, limits['pingMs'])
        timers['ping'] = schedule(ping, limits['pingMs'])
        on_ready(conn)

    def handshake(f):
        if state['phase'] == 'hello':
            state['peer_nonce'] = f['nonce']
            state['phase'] = 'register'
        elif state['phase'] == 'register':
            fps = verify_proofs(f['ids'], 'hub', state['peer_nonce'], my_nonce, '')
            if fps is None:
                close('PROOF')
                return
            conn.fps = fps
            on_registered(conn, fps)
            if conn.closed:
                return
            send({'t': 'ok'})
            become_ready()

    def handle(f):
        t = f['t']
        if t == 'bye':
            destroy()
            return
        if not conn.ready:
            handshake(f)
            return
        if t == 'ping':
            send({'t': 'pong'})
            return
        if t == 'pong':
            return
        on_frame(conn, f)

    def on_data(chunk):
        if conn.closed:
            return
        if conn.ready:
            arm_idle()
        decoder.push(chunk)
        try:
            completed = False
            while not conn.closed:
                obj = decoder.next()
                if obj is None:
                    break
                completed = True
                if isinstance(obj, BinaryFrame):
                    handle(parse_hub_data(obj.body, ROLE, state['phase']))
                else:
                    handle(parse_hub_frame(obj, ROLE, state['phase']))
            if conn.ready and not conn.closed:
                if completed or decoder.pending() == 0:
                    cancel('frame')
                if decoder.pending() > 0 and not timers['frame']:
                    timers['frame'] = schedule(lambda: close('LIMIT'), limits['frameMs'])
        except FrameError as err:
            close(err.code)
        except Exception:
            destroy()

    conn.send = send
    conn.close = close
    conn.destroy = destroy
    timers['handshake'] = schedule(destroy, limits['handshakeMs'])
    socket.on('data', on_data)
    socket.on('error', lambda err: destroy())
    socket.on('close', teardown)
    send({'t': 'hello', 'v': HELLO_VERSION, 'nonce': my_nonce, 'kind': 'hub'})
    return conn
