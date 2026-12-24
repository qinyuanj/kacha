#!/usr/bin/env python3
"""桌面打包门禁：mygo.config.ts 是唯一产品版本源，当前版本必须有更新说明，历史说明不参与取版本。"""

from pathlib import Path
import base64
import re
from urllib.parse import urlsplit

CHANGELOG = Path("docs") / "release" / "changelog.md"
CHANGELOG_GROUPS = ("新增", "改进", "修复")
MAX_CHANGELOG_ITEMS = 5
MAX_CHANGELOG_ITEM_LENGTH = 72
TECHNICAL_CHANGELOG_TERMS = (
    "token",
    "OAuth",
    "HTTP",
    "API",
    "502",
    "局域网",
    "网关",
    "代理",
    "凭据",
    "Gitea",
)
DESKTOP_CONFIG = Path("mygo.config.ts")

PUBLISHER_KEY_FILE = Path("desktop") / "internal" / "updateservice" / "publisher_key.txt"

DERIVED_CHANGELOG = Path("build") / "derived" / "updater-changelog.md"
"""框架 updates.changelog 读取的构建派生说明路径（位于 .gitignore 忽略的 build/ 下）。"""
def parse_config_version(text: str) -> str | None:
    """从普通对象配置里取唯一的 version 声明。"""
    match = re.search(r"""^\s*version:\s*["']([^"']+)["']""", text, re.MULTILINE)
    return match.group(1) if match else None


def desktop_version(root: Path) -> str:
    """桌面配置声明的产品版本；缺版本时在构建前失败。"""
    version = parse_config_version((root / DESKTOP_CONFIG).read_text(encoding="utf-8"))
    if version is None:
        raise SystemExit(f"桌面配置 {DESKTOP_CONFIG.as_posix()} 里没有 version")
    return version


def changelog_section(text: str, version: str) -> list[str] | None:
    """changelog.md 里「# <版本>」那一节的行（不含标题，到下一个一级标题前）；没有这一节时 None。

    HTML 注释整段先去掉：还没定稿的内容不算已经发布。
    """
    text = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
    section: list[str] | None = None
    for line in text.splitlines():
        if line.startswith("# "):
            if section is not None:
                break
            if line[2:].strip() == version:
                section = []
        elif section is not None:
            section.append(line)
    return section


def release_notes_section(root: Path, version: str) -> str:
    """发布说明：唯一来源 docs/release/changelog.md 里当前版本那一节（含一级标题，ADR 0024）。

    发布脚本与安装器签名都从这里取说明，不另立 release-notes-<版本>.md 之类的第二份文件：
    两份说明迟早会对不上，而用户只该看到一份。
    """
    text = (root / CHANGELOG).read_text(encoding="utf-8")
    section = changelog_section(text, version)
    if section is None:
        raise SystemExit(f"更新说明 {CHANGELOG.as_posix()} 缺少当前版本 {version} 的一节")
    body = "\n".join(section).strip("\n")
    return f"# {version}\n\n{body}\n" if body else f"# {version}\n"


def changelog_review_problems(section: list[str]) -> list[str]:
    """检查当前更新说明是否克制、简练，并面向非技术用户。"""
    problems: list[str] = []
    group = None
    items = 0
    for line in section:
        if line.startswith("## "):
            group = line[3:].strip()
        elif group in CHANGELOG_GROUPS and line.startswith("- ") and line[2:].strip():
            items += 1
            item = line[2:].strip()
            if len(item) > MAX_CHANGELOG_ITEM_LENGTH:
                problems.append(
                    f"第 {items} 条有 {len(item)} 个字符，不能超过 {MAX_CHANGELOG_ITEM_LENGTH} 个字符"
                )
            terms = [term for term in TECHNICAL_CHANGELOG_TERMS if term.lower() in item.lower()]
            if terms:
                problems.append(f"第 {items} 条含技术细节：{', '.join(terms)}")
    if items > MAX_CHANGELOG_ITEMS:
        problems.append(f"共有 {items} 条，不能超过 {MAX_CHANGELOG_ITEMS} 条")
    return problems


def check_release_notes(root: Path, version: str) -> None:
    """当前版本节必须通过格式和面向用户的更新说明审查。"""
    text = (root / CHANGELOG).read_text(encoding="utf-8")
    section = changelog_section(text, version)
    where = f"更新说明 {CHANGELOG.as_posix()}"
    if section is None:
        raise SystemExit(f"{where} 缺少当前版本 {version} 的一节")
    group = None
    items = 0
    for line in section:
        if line.startswith("## "):
            group = line[3:].strip()
        elif group in CHANGELOG_GROUPS and line.startswith("- ") and line[2:].strip():
            items += 1
    if items == 0:
        raise SystemExit(f"{where} 中 {version} 一节没有条目：至少在「新增 / 改进 / 修复」之一下写一条")
    problems = changelog_review_problems(section)
    if problems:
        raise SystemExit(f"{where} 中 {version} 一节未通过审查：" + "；".join(problems))


def _strip_ts_comments(text: str) -> str:
    """去掉 TS 配置里的 // 与 /* */ 注释，保留引号字符串原样（不把 https:// 里的 // 当注释）。"""
    out: list[str] = []
    i, n = 0, len(text)
    quote = ""
    while i < n:
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = ""
            i += 1
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            while i < n and text[i] not in "\r\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _object_body(clean: str, start: int) -> str | None:
    """start 指向 '{'，返回配对括号内的文本（忽略字符串里的括号）。"""
    depth = 0
    i = start
    quote = ""
    while i < len(clean):
        ch = clean[i]
        if quote:
            if ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = ""
        elif ch in ("'", '"', "`"):
            quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return clean[start + 1:i]
        i += 1
    return None


def parse_updates_section(text: str) -> dict[str, object] | None:
    """读取 mygo.config.ts 的扁平 updates 段字段；没有 updates 段时返回 None。"""
    clean = _strip_ts_comments(text)
    m = re.search(r"\bupdates\s*:\s*\{", clean)
    if m is None:
        return None
    body = _object_body(clean, m.end() - 1)
    if body is None:
        return None

    def string_field(name: str) -> str | None:
        fm = re.search(rf"\b{re.escape(name)}\s*:\s*([\"'])(.*?)\1", body)
        return fm.group(2) if fm else None

    dm = re.search(r"\bdeltas\s*:\s*(-?\d+)\b", body)
    return {
        "url": string_field("url"),
        "publicKey": string_field("publicKey"),
        "changelog": string_field("changelog"),
        "deltas": int(dm.group(1)) if dm else None,
    }


def publisher_public_key(root: Path) -> str:
    """publisher_key.txt 内置发布者公钥（第一条非空非注释行）；读不到时 SystemExit。"""
    path = root / PUBLISHER_KEY_FILE
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as error:
        raise SystemExit(f"读取内置公钥文件 {PUBLISHER_KEY_FILE.as_posix()} 失败：{error}") from error
    for line in text.splitlines():
        value = line.strip()
        if value and not value.startswith("#"):
            return value
    raise SystemExit(f"内置公钥文件 {PUBLISHER_KEY_FILE.as_posix()} 里没有公钥")


def updater_config_problems(root: Path) -> list[str]:
    """#316 AC1：mygo.config.ts 的 updates 段与内置发布者公钥逐字一致、HTTPS 目录占位地址、deltas: 0 与派生路径对齐。"""
    config = root / DESKTOP_CONFIG
    if not config.is_file():
        return [f"缺少 {DESKTOP_CONFIG.as_posix()}"]
    try:
        block = parse_updates_section(config.read_text(encoding="utf-8"))
    except OSError as error:
        return [f"读取 {DESKTOP_CONFIG.as_posix()} 失败：{error}"]
    if block is None:
        return [f"{DESKTOP_CONFIG.as_posix()} 缺少 updates 段"]

    problems: list[str] = []
    url = block.get("url")
    parsed_url = urlsplit(url) if isinstance(url, str) else None
    if (
        parsed_url is None
        or parsed_url.scheme != "https"
        or not parsed_url.hostname
        or "?" in str(url)
        or "#" in str(url)
        or parsed_url.path.endswith("update-windows-amd64.json")
    ):
        problems.append("mygo.config.ts updates.url 必须是不带 query/fragment、不以清单文件结尾的目录 HTTPS 地址")

    raw_key = block.get("publicKey")
    if not isinstance(raw_key, str) or not raw_key:
        problems.append("mygo.config.ts updates.publicKey 必须是非空 base64 公钥字符串")
    else:
        try:
            decoded = base64.b64decode(raw_key, validate=True)
        except (ValueError, base64.binascii.Error):
            decoded = b""
        if len(decoded) != 32:
            problems.append("mygo.config.ts updates.publicKey 不是合法的 32 字节 Ed25519 base64 公钥")
        try:
            builtin = publisher_public_key(root)
        except SystemExit as error:
            problems.append(str(error))
        else:
            if raw_key != builtin:
                problems.append(
                    f"mygo.config.ts updates.publicKey（{raw_key}）与 publisher_key.txt 内置公钥（{builtin}）不逐字一致"
                )

    if block.get("deltas") != 0:
        problems.append("mygo.config.ts updates.deltas 必须为 0（首发不做增量包）")
    if block.get("changelog") != DERIVED_CHANGELOG.as_posix():
        problems.append(
            f"mygo.config.ts updates.changelog 必须指向构建派生路径 {DERIVED_CHANGELOG.as_posix()}"
        )
    return problems


def derive_updater_changelog(text: str, version: str) -> str:
    """从唯一 changelog.md 抽取 version 节：剔除 HTML 注释，标题整体降一级，供 MyGo `## <版本>` 读取。"""
    section = changelog_section(text, version)
    if section is None:
        raise SystemExit(f"更新说明 {CHANGELOG.as_posix()} 缺少当前版本 {version} 的一节")
    compact: list[str] = []
    blank = True  # 去掉节首空行
    for line in section:
        is_blank = line.strip() == ""
        if is_blank and blank:
            continue
        compact.append(("#" + line) if line.startswith("#") else line)
        blank = is_blank
    while compact and compact[-1].strip() == "":
        compact.pop()
    body = "\n".join(compact)
    return f"## {version}\n\n{body}\n" if body else f"## {version}\n"


def verify_derived_changelog(root: Path, expected_text: str) -> None:
    """字节级核对磁盘上的派生说明与期望内容逐字一致（CRLF 或篡改都拒绝）。"""
    target = root / DERIVED_CHANGELOG
    try:
        actual = target.read_bytes()
    except OSError as error:
        raise SystemExit(f"派生更新说明 {DERIVED_CHANGELOG.as_posix()} 不存在或不可读：{error}") from error
    if actual != expected_text.encode("utf-8"):
        raise SystemExit(f"派生更新说明 {DERIVED_CHANGELOG.as_posix()} 与源节派生内容不一致")


def prepare_updater_changelog(root: Path, version: str | None = None) -> Path:
    """构建前生成派生说明：先过面向用户审查门禁，写出后回读磁盘核对逐字一致。"""
    version = version or desktop_version(root)
    check_release_notes(root, version)
    raw = (root / CHANGELOG).read_text(encoding="utf-8")
    expected = derive_updater_changelog(raw, version)
    target = root / DERIVED_CHANGELOG
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(expected.encode("utf-8"))
    verify_derived_changelog(root, expected)
    return target


def validate_release_assets(manifest: dict[str, object], expected_version: str) -> None:
    """发布前核对唯一版本、目标平台、包 URL、发布者签名与更新描述一致。

    只检查可公开核对的清单字段；私钥不参与校验，也不能从哈希推导签名。
    """
    version = manifest.get("version")
    if version != expected_version or not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit(f"发布资产版本必须等于 mygo.config.ts 的 {expected_version}，当前是 {version!r}")
    if manifest.get("platform") != "windows-amd64":
        raise SystemExit(f"发布资产的平台必须是 windows-amd64，当前是 {manifest.get('platform')!r}")
    url = manifest.get("url")
    if not isinstance(url, str) or f"/v{version}/" not in url or "://" not in url:
        raise SystemExit(f"发布包 URL 必须指向 v{version} 的 Gitea Release 附件")
    signature = manifest.get("signature")
    if not isinstance(signature, str) or not signature.strip():
        raise SystemExit("发布资产缺少发布者签名：哈希不能替代更新签名")
    notes = manifest.get("notes")
    if not isinstance(notes, str) or not re.search(rf"^#\s+{re.escape(version)}\s*$", notes, re.MULTILINE):
        raise SystemExit(f"更新描述缺少当前版本 {version} 的一级标题")
