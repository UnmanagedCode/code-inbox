"""The announce path of the record codec (docs/protocol.md → Records): what a hub needs to judge an `announce` it is
given. Field tables and limits are wire/spec.json's; the checks below are the codec's rules, restated for a hub."""
import base64
import binascii

from . import jsjson
from .identity import fingerprint, verify_signature
from .wire import WIRE, pattern

R = WIRE['records']
RECORD_MAX_BYTES = R['RECORD_MAX_BYTES']
ANNOUNCE_MAX_BYTES = R['ANNOUNCE_MAX_BYTES']
BODY_MAX_BYTES = R['BODY_MAX_BYTES']
FILE_MAX_BYTES = R['FILE_MAX_BYTES']
FILE_NAME_MAX_BYTES = R['FILE_NAME_MAX_BYTES']
FILE_NAME_RE = pattern(R['FILE_NAME_RE'])
SHA256_RE = pattern(R['SHA256_RE'])
TS_MAX = R['TS_MAX']
DOMAIN = R['DOMAIN'].encode('utf-8')
ENVELOPE_KEYS = list(R['ENVELOPE_KEYS'])
NAME_RE = pattern(R['NAME_RE'])
FP_RE = pattern(R['FP_RE'])
ID_RE = pattern(R['ID_RE'])
B64URL_RE = pattern(R['B64URL_RE'])


def _matches(re_):
    return lambda v: isinstance(v, str) and re_.fullmatch(v) is not None


def _is_int(lo):
    return lambda v: jsjson.is_safe_integer(v) and v >= lo


_is_fp = _matches(FP_RE)
_is_id = _matches(ID_RE)
_is_name = _matches(NAME_RE)
_is_sha256 = _matches(SHA256_RE)


def _utf8_len(v):
    """Buffer.byteLength(v, 'utf8'): a lone surrogate counts as the 3 bytes of its replacement."""
    return len(v.encode('utf-8', errors='surrogatepass'))


def _is_file_name(v):
    """FILE_NAME_RE, well-formed (no lone surrogate: String.prototype.isWellFormed), at most FILE_NAME_MAX_BYTES."""
    if not isinstance(v, str) or FILE_NAME_RE.fullmatch(v) is None:
        return False
    try:
        return len(v.encode('utf-8')) <= FILE_NAME_MAX_BYTES
    except UnicodeEncodeError:
        return False


_FILE_KEYS = ('name', 'size', 'sha256')


def _is_file(v):
    return (isinstance(v, dict) and len(v) == len(_FILE_KEYS) and all(k in v for k in _FILE_KEYS)
            and _is_file_name(v['name']) and jsjson.is_safe_integer(v['size']) and 0 <= v['size'] <= FILE_MAX_BYTES
            and _is_sha256(v['sha256']))


_KINDS = {
    'fp': _is_fp,
    'id': _is_id,
    'bool': lambda v: isinstance(v, bool),
    'idOrNull': lambda v: v is None or _is_id(v),
    'text': lambda v: isinstance(v, str) and _utf8_len(v) <= BODY_MAX_BYTES,
    'file': _is_file,
    'name': _is_name,
    'false': lambda v: v is False,
}


def _field_check(kind):
    if isinstance(kind, str) and kind in _KINDS:
        return _KINDS[kind]
    if hasattr(kind, 'get') and isinstance(kind.get('int'), int):
        return _is_int(kind['int'])
    if hasattr(kind, 'get') and isinstance(kind.get('oneOf'), (list, tuple)):
        return lambda v: any(jsjson.js_equal(v, x) for x in kind['oneOf'])
    raise ValueError(f'wire spec: unknown record field kind {kind!r}')


# type → (field → check, optional fields); every type is built, so a kind this module lacks fails at import.
SCHEMA = {t: ({k: _field_check(kind) for k, kind in spec['fields'].items()}, tuple(spec.get('optional', ()))) for t, spec in R['types'].items()}


def _b64url_bytes(s):
    """Canonical base64url → bytes, or None."""
    if not isinstance(s, str) or not B64URL_RE.fullmatch(s):
        return None
    try:
        raw = base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))
    except (binascii.Error, ValueError):
        return None
    return raw if base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii') == s else None


def _payload_valid(p):
    """The payload rules every record shares, and the schema of an announce (a hub reads no other type)."""
    if not isinstance(p, dict) or p.get('type') != 'announce':
        return False
    fields, optional = SCHEMA['announce']
    if not _is_fp(p.get('signer')) or not (jsjson.is_safe_integer(p.get('ts')) and 0 <= p['ts'] <= TS_MAX):
        return False
    if any(k not in ('type', 'signer', 'ts', *fields) for k in p):
        return False
    for k, check in fields.items():
        if k not in p:
            if k in optional:
                continue
            return False
        if not check(p[k]):
            return False
    return 'to' not in p or p['to'] != p['signer']


def decode_announce(data):
    """The payload of `data` when it is a valid announce, else None: exactly the hub's test `d.ok &&
    d.payload.type === 'announce'`. Size cap, strict canonical envelope, Ed25519 signature over the domain-prefixed
    payload, signer === fingerprint(key), the payload schema, and the announce size cap."""
    if len(data) > RECORD_MAX_BYTES:
        return None
    text = bytes(data).decode('utf-8', errors='replace')
    try:
        env = jsjson.loads(text)
    except jsjson.NotJson:
        return None
    if not isinstance(env, dict) or list(env) != ENVELOPE_KEYS or not jsjson.js_equal(env['v'], R['ENVELOPE_VERSION']):
        return None
    key, payload_bytes, sig = (_b64url_bytes(env[k]) for k in ('key', 'payload', 'sig'))
    if key is None or len(key) != 32 or payload_bytes is None or sig is None or len(sig) != 64:
        return None
    canonical = jsjson.dumps({'v': R['ENVELOPE_VERSION'], 'key': env['key'], 'payload': env['payload'], 'sig': env['sig']})
    if canonical != text:
        return None
    if not verify_signature(key, DOMAIN + payload_bytes, sig):
        return None
    try:
        payload_text = payload_bytes.decode('utf-8')
        payload = jsjson.loads(payload_text)
    except (UnicodeDecodeError, jsjson.NotJson):
        return None
    if not isinstance(payload, dict) or payload.get('signer') != fingerprint(key) or not _payload_valid(payload):
        return None
    if len(data) > ANNOUNCE_MAX_BYTES:
        return None
    return payload
