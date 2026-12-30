#!/usr/bin/env python3
"""List the local src/href references of an HTML file (one per line)."""
import re
import sys

html = open(sys.argv[1], encoding="utf-8", errors="replace").read()
for r in re.findall(r"""(?:src|href)\s*=\s*["']([^"']+)["']""", html):
    r = r.strip()
    if not r or r.startswith(("#", "http://", "https://", "//", "data:", "mailto:", "javascript:", "blob:")):
        continue
    print(r)
