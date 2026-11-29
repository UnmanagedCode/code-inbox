"""The hub-link wire format (docs/protocol.md → Hub link wire format): a 4-byte unsigned big-endian length word, then
that many bytes. With bit 31 clear the body is UTF-8 JSON, one object with a string field `t`; with bit 31 set
(BINARY_FLAG) it is a binary frame of raw bytes: on a hub link, `data` = [u32 stream id][bytes]. Schemas are
wire/spec.json's, built once here from its closed vocabulary of field kinds; a kind this module does not implement
fails at import."""
import base64
import binascii
import math

from . import jsjson
from .wire import WIRE, pattern

F = WIRE['frames']
H = WIRE['hubLink']
R = WIRE['records']
TCP_HELLO_FRAME_MAX = F['TCP_HELLO_FRAME_MAX']
TCP_MAX_IDENTITIES = F['TCP_MAX_IDENTITIES']
HELLO_VERSION = F['HELLO_VERSION']
BINARY_FLAG = F['BINARY_FLAG']  # bit 31 of the length word: a binary frame, its length the low 31 bits
HUB_CHUNK_BYTES = H['HUB_CHUNK_BYTES']
HUB_FRAME_MAX = H['HUB_FRAME_MAX']  # every JSON hub-link frame after `ok`
HUB_DATA_ID_BYTES = H['HUB_DATA_ID_BYTES']
HUB_BINARY_MAX = HUB_DATA_ID_BYTES + HUB_CHUNK_BYTES  # a `data` body at most: the link's binary max
STREAM_ID_MAX = H['STREAM_ID_MAX']
HUB_PHASES = H['phases']
ANNOUNCE_MAX_BYTES = R['ANNOUNCE_MAX_BYTES']

B64URL_RE = pattern(R['B64URL_RE'])
NONCE_RE = pattern(F['NONCE_RE'])
FP_RE = pattern(R['FP_RE'])


class FrameError(Exception):
    """`code` is the `bye` reason the link closes with: LIMIT (a size limit) or PROTOCOL (anything else)."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def bad(what):
    raise FrameError('PROTOCOL', what)


def encode_frame(obj):
    body = jsjson.dumps(obj).encode('utf-8')
    return len(body).to_bytes(4, 'big') + body


class BinaryFrame:
    """A binary frame's body, as the decoder yields it: raw bytes, never parsed."""

    def __init__(self, body):
        self.body = body


def binary_header(n):
    """The length word of a binary frame of `n` body bytes."""
    return (BINARY_FLAG + n).to_bytes(4, 'big')


class Decoder:
    """Reassembles frames from socket chunks. `next()` yields one parsed JSON value, a BinaryFrame, or None
    (incomplete); it raises FrameError LIMIT as soon as a header declares more than the current max (`max_frame` for
    JSON, `binary_max` for binary frames, 0 refusing every one), before the body is buffered."""

    def __init__(self, max_frame, binary_max=0):
        self._max = max_frame
        self._binary_max = binary_max
        self._buf = bytearray()

    def set_max(self, n):
        self._max = n

    def set_binary_max(self, n):
        self._binary_max = n

    def pending(self):
        return len(self._buf)

    def push(self, chunk):
        self._buf += chunk

    def next(self):
        buf = self._buf
        if len(buf) < 4:
            return None
        word = int.from_bytes(buf[:4], 'big')
        binary = word >= BINARY_FLAG
        n = word - BINARY_FLAG if binary else word
        if binary and (self._binary_max == 0 or n > self._binary_max):
            raise FrameError('LIMIT', f'a binary frame of {n} bytes exceeds {self._binary_max}')
        if not binary and n > self._max:
            raise FrameError('LIMIT', f'a frame of {n} bytes exceeds {self._max}')
        if n == 0:
            raise FrameError('PROTOCOL', 'an empty frame')
        if len(buf) < 4 + n:
            return None
        body = bytes(buf[4:4 + n])
        del buf[:4 + n]
        if binary:
            return BinaryFrame(body)
        try:
            # Buffer.toString replaces invalid UTF-8; the JSON parse then judges the text.
            return jsjson.loads(body.decode('utf-8', errors='replace'))
        except jsjson.NotJson:
            raise FrameError('PROTOCOL', 'a frame is not JSON') from None


def is_obj(v):
    return isinstance(v, dict)


def exact(o, keys):
    return is_obj(o) and len(o) == len(keys) and all(k in o for k in keys)


def bytes_of(v, lo, hi, what):
    """Canonical base64url → bytes of a length in [lo, hi], or a PROTOCOL error."""
    if not isinstance(v, str) or not B64URL_RE.fullmatch(v) or len(v) > math.ceil(hi * 4 / 3):
        bad(f'{what} is not base64url')
    try:
        raw = base64.urlsafe_b64decode(v + '=' * (-len(v) % 4))
    except (binascii.Error, ValueError):
        bad(f'{what} is not canonical base64url')
    if base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii') != v:
        bad(f'{what} is not canonical base64url')
    if not lo <= len(raw) <= hi:
        bad(f'{what} has {len(raw)} bytes')
    return raw


def _ids(v):
    if not isinstance(v, list) or not 1 <= len(v) <= TCP_MAX_IDENTITIES:
        bad(f'ids must be an array of 1–{TCP_MAX_IDENTITIES}')
    out = []
    for x in v:
        if not exact(x, ['key', 'sig']):
            bad('an id is not exactly {key, sig}')
        out.append({'key': bytes_of(x['key'], 32, 32, 'key'), 'sig': bytes_of(x['sig'], 64, 64, 'sig')})
    return out


def _stream_id(parity):
    def parse(v):
        if jsjson.is_safe_integer(v) and 0 < v <= STREAM_ID_MAX and (parity is None or int(v) % 2 == parity):
            return int(v)
        return None
    return parse


def _announce(v):
    return bytes_of(v, 1, ANNOUNCE_MAX_BYTES, 'an announce')


def _is_str_matching(re_, v):
    return isinstance(v, str) and re_.fullmatch(v) is not None


# kind → (parse(value) → parsed value, or None for a value the kind refuses; message(field); transforms).
# `transforms` marks a kind whose parsed value differs from the wire value (bytes decoded). `ids` and the announce
# kinds raise their own PROTOCOL errors.
KINDS = {
    'helloVersion': (lambda v: HELLO_VERSION if jsjson.js_equal(v, HELLO_VERSION) else None, lambda k: f'hello needs v {HELLO_VERSION}', False),
    'nonce': (lambda v: v if _is_str_matching(NONCE_RE, v) else None, lambda k: 'hello needs a 64-hex nonce', False),
    'fp': (lambda v: v if _is_str_matching(FP_RE, v) else None, lambda k: f'{k} must be a fingerprint', False),
    'ids': (_ids, None, True),
    'streamId': (_stream_id(None), lambda k: f's must be an integer 1–{STREAM_ID_MAX}', False),
    'oddStreamId': (_stream_id(1), lambda k: f's must be an odd integer 1–{STREAM_ID_MAX}', False),
    'evenStreamId': (_stream_id(0), lambda k: f's must be an even integer 2–{STREAM_ID_MAX}', False),
    'announce': (_announce, None, True),
    'announceOrNull': (lambda v: None if v is None else _announce(v), None, True),
}

ENUMS = {'BYE_REASONS': F['BYE_REASONS'], 'HUB_CLOSE_REASONS': H['HUB_CLOSE_REASONS'], 'HELLO_KINDS': F['HELLO_KINDS']}

def _field_of(kind, name):
    """A field's parse(v) → value from its spec kind: a name from KINDS, or {oneOf: [...] | ENUM_NAME}."""
    if isinstance(kind, str) and kind in KINDS:
        parse, message, _ = KINDS[kind]

        def run(v):
            out = parse(v)
            if out is None and message is not None:
                bad(message(name))
            return out
        return run
    if hasattr(kind, 'get') and kind.get('oneOf') is not None:
        values = kind['oneOf']
        if isinstance(values, str):
            if values not in ENUMS:
                raise ValueError(f'wire spec: unknown enum {values!r}')
            values = ENUMS[values]
        return lambda v: v if any(jsjson.js_equal(v, x) for x in values) else bad(f'{name} is not expected here')
    raise ValueError(f'wire spec: unknown frame field kind {kind!r}')


def _schema_of(fields):
    """`fields` (name → kind, in order) → (keys, check(frame) → parsed frame): the frame has exactly `t` and the
    fields; the parsed frame is rebuilt in spec order with bytes decoded and numbers as integers."""
    parsers = [(k, _field_of(kind, k)) for k, kind in fields.items()]

    def check(f):
        out = {'t': f['t']}
        for k, parse in parsers:
            out[k] = parse(f[k])
        return out
    return ['t', *fields.keys()], check


def _checked(obj, schema):
    keys, check = schema
    if not exact(obj, keys):
        bad(f"a {obj['t']} frame must have exactly {', '.join(keys)}")
    return check(obj)


COMMON = {t: _schema_of(spec['fields']) for t, spec in F['common'].items()}
HUB_SCHEMAS = {
    'hello': COMMON['hello'],
    **{t: _schema_of(spec['fields']) for t, spec in H['frames'].items()},
    'ok': COMMON['ok'], 'ping': COMMON['ping'], 'pong': COMMON['pong'], 'bye': COMMON['bye'],
}


def _close_schema(reasons):
    return _schema_of({'s': 'streamId', 'reason': {'oneOf': ENUMS[reasons] if isinstance(reasons, str) else reasons}})


CLOSE_BY = {role: _close_schema(reasons) for role, reasons in H['closeReasonsBy'].items()}


def parse_hub_frame(obj, role, phase):
    """Validates a decoded hub-link frame received by `role` ('hub' | 'client') in `phase` against its exact schema.
    Returns the frame (`register` ids and announce `rec` as bytes); raises FrameError PROTOCOL otherwise."""
    if not is_obj(obj) or not isinstance(obj.get('t'), str):
        bad('a frame is not an object with a string t')
    t = obj['t']
    if t not in HUB_PHASES.get(role, {}).get(phase, ()):
        bad(f'a {t[:20]} frame is not allowed for the {role} in phase {phase}')
    if t == 'data':
        bad('data is a binary frame')  # parse_hub_data; a JSON one is refused like an unknown type
    return _checked(obj, CLOSE_BY[role] if t == 'close' else HUB_SCHEMAS[t])


def encode_hub_data(s, payload):
    """A binary hub-link `data` frame: [length word: BINARY_FLAG + 4 + n][u32 big-endian stream id][n raw bytes]."""
    return binary_header(HUB_DATA_ID_BYTES + len(payload)) + s.to_bytes(HUB_DATA_ID_BYTES, 'big') + payload


def parse_hub_data(body, role, phase):
    """A binary frame's body received by `role` in `phase`, as hub-link `data` → {'t': 'data', 's', 'b'}. Raises
    FrameError PROTOCOL where the phase does not list `data`, for a stream id outside 1..STREAM_ID_MAX, or for a payload
    outside 1..HUB_CHUNK_BYTES."""
    if 'data' not in HUB_PHASES.get(role, {}).get(phase, ()):
        bad(f'a data frame is not allowed for the {role} in phase {phase}')
    if len(body) <= HUB_DATA_ID_BYTES:
        bad('a data frame needs a stream id and at least one byte')
    if len(body) > HUB_BINARY_MAX:
        bad(f'a data frame carries at most {HUB_CHUNK_BYTES} bytes')
    s = int.from_bytes(body[:HUB_DATA_ID_BYTES], 'big')
    if s == 0:
        bad(f's must be an integer 1–{STREAM_ID_MAX}')
    return {'t': 'data', 's': s, 'b': body[HUB_DATA_ID_BYTES:]}
