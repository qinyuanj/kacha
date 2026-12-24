#!/usr/bin/env python3
"""桌面验证：预检、打包脚本单测、前端单测/类型/死代码、Go 测试、debug 构建与前端质量门禁。

默认（未传 --tasks）执行全部本机命令，不运行 e2e。--tasks 按 #291 任务组选择本机子集（e2e 由 workflow 独立步骤执行）。
--quality 表示合入集成分支前的发版门禁（CRAP 与重复检查，不含变异测试）；--base 显式指定质量比较基线。
"""

import argparse
import ast
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import threading
import time

import ci_plan
import release_gate

ROOT = Path(__file__).resolve().parent.parent
BUILD_OUTPUTS = (Path("build"), Path("client") / "target")
CLIENT = Path("client")
LOCKFILE = CLIENT / "package-lock.json"
INSTALL_RECORD = CLIENT / "node_modules" / ".package-lock.json"
INSTALL_HINT = "npm --prefix client ci"
REPORTED_PACKAGES = 3

# #260：token 归属与传输边界——用户自带、桌面直连 Gitea、权限受限、核心画板离线。
TOKEN_DOC_REQUIREMENTS = {
    "adr": ("用户自带", "直连 Gitea", "权限", "离线"),
    "glossary": ("用户自带", "权限", "直接用于 Gitea API"),
    "readme": ("用户自带", "权限", "直连 Gitea", "离线"),
}
# 服务端统一写 token 的要求已经作废：文档里再出现「服务端……必须/需要……token」就是回归。
SERVER_TOKEN_REQUIREMENT = re.compile(r"(?:服务端|服务器|中继)[^。\n]{0,16}?(?:必须|需要|要求)[^。\n]{0,16}token", re.IGNORECASE)
LEGACY_TOKEN_NAMES = ("FEEDBACK_GITEA_TOKEN",)
TOKEN_SOURCE_FILES = (
    Path("client/src/core/feedback.ts"),
    Path("desktop/internal/feedbackservice/feedbackservice.go"),
    Path("desktop/internal/feedbackservice/gitea.go"),
    Path("packaging/build_desktop.py"),
    Path("packaging/publish_release.py"),
)
TYPECHECK = ["npm", "--prefix", "client", "run", "typecheck"]
LINT_DEAD = ["npm", "--prefix", "client", "run", "lint:dead"]
# 前端单测直接产出 LCOV 覆盖率供 quality.py 复用；Phase 2 让轻量 unittest 先与它并行，
# 避开 vitest 与 go test 满核编译迎头争用。
CLIENT_TEST = [
    "npm",
    "--prefix",
    "client",
    "test",
    "--",
    "--coverage",
    "--coverage.reporter=lcov",
    "--coverage.reportsDirectory=target/coverage",
]
QUALITY = [sys.executable, "packaging/quality.py", "--use-existing-coverage"]
GO_TEST = ["go", "test", "./..."]
# #229 的验收要求用 -race 证明诊断导出与日志记录并发安全。定向到 diagnostics 一个包：
# 整仓跑 -race 太慢，本机内存也有限。--race 需要 cgo，执行前先看工具链（见 race_toolchain_available）。
RACE = ["go", "test", "-race", "./desktop/internal/diagnostics/..."]
DEBUG_BUILD = [sys.executable, "packaging/build_desktop.py", "--debug", "--skip-install"]
PACKAGING_TESTS = [sys.executable, "-m", "unittest", "discover", "-s", "packaging/tests"]
RACE_NOTICE = ("未运行 -race：本机没有可用的 C 工具链（-race 需要 cgo）。"
               "装上 gcc 后这条会真正执行；这里只说明未运行，不静默跳过。")
QUALITY_SKIPPED_NOTICE = ("未运行质量门禁：前置前端单测失败，无法复用其 LCOV 覆盖率产物；"
                          "这里明确标为未运行，绝不静默标通过。")
# knip 单次瞬时飙升约 +6.7 GB Commit Charge（本机红线 23,060 MB，见 docs/adr/0020），
# Phase 1 先同步跑完 typecheck -> lint:dead，既能 5s 内快速反馈，又与 Phase 2 重负载彻底隔离。
PHASE1_COMMANDS = (
    TYPECHECK,
    LINT_DEAD,
)
# Phase 2 受控并发（max_workers=2）：链 A 前端覆盖率单测 -> 质量门禁；
# 链 B 轻量打包单测 -> Go 测试 -> -race -> debug 构建（与前端单测错峰，避免满核编译争用）。
PHASE2_MAX_WORKERS = 2
PHASE2_CHAINS = (
    (CLIENT_TEST, QUALITY),
    (PACKAGING_TESTS, GO_TEST, RACE, DEBUG_BUILD),
)
# #291 第二阶段任务组 → verify.py 内命令的唯一映射（ci_plan._task_commands 复用此常量，不复制命令清单）。
# docs 由进程内 preflight + documentation_preflight 完成；e2e 属于 workflow 独立步骤，不在 verify.py 内运行。
TASK_COMMANDS: dict[str, tuple[list[str], ...]] = {
    "docs": (),
    "frontend": (TYPECHECK, LINT_DEAD, CLIENT_TEST, QUALITY),
    "backend": (GO_TEST, RACE),
    "packaging": (PACKAGING_TESTS,),
    "build": (DEBUG_BUILD,),
}
TASKS_HELP = (
    "逗号分隔的任务组子集（合法值：" + ",".join(ci_plan.TASK_ORDER) + "）。"
    "不传时保持默认全量；传了则按选择执行并预检，未选择项在汇总标为未运行（计划未选择）。"
)


def _parse_args(argv: list[str]) -> tuple[argparse.Namespace, list[str] | None]:
    """解析参数并严格校验 --tasks，返回 (namespace, 规范排序去重后的任务组或 None)。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--quality", action="store_true",
                        help="发版门禁：CRAP 与重复检查（与默认验证同一组步骤，不跑变异测试）")
    parser.add_argument("--base")
    parser.add_argument("--tasks", help=TASKS_HELP)
    args = parser.parse_args(argv)
    selected: list[str] | None = None
    if args.tasks is not None:
        parts = args.tasks.split(",")
        # 空串、空段（如 "docs,"）或未知任务名（如 "quality"）一律拒绝
        if any(part not in ci_plan.TASK_ORDER for part in parts):
            parser.error(f"--tasks 含空段或未知任务组 {args.tasks!r}（合法值：{','.join(ci_plan.TASK_ORDER)}）")
        chosen = set(parts)
        selected = [group for group in ci_plan.TASK_ORDER if group in chosen]
    return args, selected


def _build_plan(base: str | None, selected: list[str] | None) -> tuple[list[list[str]], list[list[list[str]]]]:
    # 2026-11-20 决定不做变异测试，--quality 不再追加 --mutate：本机 commit limit 只有 23,060 MB，
    # 变异工作副本会把整机拖崩（见 docs/adr/0020）。参数保留，旧习惯不会被当成未知参数拒绝。
    quality = list(QUALITY)
    if base:
        quality += ["--base", base]

    def copy_command(command: list[str]) -> list[str]:
        return list(quality) if command == QUALITY else list(command)

    if selected is None:
        phase1 = [list(command) for command in PHASE1_COMMANDS]
        phase2 = [[copy_command(command) for command in chain] for chain in PHASE2_CHAINS]
        return phase1, phase2

    # 任务组只允许来自 TASK_COMMANDS：e2e 不在其中，故 verify.py 自身永不启动 e2e；
    # QUALITY 只随 frontend 的 CLIENT_TEST 一起出现在链 A 中，不会脱离覆盖率单测单独运行。
    chosen_keys: set[tuple[str, ...]] = set()
    for group in selected:
        for command in TASK_COMMANDS.get(group, ()):
            chosen_keys.add(tuple(command))
    phase1 = [list(command) for command in PHASE1_COMMANDS if tuple(command) in chosen_keys]
    phase2 = [
        [copy_command(command) for command in chain if tuple(command) in chosen_keys]
        for chain in PHASE2_CHAINS
    ]
    phase2 = [chain for chain in phase2 if chain]
    return phase1, phase2


def execution_plan(argv: list[str]) -> tuple[list[list[str]], list[list[list[str]]]]:
    """解析验证参数，返回 (Phase 1 顺序命令列表, Phase 2 并发链列表)。不传 --tasks 时与默认全量完全一致。"""
    args, selected = _parse_args(argv)
    return _build_plan(args.base, selected)


def commands(argv: list[str]) -> list[list[str]]:
    """只接受当前验证入口的参数，返回按稳定顺序展开的全部验证命令。"""
    phase1, phase2 = execution_plan(argv)
    return [*phase1, *(command for chain in phase2 for command in chain)]


def integrity_problems(root: Path) -> list[Path]:
    """Windows 输出目录继承 Low 标签时，程序不能写临时目录或创建符号链接。"""
    if os.name != "nt":
        return []
    problems = []
    for relative in BUILD_OUTPUTS:
        target = root / relative
        existing = next(p for p in (target, *target.parents) if p.exists())
        label = subprocess.run(["icacls", str(existing)], capture_output=True, text=True, errors="replace", check=True).stdout
        if "Mandatory Label\\Low Mandatory Level" in label:
            problems.append(target)
    return problems


def _locked_packages(path: Path) -> dict[str, dict]:
    return json.loads(path.read_text(encoding="utf-8")).get("packages") or {}


def dependency_problems(root: Path) -> list[str]:
    """返回前端依赖与 lockfile 不一致的原因；为空表示可以开始验证。

    只读两个 lockfile，不调用 npm，通常几毫秒。optional 条目按平台选择性安装，
    缺失属于正常，不作为问题。缺少安装记录时一律判定为未安装。
    """
    lockfile = root / LOCKFILE
    if not lockfile.is_file():
        return []
    record = root / INSTALL_RECORD
    if not record.is_file():
        return [f"{CLIENT.as_posix()}/node_modules 未按 lockfile 安装"]
    try:
        locked = _locked_packages(lockfile)
        installed = _locked_packages(record)
    except (OSError, ValueError):
        return [f"{INSTALL_RECORD.as_posix()} 无法解析，安装记录已损坏"]
    problems = []
    for relative, entry in locked.items():
        if not relative or entry.get("optional"):
            continue
        name = relative.removeprefix("node_modules/")
        found = installed.get(relative)
        if found is None or not (root / CLIENT / relative / "package.json").is_file():
            problems.append(f"缺少 {name}")
        elif entry.get("version") and found.get("version") and entry["version"] != found["version"]:
            problems.append(f"{name} 是 {found['version']}，lockfile 要 {entry['version']}")
    return problems


def dependencies_preflight(root: Path) -> int:
    """依赖没装全时只报原因与修复命令：继续跑 npm 会把环境问题报成源码错误。"""
    problems = dependency_problems(root)
    if not problems:
        return 0
    shown = "、".join(problems[:REPORTED_PACKAGES])
    more = f" 等 {len(problems)} 个包" if len(problems) > REPORTED_PACKAGES else ""
    print(
        f"前端依赖与 {LOCKFILE.as_posix()} 不一致（{shown}{more}），已跳过 npm 测试、typecheck、knip 与构建：",
        file=sys.stderr,
    )
    print(f"  {INSTALL_HINT}（在仓库根执行；见 packaging/README.md「验证前的依赖准备」）", file=sys.stderr)
    return 2


def preflight(root: Path) -> int:
    """只报告完整性、MyGo 钉版漂移问题与修复命令，不创建或修改目录。"""
    problems = integrity_problems(root)
    version_problems = mygo_version_problems(root)
    if not problems and not version_problems:
        return 0
    if problems:
        print("以下构建输出目录带 Low 完整性标签，程序可能无法写临时文件或创建符号链接：", file=sys.stderr)
        for path in problems:
            print(f"  icacls {path} /setintegritylevel '(OI)(CI)M'", file=sys.stderr)
        print("执行上面的命令后重跑（见 packaging/README.md「验证」）。", file=sys.stderr)
    if version_problems:
        print("MyGo 跨文件版本一致性预检失败，已拒绝构建与验证：", file=sys.stderr)
        for problem in version_problems:
            print(f"  {problem}", file=sys.stderr)
    return 2


def _mygo_build_constant(path: Path) -> str | None:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id == "MYGO_VERSION" for target in node.targets
        ):
            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                return node.value.value
    return None


def mygo_version_problems(root: Path) -> list[str]:
    """核对打包常量、go.mod require 与 tool 指令、package.json 精确版本、锁文件解析版本四处一致。"""
    try:
        expected = _mygo_build_constant(root / "packaging" / "build_desktop.py")
    except (OSError, SyntaxError) as error:
        return [f"packaging/build_desktop.py 无法读取 MYGO_VERSION：{error}"]
    if expected is None:
        return ["packaging/build_desktop.py 缺少字符串常量 MYGO_VERSION"]

    problems: list[str] = []
    try:
        gomod = (root / "go.mod").read_text(encoding="utf-8")
        req = re.search(r"(?m)^\s*(?:require\s+)?github\.com/egoist/mygo\s+(v\S+)", gomod)
        if req is None or req.group(1) != f"v{expected}":
            found = req.group(1) if req else "缺失"
            problems.append(f"go.mod 中 github.com/egoist/mygo 版本是 {found}，期望 v{expected}")
        tool_single = re.search(r"(?m)^\s*tool\s+github\.com/egoist/mygo/cmd/mygo\s*$", gomod)
        tool_block = re.search(
            r"(?ms)^\s*tool\s*\(\s*(?:\r?\n)?(.*?)^\s*\)", gomod
        )
        tool_in_block = bool(tool_block and re.search(
            r"(?m)^\s*github\.com/egoist/mygo/cmd/mygo\s*$", tool_block.group(1)
        ))
        if not (tool_single or tool_in_block):
            problems.append("go.mod 缺少 tool github.com/egoist/mygo/cmd/mygo 指令")
    except OSError as error:
        problems.append(f"go.mod 无法读取：{error}")

    try:
        manifest = json.loads((root / "client" / "package.json").read_text(encoding="utf-8"))
        deps = manifest.get("dependencies") if isinstance(manifest, dict) else None
        if not isinstance(manifest, dict):
            problems.append("client/package.json 顶层不是 JSON 对象，无法核对 mygo-runtime")
        elif deps is not None and not isinstance(deps, dict):
            problems.append("client/package.json 的 dependencies 不是 JSON 对象，无法核对 mygo-runtime")
        else:
            declared = (deps or {}).get("mygo-runtime")
            if declared != expected:
                problems.append(
                    f"client/package.json 的 mygo-runtime 是 {declared!r}，必须精确写为无范围前缀的 {expected!r}"
                )
    except (OSError, ValueError, AttributeError) as error:
        problems.append(f"client/package.json 无法解析：{error}")

    try:
        lock = json.loads((root / "client" / "package-lock.json").read_text(encoding="utf-8"))
        packages = lock.get("packages") if isinstance(lock, dict) else None
        entry = packages.get("node_modules/mygo-runtime") if isinstance(packages, dict) else None
        if not isinstance(lock, dict):
            problems.append("client/package-lock.json 顶层不是 JSON 对象，无法核对 mygo-runtime")
        elif packages is not None and not isinstance(packages, dict):
            problems.append("client/package-lock.json 的 packages 不是 JSON 对象，无法核对 mygo-runtime")
        elif entry is not None and not isinstance(entry, dict):
            problems.append("client/package-lock.json 的 mygo-runtime 条目不是 JSON 对象，无法核对版本")
        else:
            locked = (entry or {}).get("version")
            if locked != expected:
                problems.append(f"client/package-lock.json 解析出的 mygo-runtime 版本是 {locked!r}，期望 {expected!r}")
    except (OSError, ValueError, AttributeError) as error:
        problems.append(f"client/package-lock.json 无法解析：{error}")
    return problems


def tracked_paths(root: Path) -> list[str]:
    """git 跟踪的全部路径。git 缺失或仓库损坏时直接抛错，不静默跳过。"""
    done = subprocess.run(
        ["git", "-c", "core.quotepath=false", "ls-files", "-z"],
        cwd=root, capture_output=True, text=True, encoding="utf-8",
        errors="replace", check=True,
    )
    return [path for path in done.stdout.split("\0") if path]


def legacy_stack_offenders(paths: Iterable[str]) -> list[str]:
    """已退役的 server/、client/src-tauri/ 与 Cargo / Tauri / Rust 文件路径（唯一规则定义）。"""
    offenders = []
    for path in paths:
        parts = PurePosixPath(path).parts
        name = parts[-1] if parts else ""
        if (
            (parts and parts[0] == "server")
            or (len(parts) >= 2 and parts[0] == "client" and parts[1] == "src-tauri")
            or name in ("Cargo.toml", "Cargo.lock", "tauri.conf.json")
            or name.endswith(".rs")
        ):
            offenders.append(path)
    return offenders


def tracked_tree_problems(paths: Iterable[str]) -> list[str]:
    """#245 / #314：跟踪树卫生问题清单；空列表表示干净。"""
    paths = list(paths)
    problems: list[str] = []
    legacy = legacy_stack_offenders(paths)
    if legacy:
        problems.append("跟踪树包含已退役的 Rust/Tauri/旧服务端路径（#314）：" + "、".join(legacy[:10]))
    modules = [path for path in paths if "node_modules" in PurePosixPath(path).parts]
    if modules:
        problems.append("跟踪树包含安装产物 node_modules 路径（#245）：" + "、".join(modules[:10]))
    return problems


def tracked_tree_preflight(root: Path) -> int:
    """#314：所有 --tasks 计划共用的跟踪树卫生预检；失败返回 2，git 读取失败同样不静默放行。"""
    try:
        problems = tracked_tree_problems(tracked_paths(root))
    except (OSError, subprocess.SubprocessError) as error:
        problems = [f"读取 git ls-files 失败：{error}"]
    if not problems:
        return 0
    print("跟踪树卫生门禁失败：", file=sys.stderr)
    for problem in problems:
        print(f"  {problem}", file=sys.stderr)
    return 2


def documentation_problems(root: Path) -> list[str]:
    """#211：唯一版本、更新说明、ADR、词表与 README 不能互相脱节。"""
    problems: list[str] = []
    config = root / "mygo.config.ts"
    if not config.is_file():
        return ["缺少 mygo.config.ts"]
    try:
        version = release_gate.desktop_version(root)
    except (OSError, SystemExit) as error:
        return [f"mygo.config.ts 无法读取唯一版本：{error}"]
    problems += release_gate.updater_config_problems(root)

    changelog = root / release_gate.CHANGELOG
    text = ""
    if not changelog.is_file():
        problems.append(f"缺少 {release_gate.CHANGELOG.as_posix()}")
    else:
        try:
            text = changelog.read_text(encoding="utf-8")
        except OSError as error:
            problems.append(f"{release_gate.CHANGELOG.as_posix()} 无法读取：{error}")
    visible = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
    headings = re.findall(r"^# (\S+)\s*$", visible, flags=re.MULTILINE)
    current = headings[0] if headings else "无"
    if current != version:
        problems.append(f"{release_gate.CHANGELOG.as_posix()} 当前版本应为 {version}，实际是 {current}")
    section = release_gate.changelog_section(text, version) if text else None
    if section is None:
        problems.append(f"{release_gate.CHANGELOG.as_posix()} 缺少当前版本 {version} 的一节")
    else:
        group = None
        items = 0
        for line in section:
            if line.startswith("## "):
                group = line[3:].strip()
            elif group in release_gate.CHANGELOG_GROUPS and line.startswith("- ") and line[2:].strip():
                items += 1
        if items == 0:
            problems.append(f"{release_gate.CHANGELOG.as_posix()} 中 {version} 一节没有可显示条目")
        for problem in release_gate.changelog_review_problems(section):
            problems.append(f"{release_gate.CHANGELOG.as_posix()} 当前版本审查失败：{problem}")

    adr_text = ""
    adr_files = sorted((root / "docs" / "adr").glob("0027-*.md"))
    if len(adr_files) != 1:
        problems.append("缺少 ADR 0027：docs/adr/0027-*.md")
    else:
        adr_text = adr_files[0].read_text(encoding="utf-8")
        for phrase, label in (
            ("直连 Gitea", "桌面直连 Gitea"),
            ("可选", "可选联网能力"),
            ("离线", "核心画板离线可用"),
            ("远端应用服务", "不依赖远端应用服务"),
        ):
            if phrase not in adr_text:
                problems.append(f"ADR 0027 未说明{label}")

    glossary_text = ""
    glossary = root / "GLOSSARY.md"
    if not glossary.is_file():
        problems.append("缺少 GLOSSARY.md")
    else:
        glossary_text = glossary.read_text(encoding="utf-8")
        for term in ("反馈", "用户自带 token"):
            if re.search(rf"\*\*{term}\*\*[\s\S]*?_Avoid_[:：]", glossary_text) is None:
                problems.append(f"GLOSSARY.md 缺少「{term}」及避免使用的近义词")

    readme_text = ""
    readme = root / "README.md"
    if not readme.is_file():
        problems.append("缺少 README.md")
    else:
        readme_text = readme.read_text(encoding="utf-8")
        if "## 反馈" not in readme_text or "诊断包" not in readme_text:
            problems.append("README.md 缺少反馈入口或诊断包使用说明")

    problems += token_boundary_problems(root, adr_text, glossary_text, readme_text, section)
    return problems


def token_boundary_problems(root: Path, adr_text: str, glossary_text: str, readme_text: str,
                            changelog_section: list[str] | None) -> list[str]:
    """#260：文档与代码都不能要求统一服务端 token 或远端中继。

    文档必须说清 token 由用户自带、桌面直连 Gitea、权限范围与核心画板离线；
    出现「服务端……必须/需要……token」这类旧要求即判失败。
    """
    problems: list[str] = []
    documents = {
        "ADR 0027": ("adr", adr_text),
        "GLOSSARY.md": ("glossary", glossary_text),
        "README.md": ("readme", readme_text),
    }
    for name, (key, text) in documents.items():
        if not text:
            continue
        for phrase in TOKEN_DOC_REQUIREMENTS[key]:
            if phrase not in text:
                problems.append(f"{name} 未说明「{phrase}」")
        if SERVER_TOKEN_REQUIREMENT.search(text):
            problems.append(f"{name} 仍要求服务端统一写 token")
        for legacy in LEGACY_TOKEN_NAMES:
            if legacy in text:
                problems.append(f"{name} 仍写着服务端统一写 token 的环境变量 {legacy}")

    if changelog_section is not None:
        changelog_text = "\n".join(changelog_section)
        if SERVER_TOKEN_REQUIREMENT.search(changelog_text):
            problems.append("docs/release/changelog.md 当前版本一节仍要求服务端统一写 token")

    for relative in TOKEN_SOURCE_FILES:
        path = root / relative
        if not path.is_file():
            continue
        source = path.read_text(encoding="utf-8", errors="replace")
        for legacy in LEGACY_TOKEN_NAMES:
            if legacy in source:
                problems.append(f"{relative.as_posix()} 仍读取服务端统一写 token 的环境变量 {legacy}")
    return problems


def documentation_preflight(root: Path) -> int:
    """文档门禁失败时打印全部原因，允许一次修齐。"""
    problems = documentation_problems(root)
    if not problems:
        return 0
    print("文档与版本门禁失败：", file=sys.stderr)
    for problem in problems:
        print(f"  {problem}", file=sys.stderr)
    return 2


def race_toolchain_available() -> bool:
    """-race 需要 cgo：CGO_ENABLED=1，且 `go env CC` 指名的编译器真的在 PATH 上。

    本机 Windows 只装了 Go、没有 gcc，CGO_ENABLED=0，硬跑 `-race` 会直接构建失败；
    有工具链的机器（例如 CI 的 windows-latest）照常执行，不是按平台写死跳过。
    """
    go = shutil.which("go")
    if go is None:
        return False
    probe = subprocess.run([go, "env", "CGO_ENABLED", "CC"], capture_output=True, text=True, errors="replace")
    if probe.returncode != 0:
        return False
    lines = probe.stdout.splitlines()
    if len(lines) < 2 or lines[0].strip() != "1":
        return False
    compiler = (lines[1].strip().split() or [""])[0]
    return bool(compiler) and shutil.which(compiler) is not None


@dataclass(frozen=True)
class StepResult:
    command: list[str]
    state: str
    duration: float


def _is_quality_command(command: list[str]) -> bool:
    return command[:2] == QUALITY[:2]


def _run_step(command: list[str], print_lock: threading.Lock) -> StepResult:
    line = " ".join(command)
    if command == RACE and not race_toolchain_available():
        with print_lock:
            print(f"\n=== {line}", flush=True)
            print(RACE_NOTICE, flush=True)
        return StepResult(command=command, state="未运行", duration=0.0)
    executable = shutil.which(command[0])
    if executable is None:
        with print_lock:
            print(f"\n=== {line} (0.0s)", flush=True)
            print(f"找不到命令：{command[0]}", file=sys.stderr, flush=True)
        return StepResult(command=command, state="失败", duration=0.0)
    started = time.monotonic()
    run = subprocess.run(
        [executable, *command[1:]],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    duration = time.monotonic() - started
    stdout = run.stdout or ""
    stderr = run.stderr or ""
    with print_lock:
        print(f"\n=== {line} ({duration:.1f}s)", flush=True)
        if stdout:
            print(stdout, end="" if stdout.endswith("\n") else "\n", flush=True)
        if stderr:
            print(stderr, end="" if stderr.endswith("\n") else "\n", file=sys.stderr, flush=True)
    return StepResult(command=command, state="通过" if run.returncode == 0 else "失败", duration=duration)


def _run_chain(chain: list[list[str]], print_lock: threading.Lock) -> list[StepResult]:
    results: list[StepResult] = []
    previous_failed = False
    for command in chain:
        if _is_quality_command(command) and previous_failed:
            line = " ".join(command)
            with print_lock:
                print(f"\n=== {line}", flush=True)
                print(QUALITY_SKIPPED_NOTICE, flush=True)
            results.append(StepResult(command=command, state="未运行（前置失败）", duration=0.0))
            continue
        result = _run_step(command, print_lock)
        results.append(result)
        previous_failed = result.state == "失败"
    return results


def main(argv: list[str]) -> int:
    args, selected_groups = _parse_args(argv)
    phase1, phase2 = _build_plan(args.base, selected_groups)
    # 汇总使用与执行计划相同的 --base 构造全部 8 条命令（如 QUALITY 带 --base），保证 results 键与实际 argv 完全一致。
    all_phase1, all_phase2 = _build_plan(args.base, None)
    summary_commands = [*all_phase1, *(command for chain in all_phase2 for command in chain)]
    if selected_groups is None:
        # 未传 --tasks：默认全量预检、执行与汇总行为完全不变
        code = (
            preflight(ROOT)
            or tracked_tree_preflight(ROOT)
            or dependencies_preflight(ROOT)
            or documentation_preflight(ROOT)
        )
        if code or args.preflight:
            return code
    else:
        # 传了 --tasks：完整性、跟踪树卫生与文档门禁始终执行；前端依赖预检仅在涉及 frontend/build 时执行
        # （纯 docs/backend/packaging 不要求 client/node_modules，build 内部会执行前端构建故必须检查）。
        code_integrity = preflight(ROOT)
        code_tree = tracked_tree_preflight(ROOT)
        code_docs = documentation_preflight(ROOT)
        code_deps = dependencies_preflight(ROOT) if set(selected_groups) & {"frontend", "build"} else 0
        code = code_integrity or code_tree or code_docs or code_deps
        if code:
            return code
        print("文档与完整性预检：通过", flush=True)
        if args.preflight:
            return 0
    started = time.monotonic()
    print_lock = threading.Lock()
    results: dict[tuple[str, ...], StepResult] = {}
    phase1_failed = False
    for command in phase1:
        if phase1_failed:
            results[tuple(command)] = StepResult(command=command, state="未运行（前置失败）", duration=0.0)
            continue
        result = _run_step(command, print_lock)
        results[tuple(command)] = result
        if result.state == "失败":
            phase1_failed = True
    if phase1_failed:
        for chain in phase2:
            for command in chain:
                results[tuple(command)] = StepResult(command=command, state="未运行（前置失败）", duration=0.0)
    elif phase2:
        with ThreadPoolExecutor(max_workers=PHASE2_MAX_WORKERS) as executor:
            futures = [executor.submit(_run_chain, chain, print_lock) for chain in phase2]
            for future in futures:
                for result in future.result():
                    results[tuple(result.command)] = result
    print("\n=== 汇总", flush=True)
    if selected_groups is not None:
        print("文档与完整性预检：通过", flush=True)
    for command in summary_commands:
        result = results.get(tuple(command))
        if result is None:
            state, duration = "未运行（计划未选择）", 0.0
        else:
            state, duration = result.state, result.duration
        print(f"{state}  {' '.join(command)} ({duration:.1f}s)", flush=True)
    print(f"总耗时  {time.monotonic() - started:.1f}s", flush=True)
    if selected_groups is not None:
        failed = any(r.state in ("失败", "未运行（前置失败）") for r in results.values())
    else:
        failed = any(r.state == "失败" for r in results.values())
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
