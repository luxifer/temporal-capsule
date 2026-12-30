#!/usr/bin/env python3
"""Check the contents of the sealed ZIP (contract §4).

Usage: check_zip.py <capsule.zip> <meta.json>

meta.json: openingToken, capsuleToken, downloadToken, openingBase, openAt, sealedAt,
           zipSha256, entries (expected sorted list: id, kind, text, authorName, timezone,
           createdAt, mediaMime, durationMs).
"""

import hashlib
import io
import json
import os
import re
import sys
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from timeutil import parse_rfc3339  # noqa: E402

MIME_EXT = {
    "image/jpeg": {".jpg", ".jpeg"},
    "image/png": {".png"},
    "image/webp": {".webp"},
    "image/heic": {".heic", ".heif"},
    "audio/mpeg": {".mp3"},
    "audio/mp4": {".m4a", ".mp4"},
    "audio/x-m4a": {".m4a"},
    "audio/webm": {".webm"},
    "audio/ogg": {".ogg", ".oga"},
    "audio/wav": {".wav"},
}


def instant(s):
    try:
        return parse_rfc3339(s)
    except ValueError as exc:
        raise AssertionError(str(exc)) from exc


def main():
    zip_path, meta_path = sys.argv[1:3]
    with open(meta_path, encoding="utf-8") as f:
        meta = json.load(f)
    with open(zip_path, "rb") as f:
        zip_bytes = f.read()
    real_sha = hashlib.sha256(zip_bytes).hexdigest()

    ok = []

    def check(cond, msg):
        if not cond:
            raise AssertionError(msg)

    zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    bad = zf.testzip()
    check(bad is None, f"corrupted ZIP member: {bad}")
    names = zf.namelist()
    ok.append(f"valid ZIP, {len(names)} members, SHA-256 {real_sha}")

    token = meta["openingToken"]
    capsule_token = meta["capsuleToken"]
    dl_token = meta["downloadToken"]

    # --- Safe paths, no duplicates ---
    check(len(names) == len(set(names)), "duplicate ZIP members")
    for n in names:
        check(not n.startswith("/") and "\\" not in n and ".." not in n.split("/"), f"forbidden ZIP path: {n!r}")
    ok.append("ZIP paths are relative and safe (no .., no absolute path, no duplicate)")

    # --- Root files ---
    for root_file in ("robots.txt", "_headers", "README.txt"):
        check(root_file in names, f"missing root file: {root_file}")

    robots = zf.read("robots.txt").decode("utf-8", "replace")
    check(re.search(r"(?im)^\s*user-agent:\s*\*\s*$", robots) and re.search(r"(?im)^\s*disallow:\s*/\s*$", robots),
          f"unexpected robots.txt: {robots!r}")
    ok.append("root robots.txt: User-agent: * / Disallow: /")

    headers = zf.read("_headers").decode("utf-8", "replace")
    check(re.search(r"(?im)^\s*x-robots-tag:\s*noindex,\s*nofollow,\s*noarchive\s*$", headers),
          "_headers: X-Robots-Tag: noindex, nofollow, noarchive missing")
    check(re.search(r"(?im)^\s*x-content-type-options:\s*nosniff\s*$", headers),
          "_headers: X-Content-Type-Options: nosniff missing")
    ok.append("root _headers: X-Robots-Tag (noindex, nofollow, noarchive) + X-Content-Type-Options: nosniff")

    readme = zf.read("README.txt").decode("utf-8", "replace")
    opening_url = f"{meta['openingBase'].rstrip('/')}/{token}/"
    check(token in readme, "README.txt: opening token missing")
    check(opening_url in readme, f"README.txt: opening URL {opening_url} missing")
    check("2027-12-25" in readme or "25 December 2027" in readme or "2027" in readme, "README.txt: opening date missing")
    shas_in_readme = re.findall(r"\b[0-9a-fA-F]{64}\b", readme)
    check(len(shas_in_readme) >= 1, "README.txt: no SHA-256 fingerprint")
    sha_note = ""
    if real_sha not in [s.lower() for s in shas_in_readme]:
        sha_note = f" (NOTE: SHA-256 in README.txt ({shas_in_readme[0]}) differs from the ZIP SHA ({real_sha}) — self-reference is impossible without a trick)"
    ok.append("README.txt: token, opening URL, date and SHA-256 fingerprint present" + sha_note)

    # --- Opening folder ---
    prefix = f"{token}/"
    check(f"{prefix}index.html" in names, f"{prefix}index.html missing")
    check(f"{prefix}data.js" in names, f"{prefix}data.js missing")
    assets = [n for n in names if n.startswith(f"{prefix}assets/") and not n.endswith("/")]
    check(len(assets) >= 1, f"no asset under {prefix}assets/")
    ok.append(f"folder {token}/: index.html, data.js and {len(assets)} file(s) in assets/")

    # --- index.html: relative, noindex, data.js ---
    index = zf.read(f"{prefix}index.html").decode("utf-8", "replace")
    check("noindex" in index, f"{prefix}index.html: robots noindex tag missing")
    check("data.js" in index, f"{prefix}index.html: does not load ./data.js")
    refs = re.findall(r'(?:src|href)\s*=\s*["\']([^"\']+)["\']', index)
    bad_refs = [r for r in refs if r.startswith("/") or r.startswith("http://") or r.startswith("https://") or r.startswith("//")]
    check(not bad_refs, f"{prefix}index.html: non-relative or external references: {bad_refs}")
    check("data.js" not in [r.lstrip("./") for r in bad_refs], "data.js is absolute")
    ok.append(f"index.html: noindex, relative data.js, {len(refs)} local reference(s), all relative")

    # --- data.js ---
    data_js = zf.read(f"{prefix}data.js").decode("utf-8")
    m = re.match(r"^\s*window\.__CAPSULE_ARCHIVE__\s*=\s*(\{.*\})\s*;?\s*$", data_js, re.S)
    check(m is not None, "data.js: assignment window.__CAPSULE_ARCHIVE__ = {...} not found")
    data = json.loads(m.group(1))
    check(data.get("version") == 1, f"data.js: version {data.get('version')!r} != 1")
    check(instant(data.get("openingAt")) == instant(meta["openAt"]), f"data.js: openingAt {data.get('openingAt')!r}")
    check(instant(data.get("sealedAt")) == instant(meta["sealedAt"]), f"data.js: sealedAt {data.get('sealedAt')!r}")
    entries = data.get("entries")
    check(isinstance(entries, list), "data.js: entries is not a list")
    ok.append(f"data.js: valid JSON, version 1, openingAt {data['openingAt']}, sealedAt {data['sealedAt']}, {len(entries)} entries")

    # Chronological sort (createdAt, then id)
    keys = [(instant(e["createdAt"]), e["id"]) for e in entries]
    check(keys == sorted(keys), "data.js: entries not sorted by ascending (createdAt, id)")
    ok.append("data.js: entries sorted by ascending createdAt then ascending id")

    expected = meta["entries"]
    check([e["id"] for e in entries] == [e["id"] for e in expected],
          f"data.js: unexpected ids/order: {[e['id'] for e in entries]}")
    check(len({e["id"] for e in entries}) == len(entries), "data.js: duplicate ids")

    for exp in expected:
        e = next(x for x in entries if x["id"] == exp["id"])
        eid = exp["id"]
        check(e.get("kind") == exp["kind"], f"data.js {eid}: kind {e.get('kind')!r}")
        check(e.get("text") == exp["text"], f"data.js {eid}: text {e.get('text')!r} != {exp['text']!r}")
        check(e.get("timezone") == exp["timezone"], f"data.js {eid}: timezone {e.get('timezone')!r}")
        check(instant(e.get("createdAt")) == instant(exp["createdAt"]), f"data.js {eid}: createdAt {e.get('createdAt')!r}")
        author = e.get("author")
        check(isinstance(author, dict) and author.get("name") == exp["authorName"],
              f"data.js {eid}: author {author!r} (expected {{\"name\": \"{exp['authorName']}\"}})")
        check("redacted" not in e, f"data.js {eid}: the archive must not contain a redacted marker")
        if exp["kind"] == "text":
            check("media" not in e and "mediaMime" not in e and "durationMs" not in e,
                  f"data.js {eid} (text): media/mediaMime/durationMs should not be present")
        else:
            media = e.get("media")
            mime = e.get("mediaMime")
            check(isinstance(media, str) and media and not media.startswith("/") and ".." not in media.split("/") and "://" not in media,
                  f"data.js {eid}: media {media!r} must be a relative path")
            check(media.startswith("media/"), f"data.js {eid}: media {media!r} should be under media/")
            check(f"{prefix}{media}" in names, f"{prefix}{media} missing from the ZIP")
            check(isinstance(mime, str) and mime, f"data.js {eid}: mediaMime missing")
            allowed_ext = MIME_EXT.get(mime)
            ext = "." + media.rsplit(".", 1)[-1].lower() if "." in media else ""
            if allowed_ext:
                check(ext in allowed_ext, f"data.js {eid}: extension {ext} inconsistent with mediaMime {mime}")
            if exp["kind"] == "audio":
                check(e.get("durationMs") == exp["durationMs"], f"data.js {eid}: durationMs {e.get('durationMs')!r} != {exp['durationMs']!r}")
            else:
                check("durationMs" not in e, f"data.js {eid} (photo): durationMs should not be present")
    ok.append(f"data.js: {len(entries)} entries compliant (texts, captions, authors, timezones, relative media, durations)")

    # --- No session secret / token in the archive ---
    text_exts = (".txt", ".html", ".js", ".mjs", ".css", ".json", ".webmanifest", ".svg", ".xml", ".map")
    for n in names:
        low = n.lower()
        is_media = low.startswith(f"{prefix}media/")
        if is_media:
            continue
        if low.endswith(text_exts) or low in ("robots.txt", "_headers"):
            content = zf.read(n).decode("utf-8", "replace")
            check(capsule_token not in content, f"{n}: contains the capsule token!")
            check(dl_token not in content, f"{n}: contains the download token!")
            check("capsule_session" not in content, f"{n}: contains a reference to capsule_session!")
    check(capsule_token not in data_js and dl_token not in data_js, "data.js: contains a forbidden token")
    ok.append("no capsule token, download token or session reference in the archive's text files")

    # --- All expected texts are in clear text in data.js ---
    blob = data_js + "\n" + json.dumps(data, ensure_ascii=True)
    for exp in expected:
        check(exp["text"] in blob or json.dumps(exp["text"])[1:-1] in blob, f"data.js: text of {exp['id']} missing")
    ok.append("all texts and captions are in clear text in data.js (honour rule)")

    for line in ok:
        print(f"  ok - [zip] {line}")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL [zip] {exc}", file=sys.stderr)
        sys.exit(1)
    except Exception as exc:
        print(f"FAIL [zip] unexpected error: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
