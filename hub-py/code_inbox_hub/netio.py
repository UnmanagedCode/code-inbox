"""The subset of Node's `net.Socket` / `net.Server` the hub uses, over non-blocking sockets and the event loop's
readers and writers, so the hub owns its write path.

asyncio transports report only the total unsent size, never when one write has left the process; the hub releases a
stream's budget per write (docs/hub.md → Hub server behaviour), and a transport would keep a steadily reading
receiver over budget. So `LinkSocket` keeps its own queue: a chunk counts in `writable_length` until it is
completely sent, then its callback runs, deferred one loop turn as Node defers write callbacks."""
import asyncio
import socket
from collections import deque

READ_BYTES = 256 * 1024
LISTEN_BACKLOG = 511


class LinkSocket:
    """Events (`on(event, fn)`): `data(bytes)`, `error(exc)`, `close()`. Reading starts when a `data` handler is
    attached and never pauses."""

    def __init__(self, loop, sock):
        sock.setblocking(False)
        self._loop = loop
        self._sock = sock
        self._queue = deque()  # [memoryview, offset, callback, total]
        self.writable_length = 0
        self._corked = 0
        self.destroyed = False
        self._ending = False
        self._reading = False
        self._writing = False
        self._close_emitted = False
        self._errored = False
        self._handlers = {'data': [], 'error': [], 'close': []}

    # ---- events ----

    def on(self, event, fn):
        self._handlers[event].append(fn)
        if event == 'data' and not self._reading and not self.destroyed and not self._ending:
            self._reading = True
            self._loop.add_reader(self._sock.fileno(), self._on_readable)

    def _emit(self, event, *args):
        for fn in list(self._handlers[event]):
            fn(*args)

    def _emit_close(self):
        if not self._close_emitted:
            self._close_emitted = True
            self._emit('close')

    # ---- reading ----

    def _on_readable(self):
        if self.destroyed:
            return
        try:
            data = self._sock.recv(READ_BYTES)
        except (BlockingIOError, InterruptedError):
            return
        except OSError as err:
            self._fail(err)
            return
        if data:
            self._emit('data', data)
            return
        # EOF: allowHalfOpen is false, so the socket ends at once: it tears down, then flushes what it owes.
        self._emit_close()
        self.destroy_soon()

    # ---- writing ----

    def write(self, buf, callback=None):
        """Queues `buf`; `callback(err)` runs once it has left the process (err None) or the socket died (an error)."""
        if self.destroyed or self._ending:
            if callback:
                self._loop.call_soon(callback, ConnectionAbortedError('the socket is closed'))
            return True
        buf = memoryview(bytes(buf))
        self._queue.append([buf, 0, callback, len(buf)])
        self.writable_length += len(buf)
        if not self._corked:
            self._flush()
        return True

    def cork(self):
        self._corked += 1

    def uncork(self):
        if self._corked:
            self._corked -= 1
            if not self._corked:
                self._flush()

    def _want_write(self, on):
        if self.destroyed or on == self._writing:
            return
        self._writing = on
        if on:
            self._loop.add_writer(self._sock.fileno(), self._flush)
        else:
            self._loop.remove_writer(self._sock.fileno())

    def _flush(self):
        if self.destroyed or self._errored:
            return
        while self._queue and not self._corked:
            item = self._queue[0]
            buf, off, callback, total = item
            if off < total:
                try:
                    off += self._sock.send(buf[off:])
                except (BlockingIOError, InterruptedError):
                    self._want_write(True)
                    return
                except OSError as err:
                    self._fail_later(err)
                    return
                item[1] = off
                if off < total:
                    self._want_write(True)
                    return
            self._queue.popleft()
            self.writable_length -= total
            if callback:
                self._loop.call_soon(callback, None)
        self._want_write(False)
        if self._ending and not self._queue:
            self._finish()

    def _fail(self, err):
        self._emit('error', err)
        self.destroy()

    def _fail_later(self, err):
        """A failed send is reported a loop turn later, as Node reports it, so a `write` never tears the hub's
        state down from inside the caller's own loop. Until then nothing more is sent."""
        if not self._errored:
            self._errored = True
            self._loop.call_soon(self._fail, err)

    # ---- closing ----

    def destroy(self):
        """Abort: every write still pending hears of it (deferred), and the socket closes now."""
        if self.destroyed:
            return
        self.destroyed = True
        fd = self._sock.fileno()
        if self._reading:
            self._loop.remove_reader(fd)
        if self._writing:
            self._loop.remove_writer(fd)
        self._reading = self._writing = False
        self._sock.close()
        pending, self._queue = self._queue, deque()
        self.writable_length = 0
        for _, _, callback, _ in pending:
            if callback:
                self._loop.call_soon(callback, ConnectionAbortedError('the socket was destroyed'))
        self._loop.call_soon(self._emit_close)

    def destroy_soon(self):
        """Flush what is queued (corked or not), end the stream with a FIN, then close."""
        if self.destroyed or self._ending:
            return
        self._ending = True
        self._corked = 0
        if self._reading:
            self._loop.remove_reader(self._sock.fileno())
            self._reading = False
        self._flush()

    def _finish(self):
        try:
            self._sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        self.destroy()


class Server:
    """`listen(port, host)` binds the first address `host` resolves to, as Node's `dns.lookup` does (asyncio's own
    `create_server` would bind every address), dual-stack for `::`, and calls `accept(LinkSocket)` per connection."""

    def __init__(self, loop, accept):
        self._loop = loop
        self._accept = accept
        self._sock = None
        self.port = None  # the bound port, once listening

    async def listen(self, port, host):
        infos = await self._loop.getaddrinfo(host, port, type=socket.SOCK_STREAM, flags=socket.AI_PASSIVE)
        family, kind, proto, _, addr = infos[0]
        sock = socket.socket(family, kind, proto)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if family == socket.AF_INET6:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            sock.bind(addr)
            sock.listen(LISTEN_BACKLOG)
            sock.setblocking(False)
        except OSError:
            sock.close()
            raise
        self._sock = sock
        self._loop.add_reader(sock.fileno(), self._on_acceptable)
        self.port = sock.getsockname()[1]
        return self.port

    def _on_acceptable(self):
        sock = self._sock
        while sock is not None and self._sock is sock:
            try:
                conn, _ = sock.accept()
            except (BlockingIOError, InterruptedError):
                return
            except OSError as err:
                self._loop.call_exception_handler({'message': f'accept failed: {err}', 'exception': err})
                return
            try:
                conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            link = LinkSocket(self._loop, conn)
            try:
                self._accept(link)
            except BaseException:
                link.destroy()
                raise

    def close(self):
        """Stops listening now; accepted sockets are untouched."""
        sock, self._sock = self._sock, None
        if sock is not None:
            self._loop.remove_reader(sock.fileno())
            sock.close()


def create_server(accept):
    return Server(asyncio.get_running_loop(), accept)
