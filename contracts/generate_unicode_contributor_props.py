#!/usr/bin/env python3
"""Generate contracts/unicode-contributor-props.json from official Unicode 17.0.0 UCD files.

This script is run manually only when updating the pinned Unicode version;
normal builds and tests are strictly offline and consume the committed JSON.
"""

from __future__ import annotations

import argparse
from collections.abc import Iterable, Iterator
import json
from pathlib import Path
import sys

from unicode_ucd_common import (
    LICENSE_ID,
    LICENSE_URL,
    UCD_BASE_URL,
    UNICODE_LICENSE_NOTICE,
    UNICODE_VERSION,
    load_verified_bytes,
)

SOURCES: dict[str, dict[str, str]] = {
    "UnicodeData.txt": {
        "url": f"{UCD_BASE_URL}/UnicodeData.txt",
        "sha256": "2e1efc1dcb59c575eedf5ccae60f95229f706ee6d031835247d843c11d96470c",
    },
    "PropList.txt": {
        "url": f"{UCD_BASE_URL}/PropList.txt",
        "sha256": "130dcddcaadaf071008bdfce1e7743e04fdfbc910886f017d9f9ac931d8c64dd",
    },
    "DerivedCoreProperties.txt": {
        "url": f"{UCD_BASE_URL}/DerivedCoreProperties.txt",
        "sha256": "24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08",
    },
    "ArabicShaping.txt": {
        "url": f"{UCD_BASE_URL}/ArabicShaping.txt",
        "sha256": "39afa01e680e27d0fd10b67a9b27be13fbaa3d0efecfb5be45991de9a0d267d0",
    },
    "IndicSyllabicCategory.txt": {
        "url": f"{UCD_BASE_URL}/IndicSyllabicCategory.txt",
        "sha256": "3fc122f4cf58b0c19268d5f810263b04ab4e1e67743386ec0e0ada9c76aec5be",
    },
    "emoji/emoji-data.txt": {
        "url": f"{UCD_BASE_URL}/emoji/emoji-data.txt",
        "sha256": "2cb2bb9455cda83e8481541ecf5b6dfda66a3bb89efa3fa7c5297eccf607b72b",
    },
    "emoji/emoji-variation-sequences.txt": {
        "url": f"{UCD_BASE_URL}/emoji/emoji-variation-sequences.txt",
        "sha256": "bb3d09ef03f206012c7532dd52dc0a21c9efddba0135ea4cf0d9201b8b9bba7e",
    },
    "Scripts.txt": {
        "url": f"{UCD_BASE_URL}/Scripts.txt",
        "sha256": "9f5e50d3abaee7d6ce09480f325c706f485ae3240912527e651954d2d6b035bf",
    },
    "ScriptExtensions.txt": {
        "url": f"{UCD_BASE_URL}/ScriptExtensions.txt",
        "sha256": "ec2107e58825a1586acee8e0911ce18260394ac8b87e535ca325f1ccbeb06bc6",
    },
    "PropertyValueAliases.txt": {
        "url": f"{UCD_BASE_URL}/PropertyValueAliases.txt",
        "sha256": "64e9a5f76f7a1e8b5a47d6a1f9a26522a251208f5276bdfa1559dac7cf2e827a",
    },
    "emoji/emoji-sequences.txt": {
        "url": f"https://www.unicode.org/Public/{UNICODE_VERSION}/emoji/emoji-sequences.txt",
        "sha256": "12cc8267dc33cbd11ed32bcf6fc5dc2ad9c7a77bae1bdfba2f41b1b9b3ead8dd",
    },
}

FLAG_WHITE_SPACE = 1 << 0
FLAG_IGNORABLE = 1 << 1
FLAG_COMBINING_MARK = 1 << 2
FLAG_JOIN_TRANSPARENT = 1 << 3
FLAG_JOINING_LEFT = 1 << 4
FLAG_JOINING_RIGHT = 1 << 5
FLAG_JOIN_CAUSING = 1 << 6
FLAG_EXTENDED_PICTOGRAPHIC = 1 << 9
FLAG_EMOJI_MODIFIER = 1 << 10
FLAG_EVS_BASE = 1 << 11
FLAG_VS16 = 1 << 12
FLAG_KEYCAP_BASE = 1 << 13
FLAG_EMOJI_TAG_SPEC = 1 << 14
FLAG_EMOJI_MODIFIER_BASE = 1 << 15

FLAGS: dict[str, int] = {
    "white_space": FLAG_WHITE_SPACE,
    "ignorable": FLAG_IGNORABLE,
    "combining_mark": FLAG_COMBINING_MARK,
    "join_transparent": FLAG_JOIN_TRANSPARENT,
    "joining_left": FLAG_JOINING_LEFT,
    "joining_right": FLAG_JOINING_RIGHT,
    "join_causing": FLAG_JOIN_CAUSING,
    "extended_pictographic": FLAG_EXTENDED_PICTOGRAPHIC,
    "emoji_modifier": FLAG_EMOJI_MODIFIER,
    "emoji_modifier_base": FLAG_EMOJI_MODIFIER_BASE,
    "evs_base": FLAG_EVS_BASE,
    "vs16": FLAG_VS16,
    "keycap_base": FLAG_KEYCAP_BASE,
    "emoji_tag_spec": FLAG_EMOJI_TAG_SPEC,
}

# Scripts that use pre-virama ZWJ touching conjuncts (Consonant + ZWJ + Virama + Consonant).
PRE_VIRAMA_ZWJ_SCRIPTS: frozenset[str] = frozenset({"Sinhala"})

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
    "same-script Indic consonant + optional nukta + virama, Sinhala touching conjunct "
    "consonant + ZWJ + U+0DCA + consonant, and UTS #51 Emoji ZWJ with Emoji_Modifier_Base), "
    "official UTS #51 emoji variation sequences (including ASCII bases), and "
    "RGI emoji tag sequences. Drops unattached leading combining marks."
)


def _parse_range_token(token: str) -> range:
    if ".." in token:
        start_hex, end_hex = token.split("..", 1)
        return range(int(start_hex, 16), int(end_hex, 16) + 1)
    cp = int(token, 16)
    return range(cp, cp + 1)


def property_rows(text: str) -> Iterator[list[str]]:
    for line in text.splitlines():
        body = line.partition("#")[0].strip()
        if body:
            yield [part.strip() for part in body.split(";")]


def parse_property_set(text: str, target_property: str) -> set[int]:
    return {cp for row in property_rows(text) if row[1] == target_property
            for cp in _parse_range_token(row[0])}


def parse_unicode_data(text: str) -> list[str]:
    categories = ["Cn"] * 0x110000
    start = None
    for line in text.splitlines():
        cp_hex, name, cat, _ = line.split(";", 3)
        cp = int(cp_hex, 16)
        if name.endswith(", First>"):
            start = cp
        elif name.endswith(", Last>"):
            if start is None:
                raise ValueError(f"Unmatched Last range at U+{cp:04X}")
            categories[start:cp + 1] = [cat] * (cp + 1 - start)
            start = None
        else:
            categories[cp] = cat
    if start is not None:
        raise ValueError("Unclosed First range in UnicodeData.txt")
    return categories


def parse_arabic_shaping(text: str) -> tuple[set[int], set[int], set[int], set[int]]:
    left: set[int] = set()
    right: set[int] = set()
    causing: set[int] = set()
    explicit_transparent: set[int] = set()
    for parts in property_rows(text):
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


def indic_contexts(texts: dict[str, str]) -> list[dict[str, object]]:
    # Only actual stackers can license a joiner. CCC=9 also includes killers
    # and the Brahmi number joiner. Script_Extensions overrides Script.
    isc = texts["IndicSyllabicCategory.txt"]
    viramas = parse_property_set(isc, "Virama") | parse_property_set(isc, "Invisible_Stacker")
    consonants = parse_property_set(isc, "Consonant")
    nuktas = parse_property_set(isc, "Nukta")
    relevant = viramas | consonants | nuktas
    aliases = {row[1]: row[2] for row in property_rows(texts["PropertyValueAliases.txt"])
               if row[0] == "sc"}
    scripts = {cp: {name} for spec, name in property_rows(texts["Scripts.txt"])
               for cp in _parse_range_token(spec) if cp in relevant}
    for spec, names in property_rows(texts["ScriptExtensions.txt"]):
        for cp in relevant.intersection(_parse_range_token(spec)):
            scripts[cp] = {aliases[name] for name in names.split()}
    return [
        {
            "script": script,
            "viramas": sorted(cp for cp in viramas if script in scripts[cp]),
            "nuktas": sorted(cp for cp in nuktas if script in scripts[cp]),
            "consonants": compact_ranges(cp for cp in consonants if script in scripts[cp]),
            **({"pre_virama_zwj": True} if script in PRE_VIRAMA_ZWJ_SCRIPTS else {}),
        }
        for script in sorted(set().union(*(scripts[cp] for cp in viramas)))
    ]


def compact_ranges(points: Iterable[int]) -> list[list[int]]:
    ranges: list[list[int]] = []
    for cp in sorted(points):
        if ranges and ranges[-1][1] + 1 == cp:
            ranges[-1][1] = cp
        else:
            ranges.append([cp, cp])
    return ranges


def parse_evs_bases(text: str) -> set[int]:
    bases: dict[int, set[int]] = {0xFE0E: set(), 0xFE0F: set()}
    for row in property_rows(text):
        base, selector = (int(token, 16) for token in row[0].split())
        bases[selector].add(base)
    if not bases[0xFE0E] or bases[0xFE0E] != bases[0xFE0F]:
        raise ValueError("Expected paired emoji and text variation sequences")
    return bases[0xFE0F]


def emoji_sequences(text: str, kind: str) -> list[list[int]]:
    return [[int(token, 16) for token in row[0].split()]
            for row in property_rows(text) if row[1] == kind]


def load_verified_sources(input_dir: Path | None) -> dict[str, str]:
    decoded: dict[str, str] = {}
    for rel, meta in SOURCES.items():
        local_path = (input_dir / rel) if input_dir is not None else None
        raw = load_verified_bytes(meta["url"], meta["sha256"], local_path, rel)
        decoded[rel] = raw.decode("utf-8")
    return decoded


def build_document(texts: dict[str, str]) -> dict[str, object]:
    categories = parse_unicode_data(texts["UnicodeData.txt"])
    white_space = parse_property_set(texts["PropList.txt"], "White_Space") | EXTRA_WHITE_SPACE
    default_ignorable = (
        parse_property_set(texts["DerivedCoreProperties.txt"], "Default_Ignorable_Code_Point")
        | EXTRA_IGNORABLE
    )
    joining_left, joining_right, join_causing, explicit_transparent = parse_arabic_shaping(
        texts["ArabicShaping.txt"]
    )
    extended_pictographic = parse_property_set(
        texts["emoji/emoji-data.txt"], "Extended_Pictographic"
    )
    emoji_modifier = parse_property_set(texts["emoji/emoji-data.txt"], "Emoji_Modifier")
    emoji_modifier_base = parse_property_set(
        texts["emoji/emoji-data.txt"], "Emoji_Modifier_Base"
    )
    evs_bases = parse_evs_bases(texts["emoji/emoji-variation-sequences.txt"])
    sequences = texts["emoji/emoji-sequences.txt"]
    keycap_bases = {seq[0] for seq in emoji_sequences(sequences, "Emoji_Keycap_Sequence")}
    tags = emoji_sequences(sequences, "RGI_Emoji_Tag_Sequence")
    if not tags or any(seq[0] != 0x1F3F4 or seq[-1] != 0xE007F for seq in tags):
        raise ValueError("Expected black flag RGI tag sequences")
    tag_specs = {cp for seq in tags for cp in seq[1:-1]}

    masks: dict[int, int] = {}
    for flag, points in (
        (FLAG_JOIN_TRANSPARENT, explicit_transparent),
        (FLAG_JOINING_LEFT, joining_left),
        (FLAG_JOINING_RIGHT, joining_right),
        (FLAG_JOIN_CAUSING, join_causing),
        (FLAG_EXTENDED_PICTOGRAPHIC, extended_pictographic),
        (FLAG_EMOJI_MODIFIER, emoji_modifier),
        (FLAG_EMOJI_MODIFIER_BASE, emoji_modifier_base),
        (FLAG_EVS_BASE, evs_bases),
        (FLAG_KEYCAP_BASE, keycap_bases),
        (FLAG_VS16, {0xFE0F}),
        (FLAG_EMOJI_TAG_SPEC, tag_specs),
    ):
        for cp in points:
            masks[cp] = masks.get(cp, 0) | flag
    intervals = property_intervals(categories, white_space, default_ignorable, masks)

    return {
        "unicode_version": UNICODE_VERSION,
        "sources": SOURCES,
        "policy": POLICY,
        "license": LICENSE_ID,
        "license_url": LICENSE_URL,
        "license_notice": UNICODE_LICENSE_NOTICE,
        "flags": FLAGS,
        "rgi_tag_sequences": tags,
        "indic_contexts": indic_contexts(texts),
        "interval_count": len(intervals),
        "intervals": intervals,
    }


def property_intervals(
    categories: list[str], white_space: set[int], default_ignorable: set[int], masks: dict[int, int]
) -> list[list[int]]:
    intervals: list[list[int]] = []
    for cp, cat in enumerate(categories):
        mask = masks.get(cp, 0)
        if cp in white_space:
            mask = FLAG_WHITE_SPACE
        elif cat in ("Cc", "Cf", "Cs", "Co", "Cn") or cp in default_ignorable:
            mask = FLAG_IGNORABLE | (mask & (FLAG_VS16 | FLAG_EMOJI_TAG_SPEC))
        elif cat in ("Mn", "Mc", "Me"):
            mask |= FLAG_COMBINING_MARK
            if cat != "Mc":
                mask |= FLAG_JOIN_TRANSPARENT
        if mask:
            append_interval(intervals, cp, mask)
    return intervals


def append_interval(intervals: list[list[int]], cp: int, mask: int) -> None:
    if intervals and intervals[-1][1] + 1 == cp and intervals[-1][2] == mask:
        intervals[-1][1] = cp
    else:
        intervals.append([cp, cp, mask])


def format_json(doc: dict[str, object]) -> str:
    tables = ("rgi_tag_sequences", "indic_contexts", "intervals")
    meta = {k: v for k, v in doc.items() if k not in tables}
    chunks = [json.dumps(meta, ensure_ascii=False, indent=2)[:-2]]
    for key in tables:
        rows = doc[key]
        assert isinstance(rows, list)
        body = ",\n".join("    " + json.dumps(row, separators=(",", ":")) for row in rows)
        chunks.append(f'  "{key}": [\n{body}\n  ]')
    return ",\n".join(chunks) + "\n}\n"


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
