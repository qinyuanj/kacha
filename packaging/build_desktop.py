#!/usr/bin/env python3
"""在开发机构建 Kacha Windows 桌面客户端；只依赖 Python 标准库。

从仓库根运行，命令按 PATH 与 PATHEXT 解析，失败即以中文信息退出。
产物在 build/windows-amd64/：Kacha.exe、安装器与 build-info.json（本次构建记录的 MyGo / Go / WebView2 版本）。
"""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

from release_gate import desktop_version, prepare_updater_changelog, updater_config_problems

MYGO_VERSION = "1.0.0-beta.15"
"""固定的 MyGo 版本：go.mod 的 tool 指令也钉在同一版本，升级要单独验证（ADR 0023）。"""

PLATFORM = "windows/amd64"
"""本切片的构建目标；macOS 与 Linux 不在第一竖切内。"""

TARGET = "windows-amd64"
"""MyGo 产物文件名中的目标标识（归档与更新描述共用）。"""

OUT = Path("build") / "windows-amd64"
"""MyGo 的产物目录，相对仓库根（mygo.config.ts 的 out 是 build）。"""

PRIVATE_KEY_PRECHECK = ("go", "run", "./desktop/cmd/verifyrelease", "-check-private-key")
"""构建前私钥配对预检命令（只读，不落盘不打印私钥）。"""

WEBVIEW2_KEY = r"HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
"""WebView2 Runtime 的注册表位置；MyGo 也从这些渠道找运行时。"""


def run(command: list[str], cwd: Path, env: dict[str, str] | None = None) -> None:
    # 按 PATH 与 PATHEXT 解析命令：Windows 直接启动进程只会补 .exe，找不到 npm.cmd 这类脚本。
    executable = shutil.which(command[0])
    if executable is None:
        raise SystemExit(f"找不到命令：{command[0]}")
    subprocess.run([executable, *command[1:]], cwd=cwd, check=True, env=env)


def capture(command: list[str], cwd: Path) -> str:
    """跑一条命令并取它的标准输出；命令不存在或失败时返回空串（版本记录不该让构建失败）。"""
    executable = shutil.which(command[0])
    if executable is None:
        return ""
    try:
        done = subprocess.run([executable, *command[1:]], cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return done.stdout if done.returncode == 0 else ""


def parse_mygo_version(output: str) -> str | None:
    """mygo version 的输出形如 "mygo 1.0.0-beta.15"（整行锚定完整版本 token，拒绝 build metadata 或尾部杂质）。"""
    match = re.search(
        r"(?m)^[ \t]*mygo[ \t]+(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)[ \t]*\r?$",
        output,
    )
    return match.group(1) if match else None


def parse_go_version(output: str) -> str | None:
    """go version 的输出形如 "go version go1.27.3 windows/amd64"。"""
    match = re.search(r"\b(go\d+\.\d+\.\d+)", output)
    return match.group(1) if match else None


def parse_webview2_version(output: str) -> str | None:
    """reg query 的输出里，pv 那一行是 WebView2 Runtime 的版本。"""
    match = re.search(r"\bpv\s+REG_SZ\s+(\S+)", output)
    return match.group(1) if match else None


def webview2_version() -> str | None:
    """Windows 上读注册表；其他平台没有 WebView2。"""
    if os.name != "nt":
        return None
    return parse_webview2_version(capture(["reg", "query", WEBVIEW2_KEY, "/v", "pv"], Path.cwd()))


def check_private_key(root: Path) -> None:
    """正式签名构建前调用 verifyrelease 核对发布私钥与内置公钥配对，失败即停止构建。"""
    executable = shutil.which(PRIVATE_KEY_PRECHECK[0])
    if executable is None:
        raise SystemExit(f"找不到命令：{PRIVATE_KEY_PRECHECK[0]}")
    done = subprocess.run(
        [executable, *PRIVATE_KEY_PRECHECK[1:]],
        cwd=root,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if done.returncode != 0:
        detail = (done.stderr or done.stdout).strip()
        raise SystemExit(detail or "私钥配对预检失败：请先配置与内置公钥配对的 MYGO_UPDATER_PRIVATE_KEY")


def require_signed_updater_outputs(out_dir: Path, version: str) -> None:
    """--require-signing 构建后强制断言框架归档与 MyGo 格式更新描述均存在且非空。"""
    archive = out_dir / f"kacha-{version}-{TARGET}.tar.gz"
    if not archive.is_file() or archive.stat().st_size <= 0:
        raise SystemExit(
            f"正式签名构建没有产出非空更新归档 {archive.name}：请确认 MYGO_UPDATER_PRIVATE_KEY 已配置且 MyGo 完成签名"
        )
    descriptor = out_dir / f"update-{TARGET}.json"
    if not descriptor.is_file() or descriptor.stat().st_size <= 0:
        raise SystemExit(
            f"正式签名构建没有产出非空更新描述 {descriptor.name}：请确认 MYGO_UPDATER_PRIVATE_KEY 已配置且 MyGo 完成签名"
        )
    try:
        manifest = json.loads(descriptor.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise SystemExit(f"更新描述 {descriptor.name} 不是有效 JSON：{error}") from error
    if not isinstance(manifest, dict):
        raise SystemExit(f"更新描述 {descriptor.name} 不是 JSON 对象")
    if manifest.get("version") != version:
        raise SystemExit(
            f"更新描述 {descriptor.name} 的 version（{manifest.get('version')!r}）与构建版本 {version} 不一致"
        )
    url = manifest.get("url")
    if not isinstance(url, str) or not url.strip():
        raise SystemExit(f"更新描述 {descriptor.name} 缺少归档 url 字段（非 MyGo 格式）")
    size = manifest.get("size")
    actual_size = archive.stat().st_size
    if type(size) is not int or size != actual_size:
        raise SystemExit(
            f"更新描述 {descriptor.name} 的 size（{size!r}）与归档 {archive.name} 字节数（{actual_size}）不一致"
        )
    sig2 = manifest.get("signature2")
    if not isinstance(sig2, str) or not sig2.strip():
        raise SystemExit(f"更新描述 {descriptor.name} 缺少 MyGo signature2 字段")


def main() -> int:
    parser = argparse.ArgumentParser(description="构建 Kacha Windows 桌面客户端到 build/windows-amd64")
    parser.add_argument("--skip-install", action="store_true", help="沿用已按 package-lock.json 安装的前端依赖")
    parser.add_argument("--debug", action="store_true", help="验证用 debug 构建，输出到 build/debug/windows-amd64")
    parser.add_argument(
        "--require-signing",
        action="store_true",
        help="正式签名发行模式：构建前预检私钥配对，构建后断言框架归档与 MyGo 更新描述非空",
    )
    args = parser.parse_args()
    if args.debug and args.require_signing:
        raise SystemExit("--require-signing 仅用于正式构建，不能与 --debug 同用")
    root = Path(__file__).resolve().parent.parent
    # 产品版本只来自桌面配置；门禁失败时不运行构建。
    version = desktop_version(root)
    config_problems = updater_config_problems(root)
    if config_problems:
        raise SystemExit("自动更新配置门禁失败：\n  " + "\n  ".join(config_problems))
    # 从唯一 docs/release/changelog.md 派生 updates.changelog 并回读核对，缺源节或审查不过即退出。
    prepare_updater_changelog(root, version)

    # 构建前先核对实际 CLI 版本：解析失败或与钉版不一致直接退出，绝不先跑构建再发现。
    mygo = parse_mygo_version(capture(["go", "tool", "mygo", "version"], root))
    if mygo is None:
        raise SystemExit(f"无法解析 go tool mygo version 输出，本切片要求 {MYGO_VERSION}：检查 go.mod 的 tool 指令")
    if mygo != MYGO_VERSION:
        raise SystemExit(f"CLI 版本是 {mygo}，本切片固定在 {MYGO_VERSION}：检查 go.mod 的 tool 指令")

    if args.require_signing:
        check_private_key(root)

    if not args.skip_install:
        run(["npm", "ci"], root / "client")

    # CLI 钉在 go.mod 的 tool 指令上；buildCommand（前端构建）由 mygo build 自己跑。
    # debug 只验证可执行程序；正式构建必须让 MyGo 生成当前用户 NSIS 安装器。
    output = Path("build") / "debug" / "windows-amd64" if args.debug else OUT
    debug_args = ["-debug", "-o", "build/debug"] if args.debug else []
    installer_args = ["-skip-installer"] if args.debug else []
    run(["go", "tool", "mygo", "build", "-platform", PLATFORM, *installer_args, *debug_args], root)

    exe = root / output / "Kacha.exe"
    if not exe.exists():
        raise SystemExit(f"构建没有产出 {exe}")
    installer = root / output / f"kacha-setup-{version}-amd64.exe"
    if not args.debug and not installer.exists():
        raise SystemExit(f"正式构建没有产出当前用户安装器 {installer}")
    if args.require_signing:
        require_signed_updater_outputs(root / output, version)

    info = {
        "app": "Kacha",
        "version": version,
        "platform": PLATFORM,
        "mygo": mygo,
        "go": parse_go_version(capture(["go", "version"], root)),
        "webview2": webview2_version(),
        "profile": "debug" if args.debug else "release",
        "exe": (output / "Kacha.exe").as_posix(),
        "installer": installer.relative_to(root).as_posix() if not args.debug else None,
    }
    (root / output / "build-info.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"客户端：{exe}")
    print(f"记录：MyGo {info['mygo']} / {info['go']} / WebView2 {info['webview2']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
