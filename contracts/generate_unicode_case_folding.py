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

from unicode_ucd_common import (
    LICENSE_ID,
    LICENSE_URL,
    UCD_BASE_URL,
    UNICODE_LICENSE_NOTICE,
    UNICODE_VERSION,
    fetch_url_bytes,
)

SOURCE_URL = f"{UCD_BASE_URL}/CaseFolding.txt"
EXPECTED_SOURCE_SHA256 = "ff8d8fefbf123574205085d6714c36149eb946d717a0c585c27f0f4ef58c4183"
STATUSES = ["C", "S", "F"]
# Explicit compatibility override: map U+0130 (LATIN CAPITAL LETTER I WITH DOT ABOVE)
# to U+0069 ('i'), matching CaseFolding.txt status T and Go unicode.ToLower so
# Turkish dotted I (İ) deduplicates consistently with i/I across Go and TypeScript.
OVERRIDES: dict[int, int] = {0x0130: 0x0069}
OVERRIDE_POLICY = (
    "Includes Unicode CaseFolding.txt statuses C and S (1-to-1 simple case folding in "
    "ranges/singles) plus status F (1-to-many full case folding overrides in full_mappings), "
    "with explicit compatibility override U+0130 -> U+0069 (matching status T) in both "
    "simple and full modes so İ/i/I deduplicate identically across Go and TypeScript "
    "without runtime ToLower fallback."
)


def parse_case_folding(raw: bytes) -> tuple[str, dict[int, int], dict[int, list[int]]]:
    text = raw.decode("utf-8")
    source_date = ""
    for line in text.splitlines()[:16]:
        if line.startswith("# Date:"):
            source_date = line.split(":", 1)[1].strip()
            break
    mapping: dict[int, int] = {}
    full_mapping: dict[int, list[int]] = {}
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
        if status == "F":
            if len(targets) < 2:
                raise ValueError(f"Expected 1-to-many mapping for status F at U+{cp:04X}")
            full_mapping[cp] = targets
        else:
            if len(targets) != 1:
                raise ValueError(f"Expected 1-to-1 mapping for status {status} at U+{cp:04X}")
            mapping[cp] = targets[0]
    for src, dst in OVERRIDES.items():
        mapping[src] = dst
        full_mapping.pop(src, None)
    return source_date, mapping, full_mapping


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
    source_date, mapping, full_mapping = parse_case_folding(raw)
    ranges, singles = compress_mapping(mapping)
    if expand_table(ranges, singles) != mapping:
        raise ValueError("Round-trip verification failed")
    full_mappings = [[cp, *targets] for cp, targets in sorted(full_mapping.items())]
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
        "full_entry_count": len(full_mappings),
        "ranges": ranges,
        "singles": singles,
        "full_mappings": full_mappings,
    }


def format_json(doc: dict) -> str:
    meta_keys = [k for k in doc if k not in ("ranges", "singles", "full_mappings")]
    lines = ["{"]
    for key in meta_keys:
        lines.append(f"  {json.dumps(key)}: {json.dumps(doc[key], ensure_ascii=False)},")
    ranges_str = json.dumps(doc["ranges"], separators=(",", ":"))
    singles_str = json.dumps(doc["singles"], separators=(",", ":"))
    full_str = json.dumps(doc["full_mappings"], separators=(",", ":"))
    lines.append(f"  \"ranges\": {ranges_str},")
    lines.append(f"  \"singles\": {singles_str},")
    lines.append(f"  \"full_mappings\": {full_str}")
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
        raw = fetch_url_bytes(SOURCE_URL)
    rendered = format_json(build_document(raw))
    if args.stdout:
        sys.stdout.write(rendered)
    else:
        args.output.write_text(rendered, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
