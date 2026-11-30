"""WebSocket carriage, server side (docs/protocol.md → WebSocket carriage): the hub's link byte stream carried in
binary WebSocket messages (RFC 6455) so a tunnel can front the hub. The same rules as src/transport/ws.js, pinned by
wire/vectors/ws.json. Standard library only."""
import base64
import hashlib
import re

from .wire import WIRE

WS_GUID = WIRE['ws']['WS_GUID']
WS_PAYLOAD_MAX = WIRE['ws']['WS_PAYLOAD_MAX']
WS_HANDSHAKE_MAX = WIRE['ws']['WS_HANDSHAKE_MAX']

OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0, 1, 2, 8, 9, 10
CLOSE_NORMAL, CLOSE_PROTOCOL, CLOSE_UNSUPPORTED, CLOSE_TOO_BIG, NO_CODE = 1000, 1002, 1003, 1009, 1005
CONTROL_MAX = 125

_TERMINATOR = b'\r\n\r\n'
_TOKEN_RE = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", re.ASCII)
_KEY_RE = re.compile(r'[A-Za-z0-9+/]{21}[AQgw]==', re.ASCII)
_REQUEST_LINE_RE = re.compile(r'GET (/\S*) HTTP/1\.1', re.ASCII)


class WsError(Exception):
    """A broken frame stream: `code` WS_PROTOCOL or WS_LIMIT; `close_code` the close frame it is answered with."""

    def __init__(self, code, close_code, message):
        super().__init__(message)
        self.code = code
        self.close_code = close_code


def _protocol(message):
    return WsError('WS_PROTOCOL', CLOSE_PROTOCOL, message)


def ws_accept(key):
    return base64.b64encode(hashlib.sha1((key + WS_GUID).encode('latin-1')).digest()).decode('ascii')


# ---- the upgrade ----

def _split_head(raw):
    at = raw.find(_TERMINATOR)
    if at < 0:
        return 'overflow' if len(raw) >= WS_HANDSHAKE_MAX else None
    if at + len(_TERMINATOR) > WS_HANDSHAKE_MAX:
        return 'overflow'
    return raw[:at].decode('latin-1'), raw[at + len(_TERMINATOR):]


def _parse_head(head):
    first, *lines = head.split('\r\n')
    headers = {}
    for line in lines:
        colon = line.find(':')
        if colon <= 0 or not _TOKEN_RE.fullmatch(line[:colon]):
            return None
        headers.setdefault(line[:colon].lower(), []).append(line[colon + 1:].strip(' \t'))
    return first, headers


def _lists(headers, name, token):
    return any(x.strip().lower() == token for v in headers.get(name, []) for x in v.split(','))


def parse_upgrade_request(raw):
    """The client's upgrade request at the start of `raw` (bytes). → None (incomplete), ('ok', key, path, rest) or
    ('refuse', status). As ws.js's parseUpgradeRequest: bytes that cannot start `GET ` are refused 400 at once."""
    prefix = b'GET '[:min(len(raw), 4)]
    if raw[:len(prefix)] != prefix:
        return ('refuse', 400)
    split = _split_head(raw)
    if split is None:
        return None
    if split == 'overflow':
        return ('refuse', 400)
    parsed = _parse_head(split[0])
    if parsed is None:
        return ('refuse', 400)
    first, headers = parsed
    m = _REQUEST_LINE_RE.fullmatch(first)
    if not m:
        return ('refuse', 400)
    if not _lists(headers, 'upgrade', 'websocket') or not _lists(headers, 'connection', 'upgrade'):
        return ('refuse', 426)
    version = headers.get('sec-websocket-version', [])
    if version != ['13']:
        return ('refuse', 426)
    key = headers.get('sec-websocket-key', [])
    if len(key) != 1 or not _KEY_RE.fullmatch(key[0]):
        return ('refuse', 400)
    return ('ok', key[0], m.group(1), split[1])


def upgrade_response(key):
    return (f'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
            f'Sec-WebSocket-Accept: {ws_accept(key)}\r\n\r\n').encode('latin-1')


_STATUS_TEXT = {400: 'Bad Request', 426: 'Upgrade Required'}


def refusal(status):
    version = 'Sec-WebSocket-Version: 13\r\n' if status == 426 else ''
    return f'HTTP/1.1 {status} {_STATUS_TEXT[status]}\r\n{version}Connection: close\r\nContent-Length: 0\r\n\r\n'.encode('latin-1')


# ---- frames ----

def unmask(payload, key):
    """`payload` XOR the repeating 4-byte `key`, as one big-int XOR (C speed; a per-byte loop is far too slow)."""
    n = len(payload)
    if not n:
        return b''
    reps = key * (n // 4 + 1)
    return (int.from_bytes(payload, 'big') ^ int.from_bytes(reps[:n], 'big')).to_bytes(n, 'big')


def ws_header(opcode, length):
    """The header of an unmasked FIN frame (the hub is always the server)."""
    if length < 126:
        return bytes((0x80 | opcode, length))
    if length < 65536:
        return bytes((0x80 | opcode, 126)) + length.to_bytes(2, 'big')
    return bytes((0x80 | opcode, 127)) + length.to_bytes(8, 'big')


def encode_ws_frame(opcode, payload):
    return ws_header(opcode, len(payload)) + bytes(payload)


def encode_ws_write(buf):
    """One write as unmasked binary FIN frames of at most WS_PAYLOAD_MAX each."""
    view = memoryview(buf)
    return [encode_ws_frame(OP_BINARY, view[i:i + WS_PAYLOAD_MAX]) for i in range(0, len(view), WS_PAYLOAD_MAX)]


def close_frame(code):
    return encode_ws_frame(OP_CLOSE, code.to_bytes(2, 'big'))


class WsDecoder:
    """Frames arriving at the server: every frame must be masked. push(bytes); next() → ('data', bytes),
    ('ping', bytes), ('pong',), ('close', code) or None until a whole frame is here. Raises WsError as ws.js's
    createWsDecoder: WS_LIMIT from the header before the body, WS_PROTOCOL for every break (a text frame: close 1003)."""

    def __init__(self):
        self._buf = bytearray()
        self._head = None  # (fin, op, length, key) of the frame whose payload is awaited
        self._open = False  # a fragmented data message is open

    def push(self, data):
        self._buf += data

    def _read_head(self):
        b = self._buf
        fin, op, masked, length = bool(b[0] & 0x80), b[0] & 0x0F, bool(b[1] & 0x80), b[1] & 0x7F
        if b[0] & 0x70:
            raise _protocol('a frame with reserved bits set')
        if op == OP_TEXT:
            raise WsError('WS_PROTOCOL', CLOSE_UNSUPPORTED, 'a text frame: only binary messages are carried')
        if op not in (OP_CONT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG):
            raise _protocol(f'unknown opcode {op}')
        if not masked:
            raise _protocol('an unmasked frame from a client')
        if op >= OP_CLOSE and not fin:
            raise _protocol('a fragmented control frame')
        if op == OP_CONT and not self._open:
            raise _protocol('a continuation with no message open')
        if op == OP_BINARY and self._open:
            raise _protocol('a new message inside a fragmented one')
        at = 2
        if length == 126:
            if len(b) < 4:
                return False
            length, at = int.from_bytes(b[2:4], 'big'), 4
        elif length == 127:
            if len(b) < 10:
                return False
            if int.from_bytes(b[2:6], 'big'):
                raise WsError('WS_LIMIT', CLOSE_TOO_BIG, f'a frame over {WS_PAYLOAD_MAX} bytes')
            length, at = int.from_bytes(b[6:10], 'big'), 10
        if op >= OP_CLOSE and length > CONTROL_MAX:
            raise _protocol(f'a control frame over {CONTROL_MAX} bytes')
        if length > WS_PAYLOAD_MAX:
            raise WsError('WS_LIMIT', CLOSE_TOO_BIG, f'a frame of {length} bytes, over {WS_PAYLOAD_MAX}')
        if len(b) < at + 4:
            return False
        self._head = (fin, op, length, bytes(b[at:at + 4]))
        del b[:at + 4]
        return True

    def next(self):
        if self._head is None and (len(self._buf) < 2 or not self._read_head()):
            return None
        fin, op, length, key = self._head
        if len(self._buf) < length:
            return None
        self._head = None
        payload = unmask(self._buf[:length], key)
        del self._buf[:length]
        if op in (OP_CONT, OP_BINARY):
            self._open = not fin
            return ('data', payload)
        if op == OP_PING:
            return ('ping', payload)
        if op == OP_PONG:
            return ('pong',)
        if length == 1:
            raise _protocol('a close frame of one byte')
        return ('close', int.from_bytes(payload[:2], 'big') if length >= 2 else NO_CODE)


# ---- the socket ----

class WsUpgradeError(Exception):
    code = 'WS_UPGRADE'


class WsLinkSocket:
    """The hub end of a WebSocket link on a netio.LinkSocket `link`, with the surface hubconn.py uses: `on(event, fn)`
    (`data`, `error`, `close`), `write(buf, callback)`, `writable_length`, `destroyed`, `destroy()`, `destroy_soon()`.

    - Every write goes through `link.write`: one call per frame, the write's callback on its last frame, so the
      link's own per-write accounting and deferred callbacks hold (docs/hub-py.md → Write path).
    - Writes before the upgrade completes (the hub's hello) are queued in order, counted in `writable_length`, and
      sent right after the 101.
    - Teardown is synchronous: `destroy()` destroys the link at once.
    - It reads from construction (it answers the upgrade) and never pauses."""

    def __init__(self, loop, link):
        self._loop = loop
        self._link = link
        self._state = 'opening'  # 'open', 'closing'
        self._queue = []  # writes before the upgrade: (buf, callback)
        self._queued = 0
        self._head = bytearray()
        self._decoder = WsDecoder()
        self._close_sent = False
        self._refusing = False
        self._handlers = {'data': [], 'error': [], 'close': []}
        link.on('data', self._on_raw)
        link.on('error', lambda err: self._emit('error', err))
        link.on('close', self._on_close)

    def on(self, event, fn):
        self._handlers[event].append(fn)

    def _emit(self, event, *args):
        for fn in list(self._handlers[event]):
            fn(*args)

    @property
    def destroyed(self):
        return self._state == 'closing' or self._link.destroyed

    @property
    def writable_length(self):
        return self._link.writable_length + self._queued

    # ---- writing ----

    def write(self, buf, callback=None):
        if self.destroyed:
            if callback:
                self._loop.call_soon(callback, ConnectionAbortedError('the WebSocket is closed'))
            return False
        if self._state == 'opening':
            self._queue.append((buf, callback))
            self._queued += len(buf)
            return True
        self._frames(buf, callback)
        return True

    def _frames(self, buf, callback):
        view = memoryview(buf)
        n = len(view)
        if not n:
            if callback:
                self._loop.call_soon(callback, None)
            return
        for i in range(0, n, WS_PAYLOAD_MAX):
            part = view[i:i + WS_PAYLOAD_MAX]
            self._link.write(ws_header(OP_BINARY, len(part)) + part, callback if i + WS_PAYLOAD_MAX >= n else None)

    def _send_close(self, code):
        if not self._close_sent and not self._link.destroyed:
            self._close_sent = True
            self._link.write(close_frame(code))

    def _fail_queue(self):
        queue, self._queue, self._queued = self._queue, [], 0
        for _, callback in queue:
            if callback:
                self._loop.call_soon(callback, ConnectionAbortedError('the WebSocket closed before it opened'))

    # ---- reading ----

    def _on_raw(self, data):
        if self.destroyed:
            return
        if self._state != 'opening':
            self._decode(data)
            return
        self._head += data
        r = parse_upgrade_request(bytes(self._head))
        if r is None:
            return
        if r[0] == 'refuse':
            # The refusal is flushed, then the link ends: destroy() no longer aborts it.
            self._refusing = True
            self._state = 'closing'
            self._fail_queue()
            self._link.write(refusal(r[1]))
            self._link.destroy_soon()
            self._emit('error', WsUpgradeError(f'the WebSocket upgrade was refused {r[1]}'))
            return
        _, key, _, rest = r
        self._link.write(upgrade_response(key))
        self._state = 'open'
        self._head = None
        queue, self._queue, self._queued = self._queue, [], 0
        for buf, callback in queue:
            self._frames(buf, callback)
        if rest:
            self._decode(rest)

    def _decode(self, data):
        self._decoder.push(data)
        try:
            while not self.destroyed:
                f = self._decoder.next()
                if f is None:
                    return
                if f[0] == 'data':
                    if f[1]:
                        self._emit('data', f[1])
                elif f[0] == 'ping':
                    if not self._close_sent:
                        self._link.write(encode_ws_frame(OP_PONG, f[1]))
                elif f[0] == 'close':
                    self._send_close(CLOSE_NORMAL if f[1] == NO_CODE else f[1])
                    self._state = 'closing'
                    self._link.destroy_soon()
        except WsError as err:
            self._send_close(err.close_code)
            self._state = 'closing'
            self._link.destroy()
            self._emit('error', err)

    def _on_close(self):
        self._state = 'closing'
        self._fail_queue()
        self._emit('close')

    # ---- closing ----

    def destroy(self):
        if self._refusing:
            return
        self._state = 'closing'
        self._fail_queue()
        self._link.destroy()

    def destroy_soon(self):
        """A close frame (1000), then the link flushes and ends. Before the upgrade, destroy()."""
        if self.destroyed:
            return
        if self._state == 'opening':
            self.destroy()
            return
        self._send_close(CLOSE_NORMAL)
        self._state = 'closing'
        self._link.destroy_soon()
