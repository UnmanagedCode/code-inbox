"""LinkSocket's write path over a socketpair: the semantics the hub's per-stream accounting depends on. No sleeps:
every wait is on the loop reaching a stated condition."""
import asyncio
import socket
import unittest

from code_inbox_hub.netio import LinkSocket, create_server


def pair(loop, sndbuf=None):
    a, b = socket.socketpair()
    if sndbuf:
        a.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, sndbuf)
        b.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, sndbuf)
    b.setblocking(False)
    return LinkSocket(loop, a), b


async def until(cond, turns=2000):
    for _ in range(turns):
        if cond():
            return
        await asyncio.sleep(0)
    raise AssertionError('condition not reached')


def drain(b):
    got = b''
    while True:
        try:
            chunk = b.recv(1 << 20)
        except BlockingIOError:
            return got
        if not chunk:
            return got
        got += chunk


class LinkSocketTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_sent_write_frees_its_length_at_once_and_calls_back_deferred(self):
        """Invariant: a fully sent write drops writable_length immediately, but its callback waits a loop turn."""
        s, b = pair(asyncio.get_running_loop())
        calls = []
        s.write(b'abc', lambda err: calls.append(err))
        self.assertEqual(s.writable_length, 0)
        self.assertEqual(calls, [])
        await until(lambda: calls)
        self.assertEqual(calls, [None])
        self.assertEqual(drain(b), b'abc')
        s.destroy()
        b.close()

    async def test_a_partial_send_counts_in_full_until_the_last_byte_leaves(self):
        """Invariant: a chunk the kernel only partly takes keeps its whole length, and its callback waits."""
        s, b = pair(asyncio.get_running_loop(), sndbuf=4096)
        calls = []
        s.write(b'x' * (4 << 20), lambda err: calls.append(err))
        self.assertEqual(s.writable_length, 4 << 20)
        got = 0
        while not calls:
            got += len(drain(b))
            self.assertIn(s.writable_length, (0, 4 << 20))  # never a partial count
            if calls:
                self.assertEqual(s.writable_length, 0)
            await asyncio.sleep(0)
        got += len(drain(b))
        self.assertEqual(calls, [None])
        self.assertEqual(s.writable_length, 0)
        self.assertEqual(got, 4 << 20)
        s.destroy()
        b.close()

    async def test_callbacks_run_in_write_order(self):
        s, b = pair(asyncio.get_running_loop(), sndbuf=4096)
        order = []
        for i in range(3):
            s.write(b'y' * (1 << 20), lambda err, i=i: order.append(i))
        while len(order) < 3:
            drain(b)
            await asyncio.sleep(0)
        self.assertEqual(order, [0, 1, 2])
        s.destroy()
        b.close()

    async def test_cork_holds_writes_until_uncork(self):
        """Invariant: a corked socket sends nothing but counts the bytes; uncork sends them in order."""
        s, b = pair(asyncio.get_running_loop())
        s.cork()
        s.write(b'one')
        s.write(b'two')
        self.assertEqual(s.writable_length, 6)
        self.assertEqual(drain(b), b'')
        s.uncork()
        self.assertEqual(drain(b), b'onetwo')
        self.assertEqual(s.writable_length, 0)
        s.destroy()
        b.close()

    async def test_destroy_fires_every_pending_callback_with_an_error(self):
        """Invariant: a destroyed socket's unsent writes hear of it (deferred), so budgets are released."""
        s, b = pair(asyncio.get_running_loop())
        s.cork()
        calls = []
        s.write(b'a', lambda err: calls.append(err))
        s.write(b'b', lambda err: calls.append(err))
        s.destroy()
        self.assertTrue(s.destroyed)
        self.assertEqual(s.writable_length, 0)
        await until(lambda: len(calls) == 2)
        self.assertTrue(all(isinstance(e, Exception) for e in calls))
        b.close()

    async def test_destroy_soon_flushes_then_ends_the_stream(self):
        """Invariant: destroy_soon delivers everything queued (a corked socket included), then the peer sees EOF."""
        s, b = pair(asyncio.get_running_loop())
        s.cork()
        s.write(b'bye')
        s.destroy_soon()
        await until(lambda: s.destroyed)
        self.assertEqual(drain(b), b'bye')
        self.assertEqual(b.recv(10), b'')
        b.close()

    async def test_close_event_fires_once_per_socket(self):
        s, b = pair(asyncio.get_running_loop())
        closes = []
        s.on('close', lambda: closes.append(1))
        s.destroy()
        s.destroy()
        await until(lambda: closes)
        await asyncio.sleep(0)
        self.assertEqual(closes, [1])
        b.close()

    async def test_eof_closes_at_once_and_still_flushes_what_is_owed(self):
        """Invariant: when the peer ends its side, the close event fires and queued bytes are still delivered."""
        s, b = pair(asyncio.get_running_loop())
        closes, data = [], []
        s.on('data', data.append)
        s.on('close', lambda: closes.append(1))
        s.cork()
        s.write(b'owed')
        b.shutdown(socket.SHUT_WR)
        await until(lambda: closes)
        await until(lambda: s.destroyed)
        self.assertEqual(drain(b), b'owed')
        b.close()

    async def test_data_is_delivered_without_pausing(self):
        s, b = pair(asyncio.get_running_loop())
        got = []
        s.on('data', got.append)
        b.sendall(b'hello')
        await until(lambda: got)
        self.assertEqual(b''.join(got), b'hello')
        s.destroy()
        b.close()


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def test_listen_binds_one_loopback_port_and_accepts_link_sockets(self):
        accepted = []
        srv = create_server(accepted.append)
        port = await srv.listen(0, '127.0.0.1')
        self.assertGreater(port, 0)
        c = socket.create_connection(('127.0.0.1', port))
        await until(lambda: accepted)
        accepted[0].destroy()
        c.close()
        srv.close()
        with self.assertRaises(OSError):
            socket.create_connection(('127.0.0.1', port), timeout=1)


if __name__ == '__main__':
    unittest.main()
