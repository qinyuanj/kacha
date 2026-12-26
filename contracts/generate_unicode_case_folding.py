#!/usr/bin/env python3
"""Generate contracts/unicode-case-folding.json from official Unicode 17.0.0 CaseFolding.txt.

This script is run manually only when updating the pinned Unicode version;
normal builds and tests are strictly offline and consume the committed JSON.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import urllib.request

UNICODE_VERSION = "17.0.0"
SOURCE_URL = f"https://www.unicode.org/Public/{UNICODE_VERSION}/ucd/CaseFolding.txt"
EXPECTED_SOURCE_SHA256 = "ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183"
LICENSE_ID = "Unicode-3.0"
LICENSE_URL = "https://www.unicode.org/license.txt"
STATUSES = ["C", "S"]
# Explicit compatibility override: map U+0130 (LATIN CAPITAL LETTER I WITH DOT ABOVE)
# to U+0069 ('i'), matching CaseFolding.txt status T and Go unicode.ToLower so
# Turkish dotted I (İ) deduplicates consistently with i/I across Go and TypeScript.
OVERRIDES: dict[int, int] = {0x0130: 0x0069}
OVERRIDE_POLICY = (
    "Includes Unicode CaseFolding.txt statuses C and S (1-to-1 simple case folding), "
    "plus explicit override U+0130 -> U+0069 (matching status T) so İ/i/I deduplicate "
    "identically across Go and TypeScript without runtime ToLower fallback."
)
UNICODE_LICENSE_NOTICE = (
    "UNICODE LICENSE V3\n\n"
    "COPYRIGHT AND PERMISSION NOTICE\n\n"
    "Copyright © 1991-2026 Unicode, Inc.\n\n"
    "Permission is hereby granted, free of charge, to any person obtaining a "
    "copy of data files and any associated documentation (the \"Data Files\") or "
    "software and any associated documentation (the \"Software\") to deal in the "
    "Data Files or Software without restriction, including without limitation "
    "the rights to use, copy, modify, merge, publish, distribute, and/or sell "
    "copies of the Data Files or Software, and to permit persons to whom the "
    "Data Files or Software are furnished to do so, provided that either (a) "
    "this copyright and permission notice appear with all copies of the Data "
    "Files or Software, or (b) this copyright and permission notice appear in "
    "associated Documentation.\n\n"
    "THE DATA FILES AND SOFTWARE ARE PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY "
    "KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF "
    "MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF "
    "THIRD PARTY RIGHTS.\n\n"
    "IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE "
    "BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES, "
    "OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, "
    "WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, "
    "ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA "
    "FILES OR SOFTWARE.\n\n"
    "Except as contained in this notice, the name of a copyright holder shall "
    "not be used in advertising or otherwise to promote the sale, use or other "
    "dealings in these Data Files or Software without prior written "
    "authorization of the copyright holder."
)


def parse_case_folding(raw: bytes) -> tuple[str, dict[int, int]]:
    text = raw.decode("utf-8")
    source_date = ""
    for line in text.splitlines()[:16]:
        if line.startswith("# Date:"):
            source_date = line.split(":", 1)[1].strip()
            break
    mapping: dict[int, int] = {}
    for line in text.splitlines():
        body = line.split("#", 1)[0].strip()
        if not body:
            continue
        parts = [p.strip() for p in body.split(";")]
        if len(parts) < 3:
            continue
        cp = int(parts[0], 16)
        status = parts[1]
        if status not in STATUSES:
            continue
        targets = [int(tok, 16) for tok in parts[2].split()]
        if len(targets) != 1:
            raise ValueError(f"Expected 1-to-1 mapping for status {status} at U+{cp:04X}")
        mapping[cp] = targets[0]
    for src, dst in OVERRIDES.items():
        mapping[src] = dst
    return source_date, mapping


def compress_mapping(mapping: dict[int, int]) -> tuple[list[list[int]], list[list[int]]]:
    cps = sorted(mapping.keys())
    ranges: list[list[int]] = []
    singles: list[list[int]] = []
    i = 0
    while i < len(cps):
        start = cps[i]
        delta = mapping[start] - start
        j = i + 1
        while j < len(cps) and cps[j] == start + (j - i) and (mapping[cps[j]] - cps[j]) == delta:
            j += 1
        len1 = j - i
        k = i + 1
        while k < len(cps) and cps[k] == start + 2 * (k - i) and (mapping[cps[k]] - cps[k]) == delta:
            k += 1
        len2 = k - i
        if len1 >= 2 and len1 >= len2:
            ranges.append([start, start + len1 - 1, 1, delta])
            i = j
        elif len2 >= 2:
            ranges.append([start, start + 2 * (len2 - 1), 2, delta])
            i = k
        else:
            singles.append([start, mapping[start]])
            i += 1
    return ranges, singles


def expand_table(ranges: list[list[int]], singles: list[list[int]]) -> dict[int, int]:
    out: dict[int, int] = {}
    for start, end, step, delta in ranges:
        if step not in (1, 2) or end <= start or (end - start) % step != 0:
            raise ValueError(f"Invalid range entry: {[start, end, step, delta]}")
        for cp in range(start, end + 1, step):
            if cp in out:
                raise ValueError(f"Duplicate mapping for U+{cp:04X}")
            out[cp] = cp + delta
    for src, dst in singles:
        if src in out:
            raise ValueError(f"Duplicate mapping for U+{src:04X}")
        out[src] = dst
    return out


def build_document(raw: bytes) -> dict:
    sha256 = hashlib.sha256(raw).hexdigest()
    if sha256 != EXPECTED_SOURCE_SHA256:
        raise ValueError(f"Source SHA-256 mismatch: got {sha256}, want {EXPECTED_SOURCE_SHA256}")
    source_date, mapping = parse_case_folding(raw)
    ranges, singles = compress_mapping(mapping)
    if expand_table(ranges, singles) != mapping:
        raise ValueError("Round-trip verification failed")
    return {
        "unicode_version": UNICODE_VERSION,
        "source_url": SOURCE_URL,
        "source_date": source_date,
        "source_sha256": sha256,
        "statuses": STATUSES,
        "overrides": {f"{k:04X}": f"{v:04X}" for k, v in sorted(OVERRIDES.items())},
        "override_policy": OVERRIDE_POLICY,
        "license": LICENSE_ID,
        "license_url": LICENSE_URL,
        "license_notice": UNICODE_LICENSE_NOTICE,
        "entry_count": len(mapping),
        "ranges": ranges,
        "singles": singles,
    }


def format_json(doc: dict) -> str:
    meta_keys = [k for k in doc if k not in ("ranges", "singles")]
    lines = ["{"]
    for key in meta_keys:
        lines.append(f"  {json.dumps(key)}: {json.dumps(doc[key], ensure_ascii=False)},")
    ranges_str = json.dumps(doc["ranges"], separators=(",", ":"))
    singles_str = json.dumps(doc["singles"], separators=(",", ":"))
    lines.append(f"  \"ranges\": {ranges_str},")
    lines.append(f"  \"singles\": {singles_str}")
    lines.append("}")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, help="Local CaseFolding.txt path (defaults to HTTPS download)")
    parser.add_argument("--output", type=Path, default=Path(__file__).with_name("unicode-case-folding.json"))
    parser.add_argument("--stdout", action="store_true", help="Print generated JSON to stdout instead of writing")
    args = parser.parse_args(argv)
    if args.input:
        raw = args.input.read_bytes()
    else:
        with urllib.request.urlopen(SOURCE_URL, timeout=30) as resp:
            raw = resp.read()
    rendered = format_json(build_document(raw))
    if args.stdout:
        sys.stdout.write(rendered)
    else:
        args.output.write_text(rendered, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
