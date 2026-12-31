"""The hub's command line: `python -m code_inbox_hub --host H --port P --proto tcp|ws` (docs/hub-py.md). Thin wiring over hub.py; the
options, refusals and output match hub.js (wire/vectors/cli.json)."""
import asyncio
import signal
import sys

from .addr import HubInvalid, is_loopback_host, validate_hub_listen
from .hub import HUB_DEFAULT_PORT, create_hub

def usage(prog):
    """The usage text; `prog` is the command that runs this hub."""
    return f"""usage: {prog} [--host HOST] [--port PORT] [--proto PROTO]
  --host   the address to listen on (default 127.0.0.1; 0.0.0.0 or an interface IP exposes the hub)
  --port   the TCP port (default {HUB_DEFAULT_PORT}; 0 = ephemeral)
  --proto  tcp (default) or ws: ws accepts WebSocket upgrades, for a TLS tunnel (cloudflared, Tailscale Funnel) to front"""

BOOLEAN = {'help'}
STRING = {'host', 'port', 'proto'}


class UsageError(Exception):
    pass


def parse_args(argv):
    """util.parseArgs in strict mode for --host, --port and --proto (strings) and --help (boolean): no abbreviations, no short
    options, no positionals, `--name=value` or `--name value` (a value that looks like an option must use `=`), the
    last repeat wins. → {name: value}."""
    values = {}
    i = 0
    while i < len(argv):
        arg = argv[i]
        i += 1
        if arg == '--':
            if i < len(argv):
                raise UsageError(f"Unexpected argument '{argv[i]}'. This command does not take positional arguments")
            break
        if not arg.startswith('--'):
            raise UsageError(f"Unknown option '{arg}'" if arg.startswith('-') and len(arg) > 1 else f"Unexpected argument '{arg}'. This command does not take positional arguments")
        name, eq, inline = arg[2:].partition('=')
        if name not in BOOLEAN and name not in STRING:
            raise UsageError(f"Unknown option '--{name}'")
        if name in BOOLEAN:
            if eq:
                raise UsageError(f"Option '--{name}' does not take an argument")
            values[name] = True
        elif eq:
            values[name] = inline
        else:
            if i >= len(argv):
                raise UsageError(f"Option '--{name} <value>' argument missing")
            value = argv[i]
            if len(value) > 1 and value.startswith('-'):
                raise UsageError(f"Option '--{name} <value>' argument is ambiguous")
            values[name] = value
            i += 1
    return values


def config(argv, prog):
    """(host, port, proto), or None after printing why (and the usage) to stderr; exits 0 after printing help."""
    try:
        values = parse_args(argv)
        if values.get('help'):
            print(usage(prog))
            sys.exit(0)
        port = values.get('port')
        port = HUB_DEFAULT_PORT if port is None else (int(port) if len(port) <= 5 and port.isascii() and port.isdigit() else float('nan'))
        return validate_hub_listen(values.get('host', '127.0.0.1'), port, values.get('proto', 'tcp'))
    except (UsageError, HubInvalid) as err:
        print(f'{err}\n{usage(prog)}', file=sys.stderr)
        return None


def dial_address(host, port, proto):
    """The address a local client dials: host:port, or ws://HOST:PORT/ (an IPv6 host bracketed)."""
    if proto != 'ws':
        return f'{host}:{port}'
    return f"ws://{f'[{host}]' if ':' in host else host}:{port}/"


async def main(host, port, proto):
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    # Handlers that work on every platform's selector loop: the signal handler only schedules the stop. Installed
    # before listening, so a signal sent as soon as the listening line appears is never lost.
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
    hub = create_hub(host=host, port=port, proto=proto)
    try:
        bound = await hub.listen()
    except OSError as err:
        print(f'code-inbox hub: cannot listen on {host}:{port}: {err}', file=sys.stderr)
        return 1
    h = bound['host']
    print(f"code-inbox hub listening on {dial_address(h, bound['port'], proto)}", flush=True)
    if not is_loopback_host(h):
        print(f"code-inbox hub: {h} is not loopback: the port is open to the network and its traffic (records and metadata) is plaintext; to expose the hub over TLS, keep it on loopback and front it with a tunnel (--proto ws)", file=sys.stderr, flush=True)
    await stop.wait()
    hub.close()
    return 0


def run(prog='python -m code_inbox_hub'):
    cfg = config(sys.argv[1:], prog)
    if cfg is None:
        sys.exit(2)
    # An explicit selector loop: the hub drives sockets through add_reader / add_writer.
    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        code = runner.run(main(*cfg))
    sys.exit(code)


if __name__ == '__main__':
    run()
