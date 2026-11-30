"""WsLinkSocket (code_inbox_hub/ws.py) over a socketpair: the hub's WebSocket end keeps the write path the hub's
per-stream accounting relies on. The far end speaks the WebSocket wire by hand. No sleeps: every wait is on the loop
reaching a stated condition."""
import asyncio
import base64
import os
import socket
import unittest

from code_inbox_hub import ws
from code_inbox_hub.netio import LinkSocket
from test_netio import drain, until

KEY = base64.b64encode(os.urandom(16)).decode('ascii')
UPGRADE = (f'GET /any HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
           f'Sec-WebSocket-Key: {KEY}\r\nSec-WebSocket-Version: 13\r\n\r\n').encode('latin-1')


def masked(opcode, payload, key=b'\x01\x02\x03\x04'):
    """A client frame: masked, FIN."""
    n = len(payload)
    head = bytes((0x80 | opcode, 0x80 | n)) if n < 126 else bytes((0x80 | opcode, 0x80 | 126)) + n.to_bytes(2, 'big')
    return head + key + ws.unmask(payload, key)


def server_frames(data):
    """The unmasked frames in `data` (after any HTTP head) as (opcode, payload)."""
    out = []
    while len(data) >= 2:
        op, n, at = data[0] & 0x0F, data[1] & 0x7F, 2
        if n == 126:
            n, at = int.from_bytes(data[2:4], 'big'), 4
        elif n == 127:
            n, at = int.from_bytes(data[2:10], 'big'), 10
        out.append((op, data[at:at + n]))
        data = data[at + n:]
    return out


def split_head(data):
    at = data.index(b'\r\n\r\n') + 4
    return data[:at].decode('latin-1'), data[at:]


class WsLinkSocketTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        loop = asyncio.get_running_loop()
        a, self.peer = socket.socketpair()
        self.peer.setblocking(False)
        self.link = LinkSocket(loop, a)
        self.s = ws.WsLinkSocket(loop, self.link)
        self.got = []
        self.errors = []
        self.closed = []
        self.s.on('data', self.got.append)
        self.s.on('error', self.errors.append)
        self.s.on('close', lambda: self.closed.append(True))

    async def asyncTearDown(self):
        self.s.destroy()
        self.peer.close()

    async def received(self, cond):
        buf = bytearray()
        await until(lambda: (buf.extend(drain(self.peer)), cond(bytes(buf)))[1])
        return bytes(buf)

    async def test_writes_before_the_upgrade_flush_after_the_101_in_order(self):
        """Invariant: the hub's hello, written before the upgrade, is queued (counted) and sent right after the 101."""
        calls = []
        self.s.write(b'hello,', calls.append)
        self.s.write(b'world', calls.append)
        self.assertEqual(self.s.writable_length, 11)
        self.peer.send(UPGRADE)
        data = await self.received(lambda b: b'\r\n\r\n' in b and len(split_head(b)[1]) >= 2 * 2 + 11)
        head, rest = split_head(data)
        self.assertTrue(head.startswith('HTTP/1.1 101 '))
        self.assertIn(f'Sec-WebSocket-Accept: {ws.ws_accept(KEY)}', head)
        self.assertEqual(server_frames(rest), [(ws.OP_BINARY, b'hello,'), (ws.OP_BINARY, b'world')])
        await until(lambda: len(calls) == 2)
        self.assertEqual(calls, [None, None])

    async def test_each_write_calls_back_once_after_its_bytes_leave(self):
        """Invariant (python-hub-own-write-path): a write's callback runs once, after its last frame left the process,
        never before; a write past WS_PAYLOAD_MAX is several frames with one callback."""
        self.peer.send(UPGRADE)
        await self.received(lambda b: b'\r\n\r\n' in b)
        calls = []
        big = os.urandom(ws.WS_PAYLOAD_MAX + 5)
        self.s.write(big, calls.append)
        self.assertEqual(calls, [], 'deferred, as LinkSocket defers')
        data = await self.received(lambda b: len(b) >= len(big) + 10 + 2)
        self.assertEqual(server_frames(data), [(ws.OP_BINARY, big[:ws.WS_PAYLOAD_MAX]), (ws.OP_BINARY, big[ws.WS_PAYLOAD_MAX:])])
        await until(lambda: calls)
        for _ in range(5):
            await asyncio.sleep(0)
        self.assertEqual(calls, [None])
        self.assertEqual(self.s.writable_length, 0)

    async def test_destroy_is_synchronous_and_fails_pending_callbacks(self):
        """Invariant: destroy() tears the link down at once (the hub's teardown is synchronous) and every write not
        yet sent, queued before the upgrade included, hears of it."""
        calls = []
        self.s.write(b'queued', calls.append)
        self.s.destroy()
        self.assertTrue(self.s.destroyed)
        self.assertTrue(self.link.destroyed)
        await until(lambda: calls)
        self.assertIsInstance(calls[0], ConnectionAbortedError)
        late = []
        self.assertFalse(self.s.write(b'late', late.append))
        await until(lambda: late)
        self.assertIsInstance(late[0], ConnectionAbortedError)

    async def test_ping_is_answered_and_data_is_unmasked(self):
        """Invariant: a ping is answered with a pong carrying its payload through the link and never surfaces as
        data; masked data is emitted unmasked."""
        self.peer.send(UPGRADE)
        await self.received(lambda b: b'\r\n\r\n' in b)
        self.peer.send(masked(ws.OP_PING, b'are you there') + masked(ws.OP_BINARY, b'payload'))
        data = await self.received(lambda b: len(b) >= 2 + 13)
        self.assertEqual(server_frames(data), [(ws.OP_PONG, b'are you there')])
        await until(lambda: self.got)
        self.assertEqual(self.got, [b'payload'])

    async def test_a_refused_request_gets_the_vectors_status_and_closes(self):
        """Invariant: a request that is no WebSocket upgrade gets the refusal (426 for a plain GET, as the vectors
        say), then the link ends; the socket reports WS_UPGRADE."""
        self.peer.send(b'GET / HTTP/1.1\r\nHost: x\r\n\r\n')
        data = await self.received(lambda b: b'\r\n\r\n' in b)
        self.assertTrue(data.startswith(b'HTTP/1.1 426 '))
        self.assertIn(b'Sec-WebSocket-Version: 13', data)
        self.assertEqual([e.code for e in self.errors], ['WS_UPGRADE'])
        await until(lambda: self.closed)

    async def test_a_text_frame_is_closed_1003(self):
        """Invariant: a text frame breaks the carriage: close 1003, WS_PROTOCOL, the link destroyed."""
        self.peer.send(UPGRADE)
        await self.received(lambda b: b'\r\n\r\n' in b)
        self.peer.send(masked(ws.OP_TEXT, b'hello'))
        data = await self.received(lambda b: len(b) >= 4)
        self.assertEqual(server_frames(data), [(ws.OP_CLOSE, (1003).to_bytes(2, 'big'))])
        self.assertEqual([e.code for e in self.errors], ['WS_PROTOCOL'])
        self.assertTrue(self.link.destroyed)


if __name__ == '__main__':
    unittest.main()
