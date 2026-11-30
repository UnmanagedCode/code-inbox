"""Test-only parity hooks for tests/hubImpls.mjs: runs the hub on loopback and answers JSON-line commands on stdin, so
a Node test can reach what it reaches in-process on the Node hub (the stats, and the accepted sockets to cork). Not
packaged and imported by nothing in code_inbox_hub.

    python harness.py --port N --proto tcp|ws --limits JSON
    stdout: `listening <port>`, then one reply line per command
    stdin:  {"id", "op": "stats" | "cork" | "uncork" | "writableLength" | "close", "i"?: accepted socket index}
            → {"id", "ok": value} or {"id", "error": message}
    stdin EOF: exit, so a killed test leaves no process behind."""
import argparse
import asyncio
import json
import os
import sys

from code_inbox_hub.hub import create_hub
from code_inbox_hub.netio import create_server


async def main(port, proto, limits):
    loop = asyncio.get_running_loop()
    accepted = []

    def tap(accept):
        """The default server, recording each accepted socket before the hub's accept check."""
        return create_server(lambda s: (accepted.append(s), accept(s)))

    hub = create_hub(host='127.0.0.1', port=port, proto=proto, limits=limits, create_server=tap)
    bound = await hub.listen()
    print(f"listening {bound['port']}", flush=True)

    ops = {
        'stats': lambda i: hub.stats(),
        'cork': lambda i: accepted[i].cork(),
        'uncork': lambda i: accepted[i].uncork(),
        'writableLength': lambda i: accepted[i].writable_length,
        'close': lambda i: hub.close(),
    }
    eof = asyncio.Event()
    buf = bytearray()

    def on_stdin():
        data = os.read(0, 65536)
        if not data:
            loop.remove_reader(0)
            eof.set()
            return
        buf.extend(data)
        while (nl := buf.find(b'\n')) >= 0:
            line = bytes(buf[:nl])
            del buf[:nl + 1]
            cmd = json.loads(line)
            try:
                reply = {'id': cmd['id'], 'ok': ops[cmd['op']](cmd.get('i'))}
            except Exception as err:
                reply = {'id': cmd['id'], 'error': f'{type(err).__name__}: {err}'}
            print(json.dumps(reply), flush=True)

    loop.add_reader(0, on_stdin)
    await eof.wait()
    hub.close()


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=0)
    ap.add_argument('--proto', default='tcp')
    ap.add_argument('--limits', default='{}')
    args = ap.parse_args()
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(main(args.port, args.proto, json.loads(args.limits)))
    sys.exit(0)
