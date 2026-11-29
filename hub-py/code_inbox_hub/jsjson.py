"""JavaScript's reading of JSON text and numbers, which the wire format is defined against: what a Node hub accepts,
a Python hub must accept, and nothing more."""
import json


class NotJson(Exception):
    pass


def _refuse_constant(name):
    raise NotJson(name)


def loads(text):
    """JSON.parse: NaN and Infinity are refused, a duplicate key keeps the last value, nesting too deep for the
    parser is "not JSON"."""
    try:
        return json.loads(text, parse_constant=_refuse_constant)
    except (ValueError, RecursionError) as err:
        raise NotJson(str(err)) from None


def dumps(obj):
    """JSON.stringify for the values a hub writes: compact, insertion order, no escaping of non-ASCII."""
    return json.dumps(obj, separators=(',', ':'), ensure_ascii=False, allow_nan=False)


MAX_SAFE = 2 ** 53 - 1


def is_safe_integer(v):
    """Number.isSafeInteger of a parsed JSON value: 1e0 and 2.0 are the integers 1 and 2; true is no number."""
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return abs(v) <= MAX_SAFE
    return isinstance(v, float) and v == v and abs(v) <= MAX_SAFE and v.is_integer()


def js_equal(a, b):
    """`a === b` (and `includes`) for parsed JSON values: 2.0 equals 2, true equals nothing numeric."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    return a is None and b is None
