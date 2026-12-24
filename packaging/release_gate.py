#!/usr/bin/env python3
"""桌面打包门禁：mygo.config.ts 是唯一产品版本源，当前版本必须有更新说明，历史说明不参与取版本。"""

from pathlib import Path
import base64
import re
import subprocess
import tempfile
from urllib.parse import urlsplit

TARGET = "windows-amd64"
DESCRIPTOR = f"update-{TARGET}.json"
CHECKSUMS = "SHA256SUMS"
VERIFY_RELEASE_TOOL = ("go", "run", "./desktop/cmd/verifyrelease")
FORMAL_VERSION_RE = re.compile(r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$")


def ensure_formal_version(version: str) -> str:
    """在组装任何资产路径或请求 tag 前校验正式版本号 X.Y.Z。"""
    if not isinstance(version, str) or not FORMAL_VERSION_RE.fullmatch(version):
        raise SystemExit(f"正式版本号必须是 X.Y.Z 格式（无 v 前缀与预发布后缀），当前是 {version!r}")
    return version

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


MAX_DESCRIPTOR_BYTES = 1 << 20
MAX_PACKAGE_BYTES = 512 << 20
MAX_CHECKSUMS_BYTES = 64 << 10


def verify_release_signatures(
    staged_dir: Path,
    version: str,
    *,
    repo_root: Path,
    changelog_path: Path,
) -> None:
    """唯一事实校验：调用 desktop/cmd/verifyrelease 用内置公钥验证五件套双签名、SHA256SUMS 与派生说明。

    不在 Python 侧复写验签、哈希或 JSON 规则，保证门禁与客户端语义只有一份。
    """
    command = [
        *VERIFY_RELEASE_TOOL,
        "-dir",
        str(staged_dir),
        "-version",
        version,
        "-changelog",
        str(changelog_path),
    ]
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


def _read_snapshot_file(path: Path, max_bytes: int) -> bytes:
    try:
        with path.open("rb") as stream:
            data = stream.read(max_bytes + 1)
    except OSError as error:
        raise SystemExit(f"读取发布资产失败 {path.name}：{error}") from error
    if not data:
        raise SystemExit(f"发布五件套资产为空：{path.name}；完整资产就绪前不发布")
    if len(data) > max_bytes:
        raise SystemExit(f"发布资产 {path.name} 大小超过上限（最大 {max_bytes} 字节）")
    return data


def verify_release_bundle(
    release_dir: Path,
    version: str,
    *,
    repo_root: Path,
    changelog_root: Path | None = None,
) -> dict[str, bytes]:
    """冻结五件套字节快照，并在隔离暂存目录调用 Go verifyrelease 统一核验。

    返回字典的顺序即上传顺序（update-windows-amd64.json 严格最后）。调用方上传与读回核对只能用这份快照，
    不得再重读磁盘文件（防预检后替换文件的 TOCTOU）。所有哈希、签名、JSON 与说明校验由 Go verifyrelease 完成。
    """
    version = ensure_formal_version(version)
    names = five_release_asset_names(version)
    limits = {
        archive_name(version): MAX_PACKAGE_BYTES,
        installer_name(version): MAX_PACKAGE_BYTES,
        installer_sig_name(version): MAX_CHECKSUMS_BYTES,
        CHECKSUMS: MAX_CHECKSUMS_BYTES,
        DESCRIPTOR: MAX_DESCRIPTOR_BYTES,
    }
    snapshot: dict[str, bytes] = {}
    for name in names:
        path = release_dir / name
        if not path.is_file():
            raise SystemExit(f"发布五件套资产不齐：缺少 {name}；完整资产就绪前不发布")
        snapshot[name] = _read_snapshot_file(path, limits[name])

    notes_root = repo_root if changelog_root is None else changelog_root
    try:
        raw_changelog = (notes_root / CHANGELOG).read_text(encoding="utf-8")
    except OSError as error:
        raise SystemExit(f"读取唯一更新说明 {notes_root / CHANGELOG} 失败：{error}") from error
    derived_text = derive_updater_changelog(raw_changelog, version)

    with tempfile.TemporaryDirectory() as tmp:
        staged = Path(tmp) / "staged"
        staged.mkdir()
        for name, data in snapshot.items():
            (staged / name).write_bytes(data)
        derived_file = Path(tmp) / "updater-changelog.md"
        derived_file.write_bytes(derived_text.encode("utf-8"))
        verify_release_signatures(staged, version, repo_root=repo_root, changelog_path=derived_file)

    return snapshot
