"""The handshake proofs a hub verifies (docs/protocol.md → Handshake). The domain differs from the record domain, so
a proof is never a valid record signature and a record signature never a valid proof."""
import secrets

from . import jsjson
from .frames import TCP_MAX_IDENTITIES
from .identity import fingerprint, verify_signature
from .wire import WIRE

PROOF_DOMAIN = WIRE['proof']['DOMAIN'].encode('utf-8')


def new_handshake_nonce():
    return secrets.token_hex(32)


def proof_bytes(role, prover_nonce, verifier_nonce, bound):
    return PROOF_DOMAIN + jsjson.dumps([role, prover_nonce, verifier_nonce, bound]).encode('utf-8')


def verify_proofs(ids, role, prover_nonce, verifier_nonce, bound):
    """The proven fingerprints of parsed ids [{key, sig}] (bytes), in order, or None when any proof fails, a key
    repeats, or the count is outside 1..TCP_MAX_IDENTITIES."""
    if not isinstance(ids, list) or not 1 <= len(ids) <= TCP_MAX_IDENTITIES:
        return None
    msg = proof_bytes(role, prover_nonce, verifier_nonce, bound)
    fps = []
    for i in ids:
        if not verify_signature(i['key'], msg, i['sig']):
            return None
        fp = fingerprint(i['key'])
        if fp in fps:
            return None
        fps.append(fp)
    return fps
