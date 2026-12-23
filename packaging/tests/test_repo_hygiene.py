"""#245 / #314：跟踪树里不能出现安装产物或已退役的 Rust / Tauri / 旧服务端文件。

client/node_modules 曾以 mode 120000（符号链接）被提交，blob 内容是某台机器的绝对路径
D:/dev/github/kacha/client/node_modules；构建期 npm ci 把它换成真实目录，于是每次构建后
工作树都多一条 " D client/node_modules"。仓库的 .gitignore 早就忽略 node_modules/，所以
这条跟踪本身就是误跟踪。这里守住「跟踪树里没有任何 node_modules 路径」：它一旦回来，
本测试就红，而不是等下一次 git add -A 悄悄改掉跟踪关系。
"""

from collections.abc import Iterable
from pathlib import Path, PurePosixPath
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
"""仓库根：packaging/tests/test_repo_hygiene.py 往上三级。"""


def tracked_paths(root: Path) -> list[str]:
    """git 跟踪的全部路径。git 缺失或仓库损坏时直接抛错，不静默跳过。"""
    done = subprocess.run(["git", "-c", "core.quotepath=false", "ls-files", "-z"],
                          cwd=root, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", check=True)
    return [path for path in done.stdout.split("\0") if path]


def legacy_stack_offenders(paths: Iterable[str]) -> list[str]:
    """已退役的 server/、client/src-tauri/ 与 Cargo / Tauri / Rust 文件路径。"""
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


class TrackedTreeTest(unittest.TestCase):
    def test_no_node_modules_path_is_tracked(self):
        offenders = [path for path in tracked_paths(ROOT) if "node_modules" in Path(path).parts]
        self.assertEqual(offenders, [], "#245：node_modules 是安装产物，只能由 npm ci 生成，不该进跟踪树")

    def test_no_rust_or_legacy_stack_path_is_tracked(self):
        offenders = legacy_stack_offenders(tracked_paths(ROOT))
        self.assertEqual(offenders, [], "#314：Rust、Tauri 与旧服务端目录已退出仓库，不得重新提交跟踪文件")

    def test_legacy_stack_offender_rules_catch_each_forbidden_pattern(self):
        """负向用例：逐条验证每条禁用规则单独触发，且不误伤相近的合法路径。"""
        cases = [
            (["server/main.go"], ["server/main.go"]),
            (["server/internal/api/handler.rs"], ["server/internal/api/handler.rs"]),
            (["client/src-tauri/tauri.conf.json"], ["client/src-tauri/tauri.conf.json"]),
            (["client/src-tauri/src/main.rs"], ["client/src-tauri/src/main.rs"]),
            (["client/src-tauri/icons/icon.png"], ["client/src-tauri/icons/icon.png"]),
            (["client/src-tauri/README.md"], ["client/src-tauri/README.md"]),
            (["Cargo.toml"], ["Cargo.toml"]),
            (["crates/foo/Cargo.toml"], ["crates/foo/Cargo.toml"]),
            (["Cargo.lock"], ["Cargo.lock"]),
            (["crates/foo/Cargo.lock"], ["crates/foo/Cargo.lock"]),
            (["tauri.conf.json"], ["tauri.conf.json"]),
            (["config/tauri.conf.json"], ["config/tauri.conf.json"]),
            (["scripts/legacy.rs"], ["scripts/legacy.rs"]),
            (["desktop/nested/deep/lib.rs"], ["desktop/nested/deep/lib.rs"]),
            ([
                "serverless/config.json",
                "client/src/server/api.ts",
                "client/src/core/archive.ts",
                "desktop/internal/localstore/localstore.go",
                "packaging/Cargo.toml.bak",
                "docs/cargo.md",
            ], []),
        ]
        for paths, expected in cases:
            with self.subTest(paths=paths):
                self.assertEqual(legacy_stack_offenders(paths), expected)


if __name__ == "__main__":
    unittest.main()
