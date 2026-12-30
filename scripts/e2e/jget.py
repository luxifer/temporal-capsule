#!/usr/bin/env python3
"""Extract a value from a JSON file: jget.py <file|-> "<python expression on d>"."""
import json
import sys

src, expr = sys.argv[1], sys.argv[2]
if src == "-":
    d = json.load(sys.stdin)
else:
    with open(src, encoding="utf-8") as f:
        d = json.load(f)
v = eval(expr, {"d": d})  # internal harness use only
if v is None:
    s = ""
elif isinstance(v, bool):
    s = "true" if v else "false"
elif isinstance(v, (dict, list)):
    s = json.dumps(v, ensure_ascii=False)
else:
    s = str(v)
print(s)
