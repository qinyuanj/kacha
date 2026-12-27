"""Shared Unicode 17.0.0 UCD metadata and SHA-256 verified loader for contract generators.

Generator scripts are run manually only when updating the pinned Unicode version;
normal builds and tests are strictly offline and consume the committed JSON tables.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
import time
import urllib.request

UNICODE_VERSION = "17.0.0"
UCD_BASE_URL = f"https://www.unicode.org/Public/{UNICODE_VERSION}/ucd"
LICENSE_ID = "Unicode-3.0"
LICENSE_URL = "https://www.unicode.org/license.txt"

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


def fetch_url_bytes(url: str, user_agent: str = "kacha-ucd-generator/1.0", attempts: int = 4) -> bytes:
    for attempt in range(attempts):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": user_agent})
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.read()
        except Exception:
            if attempt + 1 >= attempts:
                raise
            time.sleep(1)
    raise RuntimeError("unreachable")


def load_verified_bytes(
    url: str,
    expected_sha256: str,
    local_path: Path | None,
    label: str,
) -> bytes:
    raw = local_path.read_bytes() if local_path is not None else fetch_url_bytes(url)
    actual = hashlib.sha256(raw).hexdigest()
    if actual != expected_sha256:
        raise ValueError(f"{label} SHA-256 mismatch: got {actual}, expected {expected_sha256}")
    return raw
