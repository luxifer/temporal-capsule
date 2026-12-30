#!/usr/bin/env python3
"""Robust RFC3339 parser (fractions of 1 to 9 digits, Z or ±HH:MM offset).

datetime.fromisoformat on Python < 3.11/3.12 only accepts 3 or 6 fraction digits
and not always the Z suffix: we normalise here to compare instants.
"""
import re
from datetime import datetime, timedelta, timezone

_RFC3339 = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$"
)


def parse_rfc3339(value):
    if not isinstance(value, str):
        raise ValueError(f"missing date or not a string: {value!r}")
    m = _RFC3339.match(value.strip())
    if not m:
        raise ValueError(f"invalid RFC3339 date: {value!r}")
    y, mo, d, h, mi, se, frac, tz = m.groups()
    micro = int((frac or "0").ljust(6, "0")[:6])
    if tz in ("Z", "z"):
        off = timezone.utc
    else:
        sign = 1 if tz[0] == "+" else -1
        off = timezone(sign * timedelta(hours=int(tz[1:3]), minutes=int(tz[4:6])))
    return datetime(int(y), int(mo), int(d), int(h), int(mi), int(se), micro, tzinfo=off)
