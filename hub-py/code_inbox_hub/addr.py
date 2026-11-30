"""Host rules for the hub's listen address (docs/hub.md → Running the hub), judged as Node's `net.isIP` and a
`net.BlockList` judge them (wire/vectors/addr.json)."""
import ipaddress
import re

from . import jsjson
from .wire import WIRE, pattern

HOSTNAME_RE = pattern(WIRE['addr']['HOSTNAME_RE'])
PROTOS = WIRE['addr']['PROTOS']
_IPV4_RE = re.compile(r'(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}', re.ASCII)
_ZONE_RE = re.compile(r'%[0-9A-Za-z.:-]+', re.ASCII)


class HubInvalid(ValueError):
    code = 'HUB_INVALID'


def _parse_ip(host):
    """The ipaddress object of an IP literal as Node's isIP reads it (an IPv6 zone id allowed), else None."""
    if not isinstance(host, str):
        return None
    if _IPV4_RE.fullmatch(host):
        return ipaddress.IPv4Address(host)
    base, _, zone = host.partition('%')
    if '%' in host and not _ZONE_RE.fullmatch('%' + zone):
        return None
    if ':' not in base:
        return None
    try:
        return ipaddress.IPv6Address(base)
    except ValueError:
        return None


def is_host(h):
    return isinstance(h, str) and (_parse_ip(h) is not None or HOSTNAME_RE.fullmatch(h) is not None)


_V4_LOOPBACK = ipaddress.IPv4Network('127.0.0.0/8')


def is_loopback_host(host):
    """Reachable from this machine only: `localhost`, 127.0.0.0/8, ::1 and their IPv4-mapped forms. Explicit, never
    `ipaddress.is_loopback` (its meaning for mapped addresses changed in Python 3.13)."""
    if host == 'localhost':
        return True
    ip = _parse_ip(host)
    if ip is None or '%' in host:
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        if ip == ipaddress.IPv6Address('::1'):
            return True
        ip = ip.ipv4_mapped
    return ip is not None and ip in _V4_LOOPBACK


def validate_hub_listen(host, port, proto):
    """(host, port, proto) as given, or HubInvalid. `proto` is one of PROTOS exactly."""
    if not is_host(host):
        raise HubInvalid('host must be an IP address or a hostname')
    if not jsjson.is_safe_integer(port) or not 0 <= port <= 65535:
        raise HubInvalid('port must be an integer 0–65535')
    if not isinstance(proto, str) or proto not in PROTOS:
        raise HubInvalid(f"proto must be {' or '.join(PROTOS)}")
    return host, int(port), proto
