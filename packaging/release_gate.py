#!/usr/bin/env python3
"""桌面打包门禁：mygo.config.ts 是唯一产品版本源，当前版本必须有更新说明，历史说明不参与取版本。"""

from collections.abc import Iterable
from pathlib import Path
import base64
import hashlib
import json
import re
import subprocess
import tempfile
from urllib.parse import urlsplit

TARGET = "windows-amd64"
DESCRIPTOR = f"update-{TARGET}.json"
CHECKSUMS = "SHA256SUMS"
VERIFY_RELEASE_TOOL = ("go", "run", "./desktop/cmd/verifyrelease")
_FORMAL_VERSION_RE = re.compile(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$")
_CHECKSUM_LINE_RE = re.compile(r"^([0-9a-f]{64})  (\S+)$")
_H1_LINE_RE = re.compile(r"^#\s+\S", re.MULTILINE)
_H2_LINE_RE = re.compile(r"^##\s+(.+)$", re.MULTILINE)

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
    try:
        value = _literal_config(text).get("version")
    except ValueError:
        return None
    return value if isinstance(value, str) and value else None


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


_CONFIG_TOKEN = re.compile(r'''\s+|//[^\r\n\u2028\u2029]*|/\*[\s\S]*?\*/|"[^"\\\r\n]*"|'[^'\\\r\n]*'|[A-Za-z_][A-Za-z_0-9]*|-?(?:0|[1-9][0-9]*)|[{}\[\]:,;]''')

# MyGo cmd/mygo Config 与 Updates 结构体的 json tag（MyGo 用 encoding/json 反序列化，
# 对 tag 做不区分大小写匹配且后出现的同名/同折叠键覆盖先出现的）。
_PROTECTED_TOP_KEYS = (
    "name", "slug", "identifier", "version", "copyright", "publisher", "license", "icon", "main", "out",
    "webBasePath", "bindings", "devUrl", "devCommand", "buildCommand", "frontendDist", "resources",
    "resourcesExclude", "urlSchemes", "fileAssociations", "i18n", "updates", "macos", "windows", "linux",
    "ios", "android",
)
_PROTECTED_UPDATE_KEYS = (
    "publicKey", "github", "tagPrefix", "url", "s3", "privateKey", "publicKeys", "privateKeys", "changelog", "deltas",
)
_ASCII_CONFIG_KEY = re.compile(r"^[A-Za-z_][A-Za-z_0-9]*$")


def _check_canonical_protected_keys(obj: dict[str, object], protected: tuple[str, ...], where: str) -> None:
    fold_map = {key.casefold(): key for key in protected}
    seen_fold: dict[str, str] = {}
    for key in obj:
        if not key.isascii() or not _ASCII_CONFIG_KEY.fullmatch(key):
            raise ValueError(f"{where}属性名必须为规范 ASCII 标识符，不接受 {key!r}")
        folded = key.casefold()
        if folded in seen_fold:
            raise ValueError(f"{where}存在大小写等价重复属性：{seen_fold[folded]} 与 {key}")
        seen_fold[folded] = key
        canonical = fold_map.get(folded)
        if canonical is not None and key != canonical:
            raise ValueError(f"{where}受保护字段必须使用规范拼写 {canonical}，不接受 {key}")


def _literal_config(text: str) -> dict[str, object]:
    """只接受 export default 字面对象；表达式、转义和重复属性一律拒绝。"""
    tokens: list[str] = []
    pos = 0
    while pos < len(text):
        match = _CONFIG_TOKEN.match(text, pos)
        if not match:
            raise ValueError("配置只支持普通字面对象")
        token = match[0]
        if not token.isspace() and not token.startswith(("//", "/*")):
            tokens.append(token)
        pos = match.end()
    stream = iter(tokens)
    head = next(stream, None)

    def take() -> str:
        nonlocal head
        if head is None:
            raise ValueError("配置不完整")
        token, head = head, next(stream, None)
        return token

    def expect(token: str) -> None:
        if take() != token:
            raise ValueError(f"配置预期 {token}")

    def value(depth: int) -> object:
        token = take()
        if depth > 16:
            raise ValueError("配置嵌套过深")
        if token in ("{", "["):
            close = "}" if token == "{" else "]"
            fields: dict[str, object] = {}
            items: list[object] = []
            while head != close:
                if token == "{":
                    key = take()
                    if key.startswith(('"', "'")):
                        key = key[1:-1]
                    elif not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", key):
                        raise ValueError("配置属性名必须为字面量")
                    if key == "__proto__" or key in fields:
                        raise ValueError(f"配置属性重复或不支持：{key}")
                    expect(":")
                    fields[key] = value(depth + 1)
                else:
                    items.append(value(depth + 1))
                if head != close:
                    expect(",")
            expect(close)
            return fields if token == "{" else items
        if token.startswith(('"', "'")):
            return token[1:-1]
        if token[0] in "-0123456789":
            return int(token)
        if token in ("true", "false", "null"):
            return {"true": True, "false": False, "null": None}[token]
        raise ValueError("配置属性值必须为字面量")

    expect("export")
    expect("default")
    parsed = value(0)
    if head == ";":
        take()
    if head is not None or not isinstance(parsed, dict):
        raise ValueError("配置必须只导出一个普通字面对象")
    _check_canonical_protected_keys(parsed, _PROTECTED_TOP_KEYS, "顶层配置")
    if isinstance(parsed.get("updates"), dict):
        _check_canonical_protected_keys(parsed["updates"], _PROTECTED_UPDATE_KEYS, "updates 段")
    return parsed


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
        block = _literal_config(config.read_text(encoding="utf-8")).get("updates")
    except (OSError, ValueError) as error:
        return [f"读取 {DESKTOP_CONFIG.as_posix()} 失败：{error}"]
    if not isinstance(block, dict):
        return [f"{DESKTOP_CONFIG.as_posix()} 缺少 updates 段"]

    problems: list[str] = []
    url = block.get("url")
    try:
        parsed_url = urlsplit(url) if isinstance(url, str) else None
    except ValueError:
        parsed_url = None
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

    if type(block.get("deltas")) is not int or block["deltas"] != 0:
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


def archive_name(version: str) -> str:
    return f"kacha-{version}-{TARGET}.tar.gz"


def installer_name(version: str) -> str:
    return f"kacha-setup-{version}-amd64.exe"


def installer_sig_name(version: str) -> str:
    return installer_name(version) + ".sig"


def hashed_release_asset_names(version: str) -> tuple[str, ...]:
    """SHA256SUMS 覆盖的四项资产文件名。"""
    return (archive_name(version), installer_name(version), installer_sig_name(version), DESCRIPTOR)


def five_release_asset_names(version: str) -> tuple[str, ...]:
    """五件套发布资产文件名（update-windows-amd64.json 严格位于最后，对齐上传顺序）。"""
    return (archive_name(version), installer_name(version), installer_sig_name(version), CHECKSUMS, DESCRIPTOR)


def expected_manifest_notes(root: Path, version: str) -> str:
    """从唯一 changelog.md 按 `## <版本>` 派生规则算出 MyGo 更新描述期望的 notes 正文。"""
    raw = (root / CHANGELOG).read_text(encoding="utf-8")
    derived = derive_updater_changelog(raw, version)
    lines = derived.splitlines()
    if not lines or lines[0] != f"## {version}":
        raise SystemExit(f"派生更新说明缺少「## {version}」标题")
    body = "\n".join(lines[1:]).strip()
    if not body:
        raise SystemExit(f"派生更新说明「## {version}」正文为空")
    return body


def parse_checksums_strict(text: str, expected_names: Iterable[str]) -> dict[str, str]:
    """严格解析 SHA256SUMS：64 位小写 hex + 双空格 + 文件名，拒绝缺失、多余、重复或格式错误行。"""
    expected = set(expected_names)
    normalized = text.replace("\r\n", "\n")
    if normalized.endswith("\n"):
        normalized = normalized[:-1]
    if not normalized:
        raise SystemExit(f"{CHECKSUMS} 为空；拒绝发布")
    parsed: dict[str, str] = {}
    for lineno, line in enumerate(normalized.split("\n"), start=1):
        match = _CHECKSUM_LINE_RE.fullmatch(line)
        if not match:
            raise SystemExit(f"{CHECKSUMS} 第 {lineno} 行格式非法：{line!r}（期望「64位小写hex  文件名」）")
        digest, name = match.group(1), match.group(2)
        if name in parsed:
            raise SystemExit(f"{CHECKSUMS} 存在重复条目：{name}")
        if name not in expected:
            raise SystemExit(f"{CHECKSUMS} 包含多余条目：{name}")
        parsed[name] = digest
    missing = sorted(expected.difference(parsed))
    if missing:
        raise SystemExit(f"{CHECKSUMS} 缺少条目：{', '.join(missing)}；拒绝发布")
    return parsed


def validate_release_assets(
    manifest: dict[str, object],
    expected_version: str,
    *,
    expected_notes: str | None = None,
) -> None:
    """发布前核对 MyGo 更新描述字段：唯一版本、归档 URL、大小、signature2 与派生说明一致。"""
    version = manifest.get("version")
    if version != expected_version or not isinstance(version, str) or not _FORMAL_VERSION_RE.fullmatch(version):
        raise SystemExit(f"发布资产版本必须等于 mygo.config.ts 的 {expected_version}，当前是 {version!r}")

    url = manifest.get("url")
    expected_archive = archive_name(version)
    parsed = urlsplit(url.strip()) if isinstance(url, str) else None
    if (
        not isinstance(url, str)
        or parsed is None
        or parsed.scheme not in ("http", "https")
        or not parsed.netloc
        or not parsed.path.endswith("/" + expected_archive)
    ):
        raise SystemExit(f"发布包 URL 必须是指向归档 {expected_archive} 的合法 http/https 地址，当前是 {url!r}")

    size = manifest.get("size")
    if type(size) is not int or size <= 0:
        raise SystemExit(f"更新描述的归档 size 必须是正整数，当前是 {size!r}")

    signature2 = manifest.get("signature2")
    if not isinstance(signature2, str) or not signature2.strip():
        raise SystemExit("发布资产缺少发布者 signature2：哈希或旧 signature 不能替代 signature2")

    notes = manifest.get("notes")
    if not isinstance(notes, str) or not notes.strip():
        raise SystemExit("更新描述缺少说明内容（notes 为空）")
    trimmed = notes.replace("\r\n", "\n").strip()
    if _H1_LINE_RE.search(trimmed):
        raise SystemExit(f"更新描述说明不得包含旧版一级标题（# ...），必须来自 ## {version} 派生说明")
    has_own_h2 = False
    for match in _H2_LINE_RE.finditer(trimmed):
        heading = match.group(1).strip()
        first = heading.split()[0].removeprefix("v") if heading.split() else ""
        if first == version:
            has_own_h2 = True
        else:
            raise SystemExit(f"更新描述说明包含非当前版本的二级标题「## {heading}」")
    if expected_notes is not None:
        want = expected_notes.replace("\r\n", "\n").strip()
        if trimmed != want and trimmed != f"## {version}\n\n{want}":
            raise SystemExit(f"更新描述说明与 docs/release/changelog.md 派生的 ## {version} 节不一致")
    elif not has_own_h2 and not any(
        line.strip() in ("### 新增", "### 改进", "### 修复") for line in trimmed.splitlines()
    ):
        raise SystemExit(f"更新描述说明缺少 ## {version} 标题或 ### 新增 / 改进 / 修复 派生分组")
    elif has_own_h2 and not any(
        line.strip() and not line.strip().startswith("## ") for line in trimmed.splitlines()
    ):
        raise SystemExit(f"更新描述说明仅有 ## {version} 标题，缺少正文条目")


def verify_release_signatures(
    release_dir: Path,
    version: str,
    *,
    repo_root: Path,
    changelog_path: Path | None = None,
) -> None:
    """调用 desktop/cmd/verifyrelease 用仓库内置公钥做五件套双验签（.exe.sig + signature2）。

    内置公钥与 Ed25519 / mygo-update-file-2 规则只在 Go 侧维护一份，避免 Python 复写导致漂移。
    """
    command = [*VERIFY_RELEASE_TOOL, "-dir", str(release_dir), "-version", version]
    if changelog_path is not None:
        command.extend(["-changelog", str(changelog_path)])
    try:
        result = subprocess.run(
            command,
            cwd=repo_root,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as error:
        raise SystemExit(f"运行发布验签失败（需要 Go 工具链）：{error}") from error
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise SystemExit("发布签名验证失败：" + (detail or "五件套签名与内置发布者公钥对不上"))


def verify_release_bundle(
    release_dir: Path,
    version: str,
    *,
    repo_root: Path,
    changelog_root: Path | None = None,
) -> list[Path]:
    """五件套统一发布门禁：齐全非空、SHA256SUMS 严格一致、清单元数据合法、Go 侧双验签通过。"""
    names = five_release_asset_names(version)
    paths = [release_dir / name for name in names]
    missing = [path.name for path in paths if not path.is_file() or path.stat().st_size <= 0]
    if missing:
        raise SystemExit(f"发布五件套资产不齐或为空：{', '.join(missing)}；完整资产就绪前不发布")

    hashed_names = hashed_release_asset_names(version)
    checksums = parse_checksums_strict((release_dir / CHECKSUMS).read_text(encoding="utf-8"), hashed_names)
    for name in hashed_names:
        actual = hashlib.sha256((release_dir / name).read_bytes()).hexdigest()
        if actual != checksums[name]:
            raise SystemExit(f"{name} 与 {CHECKSUMS} 不一致；拒绝发布")

    descriptor_path = release_dir / DESCRIPTOR
    try:
        manifest = json.loads(descriptor_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise SystemExit(f"更新描述 {DESCRIPTOR} 不是有效 JSON：{error}") from error
    if not isinstance(manifest, dict):
        raise SystemExit(f"更新描述 {DESCRIPTOR} 不是 JSON 对象")

    archive_size = (release_dir / archive_name(version)).stat().st_size
    if manifest.get("size") != archive_size:
        raise SystemExit(
            f"更新描述 size（{manifest.get('size')!r}）与归档 {archive_name(version)} 字节数（{archive_size}）不一致"
        )

    notes_root = repo_root if changelog_root is None else changelog_root
    derived_text: str | None = None
    expected_notes: str | None = None
    if (notes_root / CHANGELOG).is_file():
        derived_text = derive_updater_changelog((notes_root / CHANGELOG).read_text(encoding="utf-8"), version)
        expected_notes = expected_manifest_notes(notes_root, version)

    validate_release_assets(manifest, version, expected_notes=expected_notes)

    if derived_text is not None:
        with tempfile.TemporaryDirectory() as tmp:
            derived_file = Path(tmp) / "updater-changelog.md"
            derived_file.write_bytes(derived_text.encode("utf-8"))
            verify_release_signatures(release_dir, version, repo_root=repo_root, changelog_path=derived_file)
    else:
        verify_release_signatures(release_dir, version, repo_root=repo_root)
    return paths
