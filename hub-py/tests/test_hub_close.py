"""`close()` works from anywhere, as Node's `createHub().close()` does: not only from inside the running loop."""
import asyncio
import json
import unittest

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

from code_inbox_hub.frames import HELLO_VERSION, encode_frame
from code_inbox_hub.handshake import proof_bytes
from code_inbox_hub.hub import create_hub
from code_inbox_hub.identity import fingerprint
import base64


def b64(b):
    return base64.urlsafe_b64encode(b).rstrip(b'=').decode()


async def read_frame(reader):
    n = int.from_bytes(await reader.readexactly(4), 'big')
    return json.loads(await reader.readexactly(n))


async def register(port):
    """A raw hub link registered under a fresh key; → (reader, writer, fp)."""
    reader, writer = await asyncio.open_connection('127.0.0.1', port)
    hello = await read_frame(reader)
    key = Ed25519PrivateKey.generate()
    raw = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    my_nonce = 'ab' * 32
    sig = key.sign(proof_bytes('hub', my_nonce, hello['nonce'], ''))
    writer.write(encode_frame({'t': 'hello', 'v': HELLO_VERSION, 'nonce': my_nonce, 'kind': 'endpoint'}))
    writer.write(encode_frame({'t': 'register', 'ids': [{'key': b64(raw), 'sig': b64(sig)}]}))
    ok = await read_frame(reader)
    assert ok == {'t': 'ok'}, ok
    return reader, writer, fingerprint(raw)


class CloseOutsideTheLoop(unittest.TestCase):
    def test_close_with_registered_links_needs_no_running_loop(self):
        """Invariant: closing a hub that holds ready links from plain synchronous code tells every link STOP and
        leaves no link behind, instead of raising for want of a running loop."""
        loop = asyncio.new_event_loop()
        try:
            hub = create_hub(port=0)

            async def setup():
                bound = await hub.listen()
                links = [await register(bound['port']) for _ in range(2)]
                while hub.stats()['fps'] != 2:
                    await asyncio.sleep(0)
                return links

            links = loop.run_until_complete(setup())
            hub.close()  # the loop is not running
            self.assertEqual(hub.stats()['links'], 0)
            self.assertIsNone(hub.stats()['listening'])

            async def bye_of(reader):
                while (f := await read_frame(reader))['t'] != 'bye':
                    pass
                return f

            async def all_byes():
                return await asyncio.gather(*[bye_of(r) for r, _, _ in links])

            byes = loop.run_until_complete(all_byes())
            self.assertEqual(byes, [{'t': 'bye', 'reason': 'STOP'}] * 2)
            async def close_clients():
                for _, w, _ in links:
                    w.close()
                for _, w, _ in links:
                    await w.wait_closed()

            loop.run_until_complete(close_clients())
        finally:
            loop.close()


if __name__ == '__main__':
    unittest.main()
