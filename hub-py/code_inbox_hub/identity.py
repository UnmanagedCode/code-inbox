import hashlib

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

_P = 2 ** 255 - 19
# The y coordinates of the eight points of order dividing 8 (identity, order 2, order 4, order 8 twice each sign).
_SMALL_ORDER_Y = frozenset({
    0, 1, _P - 1,
    0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7,
    _P - 0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7,
})


def fingerprint(raw_pub):
    return hashlib.sha256(raw_pub).hexdigest()


def is_small_order(point32):
    """Whether a 32-byte point encoding is one of the eight small-order points, in any encoding: the sign bit is
    ignored and y is read modulo p, so non-canonical forms count too."""
    return (int.from_bytes(point32, 'little') & (2 ** 255 - 1)) % _P in _SMALL_ORDER_Y


def verify_signature(raw_pub, data, sig):
    """True when `sig` is a valid Ed25519 signature by the raw public key over `data`. Never raises.
    A small-order public key or R is refused here: Node's OpenSSL refuses them and the OpenSSL bundled with a given
    `cryptography` release may not, so the verdict is pinned explicitly (wire/vectors/records.json)."""
    try:
        raw_pub, sig = bytes(raw_pub), bytes(sig)
        if len(raw_pub) != 32 or len(sig) != 64 or is_small_order(raw_pub) or is_small_order(sig[:32]):
            return False
        Ed25519PublicKey.from_public_bytes(raw_pub).verify(sig, bytes(data))
        return True
    except Exception:
        return False
