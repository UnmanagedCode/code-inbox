"""The shared wire spec (wire/spec.json): every limit, constant and frame/record schema a hub needs, read by every
hub implementation. What only an endpoint uses stays out of it. Read-only after import."""
import json
import re
from pathlib import Path
from types import MappingProxyType

SPEC_PATH = Path(__file__).resolve().parents[2] / 'wire' / 'spec.json'


def _freeze(v):
    if isinstance(v, dict):
        return MappingProxyType({k: _freeze(x) for k, x in v.items()})
    if isinstance(v, list):
        return tuple(_freeze(x) for x in v)
    return v


WIRE = _freeze(json.loads(SPEC_PATH.read_text(encoding='utf-8')))


def pattern(source):
    """A compiled spec pattern. Spec patterns are JavaScript sources anchored with ^ and $; here `$` becomes `\\Z`
    (Python's `$` also matches before a final newline) and ASCII classes apply. Always use with `fullmatch`."""
    return re.compile(re.sub(r'(?<!\\)\$', r'\\Z', source), re.ASCII)
