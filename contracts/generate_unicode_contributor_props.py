#!/usr/bin/env python3
"""Generate contracts/unicode-contributor-props.json from official Unicode 17.0.0 UCD files.

This script is run manually only when updating the pinned Unicode version;
normal builds and tests are strictly offline and consume the committed JSON.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import time
import urllib.request

UNICODE_VERSION = "17.0.0"
BASE_URL = f"https://www.unicode.org/Public/{UNICODE_VERSION}/ucd"
LICENSE_ID = "Unicode-3.0"
LICENSE_URL = "https://www.unicode.org/license.txt"

SOURCES: dict[str, dict[str, str]] = {
    "UnicodeData.txt": {
        "url": f"{BASE_URL}/UnicodeData.txt",
        "sha256": "2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c",
    },
    "PropList.txt": {
        "url": f"{BASE_URL}/PropList.txt",
        "sha256": "130dcddcaadaf071008bdfce1e7743e04fdfbc910886f017d9f9ac931d8c64dd",
    },
    "DerivedCoreProperties.txt": {
        "url": f"{BASE_URL}/DerivedCoreProperties.txt",
        "sha256": "24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08",
    },
    "ArabicShaping.txt": {
        "url": f"{BASE_URL}/ArabicShaping.txt",
        "sha256": "39afa01e680e27d0fd10b67a9b27be13fbaa3d0efecfb5be45991de9a0d267d0",
    },
    "IndicSyllabicCategory.txt": {
        "url": f"{BASE_URL}/IndicSyllabicCategory.txt",
        "sha256": "3fc122f4cf58b0c19268d5f810263b04ab4e1e67743386ec0e0ada9c76aec5be",
    },
    "emoji/emoji-data.txt": {
        "url": f"{BASE_URL}/emoji/emoji-data.txt",
        "sha256": "2cb2bb9455cda83e8481541ecf5b6dfda66a3bb89efa3fa7c5297eccf607b72b",
    },
    "emoji/emoji-variation-sequences.txt": {
        "url": f"{BASE_URL}/emoji/emoji-variation-sequences.txt",
        "sha256": "bb3d09ef03f206012c7532dd52dc0a21c9efddba0135ea4cf0d9201b8b9bba7e",
    },
}

FLAG_WHITE_SPACE = 1 << 0
FLAG_IGNORABLE = 1 << 1
FLAG_COMBINING_MARK = 1 << 2
FLAG_JOIN_TRANSPARENT = 1 << 3
FLAG_JOINING_LEFT = 1 << 4
FLAG_JOINING_RIGHT = 1 << 5
FLAG_JOIN_CAUSING = 1 << 6
FLAG_VIRAMA = 1 << 7
FLAG_INDIC_FOLLOW = 1 << 8
FLAG_EXTENDED_PICTOGRAPHIC = 1 << 9
FLAG_EMOJI_MODIFIER = 1 << 10
FLAG_EVS_BASE = 1 << 11
FLAG_VS16 = 1 << 12
FLAG_KEYCAP_BASE = 1 << 13

FLAGS: dict[str, int] = {
    "white_space": FLAG_WHITE_SPACE,
    "ignorable": FLAG_IGNORABLE,
    "combining_mark": FLAG_COMBINING_MARK,
    "join_transparent": FLAG_JOIN_TRANSPARENT,
    "joining_left": FLAG_JOINING_LEFT,
    "joining_right": FLAG_JOINING_RIGHT,
    "join_causing": FLAG_JOIN_CAUSING,
    "virama": FLAG_VIRAMA,
    "indic_follow": FLAG_INDIC_FOLLOW,
    "extended_pictographic": FLAG_EXTENDED_PICTOGRAPHIC,
    "emoji_modifier": FLAG_EMOJI_MODIFIER,
    "evs_base": FLAG_EVS_BASE,
    "vs16": FLAG_VS16,
    "keycap_base": FLAG_KEYCAP_BASE,
}

# Zero-ink blank glyphs outside Unicode White_Space that represent blank surface/cells:
# U+2800 BRAILLE PATTERN BLANK, U+13441 EGYPTIAN HIEROGLYPH FULL BLANK, U+13442 HALF BLANK.
EXTRA_WHITE_SPACE: set[int] = {0x2800, 0x13441, 0x13442}
# Zero-ink invisible/null formatting glyphs outside Default_Ignorable_Code_Point:
# U+16FE4 KHITAN SMALL SCRIPT FILLER, U+1D159 MUSICAL SYMBOL NULL NOTEHEAD.
EXTRA_IGNORABLE: set[int] = {0x16FE4, 0x1D159}

POLICY = (
    "Pinned Unicode 17.0.0 character classification and contextual shaping table for "
    "contributor names across Go and TypeScript: collapses White_Space (plus zero-ink "
    "blanks U+2800/U+13441/U+13442) to single ASCII space; removes Cc, Cf, Cs, Co, Cn, "
    "Default_Ignorable_Code_Point, and U+16FE4/U+1D159 except contextually valid "
    "shaping joiners (U+200C ZWNJ, U+200D ZWJ for Unicode Chapter 9 cursive shaping, "
    "Indic virama conjuncts, and UTS #51 Emoji ZWJ) and official UTS #51 emoji "
    "variation sequences (U+FE0F on registered bases and keycaps); drops "
    "unattached leading combining marks."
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


def _parse_range_token(token: str) -> range:
    if ".." in token:
        start_hex, end_hex = token.split("..", 1)
        return range(int(start_hex, 16), int(end_hex, 16) + 1)
    cp = int(token, 16)
    return range(cp, cp + 1)


def parse_property_set(text: str, target_property: str) -> set[int]:
    out: set[int] = set()
    for raw_line in text.splitlines():
        body = raw_line.split("#", 1)[0].strip()
        if not body:
            continue
        parts = [part.strip() for part in body.split(";")]
        if len(parts) >= 2 and parts[1] == target_property:
            out.update(_parse_range_token(parts[0]))
    return out


def parse_unicode_data(text: str) -> tuple[list[str], set[int]]:
    categories = ["Cn"] * 0x110000
    ccc9: set[int] = set()
    pending_first: tuple[int, str, int] | None = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(";")
        cp = int(parts[0], 16)
        name, cat, ccc = parts[1], parts[2], int(parts[3])
        if name.endswith(", First>"):
            pending_first = (cp, cat, ccc)
            continue
        if name.endswith(", Last>"):
            if pending_first is None:
                raise ValueError(f"Unmatched Last range at U+{cp:04X}")
            start_cp, start_cat, start_ccc = pending_first
            pending_first = None
            for code in range(start_cp, cp + 1):
                categories[code] = start_cat
            if start_ccc == 9:
                ccc9.update(range(start_cp, cp + 1))
            continue
        categories[cp] = cat
        if ccc == 9:
            ccc9.add(cp)
    if pending_first is not None:
        raise ValueError("Unclosed First range in UnicodeData.txt")
    return categories, ccc9


def parse_arabic_shaping(text: str) -> tuple[set[int], set[int], set[int], set[int]]:
    left: set[int] = set()
    right: set[int] = set()
    causing: set[int] = set()
    explicit_transparent: set[int] = set()
    for raw_line in text.splitlines():
        body = raw_line.split("#", 1)[0].strip()
        if not body:
            continue
        parts = [part.strip() for part in body.split(";")]
        if len(parts) < 3:
            continue
        rng = _parse_range_token(parts[0])
        joining_type = parts[2]
        if joining_type in ("L", "D"):
            left.update(rng)
        if joining_type in ("R", "D"):
            right.update(rng)
        if joining_type == "C":
            causing.update(rng)
        elif joining_type == "T":
            explicit_transparent.update(rng)
    return left, right, causing, explicit_transparent


def parse_indic_categories(text: str) -> tuple[set[int], set[int]]:
    viramas: set[int] = set()
    indic_follow: set[int] = set()
    for raw_line in text.splitlines():
        body = raw_line.split("#", 1)[0].strip()
        if not body:
            continue
        parts = [part.strip() for part in body.split(";")]
        if len(parts) < 2:
            continue
        cat = parts[1]
        rng = _parse_range_token(parts[0])
        if cat in ("Virama", "Invisible_Stacker"):
            viramas.update(rng)
        if cat in (
            "Consonant",
            "Consonant_Dead",
            "Consonant_Final",
            "Consonant_Head_Letter",
            "Consonant_Initial_Postfixed",
            "Consonant_Medial",
            "Consonant_Preceding_Repha",
            "Consonant_Prefixed",
            "Consonant_Subjoined",
            "Consonant_Succeeding_Repha",
            "Consonant_With_Stacker",
            "Vowel_Independent",
            "Vowel",
            "Avagraha",
        ):
            indic_follow.update(rng)
    return viramas, indic_follow


def parse_evs_bases(text: str) -> set[int]:
    bases: set[int] = set()
    for raw_line in text.splitlines():
        body = raw_line.split("#", 1)[0].strip()
        if not body:
            continue
        seq = body.split(";", 1)[0].strip().split()
        if len(seq) >= 2 and int(seq[1], 16) == 0xFE0F:
            bases.add(int(seq[0], 16))
    return bases


def _fetch_url_bytes(url: str, attempts: int = 4) -> bytes:
    for attempt in range(attempts):
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "kacha-ucd-generator/1.0"}
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read()
        except Exception:
            if attempt + 1 >= attempts:
                raise
            time.sleep(1)
    raise RuntimeError("unreachable")


def load_verified_sources(input_dir: Path | None) -> dict[str, str]:
    decoded: dict[str, str] = {}
    for rel, meta in SOURCES.items():
        if input_dir is not None:
            raw = (input_dir / rel).read_bytes()
        else:
            raw = _fetch_url_bytes(meta["url"])
        actual = hashlib.sha256(raw).hexdigest()
        if actual != meta["sha256"]:
            raise ValueError(
                f"{rel} SHA-256 mismatch: got {actual}, expected {meta['sha256']}"
            )
        decoded[rel] = raw.decode("utf-8")
    return decoded


def build_document(texts: dict[str, str]) -> dict[str, object]:
    categories, ccc9 = parse_unicode_data(texts["UnicodeData.txt"])
    white_space = parse_property_set(texts["PropList.txt"], "White_Space") | EXTRA_WHITE_SPACE
    default_ignorable = (
        parse_property_set(texts["DerivedCoreProperties.txt"], "Default_Ignorable_Code_Point")
        | EXTRA_IGNORABLE
    )
    joining_left, joining_right, join_causing, explicit_transparent = parse_arabic_shaping(
        texts["ArabicShaping.txt"]
    )
    isc_viramas, indic_follow = parse_indic_categories(texts["IndicSyllabicCategory.txt"])
    viramas = ccc9 | isc_viramas
    extended_pictographic = parse_property_set(
        texts["emoji/emoji-data.txt"], "Extended_Pictographic"
    )
    emoji_modifier = parse_property_set(texts["emoji/emoji-data.txt"], "Emoji_Modifier")
    evs_all_bases = parse_evs_bases(texts["emoji/emoji-variation-sequences.txt"])
    keycap_bases = {cp for cp in evs_all_bases if cp < 0x80}
    evs_bases = evs_all_bases - keycap_bases

    intervals: list[list[int]] = []
    for cp in range(0x110000):
        cat = categories[cp]
        mask = 0
        if cp in white_space:
            mask |= FLAG_WHITE_SPACE
        elif cat in ("Cc", "Cf", "Cs", "Co", "Cn") or cp in default_ignorable:
            mask |= FLAG_IGNORABLE
            if cp == 0xFE0F:
                mask |= FLAG_VS16
        else:
            if cat in ("Mn", "Mc", "Me"):
                mask |= FLAG_COMBINING_MARK
            if cat in ("Mn", "Me") or cp in explicit_transparent:
                mask |= FLAG_JOIN_TRANSPARENT
            if cp in joining_left:
                mask |= FLAG_JOINING_LEFT
            if cp in joining_right:
                mask |= FLAG_JOINING_RIGHT
            if cp in join_causing:
                mask |= FLAG_JOIN_CAUSING
            if cp in viramas:
                mask |= FLAG_VIRAMA
            if cp in indic_follow:
                mask |= FLAG_INDIC_FOLLOW
            if cp in extended_pictographic:
                mask |= FLAG_EXTENDED_PICTOGRAPHIC
            if cp in emoji_modifier:
                mask |= FLAG_EMOJI_MODIFIER
            if cp in evs_bases:
                mask |= FLAG_EVS_BASE
            if cp in keycap_bases:
                mask |= FLAG_KEYCAP_BASE
        if mask != 0:
            if intervals and intervals[-1][1] + 1 == cp and intervals[-1][2] == mask:
                intervals[-1][1] = cp
            else:
                intervals.append([cp, cp, mask])

    return {
        "unicode_version": UNICODE_VERSION,
        "sources": SOURCES,
        "policy": POLICY,
        "license": LICENSE_ID,
        "license_url": LICENSE_URL,
        "license_notice": UNICODE_LICENSE_NOTICE,
        "flags": FLAGS,
        "interval_count": len(intervals),
        "intervals": intervals,
    }


def format_json(doc: dict[str, object]) -> str:
    intervals = doc["intervals"]
    assert isinstance(intervals, list)
    meta = {k: v for k, v in doc.items() if k != "intervals"}
    head = json.dumps(meta, ensure_ascii=False, indent=2)[:-2] + ",\n"
    rows = ",\n".join(
        "    " + json.dumps(row, separators=(",", ":")) for row in intervals
    )
    return f"{head}  \"intervals\": [\n{rows}\n  ]\n}}\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--input-dir",
        type=Path,
        help="Optional local UCD directory instead of fetching from unicode.org.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=Path(__file__).resolve().with_name("unicode-contributor-props.json"),
        help="Output JSON path (defaults to contracts/unicode-contributor-props.json).",
    )
    parser.add_argument("--stdout", action="store_true", help="Write JSON to stdout.")
    args = parser.parse_args(argv)

    texts = load_verified_sources(args.input_dir)
    rendered = format_json(build_document(texts))
    if args.stdout:
        sys.stdout.write(rendered)
    else:
        args.output.write_text(rendered, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
