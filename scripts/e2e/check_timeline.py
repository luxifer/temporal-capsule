#!/usr/bin/env python3
"""Check GET /timeline for one profile.

Usage: check_timeline.py <timeline.json> <spec.json> <capsule_token>

- expected chronological order (ascending createdAt, id as tie-breaker);
- complete personal entries (redacted:false, mediaUrl/Mime/durationMs according to kind);
- partner entries STRICTLY redacted: keys exactly
  {id, kind, createdAt, timezone, author, redacted:true}, no secret and no media URL.
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from timeutil import parse_rfc3339  # noqa: E402

REDACTED_KEYS = {"id", "kind", "createdAt", "timezone", "author", "redacted"}


def instant(s):
    try:
        return parse_rfc3339(s)
    except ValueError as exc:
        raise AssertionError(str(exc)) from exc


def main():
    timeline_path, spec_path, token = sys.argv[1:4]
    with open(timeline_path, encoding="utf-8") as f:
        raw = f.read()
    tl = json.loads(raw)
    with open(spec_path, encoding="utf-8") as f:
        spec = json.load(f)

    ok = []

    def check(cond, msg):
        if not cond:
            raise AssertionError(msg)

    check(set(tl.keys()) >= {"profile", "entries"}, f"unexpected root keys: {sorted(tl.keys())}")
    check(tl["profile"].get("name") == spec["myName"], f"profile: {tl['profile']!r}")
    entries = tl["entries"]
    check(isinstance(entries, list), "entries is not a list")
    ids = [e.get("id") for e in entries]
    check(ids == spec["order"], f"unexpected entry order:\n  expected {spec['order']}\n  got      {ids}")
    ok.append(f"timeline {spec['myName']}: {len(entries)} entries in the expected chronological order")

    my_id = tl["profile"].get("id")
    by_id = {e["id"]: e for e in entries}

    # --- Personal entries: complete ---
    for eid, exp in spec["own"].items():
        check(eid in by_id, f"missing personal entry: {eid}")
        e = by_id[eid]
        check(e.get("redacted") is False, f"{eid}: redacted must be false")
        check(e.get("kind") == exp["kind"], f"{eid}: kind {e.get('kind')!r} != {exp['kind']!r}")
        check(e.get("text") == exp["text"], f"{eid}: text {e.get('text')!r} != {exp['text']!r}")
        check(e.get("timezone") == exp["timezone"], f"{eid}: timezone {e.get('timezone')!r}")
        check(instant(e.get("createdAt")) == instant(exp["createdAt"]), f"{eid}: createdAt {e.get('createdAt')!r}")
        check("updatedAt" in e and instant(e["updatedAt"]) >= instant(e["createdAt"]), f"{eid}: invalid updatedAt")
        check(isinstance(e.get("author"), dict) and e["author"].get("name") == spec["myName"], f"{eid}: unexpected author")
        if exp.get("mediaMime"):
            check(e.get("mediaUrl") == f"/api/capsule/{token}/media/{eid}", f"{eid}: mediaUrl {e.get('mediaUrl')!r}")
            check(e.get("mediaMime") == exp["mediaMime"], f"{eid}: mediaMime {e.get('mediaMime')!r} != {exp['mediaMime']!r}")
        else:
            for k in ("mediaUrl", "mediaMime", "durationMs"):
                check(k not in e, f"{eid} (text): key {k} should not be present")
        if exp.get("durationMs") is not None:
            check(e.get("durationMs") == exp["durationMs"], f"{eid}: durationMs {e.get('durationMs')!r} != {exp['durationMs']!r}")
        elif exp.get("kind") != "audio":
            check("durationMs" not in e, f"{eid}: durationMs should not be present outside audio")
    ok.append(f"timeline {spec['myName']}: personal entries complete (text, photo, audio, media, durations)")

    # --- Partner entries: strict redaction ---
    for eid, exp in spec["partner"].items():
        check(eid in by_id, f"missing partner entry: {eid}")
        e = by_id[eid]
        check(set(e.keys()) == REDACTED_KEYS,
              f"{eid}: wrong redacted keys: {sorted(e.keys())} (expected exactly {sorted(REDACTED_KEYS)})")
        check(e.get("redacted") is True, f"{eid}: redacted must be true")
        check(e.get("kind") == exp["kind"], f"{eid}: kind {e.get('kind')!r}")
        check(e.get("timezone") == exp["timezone"], f"{eid}: timezone {e.get('timezone')!r}")
        check(instant(e.get("createdAt")) == instant(exp["createdAt"]), f"{eid}: createdAt {e.get('createdAt')!r}")
        author = e.get("author")
        check(isinstance(author, dict) and author.get("name") == exp["authorName"], f"{eid}: author {author!r}")
        check(set(author.keys()) <= {"id", "name"} and "id" in author, f"{eid}: author has extra fields: {sorted(author.keys())}")
        check(author.get("id") != my_id, f"{eid}: author.id must not be the current profile's id")
    ok.append(f"timeline {spec['myName']}: {len(spec['partner'])} partner entries strictly redacted (6 keys, no content)")

    # --- No partner secret in the raw response ---
    blob = raw + "\n" + json.dumps(tl, ensure_ascii=False) + "\n" + json.dumps(tl, ensure_ascii=True)
    for needle in spec["forbidden"]:
        check(needle not in blob, f"leak: \"{needle}\" present in the timeline response of {spec['myName']}")
    ok.append(f"timeline {spec['myName']}: no partner text, caption or secret in the raw response")

    for line in ok:
        print(f"  ok - [timeline] {line}")


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL [timeline] {exc}", file=sys.stderr)
        sys.exit(1)
    except Exception as exc:  # invalid JSON, missing file…
        print(f"FAIL [timeline] unexpected error: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
