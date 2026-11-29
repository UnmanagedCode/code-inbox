"""The shared wire vectors (wire/vectors/*.json) against the Python hub's modules. The Node runner
(tests/vectors.test.mjs) runs the same files, so a vector fixes what both hubs must do."""
import json
import re
import unittest
from pathlib import Path

from code_inbox_hub import wire
from code_inbox_hub.addr import HubInvalid, is_host, is_loopback_host, validate_hub_listen
from code_inbox_hub import frames
from code_inbox_hub.frames import BinaryFrame, FrameError, Decoder, encode_frame, encode_hub_data, parse_hub_data, parse_hub_frame
from code_inbox_hub.handshake import proof_bytes, verify_proofs
from code_inbox_hub import records
from code_inbox_hub.records import decode_announce

VECTORS = Path(__file__).resolve().parents[2] / 'wire' / 'vectors'


def vector(name):
    return json.loads((VECTORS / f'{name}.json').read_text(encoding='utf-8'))


FILL = {'A': 'A', 'B': '[', 'E': ']'}


def expand(s):
    return re.sub(r'\$([ABE])\{(\d+)\}', lambda m: FILL[m.group(1)] * int(m.group(2)), s)


def expand_deep(v):
    if isinstance(v, str):
        return expand(v)
    if isinstance(v, list):
        return [expand_deep(x) for x in v]
    if isinstance(v, dict):
        return {k: expand_deep(x) for k, x in v.items()}
    return v


def plain(v):
    """Parsed frames carry bytes; vectors write them {hex}."""
    if isinstance(v, (bytes, bytearray)):
        return {'hex': bytes(v).hex()}
    if isinstance(v, list):
        return [plain(x) for x in v]
    if isinstance(v, dict):
        return {k: plain(x) for k, x in v.items()}
    return v


class FrameVectors(unittest.TestCase):
    def test_encode_frame_writes_the_exact_bytes(self):
        """A frame is a 4-byte big-endian length and compact UTF-8 JSON in insertion order."""
        for c in vector('frames')['encode']:
            self.assertEqual(encode_frame(c['obj']).hex(), c['hex'], c['name'])

    def test_decoder_reproduces_the_decode_vectors(self):
        """Split and coalesced input reassembles; a header over the max is LIMIT before the body arrives; a zero
        length or a non-JSON body is PROTOCOL; the frames before a bad one are still yielded."""
        for c in vector('frames')['decode']:
            d = Decoder(c['maxFrame'], c.get('binaryMax', 0))
            got, error = [], None
            try:
                for chunk in c['chunks']:
                    d.push(bytes.fromhex(chunk))
                    while (f := d.next()) is not None:
                        got.append({'binary': f.body.hex()} if isinstance(f, BinaryFrame) else f)
            except FrameError as err:
                error = err.code
            self.assertEqual(got, c['frames'], c['name'])
            self.assertEqual(error, c.get('error'), c['name'])

    def test_parse_hub_frame_reproduces_the_parse_vectors(self):
        """A hub-link frame is accepted exactly when role, phase and every field fit, with JavaScript's reading of
        the JSON; everything else is PROTOCOL."""
        for c in vector('frames')['parseHub']:
            raw = bytes.fromhex(c['hex']) if 'hex' in c else expand(c['text']).encode('utf-8')
            d = Decoder(1 << 30)
            d.push(len(raw).to_bytes(4, 'big') + raw)
            try:
                got = {'frame': plain(parse_hub_frame(d.next(), c['role'], c['phase']))}
            except FrameError as err:
                got = {'error': err.code}
            self.assertEqual(got, expand_deep(c['expect']), c['name'])


    def test_encode_hub_data_writes_the_exact_bytes(self):
        """A binary data frame: the length word with bit 31 set, the u32 stream id, the raw bytes; no base64."""
        for c in vector('frames')['encodeHubData']:
            self.assertEqual(encode_hub_data(c['s'], bytes.fromhex(c['payload'])).hex(), c['hex'], c['name'])

    def test_parse_hub_data_reproduces_the_vectors(self):
        """A data body is a stream id 1..STREAM_ID_MAX and 1..HUB_CHUNK_BYTES bytes, where the phase lists data."""
        fill = lambda f: f['byte'] * f['n']
        for c in vector('frames')['parseHubData']:
            body = bytes.fromhex(c['hex'] if 'hex' in c else c['id'] + fill(c['fill']))
            expect = c['expect']
            if 'frame' in expect and 'fill' in expect['frame']['b']:
                expect = {'frame': {**expect['frame'], 'b': {'hex': fill(expect['frame']['b']['fill'])}}}
            try:
                got = {'frame': plain(parse_hub_data(body, c['role'], c['phase']))}
            except FrameError as err:
                got = {'error': err.code}
            self.assertEqual(got, expect, c['name'])

    def test_binary_constants_are_the_specs(self):
        self.assertEqual((frames.BINARY_FLAG, frames.HUB_DATA_ID_BYTES, frames.STREAM_ID_MAX, frames.HELLO_VERSION),
                         (wire.WIRE['frames']['BINARY_FLAG'], wire.WIRE['hubLink']['HUB_DATA_ID_BYTES'], wire.WIRE['hubLink']['STREAM_ID_MAX'], wire.WIRE['frames']['HELLO_VERSION']))
        self.assertFalse(hasattr(frames, 'HUB_DATA_MAX'))
        self.assertNotIn('chunk', frames.KINDS)


class RecordVectors(unittest.TestCase):
    def test_decode_announce_accepts_exactly_the_announce_vectors(self):
        """A hub accepts a record as an announce exactly when the vector says so (`announce`)."""
        for c in vector('records')['records']:
            raw = bytes.fromhex(c['repeat']['hex']) * c['repeat']['n'] if 'repeat' in c else bytes.fromhex(c['hex'])
            self.assertEqual(decode_announce(raw) is not None, c['announce'], c['name'])

    def test_record_field_kinds_reproduce_the_kind_vectors(self):
        """Each kind the spec's record types use reads a value as Node's kind does (records.py builds them all)."""
        cases = vector('kinds')['kinds']
        self.assertEqual(sorted({c['kind'] for c in cases}), ['file', 'text'])
        for c in cases:
            self.assertEqual(records._KINDS[c['kind']](c['value']), c['ok'], f"{c['kind']}: {c['name']}")

    def test_file_constants_are_the_specs(self):
        r = wire.WIRE['records']
        self.assertEqual((records.FILE_MAX_BYTES, records.FILE_NAME_MAX_BYTES), (r['FILE_MAX_BYTES'], r['FILE_NAME_MAX_BYTES']))
        self.assertNotIn('body', records._KINDS)


class ProofVectors(unittest.TestCase):
    def test_proof_bytes_match(self):
        for c in vector('proofs')['proofBytes']:
            self.assertEqual(proof_bytes(c['role'], c['proverNonce'], c['verifierNonce'], c['bound']).hex(), c['hex'], f"{c['role']} {c['bound']}")

    def test_verify_proofs_reproduces_the_vectors(self):
        for c in vector('proofs')['verifyProofs']:
            ids = [{'key': bytes.fromhex(i['key']), 'sig': bytes.fromhex(i['sig'])} for i in c['ids']]
            self.assertEqual(verify_proofs(ids, c['role'], c['proverNonce'], c['verifierNonce'], c['bound']), c['fps'], c['name'])


class AddrVectors(unittest.TestCase):
    def test_hosts_loopback_and_listen(self):
        v = vector('addr')
        for c in v['isHost']:
            self.assertEqual(is_host(c['host']), c['ok'], f"isHost {c['host']!r}")
        for c in v['isLoopbackHost']:
            self.assertEqual(is_loopback_host(c['host']), c['ok'], f"isLoopbackHost {c['host']!r}")
        for c in v['validateHubListen']:
            if c['ok']:
                self.assertEqual(validate_hub_listen(c['host'], c['port']), (c['host'], c['port']), str(c))
            else:
                with self.assertRaises(HubInvalid, msg=str(c)):
                    validate_hub_listen(c['host'], c['port'])


class SpecVectors(unittest.TestCase):
    def test_the_spec_is_read_only(self):
        """No module can change a limit another module reads."""
        with self.assertRaises(TypeError):
            wire.WIRE['hub']['HUB_MAX_LINKS'] = 1
        with self.assertRaises((AttributeError, TypeError)):
            wire.WIRE['frames']['BYE_REASONS'].append('X')


if __name__ == '__main__':
    unittest.main()
